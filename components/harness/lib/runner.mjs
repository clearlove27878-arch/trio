// Child-process execution with hard deadline, output caps and process-tree kill.
// This module is deliberately free of policy/workspace code so unit tests can
// substitute clearly-labelled mock processes.
import { spawn } from 'node:child_process';
import { killTree, redactAndBound } from './core.mjs';
import { NdjsonCollector } from './protocol.mjs';

export async function executeDsh({
  command,
  args,
  cwd,
  env,
  prompt,
  timeoutMs,
  onLease = null,
  onSession = null,
  signal = null,
  spawnImpl = spawn,
  killTreeImpl = killTree,
  maxStdoutBytes = 16 * 1024 * 1024,
  maxStderrBytes = 16 * 1024,
} = {}) {
  if (typeof command !== 'string' || !command) throw new Error('executeDsh requires a command');
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) throw new Error('executeDsh args must be strings');
  const startedAt = Date.now();
  const collector = new NdjsonCollector();
  let stdoutBytes = 0;
  let stderrTail = '';
  let timedOut = false;
  let cancelled = Boolean(signal?.aborted);
  let settled = false;
  let child;
  let timer = null;
  let killedReason = null;
  let killWatchdog = null;
  let finishRun = null;
  let terminationUnconfirmed = false;
  let notifiedSession = null;

  try {
    child = spawnImpl(command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    return {
      command,
      argsCount: args.length,
      spawnError: redactAndBound(error?.code || error?.message || 'spawn failed', 1000),
      exitCode: null,
      signal: null,
      timedOut: false,
      cancelled,
      durationMs: Date.now() - startedAt,
      stderrTail: '',
      parse: collector.finish(),
      stdoutBytes: 0,
      childPid: null,
    };
  }

  const childPid = Number.isInteger(child.pid) ? child.pid : null;
  if (onLease && childPid) {
    try { onLease(childPid); } catch { /* lease is diagnostic only */ }
  }

  function requestKill(reason) {
    killedReason = killedReason || reason;
    if (!childPid) return;
    try { killTreeImpl(childPid); } catch { /* best effort */ }
    try { child.kill(); } catch { /* best effort */ }
    if (!killWatchdog) killWatchdog = setTimeout(() => {
      if (settled) return;
      terminationUnconfirmed = true;
      finishRun?.(null, null, 'termination_unconfirmed');
      child.stdout?.destroy(); child.stderr?.destroy(); child.stdin?.destroy(); child.unref?.();
    }, 5000);
  }

  if (cancelled) requestKill('cancelled');
  if (timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      requestKill('timeout');
    }, Math.max(1, timeoutMs - (Date.now() - startedAt)));
  }

  function onAbort() {
    if (settled) return;
    cancelled = true;
    requestKill('cancelled');
  }
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  child.stdout?.on('data', (chunk) => {
    if (settled || collector.fatal) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > maxStdoutBytes) {
      collector.fatal = collector.fatal || { code: 'output_too_large', message: 'DSH stdout exceeded the configured cap' };
      requestKill('output_cap');
      return;
    }
    collector.push(chunk);
    if (collector.sessionId && collector.sessionId !== notifiedSession) {
      notifiedSession = collector.sessionId;
      try { onSession?.(collector.sessionId); } catch { /* lease diagnostics */ }
    }
    if (collector.fatal) requestKill('output_cap');
  });
  child.stdout?.on('error', () => { /* close/error handler reports outcome */ });
  child.stderr?.on('data', (chunk) => {
    stderrTail += chunk.toString('utf8');
    if (stderrTail.length > maxStderrBytes) stderrTail = stderrTail.slice(-maxStderrBytes);
  });
  child.stderr?.on('error', () => { /* best effort */ });
  child.stdin?.on('error', () => { /* child may exit before prompt is written */ });

  const resultPromise = new Promise((resolve) => {
    let spawnError = null;
    child.on('error', (err) => {
      spawnError = redactAndBound(err?.code || err?.message || 'spawn failed', 1000);
      if (childPid) requestKill('spawn_error');
      finish(null, null, spawnError);
    });
    child.on('close', (code, sig) => finish(code, sig, spawnError));

    function finish(code, sig, spawnErrorValue) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killWatchdog) clearTimeout(killWatchdog);
      if (signal) signal.removeEventListener('abort', onAbort);
      const parse = collector.finish();
      if (killedReason === 'output_cap') {
        parse.ok = false;
        parse.code = 'output_too_large';
        parse.message = 'DSH stdout exceeded the configured output cap';
      }
      resolve({
        command,
        argsCount: args.length,
        spawnError: spawnErrorValue || null,
        exitCode: Number.isInteger(code) ? code : null,
        exitSignal: typeof sig === 'string' ? sig : null,
        timedOut,
        cancelled,
        killedReason,
        durationMs: Date.now() - startedAt,
        stderrTail: redactAndBound(stderrTail, 4000),
        parse,
        stdoutBytes,
        childPid,
        terminationUnconfirmed,
      });
    }
    finishRun = finish;
  });

  try {
    if (child.stdin) {
      child.stdin.end(prompt ?? '');
    }
  } catch {
    requestKill('stdin_error');
  }

  return resultPromise;
}
