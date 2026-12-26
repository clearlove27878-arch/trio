// A local preference for the host-supplied Codex thread. Never infer from a
// workspace, DSH session, process environment shared by MCP, or prompt text.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, BridgeError } from './core.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function codexThread(meta) {
  const turn = meta?.['x-codex-turn-metadata'];
  if (turn?.parent_thread_id || turn?.parentThreadId || turn?.subagent_id) {
    throw new BridgeError('subagent_blocked', 'Only the original Codex conversation may delegate.');
  }
  const id = meta?.threadId;
  if (typeof id !== 'string' || !uuid.test(id)) {
    throw new BridgeError('codex_thread_missing', 'Missing Codex conversation ID. Do not infer it from the project or a prior chat.');
  }
  return id.toLowerCase();
}

function marker(root, threadId) {
  const id = codexThread({ threadId });
  const dir = path.join(root, 'state', 'codex-threads');
  const file = path.join(dir, id + '.json');
  for (const p of [path.dirname(dir), dir, file]) {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || (p === file ? !st.isFile() || st.nlink !== 1 : !st.isDirectory()))) {
      throw new BridgeError('codex_consent_invalid', 'Unsafe local conversation preference. DeepSeek stays disabled.');
    }
  }
  return { id, file };
}

export function isEnabled(root, threadId) {
  try {
    const { id, file } = marker(root, threadId);
    if (fs.statSync(file).size > 512) return false;
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return record.version === 1 && record.threadId === id && record.enabled === true;
  } catch { return false; }
}

export function requireConsent(root, id) {
  if (!isEnabled(root, id)) {
    throw new BridgeError('codex_consent_required', '本对话默认关闭 DeepSeek。仅在用户明确要求使用后启用，禁止凭任务类型、历史记录或其他对话自动授权。');
  }
}

export const consentTool = {
  name: 'deepseek_consent',
  description: 'Local only. Check the current Codex chat with status. Enable only when the user explicitly asks to use DeepSeek in this chat. A question, setup request, quote, old conversation or a Trio request alone does not authorize it. Disable on withdrawal. Never calls a model.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action'],
    properties: { action: { type: 'string', enum: ['status', 'enable', 'disable'] } } },
};

export function consent(root, threadId, args) {
  if (Object.keys(args).length !== 1 || !['enable', 'disable', 'status'].includes(args.action)) {
    throw new BridgeError('invalid_arguments', 'Specify only action = status, enable or disable.');
  }
  const { id, file } = marker(root, threadId);
  if (args.action === 'enable' && !isEnabled(root, id)) {
    atomicWriteJson(file, { version: 1, threadId: id, enabled: true });
  } else if (args.action === 'disable') {
    try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  const enabled = isEnabled(root, id);
  if (args.action !== 'status' && enabled !== (args.action === 'enable')) {
    throw new BridgeError('codex_consent_invalid', 'Could not verify the conversation preference.');
  }
  return { ok: true, scope: 'current_codex_thread', enabled, modelCalls: 0 };
}
