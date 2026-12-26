#!/usr/bin/env node
// Local administrator CLI. MCP callers cannot register workspaces or change settings.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  BridgeError,
  bridgePaths,
  ensurePrivateDir,
  findOnPath,
  isPathSame,
  readSettings,
  redactAndBound,
  writeSettings,
  defaultSettings,
} from './lib/core.mjs';
import { acquireLock, recoverStaleLock } from './lib/lock.mjs';
import {
  normalizeAbsolutePath,
  validateWorkspaceRoot,
} from './lib/security.mjs';
import {
  cancelJob,
  getJobStatus,
  listJobsForAdmin,
  readJob,
  runDoctor,
} from './lib/jobs.mjs';
import {
  credentialFileStatus,
  encryptCredential,
  ensureDshHome,
} from './lib/dsh.mjs';
import { TERMINAL_STATUSES } from './lib/jobs.mjs';
import { requireConsent, codexThread } from './lib/codex-consent.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));

function out(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function usage() {
  process.stderr.write([
    'Usage:',
    '  node admin.mjs install [--dsh <absolute dsh.cmd>] [--codex <absolute codex>]',
    '  node admin.mjs register <absolute workspace>',
    '  node admin.mjs doctor [--live]',
    '  node admin.mjs recover-lock',
    '  node admin.mjs status <jobId>',
    '  node admin.mjs cancel <jobId>',
    '  node admin.mjs credential set [--force]',
    '  node admin.mjs credential status',
    '  node admin.mjs prune [--days 30]',
    '',
    'Use the Trio installer to register the MCP servers.',
  ].join('\n') + '\n');
}

function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--live') flags.live = true;
    else if (arg === '--force') flags.force = true;
    else if (arg === '--days') flags.days = Number(argv[++i]);
    else if (arg === '--dsh') flags.dsh = argv[++i];
    else if (arg === '--codex') flags.codex = argv[++i];
    else if (arg.startsWith('--')) throw new BridgeError('invalid_arguments', `unknown option: ${arg}`);
    else rest.push(arg);
  }
  return { flags, rest };
}

async function install(flags) {
  const lock = await acquireLock(root, { purpose: 'install', waitMs: 5000 });
  try {
    const settingsPath = bridgePaths(root).settings;
    ensurePrivateDir(bridgePaths(root).state);
    ensurePrivateDir(bridgePaths(root).jobs);
    ensurePrivateDir(bridgePaths(root).temp);
    ensurePrivateDir(bridgePaths(root).selfcheck);
    let settings;
    let created = false;
    if (fs.existsSync(settingsPath)) {
      settings = readSettings(root, { mustExist: true });
    } else {
      settings = defaultSettings(root);
      if (flags.dsh) settings.dshCli = normalizeAbsolutePath(flags.dsh, 'dshCli');
      else {
        const found = findOnPath('dsh.cmd');
        if (found.length > 0) settings.dshCli = found[0];
      }
      if (flags.codex) settings.codexCommand = normalizeAbsolutePath(flags.codex, 'codexCommand');
      else {
        const found = [...findOnPath('codex.exe'), ...findOnPath('codex.cmd')];
        if (found.length > 0) settings.codexCommand = found[0];
      }
      writeSettings(root, settings);
      created = true;
    }
    ensurePrivateDir(path.dirname(settings.credentialFile));
    const homePaths = ensureDshHome(settings);
    out({
      ok: true,
      created,
      settingsPath,
      dshCli: settings.dshCli || null,
      codexCommand: settings.codexCommand || null,
      allowedWorkspaceCount: settings.allowedWorkspaces.length,
      homeIsolated: true,
      homePaths: {
        home: homePaths.home,
        temp: homePaths.temp,
      },
      credentialPresent: credentialFileStatus(settings).present,
      next: [
        'Set the DeepSeek API key: node admin.mjs credential set',
        'Register an exact workspace: node admin.mjs register <absolute workspace>',
        'Use the Trio installer to register the MCP servers.',
      ],
    });
  } finally {
    lock.release();
  }
}

async function register(workspaceArg) {
  if (!workspaceArg) throw new BridgeError('invalid_arguments', 'register requires an absolute workspace path');
  const normalized = normalizeAbsolutePath(workspaceArg, 'workspace');
  const lock = await acquireLock(root, { purpose: 'register-workspace', waitMs: 5000 });
  try {
    const settings = readSettings(root, { mustExist: true });
    const workspace = validateWorkspaceRoot(normalized, settings, root);
    if (settings.allowedWorkspaces.some((entry) => {
      try { return isPathSame(entry, workspace.path); } catch { return false; }
    })) {
      throw new BridgeError('workspace_already_registered', 'workspace is already registered');
    }
    settings.allowedWorkspaces = [...settings.allowedWorkspaces, workspace.path];
    writeSettings(root, settings);
    out({
      ok: true,
      registered: workspace.path,
      allowedWorkspaceCount: settings.allowedWorkspaces.length,
    });
  } finally {
    lock.release();
  }
}

function readStdinString() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function promptCredentialFile(settings) {
  ensurePrivateDir(path.dirname(settings.credentialFile));
  const p = settings.credentialFile.replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference='Stop'",
    'try {',
    '  $s = Read-Host -AsSecureString "DeepSeek API key"',
    '  if ($s.Length -lt 8) { throw "credential too short" }',
    "  [void][Reflection.Assembly]::LoadWithPartialName('System.Security')",
    '  $b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)',
    '  try { $bytes=[Text.Encoding]::UTF8.GetBytes([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)); $cipher=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    `    [IO.File]::WriteAllText('${p}','DPAPI1:'+[Convert]::ToBase64String($cipher))`,
    '  } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }',
    '} catch { exit 2 }',
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], {
    env: Object.fromEntries(Object.entries(process.env).filter(([k])=>k.toLowerCase()!=='psmodulepath')),
    stdio: 'inherit',
    windowsHide: false,
    timeout: 120_000,
  });
  if (r.status !== 0) throw new BridgeError('credential_encrypt_failed', 'DPAPI credential prompt failed');
}

async function credential(rest, flags) {
  const sub = rest[0];
  const settings = readSettings(root, { mustExist: true });
  if (sub === 'status') {
    out({ ok: true, credential: credentialFileStatus(settings), note: 'The key itself is never printed.' });
    return;
  }
  if (sub !== 'set') throw new BridgeError('invalid_arguments', 'credential requires set|status');
  const lock = await acquireLock(root, { purpose: 'credential', waitMs: 5000 });
  try {
    const fresh = readSettings(root, { mustExist: true });
    if (!flags.force && credentialFileStatus(fresh).present) {
      throw new BridgeError('credential_exists', 'credential already exists; rotate explicitly with --force');
    }
    if (process.stdin.isTTY) {
      promptCredentialFile(fresh);
    } else {
      const key = readStdinString().trim();
      encryptCredential(fresh, key);
    }
    out({ ok: true, credential: credentialFileStatus(fresh), note: 'Encrypted with Windows DPAPI for the current user.' });
  } finally {
    lock.release();
  }
}

async function prune(flags) {
  const days = Number.isFinite(flags.days) && flags.days >= 0 ? flags.days : 30;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const lock = await acquireLock(root, { purpose: 'prune', waitMs: 10_000 });
  let removedJobs = 0;
  let removedSelfchecks = 0;
  try {
    for (const item of listJobsForAdmin(root)) {
      if (item.mtimeMs > cutoff) continue;
      let record;
      try { record = readJob(root, item.jobId); } catch { continue; }
      const terminal = TERMINAL_STATUSES.has(record.result?.status) || TERMINAL_STATUSES.has(record.job.status);
      if (!terminal) continue;
      fs.rmSync(path.join(bridgePaths(root).jobs, item.jobId), { recursive: true, force: true });
      removedJobs += 1;
    }
    const selfcheckDir = bridgePaths(root).selfcheck;
    let entries = [];
    try { entries = fs.readdirSync(selfcheckDir, { withFileTypes: true }); } catch { /* none */ }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const abs = path.join(selfcheckDir, entry.name);
      try {
        if (fs.statSync(abs).mtimeMs <= cutoff) {
          fs.rmSync(abs, { recursive: true, force: true });
          removedSelfchecks += 1;
        }
      } catch { /* ignore */ }
    }
  } finally {
    lock.release();
  }
  out({ ok: true, olderThanDays: days, removedJobs, removedSelfchecks, note: 'Only bridge-owned diagnostics were pruned.' });
}

async function main() {
  const { flags, rest } = parseFlags(process.argv.slice(2));
  const command = rest[0];
  if (!command || command === 'help' || command === '--help') {
    usage();
    process.exitCode = command ? 0 : 1;
    return;
  }
  if (command === 'install') {
    await install(flags);
    return;
  }
  if(command==='recover-lock'){out(await recoverStaleLock(root));return;}
  if (command === 'register') {
    await register(rest[1]);
    return;
  }
  if (command === 'doctor') {
    if (flags.live && process.env.CODEX_THREAD_ID) {
      requireConsent(root, codexThread({ threadId: process.env.CODEX_THREAD_ID }));
    }
    const result = await runDoctor({
      root, live: flags.live === true, codexThreadId: process.env.CODEX_THREAD_ID || null,
      hostVersion: /^[0-9][a-z0-9.+_-]{0,99}$/i.test(process.env.CODEX_VERSION || '') ? process.env.CODEX_VERSION : null,
    });
    out(result);
    if (flags.live ? result.ok !== true : !result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'status') {
    if (!rest[1]) throw new BridgeError('invalid_arguments', 'status requires a jobId');
    out(await getJobStatus({ root, jobId: rest[1] }));
    return;
  }
  if (command === 'cancel') {
    if (!rest[1]) throw new BridgeError('invalid_arguments', 'cancel requires a jobId');
    out(await cancelJob({ root, jobId: rest[1] }));
    return;
  }
  if (command === 'credential') {
    await credential(rest.slice(1), flags);
    return;
  }
  if (command === 'prune') {
    await prune(flags);
    return;
  }
  throw new BridgeError('invalid_arguments', `unknown command: ${command}`);
}

main().catch((err) => {
  const code = err?.code || 'admin_error';
  const message = redactAndBound(err?.message || 'admin command failed', 2000);
  process.stderr.write(`${code}: ${message}\n`);
  process.exitCode = 1;
});
