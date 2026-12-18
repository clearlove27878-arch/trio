"""One read-only call via the installed bridge, preserving its lock and identity checks."""
import asyncio, json, runpy, sys
from pathlib import Path

home = Path.home()
bridge = home / ".gemini/config/codex-bridge/bridge.py"
req = json.load(sys.stdin.buffer)
target = req["target"]
if target not in ("codex", "antigravity"):
    raise ValueError("unexpected target")
entry = home / "Documents/Codex/tools/antigravity-bridge/bridge.py" if target == "antigravity" else bridge
api = runpy.run_path(str(bridge), init_globals={"BRIDGE_ENTRYPOINT": str(entry)})
model, effort = req.get("model"), req.get("effort")
# Most agy IDs encode the tier. Only send a separate flag for unqualified IDs.
if target == "antigravity" and model and effort and model.endswith("-" + effort):
    effort = None
reply = asyncio.run(api["delegate"](target,req["prompt"],req["cwd"],model,effort,"review",180))
print(json.dumps({k:reply.get(k) for k in ("status","reply","elapsed_seconds","usage","error")}, ensure_ascii=True))
