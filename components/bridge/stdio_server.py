"""Small stdio transport for the two single-tool bridges. No Python packages required."""
import asyncio
import json
import sys

VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")


def schema(target, limit):
    props = {
        "prompt": {"type": "string", "minLength": 1},
        "cwd": {"type": "string", "minLength": 1},
        "model": {"type": ["string", "null"]},
        "reasoning_effort": {"enum": [None, "minimal", "low", "medium", "high", "xhigh", "max"]},
        "mode": {"type": "string", "enum": ["review", "prepare", "execute"], "default": "review"},
        "timeout": {"type": "integer", "minimum": 1, "maximum": limit, "default": 240},
    }
    if target == "codex":
        props.update(session_id={"type": ["string", "null"]}, reset_session={"type": "boolean", "default": False})
    desc = ("Read-only review by default. Use prepare to check authorization, execute only after a "
            "user grant. Keep cwd stable. Inspect status and reply. ")
    return {"name": "agent_codex" if target == "codex" else "ask_antigravity",
            "description": desc + ("Reuse session_id for one module; check thread_id and usage."
                                   if target == "codex" else "One self-contained Antigravity request, no session resume."),
            "inputSchema": {"type": "object", "properties": props, "required": ["prompt", "cwd"],
                            "additionalProperties": False}}


def validate(args, props, limit):
    if not isinstance(args, dict) or set(args) - set(props):
        return False
    for key in ("prompt", "cwd"):
        if not isinstance(args.get(key), str) or not args[key].strip():
            return False
    for key in ("model", "session_id"):
        if args.get(key) is not None and not isinstance(args[key], str):
            return False
    timeout = args.get("timeout", 240)
    return (type(timeout) is int and 1 <= timeout <= limit and
            type(args.get("reset_session", False)) is bool and
            args.get("mode", "review") in props["mode"]["enum"] and
            args.get("reasoning_effort") in props["reasoning_effort"]["enum"])


def serve(target, delegate, is_nested, limit):
    tool = schema(target, limit)
    props = tool["inputSchema"]["properties"]

    def reply(req):
        method = req.get("method")
        params = req.get("params", {})
        if req.get("jsonrpc") != "2.0" or not isinstance(params, dict):
            return {"error": {"code": -32600, "message": "Invalid request"}}
        if method == "initialize":
            version = params.get("protocolVersion")
            return {"result": {"protocolVersion": version if version in VERSIONS else VERSIONS[0],
                               "capabilities": {"tools": {}},
                               "serverInfo": {"name": "delegate-to-" + target, "version": "1.0.0"}}}
        if method == "ping":
            return {"result": {}}
        if method == "tools/list":
            return {"result": {"tools": [] if is_nested() else [tool]}}
        if method != "tools/call":
            return {"error": {"code": -32601, "message": "Method not found"}}
        args = params.get("arguments")
        if is_nested() or params.get("name") != tool["name"] or not validate(args, props, limit):
            return {"error": {"code": -32602, "message": "Invalid arguments or unavailable tool"}}
        result = asyncio.run(delegate(target, args["prompt"], args["cwd"], args.get("model"),
                                      args.get("reasoning_effort"), args.get("mode", "review"),
                                      args.get("timeout", 240), args.get("session_id"), args.get("reset_session", False)))
        return {"result": {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}],
                           "structuredContent": result}}

    for line in sys.stdin.buffer:
        ident = None
        try:
            req = json.loads(line)
            if not isinstance(req, dict):
                raise ValueError
            if "id" not in req:  # notifications must never dispatch tools
                continue
            ident = req["id"]
            response = reply(req)
        except (ValueError, RecursionError):
            response = {"error": {"code": -32700, "message": "Malformed request"}}
        except Exception:
            response = {"error": {"code": -32603, "message": "Bridge error; check the original task before retrying"}}
        print(json.dumps({"jsonrpc": "2.0", "id": ident, **response}, ensure_ascii=True), flush=True)
