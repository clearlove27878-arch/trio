"""Offline Windows acceptance. No account, network service, real model, or global installs."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib
import uuid

ROOT = Path(__file__).resolve().parents[1]
NODE = Path(shutil.which("node.exe")).resolve()
SYSTEM = Path(os.environ["WINDIR"])
PS = SYSTEM / "System32/WindowsPowerShell/v1.0/powershell.exe"
CSC = SYSTEM / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"


def test(root):
    workspace = root / "work"
    home = root / "新用户 A"
    local = home / "AppData/Local"
    codex = home / ".codex"
    gem = home / ".gemini/config"
    product = local / "TrioDesktop"
    installed = product / "Trio"
    python = local / "CodexAntigravityBridge/.venv/Scripts/python.exe"
    temp = root / "temp"
    bin_dir = home / "apps"
    for folder in (workspace, local, codex, gem, bin_dir, temp):
        folder.mkdir(parents=True, exist_ok=True)
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "WINDIR", "SYSTEMROOT", "SYSTEMDRIVE", "COMSPEC", "PROGRAMFILES", "PROGRAMFILES(X86)",
        "PROGRAMW6432", "PROGRAMDATA", "PATHEXT", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"}}
    env.update(USERPROFILE=str(home), HOME=str(home), LOCALAPPDATA=str(local), APPDATA=str(home / "AppData/Roaming"),
               CODEX_HOME=str(codex), TMP=str(temp), TEMP=str(temp), CODEX_THREAD_ID=str(uuid.uuid4()),
               PATH=os.pathsep.join(map(str, [bin_dir, NODE.parent, SYSTEM / "System32", SYSTEM, PS.parent])),
               CODEX_MONITOR_OFFLINE="1")

    def execute(*cmd, data=None, fail=False, extra=None, timeout=50):
        out = subprocess.run(list(map(str, cmd)), input=data, cwd=workspace, env=env | (extra or {}),
                             capture_output=True, timeout=timeout, creationflags=subprocess.CREATE_NO_WINDOW)
        if (out.returncode == 0) == fail:
            raise AssertionError((Path(cmd[0]).name, out.returncode, (out.stderr + out.stdout)[-1400:].decode("utf8", "replace")))
        return out.stdout

    def setup(*flags, fail=False):
        result = execute(PS, "-NoProfile", "-NonInteractive", "-File", ROOT / "install.ps1",
                         "-Node", NODE, "-Python", sys.executable, *flags, fail=fail)
        return None if fail else json.loads(result)

    def trio(*args, payload=None):
        output = execute(NODE, "--no-warnings", installed / "trio.mjs", *args,
                         data=json.dumps(payload).encode() if payload else None)
        return json.loads(output)

    def rpc(entry, method, params, extra=None):
        requests = [{"jsonrpc": "2.0", "id": 1, "method": "initialize",
                     "params": {"protocolVersion": "2025-06-18", "clientInfo": {"name": "fixture", "version": "1.0"}}},
                    {"jsonrpc": "2.0", "method": "notifications/initialized"},
                    {"jsonrpc": "2.0", "id": 2, "method": method, "params": params}]
        out = execute(entry["command"], *entry["args"], extra=extra,
                      data=b"".join(json.dumps(x).encode() + b"\n" for x in requests))
        return next(r for r in map(json.loads, out.splitlines()) if r.get("id") == 2)

    # Assert that both interpreter APIs actually see the fresh profile before invoking setup.
    assert json.loads(execute(sys.executable, "-I", "-c", "import json,pathlib; print(json.dumps(str(pathlib.Path.home())))")) == str(home)
    assert json.loads(execute(NODE, "-p", "JSON.stringify(require('node:os').homedir())")) == str(home)
    toml = codex / "config.toml"
    ag = gem / "mcp_config.json"
    toml.write_bytes(b'# preserve me\r\nmodel = "fixture"\r\n[mcp_servers.keep]\r\ncommand = "keep"\r\n')
    ag.write_bytes(b'{"mcpServers":{"keep":{"command":"keep"}},"theme":"custom"}')
    original = toml.read_bytes(), ag.read_bytes()
    assert setup()["preview"] and not product.exists()
    assert original == (toml.read_bytes(), ag.read_bytes())
    ag.write_bytes(b'{"mcpServers":{"codex_bridge":{"command":"custom"}}}')
    setup("-Apply", fail=True)
    assert not product.exists() and toml.read_bytes() == original[0]
    ag.write_bytes(original[1])
    print("PASS preview, clean user isolation, conflict protection", flush=True)

    result = setup("-Apply")
    assert result["verified"] and result["mcp"] == 5
    assert not any(result["readiness"].values()), result["readiness"]
    assert not list(home.rglob("*.dpapi"))
    assert setup("-Apply")["changed"] == 0
    assert json.loads(ag.read_bytes())["mcpServers"]["keep"] == {"command": "keep"}
    assert toml.read_bytes().startswith(original[0])
    assert not (python.parents[1] / "Lib/site-packages/pip").exists()
    print("PASS empty machine, 5 MCP handshakes, no secrets, idempotent install", flush=True)

    execute(CSC, "/nologo", "/target:exe", "/r:System.Web.Extensions.dll",
            "/out:" + str(bin_dir / "agy.exe"), ROOT / "checks/fake-cli.cs")
    shutil.copyfile(bin_dir / "agy.exe", bin_dir / "codex.exe")
    stub = bin_dir / "dsh.cmd"
    stub.write_bytes(b'@echo off\r\nexit /b 9\r\n')
    setup("-Apply", "-Dsh", stub, fail=True)
    entry = bin_dir / "node_modules/@deepseek-ai/dsh/lib/bin.js"
    entry.parent.mkdir(parents=True)
    entry.write_bytes(b"throw Error('offline fixture is not a model');")
    stub.write_bytes(b'@echo off\r\nnode "%~dp0node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n')
    # Pin the two fixtures explicitly. Never use global launchers.
    updated = setup("-Apply", "-Codex", bin_dir / "codex.exe", "-Antigravity", bin_dir / "agy.exe", "-Dsh", stub)
    assert updated["readiness"]["codexCLI"] and updated["readiness"]["antigravityCLI"]
    assert updated["readiness"]["harnessCLI"] and not updated["readiness"]["harnessCredentialFile"]
    assert setup("-Verify")["verified"]
    assert "trio-desktop v1" in (gem / "GEMINI.md").read_text(encoding="utf-8")
    assert "trio-desktop v1" in (codex / "AGENTS.md").read_text(encoding="utf-8")
    # The reparse-point guard stats every ancestor up to the volume root. Allow
    # metadata reads, restrict all writes to this new home and forbid child processes.
    execute(NODE, "--permission", "--allow-fs-read=*", "--allow-fs-write=" + str(home),
            "--input-type=module", "-e", r"""
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
const root=process.env.USERPROFILE;
const harness=path.join(root,'Documents/Codex/tools/deepseek-bridge');
const load=file=>import(pathToFileURL(path.join(harness,'lib',file+'.mjs')));
const {readSettings}=await load('core');
const {resolveDsh,ensureDshHome,buildDshArgs}=await load('dsh');
const {validateStartArgs}=await load('protocol');
const {isEnabled,requireConsent}=await load('codex-consent');
const settings=readSettings(harness,{mustExist:true});
assert.deepEqual(settings.allowedWorkspaces,[]);
assert.equal(isEnabled(harness,process.env.CODEX_THREAD_ID),false);
assert.throws(()=>requireConsent(harness,process.env.CODEX_THREAD_ID), {code:'codex_consent_required'});
const launch=resolveDsh(settings);
const homePaths=ensureDshHome(settings);
for(const mode of ['plan','write']){
  const args=buildDshArgs(launch,{mode,homePaths});
  assert.equal(args[args.indexOf('--permission-mode')+1],mode==='plan'?'read-only':'workspace-write');
}
const req={workspace:process.cwd(),task:'Only result.txt',constraints:[],acceptance:['119'],mode:'write'};
assert.throws(()=>validateStartArgs(req));
assert.deepEqual(validateStartArgs({...req,allowFiles:['result.txt']}).allowFiles,['result.txt']);
const {handleRpcMessage}=await import(pathToFileURL(path.join(root,'.gemini/config/deepseek-mcp/server.mjs')));
const rpc={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'ask_deepseek',arguments:{text:'fixture'}}};
const res=await handleRpcMessage(rpc,{callDeepSeekImpl:async data=>({ok:true,reply:data.text})});
assert.equal(JSON.parse(res.result.content[0].text).reply,'fixture');
""")
    print("PASS installed text fixture, no default consent, isolated plan/write settings and file restrictions", flush=True)
    forward = tomllib.loads(toml.read_text(encoding="utf-8"))["mcp_servers"]
    reverse = json.loads(ag.read_bytes())["mcpServers"]
    for e in (forward["antigravity_bridge"], reverse["codex_bridge"], forward["deepseek_harness"],
              reverse["deepseek_harness"], reverse["deepseek_MCP"]):
        blocked = rpc(e, "tools/list", {}, {"CODEX_ANTIGRAVITY_BRIDGE_DEPTH": "1"})
        assert blocked["result"]["tools"] == [], blocked
    guard = gem / "deepseek-mcp/guard-hook.cmd"
    assert json.loads(execute(guard, data=b"not valid json"))["decision"] == "deny"
    transcript = root / "fixture.jsonl"
    event = {"toolCall": {"name": "mcp_deepseek_MCP_ask_deepseek"}, "transcriptPath": str(transcript),
             "conversationId": str(uuid.uuid4())}
    for prompt, expected in (("/trio", "ask"), ("能调用 DS 吗？", "ask"), ("请调用 DS 复核", "allow"),
                             ("不要调用 DS", "deny")):
        transcript.write_bytes(json.dumps({"step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT",
                                           "content": prompt}).encode() + b"\n")
        decision = json.loads(execute(guard, data=json.dumps(event).encode()))
        assert decision["decision"] == expected, (prompt, decision)
    print("PASS all nested calls blocked, invalid hook input denied", flush=True)

    for e, name, reply in [(forward["antigravity_bridge"], "ask_antigravity", "OK-AGY"),
                            (reverse["codex_bridge"], "agent_codex", "OK-CODEX")]:
        args = {"name": name, "arguments": {"cwd": str(workspace), "prompt": "test", "mode": "review", "timeout": 8}}
        response = rpc(e, "tools/call", args)
        assert response["result"]["structuredContent"]["reply"] == reply, response
        args["arguments"].update(mode="execute")
        approval = rpc(e, "tools/call", args)["result"]["structuredContent"]
        assert approval["status"] == "authorization_required", approval
        args["arguments"].update(mode="review", prompt="TEST_DELAY", timeout=1)
        delayed = rpc(e, "tools/call", args)["result"]["structuredContent"]
        assert delayed["status"] == "timeout", delayed
    assert execute(python, "-I", "-B", installed / "review.py", "--probe").strip() == b"ready"
    print("PASS two-way fixture responses, write approval, process timeout and lock release", flush=True)

    assert trio("models", "refresh")["antigravity"]
    task = trio("start", payload={"host": "codex", "prompt": "请反重力两轮完成简单模块，生成 result.txt",
                "workspace": str(workspace), "files": ["result.txt"], "acceptance": ["一行数字"], "ds": False})
    assert task["tasks"][0]["state"] == "done", str(task["tasks"][0])[-1200:]
    assert not task["panel"]["opened"]
    module = task["tasks"][0]
    assert len(module["turns"]) == 2 and module["artifacts"][0]["path"] == "result.txt"
    assert (Path(module["outputRoot"]) / "result.txt").read_bytes() == b"119\n"
    assert (workspace / "result.txt").read_bytes() == b"119\n"
    assert trio("show", task["id"])["tasks"][0]["artifacts"] == module["artifacts"]
    print("PASS installed Trio CLI -> two-turn resume -> validated file; no popup", flush=True)
    # A damaged registration must be detected, even when binaries are intact.
    current = ag.read_bytes()
    ag.write_bytes(original[1])
    setup("-Verify", fail=True)
    ag.write_bytes(current)
    assert setup("-Verify")["verified"]
    print("PASS missing registration detected and recovery verified", flush=True)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    with tempfile.TemporaryDirectory(prefix="trio-standalone-") as tmp:
        folder = Path(tmp).resolve()
        if folder.parent != Path(tempfile.gettempdir()).resolve() or not folder.name.startswith("trio-standalone-"):
            raise ValueError("Unexpected test directory")
        test(folder)
    assert not folder.exists()
    print("PASS isolated installation removed")
