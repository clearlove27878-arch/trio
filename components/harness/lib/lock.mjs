// One global exclusive bridge lock. The lock is a JSON file created with O_EXCL.
// Stale locks are only reclaimed after positive proof that the owner PID is dead
// (or that its PID was reused); ambiguous locks are rejected conservatively.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import {
  BridgeError,
  BRIDGE_VERSION,
  bridgePaths,
  ensurePrivateDir,
  getProcessStartMs,
  nowIso,
  processStatus,
  sleep,
} from './core.mjs';

function readLockRecord(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new BridgeError('lock_ambiguous', 'bridge lock exists but cannot be read');
  }
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch {
    throw new BridgeError('lock_ambiguous', 'bridge lock metadata is corrupt; refuse to steal it');
  }
  if (!meta || !Number.isInteger(meta.pid) || meta.pid <= 0 || typeof meta.token !== 'string') {
    throw new BridgeError('lock_ambiguous', 'bridge lock metadata is incomplete; refuse to steal it');
  }
  return { raw, meta };
}

function lockIsStale(meta) {
  const status = processStatus(meta.pid, meta.processStartMs);
  if (!status.alive && !status.ambiguous) return true;
  if (status.startMatches === false) return true; // PID was reused
  return false; // live, or ambiguous but conservatively treated as held
}

export function recoveryMutexName(root) {
  const key=crypto.createHash('sha256').update(fs.realpathSync.native(root).toLowerCase()).digest('hex').slice(0,32);
  return `\\\\.\\pipe\\deepseek-bridge-recovery-${key}`;
}

export function readLock(root) {
  const file = bridgePaths(root).lock;
  const record = readLockRecord(file);
  return record ? record.meta : null;
}

export async function acquireLock(root, { purpose = 'bridge', waitMs = 0, pollMs = 100 } = {}) {
  const file = bridgePaths(root).lock;
  ensurePrivateDir(path.dirname(file));
  const token = crypto.randomBytes(24).toString('hex');
  const processStartMs = getProcessStartMs(process.pid);
  const meta = {
    pid: process.pid,
    processStartMs,
    token,
    purpose: String(purpose).slice(0, 100),
    acquiredAt: nowIso(),
    host: process.env.COMPUTERNAME || null,
    bridgeVersion: BRIDGE_VERSION,
  };
  const payload = `${JSON.stringify(meta, null, 2)}\n`;
  const deadline = Date.now() + Math.max(0, waitMs);

  for (;;) {
    let fd;
    let created = false;
    try {
      fd = fs.openSync(file, 'wx', 0o600);
      created = true;
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      const timer = setInterval(() => {
        try { fs.utimesSync(file, new Date(), new Date()); } catch { /* ignore */ }
      }, 5000);
      timer.unref?.();
      let released = false;
      return {
        path: file,
        token,
        meta,
        release() {
          if (released) return;
          released = true;
          clearInterval(timer);
          let current;
          try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
          if (current && current.token === token) {
            try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
          }
        },
      };
    } catch (err) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      if (created) {
        try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
      }
      if (!err || err.code !== 'EEXIST') {
        if (err instanceof BridgeError) throw err;
        throw new BridgeError('lock_failed', 'could not create the bridge lock file');
      }
    }

    let record;
    try {
      record = readLockRecord(file);
    } catch (err) {
      if (err instanceof BridgeError && err.code === 'lock_ambiguous') {
        if (Date.now() >= deadline) throw err;
        await sleep(pollMs);
        continue;
      }
      throw err;
    }
    if (!record) continue;
    if (lockIsStale(record.meta)) {
      try { await recoverStaleLock(root); continue; }
      catch (err) {
        if (!['recovery_busy','lock_busy'].includes(err.code)) throw err;
        if (Date.now() >= deadline) throw err;
        await sleep(pollMs);
        continue;
      }
    }
    if (Date.now() >= deadline) {
      const owner = record.meta;
      throw new BridgeError(
        'lock_busy',
        `bridge is busy (purpose=${owner.purpose || 'unknown'}, pid=${owner.pid})`,
        { pid: owner.pid, purpose: owner.purpose || null, acquiredAt: owner.acquiredAt || null },
      );
    }
    await sleep(pollMs);
  }
}

export async function withLock(root, options, fn) {
  const lock = await acquireLock(root, options);
  try {
    return await fn(lock);
  } finally {
    lock.release();
  }
}

export async function recoverStaleLock(root) {
  const file=bridgePaths(root).lock;
  // Local OS mutex: process exit releases it, so no recovery gate can be stranded.
  const server=net.createServer(socket=>socket.destroy());
  await new Promise((resolve,reject)=>{
    server.once('error',err=>reject(new BridgeError(err.code==='EADDRINUSE'?'recovery_busy':'lock_failed','Local lock recovery is busy or unavailable')));
    server.listen({path:recoveryMutexName(root),exclusive:true},resolve);
  });
  try {
    const record=readLockRecord(file);
    if(!record)return {ok:true,recovered:false};
    if(!lockIsStale(record.meta))throw new BridgeError('lock_busy','Lock owner is still alive');
    // Old coding PIDs are unrelated to this short metadata mutex and get reused.
    // jobs.mjs still admits only one live coding/selfcheck task at a time.
    if(fs.readFileSync(file,'utf8')!==record.raw)throw new BridgeError('lock_ambiguous','Lock changed during recovery');
    fs.renameSync(file,file+'.recovered-'+Date.now()+'-'+crypto.randomBytes(4).toString('hex'));
    return {ok:true,recovered:true};
  } finally {await new Promise(resolve=>server.close(resolve));}
}
