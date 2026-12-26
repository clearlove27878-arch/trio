"""Per-user Windows installer. Never import or migrate another profile's state."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import tomllib
import venv

SOURCE = Path(__file__).resolve().parents[1]
PARTS = SOURCE / "components"
HOME = Path.home()
LOCAL = HOME / "AppData/Local"
ROOT = LOCAL / "TrioDesktop"
TRIO = ROOT / "Trio"
MONITOR = ROOT / "CodexMonitor"
RUNTIME = LOCAL / "CodexAntigravityBridge"
PYTHON = RUNTIME / ".venv/Scripts/python.exe"
GEM = HOME / ".gemini/config"
CODEX = HOME / ".codex"
TOOLS = HOME / "Documents/Codex/tools"
FORWARD = TOOLS / "antigravity-bridge"
REVERSE = GEM / "codex-bridge"
TEXT = GEM / "deepseek-mcp"
HARNESS = TOOLS / "deepseek-bridge"
RECEIPT = ROOT / "installed.json"
DEPTH = "CODEX_ANTIGRAVITY_BRIDGE_DEPTH"
DS_TOOLS = ["deepseek_start", "deepseek_status", "deepseek_cancel", "deepseek_doctor"]
CORE = """trio.mjs core.mjs adapters.mjs module-files.mjs review.py module_turn.py
planner/catalog.mjs planner/limits.mjs planner/models.mjs planner/router.mjs
components/bridge/windows_job.py README.md docs/antigravity.png docs/codex.png""".split()
PANEL = """Panel.cs HiveVisuals.cs HiveBoard.cs HiveDetails.cs AntigravityButton.cs build.ps1
assets/LICENSE.txt assets/codex.png assets/antigravity.png assets/deepseek.png""".split()
METER = "LICENSE Lucide-LICENSE.txt quota.cjs forecast.cjs usage-cache.cjs model-rates.cjs codex-start.ps1".split()
DS = "admin.mjs worker.mjs guard.mjs server.mjs package.json".split() + [
    f"lib/{m}.mjs" for m in "core codex-consent dsh jobs lock protocol runner security".split()]
HOOK = ["server.mjs", "credential-cli.mjs"] + [
    f"lib/{m}.mjs" for m in "credential deepseek guard-hook proxy security sessions".split()]


def encoded(data):
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read(file):
    return file.read_bytes() if file.exists() else None


def unique(pairs):
    result = {}
    for k, v in pairs:
        if k in result:
            raise ValueError("Duplicate key in existing JSON config")
        result[k] = v
    return result


def obj(raw):
    return json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique) if raw and raw.strip() else {}


def checked(file):
    if not file.is_relative_to(HOME) or ".." in file.parts:
        raise ValueError(f"Unexpected target: {file}")
    for p in (file, *file.parents):
        if p == HOME:
            break
        try:
            info = p.lstat()
        except FileNotFoundError:
            continue
        if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError(f"Linked target, review manually: {p}")
        if p == file and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
            raise ValueError(f"Unexpected target type: {p}")
    return file


def put(file, data, old):
    checked(file)
    file.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=file.parent, prefix=".trio-", delete=False) as f:
        temp = Path(f.name)
        f.write(data)
    try:
        if read(file) != old:
            raise ValueError(f"Changed during installation: {file}")
        if old is None:
            temp.rename(file)  # on Windows this never replaces a concurrent creator
        else:
            temp.replace(file)
    finally:
        temp.unlink(missing_ok=True)


def run(*cmd, timeout=60, stdin=None):
    proc = subprocess.run(list(map(str, cmd)), capture_output=True, input=stdin, timeout=timeout,
                          creationflags=subprocess.CREATE_NO_WINDOW)
    if proc.returncode:
        reason = (proc.stderr or proc.stdout).decode("utf-8", "replace")[-650:]
        raise RuntimeError(f"{Path(cmd[0]).name} failed ({proc.returncode}): {reason}")
    return proc.stdout


def find(explicit, name, fallback=None):
    candidates = [explicit] if explicit else [fallback, shutil.which(name)]
    for item in candidates:
        if item and Path(item).is_absolute() and Path(item).is_file():
            if Path(item).name.lower() != name:
                raise ValueError(f"Expected {name}")
            return str(Path(item))
    if explicit:
        raise ValueError(f"Missing {name} at the supplied absolute path")
    return ""


def merge_json(raw, additions, field=None):
    document = obj(raw)
    target = document.setdefault(field, {}) if field else document
    if not isinstance(target, dict):
        raise ValueError("Invalid MCP configuration")
    for key, value in additions.items():
        if key in target and target[key] != value:
            raise ValueError(f"Existing configuration differs: {key}")
        target[key] = value
    return raw if raw and obj(raw) == document else encoded(document)


def merge_toml(raw, additions):
    parsed = tomllib.loads((raw or b"").decode("utf-8-sig"))
    servers = parsed.get("mcp_servers", {})
    result = raw or b""
    for key, value in additions.items():
        if key in servers:
            if servers[key] != value:
                raise ValueError(f"Existing configuration differs: {key}")
            continue
        lines = ["", f"[mcp_servers.{key}]"]
        lines.extend(f"{name} = {json.dumps(v, ensure_ascii=False)}" for name, v in value.items())
        result += ("\n" + "\n".join(lines) + "\n").encode()
    if tomllib.loads(result.decode("utf-8-sig")) != parsed | {"mcp_servers": servers | additions}:
        raise ValueError("Unrelated TOML settings changed")
    return result


def registrations(node):
    def bridge(directory, name, tool, codex_host):
        entry = dict(command=str(PYTHON), args=["-I", "-B", str(directory / "bridge.py"), "serve", name])
        if codex_host:
            entry.update(enabled_tools=[tool], env_vars=[DEPTH], startup_timeout_sec=30, tool_timeout_sec=920)
        else:
            entry.update(enabledTools=[tool], timeoutSeconds=920)
        return entry
    codex = {
        "antigravity_bridge": bridge(FORWARD, "antigravity", "ask_antigravity", True),
        "deepseek_harness": dict(command=node, args=[str(HARNESS / "server.mjs"), "--codex-thread-policy"],
                                 enabled_tools=["deepseek_consent", *DS_TOOLS], startup_timeout_sec=30,
                                 tool_timeout_sec=180, env_vars=["CODEX_CLI_PATH", DEPTH]),
    }
    gem = {
        "codex_bridge": bridge(REVERSE, "codex", "agent_codex", False),
        "deepseek_harness": dict(command=node, args=[str(HARNESS / "server.mjs")],
                                 enabledTools=DS_TOOLS, timeoutSeconds=195),
        "deepseek_MCP": dict(command=node, args=[str(TEXT / "server.mjs")],
                             enabledTools=["ask_deepseek"], timeoutSeconds=380),
    }
    hooks = {"deepseek-mcp-guard": {"enabled": True, "PreToolUse": [
        {"matcher": "^(call_mcp_tool|mcp_.*)$", "hooks": [
            {"type": "command", "command": str(TEXT / "guard-hook.cmd"), "timeout": 10}]}]}}
    return codex, gem, hooks


def build():
    with tempfile.TemporaryDirectory(prefix="trio-build-") as temp:
        root = Path(temp)
        for dest, src, names in [("Trio", SOURCE, PANEL),
                                 ("CodexMonitor", PARTS / "monitor", ["Monitor.cs", "LocalReader.cs", "build.ps1"])]:
            for name in names:
                file = root / dest / name
                file.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src / name, file)
        run(Path(os.environ["WINDIR"]) / "System32/WindowsPowerShell/v1.0/powershell.exe",
            "-NoProfile", "-NonInteractive", "-File", root / "Trio/build.ps1", "-WithMonitor")
        return {TRIO / "Trio.exe": (root / "Trio/Trio.exe").read_bytes(),
                MONITOR / "CodexMonitor.exe": (root / "CodexMonitor/CodexMonitor.exe").read_bytes()}


def describe(node, args):
    codex = find(args.codex, "codex.exe", LOCAL / "Programs/OpenAI/Codex/bin/codex.exe")
    agy = find(args.agy, "agy.exe", LOCAL / "agy/bin/agy.exe")
    desktop = LOCAL / "Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd"
    dsh = find(args.dsh, "dsh.cmd", desktop if desktop.is_file() else HOME / "AppData/Roaming/npm/dsh.cmd")
    clients = {"codex": codex, "antigravity": agy}
    generated = obj(run(node, PARTS.parent / "installer/render.mjs", TRIO, HOME, HARNESS, codex, dsh))
    if args.dsh and not generated["settings"]["dshCli"]:
        raise ValueError("Unrecognized or incomplete DSH launcher. Check the official dsh.cmd and its entry.")
    dsh = generated["settings"]["dshCli"]
    files = {Path(e["file"]): e["body"].encode() for e in generated["entries"]}
    for dst, src, names in [(TRIO, SOURCE, CORE), (MONITOR, PARTS / "monitor", METER),
                            (HARNESS, PARTS / "harness", DS), (TEXT, PARTS / "text", HOOK),
                            (REVERSE, PARTS / "bridge", ["bridge.py", "stdio_server.py", "windows_job.py"])]:
        for name in names:
            files[dst / name] = (src / name).read_bytes()
    files[FORWARD / "bridge.py"] = (PARTS / "bridge/antigravity-launcher.py").read_bytes()
    for directory in (FORWARD, REVERSE):
        files[directory / "launch.json"] = encoded(clients)
    # The guard command has no caller-controlled arguments. Use the same Node as the installer.
    files[TEXT / "guard-hook.cmd"] = ('@echo off\r\n"' + node.replace("%", "%%") +
                                       '" "%~dp0lib\\guard-hook.mjs"\r\n').encode("mbcs")
    for directory in (TRIO, MONITOR):
        files[directory / "node.path"] = node.encode()
    return files, generated["settings"], {**clients, "dsh": dsh}

def plan(node, args):
    files, settings, clients = describe(node, args)
    prior = obj(read(checked(RECEIPT)))
    owned = prior.get("files", {})
    changes, hashes = {}, {}
    # Only update an unchanged installer-owned file. Never adopt existing user files.
    def managed(file, data):
        old = read(checked(file))
        key = str(file.relative_to(HOME))
        if old is not None and owned.get(key) != digest(old):
            if old != data:
                raise ValueError(f"Existing unmanaged or edited file: {file}")
            return
        hashes[key] = digest(data)
        if old != data:
            changes[file] = (old, data)

    for file, data in files.items():
        managed(file, data)
    config = checked(HARNESS / "settings.json")
    if not config.exists():
        changes[config] = (None, encoded(settings))
    else:
        old = config.read_bytes()
        current = obj(old)
        if not isinstance(current.get("allowedWorkspaces"), list):
            raise ValueError("Review existing DeepSeek settings before installing")
        if prior and (args.dsh or args.codex or not current.get("dshCli") or not current.get("codexCommand")):
            for key, explicit in (("dshCli", args.dsh), ("codexCommand", args.codex)):
                if settings[key] and (explicit or not current.get(key)):
                    current[key] = settings[key]
            if obj(old) != current:
                changes[config] = old, encoded(current)
    codex, gem, hooks = registrations(node)
    for file, merge in [(CODEX / "config.toml", lambda raw: merge_toml(raw, codex)),
                        (GEM / "mcp_config.json", lambda raw: merge_json(raw, gem, "mcpServers")),
                        (GEM / "hooks.json", lambda raw: merge_json(raw, hooks))]:
        old = read(checked(file))
        after = merge(old)
        if old != after:
            changes[file] = old, after
    # Make default routing explicit, without changing any existing authorization or tool policy.
    for file, peer in [(CODEX / "AGENTS.md", "Antigravity / Gemini / Neon / Helium / Hydrogen"),
                       (GEM / "GEMINI.md", "Codex / Astra / Luna")]:
        raw = read(checked(file))
        label = "<!-- trio-desktop v1 -->"
        rule = (label + "\n用户明确委派给 " + peer + " 或 DeepSeek / DS / DSH 时，先读 trio 技能，"
                "无需前缀。咨询、引用和配置不派发。仅原主会话可委派。DS 默认关闭，须用户明确授权，"
                "仅本对话有效，停用立即停止。DS 写入前须登记精确项目并审批计划。"
                "只有确认尚未发出的步骤可按技能回退原生 MCP。超时、状态不明或权限拒绝不重发。"
                "\n<!-- /trio-desktop -->\n")
        text = (raw or b"").decode("utf-8-sig").replace("\r\n", "\n")
        if label in text or "<!-- /trio-desktop -->" in text:
            if rule.strip() not in text:
                raise ValueError(f"Modified Trio instructions: {file}")
        else:
            changes[file] = raw, (raw or b"") + ("\n\n" + rule).encode()
    checked(PYTHON)
    if (RUNTIME / ".venv").exists() and (not prior or not PYTHON.is_file()):
        raise ValueError("Existing bridge environment not managed by this installation. Keep it and use setup.mjs for skills only.")
    if not args.apply:
        return changes, clients
    build_id = digest(b"\0".join((SOURCE / f).read_bytes() for f in PANEL) +
                      b"".join((PARTS / "monitor" / f).read_bytes() for f in ("Monitor.cs", "LocalReader.cs", "build.ps1")))
    binaries = [TRIO / "Trio.exe", MONITOR / "CodexMonitor.exe"]
    if prior.get("build") == build_id and all(checked(f).is_file() for f in binaries):
        for file in binaries:
            key = str(file.relative_to(HOME))
            if owned.get(key) != digest(file.read_bytes()):
                raise ValueError(f"Modified binary: {file}")
            hashes[key] = owned[key]
    else:
        for file, data in build().items():
            managed(file, data)
    record = encoded(dict(version=1, files=hashes, build=build_id))
    old = read(RECEIPT)
    if record != old:
        changes[RECEIPT] = old, record
    return changes, clients


def verify(node):
    if not checked(PYTHON).is_file():
        raise ValueError("Bridge Python is missing")
    doc = obj(read(checked(RECEIPT)))
    if not doc.get("files"):
        raise ValueError("Trio is not installed")
    for entry in (HARNESS / "settings.json", CODEX / "AGENTS.md", GEM / "GEMINI.md"):
        if not checked(entry).is_file():
            raise ValueError(f"Missing installation configuration: {entry}")
    run(node, "--input-type=module", "-e",
        "import {readSettings} from '" + (PARTS / "harness/lib/core.mjs").as_uri().replace("'", "%27") +
        "';readSettings(process.argv[1],{mustExist:true})", HARNESS)
    for name, expected in doc["files"].items():
        file = checked(HOME / name)
        if not file.is_file() or digest(file.read_bytes()) != expected:
            raise ValueError(f"Installed file missing or changed: {file}")
    codex, gem, hooks = registrations(node)
    for file, merge in [(CODEX / "config.toml", lambda raw: merge_toml(raw, codex)),
                        (GEM / "mcp_config.json", lambda raw: merge_json(raw, gem, "mcpServers")),
                        (GEM / "hooks.json", lambda raw: merge_json(raw, hooks))]:
        original = checked(file).read_bytes()
        if merge(original) != original:
            raise ValueError(f"Missing registration: {file}")
    # Never execute a command taken from a user's unrelated MCP configuration.
    for host, entries in (("codex", codex), ("antigravity", gem)):
        for name, entry in entries.items():
            requests = [
                {"jsonrpc": "2.0", "id": 1, "method": "initialize",
                 "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                            "clientInfo": {"name": host, "version": "1.0"}}},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}]
            payload = b"".join(json.dumps(q).encode() + b"\n" for q in requests)
            out = run(entry["command"], *entry["args"], stdin=payload, timeout=15)
            replies = {x["id"]: x for x in map(json.loads, out.splitlines()) if "id" in x}
            actual = {t["name"] for t in replies.get(2, {}).get("result", {}).get("tools", [])}
            if "result" not in replies.get(1, {}) or actual != set(entry.get("enabled_tools", entry.get("enabledTools"))):
                raise ValueError(f"Unexpected MCP tools for {host}/{name}: {sorted(actual)}")
    probe = run(PYTHON, "-I", "-B", TRIO / "review.py", "--probe", timeout=10).strip()
    if probe not in (b"ready", b"busy"):
        raise ValueError("Bridge probe failed")
    result = obj(run(node, "--no-warnings", TRIO / "trio.mjs", "doctor"))
    if not result["ok"]:
        raise ValueError(f"Failed local checks: {result['checks']}")
    info = result["readiness"]
    return {"verified": True, "mcp": 5, "checks": result["checks"], "readiness": info,
            "modelCalls": 0, "panel": str(TRIO / "Trio.exe"), "monitor": str(MONITOR / "CodexMonitor.exe")}


def install(node, args):
    if args.verify:
        return verify(node)
    changes, clients = plan(node, args)
    if not args.apply:
        return {"preview": True, "root": str(ROOT), "clients": clients, "pending": len(changes),
                "build": ["Trio.exe", "CodexMonitor.exe"], "configs": [str(f) for f in changes
                if f.suffix == ".toml" or f.name in ("mcp_config.json", "hooks.json", "AGENTS.md", "GEMINI.md")]}
    fresh = not PYTHON.is_file()
    created_env = False
    applied = []
    try:
        if fresh:
            # No pip, no system packages, no modification to global Python.
            (RUNTIME / ".venv").mkdir(parents=True, exist_ok=False)
            created_env = True
            venv.EnvBuilder(with_pip=False).create(RUNTIME / ".venv")
        for file, (old, data) in changes.items():
            put(file, data, old)
            applied.append(file)
        result = verify(node)
        return {**result, "changed": len(changes), "clients": clients}
    except BaseException:
        for file in reversed(applied):
            old, new = changes[file]
            if read(checked(file)) == new:
                if old is None:
                    file.unlink()
                else:
                    put(file, old, new)
        if created_env and (RUNTIME / ".venv").resolve() == RUNTIME / ".venv":
            shutil.rmtree(RUNTIME / ".venv", ignore_errors=True)
        raise


def main():
    parser = argparse.ArgumentParser()
    flags = parser.add_mutually_exclusive_group()
    flags.add_argument("--apply", action="store_true")
    flags.add_argument("--verify", action="store_true")
    for name in ("node", "codex", "agy", "dsh"):
        parser.add_argument("--" + name)
    args = parser.parse_args()
    if os.name != "nt" or sys.version_info < (3, 11) or sys.maxsize < 2**32:
        raise ValueError("Windows x64 with Python 3.11+ is required")
    if os.environ.get(DEPTH, "0") != "0":
        raise ValueError("Run setup from your own terminal, outside nested delegations")
    if os.environ.get("CODEX_HOME") and Path(os.environ["CODEX_HOME"]) != CODEX:
        raise ValueError("Nonstandard CODEX_HOME. Review your target profile before installing.")
    node = find(args.node, "node.exe")
    if not node or int(run(node, "-p", "process.versions.node.split('.')[0]")) < 24:
        raise ValueError("Install Node.js 24+ first")
    print(json.dumps(install(node, args), indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
