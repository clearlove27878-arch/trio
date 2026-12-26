import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkBridgeDepth } from './security.mjs';

const MAX_HISTORY_BYTES = 32 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const READ_BYTES = 64 * 1024;
const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MODEL_NAME = String.raw`(?<![a-z0-9_])(?:deepseek(?:[- ](?:flash|pro|chat|reasoner|harness|v\d+(?:\.\d+)?)|_(?:mcp|harness|start|status|cancel|doctor))?|ask_deepseek|dsh|ds)(?![a-z0-9_])`;
const BARE_MODEL_NAME = new RegExp('^\\s*(?:' + MODEL_NAME + ')\\s*$', 'i');
const ACTIVATE_COMMAND = /(?:启用|开启|启动|打开|切换(?:到|至|成|为)?|换成|改用|改为|转用|转成|采用|使用|调用|接入|交给|发给|传给|送给|提交给|给|让|请|叫|找|由|走|用|\b(?:enable|activate|use|invoke|call|ask|have|switch to|delegate to|assign to|send to|pass to|run with|go with|let|try))(?:\s*(?:一下|下))?\s*$/i;
const ACTIVATE_AFTER_NAME = /^\s*(?:来|去|直接)?(?:帮我?|替我)?(?:来|去)?(?:复核|审查|审阅|检查|核对|核查|校对|改写|润色|分析|评估|总结|看看|看下|处理|跑一下|执行|\b(?:review|check|verify|analyze|inspect|audit|help)\b)/i;
const DISABLE_COMMAND = /(?:不再|不要|先别|别再?|不用|不使用|不调用|不开启|不启用|不采用|不想|不打算|不准备|没打算|不让|不建议|不允许|不得|无需|无须|不必|禁止|停用|禁用|关闭|取消|撤销|退出|勿|\b(?:disable|deactivate|turn off|stop|avoid|without|do not|don['’]t|never|no longer|no need to))\s*(?:(?:再|继续|直接|开启|启用|切换到|采用|使用|调用|让|请|用|(?:want|plan|intend|need)\s+to|enable|activate|use|call|invoke|using|calling|switch to|ask|let|have)\s*)*$/i;
const DISABLE_AFTER_NAME = /^\s*(?:模式\s*)?(?:先|暂时)?\s*(?:别(?:再)?(?:用|调用|启用|$)|不要(?:再)?(?:用|调用)|不(?:再)?(?:用|调用|启用)|停用|禁用|关闭|退出|\boff\b)/i;
// A restriction on sending specific material does not grant session-wide access.
const RESTRICT_SHARING = /(?:不要|别(?:再)?|不允许|不得|禁止|勿)[\s\S]{0,120}(?:发(?:送)?|转发|传|上传|送|提交|提供|共享|披露|交)给\s*$|\b(?:do not|don['’]t|never|must not)\s+(?:send|share|upload|forward|pass|give|submit)\b[\s\S]{0,120}\b(?:to|with)\s*$/i;
const RESTRICT_SEND_SCOPE = /(?:(?:只|仅|仅限)(?:发|发送|提供|共享|上传|提交)(?:摘要|脱敏|片段|结论|文本|部分|公开)|(?:只|仅|仅限)(?:发|发送|传|提供|共享|上传|提交)[^\n。！？!?；;，,]{0,16}给\s*(?:deepseek|dsh|ds)\b|(?:不要|别(?:再)?|禁止|不得|勿)(?:把[^\n。！？!?；;，,]{0,24})?(?:发|发送|转发|传|上传|提交|共享|外发|披露)(?:给\s*(?:deepseek|dsh|ds)\b|[^\n。！？!?；;，,]*(?:项目文件|原始数据|未公开|论文|代码库|工作区|敏感|隐私|凭据|密钥|全量))|限定(?:发送|外发|共享)范围|禁发范围|脱敏后再?(?:发|发送|转发|传|上传|提交|共享))/i;
const LIFT_SEND_SCOPE = /^\s*(?:(?:请|现在|直接|可以|允许|同意|确认|我同意|我确认)\s*)*(?:取消(?:发送|外发)?限制|解除(?:发送|外发|范围)?限制|不限(?:发送|外发)?范围|放开(?:发送|外发)?范围|恢复全量(?:发送|访问))(?:吧|即可)?\s*$/i;
const DISCUSSION = /如何|怎么|怎样|是否|要不要|该不该|假设|假如|例如|示例|引用|提及|提到|说过|原文|转述|教程|解释|讨论|比较|介绍|\b(?:how to|how do|whether|suppose|example|quote|mention|said|wrote|discuss|explain|compare|documentation)\b/i;
const CONDITIONAL = /如果|\bif\b/i;

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function toolArgument(call, key) {
  const args = call?.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  const value = Object.entries(args).find(([name]) => name.toLowerCase() === key)?.[1];
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed.startsWith('"')) return trimmed.toLowerCase();
  try {
    const decoded = JSON.parse(trimmed);
    return typeof decoded === 'string' ? decoded.toLowerCase() : '';
  } catch {
    return '';
  }
}

function deepSeekTargetKind(call) {
  const name = typeof call?.name === 'string' ? call.name.trim().toLowerCase() : '';
  if (/^(?:ask_deepseek|mcp_+deepseek_mcp(?:_+ask_deepseek)?)$/.test(name)) return 'text';
  if (/^(?:deepseek_start|mcp_+deepseek_harness_+deepseek_start)$/.test(name)) return 'harness_start';
  if (/^(?:deepseek_(?:status|cancel)|mcp_+deepseek_harness_+deepseek_(?:status|cancel))$/.test(name)) {
    return 'harness_control';
  }
  if (/^(?:deepseek_doctor|mcp_+deepseek_harness(?:_+.*)?)$/.test(name)) {
    return 'harness_other';
  }
  if (name === 'call_mcp_tool') {
    const server = toolArgument(call, 'servername');
    const tool = toolArgument(call, 'toolname');
    if (server === 'deepseek_mcp' || tool === 'ask_deepseek') return 'text';
    if (tool === 'deepseek_start') return 'harness_start';
    if (server === 'deepseek_harness' && ['deepseek_status', 'deepseek_cancel'].includes(tool)) return 'harness_control';
    if (server === 'deepseek_harness' || ['deepseek_status', 'deepseek_cancel', 'deepseek_doctor'].includes(tool)) {
      return 'harness_other';
    }
  }
  return null;
}

function isDirectUser(step) {
  return step?.source === 'USER_EXPLICIT' && step.type === 'USER_INPUT';
}

function sessionChoice(step) {
  if (!isDirectUser(step) || typeof step.content !== 'string' ||
      (Array.isArray(step.truncated_fields) && step.truncated_fields.includes('content'))) return null;
  let choice = null;
  let lifted = false;
  const text = step.content
    .replace(/^[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*(?:```|~~~)[^\n]*|$)/gm, '\n')
    .replace(/^[ \t]*>[^\n]*$/gm, '')
    .replace(/“([^”\n]*)”|「([^」\n]*)」|『([^』\n]*)』|"([^"\n]*)"|(?<!\w)'([^'\n]*)'(?!\w)|`([^`\n]*)`/g,
      (_quoted, ...groups) => {
        const quoted = groups.slice(0, 6).find((group) => group !== undefined);
        return BARE_MODEL_NAME.test(quoted) ? quoted : ' ';
      });
  const modelNames = new RegExp(MODEL_NAME, 'gi');
  const sentences = text.replace(/([，,])[ \t]*\r?\n/g, '$1 ').replace(/\.(?=\s|$)/g, '。')
    .match(/[^\n。！？!?；;]+(?:[。！？!?；;]+|(?=\n|$))/gu) || [];
  for (const sentence of sentences) {
    const sentenceIsQuestion = /[?？]\s*$/.test(sentence) ||
      /(?:吗|呢|能不能|行不行|可不可以|会怎样|怎么样|好不好|会不会)\s*[。！？!?；;]*$/i.test(sentence);
    let conditional = false;
    for (const clause of sentence.split(/[，,。！？!?；;]+/u)) {
      // The consequent can follow a comma, but still depends on the condition.
      conditional ||= CONDITIONAL.test(clause);
      if (conditional) continue;
      if (!sentenceIsQuestion && LIFT_SEND_SCOPE.test(clause)) lifted = true;
      const discussionIndex = clause.search(DISCUSSION);
      for (const match of clause.matchAll(modelNames)) {
        if (discussionIndex >= 0 && discussionIndex < match.index) continue;
        const prefix = clause.slice(Math.max(0, match.index - 160), match.index);
        const end = match.index + match[0].length;
        const suffix = clause.slice(end, end + 100);
        if (DISABLE_COMMAND.test(prefix) || DISABLE_AFTER_NAME.test(suffix)) {
          choice = false;
        } else if (!sentenceIsQuestion && !RESTRICT_SHARING.test(prefix) &&
                   (ACTIVATE_COMMAND.test(prefix) || ACTIVATE_AFTER_NAME.test(suffix))) {
          choice = true;
        }
      }
    }
  }
  const restricted = RESTRICT_SEND_SCOPE.test(text);
  if (choice === null && !restricted && !lifted) return null;
  return {
    allowed: choice, restricted, lifted, index: step.step_index, time: Date.parse(step.created_at),
  };
}

function openTranscript(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { reason: 'missing_transcript_path' };
  }
  let fd;
  try {
    const before = fs.lstatSync(filePath);
    if (!before.isFile() || before.isSymbolicLink()) return { reason: 'unsafe_transcript_file' };
    fd = fs.openSync(filePath, 'r');
    const after = fs.fstatSync(fd);
    if (after.isFile() && after.dev === before.dev && after.ino === before.ino) {
      return { fd, size: after.size };
    }
  } catch {
    if (fd !== undefined) fs.closeSync(fd);
    return { reason: 'unreadable_transcript' };
  }
  fs.closeSync(fd);
  return { reason: 'unsafe_transcript_file' };
}

function* transcriptRows(fd, size) {
  const buffer = Buffer.allocUnsafe(READ_BYTES);
  let chunks = [];
  let lineBytes = 0;
  for (let offset = 0; offset < size;) {
    const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!count) throw new Error('transcript_changed');
    offset += count;
    let start = 0;
    while (start < count) {
      const newline = buffer.indexOf(10, start);
      const end = newline >= 0 && newline < count ? newline : count;
      const segment = buffer.subarray(start, end);
      lineBytes += segment.length;
      if (lineBytes > MAX_LINE_BYTES) throw new Error('transcript_line_too_large');
      if (end === count && offset < size) {
        chunks.push(Buffer.from(segment));
      } else {
        const line = (chunks.length ? Buffer.concat([...chunks, segment]) : segment).toString('utf8').trim();
        if (line) yield parseObject(line);
        chunks = [];
        lineBytes = 0;
      }
      start = end + 1;
    }
  }
}

function scanHistory(rows, header) {
  let explicit = null;
  const events = [];
  const first = sessionChoice(header);
  if (first) {
    events.push(first);
    if (first.allowed !== null) explicit = first;
  }
  for (const step of rows) {
    if (!Number.isSafeInteger(step?.step_index) || step.step_index < 0) {
      throw new Error('unverifiable_transcript_step');
    }
    const ev = sessionChoice(step);
    if (ev) {
      events.push(ev);
      if (ev.allowed !== null) explicit = latestChoice(explicit, ev);
    }
  }
  return { explicit, events };
}

function sameRoot(first, second) {
  if (!isDirectUser(second) || second.step_index !== 0 ||
      typeof first.created_at !== 'string' || !Number.isFinite(Date.parse(first.created_at)) ||
      first.created_at !== second.created_at ||
      typeof first.content !== 'string' || typeof second.content !== 'string') return false;
  return first.content === second.content ||
    (Array.isArray(first.truncated_fields) && first.truncated_fields.includes('content') &&
      first.content.length >= 512 && second.content.startsWith(first.content.slice(0, 512)));
}

function companionTranscript(filePath, conversationId) {
  if (typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId)) return null;
  const normalized = path.resolve(filePath);
  const logs = path.dirname(normalized);
  const generated = path.dirname(logs);
  const conversation = path.dirname(generated);
  if (path.basename(normalized).toLowerCase() !== 'transcript.jsonl' ||
      path.basename(logs).toLowerCase() !== 'logs' ||
      path.basename(generated).toLowerCase() !== '.system_generated' ||
      path.basename(conversation).toLowerCase() !== conversationId.toLowerCase() ||
      path.basename(path.dirname(conversation)).toLowerCase() !== 'brain') return null;
  return path.join(logs, 'transcript_full.jsonl');
}

function latestChoice(current, full) {
  if (!current || !full) return current ?? full;
  if (Number.isFinite(current.time) && Number.isFinite(full.time) && current.time !== full.time) {
    return current.time > full.time ? current : full;
  }
  if (current.index !== full.index) return current.index > full.index ? current : full;
  return current.allowed ? full : current;
}

export function checkSourceMetadata(env, payloadConversationId, { requireCallerForRoot = true } = {}) {
  const raw = env?.ANTIGRAVITY_SOURCE_METADATA;
  if (raw === undefined || raw === '') return true;
  if (typeof raw !== 'string') return false;
  const metadata = parseObject(raw);
  if (!metadata) return false;
  const ids = [metadata.rootConversationId, metadata.conversationId, metadata.tool?.conversationId, payloadConversationId]
    .filter((id) => id !== undefined);
  if (requireCallerForRoot && metadata.rootConversationId !== undefined && ids.length < 2) return false;
  return ids.every((id) => typeof id === 'string' && id.trim() && id === ids[0]);
}

function computeRestriction(events) {
  const byIndex = new Map();
  for (const ev of events || []) {
    if (Number.isSafeInteger(ev?.index)) byIndex.set(ev.index, ev);
  }
  const sorted = [...byIndex.values()].sort((a, b) => {
    if (Number.isFinite(a.time) && Number.isFinite(b.time) && a.time !== b.time) return a.time - b.time;
    return a.index - b.index;
  });
  let restricted = false;
  for (const ev of sorted) {
    if (ev.restricted) restricted = true;
    else if (ev.lifted) restricted = false;
  }
  return restricted;
}

function readHistory(file, rows, root, payload) {
  if (file.size > MAX_HISTORY_BYTES) return null;
  try {
    const current = scanHistory(rows, root);
    const companion = companionTranscript(payload.transcriptPath, payload.conversationId);
    const full = companion && openTranscript(companion);
    if (!full || full.fd === undefined) {
      return { ...current, restricted: computeRestriction(current.events) };
    }
    const knownDenial = current.explicit?.allowed === false
      ? { ...current, restricted: computeRestriction(current.events) }
      : null;
    try {
      const fullRows = transcriptRows(full.fd, full.size);
      const fullRoot = fullRows.next().value;
      if (!sameRoot(root, fullRoot)) {
        return { ...current, restricted: computeRestriction(current.events) };
      }
      if (full.size > MAX_HISTORY_BYTES) return knownDenial;
      const history = scanHistory(fullRows, fullRoot);
      return {
        explicit: latestChoice(current.explicit, history.explicit),
        restricted: computeRestriction([...history.events, ...current.events]),
      };
    } catch {
      return knownDenial;
    } finally {
      fs.closeSync(full.fd);
    }
  } catch {
    return null;
  }
}

export function evaluatePreToolUse(payload, { env = process.env } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { decision: 'deny', reason: 'Blocked by deepseek_MCP guard: malformed PreToolUse payload.' };
  }
  const targetKind = deepSeekTargetKind(payload.toolCall);
  if (!targetKind) return { decision: 'allow' };

  if (!checkBridgeDepth(env).allowed) {
    return {
      decision: 'deny',
      reason: 'Blocked by deepseek_MCP guard: non-zero or invalid CODEX_ANTIGRAVITY_BRIDGE_DEPTH.',
    };
  }
  if (!checkSourceMetadata(env, payload.conversationId)) {
    return {
      decision: 'deny',
      reason: 'Blocked by deepseek_MCP guard: native subagent or non-root conversation metadata.',
    };
  }

  const file = openTranscript(payload.transcriptPath);
  if (file.fd === undefined) {
    return {
      decision: 'deny',
      reason: 'Blocked by deepseek_MCP guard: cannot verify root user conversation (' + file.reason + ').',
    };
  }
  try {
    const rows = transcriptRows(file.fd, file.size);
    const root = rows.next().value;
    if (!isDirectUser(root) || root.step_index !== 0) {
      return {
        decision: 'deny',
        reason: 'Blocked by deepseek_MCP guard: caller is not a root user conversation.',
      };
    }
    const history = readHistory(file, rows, root, payload);
    if (history?.explicit?.allowed === false) {
      if (targetKind === 'harness_control') return { decision: 'allow' };
      return {
        decision: 'deny',
        reason: 'DeepSeek was disabled by the user for this conversation. Wait for explicit re-enablement.',
      };
    }
    if (history?.explicit?.allowed) {
      if (history?.restricted && (targetKind === 'harness_start' || targetKind === 'text')) {
        return {
          decision: 'ask',
          reason: 'This conversation restricted DeepSeek send scope; confirm before sending data or granting workspace access.',
        };
      }
      return { decision: 'allow' };
    }
    return {
      decision: 'ask',
      reason: 'This conversation needs user approval to call DeepSeek.',
    };
  } catch {
    return {
      decision: 'deny',
      reason: 'Blocked by deepseek_MCP guard: cannot verify the transcript root entry.',
    };
  } finally {
    fs.closeSync(file.fd);
  }
}

function main() {
  try {
    const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(evaluatePreToolUse(payload)) + '\n');
  } catch {
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: 'Blocked by deepseek_MCP guard: failed to read or parse hook payload.',
    }) + '\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
