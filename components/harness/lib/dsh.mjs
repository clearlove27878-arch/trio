// DSH launcher resolution, isolated environment, DPAPI credential handling,
// compatibility fingerprinting, direct API probe and live temp-project selfcheck.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  API_PROBE_MAX_AGE_MS,
  BRIDGE_VERSION,
  BridgeError,
  appendJsonLine,
  atomicWriteFile,
  atomicWriteJson,
  boundText,
  bridgePaths,
  ensurePrivateDir,
  fileIdentity,
  findOnPath,
  isFile,
  readJson,
  redactAndBound,
  runFixedCommand,
  sha256Hex,
  stableStringify,
} from './core.mjs';
import { executeDsh } from './runner.mjs';
import { isSessionId, isFlashModel } from './protocol.mjs';
import { assertNoReparse, isReparsePoint } from './security.mjs';

export const EXPECTED_PROVIDER = 'deepseek-official';
export const EXPECTED_MODEL = 'deepseek-flash';
export const API_MODEL = 'deepseek-flash';
export const API_URL = 'https://api.deepseek.com/chat/completions';
export const SELF_CHECK_TIMEOUT_MS = 120_000;

function norm(p) {
  return path.win32.normalize(p);
}

function expandShimPath(token, dir) {
  return norm(
    token
      .replace(/%~dp0/gi, `${dir}\\`)
      .replace(/%dp0%/gi, `${dir}\\`)
      .replace(/^["']|["']$/g, ''),
  );
}

function quotedTokens(content) {
  const out = [];
  for (const re of [/"([^"\r\n]+)"/g, /'([^'\r\n]+)'/g]) {
    for (const match of content.matchAll(re)) out.push(match[1]);
  }
  return out;
}

function nodeForShim(dir, settings) {
  const local = path.join(dir, 'node.exe');
  if (isFile(local)) return local;
  const stable = 'C:\\Program Files\\nodejs\\node.exe';
  if (isFile(stable)) return stable;
  if (typeof settings.nodePath === 'string' && isFile(settings.nodePath)) return settings.nodePath;
  if (isFile(process.execPath)) return process.execPath;
  throw new BridgeError('dsh_not_found', 'could not resolve a stable node.exe for the DSH npm launcher');
}

function nodeForDirectJs() {
  if (isFile(process.execPath)) return process.execPath;
  const stable = 'C:\\Program Files\\nodejs\\node.exe';
  if (isFile(stable)) return stable;
  throw new BridgeError('dsh_not_found', 'could not resolve node.exe for DSH');
}

function findDesktopExe(cliPath) {
  let dir = path.dirname(cliPath);
  for (let i = 0; i < 10; i += 1) {
    for (const name of ['DeepSeek Harness.exe', 'deepseek-harness.exe']) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new BridgeError('dsh_unrecognized_launcher', 'desktop DSH entry was found but the DeepSeek Harness executable could not be located');
}

function validateRegularFile(file, label) {
  const archived = file.match(/^(.*?\.asar)([\\/].*)$/i);
  if(archived) { validateRegularFile(archived[1], label+' archive'); return file; }
  let st;
  try { st = fs.lstatSync(file); } catch { throw new BridgeError('dsh_not_found', `${label} does not exist`); }
  if (st.isSymbolicLink() || isReparsePoint(file)) {
    throw new BridgeError('dsh_unrecognized_launcher', `${label} must not be a symlink or junction`);
  }
  if (!st.isFile()) throw new BridgeError('dsh_unrecognized_launcher', `${label} must be a regular file`);
  return file;
}

function parseCmdLauncher(file, settings) {
  const dir = path.dirname(file);
  let content;
  try {
    const st = fs.statSync(file);
    if (st.size > 256 * 1024) throw new Error('too large');
    content = fs.readFileSync(file, 'utf8');
  } catch {
    throw new BridgeError('dsh_unrecognized_launcher', 'configured dsh.cmd could not be read');
  }
  const tokens = quotedTokens(content);

  const npmToken = tokens.find((t) => /@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js/i.test(t));
  if (npmToken && /node_modules[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js/i.test(npmToken)) {
    const bin = validateRegularFile(expandShimPath(npmToken, dir), 'DSH npm bin.js');
    if (!/[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/i.test(bin)) {
      throw new BridgeError('dsh_unrecognized_launcher', 'npm shim did not resolve to the official @deepseek-ai/dsh/lib/bin.js shape');
    }
    return {
      kind: 'npm',
      command: nodeForShim(dir, settings),
      baseArgs: [bin],
      entry: bin,
      launcher: file,
      envAdd: {},
    };
  }

  const desktop = /ELECTRON_RUN_AS_NODE\s*=\s*1/i.test(content) && /dsh-desktop-host/i.test(content);
  if (desktop) {
    const cliToken = tokens.find((t) => /dsh-desktop-host[\\/]lib[\\/]cli\.js/i.test(t));
    if (!cliToken) {
      throw new BridgeError('dsh_unrecognized_launcher', 'desktop wrapper does not expose the official dsh-desktop-host/lib/cli.js entry');
    }
    const cli = validateRegularFile(expandShimPath(cliToken, dir), 'DSH desktop CLI entry');
    if (!/app\.asar[\\/].*dsh-desktop-host[\\/]lib[\\/]cli\.js$/i.test(norm(cli))) {
      throw new BridgeError('dsh_unrecognized_launcher', 'desktop CLI entry is not the official app.asar/dsh-desktop-host/lib/cli.js shape');
    }
    const exeToken = tokens.find((t) => /\.exe"$/i.test(t) || /\.exe$/i.test(t));
    let exe;
    if (exeToken && !/(^|[\\/])(cmd|powershell|pwsh)\.exe$/i.test(exeToken)) {
      exe = expandShimPath(exeToken, dir);
    } else {
      exe = findDesktopExe(cli);
    }
    validateRegularFile(exe, 'DeepSeek Harness executable');
    return {
      kind: 'desktop',
      command: exe,
      baseArgs: ['--expose-internals', cli],
      entry: cli,
      launcher: file,
      envAdd: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }

  throw new BridgeError(
    'dsh_unrecognized_launcher',
    'dsh.cmd is neither the official npm @deepseek-ai/dsh shim nor the official desktop ELECTRON_RUN_AS_NODE wrapper',
  );
}

function parseJsLauncher(file) {
  const normalized = norm(file);
  validateRegularFile(file, 'DSH JavaScript launcher');
  if (/[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/i.test(normalized)) {
    return {
      kind: 'npm',
      command: nodeForDirectJs(),
      baseArgs: [file],
      entry: file,
      launcher: file,
      envAdd: {},
    };
  }
  if (/app\.asar[\\/].*dsh-desktop-host[\\/]lib[\\/]cli\.js$/i.test(normalized)) {
    const exe = findDesktopExe(file);
    validateRegularFile(exe, 'DeepSeek Harness executable');
    return {
      kind: 'desktop',
      command: exe,
      baseArgs: ['--expose-internals', file],
      entry: file,
      launcher: file,
      envAdd: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  throw new BridgeError('dsh_unrecognized_launcher', 'JavaScript launcher is not an official @deepseek-ai/dsh or dsh-desktop-host shape');
}

function parseLauncher(candidate, settings) {
  let st;
  try { st = fs.lstatSync(candidate); } catch { throw new BridgeError('dsh_not_found', 'DSH launcher does not exist'); }
  if (st.isSymbolicLink() || isReparsePoint(candidate)) {
    throw new BridgeError('dsh_unrecognized_launcher', 'DSH launcher must not be a symlink or junction');
  }
  if (!st.isFile()) throw new BridgeError('dsh_unrecognized_launcher', 'DSH launcher must be a file');
  const ext = path.extname(candidate).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') return parseCmdLauncher(candidate, settings);
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return parseJsLauncher(candidate);
  throw new BridgeError('dsh_unrecognized_launcher', 'configure dshCli to the official dsh.cmd or official JavaScript entry');
}

export function resolveDsh(settings) {
  // Never silently switch to an unrelated PATH installation during an update.
  if (settings.dshCli?.trim()) return parseLauncher(path.resolve(settings.dshCli.trim()), settings);
  const candidates = [];
  for (const found of findOnPath('dsh.cmd')) candidates.push(found);
  const seen = new Set();
  const errors = [];
  for (const candidate of candidates) {
    const key = path.resolve(candidate).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      return parseLauncher(path.resolve(candidate), settings);
    } catch (err) {
      errors.push(err);
      if (err instanceof BridgeError && err.code === 'dsh_unrecognized_launcher') continue;
      if (err instanceof BridgeError && err.code === 'dsh_not_found') continue;
      throw err;
    }
  }
  if (errors.length > 0) {
    const first = errors[0];
    throw new BridgeError(first.code || 'dsh_unrecognized_launcher', first.message);
  }
  throw new BridgeError('dsh_not_found', 'DeepSeek Harness was not found; configure settings.json dshCli to the stable official dsh.cmd path');
}

export function collectLaunchIdentity(launch) {
  return {
    kind: launch.kind,
    launcher: fileIdentity(launch.launcher),
    command: fileIdentity(launch.command),
    entry: { ...fileIdentity(launch.entry.match(/^(.*?\.asar)(?:[\\/]|$)/i)?.[1] || launch.entry), virtualEntry:launch.entry },
  };
}

function probeEnv(settings) {
  const env = {};
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'ComSpec', 'WINDIR', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.DSH_HOME = settings.homeDir;
  env.HOME = settings.homeDir;
  env.USERPROFILE = settings.homeDir;
  env.DSH_PERMISSION_MODE = 'workspace-write';
  env.DSH_TELEMETRY_MODE = 'DISABLED';
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  return env;
}

function runLauncher(launch, extraArgs, settings, timeout = 25_000) {
  return runFixedCommand(launch.command, [...launch.baseArgs, ...extraArgs], {
    timeout,
    maxBuffer: 2 * 1024 * 1024,
    env: {...probeEnv(settings), ...launch.envAdd},
  });
}

const CLI_TTL = 5 * 60_000;
let lastDsh, lastCodex;
function fresh(entry, key) {
  return entry?.key === key && performance.now() - entry.at < CLI_TTL;
}

export function probeDsh(launch, settings, { force = false } = {}) {
  const key = stableStringify([settings.homeDir, collectLaunchIdentity(launch)]);
  if (!force && fresh(lastDsh, key)) return lastDsh.value;
  lastDsh = undefined;
  const versionRun = runLauncher(launch, ['--version'], settings, 20_000);
  const versionOut = `${versionRun.stdout || ''}\n${versionRun.stderr || ''}`.trim();
  if (versionRun.status !== 0 || !versionOut) {
    throw new BridgeError('dsh_incompatible', 'DSH --version failed');
  }
  const version = versionOut.match(/\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b/)?.[0]
    || boundText(versionOut.split(/\r?\n/)[0], 100);
  const helpRun = runLauncher(launch, ['headless', '--help'], settings, 25_000);
  const help = `${helpRun.stdout || ''}\n${helpRun.stderr || ''}`.toLowerCase();
  const missing = [];
  if (helpRun.status !== 0) {
    throw new BridgeError('dsh_incompatible', 'DSH headless --help failed (' + (helpRun.error || helpRun.status) + '); check the installed launcher and access permissions.');
  }
  // Exact options only. A renamed --json-schema cannot substitute for --json.
  const flags = new Set(help.match(/--[a-z][a-z0-9_-]*/g) || []);
  for (const flag of ['--json', '--session-id', '--permission-mode', '--approval-policy', '--profile']) {
    if (!flags.has(flag)) missing.push(flag);
  }
  // --patch is a root option on the desktop distribution.
  if (!flags.has('--patch') && missing.length === 0) {
    const root = runLauncher(launch, ['--help'], settings, 10_000);
    if (root.status !== 0 || !/--patch(?![\w-])/i.test(String(root.stdout) + '\n' + root.stderr)) missing.push('--patch');
  }
  if (!/\bstdin\b|standard input|prompt[^\n]{0,80}(?:from|on)\s+stdin/i.test(help)) missing.push('stdin prompt');
  if (missing.length > 0) {
    throw new BridgeError('dsh_incompatible', `DSH headless interface is missing required support: ${missing.join(', ')}`);
  }
  const value = Object.freeze({
    version,
    capabilities: Object.freeze({ json: true, sessionId: true, stdin: true }),
    helpChecked: true,
    identity: sha256Hex(key),
  });
  if (key !== stableStringify([settings.homeDir, collectLaunchIdentity(launch)])) {
    throw new BridgeError('dsh_incompatible', 'DSH changed during CLI inspection. Retry after the update finishes.');
  }
  lastDsh = { key, at: performance.now(), value };
  return value;
}

export function buildDshArgs(launch, { sessionId = null, homePaths, mode = 'write' } = {}) {
  if(sessionId && !isSessionId(sessionId))throw new BridgeError('invalid_session_id','Invalid recorded session id');
  if (mode === 'plan') {
    if (!homePaths?.readOnlyPatchFile) throw new BridgeError('profile_missing', 'Bridge managed read-only profile is missing');
    const args = [...launch.baseArgs, '--profile', 'headless', '--patch', homePaths.readOnlyPatchFile, '--permission-mode', 'read-only', '--approval-policy', 'never', '--json'];
    if (sessionId) args.push('--session-id', sessionId);
    return [...args, '-'];
  }
  if(!homePaths?.patchFile)throw new BridgeError('profile_missing','Bridge managed profile is missing');
  const args=[...launch.baseArgs,'--profile','headless','--patch',homePaths.patchFile,'--permission-mode','workspace-write','--approval-policy','never','--json'];
  if(sessionId)args.push('--session-id',sessionId);
  return [...args,'-'];
}

export function ensureDshHome(settings) {
  const home = settings.homeDir;
  ensurePrivateDir(home);
  assertNoReparse(home, { label: 'isolated DSH home' });
  const appData = ensurePrivateDir(path.join(home, 'appdata'));
  const localAppData = ensurePrivateDir(path.join(home, 'localappdata'));
  const temp = ensurePrivateDir(path.join(home, 'tmp'));
  const xdg = ensurePrivateDir(path.join(home, 'xdg'));
  const guardFile=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..','guard.mjs').replaceAll('\\','/');
  const disabled=['tool-plugin-manager','plugin-manager','config-editor','settings','agent-instructions','skill','skill-filesystem','tool-skill','upstream-skills','tool-web','web','web-search-deepseek','web-deepseek-api','web-fetch-http','subagent','agent-team','tool-agent-team','subagent-spawn-in-process','subagent-fork-in-process','tool-subagent-control','tool-subagent','tool-subagent-fork','ptc-runtime','workflow-ptc','tool-workflow','goal','goal-round-driver','command-goal','tool-goal','plan-mode','tool-registry-ptc'];
  const buildPatchYaml = (sandboxMode) => [
    '- id: agent-default-model','  config:','    provider: deepseek-official','    model: deepseek-flash',
    '- id: tool-registry-native','  disabled: false',
    '- id: tool-fs','  config:','    readImage: false','    applyPatch: false',
    '- id: sandbox-policy','  config:',`    mode: ${sandboxMode}`,'    workspaceRoot: !!js process.cwd()',
    ...disabled.flatMap(id=>['- id: '+id,'  disabled: true']),
    '- insert:',
    '    - id: bridge-workspace-guard','      name: '+JSON.stringify(guardFile),
  ].join('\n')+'\n';
  const yaml = buildPatchYaml('workspace-write');
  const patchFile=path.join(home,'bridge-managed.yml');
  if(!fs.existsSync(patchFile)||fs.readFileSync(patchFile,'utf8')!==yaml)atomicWriteFile(patchFile,yaml,0o600);
  const readOnlyYaml = buildPatchYaml('read-only');
  const readOnlyPatchFile = path.join(home, 'bridge-managed-readonly.yml');
  if (!fs.existsSync(readOnlyPatchFile) || fs.readFileSync(readOnlyPatchFile, 'utf8') !== readOnlyYaml) {
    atomicWriteFile(readOnlyPatchFile, readOnlyYaml, 0o600);
  }
  return {home,appData,localAppData,temp,xdg,patchFile,readOnlyPatchFile};
}

export function buildChildEnv({ settings, credential, launch, homePaths, mode = 'write' }) {
  const env = {};
  for (const key of [
    'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'ComSpec', 'WINDIR',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'OS',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // Do not copy proxies, CODEX_*, other provider keys, NODE_OPTIONS or arbitrary tokens.
  env.HOME = homePaths.home;
  env.USERPROFILE = homePaths.home;
  env.APPDATA = homePaths.appData;
  env.LOCALAPPDATA = homePaths.localAppData;
  env.TEMP = homePaths.temp;
  env.TMP = homePaths.temp;
  env.XDG_CONFIG_HOME = path.join(homePaths.xdg, 'config');
  env.XDG_CACHE_HOME = path.join(homePaths.xdg, 'cache');
  env.XDG_DATA_HOME = path.join(homePaths.xdg, 'data');
  env.DSH_HOME = homePaths.home;
  env.DSH_PERMISSION_MODE = mode === 'plan' ? 'read-only' : 'workspace-write';
  env.BRIDGE_MODE = mode;
  env.BRIDGE_READ_ONLY = mode === 'plan' ? '1' : '0';
  env.CODEX_ANTIGRAVITY_BRIDGE_DEPTH = '1';
  env.DSH_TELEMETRY_MODE = 'DISABLED';
  env.PYTHONDONTWRITEBYTECODE='1';
  env.PYTHONIOENCODING='utf-8';
  env.BRIDGE_FILE_SCOPE = mode === 'plan' ? '[]' : JSON.stringify([{path:'compatibility_probe.py',isDir:false}]);
  env.GIT_TERMINAL_PROMPT = '0';
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  env.CI = '1';
  if (launch.envAdd) Object.assign(env, launch.envAdd);
  if (credential) env.DEEPSEEK_API_KEY = credential;
  return env;
}

function psEncoded(script, options = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    env: Object.fromEntries(Object.entries(process.env).filter(([k])=>k.toLowerCase()!=='psmodulepath')),
    windowsHide: true,
    shell: false,
    timeout: options.timeout ?? 20_000,
    encoding: 'utf8',
    input: options.input,
    maxBuffer: 256 * 1024,
  });
}

function psQuote(file) {
  return `'${String(file).replace(/'/g, "''")}'`;
}

export function credentialFileStatus(settings) {
  try {
    const st = fs.lstatSync(settings.credentialFile);
    if (st.isSymbolicLink() || !st.isFile()) return { present: false, reason: 'not_regular_file' };
    return { present: true, bytes: st.size };
  } catch {
    return { present: false, reason: 'missing' };
  }
}

export function readCredential(settings) {
  const status = credentialFileStatus(settings);
  if (!status.present) {
    throw new BridgeError(
      'auth_required',
      'DEEPSEEK_API_KEY is not configured (missing DPAPI credential). Run: node admin.mjs credential set',
    );
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    "try { [void][Reflection.Assembly]::LoadWithPartialName('System.Security')",
    '$c=[IO.File]::ReadAllText('+psQuote(settings.credentialFile)+').Trim()',
    "if(-not $c.StartsWith('DPAPI1:')){exit 3}",
    '$bytes=[Convert]::FromBase64String($c.Substring(7))',
    '$plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))',
    '} catch { exit 4 }',
  ].join('\n');
  const r = psEncoded(script, { timeout: 20_000 });
  const value = typeof r.stdout === 'string' ? r.stdout.trim() : '';
  if (r.status !== 0 || !value || /\s/.test(value) || value.length < 8 || value.length > 500) {
    throw new BridgeError(
      'auth_required',
      'DEEPSEEK_API_KEY is unavailable: DPAPI decryption failed for the current Windows user or the stored value is invalid. Run: node admin.mjs credential set',
    );
  }
  return value;
}

export function encryptCredential(settings, key) {
  if (typeof key !== 'string' || key.length < 8 || key.length > 500 || /[\r\n]/.test(key.trim()) || /\s/.test(key.trim())) {
    throw new BridgeError('invalid_credential', 'credential must be one line without whitespace (8-500 chars)');
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    "try { [void][Reflection.Assembly]::LoadWithPartialName('System.Security')",
    '$k=[Console]::In.ReadToEnd().Trim()',
    '$cipher=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($k),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    "[Console]::Out.Write('DPAPI1:'+[Convert]::ToBase64String($cipher))",
    '} catch { exit 3 }',
  ].join('\n');
  const r = psEncoded(script, { input: key.trim(), timeout: 20_000 });
  const cipher = typeof r.stdout === 'string' ? r.stdout.trim() : '';
  if (r.status !== 0 || !cipher) throw new BridgeError('credential_encrypt_failed', 'DPAPI encryption failed');
  ensurePrivateDir(path.dirname(settings.credentialFile));
  atomicWriteFile(settings.credentialFile, cipher, 0o600);
  return { ok: true, bytes: Buffer.byteLength(cipher) };
}

export function collectCodexIdentity(settings, { force = false } = {}) {
  let command = process.env.CODEX_CLI_PATH && isFile(process.env.CODEX_CLI_PATH) ? process.env.CODEX_CLI_PATH : (typeof settings.codexCommand === 'string' ? settings.codexCommand.trim() : '');
  if (!command) {
    const found = [...findOnPath('codex.exe'), ...findOnPath('codex.cmd')];
    if (found.length > 0) command = found[0];
  }
  if (!command) return { present: false, version: null };
  const identity = fileIdentity(command);
  if (!identity.exists || identity.symlink || identity.kind !== 'file') return { present: false, version: null, command };
  const key = stableStringify(identity);
  if (!force && fresh(lastCodex, key)) return lastCodex.value;
  lastCodex = undefined;
  let version = null;
  if (path.extname(command).toLowerCase() === '.exe') {
    const r = runFixedCommand(command, ['--version'], { timeout: 10_000 });
    if (r.status === 0) version = boundText(`${r.stdout} ${r.stderr}`.trim().split(/\r?\n/)[0], 120) || null;
  }
  const value = Object.freeze({ present: true, version, command, size: identity.size, mtimeMs: identity.mtimeMs });
  if (version) lastCodex = { key, at: performance.now(), value };
  return value;
}

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceFiles = ['server.mjs','worker.mjs','guard.mjs',
  ...['core','lock','security','protocol','runner','dsh','jobs','codex-consent'].map(n => 'lib/' + n + '.mjs')];
function codeDigest() {
  return sha256Hex(Buffer.concat(sourceFiles.map(f => fs.readFileSync(path.join(sourceRoot, f)))));
}
const loadedCode = codeDigest();
export function executionIdentity(launch) {
  if (codeDigest() !== loadedCode) {
    throw new BridgeError('compatibility_blocked', 'Bridge files changed after startup. Reload deepseek_harness before delegating.');
  }
  return sha256Hex(stableStringify([loadedCode, fileIdentity(process.execPath), collectLaunchIdentity(launch)]));
}

export function collectFingerprint({ settings, launch, probe, hostVersion = null, force = false }) {
  const nodeIdentity = fileIdentity(process.execPath);
  const codex = collectCodexIdentity(settings, { force });
  const launchIdentity = collectLaunchIdentity(launch);
  if (probe?.identity && probe.identity !== sha256Hex(stableStringify([settings.homeDir, launchIdentity]))) {
    throw new BridgeError('dsh_incompatible', 'Harness was updated after the CLI check. Retry when the update is complete.');
  }
  const execution = executionIdentity(launch);
  const runtimeVersions = {
    bridge: BRIDGE_VERSION,
    node: process.version,
    dsh: probe?.version || null,
  };
  // The CLI and the desktop MCP host can be installed and updated independently.
  // A host-less caller (Trio, admin) must not evict verified desktop versions.
  const cli = codex.version ?? (codex.present ? [codex.size, codex.mtimeMs] : null);
  const material = { execution, versions: runtimeVersions, cli };
  return {
    execution,
    fingerprint: sha256Hex(stableStringify(material)),
    versions: { ...runtimeVersions, codex: codex.version, codexHost: hostVersion },
    launchIdentity,
    nodeExe: { version: process.version, size: nodeIdentity.size, mtimeMs: nodeIdentity.mtimeMs },
    codexPresent: codex.present,
  };
}

export function needsApiProbe(apiCache, nowMs, maxAgeMs = API_PROBE_MAX_AGE_MS) {
  if (!apiCache || typeof apiCache.at !== 'number' || !Number.isFinite(apiCache.at)) return true;
  return apiCache.at > nowMs || nowMs - apiCache.at >= maxAgeMs;
}

export function decideCompatibility({
  storedFingerprint = null,
  currentFingerprint,
  forceSelfcheck = false,
  apiDue = false,
  apiFingerprint = null,
  storedApiFingerprint = null,
}) {
  const versionChanged = !storedFingerprint || storedFingerprint !== currentFingerprint;
  const firstApi = Boolean(apiDue && apiFingerprint && !storedApiFingerprint);
  const apiChanged = Boolean(apiDue && apiFingerprint && storedApiFingerprint && apiFingerprint !== storedApiFingerprint);
  return {
    versionChanged,
    firstApi,
    apiChanged,
    needSelfcheck: Boolean(forceSelfcheck || versionChanged || firstApi || apiChanged),
  };
}

export async function probeApi(credential, { fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new BridgeError('api_probe_failed', 'fetch is unavailable');
  let response;
  try {
    response = await fetchImpl(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
      body: JSON.stringify({
        model: API_MODEL,
        messages: [{ role: 'user', content: 'Reply with exactly OK.' }],
        max_tokens: 8,
        stream: false,
        temperature: 0,
        thinking: { type: 'disabled' },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new BridgeError('api_probe_failed', 'DeepSeek API probe failed (network/timeout)');
  }
  let data = null;
  try { data = await response.json(); } catch { /* status is enough */ }
  if (!response.ok) {
    throw new BridgeError('api_probe_failed', `DeepSeek API probe returned HTTP ${response.status}`);
  }
  if (response.status !== 200 || !data || typeof data !== 'object') throw new BridgeError('api_probe_failed', 'DeepSeek API probe returned invalid JSON');
  const model = typeof data.model === 'string' ? data.model : null;
  const systemFingerprint = typeof data.system_fingerprint === 'string' && data.system_fingerprint.trim()
    ? data.system_fingerprint.trim().slice(0, 256) : null;
  const id = typeof data.id === 'string' ? data.id.slice(0, 200) : null;
  if (model && !isFlashModel(model)) throw new BridgeError('api_model_mismatch', 'Official API did not return a Flash model');
  const reply = data.choices?.[0]?.message?.content;
  if (data.error || typeof reply !== 'string' || !reply.trim()) {
    throw new BridgeError('api_probe_failed', 'Official API returned no assistant reply');
  }
  if (!model) throw new BridgeError('api_probe_failed', 'DeepSeek API probe response lacked a model');
  const fingerprint = sha256Hex(stableStringify({ http: response.status, model, systemFingerprint }));
  return {
    ok: true,
    httpStatus: response.status,
    model,
    systemFingerprint,
    id,
    fingerprint,
    at: Date.now(),
  };
}

function historyRecord(root, record) {
  try {
    appendJsonLine(bridgePaths(root).compatibilityHistory, {
      at: new Date().toISOString(),
      ...record,
    });
  } catch { /* compatibility history must not turn a successful check into a failure */ }
}

export async function runSelfcheck({ root, settings, launch, credential, homePaths, executeImpl = executeDsh }) {
  const dir = path.join(bridgePaths(root).selfcheck, `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`);
  ensurePrivateDir(dir);
  const prompt = [
    'Isolated test. No network or access outside cwd. Create only compatibility_probe.py containing exactly:',
    'print((17 * 19) + 5)',
    'Use absolute paths for native file tools. Run the file with Python in pwsh. Reply only with its output.',
  ].join('\n');
  const exec = await executeImpl({
    command: launch.command,
    args: buildDshArgs(launch, { sessionId: null, homePaths }),
    cwd: dir,
    env: buildChildEnv({ settings, credential, launch, homePaths }),
    prompt,
    timeoutMs: SELF_CHECK_TIMEOUT_MS,
  });
  if (exec.timedOut) throw new BridgeError('incompatibility', 'DSH compatibility selfcheck exceeded 120 seconds');
  if (exec.cancelled) throw new BridgeError('incompatibility', 'DSH compatibility selfcheck was cancelled');
  if (exec.spawnError) throw new BridgeError('incompatibility', `DSH compatibility selfcheck could not start (${exec.spawnError})`);
  if (exec.exitCode !== 0) throw new BridgeError('incompatibility', `DSH compatibility selfcheck exited with code ${exec.exitCode}`);
  if (!exec.parse.ok) throw new BridgeError('incompatibility', `DSH compatibility selfcheck failed: ${exec.parse.message || exec.parse.code}`);
  if (!isSessionId(exec.parse.sessionId)) throw new BridgeError('incompatibility', 'DSH selfcheck did not emit a real session id');

  const probeFile = path.join(dir, 'compatibility_probe.py');
  let st;
  try { st = fs.lstatSync(probeFile); } catch { throw new BridgeError('incompatibility', 'DSH selfcheck did not create compatibility_probe.py'); }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > 64 * 1024) {
    throw new BridgeError('incompatibility', 'DSH selfcheck compatibility_probe.py is not a safe regular file');
  }
  const source = fs.readFileSync(probeFile, 'utf8').trim();
  if (!/^print[ \t]*\([ \t]*(?:\([ \t]*17[ \t]*\*[ \t]*19[ \t]*\)|17[ \t]*\*[ \t]*19)[ \t]*\+[ \t]*5[ \t]*\)$/.test(source)) {
    throw new BridgeError('incompatibility', 'DSH selfcheck probe contains code outside the required trivial arithmetic');
  }
  if (typeof exec.parse.finalText !== 'string' || !/\b328\b/.test(exec.parse.finalText)) {
    throw new BridgeError('incompatibility', 'DSH selfcheck did not report the expected Python result 328');
  }
  return {
    ok: true,
    sessionId: exec.parse.sessionId,
    python: true,
    probeOutput: '328',
    dshDurationMs: exec.durationMs,
    observedModel: exec.parse.model ?? null,
    tools: exec.parse.tools ?? null,
    usage: exec.parse.usage ?? null,
  };
}

function readCompatibility(root) {
  try { return readJson(bridgePaths(root).compatibility, null); }
  catch (err) { if (err.code === 'state_corrupt') return null; throw err; }
}

function knownHosts(cache) {
  return Array.isArray(cache?.verifiedHosts)
    ? cache.verifiedHosts.filter(v => typeof v === 'string' && v.length <= 100).slice(-4)
    : [];
}

function verifiedFor(cache, current) {
  return Boolean(current && cache?.version === 1 && cache.selfcheck?.ok === true &&
    (cache.selfcheck.observedModel == null || isFlashModel(cache.selfcheck.observedModel)) &&
    cache.selfcheck?.python === true && cache.selfcheck?.probeOutput === '328' &&
    Number.isFinite(Date.parse(cache.verifiedAt)) && cache.fingerprint === current.fingerprint &&
    (!current.versions.codexHost || knownHosts(cache).includes(current.versions.codexHost)));
}

function blockedFor(cache, current) {
  if (!cache?.blocked) return false;
  if (!current) return true;
  if (cache.blockedFingerprint && cache.blockedFingerprint !== current.fingerprint) return false;
  return !cache.blockedHost || !current.versions.codexHost || cache.blockedHost === current.versions.codexHost;
}

function apiExpired(cache, now) {
  const api = cache?.api;
  return !api?.fingerprint || !isFlashModel(api.model) || api.http !== 200 || needsApiProbe(api, now);
}

export async function ensureCompatibility({
  root, settings, launch, probe, credential, homePaths, hostVersion = null,
  forceSelfcheck = false, forceApi = false, fetchImpl = globalThis.fetch,
  selfcheckImpl = runSelfcheck, now = Date.now(), checkConsent = () => {},
}) {
  const paths = bridgePaths(root);
  const cache = readCompatibility(root);
  const current = collectFingerprint({ settings, launch, probe, hostVersion });
  const { fingerprint, versions, execution } = current;
  const matches = verifiedFor(cache, current);
  if (blockedFor(cache, current) && !forceSelfcheck) {
    throw new BridgeError('compatibility_blocked', (cache.blockReason || 'Compatibility check failed') + '. Recheck with authorized live doctor.');
  }
  const apiDue = forceApi || !!cache?.blocked || apiExpired(cache, now) || !matches;
  let api = cache?.api;
  let stage = 'api_probe';
  try {
    if (apiDue) {
      checkConsent();
      const { httpStatus, model, systemFingerprint, id, fingerprint: apiHash, at } = await probeApi(credential, { fetchImpl });
      api = { at, http: httpStatus, model, systemFingerprint, id, fingerprint: apiHash };
    }
    const decision = decideCompatibility({
      storedFingerprint: cache?.fingerprint, currentFingerprint: fingerprint,
      // If the provider omits backend identity, the alias alone cannot establish continuity.
      forceSelfcheck: forceSelfcheck || !!cache?.blocked || !matches || (apiDue && !api?.systemFingerprint),
      apiDue, apiFingerprint: api?.fingerprint, storedApiFingerprint: cache?.api?.fingerprint,
    });
    if (!decision.needSelfcheck) {
      if (apiDue) atomicWriteJson(paths.compatibility, { ...cache, api });
      return { ok:true, selfcheckRan:false, fingerprint, execution, versions, api, verifiedAt:cache.verifiedAt };
    }
    stage = 'selfcheck';
    checkConsent();
    if (execution !== executionIdentity(launch)) {
      throw new BridgeError('dsh_incompatible', 'Runtime changed before selfcheck. Retry after the update finishes.');
    }
    const result = await selfcheckImpl({ root, settings, launch, credential, homePaths });
    if (!result?.ok || result.python !== true || result.probeOutput !== '328' ||
        (result.observedModel != null && !isFlashModel(result.observedModel))) {
      throw new BridgeError('incompatibility', 'Harness selfcheck did not provide valid Flash and Python evidence.');
    }
    if (execution !== executionIdentity(launch)) {
      throw new BridgeError('dsh_incompatible', 'Runtime changed during selfcheck. Retry after the update finishes.');
    }
    const verifiedAt = new Date().toISOString();
    const keepHosts = cache?.fingerprint === fingerprint && cache?.api?.fingerprint === api.fingerprint;
    const verifiedHosts = (keepHosts ? knownHosts(cache) : []).filter(v => v !== hostVersion);
    if (hostVersion) verifiedHosts.push(hostVersion);
    const selfcheck = { ok:true, python:true, probeOutput:'328', observedModel:result.observedModel ?? null,
      dshDurationMs:result.dshDurationMs ?? null, tools:result.tools ?? null, usage:result.usage ?? null };
    const saved = { version:1, fingerprint, verifiedAt, versions, verifiedHosts:verifiedHosts.slice(-4),
      launchIdentity:current.launchIdentity, api, selfcheck };
    atomicWriteJson(paths.compatibility, saved);
    historyRecord(root, { ok:true, stage, fingerprint, versions, apiFingerprint:api.fingerprint, python:'available' });
    return { ok:true, selfcheckRan:true, fingerprint, execution, versions, api, verifiedAt, selfcheck };
  } catch (err) {
    if (err.code === 'codex_consent_required') throw err;
    const code = err.code || 'incompatibility';
    const lastVerified = cache?.lastVerified ?? (cache?.verifiedAt
      ? { fingerprint:cache.fingerprint, verifiedAt:cache.verifiedAt, versions:cache.versions } : null);
    atomicWriteJson(paths.compatibility, { ...cache, blocked:true, blockedAt:new Date().toISOString(),
      blockedFingerprint:fingerprint, blockedHost:hostVersion, blockReason:stage + ': ' + code, lastVerified });
    historyRecord(root, { ok:false, stage, code, fingerprint, versions });
    throw err instanceof BridgeError ? err : new BridgeError('incompatibility', 'Bridge check failed at ' + stage);
  }
}

export function compatibilitySummary(root, current, now = Date.now()) {
  const cache = readCompatibility(root);
  const matches = verifiedFor(cache, current);
  const needsProbe = apiExpired(cache, now);
  const blocked = blockedFor(cache, current);
  const state = !current ? 'unavailable' : blocked ? 'blocked'
    : !matches || cache?.blocked ? 'selfcheck_required' : needsProbe ? 'api_probe_due' : 'verified';
  return {
    verified: state === 'verified', state, blocked, blockReason: blocked ? cache.blockReason : null,
    currentVersions: current?.versions ?? null, versions: cache?.versions ?? null,
    verifiedAt: cache?.verifiedAt ?? null,
    fingerprintPrefix: typeof cache?.fingerprint === 'string' ? cache.fingerprint.slice(0,12) : null,
    currentFingerprintPrefix: current?.fingerprint.slice(0,12) ?? null,
    api: cache?.api ? { at:cache.api.at, http:cache.api.http, model:cache.api.model, systemFingerprint:cache.api.systemFingerprint } : null,
  };
}
