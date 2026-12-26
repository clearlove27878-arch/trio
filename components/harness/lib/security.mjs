// Workspace confinement helpers, admission checks, hashing, git status and diffs.
// This module does not execute DSH; it only inspects the user's project.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import {
  BridgeError,
  bridgePaths,
  isPathSame,
  isSubpath,
  runFixedCommand,
  userHome,
} from './core.mjs';

const WIN = path.win32;
const SENSITIVE_SEGMENTS = new Set(['.git', '.codex', '.ssh']);

function lower(p) {
  return WIN.normalize(p).toLowerCase().replace(/[\\/]+$/, '');
}

export function normalizeAbsolutePath(input, label = 'path') {
  if (typeof input !== 'string' || !input.trim()) {
    throw new BridgeError('invalid_path', `${label} must be a non-empty absolute path`);
  }
  const raw = input.trim();
  if (raw.includes('\0')) throw new BridgeError('invalid_path', `${label} contains a NUL byte`);
  if (/^[\\/]{2}/.test(raw)) {
    throw new BridgeError('invalid_path', `${label} must not be a UNC or device path`);
  }
  if (!/^[A-Za-z]:[\\/]/.test(raw)) {
    throw new BridgeError('invalid_path', `${label} must be an absolute local drive path (for example C:\\project)`);
  }
  const drive = raw.slice(0, 2);
  const rest = raw.slice(2);
  const parts = rest.split(/[\\/]+/).filter((p) => p.length > 0 && p !== '.');
  if (parts.some((p) => p === '..')) {
    throw new BridgeError('invalid_path', `${label} must not contain '..' segments`);
  }
  if (parts.some((p) => p.includes(':'))) {
    throw new BridgeError('invalid_path', `${label} must not contain alternate data stream syntax`);
  }
  const normalized = WIN.normalize(`${drive}\\${parts.join('\\')}`);
  if (!WIN.isAbsolute(normalized)) throw new BridgeError('invalid_path', `${label} must be absolute`);
  return normalized;
}

export function isReparsePoint(absolute) {
  try {
    const real = fs.realpathSync.native(absolute);
    return lower(real) !== lower(WIN.normalize(path.resolve(absolute)));
  } catch {
    return false;
  }
}

export function assertNoReparse(absolute, { allowMissingLeaf = false, label = 'path' } = {}) {
  const parsed = WIN.parse(absolute);
  const segments = absolute.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  let current = parsed.root;
  for (let i = 0; i < segments.length; i += 1) {
    current = WIN.join(current, segments[i]);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT' && allowMissingLeaf && i === segments.length - 1) return;
      throw new BridgeError('invalid_path', `${label} does not exist or is not accessible`);
    }
    if (st.isSymbolicLink()) {
      throw new BridgeError('reparse_path', `${label} contains a symlink or junction: ${segments.slice(0, i + 1).join('\\')}`);
    }
  }
  try {
    const real = fs.realpathSync.native(absolute);
    if (lower(real) !== lower(absolute)) {
      throw new BridgeError('reparse_path', `${label} resolves through a reparse point`);
    }
  } catch (err) {
    if (err instanceof BridgeError) throw err;
    if (!(allowMissingLeaf && err && err.code === 'ENOENT')) {
      throw new BridgeError('invalid_path', `${label} could not be resolved safely`);
    }
  }
}

function sensitivePathCheck(workspace, settings, root, original = 'workspace') {
  const ws = lower(workspace);
  const bridgeRoot = lower(root);
  const home = lower(userHome());
  const bridgeHome = lower(settings.homeDir || path.join(root, 'home'));
  const credential = lower(settings.credentialFile || path.join(root, 'secrets', 'deepseek.dpapi'));
  const parsed = WIN.parse(ws);

  if (ws === lower(parsed.root)) throw new BridgeError('forbidden_workspace', `${original} must not be a drive root`);
  if (ws === home) throw new BridgeError('forbidden_workspace', `${original} must not be the user home root`);
  const documents = lower(path.join(userHome(), 'Documents'));
  const desktop = lower(path.join(userHome(), 'Desktop'));
  const downloads = lower(path.join(userHome(), 'Downloads'));
  if ([documents, desktop, downloads].includes(ws)) {
    throw new BridgeError('forbidden_workspace', `${original} must not be a user shell-folder root`);
  }
  if (ws === lower(path.join(process.env.SystemRoot || 'C:\\Windows'))) {
    throw new BridgeError('forbidden_workspace', `${original} must not be the Windows directory`);
  }
  if (ws === bridgeRoot || isSubpath(bridgeRoot, ws) || isSubpath(ws, bridgeRoot)) {
    throw new BridgeError('forbidden_workspace', `${original} must be outside the bridge install tree`);
  }
  if (isSubpath(ws, home) || ws === bridgeHome) {
    throw new BridgeError('forbidden_workspace', `${original} must not be an ancestor of the user or bridge home`);
  }
  if (isSubpath(ws, bridgeHome)) {
    throw new BridgeError('forbidden_workspace', `${original} must not be an ancestor of the bridge home`);
  }
  if (ws === credential || isSubpath(ws, credential)) {
    throw new BridgeError('forbidden_workspace', `${original} must not be an ancestor of the encrypted credential file`);
  }
  const credentialDir = lower(path.dirname(credential));
  if (ws === credentialDir || isSubpath(credentialDir, ws)) {
    throw new BridgeError('forbidden_workspace', `${original} must not be inside the bridge credential directory`);
  }
  const relParts = ws.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  if (relParts.some((p) => SENSITIVE_SEGMENTS.has(p))) {
    throw new BridgeError('forbidden_workspace', `${original} must not be inside .git, .codex or .ssh`);
  }
}

export function validateWorkspaceRoot(input, settings, root) {
  const normalized = normalizeAbsolutePath(input, 'workspace');
  assertNoReparse(normalized, { label: 'workspace' });
  let real;
  try {
    real = fs.realpathSync.native(normalized);
  } catch {
    throw new BridgeError('invalid_workspace', 'workspace does not exist');
  }
  let st;
  try {
    st = fs.lstatSync(real);
  } catch {
    throw new BridgeError('invalid_workspace', 'workspace is not accessible');
  }
  if (!st.isDirectory()) throw new BridgeError('invalid_workspace', 'workspace must be a directory');
  if (st.isSymbolicLink()) throw new BridgeError('reparse_path', 'workspace root must not be a symlink or junction');
  sensitivePathCheck(real, settings, root);
  return { path: real, original: normalized };
}

export function assertRegisteredWorkspace(realWorkspace, settings, root) {
  const registered = Array.isArray(settings.allowedWorkspaces) ? settings.allowedWorkspaces : [];
  const match = registered.some((entry) => {
    try {
      return isPathSame(entry, realWorkspace);
    } catch {
      return false;
    }
  });
  if (!match) {
    throw new BridgeError(
      'workspace_not_registered',
      'workspace is not in the explicit allowlist; register it locally with: node admin.mjs register <absolute workspace>',
    );
  }
  return true;
}

export function validateAllowFiles(entries, workspace) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new BridgeError('invalid_scope', 'allowFiles must be a non-empty array of relative paths');
  }
  if (entries.length > 200) throw new BridgeError('invalid_scope', 'allowFiles is limited to 200 entries');
  const ws = path.resolve(workspace);
  const out = [];
  const seen = new Set();
  for (const rawEntry of entries) {
    if (typeof rawEntry !== 'string' || !rawEntry.trim()) {
      throw new BridgeError('invalid_scope', 'each allowFiles entry must be a non-empty string');
    }
    let entry = rawEntry.trim().replace(/\\/g, '/');
    if (entry.startsWith('/') || /^[A-Za-z]:/.test(entry) || WIN.isAbsolute(entry)) {
      throw new BridgeError('invalid_scope', `allowFiles entry must be relative: ${entry}`);
    }
    if (entry.includes(':')) throw new BridgeError('invalid_scope', `allowFiles entry must not contain ADS syntax: ${entry}`);
    if (/[*?[\]{}!]/.test(entry)) throw new BridgeError('invalid_scope', `allowFiles entry must not contain globs: ${entry}`);
    const hadTrailingSlash = /[\\/]$/.test(entry);
    entry = entry.replace(/\/+$/, '');
    const parts = entry.split('/');
    if (!entry || parts.some((p) => !p || p === '.' || p === '..')) {
      throw new BridgeError('invalid_scope', `allowFiles entry is not a safe relative path: ${rawEntry}`);
    }
    if (parts.some((p) => SENSITIVE_SEGMENTS.has(p.toLowerCase()))) {
      throw new BridgeError('invalid_scope', `allowFiles entry must not touch .git/.codex/.ssh: ${entry}`);
    }
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const candidate = path.resolve(ws, ...parts);
    if (!isSubpath(ws, candidate)) {
      throw new BridgeError('invalid_scope', `allowFiles entry escapes the workspace: ${entry}`);
    }
    assertNoReparse(candidate, { allowMissingLeaf: true, label: `allowFiles entry ${entry}` });
    let st = null;
    try {
      st = fs.lstatSync(candidate);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw new BridgeError('invalid_scope', `allowFiles entry is not accessible: ${entry}`);
      }
    }
    if (!st) {
      if (hadTrailingSlash) throw new BridgeError('invalid_scope', `planned new file must not end with a slash: ${entry}`);
      const parent = path.dirname(candidate);
      let pst;
      try { pst = fs.lstatSync(parent); } catch { pst = null; }
      if (!pst || !pst.isDirectory()) {
        throw new BridgeError('invalid_scope', `parent directory of planned new file must already exist: ${entry}`);
      }
      assertNoReparse(parent, { label: `parent of ${entry}` });
      out.push({ path: entry, isDir: false, exists: false });
      continue;
    }
    if (st.isSymbolicLink()) throw new BridgeError('reparse_path', `allowFiles entry is a symlink/junction: ${entry}`);
    if (st.isDirectory()) {
      out.push({ path: entry, isDir: true, exists: true });
    } else if (st.isFile()) {
      out.push({ path: entry, isDir: false, exists: true });
    } else {
      throw new BridgeError('invalid_scope', `allowFiles entry is not a regular file or directory: ${entry}`);
    }
  }
  if (out.length === 0) throw new BridgeError('invalid_scope', 'allowFiles must contain at least one usable path');
  return out;
}

export function scopeCovers(relativePath, allowEntries) {
  const rel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  for (const entry of allowEntries) {
    const p = entry.path.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    if (rel === p) return true;
    if (entry.isDir && rel.startsWith(`${p}/`)) return true;
  }
  return false;
}

function toHashFiles(value) {
  if (value && value.files && typeof value.files === 'object') return value.files;
  return value || {};
}

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

export async function hashWorkspace(workspace, options = {}) {
  const {
    rejectSymlinks = true,
    maxFiles = 50_000,
    maxBytes = 1024 * 1024 * 1024,
  } = options;
  const root = path.resolve(workspace);
  const files = {};
  const symlinks = [];
  let count = 0;
  let totalBytes = 0;

  async function walk(dir, prefix) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      throw new BridgeError('workspace_unreadable', `workspace directory could not be read: ${prefix || '.'}`, {
        cause: err.code,
      });
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (rel === '.git' || rel.startsWith('.git/')) continue;
      const abs = path.join(dir, entry.name);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || isReparsePoint(abs)) {
        if (rejectSymlinks) {
          throw new BridgeError('workspace_symlink', `project contains a symlink or junction: ${rel}`);
        }
        let target;
        try { target = fs.readlinkSync(abs); } catch { target = fs.realpathSync.native(abs); }
        const sha256 = crypto.createHash('sha256').update(target).digest('hex');
        symlinks.push(rel);
        count += 1;
        if (count > maxFiles) throw new BridgeError('baseline_too_large', 'workspace file count exceeds the configured limit');
        files[rel] = { type: 'symlink', sha256, size: Buffer.byteLength(target) };
        continue;
      }
      if (st.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (!st.isFile()) continue;
      count += 1;
      if (count > maxFiles) throw new BridgeError('baseline_too_large', 'workspace file count exceeds the configured limit');
      totalBytes += st.size;
      if (totalBytes > maxBytes) throw new BridgeError('baseline_too_large', 'workspace size exceeds the configured limit');
      let sha256;
      try {
        sha256 = await hashFile(abs);
      } catch (err) {
        throw new BridgeError('workspace_unreadable', `workspace file could not be read: ${rel}`, { cause: err.code });
      }
      files[rel] = { type: 'file', sha256, size: st.size };
    }
  }

  await walk(root, '');
  return {
    workspace: root,
    files,
    count,
    totalBytes,
    symlinks,
    hashedAt: new Date().toISOString(),
  };
}

export function parsePorcelainZ(bufferOrText) {
  const text = Buffer.isBuffer(bufferOrText) ? bufferOrText.toString('utf8') : String(bufferOrText || '');
  const parts = text.split('\0');
  const records = [];
  for (let i = 0; i < parts.length; i += 1) {
    const rec = parts[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const rel = rec.slice(3).replace(/\\/g, '/');
    if (!rel) continue;
    const isDir = rel.endsWith('/');
    records.push({ status: xy, path: rel.replace(/\/+$/, ''), isDir });
    if (xy[0] === 'R' || xy[0] === 'C') i += 1; // skip original path record
  }
  return records;
}

function hasGitAncestor(workspace) {
  let dir = path.resolve(workspace);
  for (let i = 0; i < 12; i += 1) {
    const marker = path.join(dir, '.git');
    try {
      const st = fs.lstatSync(marker);
      // An empty, readable .git directory is only a placeholder, not a repo.
      // Files, links, non-empty or unreadable metadata still require Git checks.
      if (!st.isDirectory() || st.isSymbolicLink() || fs.readdirSync(marker).length > 0) return true;
    } catch (err) {
      if (err.code !== 'ENOENT') return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

export function gitStatus(workspace) {
  const root = path.resolve(workspace);
  const insideRepo = hasGitAncestor(root);
  const probe = runFixedCommand('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], { timeout: 20_000 });
  if (probe.error) {
    if (insideRepo) {
      throw new BridgeError('git_unavailable_in_repo', 'git executable is unavailable or blocked but this workspace is in a git worktree');
    }
    return { isRepo: false, reason: `git_unavailable:${probe.error}`, porcelainZBase64: '', dirty: [] };
  }
  if (probe.status !== 0 || probe.stdout.trim() !== 'true') {
    if (insideRepo) {
      throw new BridgeError('git_status_failed', 'workspace looks like a git repository but git could not inspect it');
    }
    return { isRepo: false, reason: 'not_a_repository', porcelainZBase64: '', dirty: [] };
  }
  const topRun = runFixedCommand('git', ['-C', root, 'rev-parse', '--show-toplevel'], { timeout: 20_000 });
  if (topRun.status !== 0 || !topRun.stdout.trim()) {
    throw new BridgeError('git_status_failed', 'git repository top level could not be determined');
  }
  let topLevel;
  try { topLevel = fs.realpathSync.native(path.resolve(topRun.stdout.trim())); } catch { topLevel = path.resolve(topRun.stdout.trim()); }
  const prefix = path.relative(topLevel, root).replace(/\\/g, '/');
  if (prefix === '..' || prefix.startsWith('../') || path.isAbsolute(prefix)) {
    throw new BridgeError('git_status_failed', 'workspace is not inside the detected git worktree');
  }
  const status = runFixedCommand(
    'git',
    ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--', '.'],
    { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
  );
  if (status.status !== 0) {
    throw new BridgeError('git_status_failed', 'git status failed; refusing to run without a reliable dirty-file baseline');
  }
  const records = parsePorcelainZ(status.stdout);
  const prefixLower = prefix.toLowerCase();
  const cwdRelative = Boolean(prefix) && records.length > 0 && !records.some((r) => {
    const p = r.path.toLowerCase();
    return p === prefixLower || p.startsWith(`${prefixLower}/`);
  });
  const scoped = [];
  for (const r of records) {
    let rel = r.path;
    if (prefix && !cwdRelative) {
      const relLower = rel.toLowerCase();
      if (relLower === prefixLower) continue;
      if (!relLower.startsWith(`${prefixLower}/`)) continue;
      rel = rel.slice(prefix.length + 1);
    }
    if (!rel) continue;
    let isDir = r.isDir;
    if (!isDir) {
      try { isDir = fs.lstatSync(path.join(root, ...rel.split('/'))).isDirectory(); } catch { /* deleted */ }
    }
    scoped.push({ path: rel, status: r.status, isDir });
  }
  return {
    isRepo: true,
    reason: 'ok',
    topLevel,
    workspacePrefix: prefix || '.',
    porcelainZBase64: Buffer.from(status.stdout, 'utf8').toString('base64'),
    dirty: scoped,
    dirtyCount: scoped.length,
  };
}

export function dirtyScopeOverlap(allowEntries, dirty) {
  const overlaps = [];
  for (const item of dirty || []) {
    const dirtyPath = item.path.replace(/\\/g, '/').replace(/\/+$/, '');
    for (const entry of allowEntries) {
      const scopePath = entry.path.replace(/\\/g, '/').replace(/\/+$/, '');
      const scopeCoversDirty = entry.isDir
        ? dirtyPath.toLowerCase() === scopePath.toLowerCase() || dirtyPath.toLowerCase().startsWith(`${scopePath.toLowerCase()}/`)
        : dirtyPath.toLowerCase() === scopePath.toLowerCase();
      const dirtyCoversScope = item.isDir
        ? scopePath.toLowerCase() === dirtyPath.toLowerCase() || scopePath.toLowerCase().startsWith(`${dirtyPath.toLowerCase()}/`)
        : false;
      if (scopeCoversDirty || dirtyCoversScope) {
        overlaps.push({ scope: entry.path, dirty: dirtyPath, status: item.status });
        break;
      }
    }
    if (overlaps.length >= 50) break;
  }
  return overlaps;
}

async function collectFilesForBackup(workspace, roots) {
  const ws = path.resolve(workspace);
  const found = new Map();
  const seenDirs = new Set();

  async function addFile(abs) {
    const rel = path.relative(ws, abs).replace(/\\/g, '/');
    if (!rel || rel.startsWith('../') || rel === '..') {
      throw new BridgeError('invalid_scope', 'backup path escaped the workspace');
    }
    if (rel === '.git' || rel.startsWith('.git/')) return;
    const key = rel.toLowerCase();
    if (found.has(key)) return;
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || isReparsePoint(abs)) throw new BridgeError('reparse_path', `cannot back up symlink/junction: ${rel}`);
    if (!st.isFile()) return;
    found.set(key, { abs, rel, size: st.size });
  }

  async function walk(absDir) {
    const key = path.resolve(absDir).toLowerCase();
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    const entries = await fsp.readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const abs = path.join(absDir, entry.name);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || isReparsePoint(abs)) throw new BridgeError('reparse_path', `cannot back up through symlink/junction: ${abs}`);
      if (st.isDirectory()) await walk(abs);
      else if (st.isFile()) await addFile(abs);
    }
  }

  for (const item of roots) {
    const rel = String(item.path || item).replace(/\\/g, '/').replace(/\/+$/, '');
    if (!rel || rel.split('/').some((p) => p === '..')) continue;
    const abs = path.resolve(ws, ...rel.split('/'));
    if (!isSubpath(ws, abs)) continue;
    let st;
    try { st = fs.lstatSync(abs); } catch { continue; }
    if (st.isSymbolicLink() || isReparsePoint(abs)) throw new BridgeError('reparse_path', `cannot back up symlink/junction: ${rel}`);
    if (st.isDirectory()) await walk(abs);
    else if (st.isFile()) await addFile(abs);
  }
  return [...found.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

export async function backupScope(jobDir, workspace, allowEntries, dirty, options = {}) {
  const maxFiles = options.maxFiles ?? 20_000;
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
  const roots = [...allowEntries.map((e) => ({ path: e.path })), ...(dirty || []).map((d) => ({ path: d.path }))];
  const files = await collectFilesForBackup(workspace, roots);
  const totalBytes = files.reduce((n, f) => n + f.size, 0);
  if (files.length > maxFiles || totalBytes > maxBytes) {
    throw new BridgeError('backup_too_large', 'scope/dirty backup exceeds configured limits; narrow allowFiles or raise limits');
  }
  const backupRoot = path.join(jobDir, 'baseline-files');
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  for (const file of files) {
    const dest = path.join(backupRoot, ...file.rel.split('/'));
    if (!isSubpath(backupRoot, dest)) throw new BridgeError('invalid_scope', 'backup destination escaped job directory');
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.copyFileSync(file.abs, dest);
  }
  return {
    files: files.length,
    bytes: totalBytes,
    paths: files.slice(0, 100).map((f) => f.rel),
    truncated: files.length > 100,
    backupRoot: 'baseline-files',
  };
}

export function diffWorkspace(beforeValue, afterValue, allowEntries) {
  const before = toHashFiles(beforeValue);
  const after = toHashFiles(afterValue);
  const changed = [];
  const created = [];
  const deleted = [];
  let changedBytes = 0;
  let outsideCount = 0;
  const outside = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const rel of keys) {
    const b = before[rel];
    const a = after[rel];
    let kind = null;
    if (!b && a) kind = 'created';
    else if (b && !a) kind = 'deleted';
    else if (b && a && (b.sha256 !== a.sha256 || b.type !== a.type)) kind = 'modified';
    if (!kind) continue;
    const entry = {
      path: rel,
      change: kind,
      type: a ? a.type : b.type,
      bytesBefore: b ? b.size : 0,
      bytesAfter: a ? a.size : 0,
      sha256Before: b ? b.sha256 : null,
      sha256After: a ? a.sha256 : null,
    };
    changedBytes += Math.abs((a ? a.size : 0) - (b ? b.size : 0));
    if (kind === 'created') created.push(entry);
    else if (kind === 'deleted') deleted.push(entry);
    else changed.push(entry);
    if (!scopeCovers(rel, allowEntries)) {
      outsideCount += 1;
      if (outside.length < 100) outside.push(entry.path);
    }
  }
  const all = [...created, ...changed, ...deleted].sort((a, b) => a.path.localeCompare(b.path));
  const limit = 200;
  return {
    total: all.length,
    created: created.length,
    modified: changed.length,
    deleted: deleted.length,
    changedBytes,
    outsideScopeCount: outsideCount,
    outsideScope: outside,
    files: all.slice(0, limit),
    truncated: all.length > limit,
  };
}

export function scopeSummary(allowEntries) {
  return allowEntries.map((e) => ({ path: e.path, isDir: e.isDir, exists: e.exists }));
}

export function safeRemoveJobDir(root, jobId) {
  const dir = path.join(bridgePaths(root).jobs, jobId);
  const jobsRoot = path.resolve(bridgePaths(root).jobs);
  if (!isSubpath(jobsRoot, dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

export function checkBridgeDepth(env = process.env) {
  const key = Object.keys(env || {}).find((k) => k.toLowerCase() === 'codex_antigravity_bridge_depth');
  if (!key) return { allowed: true, depth: 0 };
  const raw = env[key];
  if (raw === '0') return { allowed: true, depth: 0 };
  return {
    allowed: false,
    code: 'bridge_depth_blocked',
    error: 'Blocked: non-zero or invalid CODEX_ANTIGRAVITY_BRIDGE_DEPTH.',
  };
}

export function checkSourceMetadata(env = process.env) {
  const raw = env?.ANTIGRAVITY_SOURCE_METADATA;
  if (raw === undefined || raw === '') return { allowed: true };
  if (typeof raw !== 'string') {
    return { allowed: false, code: 'subagent_blocked', error: 'Blocked: invalid ANTIGRAVITY_SOURCE_METADATA.' };
  }
  let metadata;
  try {
    metadata = JSON.parse(raw);
  } catch {
    return { allowed: false, code: 'subagent_blocked', error: 'Blocked: invalid ANTIGRAVITY_SOURCE_METADATA.' };
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return { allowed: false, code: 'subagent_blocked', error: 'Blocked: invalid ANTIGRAVITY_SOURCE_METADATA.' };
  }
  const ids = [metadata.rootConversationId, metadata.conversationId, metadata.tool?.conversationId]
    .filter((id) => id !== undefined);
  if (ids.some((id) => typeof id !== 'string' || !id.trim() || id !== ids[0])) {
    return { allowed: false, code: 'subagent_blocked', error: 'Blocked: non-root ANTIGRAVITY_SOURCE_METADATA.' };
  }
  return { allowed: true };
}
