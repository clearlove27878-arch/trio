// Core utilities: settings, private files, process identity, redaction.
// Windows-only bridge. No dependencies outside Node 24 builtins.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const BRIDGE_VERSION = '1.0.6';
export const BRIDGE_NAME = 'deepseek-harness-bridge';
export const MAX_TASK_SECONDS = 7200;
export const DEFAULT_SELF_CHECK_TIMEOUT_MS = 120_000;
export const API_PROBE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export class BridgeError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.details = details;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function bridgePaths(root) {
  const resolved = path.resolve(root);
  return {
    root: resolved,
    settings: path.join(resolved, 'settings.json'),
    state: path.join(resolved, 'state'),
    jobs: path.join(resolved, 'state', 'jobs'),
    temp: path.join(resolved, 'state', 'tmp'),
    selfcheck: path.join(resolved, 'state', 'selfcheck'),
    lock: path.join(resolved, 'state', 'bridge.lock'),
    compatibility: path.join(resolved, 'state', 'compatibility.json'),
    compatibilityHistory: path.join(resolved, 'state', 'compatibility-history.jsonl'),
    installBackups: path.join(resolved, 'state', 'install-backups'),
    installManifest: path.join(resolved, 'state', 'install-manifest.json'),
    server: path.join(resolved, 'server.mjs'),
    worker: path.join(resolved, 'worker.mjs'),
  };
}

export function defaultSettings(root) {
  const r = path.resolve(root);
  return {
    dshCli: '',
    codexCommand: '',
    allowedWorkspaces: [],
    credentialFile: path.join(r, 'secrets', 'deepseek.dpapi'),
    homeDir: path.join(r, 'home'),
    maxTaskSeconds: 1800,
    pythonCommand: '',
    baselineMaxFiles: 50_000,
    baselineMaxBytes: 1024 * 1024 * 1024,
    backupMaxFiles: 20_000,
    backupMaxBytes: 256 * 1024 * 1024,
  };
}

function resolveConfigPath(root, value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new BridgeError('settings_invalid', `${label} must be a non-empty absolute path`);
  }
  if (!path.win32.isAbsolute(value) || /^[\\/]{2}/.test(value)) {
    throw new BridgeError('settings_invalid', `${label} must be an absolute local drive path`);
  }
  const resolved = path.resolve(value);
  return resolved;
}

function isInsideOrEqual(parent, child) {
  const p = path.resolve(parent).toLowerCase().replace(/[\\/]+$/, '');
  const c = path.resolve(child).toLowerCase().replace(/[\\/]+$/, '');
  return c === p || c.startsWith(p + path.sep);
}

export function validateSettings(settings, root) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new BridgeError('settings_invalid', 'settings.json must contain an object');
  }
  const defaults = defaultSettings(root);
  const merged = { ...defaults, ...settings };
  if (typeof merged.dshCli !== 'string' || typeof merged.codexCommand !== 'string') {
    throw new BridgeError('settings_invalid', 'dshCli and codexCommand must be strings');
  }
  for (const [key, value] of [['dshCli', merged.dshCli], ['codexCommand', merged.codexCommand]]) {
    if (!value) continue;
    if (!path.win32.isAbsolute(value) || /^[\\/]{2}/.test(value)) {
      throw new BridgeError('settings_invalid', `${key} must be an absolute local drive path when set`);
    }
  }
  merged.homeDir = resolveConfigPath(root, merged.homeDir, 'homeDir');
  merged.credentialFile = resolveConfigPath(root, merged.credentialFile, 'credentialFile');
  const r = path.resolve(root);
  if (!isInsideOrEqual(r, merged.homeDir) || path.resolve(merged.homeDir) === r) {
    throw new BridgeError('settings_invalid', 'homeDir must be a private directory inside the bridge install root');
  }
  if (!isInsideOrEqual(r, merged.credentialFile)) {
    throw new BridgeError('settings_invalid', 'credentialFile must be inside the bridge install root');
  }
  if (!Array.isArray(merged.allowedWorkspaces) || merged.allowedWorkspaces.some((w) => typeof w !== 'string')) {
    throw new BridgeError('settings_invalid', 'allowedWorkspaces must be an array of absolute path strings');
  }
  for (const entry of merged.allowedWorkspaces) {
    if (!path.win32.isAbsolute(entry) || /^[\\/]{2}/.test(entry) || entry.split(/[\\/]+/).includes('..')) {
      throw new BridgeError('settings_invalid', 'allowedWorkspaces entries must be absolute local drive paths without ..');
    }
  }
  if (!Number.isInteger(merged.maxTaskSeconds) || merged.maxTaskSeconds < 1 || merged.maxTaskSeconds > MAX_TASK_SECONDS) {
    throw new BridgeError('settings_invalid', `maxTaskSeconds must be an integer from 1 to ${MAX_TASK_SECONDS}`);
  }
  if (typeof merged.pythonCommand !== 'string') {
    throw new BridgeError('settings_invalid', 'pythonCommand must be a string');
  }
  delete merged._configured;
  for (const [key, min, max] of [
    ['baselineMaxFiles', 1, 2_000_000],
    ['baselineMaxBytes', 1024, 20 * 1024 * 1024 * 1024],
    ['backupMaxFiles', 1, 500_000],
    ['backupMaxBytes', 1024, 5 * 1024 * 1024 * 1024],
  ]) {
    if (!Number.isInteger(merged[key]) || merged[key] < min || merged[key] > max) {
      throw new BridgeError('settings_invalid', `${key} must be an integer from ${min} to ${max}`);
    }
  }
  return merged;
}

export function readSettings(root, { mustExist = false } = {}) {
  const p = bridgePaths(root).settings;
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      if (mustExist) throw new BridgeError('settings_missing', 'settings.json is missing; run: node admin.mjs install');
      return { ...defaultSettings(root), _configured: false };
    }
    throw new BridgeError('settings_invalid', 'settings.json could not be read');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BridgeError('settings_invalid', 'settings.json is not valid JSON');
  }
  const validated = validateSettings(parsed, root);
  validated._configured = true;
  return validated;
}

export function writeSettings(root, settings) {
  const validated = validateSettings(settings, root);
  atomicWriteJson(bridgePaths(root).settings, validated, 0o600);
  return validated;
}

export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function atomicWriteFile(file, data, mode = 0o600) {
  const dir = path.dirname(file);
  ensurePrivateDir(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data);
    try { fs.fsyncSync(fd); } catch { /* best effort */ }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function atomicWriteJson(file, value, mode = 0o600) {
  atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}

export function readJson(file, fallback = undefined) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    if (err instanceof SyntaxError) throw new BridgeError('state_corrupt', `Corrupt bridge state file: ${path.basename(file)}`);
    throw err;
  }
}

export function appendJsonLine(file, record, maxBytes = 2 * 1024 * 1024) {
  ensurePrivateDir(path.dirname(file));
  const line = `${JSON.stringify(record)}\n`;
  let size = 0;
  try { size = fs.statSync(file).size; } catch { /* absent */ }
  if (size + Buffer.byteLength(line) > maxBytes) {
    // Keep bridge diagnostics bounded: rotate once, then start a fresh history.
    try { fs.renameSync(file, `${file}.1`); } catch { /* ignore */ }
  }
  fs.appendFileSync(file, line, { mode: 0o600 });
}

export function newJobId() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `${stamp}-${crypto.randomBytes(8).toString('hex')}`;
}

export function isJobId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{5,80}$/i.test(value);
}

export function jobDir(root, jobId) {
  if (!isJobId(jobId)) throw new BridgeError('invalid_job_id', 'jobId is not a valid bridge job id');
  return path.join(bridgePaths(root).jobs, jobId);
}

export function userHome() {
  return os.homedir();
}

export function isPathSame(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

export function isSubpath(parent, child) {
  const p = path.resolve(parent).toLowerCase().replace(/[\\/]+$/, '');
  const c = path.resolve(child).toLowerCase().replace(/[\\/]+$/, '');
  return c !== p && c.startsWith(p + path.sep);
}

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/\bBearer\s+[A-Za-z0-9._~+/\-=]{8,}/gi, 'Bearer [REDACTED]'],
  [/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret)\b(\s*[:=]\s*)["']?[^\s"'`,;]{6,}/gi, '$1$2[REDACTED]'],
  [/\b(DEEPSEEK_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY)\b(\s*[:=]\s*)["']?[^\s"'`,;]{6,}/gi, '$1$2[REDACTED]'],
];

export function redactText(input, extraSecrets = []) {
  if (input === null || input === undefined) return '';
  let text = typeof input === 'string' ? input : String(input);
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  text = text.replace(/(["'](?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret)["']\s*:\s*)["'][^"']*["']/gi, '$1"[REDACTED]"');
  for (const [re, replacement] of SECRET_PATTERNS) {
    text = text.replace(re, replacement);
  }
  return text;
}

export function boundText(input, max = 4000) {
  const text = typeof input === 'string' ? input : String(input ?? '');
  const clean = text.replace(/\u0000/g, '').replace(/\r\n/g, '\n');
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 20))}\n[truncated]`;
}

export function redactAndBound(input, max = 4000, extraSecrets = []) {
  return boundText(redactText(input, extraSecrets), max);
}

export function redactDeep(value, extraSecrets = [], depth = 0) {
  if (depth > 8) return '[depth-limit]';
  if (typeof value === 'string') return redactAndBound(value, 8000, extraSecrets);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redactDeep(v, extraSecrets, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).slice(0, 200)) {
      if (/token|secret|password|passwd|api[_-]?key|credential/i.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactDeep(value[key], extraSecrets, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function powershell(script, { input, timeout = 15_000, maxBuffer = 128 * 1024 } = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    env: Object.fromEntries(Object.entries(process.env).filter(([k])=>k.toLowerCase()!=='psmodulepath')),
    windowsHide: true,
    shell: false,
    timeout,
    encoding: 'utf8',
    input,
    maxBuffer,
  });
}

export function getProcessStartMs(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const script = [
    "$ErrorActionPreference='Stop'",
    'try {',
    `  $p = Get-Process -Id ${pid} -ErrorAction Stop`,
    '  if ($null -ne $p.StartTime) { ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds(); exit 0 }',
    '} catch {}',
    'try {',
    `  $p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop`,
    '  if ($null -eq $p.CreationDate) { exit 3 }',
    '  ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()',
    '} catch { exit 3 }',
  ].join('\n');
  const r = powershell(script, { timeout: 6000, maxBuffer: 16 * 1024 });
  if (r.status !== 0 || typeof r.stdout !== 'string') return null;
  const n = Number(r.stdout.trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function processStatus(pid, expectedStartMs = null) {
  if (!Number.isInteger(pid) || pid <= 0) return { alive: false, startMs: null, startMatches: null, ambiguous: false };
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (err) {
    if (err && err.code === 'EPERM') alive = true;
    else if (err && err.code === 'ESRCH') alive = false;
    else return { alive: false, startMs: null, startMatches: null, ambiguous: true };
  }
  if (!alive) return { alive: false, startMs: null, startMatches: null, ambiguous: false };
  if (!Number.isFinite(expectedStartMs)) {
    return { alive: true, startMs: null, startMatches: null, ambiguous: true };
  }
  const actual = getProcessStartMs(pid);
  if (actual === null) return { alive: true, startMs: null, startMatches: null, ambiguous: true };
  const matches = Math.abs(actual - expectedStartMs) <= 2500;
  return { alive: true, startMs: actual, startMatches: matches, ambiguous: false };
}

export function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, status: null, detail: 'invalid pid' };
  const r = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
    windowsHide: true,
    shell: false,
    timeout: 15_000,
    encoding: 'utf8',
    maxBuffer: 64 * 1024,
  });
  return {
    ok: r.status === 0,
    status: typeof r.status === 'number' ? r.status : null,
    detail: boundText(redactText(`${r.stdout || ''} ${r.stderr || ''}`.trim()), 500),
  };
}

export function runFixedCommand(command, args, options = {}) {
  const r = spawnSync(command, args, {
    windowsHide: true,
    shell: false,
    encoding: 'utf8',
    timeout: options.timeout ?? 15_000,
    maxBuffer: options.maxBuffer ?? 1024 * 1024,
    cwd: options.cwd,
    env: options.env,
    input: options.input,
  });
  return {
    status: typeof r.status === 'number' ? r.status : null,
    signal: r.signal || null,
    stdout: typeof r.stdout === 'string' ? r.stdout : '',
    stderr: typeof r.stderr === 'string' ? r.stderr : '',
    error: r.error ? String(r.error.code || r.error.message || r.error) : null,
  };
}

export function findOnPath(exeName) {
  const r = runFixedCommand('where.exe', [exeName], { timeout: 8000 });
  if (r.status !== 0) return [];
  return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

export function fileIdentity(file) {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) return { path: file, exists: true, symlink: true };
    return {
      path: file,
      exists: true,
      symlink: false,
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
      kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other',
    };
  } catch {
    return { path: file, exists: false };
  }
}

export function isFile(file) {
  try { return fs.lstatSync(file).isFile(); } catch { return false; }
}

export function isDirectory(file) {
  try { return fs.lstatSync(file).isDirectory(); } catch { return false; }
}
