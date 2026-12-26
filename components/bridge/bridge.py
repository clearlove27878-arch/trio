import argparse
import asyncio
from collections import deque
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
import json
import msvcrt
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile
import time
from typing import Any, Literal
from urllib.parse import urlsplit
from uuid import UUID


DEPTH_ENV = "CODEX_ANTIGRAVITY_BRIDGE_DEPTH"
STATE = Path.home() / "AppData" / "Local" / "CodexAntigravityBridge"
ENTRYPOINT = Path(globals().get("BRIDGE_ENTRYPOINT", __file__)).resolve()
HERE = ENTRYPOINT.parent
MAX_TIMEOUT = 900
GRANT_VALID_SECONDS = 300
MAX_SESSION_GRANT_SECONDS = 1800
MAX_SESSION_GRANT_USES = 10
SESSION_ID_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
Target = Literal["codex", "antigravity"]
Mode = Literal["review", "prepare", "execute"]
Effort = Literal["minimal", "low", "medium", "high", "xhigh", "max"]
PROXY_KEYS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY")
CLI_ENV = {
    "ALLUSERSPROFILE", "APPDATA", "CODEX_HOME", "COMSPEC", "HOMEDRIVE", "HOMEPATH",
    "LOCALAPPDATA", "NUMBER_OF_PROCESSORS", "OS", "PATH", "PATHEXT", "PROCESSOR_ARCHITECTURE",
    "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PUBLIC", "SYSTEMDRIVE",
    "SYSTEMROOT", "TEMP", "TMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR",
    "CODEX_CA_CERTIFICATE", "SSL_CERT_FILE", "SSL_CERT_DIR", *PROXY_KEYS,
}
PROXY_EXCLUSIONS = (
    "localhost,127.0.0.1,::1,10.*,"
    + ",".join(f"172.{segment}.*" for segment in range(16, 32))
    + ",192.168.*"
)
SECRET_PATTERN = re.compile(
    r"(?i)https://accounts\.google\.com/o/oauth2/\S+|"
    r"https?://[^\s?]+\?[^\s]*(?:access_token|refresh_token|pageToken|code_challenge)=[^\s]+|"
    r"\bBearer\s+[\w.\-]+|"
    r"\b(?:sk-(?:proj-)?[\w-]{12,}|AIza[\w-]{20,}|ya29\.[\w.-]+)|"
    r'(?i:\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)'
    r'''["']?\s*[:=]\s*["']?[^\s"',;}]+)'''
)


class Busy(Exception):
    pass


def project_dir(value: str) -> Path:
    path = Path(value)
    if not path.is_absolute() or not re.fullmatch(r"[A-Za-z]:", path.drive):
        raise ValueError("cwd must be an absolute local Windows directory")
    path = path.resolve(strict=True)
    if not re.fullmatch(r"[A-Za-z]:", path.drive):
        raise ValueError("cwd must resolve to a local Windows directory")
    if not path.is_dir() or path == Path(path.anchor):
        raise ValueError("cwd must be a project directory, below the drive root")
    return path


@contextmanager
def state_lock(filename: str, wait_seconds: float = 0):
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / filename).open("a+b") as handle:
        deadline = time.monotonic() + wait_seconds
        while True:
            handle.seek(0)
            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError as error:
                if error.errno not in (13, 36):
                    raise
                if time.monotonic() >= deadline:
                    raise Busy from error
                time.sleep(0.025)
        yield


def delegation_lock():
    # Both installations use this lock for the full lifetime of a worker.
    return state_lock("delegation.lock")


def grant_lock():
    # Revoking authorization only waits for a grant update, never for the worker.
    return state_lock("grant.lock", wait_seconds=2)


def is_nested() -> bool:
    # Invalid inherited values fail closed.
    return os.environ.get(DEPTH_ENV, "0") != "0"


def read_state(filename: str) -> dict:
    try:
        data = json.loads((STATE / filename).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    if not isinstance(data, dict):
        raise ValueError(f"Invalid local bridge state in {filename}")
    return data


def write_state(filename: str, data: dict):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=STATE,
                                         prefix=f"{filename}.", suffix=".tmp", delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(data, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        temporary.replace(STATE / filename)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def validate_session_id(target: Target, session_id: str | None):
    if session_id is None:
        return
    if target != "codex":
        raise ValueError("Named sessions require the Codex target")
    if not isinstance(session_id, str) or not SESSION_ID_PATTERN.fullmatch(session_id):
        raise ValueError("session_id must contain 1–64 ASCII letters, digits, dots, underscores or hyphens and start with a letter or digit")


def namespace(target: Target, cwd: Path, mode: Mode, session_id: str) -> str:
    return json.dumps([target, os.path.normcase(str(cwd)), mode, session_id], ensure_ascii=False)


def session_namespace(target: Target, cwd: Path, session_id: str) -> str:
    return json.dumps([target, os.path.normcase(str(cwd)), "shared", session_id], ensure_ascii=False)


def grant_status(target: Target, cwd: Path, session_id: str | None = None, *,
                 consume: bool = False) -> tuple[str, int | None]:
    with grant_lock():
        directory_scope = namespace(target, cwd, "execute", "")
        if read_state("standing-grants.json").get(directory_scope) is True:
            return "ready", None
        if session_id is None:
            # Keep the original single-grant shape for the other installation.
            grant = read_state("grant.json")
            if not grant:
                return "missing", 0
        else:
            grants = read_state("session-grants.json")
            key = namespace(target, cwd, "execute", session_id)
            grant = grants.get(key)
            if grant is None:
                return "missing", 0
        remaining = grant["expires"] - time.time()
        if remaining <= 0:
            return "expired", 0
        if session_id is None:
            if grant["target"] != target:
                return "target_mismatch", 0
            if Path(grant["cwd"]) != cwd:
                return "cwd_mismatch", 0
            if consume:
                (STATE / "grant.json").unlink()
        else:
            uses = grant["uses"]
            if type(uses) is not int or not 1 <= uses <= MAX_SESSION_GRANT_USES:
                raise ValueError("Invalid remaining uses in local session grant")
            if consume:
                if uses == 1:
                    del grants[key]
                else:
                    grant["uses"] = uses - 1
                write_state("session-grants.json", grants)
        return "ready", max(1, int(remaining))


def approval_result(target: Target, cwd: Path, reason: str, remaining: int | None = 0, *,
                    session_id: str | None = None) -> dict:
    result = {"agent": target, "cwd": str(cwd), "retry_mode": "execute"}
    if session_id is not None:
        result["session_id"] = session_id
    if reason == "ready":
        result |= {"status": "authorization_ready", "expires_in_seconds": remaining}
        if remaining is None:
            result["authorization"] = "standing"
        return result
    explanations = {
        "missing": "No local write approval is recorded.",
        "expired": "The last local write approval has expired.",
        "target_mismatch": "The active write approval is for a different agent.",
        "cwd_mismatch": "The active write approval is for a different workspace directory.",
    }
    def quote_ps(items):
        # PowerShell also treats typographic single quotes as string delimiters.
        return ["'" + re.sub(r"['‘’‚‛]", lambda quote: quote[0] * 2, item) + "'" for item in items]

    base_parts = [sys.executable, "-I", str(ENTRYPOINT), "grant", target, str(cwd)]
    parts = list(base_parts)
    if session_id is not None:
        parts.extend(["--session-id", session_id])
    standing_parts = [*base_parts, "--always"]
    return result | {
        "status": "authorization_required",
        "reason": reason,
        "error": explanations[reason],
        "powershell_command": "& " + " ".join(quote_ps(parts)),
        "standing_powershell_command": "& " + " ".join(quote_ps(standing_parts)),
        "valid_for_seconds": GRANT_VALID_SECONDS,
        "instructions": "Show the exact directory and command to the user (or standing_powershell_command for permanent directory approval). "
                        "The user runs the command locally, then retry execute with the same cwd"
                        + (" and session_id." if session_id is not None else "."),
    }


def _package_version_key(full_name: str) -> tuple[int, ...]:
    try:
        return tuple(int(part) for part in full_name.split("_")[1].split("."))
    except (IndexError, ValueError):
        return (0,)


def desktop_codex_executable(family: str) -> Path | None:
    if not isinstance(family, str) or not family.strip():
        return None
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        get_packages = kernel32.GetPackagesByPackageFamily
        get_packages.argtypes = [
            wintypes.LPCWSTR,
            ctypes.POINTER(ctypes.c_uint32),
            ctypes.POINTER(wintypes.LPWSTR),
            ctypes.POINTER(ctypes.c_uint32),
            wintypes.LPWSTR,
        ]
        get_packages.restype = ctypes.c_long
        get_path = kernel32.GetPackagePathByFullName
        get_path.argtypes = [
            wintypes.LPCWSTR,
            ctypes.POINTER(ctypes.c_uint32),
            wintypes.LPWSTR,
        ]
        get_path.restype = ctypes.c_long

        count = ctypes.c_uint32(0)
        buf_len = ctypes.c_uint32(0)
        if get_packages(family, ctypes.byref(count), None, ctypes.byref(buf_len), None) != 122 or count.value == 0:
            return None
        names = (wintypes.LPWSTR * count.value)()
        buf = ctypes.create_unicode_buffer(buf_len.value)
        if get_packages(family, ctypes.byref(count), names, ctypes.byref(buf_len), buf) != 0:
            return None

        candidates: list[tuple[tuple[int, ...], Path]] = []
        for i in range(count.value):
            full_name = names[i]
            if not full_name:
                continue
            plen = ctypes.c_uint32(0)
            if get_path(full_name, ctypes.byref(plen), None) != 122 or plen.value == 0:
                continue
            pbuf = ctypes.create_unicode_buffer(plen.value)
            if get_path(full_name, ctypes.byref(plen), pbuf) != 0:
                continue
            candidate = Path(pbuf.value) / "app" / "resources" / "codex.exe"
            if candidate.is_absolute() and candidate.is_file():
                candidates.append((_package_version_key(full_name), candidate))
        if not candidates:
            return None
        candidates.sort(key=lambda item: item[0], reverse=True)
        return candidates[0][1]
    except (OSError, AttributeError):
        return None


def resolve_executable(target: Target, config: dict[str, Any]) -> Path:
    if target == "codex":
        family = config.get("codex_desktop_family")
        if family:
            desktop = desktop_codex_executable(family)
            if desktop is not None:
                return desktop
    executable = Path(config[target])
    if not executable.is_absolute() or executable.suffix.casefold() != ".exe":
        raise ValueError(f"The {target} CLI must be an absolute Windows executable path")
    executable = executable.resolve(strict=True)
    if executable.suffix.casefold() != ".exe" or not executable.is_file():
        raise ValueError(f"Verified {target} Windows CLI was not found: {executable}")
    return executable


def cli_command(target, config, mode, model, reasoning_effort, timeout, prompt, cwd, *,
                persistent=False, thread_id=None):
    executable = resolve_executable(target, config)
    if model is not None and (
        not model.strip() or len(model) > 140 or any(ord(c) < 32 for c in model)
    ):
        raise ValueError("model must be a non-empty CLI model ID")

    if target == "codex":
        if reasoning_effort == "max":
            raise ValueError("Use a Codex-supported reasoning_effort such as high or xhigh")
        sandbox = "read-only" if mode == "review" else "workspace-write"
        command = [
            str(executable), "-a", "never", "exec", "--json",
            "--ignore-user-config", "--disable", "hooks", "--disable", "plugins",
            # Disabled entries still need a valid transport when user config is ignored.
            "-c", 'mcp_servers.antigravity_bridge={command="python.exe",enabled=false}',
            "-c", 'mcp_servers.codex_bridge={command="python.exe",enabled=false}',
            "--skip-git-repo-check",
            "--sandbox", sandbox, "--color", "never", "-c", 'windows.sandbox="unelevated"',
            "-c", f'sandbox_mode="{sandbox}"',
            "-c", 'approval_policy="never"',
            "-c", 'web_search="disabled"', "-c", 'model_provider="bridge-chatgpt-http"',
            "-c", ('model_providers.bridge-chatgpt-http={name="ChatGPT HTTPS",'
                   'base_url="https://chatgpt.com/backend-api/codex",wire_api="responses",'
                   'requires_openai_auth=true,supports_websockets=false}'),
        ]
        if not persistent:
            command.append("--ephemeral")
        # --ignore-user-config also excludes the desktop's model preferences.
        default_model = "gpt-6.3-astra"
        model = model or default_model
        if model == default_model:
            reasoning_effort = reasoning_effort or "medium"
        command.append(f"--model={model}")
        if reasoning_effort is not None:
            command += ["-c", f"model_reasoning_effort={json.dumps(reasoning_effort)}"]
        if thread_id is not None:
            # The resume subcommand has no --sandbox option. Set policy on its
            # parent and explicitly in the config overrides used for this turn.
            command += ["resume", thread_id]
        return command + ["-"], prompt.encode("utf-8")

    if reasoning_effort == "minimal":
        raise ValueError("Antigravity does not support reasoning_effort=minimal")
    denied = ["mcp(*)", "unsandboxed(*)", "execute_url(*)", "download_url(*)", "read_url(*)", "command(*)"]
    if mode == "review":
        denied.append("write_file(*)")
    file_permission = "read_file" if mode == "review" else "write_file"
    settings = {
        "toolPermission": "request-review",
        "allowNonWorkspaceAccess": False,
        "permissions": {"allow": [f"{file_permission}({cwd.as_posix()})"], "ask": [], "deny": denied},
    }
    command = [
        str(executable), "-p=", "--input-format", "stream-json", "--output-format",
        "stream-json", "--sandbox",
        "--settings", json.dumps(settings, separators=(",", ":")),
        "--print-timeout", f"{timeout}s",
        "--mode", "plan" if mode == "review" else "accept-edits",
    ]
    if model is not None:
        command.append(f"--model={model}")
    if reasoning_effort is not None:
        command += ["--effort", reasoning_effort]
    message = {"event": "user", "message": {"content": prompt}}
    return command, (json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8")


def child_environment(target, executable: Path | None = None):
    import winreg

    env = {key: value for key, value in os.environ.items() if key.upper() in CLI_ENV}
    env[DEPTH_ENV] = "1"
    if target == "codex" and executable is not None:
        bundled_dir = executable.parent
        if (bundled_dir / "rg.exe").is_file():
            path_key = next((key for key in env if key.upper() == "PATH"), "PATH")
            path_entries = [entry for entry in env.get(path_key, "").split(os.pathsep) if entry]
            if not any(entry.lower() == str(bundled_dir).lower() for entry in path_entries):
                env[path_key] = os.pathsep.join([str(bundled_dir), *path_entries])
    if target == "antigravity":
        # Match the desktop launcher even if the parent has stale proxy variables.
        for key in PROXY_KEYS:
            env.pop(key, None)
    elif any(env.get(key) for key in PROXY_KEYS[:3]):
        return env
    internet = r"Software\Microsoft\Windows\CurrentVersion\Internet Settings"
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, internet) as key:
            enabled, _ = winreg.QueryValueEx(key, "ProxyEnable")
            address, _ = winreg.QueryValueEx(key, "ProxyServer")
    except OSError:
        return env
    if not enabled or not address:
        return env
    if "://" not in address:
        address = "http://" + address
    try:
        proxy = urlsplit(address)
        if (proxy.scheme not in ("http", "https", "socks5") or not proxy.hostname
                or not proxy.port or proxy.username or proxy.password
                or proxy.path not in ("", "/") or proxy.query or proxy.fragment):
            return env
    except ValueError:
        return env
    env.update(HTTP_PROXY=address, HTTPS_PROXY=address, ALL_PROXY=address,
               NO_PROXY=PROXY_EXCLUSIONS, NODE_USE_ENV_PROXY="1")
    return env


async def run_process(target, command, payload, cwd, timeout):
    Job = runpy.run_path(str(Path(__file__).with_name("windows_job.py")))["Job"]

    env = child_environment(target, Path(command[0]) if command else None)
    job = Job()
    worker = None
    attached = False
    try:
        worker = await asyncio.create_subprocess_exec(
            sys.executable, "-I", str(ENTRYPOINT), "_worker", *command,
            cwd=cwd, env=env, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        job.attach(worker.pid)
        attached = True
        exchange = asyncio.create_task(worker.communicate(payload))
        try:
            stdout, stderr = await asyncio.wait_for(asyncio.shield(exchange), timeout)
            return worker.returncode, stdout, stderr, False
        except TimeoutError:
            job.terminate(124)
            try:
                stdout, stderr = await asyncio.wait_for(exchange, 5)
            except TimeoutError:
                stdout, stderr = b"", b""
            return worker.returncode, stdout, stderr, True
        except BaseException:
            exchange.cancel()
            raise
    finally:
        job.close()
        if worker is not None and not attached and worker.returncode is None:
            try:
                worker.kill()
            except ProcessLookupError:
                pass


def clean(text) -> str:
    if not isinstance(text, str):
        return ""
    return SECRET_PATTERN.sub("[redacted]", text)


def event_text(value) -> str:
    if isinstance(value, dict):
        value = value.get("message") or value.get("error")
    return clean(value)


def canonical_thread_id(value) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = str(UUID(value))
    except ValueError:
        return None
    return parsed if parsed == value.lower() else None


def parse_events(target, stdout, *, include_metadata=False):
    reply = error = ""
    completion = None
    events = deque(maxlen=50)
    thread_id = None
    invalid_thread = False
    usage = {}
    for line in stdout.decode("utf-8", errors="replace").splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        kind = event.get("type" if target == "codex" else "event")
        if target == "codex":
            if kind == "item.completed":
                item = event.get("item") or {}
                item_type = item.get("type")
                if item_type == "agent_message":
                    reply = item.get("text") or reply
                elif item_type not in ("reasoning", None):
                    events.append(f"{kind}:{item_type}:{item.get('status', '')}")
            elif kind in ("thread.started", "turn.started", "turn.completed", "turn.failed", "error"):
                events.append(kind)
                if kind == "thread.started":
                    observed_thread = canonical_thread_id(event.get("thread_id"))
                    if observed_thread is None or thread_id not in (None, observed_thread):
                        invalid_thread = True
                    thread_id = observed_thread
                if kind in ("turn.completed", "turn.failed"):
                    completion = kind == "turn.completed"
                    usage = {}
                    reported = event.get("usage")
                    if completion and isinstance(reported, dict):
                        for token_type in ("input_tokens", "cached_input_tokens", "output_tokens"):
                            count = reported.get(token_type)
                            if type(count) is int and count >= 0:
                                usage[token_type] = count
                if kind in ("turn.failed", "error"):
                    error = event_text(event.get("error") or event.get("message")) or error
        elif kind == "result":
            result = event.get("result") or event
            completion = result.get("status") == "SUCCESS"
            reply = result.get("response") or reply
            error = event_text(result.get("error")) or error
            events.append(f"result:{result.get('status', 'unknown')}")
        elif kind == "step_update":
            step = event.get("step_update") or {}
            if step.get("step_type") == "tool" and step.get("state") == "DONE":
                tool = step.get("tool_info") or {}
                state = "error" if tool.get("error") else "done"
                events.append(f"tool:{step.get('tool_name', 'unknown')}:{state}")
        elif kind in ("error", "tool_use", "tool_result", "init"):
            events.append(kind)
            if kind == "error":
                error = event_text(event.get("error") or event.get("message")) or error
    parsed = clean(reply), error, completion, list(events)
    if include_metadata:
        return (*parsed, thread_id, invalid_thread, usage)
    return parsed


async def delegate(target: Target, prompt, cwd, model, reasoning_effort, mode, timeout,
                   session_id: str | None = None, reset_session: bool = False):
    started = time.monotonic()
    if is_nested():
        return {"status": "recursion_blocked", "agent": target, "maximum_depth": 1}
    if not prompt.strip() or len(prompt.encode("utf-8")) > 256_000:
        return {"status": "invalid_request", "agent": target, "error": "Supply a prompt between 1 and 256000 UTF-8 bytes"}
    try:
        cwd = project_dir(cwd)
        validate_session_id(target, session_id)
        if mode not in ("prepare", "review", "execute"):
            raise ValueError("mode must be prepare, review or execute")
        if reset_session and (session_id is None or mode == "prepare"):
            raise ValueError("reset_session requires a session_id and mode=review or mode=execute")
        if mode == "prepare":
            with delegation_lock():
                return approval_result(target, cwd, *grant_status(target, cwd, session_id),
                                       session_id=session_id)
        config = json.loads((HERE / "launch.json").read_text(encoding="utf-8"))
        scope = (
            "You are an autonomous Trio specialist reviewer (read-only). Inspect the requested local project "
            "without writing or running mutating tools; rigorously verify math, algorithms, identification "
            "assumptions, edge cases, and diffs, and report concrete findings and evidence."
            if mode == "review" else
            "You are an autonomous Trio module owner within this project. Independently inspect the codebase, "
            "design the solution, edit only the files/scope explicitly assigned, run verification tests, and "
            "rigorously self-audit your math, logic, edge cases, and diff before delivering a finished module "
            "report (changed files, verification commands/results, and any remaining blockers)."
        )
        prompt = f"{scope}\n\n{prompt}"
        with delegation_lock():
            key = None
            legacy_keys = ()
            expected_thread = None
            sessions = {}
            if target == "codex" and session_id is not None:
                key = session_namespace(target, cwd, session_id)
                other_mode = "review" if mode == "execute" else "execute"
                legacy_keys = (namespace(target, cwd, mode, session_id),
                               namespace(target, cwd, other_mode, session_id))
                sessions = read_state("sessions.json")
                if not reset_session:
                    stored_key = next((candidate for candidate in (key, *legacy_keys) if candidate in sessions), None)
                    if stored_key is not None:
                        expected_thread = canonical_thread_id(sessions[stored_key])
                        if expected_thread is None:
                            raise ValueError("Invalid stored Codex thread ID. Retry with reset_session=true to start a fresh thread.")
            command, payload = cli_command(target, config, mode, model, reasoning_effort, timeout,
                                           prompt, cwd, persistent=key is not None, thread_id=expected_thread)
            if mode == "execute":
                reason, _ = grant_status(target, cwd, session_id, consume=True)
                if reason != "ready":
                    return approval_result(target, cwd, reason, session_id=session_id)
            code, stdout, stderr, timed_out = await run_process(target, command, payload, cwd, timeout)
            reply, error, completed, events, thread_id, invalid_thread, usage = parse_events(
                target, stdout, include_metadata=True
            )
            diagnostics = clean(stderr.decode("utf-8", errors="replace")).strip()[-3500:]
            unexpected_thread = key is not None and (
                invalid_thread or thread_id is None or expected_thread not in (None, thread_id)
            )
            if timed_out:
                status, error = "timeout", f"Exceeded {timeout}s; the child process tree was terminated"
            elif code != 0 or completed is not True or not reply:
                status, error = "failed", error or diagnostics or "CLI did not report a successful final reply"
            elif unexpected_thread:
                status, error = "failed", "CLI did not confirm the expected Codex thread ID"
            else:
                status = "success"
                if key is not None and (
                    reset_session or key not in sessions or any(candidate in sessions for candidate in legacy_keys)
                ):
                    # Replace or migrate the mapping only after the CLI confirms the turn and thread.
                    sessions[key] = thread_id
                    for legacy_key in legacy_keys:
                        sessions.pop(legacy_key, None)
                    try:
                        write_state("sessions.json", sessions)
                    except OSError as state_error:
                        status, error = "failed", f"CLI completed the turn but could not save the session: {clean(str(state_error))}"
            if unexpected_thread:
                reply = ""
    except Busy:
        return {"status": "delegation_blocked", "agent": target,
                "error": "The bridge already has an active delegation; nested and concurrent calls are rejected"}
    except (FileNotFoundError, ValueError) as error:
        return {"status": "invalid_request", "agent": target, "error": clean(str(error))}
    except Exception as error:
        return {"status": "launch_error", "agent": target, "error": clean(str(error))}

    result = {"status": status, "agent": target, "mode": mode, "cwd": str(cwd),
              "exit_code": code, "elapsed_seconds": round(time.monotonic() - started, 2),
              "reply": reply, "error": error if status != "success" else None,
              "log": {"events": events, "stderr_tail": diagnostics}}
    if session_id is not None:
        result.update(session_id=session_id, resumed=expected_thread is not None and not unexpected_thread)
    if thread_id is not None and not invalid_thread and not unexpected_thread:
        result["thread_id"] = thread_id
    if usage:
        result["usage"] = usage
    return result


def serve(target: Target):
    # Only a named, bundled module is loaded. Keep Python isolated (-I) for both hosts.
    dispatch = runpy.run_path(str(Path(__file__).with_name("stdio_server.py")))["serve"]
    dispatch(target, delegate, is_nested, MAX_TIMEOUT)


def main():
    if sys.argv[1:2] == ["_worker"]:
        if not is_nested():
            return 2
        payload = sys.stdin.buffer.read()
        if not payload:
            return 2
        return subprocess.run(sys.argv[2:], input=payload, shell=False, check=False).returncode

    parser = argparse.ArgumentParser(description="Local Codex and Antigravity MCP bridge")
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("serve", "grant", "revoke"):
        command = commands.add_parser(action)
        if action != "revoke":
            command.add_argument("target", choices=["codex", "antigravity"])
        if action == "grant":
            command.add_argument("cwd")
            command.add_argument("--session-id")
            command.add_argument("--always", action="store_true",
                                 help="Keep this exact directory and target approved until revoke")
            command.add_argument("--ttl", type=int,
                                 metavar="SECONDS", help=f"Grant lifetime from 1 to {MAX_SESSION_GRANT_SECONDS} seconds")
            command.add_argument("--max-uses", type=int, metavar="COUNT",
                                 help=f"Execute calls allowed, up to {MAX_SESSION_GRANT_USES} for a named Codex session")
    args = parser.parse_args()
    if args.action == "serve":
        serve(args.target)
        return 0
    if is_nested():
        parser.error("A delegated worker cannot issue or revoke grants")
    try:
        if args.action == "revoke":
            with grant_lock():
                (STATE / "grant.json").unlink(missing_ok=True)
                (STATE / "session-grants.json").unlink(missing_ok=True)
                (STATE / "standing-grants.json").unlink(missing_ok=True)
            print("Execute grants revoked.")
            return 0

        cwd = project_dir(args.cwd)
        if args.always:
            if any(value is not None for value in (args.session_id, args.ttl, args.max_uses)):
                raise ValueError("--always cannot be combined with --session-id, --ttl, or --max-uses")
            with grant_lock():
                grants = read_state("standing-grants.json")
                grants[namespace(args.target, cwd, "execute", "")] = True
                write_state("standing-grants.json", grants)
            print(f"Granted standing execute approval to {args.target} in {cwd}. Use revoke to withdraw it.")
            return 0

        args.ttl = GRANT_VALID_SECONDS if args.ttl is None else args.ttl
        args.max_uses = 1 if args.max_uses is None else args.max_uses
        validate_session_id(args.target, args.session_id)
        if not 1 <= args.ttl <= MAX_SESSION_GRANT_SECONDS:
            raise ValueError(f"--ttl must be between 1 and {MAX_SESSION_GRANT_SECONDS} seconds")
        if not 1 <= args.max_uses <= MAX_SESSION_GRANT_USES:
            raise ValueError(f"--max-uses must be between 1 and {MAX_SESSION_GRANT_USES}")
        if args.max_uses > 1 and args.session_id is None:
            raise ValueError("--max-uses greater than 1 requires --session-id")

        # Keep legacy grant creation serialized against older bridge versions,
        # which consume grant.json using only the shared delegation lock.
        with delegation_lock(), grant_lock():
            now = time.time()
            if args.session_id is None:
                write_state("grant.json", {"target": args.target, "cwd": str(cwd),
                                            "expires": now + args.ttl})
            else:
                grants = read_state("session-grants.json")
                grants = {key: grant for key, grant in grants.items() if grant["expires"] > now}
                key = namespace(args.target, cwd, "execute", args.session_id)
                grants[key] = {"expires": now + args.ttl, "uses": args.max_uses}
                write_state("session-grants.json", grants)
        if args.session_id is None and args.ttl == GRANT_VALID_SECONDS:
            print(f"Granted one execute call to {args.target} in {cwd} for the next five minutes.")
        else:
            scope = f" (session {args.session_id})" if args.session_id is not None else ""
            noun = "call" if args.max_uses == 1 else "calls"
            print(f"Granted {args.max_uses} execute {noun} to {args.target} in {cwd}{scope} for {args.ttl} seconds.")
    except Busy:
        parser.error("Bridge authorization state is busy" if args.action == "revoke" else "A delegated job is still running")
    except (ValueError, OSError) as error:
        parser.error(str(error))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
