"""One turn of a Trio module. Use the installed bridge's Windows job, lock and grants."""
import asyncio
from contextlib import ExitStack, suppress
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import sys
import tempfile
import time


class FileProgress:
    """Evidence from this turn only. Nothing from logs, elapsed CPU or tool calls."""
    def __init__(self, cwd, req, clock=time.monotonic, notify=None):
        watch = req["watch"]
        files = watch.get("files")
        if (watch.get("limit") != 2700 or req["timeout_seconds"] != 900
                or not re.search(r"(?:^|-)neon(?:-|$)", req["model"], re.I)
                or not (req["round"] > 1 or req.get("share"))
                or not isinstance(files, list) or not 1 <= len(files) <= 80):
            raise ValueError("长模块监测条件不符")
        if any(not isinstance(f, str) or re.search(r'[:\\\x00]|(?:^|/)\.{0,2}(?:/|$)', f)
               for f in files):
            raise ValueError("长模块文件路径异常")
        self.files = set(files)
        self.root = cwd.resolve(strict=True)
        self.native = req.get("directWrite") is True
        self.clock, self.notify = clock, notify or self.report
        self.start = clock()
        self.deadline = 900
        self.last_report = -60
        self.seen, self.stamps, self.lengths = set(), {}, {}
        self.output = ""
        self.chunks, self.buffered = [], 0
        self.pending_at, self.last_parse = None, self.start - 1
        self.latest = None
        if self.native:
            self.scan(initial=True)

    @staticmethod
    def report(data):
        print("trio-progress " + json.dumps(data, ensure_ascii=True), file=sys.stderr, flush=True)

    def remaining(self):
        return self.deadline - (self.clock() - self.start)

    def advance(self, name):
        observed = self.clock() if self.pending_at is None else self.pending_at
        elapsed = int(observed - self.start)
        if elapsed >= self.deadline:
            return
        previous = self.deadline
        self.deadline = min(2700, max(900, elapsed + 600))
        self.latest = dict(kind="written" if self.native else "generating", file=name,
                           elapsed=elapsed, deadline=self.deadline)
        if elapsed - self.last_report >= 30 or previous == 900 < self.deadline or previous < 2700 == self.deadline:
            self.notify(self.latest)
            self.last_report = elapsed

    def scan(self, initial=False):
        if not self.native:
            self.flush_pending()
            return
        for name in self.files:
            try:
                p = self.root
                for part in name.split("/"):
                    p = p / part
                    info = p.lstat()
                    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                        raise ValueError("监测目标为链接")
                if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                        or not p.resolve(strict=True).is_relative_to(self.root)):
                    continue
                # Recheck even unchanged metadata once a minute (coarse timestamps
                # and editors restoring mtime). Only a new digest earns time.
                stamp = (info.st_ino, info.st_size, info.st_mtime_ns, int(self.clock() - self.start) // 60)
                if not info.st_size or self.stamps.get(name) == stamp:
                    continue
                with p.open("rb") as f:
                    opened = os.fstat(f.fileno())
                    if opened.st_nlink != 1 or not os.path.samestat(info, opened):
                        continue
                    digest = hashlib.file_digest(f, "sha256").digest()
                self.stamps[name] = stamp
                if (name, digest) not in self.seen:
                    self.seen.add((name, digest))
                    if not initial:
                        self.advance(name)
            except (OSError, ValueError):
                # Locked, missing, linked or unreadable files cannot buy time.
                continue

    def join_chunks(self):
        if self.chunks:
            self.output += "".join(self.chunks)
            self.chunks.clear()
            self.buffered = 0

    def flush_pending(self):
        if self.pending_at is None:
            return
        self.join_chunks()
        # A quiet stream may be drained by the watchdog. Credit the original
        # arrival time, never the later poll or a duplicate snapshot.
        self.last_parse = self.pending_at
        with suppress(ValueError, RecursionError):
            self.read_files()
        self.pending_at = None

    def observe(self, event):
        if self.native or not isinstance(event, dict):
            return
        kind = event.get("event")
        step = event.get(kind) if kind in ("step_update", "assistant", "message", "delta") else None
        if not isinstance(step, dict) or step.get("role", "assistant") != "assistant":
            return
        if kind == "step_update" and step.get("step_type") not in (
                "model", "model_response", "assistant", "message", "planner_response", "text"):
            return
        # Only a growing content field inside the declared file envelope counts.
        # Unknown versions / final-result-only clients stay at the base deadline.
        text = step.get("text") or step.get("content") or step.get("response")
        if not isinstance(text, str) or not text or len(text) > 1048576:
            return
        now = self.clock()
        if self.pending_at is not None and now - self.pending_at >= 1:
            self.flush_pending()
        if kind == "delta":
            if len(self.output) + self.buffered + len(text) > 1048576:
                return
            self.chunks.append(text)
            self.buffered += len(text)
        else:
            # Keep a single snapshot. Per-file high-water marks already
            # exclude older revisions, so no unbounded replay cache is needed.
            self.join_chunks()
            if self.output.startswith(text):
                return
            self.output = text
        self.pending_at = now
        if now - self.last_parse >= 1 or (kind != "delta" and not self.lengths):
            self.flush_pending()

    def read_files(self):
        text = self.output
        start = re.match(r'^\s*(?:```(?:json)?\s*)?\{\s*"files"\s*:\s*\[\s*', text)
        if not start:
            return
        offset = start.end()
        decoder = json.JSONDecoder()
        for _ in self.files:
            try:
                item, end = decoder.raw_decode(text, offset)
            except ValueError:
                # A still-open JSON string must have an exact, allowed path first.
                match = re.match(r'\{\s*"path"\s*:\s*("[^"\\]+")\s*,\s*"content"\s*:\s*"', text[offset:])
                if match:
                    raw = text[offset + match.end():]
                    with suppress(ValueError):
                        self.growth(match[1][1:-1], json.loads('"' + raw + '"'))
                return
            if not isinstance(item, dict):
                return
            self.growth(item.get("path"), item.get("content"))
            sep = re.match(r'\s*,\s*', text[end:])
            if not sep:
                return
            offset = end + sep.end()

    def growth(self, name, content):
        size = len(content.rstrip()) if isinstance(content, str) else 0
        if isinstance(name, str) and name in self.files and size > self.lengths.get(name, 0):
            self.lengths[name] = size
            self.advance(name)


def resume_option(help_text):
    text = re.sub(r"\x1b\[[0-9;]*m", "", help_text)
    flags = set(re.findall(r"^[ \t]*(?:-\w,?[ \t]+)?(--[\w-]+)(?=[\s=]|$)", text, re.M))
    for flag in ("--conversation", "--resume"):
        if flag in flags:
            return flag
    raise ValueError("反重力未提供按编号续接的参数，未派发模块")


def cli_profile(api, executable, previous):
    # Cache only the choice of an explicit-ID flag. Recheck after a CLI update.
    exe = Path(executable).resolve(strict=True)
    stat = exe.stat()
    stamp = hashlib.sha256(f"{exe}:{stat.st_size}:{stat.st_mtime_ns}".encode()).hexdigest()
    if (isinstance(previous, dict) and previous.get("stamp") == stamp
            and previous.get("resume") in ("--conversation", "--resume")):
        return {"stamp": stamp, "resume": previous["resume"]}
    proc = subprocess.run([str(exe), "--help"], stdin=subprocess.DEVNULL, capture_output=True,
                          timeout=8, env=api["child_environment"]("antigravity"),
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    help_text = (proc.stdout + b"\n" + proc.stderr).decode("utf-8", "replace")
    return {"stamp": stamp, "resume": resume_option(help_text)}


def token_usage(*objects):
    # Only terminal protocol metadata counts. Missing and contradictory fields
    # stay unknown. Never infer cache hits from a resumed conversation.
    keys = {
        "input_tokens": ("input_tokens", "prompt_tokens", "promptTokenCount", "prompt_token_count"),
        "cached_input_tokens": ("cached_input_tokens", "cachedContentTokenCount", "cached_content_token_count"),
        "output_tokens": ("output_tokens", "completion_tokens", "candidatesTokenCount", "candidates_token_count"),
    }
    values = {key: [] for key in keys}
    for obj in objects:
        if not isinstance(obj, dict):
            continue
        for field in ("usage", "usageMetadata", "usage_metadata"):
            usage = obj.get(field)
            if not isinstance(usage, dict):
                continue
            for key, aliases in keys.items():
                values[key].extend(usage[k] for k in aliases if k in usage)
            for details in ("input_tokens_details", "prompt_tokens_details"):
                detail = usage.get(details)
                if isinstance(detail, dict) and "cached_tokens" in detail:
                    values["cached_input_tokens"].append(detail["cached_tokens"])
    counts = {k: ns[0] for k, ns in values.items()
              if ns and all(type(n) is int and 0 <= n < 2**53 and n == ns[0] for n in ns)}
    if counts.get("cached_input_tokens", 0) > counts.get("input_tokens", -1):
        counts.pop("cached_input_tokens", None)
    return counts or None


def turn_metadata(api, stdout, logfile):
    # Protocol versions differ. Only accept identifiers reported for this exact
    # process, never arbitrary matching UUIDs from project lists or assistant text.
    ids = set()
    usage = None
    for line in stdout.splitlines():
        try:
            event = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        if not isinstance(event, dict) or event.get("event") not in ("init", "result"):
            continue
        payload = event.get(event["event"])
        if event["event"] == "result":
            usage = token_usage(event, payload)
        for obj in (event, payload):
            if isinstance(obj, dict):
                for name in ("conversation_id", "conversationId", "conversationID"):
                    if obj.get(name):
                        ids.add(api["canonical_thread_id"](obj[name]))
    if logfile.exists():
        with logfile.open(encoding="utf-8", errors="replace") as log:
            for line in log:
                match = re.match(r"^I\d{4} [\d:.]+\s+\d+ session\.go:\d+\] Print mode: conversation=([\w-]+), sending message", line)
                if match:
                    ids.add(api["canonical_thread_id"](match[1]))
    return (ids.pop() if len(ids) == 1 else None), usage


async def watched_process(api, command, payload, cwd, progress):
    """Same bridge worker and kill-on-close job. Read its live NDJSON before EOF."""
    import win32api
    import win32con
    import win32job

    env = api["child_environment"]("antigravity", Path(command[0]))
    job = win32job.CreateJobObject(None, "")
    worker = None
    attached = False
    readers = []
    output = bytearray()

    async def read_stderr():
        # Drain diagnostics continuously but retain only the tail for errors.
        tail = b""
        while chunk := await worker.stderr.read(65536):
            tail = (tail + chunk)[-8192:]
        return tail

    async def read_stdout():
        # Discard successive draft snapshots; the installed parser only needs
        # protocol metadata and the final reply. Never forward untrusted progress.
        while line := await worker.stdout.readline():
            try:
                event = json.loads(line)
                if not isinstance(event, dict):
                    continue
                if event.get("event") in ("init", "result", "error"):
                    output.extend(line)
                else:
                    progress.observe(event)
            except (ValueError, UnicodeError, RecursionError):
                continue
            if len(output) > 8 * 1024 * 1024:
                raise ValueError("模块回执超过缓冲限制")
            if progress.remaining() <= 0:
                return

    try:
        limits = win32job.QueryInformationJobObject(job, win32job.JobObjectExtendedLimitInformation)
        limits["BasicLimitInformation"]["LimitFlags"] = win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        win32job.SetInformationJobObject(job, win32job.JobObjectExtendedLimitInformation, limits)
        worker = await asyncio.create_subprocess_exec(
            sys.executable, "-I", str(api["ENTRYPOINT"]), "_worker", *command,
            cwd=cwd, env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW, limit=8 * 1024 * 1024)
        process = win32api.OpenProcess(win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE,
                                      False, worker.pid)
        try:
            win32job.AssignProcessToJobObject(job, process)
        finally:
            process.Close()
        attached = True
        # The bridge worker cannot launch the vendor process before it gets stdin.
        readers = [asyncio.create_task(read_stdout()), asyncio.create_task(read_stderr()),
                   asyncio.create_task(worker.wait())]
        worker.stdin.write(payload)
        worker.stdin.close()
        while True:
            left = progress.remaining()
            if left <= 0:
                win32job.TerminateJobObject(job, 124)
                await asyncio.wait_for(worker.wait(), 5)
                return worker.returncode, b"", b"", True
            done, _ = await asyncio.wait(readers, timeout=min(5, left, max(.25, left / 2)))
            for task in done:
                task.result()
            if len(done) == len(readers) and progress.remaining() > 0:
                return worker.returncode, bytes(output), readers[1].result(), False
            progress.scan()
    finally:
        job.Close()
        if worker is not None and not attached and worker.returncode is None:
            with suppress(ProcessLookupError):
                worker.kill()
        for task in readers:
            if not task.done():
                task.cancel()
        if readers:
            await asyncio.gather(*readers, return_exceptions=True)


async def turn(api, req):
    if api["is_nested"]():
        raise ValueError("禁止嵌套委派")
    cwd = api["project_dir"](req["cwd"])
    sec = req["timeout_seconds"]
    if type(sec) is not int or not 30 <= sec <= min(900, api["MAX_TIMEOUT"]):
        raise ValueError("模块限时无效")
    prior = req.get("conversation")
    if prior is not None and (not prior or not api["canonical_thread_id"](prior)):
        raise ValueError("原会话编号无效")
    native = req.get("directWrite") is True
    if native and not prior:
        raise ValueError("未确认规划会话，不可写入")
    ag = "antigravity"
    cfg = json.loads((api["HERE"] / "launch.json").read_text(encoding="utf-8"))
    model, effort = req["model"], req["effort"]
    if model.endswith("-" + effort):
        effort = None
    prompt = req["prompt"]
    if not prompt.strip() or len(prompt.encode()) > 256000:
        raise ValueError("模块提示长度不合规")
    with ExitStack() as stack:
        try:
            stack.enter_context(api["delegation_lock"]())
        except api["Busy"]:
            return {"status": "delegation_blocked", "error": "桥接占用，尚未发起模型请求"}
        tmp = stack.enter_context(tempfile.TemporaryDirectory(prefix="trio-turn-"))
        log = Path(tmp) / "turn.log"
        watch = req.get("watch")
        limit = 2700 if watch else sec
        command, payload = api["cli_command"](ag, cfg, "execute" if native else "review",
                                              model, effort, limit, prompt, cwd)
        profile = cli_profile(api, command[0], req.get("cliProfile"))
        command += ["--disable-slash-commands", "--log-file", str(log)]
        if prior:
            command.append(profile["resume"] + "=" + prior)
        progress = FileProgress(cwd, req) if watch else None
        if native:
            reason, _ = api["grant_status"](ag, cwd, consume=True)
            if reason != "ready":
                return {"status": "authorization_required", "error": "反重力直写授权未就绪，请在原目录执行 prepare 并核对授权"}
        if progress:
            code, out, err, expired = await watched_process(api, command, payload, cwd, progress)
        else:
            code, out, err, expired = await api["run_process"](ag, command, payload, cwd, sec)
        if expired:
            if progress:
                reason = ("已达 45 分钟上限" if progress.deadline == 2700 else
                          "近 10 分钟无新的目标文件进展" if progress.latest else "15 分钟未观测到目标文件进展")
                return {"status": "timeout", "error": f"第 {req['round']} 轮{reason}，已结束进程，未重发。"}
            return {"status": "timeout", "error": f"第 {req['round']} 轮超时，已结束子进程。请核对原任务。"}
        reply, error, complete, *_ = api["parse_events"](ag, out)
        if code or complete is not True or not reply.strip():
            message = error or api["clean"](err.decode("utf-8", "replace")).strip()[-450:]
            return {"status": "failed", "error": message or "未收到反重力成功回执"}
        observed, usage = turn_metadata(api, out, log)
        if not observed or (prior and observed != prior):
            return {"status": "failed", "error": "反重力未确认本轮会话或编号发生变化，已停止",
                    "observed": observed}
        if "[redacted]" in reply or "\ufffd" in reply:
            raise ValueError("回执疑似包含敏感或损坏内容，拒绝交付")
        return {"status": "success", "reply": reply, "conversation": observed,
                "usage": usage, "cliProfile": profile,
                "resumed": prior is not None, "directWrite": native}


if __name__ == "__main__":
    home = Path.home()
    entry = home / "Documents/Codex/tools/antigravity-bridge/bridge.py"
    api = runpy.run_path(str(home / ".gemini/config/codex-bridge/bridge.py"),
                         init_globals={"BRIDGE_ENTRYPOINT": str(entry)})
    try:
        result = asyncio.run(turn(api, json.load(sys.stdin.buffer)))
    except api["Busy"]:
        result = {"status": "failed", "error": "另一项桥接委派尚未结束"}
    except Exception as exc:
        result = {"status": "failed", "error": api["clean"](str(exc))[:450] or type(exc).__name__}
    print(json.dumps(result, ensure_ascii=True))
