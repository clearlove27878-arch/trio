"""Codex's existing Antigravity MCP entry point."""
from pathlib import Path
from runpy import run_path


if __name__ == "__main__":
    shared = Path.home() / ".gemini" / "config" / "codex-bridge" / "bridge.py"
    run_path(str(shared), init_globals={"BRIDGE_ENTRYPOINT": __file__}, run_name="__main__")
