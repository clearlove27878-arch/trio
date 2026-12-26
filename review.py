"""One read-only call via the installed bridge, preserving its lock and identity checks."""
import asyncio, json, runpy, sys
from pathlib import Path

home = Path.home()
bridge = home / ".gemini/config/codex-bridge/bridge.py"
if sys.argv[1:] in (["--probe"], ["--wait-idle"]):
    import time
    # Never infer busy from existence of the persistent lock file.
    api = runpy.run_path(str(bridge))
    if api["is_nested"]():
        sys.exit("nested")
    deadline = time.monotonic() + (4 if sys.argv[1] == "--wait-idle" else 0)
    while True:
        try:
            with api["delegation_lock"]():
                pass
        except api["Busy"]:
            if time.monotonic() < deadline:
                time.sleep(.4)
                continue
            print("busy")
        except PermissionError:
            # A restricted terminal can still use the original MCP lock.
            print("unavailable")
        else:
            print("ready")
        break
    sys.exit(0)
req = json.load(sys.stdin.buffer)
target = req["target"]
if target not in ("codex", "antigravity"):
    raise ValueError("unexpected target")
timeout = req["timeout_seconds"]
if type(timeout) is not int or not 30 <= timeout <= 900:
    raise ValueError("invalid review timeout")
entry = home / "Documents/Codex/tools/antigravity-bridge/bridge.py" if target == "antigravity" else bridge
api = runpy.run_path(str(bridge), init_globals={"BRIDGE_ENTRYPOINT": str(entry)})
model, effort = req.get("model"), req.get("effort")
# Most agy IDs encode the tier. Only send a separate flag for unqualified IDs.
if target == "antigravity" and model and effort and model.endswith("-" + effort):
    effort = None
reply = asyncio.run(api["delegate"](target, req["prompt"], req["cwd"], model, effort, "review",
                                  min(timeout, api.get("MAX_TIMEOUT", 900))))
print(json.dumps({k:reply.get(k) for k in ("status","reply","elapsed_seconds","usage","error")}, ensure_ascii=True))
