import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const DEFAULT_SESSION_DIR = fileURLToPath(new URL('../.sessions/', import.meta.url));
export const MAX_SESSION_TURNS = 16;
export const MAX_SESSION_BYTES = 1024 * 1024;
export const MAX_SESSIONS = 32;
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const SESSION_FILE_PATTERN = /^([0-9a-f]{64})\.json$/;
const TEMP_FILE_PATTERN = /^([0-9a-f]{64})\.[0-9a-f-]{36}\.tmp$/;
const EMPTY_SESSION = { version: 1, prefix: null, turns: [] };

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function lockAddress(dir, name) {
  const canonicalDir = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const lockName = `deepseek-mcp-${digest(`${canonicalDir}\0${name}`)}`;
  // The OS releases a named pipe (Windows) or abstract socket (Linux) on process exit.
  return process.platform === 'win32' ? `\\\\.\\pipe\\${lockName}` : `\0${lockName}`;
}

async function tryLock(dir, name) {
  const listener = net.createServer((socket) => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(lockAddress(dir, name), resolve);
    });
  } catch (err) {
    if (err.code === 'EADDRINUSE') return null;
    throw err;
  }
  return () => new Promise((resolve) => listener.close(resolve));
}

async function withLock(dir, name, deadlineAt, work) {
  while (performance.now() < deadlineAt) {
    const release = await tryLock(dir, name);
    if (release) {
      try {
        return await work();
      } finally {
        await release();
      }
    }
    await delay(40);
  }
  throw new Error('DeepSeek timed out waiting for the session store or another request for this session.');
}

async function getFileInfo(filePath) {
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) throw new Error('DeepSeek session state must be a regular file.');
    return info;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function ensureStore(sessionDir) {
  try {
    await mkdir(sessionDir, { mode: 0o700 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  if (!(await lstat(sessionDir)).isDirectory()) {
    throw new Error('DeepSeek session store must be a local directory.');
  }
  return realpath(sessionDir);
}

function isExpired(info) {
  return Date.now() - info.mtimeMs >= SESSION_TTL_MS;
}

async function cleanStore(dir, activeName) {
  let count = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const match = SESSION_FILE_PATTERN.exec(entry.name) ?? TEMP_FILE_PATTERN.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const name = match[1];
    const isSession = entry.name.endsWith('.json');
    if (isSession) count += 1;
    const filePath = path.join(dir, entry.name);
    if (name === activeName) {
      if (!isSession) await unlink(filePath);
      continue;
    }
    const info = await getFileInfo(filePath);
    if (!info) {
      if (isSession) count -= 1;
      continue;
    }
    if (isSession && !isExpired(info)) continue;

    // Skip active sessions, including ones still waiting for this store lock.
    const release = await tryLock(dir, name);
    if (!release) continue;
    try {
      const currentInfo = await getFileInfo(filePath);
      if (!currentInfo || !isSession || isExpired(currentInfo)) {
        if (currentInfo) await unlink(filePath);
        if (isSession) count -= 1;
      }
    } finally {
      await release();
    }
  }
  return count;
}

function serialize(state) {
  const json = JSON.stringify(state);
  if (Buffer.byteLength(json, 'utf8') > MAX_SESSION_BYTES) {
    throw new Error('DeepSeek session reached its byte limit. Use a new session_id or reset_session.');
  }
  return json;
}

async function writeState(dir, name, filePath, state) {
  const json = serialize(state);
  const tempPath = path.join(dir, `${name}.${randomUUID()}.tmp`);
  const file = await open(tempPath, 'wx', 0o600);
  try {
    try {
      await file.writeFile(json, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tempPath, filePath);
  } catch (err) {
    await unlink(tempPath).catch(() => {});
    throw err;
  }
}

async function readState(filePath, reset) {
  if (reset) return null;
  try {
    const info = await getFileInfo(filePath);
    if (!info || info.size > MAX_SESSION_BYTES) throw new Error();
    const state = JSON.parse(await readFile(filePath, 'utf8'));
    if (
      state?.version !== 1 ||
      !Array.isArray(state.turns) ||
      state.turns.length > MAX_SESSION_TURNS
    ) {
      throw new Error();
    }
    if (state.prefix === null && state.turns.length === 0) return null;
    const { prefix, turns } = state;
    if (
      typeof prefix?.message !== 'string' ||
      typeof prefix.systemPrompt !== 'string' ||
      typeof prefix.sharedContext !== 'string' ||
      !turns.every((turn) => typeof turn?.user === 'string' && typeof turn.assistant === 'string')
    ) {
      throw new Error();
    }
    return {
      prefix: {
        message: prefix.message,
        systemPrompt: prefix.systemPrompt,
        sharedContext: prefix.sharedContext,
      },
      turns: turns.map(({ user, assistant }) => ({ user, assistant })),
    };
  } catch {
    throw new Error('DeepSeek session state is unreadable. Use reset_session to replace it.');
  }
}

export function checkSessionCapacity(prefix, turns, nextUser) {
  if (turns.length >= MAX_SESSION_TURNS) {
    throw new Error('DeepSeek session reached its turn limit. Use a new session_id or reset_session.');
  }
  serialize({ version: 1, prefix, turns: [...turns, { user: nextUser, assistant: '' }] });
}

export async function withSession({ sessionDir, sessionId, deadlineAt, reset }, work) {
  const dir = await ensureStore(sessionDir);
  const name = digest(sessionId);
  const filePath = path.join(dir, `${name}.json`);
  return withLock(dir, name, deadlineAt, async () => {
    const reserved = await withLock(dir, 'store', deadlineAt, async () => {
      let count = await cleanStore(dir, name);
      const info = await getFileInfo(filePath);
      if (info && !isExpired(info)) return false;
      if (info) {
        await unlink(filePath);
        count -= 1;
      }
      if (count >= MAX_SESSIONS) {
        throw new Error('DeepSeek session store is full. Reuse an existing session or wait for an idle session to expire.');
      }
      await writeState(dir, name, filePath, EMPTY_SESSION);
      return true;
    });

    let empty = reserved;
    let committed = false;
    try {
      const state = reserved ? null : await readState(filePath, reset);
      empty ||= !reset && state === null;
      return await work(state, async (prefix, turns) => {
        await writeState(dir, name, filePath, { version: 1, prefix, turns });
        committed = true;
      });
    } finally {
      if (empty && !committed) await unlink(filePath);
    }
  });
}
