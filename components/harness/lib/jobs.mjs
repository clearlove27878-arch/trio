// Job orchestration, detached worker lifecycle, recovery, status, cancel, doctor.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  BRIDGE_VERSION,
  BridgeError,
  atomicWriteJson,
  bridgePaths,
  ensurePrivateDir,
  getProcessStartMs,
  isJobId,
  isPathSame,
  jobDir,
  killTree,
  newJobId,
  nowIso,
  processStatus,
  readJson,
  readSettings,
  redactAndBound,
  sha256Hex,
  sleep,
} from './core.mjs';
import {
  backupScope,
  diffWorkspace,
  dirtyScopeOverlap,
  gitStatus,
  hashWorkspace,
  safeRemoveJobDir,
  scopeSummary,
  validateAllowFiles,
  validateWorkspaceRoot,
  assertRegisteredWorkspace,
} from './security.mjs';
import {
  GUARD_LIMITATIONS,
  buildPrompt,
  isSessionId,
  validateStartArgs,
} from './protocol.mjs';
import {
  buildChildEnv,
  buildDshArgs,
  compatibilitySummary,
  collectFingerprint,
  executionIdentity,
  credentialFileStatus,
  ensureCompatibility,
  ensureDshHome,
  probeDsh,
  readCredential,
  resolveDsh,
} from './dsh.mjs';
import { executeDsh } from './runner.mjs';
import { acquireLock } from './lock.mjs';
import { requireConsent } from './codex-consent.mjs';

export const TERMINAL_STATUSES = new Set(['succeeded', 'no_changes', 'scope_violation', 'timed_out', 'cancelled', 'failed', 'interrupted']);

function isTerminalResult(result) {
  return Boolean(result && typeof result.status === 'string' && TERMINAL_STATUSES.has(result.status));
}

function readResult(dir) {
  return readJson(path.join(dir, 'result.json'), null);
}

function readLease(dir) {
  try { return readJson(path.join(dir, 'lease.json'), null); } catch { return null; }
}

export function readJob(root, jobId) {
  if (!isJobId(jobId)) throw new BridgeError('invalid_job_id', 'jobId is not a valid bridge job id');
  const dir = jobDir(root, jobId);
  let job;
  try {
    job = readJson(path.join(dir, 'job.json'), null);
  } catch (err) {
    if (err instanceof BridgeError) throw err;
    throw new BridgeError('state_corrupt', 'job metadata could not be read');
  }
  if (!job) throw new BridgeError('job_not_found', 'job not found');
  if (job.jobId !== jobId) throw new BridgeError('state_corrupt', 'job metadata does not match its directory');
  return { dir, job, result: readResult(dir), lease: readLease(dir) };
}

function listJobs(root) {
  const dir = bridgePaths(root).jobs;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isDirectory() && isJobId(e.name))
    .map((e) => {
      try {
        const st = fs.statSync(path.join(dir, e.name));
        return { jobId: e.name, mtimeMs: st.mtimeMs };
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function workerAlive(lease, job) {
  const pid = lease?.workerPid || job?.workerPid;
  const start = lease?.workerStartMs || job?.workerStartMs;
  if (!Number.isInteger(pid) || pid <= 0) {
    // A start that is still being prepared has no PID yet. Do not declare it
    // interrupted during that short window.
    if (job?.status === 'starting' && job?.createdAt) {
      const age = Date.now() - Date.parse(job.createdAt);
      if (Number.isFinite(age) && age >= 0 && age < 120_000) return { alive: true, ambiguous: true, starting: true };
    }
    return { alive: false, ambiguous: false };
  }
  const status = processStatus(pid, start);
  return { alive: status.alive && status.startMatches !== false, ambiguous: status.ambiguous };
}

function writeResult(root, jobId, result) {
  const dir = jobDir(root, jobId);
  atomicWriteJson(path.join(dir, 'result.json'), result, 0o600);
}

function interruptedResult(job, lease, reason = 'worker_exited_without_result') {
  return {
    jobId: job.jobId,
    status: 'interrupted',
    workspace: job.workspace,
    createdAt: job.createdAt,
    startedAt: job.createdAt,
    finishedAt: nowIso(),
    exitCode: Number.isInteger(lease?.exitCode) ? lease.exitCode : null,
    timedOut: false,
    sessionId: isSessionId(lease?.sessionId) ? lease.sessionId : null,
    sessionIdVerified: isSessionId(lease?.sessionId),
    finalSummary: '',
    actualChanges: { unknown: true, reason: 'worker_interrupted' },
    modelEvidence: {
      requestedProvider: 'deepseek-official',
      requestedModel: 'deepseek-flash',
      observedModel: null,
      turnSucceeded: false,
    },
    versions: job.versions || null,
    error: { code: 'interrupted', message: `Worker lease ended without a final result (${reason})` },
    diagnostics: { recovery: true },
    guardLimitations: GUARD_LIMITATIONS,
  };
}

function markInterrupted(root, jobId, record, reason) {
  if (isTerminalResult(record.result)) return;
  const lease = record.lease;
  const childPid = lease?.childPid;
  if (Number.isInteger(childPid) && childPid > 0) {
    const status = processStatus(childPid, lease.childStartMs);
    if (status.alive && status.startMatches !== false) {
      if(status.startMatches !== true)throw new BridgeError('recovery_blocked','Cannot verify the orphan process identity');
      killTree(childPid);
      const after=processStatus(childPid,lease.childStartMs);
      if(after.alive && after.startMatches!==false)throw new BridgeError('recovery_blocked','Orphan DSH process is still alive; new writes remain blocked');
    }
  }
  writeResult(root, jobId, interruptedResult(record.job, lease, reason));
  try {
    atomicWriteJson(path.join(record.dir, 'lease.json'), { ...(lease || {}), phase: 'interrupted', heartbeatAt: nowIso() }, 0o600);
  } catch { /* ignore */ }
}

async function recoverWorkspaceJobs(root, workspace) {
  for (const item of listJobs(root).slice(0, 200)) {
    let record;
    try { record = readJob(root, item.jobId); } catch { continue; }
    // Global admission: one active write/selfcheck at a time across every workspace.
    if (isTerminalResult(record.result) || TERMINAL_STATUSES.has(record.job.status)) continue;
    const alive = workerAlive(record.lease, record.job);
    if (alive.alive) {
      throw new BridgeError('workspace_busy', `workspace already has a running job: ${record.job.jobId}`, { jobId: record.job.jobId });
    }
    markInterrupted(root, item.jobId, record, 'stale_workspace_job');
    if (isTerminalResult(readResult(record.dir))) continue;
  }
}

function findRecordedSession(root, workspace, sessionId, threadId) {
  for (const item of listJobs(root).slice(0, 1000)) {
    let record;
    try { record = readJob(root, item.jobId); } catch { continue; }
    if (!record.result || !isPathSame(record.result.workspace || record.job.workspace || '', workspace)) continue;
    if ((record.job.codexThreadId ?? null) !== threadId) continue;
    if (record.result.sessionId === sessionId && record.result.sessionIdVerified === true) return true;
  }
  return false;
}

function workerEnvironment() {
  const env = {};
  for (const key of [
    'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'ComSpec', 'WINDIR',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'TEMP', 'TMP',
    'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function spawnWorker({ root, bridgeRoot, jobId }) {
  const workerPath = path.join(bridgeRoot, 'worker.mjs');
  if (!fs.existsSync(workerPath)) throw new BridgeError('worker_missing', 'worker.mjs is missing from the bridge install root');
  const child = spawn(process.execPath, [workerPath, '--root', root, '--job', jobId], {
    cwd: root,
    env: workerEnvironment(),
    shell: false,
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
  });
  child.on('error', () => { /* handled by the caller; prevents an unhandled error event */ });
  if (!Number.isInteger(child.pid)) throw new BridgeError('worker_spawn_failed', 'worker process did not start');
  child.unref();
  return child;
}

function failedStartResult(job, error) {
  return {
    jobId: job.jobId,
    status: 'failed',
    workspace: job.workspace,
    createdAt: job.createdAt,
    startedAt: job.createdAt,
    finishedAt: nowIso(),
    exitCode: null,
    timedOut: false,
    sessionId: null,
    sessionIdVerified: false,
    finalSummary: '',
    actualChanges: { unknown: true, reason: 'start_failed' },
    modelEvidence: {
      requestedProvider: 'deepseek-official',
      requestedModel: 'deepseek-flash',
      observedModel: null,
      turnSucceeded: false,
    },
    versions: job.versions || null,
    error: { code: error.code || 'worker_spawn_failed', message: redactAndBound(error.message || 'worker failed to start', 1500) },
    diagnostics: {},
    guardLimitations: GUARD_LIMITATIONS,
  };
}

function assertExecution(launch, expected) {
  if (!expected || executionIdentity(launch) !== expected) {
    throw new BridgeError('dsh_incompatible', 'Bridge or Harness changed before launch. Reload deepseek_harness and retry.');
  }
}

export async function startJob({ root, args, bridgeRoot = root, fetchImpl = globalThis.fetch, now = Date.now(), codexThreadId = null, hostVersion = null }) {
  const lock = await acquireLock(root, { purpose: 'start', waitMs: 1500 });
  let createdJobId = null;
  let setWorkerPid = null;
  try {
    const settings = readSettings(root, { mustExist: true });
    const request = validateStartArgs(args);
    const mode = request.mode;
    const isPlan = mode === 'plan';
    const workspace = validateWorkspaceRoot(request.workspace, settings, root);
    assertRegisteredWorkspace(workspace.path, settings, root);
    const focusScope = request.allowFiles.length > 0 ? validateAllowFiles(request.allowFiles, workspace.path) : [];
    const scope = isPlan ? [] : focusScope;
    if (codexThreadId) requireConsent(root, codexThreadId);
    const resume = Boolean(request.sessionId);
    if (resume && !findRecordedSession(root, workspace.path, request.sessionId, codexThreadId)) {
      throw new BridgeError('session_unknown', 'No verified session in this workspace and conversation.');
    }
    await recoverWorkspaceJobs(root, workspace.path);

    const launch = resolveDsh(settings);
    const homePaths = ensureDshHome(settings);
    const probe = probeDsh(launch, settings);
    const credential = readCredential(settings);
    const compatibility = await ensureCompatibility({
      root,
      settings,
      launch,
      probe,
      credential,
      homePaths,
      hostVersion,
      checkConsent: () => { if (codexThreadId) requireConsent(root, codexThreadId); },
      fetchImpl,
      now,
    });

    const git = gitStatus(workspace.path);
    if (!isPlan && !request.preserveDirty) {
      const overlap = dirtyScopeOverlap(scope, git.dirty);
      if (overlap.length > 0) {
        throw new BridgeError(
          'dirty_scope_conflict',
          'requested scope overlaps pre-existing dirty files; preserveDirty=true is required and must be a conscious supervisor decision',
          { overlaps: overlap },
        );
      }
    }

    const timeoutSeconds = Math.min(request.timeoutSeconds ?? settings.maxTaskSeconds, settings.maxTaskSeconds);
    const jobId = newJobId();
    const dir = ensurePrivateDir(jobDir(root, jobId));
    createdJobId = jobId;
    try {
      const baseline = await hashWorkspace(workspace.path, {
        rejectSymlinks: true,
        maxFiles: settings.baselineMaxFiles,
        maxBytes: settings.baselineMaxBytes,
      });
      const backup = isPlan
        ? { files: 0, bytes: 0, paths: [], truncated: false, backupRoot: 'baseline-files' }
        : await backupScope(dir, workspace.path, scope, git.dirty, {
            maxFiles: settings.backupMaxFiles,
            maxBytes: settings.backupMaxBytes,
          });
      const prompt = buildPrompt({
        workspace: workspace.path,
        task: request.task,
        allowFiles: scope,
        focusFiles: focusScope,
        constraints: request.constraints,
        acceptance: request.acceptance,
        requiresChanges: request.requiresChanges,
        preserveDirty: request.preserveDirty,
        resume,
        mode,
      });
      atomicWriteJson(path.join(dir, 'baseline.json'), {
        before: baseline,
        git,
        scope: scopeSummary(scope),
        createdAt: nowIso(),
      }, 0o600);
      atomicWriteJson(path.join(dir, 'prompt.json'), {
        promptSha256: sha256Hex(prompt),
        prompt,
        taskSha256: sha256Hex(request.task),
        createdAt: nowIso(),
      }, 0o600);
      const job = {
        jobId,
        executionIdentity: compatibility.execution,
        ...(codexThreadId ? { codexThreadId } : {}),
        bridgeVersion: BRIDGE_VERSION,
        mode,
        workspace: workspace.path,
        workspaceInput: workspace.original,
        createdAt: nowIso(),
        status: 'starting',
        timeoutSeconds,
        timeoutCapped: request.timeoutSeconds !== undefined && request.timeoutSeconds > settings.maxTaskSeconds,
        requiresChanges: request.requiresChanges,
        preserveDirty: request.preserveDirty,
        sessionRequested: request.sessionId || null,
        resume,
        scope: scopeSummary(scope),
        ...(isPlan ? { focusScope: scopeSummary(focusScope) } : {}),
        git: {
          isRepo: git.isRepo,
          dirtyCount: git.dirtyCount || 0,
          reason: git.reason,
        },
        baseline: {
          files: baseline.count,
          bytes: baseline.totalBytes,
          backupFiles: backup.files,
          backupBytes: backup.bytes,
          backupTruncated: backup.truncated,
          backupLocation: 'baseline-files',
        },
        compatibility: {
          fingerprintPrefix: compatibility.fingerprint.slice(0, 12),
          verifiedAt: compatibility.verifiedAt || nowIso(),
          selfcheckRan: compatibility.selfcheckRan,
        },
        versions: compatibility.versions,
        node: process.version,
        workerScript: 'worker.mjs',
        workerPid: null,
        workerStartMs: null,
      };
      atomicWriteJson(path.join(dir, 'job.json'), job, 0o600);
      if (codexThreadId) requireConsent(root, codexThreadId);
      assertExecution(launch, compatibility.execution);
      const worker = spawnWorker({ root, bridgeRoot, jobId });
      setWorkerPid = worker.pid;
      job.status = 'running';
      job.startedAt = nowIso();
      job.workerPid = worker.pid;
      job.workerStartMs = getProcessStartMs(worker.pid);
      let metadataWarning = null;
      try {
        atomicWriteJson(path.join(dir, 'job.json'), job, 0o600);
      } catch {
        metadataWarning = 'job metadata update failed; worker lease remains authoritative';
      }
      worker.on('error', () => {
        finalizeDetachedFailure(root, jobId);
      });
      return {
        ok: true,
        jobId,
        mode: job.mode,
        status: 'running',
        workspace: workspace.path,
        createdAt: job.createdAt,
        timeoutSeconds,
        timeoutCapped: job.timeoutCapped,
        requiresChanges: job.requiresChanges,
        preserveDirty: job.preserveDirty,
        resume,
        compatibility: job.compatibility,
        versions: job.versions,
        guardLimitations: GUARD_LIMITATIONS,
        ...(metadataWarning ? { warning: metadataWarning } : {}),
      };
    } catch (err) {
      if (createdJobId && !setWorkerPid) {
        try { safeRemoveJobDir(root, createdJobId); } catch { /* ignore */ }
        createdJobId = null;
      }
      throw err;
    }
  } finally {
    lock.release();
  }
}

async function finalizeDetachedFailure(root, jobId) {
  try {
    const lock = await acquireLock(root, { purpose: 'worker-start-failure', waitMs: 30_000 });
    try {
      const record = readJob(root, jobId);
      if (isTerminalResult(record.result)) return;
      writeResult(root, jobId, failedStartResult(record.job, new BridgeError('worker_spawn_failed', 'detached worker failed to start')));
    } finally {
      lock.release();
    }
  } catch { /* best effort */ }
}

export function formatStatus(record, { running = false, recoveryPending = false } = {}) {
  const { job, result, lease } = record;
  if (!running && isTerminalResult(result)) {
    return {
      jobId: result.jobId || job.jobId,
      mode: result.mode || job.mode || 'write',
      status: result.status,
      workspace: result.workspace || job.workspace,
      createdAt: result.createdAt || job.createdAt,
      startedAt: result.startedAt || job.startedAt || null,
      finishedAt: result.finishedAt || null,
      elapsedSeconds: result.startedAt && result.finishedAt
        ? Math.max(0, Math.round((Date.parse(result.finishedAt) - Date.parse(result.startedAt)) / 1000))
        : null,
      sessionId: result.sessionIdVerified ? result.sessionId : null,
      sessionIdVerified: result.sessionIdVerified === true,
      sessionIdSource: result.sessionIdSource || null,
      exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
      timedOut: result.timedOut === true,
      requiresChanges: job.requiresChanges,
      timeoutSeconds: job.timeoutSeconds,
      finalSummary: result.finalSummary ? redactAndBound(result.finalSummary, 4000) : null,
      actualChanges: result.actualChanges || null,
      modelEvidence: result.modelEvidence || null,
      ...(result.usage ? { usage: result.usage } : {}),
      versions: result.versions || job.versions || null,
      compatibility: job.compatibility || null,
      baseline: job.baseline || null,
      scope: job.scope || null,
      preserveDirty: job.preserveDirty === true,
      error: result.error
        ? { code: result.error.code || 'error', message: redactAndBound(result.error.message || '', 1500) }
        : null,
      diagnostics: result.diagnostics
        ? {
            malformedLines: result.diagnostics.malformedLines ?? null,
            toolErrors: result.diagnostics.toolErrors ?? null,
            stdoutBytes: result.diagnostics.stdoutBytes ?? null,
            recovery: result.diagnostics.recovery === true,
          }
        : null,
      guardLimitations: GUARD_LIMITATIONS,
    };
  }
  return {
    jobId: job.jobId,
    mode: job.mode || 'write',
    status: running ? 'running' : (job.status || 'running'),
    workspace: job.workspace,
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    finishedAt: null,
    elapsedSeconds: job.startedAt ? Math.max(0, Math.round((Date.now() - Date.parse(job.startedAt)) / 1000)) : 0,
    sessionId: isSessionId(lease?.sessionId) ? lease.sessionId : null,
    sessionIdVerified: isSessionId(lease?.sessionId),
    sessionIdSource: isSessionId(lease?.sessionId) ? 'real_event' : null,
    exitCode: null,
    timedOut: false,
    requiresChanges: job.requiresChanges,
    timeoutSeconds: job.timeoutSeconds,
    finalSummary: null,
    actualChanges: null,
    modelEvidence: {
      requestedProvider: 'deepseek-official',
      requestedModel: 'deepseek-flash',
      observedModel: null,
      turnSucceeded: null,
    },
    versions: job.versions || null,
    compatibility: job.compatibility || null,
    baseline: job.baseline || null,
    scope: job.scope || null,
    preserveDirty: job.preserveDirty === true,
    error: null,
    recoveryPending,
    guardLimitations: GUARD_LIMITATIONS,
  };
}

export async function getJobStatus({ root, jobId, waitSeconds = 0 }) {
  if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 180) {
    throw new BridgeError('invalid_arguments', 'waitSeconds must be an integer from 0 to 180');
  }
  const deadline = waitSeconds > 0 ? Date.now() + waitSeconds * 1000 : 0;
  let record;
  while (true) {
    record = readJob(root, jobId);
    if (isTerminalResult(record.result)) return formatStatus(record);
    const alive = workerAlive(record.lease, record.job);
    if (!alive.alive) break;
    if (waitSeconds <= 0 || Date.now() >= deadline) return formatStatus(record, { running: true });
    await new Promise((r) => setTimeout(r, Math.min(300, Math.max(50, deadline - Date.now()))));
  }

  let lock = null;
  try {
    lock = await acquireLock(root, { purpose: 'status-recovery', waitMs: 1500 });
    record = readJob(root, jobId);
    if (isTerminalResult(record.result)) return formatStatus(record);
    const recheck = workerAlive(record.lease, record.job);
    if (recheck.alive) return formatStatus(record, { running: true });
    markInterrupted(root, jobId, record, 'status_recovery');
    record = readJob(root, jobId);
    return formatStatus(record);
  } catch (err) {
    if (err instanceof BridgeError && (err.code === 'lock_busy' || err.code === 'lock_ambiguous')) {
      return formatStatus(record, { running: false, recoveryPending: true });
    }
    throw err;
  } finally {
    if (lock) lock.release();
  }
}

export async function cancelJob({ root, jobId }) {
  if (!isJobId(jobId)) throw new BridgeError('invalid_job_id', 'jobId is not a valid bridge job id');
  let record = readJob(root, jobId);
  if (isTerminalResult(record.result)) return { ok: true, alreadyFinished: true, status: formatStatus(record) };
  const lock = await acquireLock(root, { purpose: 'cancel', waitMs: 5000 });
  try {
    record = readJob(root, jobId);
    if (isTerminalResult(record.result)) return { ok: true, alreadyFinished: true, status: formatStatus(record) };
    const lease = record.lease || {};
    const candidates = [];
    for (const [pid, start] of [
      [record.job.workerPid, record.job.workerStartMs],
      [lease.workerPid, lease.workerStartMs],
      [lease.childPid, lease.childStartMs],
    ]) {
      if (Number.isInteger(pid) && pid > 0 && !candidates.some((c) => c.pid === pid)) candidates.push({ pid, start });
    }
    const killed = [];
    for (const item of candidates) {
      const status = processStatus(item.pid, item.start);
      if (!status.alive || status.startMatches !== true) continue;
      const result = killTree(item.pid);
      killed.push({ pid: item.pid, ok: result.ok });
    }
    await sleep(300);
    const stillAlive = candidates.filter(({ pid, start }) => {
      const status = processStatus(pid, start);
      return status.ambiguous || (status.alive && status.startMatches !== false);
    });
    if (stillAlive.length > 0) {
      throw new BridgeError('cancel_failed', 'one or more job processes are still alive; cancellation was not claimed', {
        pids: stillAlive.map((x) => x.pid),
      });
    }
    if (candidates.length === 0 && workerAlive(lease, record.job).alive) {
      throw new BridgeError('cancel_failed', 'job has not recorded a cancellable worker PID yet; retry shortly');
    }
    let cancelledChanges={unknown:true,reason:'cancelled_hash_unavailable'};
    try {
      const cfg=readSettings(root,{mustExist:true});
      const baseline=readJson(path.join(record.dir,'baseline.json'),null);
      const after=await hashWorkspace(record.job.workspace,{rejectSymlinks:false,maxFiles:cfg.baselineMaxFiles,maxBytes:cfg.baselineMaxBytes});
      if(baseline?.before)cancelledChanges=diffWorkspace(baseline.before,after,record.job.scope||[]);
    } catch(err) {cancelledChanges={unknown:true,reason:err.code||'post_cancel_hash_failed'};}
    const result = {
      jobId,
      status: 'cancelled',
      workspace: record.job.workspace,
      createdAt: record.job.createdAt,
      startedAt: record.job.startedAt || record.job.createdAt,
      finishedAt: nowIso(),
      exitCode: Number.isInteger(lease.exitCode) ? lease.exitCode : null,
      timedOut: false,
      sessionId: isSessionId(lease.sessionId) ? lease.sessionId : null,
      sessionIdVerified: isSessionId(lease.sessionId),
      sessionIdSource: isSessionId(lease.sessionId) ? 'real_event' : null,
      finalSummary: '',
      actualChanges: cancelledChanges,
      modelEvidence: {
        requestedProvider: 'deepseek-official',
        requestedModel: 'deepseek-flash',
        observedModel: null,
        turnSucceeded: false,
      },
      versions: record.job.versions || null,
      error: { code: 'cancelled', message: 'Cancelled by the supervisor; project files were not deleted.' },
      diagnostics: { cancelled: true, killed },
      guardLimitations: GUARD_LIMITATIONS,
    };
    writeResult(root, jobId, result);
    try {
      atomicWriteJson(path.join(record.dir, 'lease.json'), {
        ...lease,
        phase: 'cancelled',
        heartbeatAt: nowIso(),
        exitCode: result.exitCode,
      }, 0o600);
    } catch { /* ignore */ }
    return { ok: true, alreadyFinished: false, status: formatStatus(readJob(root, jobId)) };
  } finally {
    lock.release();
  }
}

export function deriveOutcome({ exitCode, timedOut, cancelled, parse, diff, requiresChanges, postError, spawnError }) {
  function failed(code, message) {
    return { status: 'failed', error: { code, message } };
  }
  if (cancelled) return { status: 'cancelled', error: { code: 'cancelled', message: 'Job was cancelled.' } };
  if (timedOut) return { status: 'timed_out', error: { code: 'timeout', message: 'Job exceeded its hard deadline and the process tree was killed.' } };
  if (postError) return failed(postError.code || 'post_hash_failed', postError.message || 'Workspace could not be inspected after the run.');
  if (spawnError) return failed('process_spawn_failed', 'DSH process could not be started.');
  if (!Number.isInteger(exitCode) || exitCode !== 0) {
    return failed('process_exit', `DSH process exited with code ${Number.isInteger(exitCode) ? exitCode : 'unknown'}.`);
  }
  if (!parse || !parse.ok) return failed(parse?.code || 'parse_failed', parse?.message || 'DSH output could not be accepted.');
  if (!diff) return failed('diff_missing', 'No after-run workspace diff was produced.');
  if (diff.outsideScopeCount > 0) {
    return {
      status: 'scope_violation',
      error: {
        code: 'scope_violation',
        message: `${diff.outsideScopeCount} changed path(s) were outside the allowed scope.`,
      },
    };
  }
  if (requiresChanges && diff.total === 0) {
    return {
      status: 'no_changes',
      error: {
        code: 'no_changes',
        message: 'DSH reported success but no file hash changed; success is not accepted without actual changes.',
      },
    };
  }
  return { status: 'succeeded', error: null };
}

function updateLease(dir, lease) {
  atomicWriteJson(path.join(dir, 'lease.json'), { ...lease, heartbeatAt: nowIso() }, 0o600);
}

export async function workerMain({ root, jobId }) {
  const record = readJob(root, jobId);
  const { job, dir } = record;
  if (isTerminalResult(record.result)) return { ok: true, alreadyFinished: true };
  const settings = readSettings(root, { mustExist: true });
  const lease = {
    workerPid: process.pid,
    workerStartMs: getProcessStartMs(process.pid),
    childPid: null,
    childStartMs: null,
    phase: 'starting',
    heartbeatAt: nowIso(),
    exitCode: null,
    sessionId: null,
  };
  updateLease(dir, lease);
  const heartbeat = setInterval(() => {
    try { updateLease(dir, lease); } catch { /* ignore */ }
  }, 5000);

  let finalized = false;
  async function finalize(result) {
    if (finalized) return false;
    finalized = true;
    clearInterval(heartbeat);
    const lock = await acquireLock(root, { purpose: 'job-finalize', waitMs: 180_000 });
    try {
      const fresh = readJob(root, jobId);
      if (isTerminalResult(fresh.result)) return false;
      writeResult(root, jobId, result);
      lease.phase = 'done';
      try { updateLease(dir, lease); } catch { /* ignore */ }
      return true;
    } finally {
      lock.release();
    }
  }

  async function fail(code, message, extra = {}) {
    await finalize({
      jobId,
      status: 'failed',
      workspace: job.workspace,
      createdAt: job.createdAt,
      startedAt: job.startedAt || job.createdAt,
      finishedAt: nowIso(),
      exitCode: Number.isInteger(lease.exitCode) ? lease.exitCode : null,
      timedOut: false,
      sessionId: isSessionId(lease.sessionId) ? lease.sessionId : null,
      sessionIdVerified: isSessionId(lease.sessionId),
      finalSummary: '',
      actualChanges: { unknown: true, reason: code },
      modelEvidence: {
        requestedProvider: 'deepseek-official',
        requestedModel: 'deepseek-flash',
        observedModel: null,
        turnSucceeded: false,
      },
      versions: job.versions || null,
      error: { code, message: redactAndBound(message, 1500) },
      diagnostics: { workerFailure: true, ...extra },
      guardLimitations: GUARD_LIMITATIONS,
    });
  }

  const onFatal = (err) => {
    const message = err?.message || String(err || 'worker failure');
    if(lease.childPid) { try { const live=processStatus(lease.childPid,lease.childStartMs);if(live.alive && live.startMatches===true)killTree(lease.childPid); }catch{} }
    if(lease.childPid && processStatus(lease.childPid,lease.childStartMs).alive) { clearInterval(heartbeat); process.exitCode=1; return; }
    fail('worker_exception', message).catch(() => {}).finally(() => process.exit(1));
  };
  process.once('uncaughtException', onFatal);
  process.once('unhandledRejection', onFatal);

  try {
    const promptRecord = readJson(path.join(dir, 'prompt.json'), null);
    if (!promptRecord || typeof promptRecord.prompt !== 'string' || !promptRecord.prompt.trim()) {
      throw new BridgeError('state_corrupt', 'prompt snapshot is missing');
    }
    const mode = job.mode === 'plan' ? 'plan' : 'write';
    const launch = resolveDsh(settings);
    assertExecution(launch, job.executionIdentity);
    if (job.codexThreadId) requireConsent(root, job.codexThreadId);
    const homePaths = ensureDshHome(settings);
    const credential = readCredential(settings);
    const env = buildChildEnv({ settings, credential, launch, homePaths, mode });
    env.BRIDGE_MODE = mode;
    env.BRIDGE_READ_ONLY = mode === 'plan' ? '1' : '0';
    env.BRIDGE_FILE_SCOPE = JSON.stringify(mode === 'plan' ? [] : (job.scope || []));
    lease.phase = 'running';
    updateLease(dir, lease);

    if (job.codexThreadId) requireConsent(root, job.codexThreadId);
    assertExecution(launch, job.executionIdentity);
    const exec = await executeDsh({
      command: launch.command,
      args: buildDshArgs(launch, { sessionId: job.sessionResumeId || job.sessionRequested || null, homePaths, mode }),
      cwd: job.workspace,
      env,
      prompt: promptRecord.prompt,
      timeoutMs: job.timeoutSeconds * 1000,
      onSession: (sessionId) => { lease.sessionId=sessionId; updateLease(dir,lease); },
      onLease: (childPid) => {
        lease.childPid = childPid;
        lease.childStartMs = getProcessStartMs(childPid);
        updateLease(dir, lease);
      },
    });
    lease.exitCode = exec.exitCode;
    if (exec.terminationUnconfirmed) {
      lease.phase='recovery_blocked'; updateLease(dir,lease);
      return {ok:false,recoveryBlocked:true};
    }
    if (isSessionId(exec.parse.sessionId)) lease.sessionId = exec.parse.sessionId;
    lease.phase = exec.timedOut || exec.cancelled ? 'killed' : 'postprocessing';
    updateLease(dir, lease);

    let baseline = null;
    try { baseline = readJson(path.join(dir, 'baseline.json'), null); } catch { baseline = null; }
    let after = null;
    let postError = null;
    let diff = null;
    try {
      after = await hashWorkspace(job.workspace, {
        rejectSymlinks: false,
        maxFiles: settings.baselineMaxFiles,
        maxBytes: settings.baselineMaxBytes,
      });
      if (after.symlinks.length > 0) {
        postError = {
          code: 'workspace_symlink',
          message: `Run created ${after.symlinks.length} symlink/junction path(s); refusing the result and not following them.`,
        };
      }
    } catch (err) {
      postError = {
        code: err.code || 'post_hash_failed',
        message: err.message || 'workspace could not be inspected after the run',
      };
    }
    if (baseline?.before && after) {
      diff = diffWorkspace(baseline.before, after, mode === 'plan' ? [] : (job.scope || []));
    }
    const outcome = deriveOutcome({
      exitCode: exec.exitCode,
      timedOut: exec.timedOut,
      cancelled: exec.cancelled,
      parse: exec.parse,
      diff,
      requiresChanges: job.requiresChanges,
      postError,
      spawnError: exec.spawnError,
    });
    const finalSummary = exec.parse.finalText ? redactAndBound(exec.parse.finalText, 4000) : '';
    const result = {
      jobId,
      mode,
      status: outcome.status,
      workspace: job.workspace,
      createdAt: job.createdAt,
      startedAt: job.startedAt || job.createdAt,
      finishedAt: nowIso(),
      durationMs: exec.durationMs,
      exitCode: Number.isInteger(exec.exitCode) ? exec.exitCode : null,
      exitSignal: exec.exitSignal || null,
      timedOut: exec.timedOut,
      sessionId: isSessionId(exec.parse.sessionId) ? exec.parse.sessionId : null,
      sessionIdVerified: isSessionId(exec.parse.sessionId),
      sessionIdSource: isSessionId(exec.parse.sessionId) ? (exec.parse.sessionSource || 'real_event') : null,
      finalSummary,
      actualChanges: diff || { unknown: true, reason: postError?.code || 'no_diff' },
      modelEvidence: {
        requestedProvider: 'deepseek-official',
        requestedModel: 'deepseek-flash',
        observedModel: exec.parse.model || null,
        turnSucceeded: exec.parse.ok === true,
        tools: exec.parse.tools,
      },
      ...(exec.parse.usage ? { usage: exec.parse.usage } : {}),
      versions: job.versions || null,
      compatibility: job.compatibility || null,
      requiresChanges: job.requiresChanges,
      error: outcome.error
        ? { code: outcome.error.code, message: redactAndBound(outcome.error.message, 1500) }
        : null,
      diagnostics: {
        malformedLines: exec.parse.malformed,
        toolErrors: exec.parse.tools?.errors ?? null,
        stdoutBytes: exec.stdoutBytes,
        stderrTail: redactAndBound(exec.stderrTail, 1000),
        killedReason: exec.killedReason || null,
        spawnError: exec.spawnError || null,
      },
      guardLimitations: GUARD_LIMITATIONS,
    };
    await finalize(result);
    return { ok: true, status: outcome.status };
  } catch (err) {
    if (err instanceof BridgeError) {
      await fail(err.code || 'worker_failed', err.message);
    } else {
      await fail('worker_failed', err?.message || 'worker failed');
    }
    return { ok: false };
  } finally {
    clearInterval(heartbeat);
    process.removeListener('uncaughtException', onFatal);
    process.removeListener('unhandledRejection', onFatal);
  }
}

export async function persistWorkerFatal({ root, jobId, error }) {
  if (!isJobId(jobId)) return false;
  let lock;
  try {
    lock = await acquireLock(root, { purpose: 'worker-fatal', waitMs: 30_000 });
  } catch {
    return false;
  }
  try {
    const record = readJob(root, jobId);
    if (isTerminalResult(record.result)) return false;
    writeResult(root, jobId, {
      ...failedStartResult(record.job, error || new BridgeError('worker_exception', 'worker failed')),
      status: 'failed',
      error: {
        code: error?.code || 'worker_exception',
        message: redactAndBound(error?.message || 'worker failed', 1500),
      },
      diagnostics: { workerFailure: true },
    });
    return true;
  } catch {
    return false;
  } finally {
    lock.release();
  }
}

export async function recoverOrphanJobs({ root, limit = 20 } = {}) {
  let lock;
  try {
    lock = await acquireLock(root, { purpose: 'startup-recovery', waitMs: 0 });
  } catch (err) {
    if (err instanceof BridgeError && (err.code === 'lock_busy' || err.code === 'lock_ambiguous')) return { skipped: true };
    throw err;
  }
  const recovered = [];
  try {
    for (const item of listJobs(root).slice(0, limit)) {
      let record;
      try { record = readJob(root, item.jobId); } catch { continue; }
      if (isTerminalResult(record.result) || TERMINAL_STATUSES.has(record.job.status)) continue;
      if (workerAlive(record.lease, record.job).alive) continue;
      markInterrupted(root, item.jobId, record, 'startup_recovery');
      recovered.push(item.jobId);
    }
  } finally {
    lock.release();
  }
  return { skipped: false, recovered };
}

export async function runDoctor({
  root, live = false, fetchImpl = globalThis.fetch, now = Date.now(),
  hostVersion = null, codexThreadId = null,
}) {
  const checkConsent = () => { if (codexThreadId) requireConsent(root, codexThreadId); };
  if (live) checkConsent();
  const lock = live ? await acquireLock(root, { purpose: 'doctor-live', waitMs: 1500 }) : null;
  try {
    const settings = readSettings(root, { mustExist: live });
    if (live) await recoverWorkspaceJobs(root, '*');
    let launch, probe, current, dshError = null;
    try {
      launch = resolveDsh(settings);
      probe = probeDsh(launch, settings, { force: true });
      current = collectFingerprint({ settings, launch, probe, hostVersion, force: true });
    } catch (err) {
      dshError = { code: err.code || 'dsh_error', message: redactAndBound(err.message, 1000) };
    }
    const base = {
      bridgeVersion: BRIDGE_VERSION, node: process.version,
      settingsConfigured: settings._configured === true,
      allowedWorkspaceCount: settings.allowedWorkspaces?.length ?? 0,
      homeIsolated: true, credential: credentialFileStatus(settings),
      dsh: { kind: launch?.kind ?? null, version: probe?.version ?? null, error: dshError },
      jobs: { total: listJobs(root).length },
      compatibility: compatibilitySummary(root, current, now),
    };
    if (!live) return { ok: !dshError, live: false, ...base };
    if (dshError) return { ok: false, live: true, ...base, liveResult: null, liveError: dshError };
    try {
      const homePaths = ensureDshHome(settings);
      const credential = readCredential(settings);
      const result = await ensureCompatibility({
        root, settings, launch, probe, credential, homePaths, hostVersion, checkConsent,
        forceSelfcheck: true, forceApi: true, fetchImpl, now,
      });
      return {
        ok: true, live: true, ...base, compatibility: compatibilitySummary(root, current),
        liveResult: {
          selfcheckRan: result.selfcheckRan, fingerprintPrefix: result.fingerprint.slice(0, 12),
          verifiedAt: result.verifiedAt, apiModel: result.api?.model || null, selfcheck: result.selfcheck,
        },
      };
    } catch (err) {
      return {
        ok: false, live: true, ...base, liveResult: null,
        liveError: { code: err.code || 'incompatibility', message: redactAndBound(err.message, 1500) },
        compatibility: compatibilitySummary(root, current),
      };
    }
  } finally {
    lock?.release();
  }
}

export function listJobsForAdmin(root) {
  return listJobs(root);
}
