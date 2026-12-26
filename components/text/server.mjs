#!/usr/bin/env node
// Lightweight local stdio MCP server exposing ONLY ask_deepseek.
// Newline-delimited JSON-RPC 2.0 on stdout; no secrets logged or emitted.
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_SHARED_CONTEXT_BYTES,
  MAX_SYSTEM_PROMPT_BYTES,
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
  buildUsage,
  callDeepSeek,
} from './lib/deepseek.mjs';
import { checkSourceMetadata } from './lib/guard-hook.mjs';
import { boundError, checkBridgeDepth } from './lib/security.mjs';
import { MAX_SESSION_TURNS, SESSION_ID_PATTERN } from './lib/sessions.mjs';

export const SERVER_INFO = {
  name: 'deepseek_MCP',
  version: '1.0.0',
};

export const SERVER_INSTRUCTIONS =
  'Default OFF: normal subagents continue using Antigravity native orchestrators. ' +
  'Call ask_deepseek ONLY when the user explicitly requests DeepSeek / DeepSeek subagent (e.g., "用 DeepSeek", "用 DeepSeek 子代理"), ' +
  'or as fallback after agent_codex fails due to Codex quota/rate-limit exhaustion. ' +
  'Defaults to the official rolling latest alias (deepseek-flash, currently DeepSeek-V4.1-Flash / 1214, following version updates without pinning dated snapshots). ' +
  'Text-only independent review tool; when the user explicitly requests DeepSeek, send the task-relevant text or workspace draft directly without asking again per item unless exclusions are stated. Require per-content approval only before sending unpublished manuscripts or data during passive fallback after Codex quota exhaustion. ' +
  'Omit session_id for a single request. Use a separate session_id for each approved module and assume its fixed context and completed turns will be sent again. ' +
  'Native subagents and bridged/nested subagents are strictly prohibited from calling ask_deepseek. ' +
  'The Gemini main agent must independently verify DeepSeek conclusions and remains responsible for final delivery.';

export const ASK_DEEPSEEK_TOOL = {
  name: 'ask_deepseek',
  description:
    'Send explicitly provided text to the official DeepSeek API and return its final reply, actual model, elapsed timing, token usage, and error summary. ' +
    'Default OFF: only the Gemini main agent may call this when the user explicitly asks to use DeepSeek or after agent_codex fails due to quota exhaustion. Defaults to the rolling latest official alias (deepseek-flash, currently DeepSeek-V4.1-Flash / 1214). When the user explicitly requests DeepSeek, send task-relevant text directly without secondary prompts unless exclusions are stated; require per-content approval only for passive Codex-fallback transfers.',
  inputSchema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description: 'Explicit text to review with DeepSeek.',
      },
      instruction: {
        type: 'string',
        description: 'Optional instruction for this turn, placed with text at the end of the request.',
      },
      session_id: {
        type: 'string',
        pattern: SESSION_ID_PATTERN.source,
        minLength: 1,
        maxLength: 64,
        description: `Optional ID for one approved module. Stores up to ${MAX_SESSION_TURNS} complete turns. Idle sessions expire after 24 hours and are cleaned on a later stateful call. Omit for a stateless call.`,
      },
      system_prompt: {
        type: 'string',
        description: `Optional fixed system prefix, up to ${MAX_SYSTEM_PROMPT_BYTES} UTF-8 bytes. Omit on later turns to reuse it.`,
      },
      shared_context: {
        type: 'string',
        description: `Optional approved fixed context, up to ${MAX_SHARED_CONTEXT_BYTES} UTF-8 bytes. Omit on later turns to reuse it.`,
      },
      reset_session: {
        type: 'boolean',
        default: false,
        description: 'Start a fresh history and prefix for the given session_id when this turn succeeds.',
      },
      model: {
        type: 'string',
        default: DEFAULT_MODEL,
        description: `Official rolling DeepSeek model ID (default: ${DEFAULT_MODEL}, tracks latest official Flash release; also accepts "latest").`,
      },
      thinking: {
        type: 'boolean',
        default: true,
        description: 'Enable DeepSeek thinking mode (only final reply is returned).',
      },
      reasoning_effort: {
        type: 'string',
        enum: ['low', 'high', 'max'],
        description: 'Optional reasoning effort for DeepSeek-V4.1-Flash (1214) when thinking=true (omit for official default "high").',
      },
      timeout_seconds: {
        type: 'integer',
        default: DEFAULT_TIMEOUT_SECONDS,
        minimum: MIN_TIMEOUT_SECONDS,
        maximum: MAX_TIMEOUT_SECONDS,
        description: `Request timeout in seconds (default ${DEFAULT_TIMEOUT_SECONDS}, range ${MIN_TIMEOUT_SECONDS}-${MAX_TIMEOUT_SECONDS}).`,
      },
    },
    required: ['text'],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
};

function writeMessage(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch {
    // Client closed stdout.
  }
}

function rpcResult(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result });
}

function rpcError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  writeMessage({ jsonrpc: '2.0', id, error });
}

function toolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

function checkToolCaller(env) {
  const depth = checkBridgeDepth(env);
  if (!depth.allowed) return depth;
  if (!checkSourceMetadata(env, undefined, { requireCallerForRoot: false })) {
    return {
      allowed: false,
      error: 'Blocked: invalid or non-root ANTIGRAVITY_SOURCE_METADATA.',
    };
  }
  return depth;
}

export async function handleRpcMessage(message, { env = process.env, callDeepSeekImpl = callDeepSeek } = {}) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { type: 'error', id: null, code: -32600, message: 'Invalid Request' };
  }

  const isNotification = message.id === undefined || message.id === null;
  const { id, method, params } = message;
  if (message.jsonrpc !== '2.0' || typeof method !== 'string') {
    if (isNotification) return null;
    return { type: 'error', id, code: -32600, message: 'Invalid Request' };
  }

  if (method === 'initialize') {
    const requested =
      typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
    return {
      type: 'result',
      id,
      result: {
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: SERVER_INSTRUCTIONS,
      },
    };
  }

  if (
    method === 'notifications/initialized' ||
    method === 'initialized' ||
    method === 'notifications/cancelled'
  ) {
    return null;
  }

  if (method === 'ping') {
    return { type: 'result', id, result: {} };
  }

  if (method === 'tools/list') {
    const caller = checkToolCaller(env);
    return {
      type: 'result',
      id,
      result: { tools: caller.allowed ? [ASK_DEEPSEEK_TOOL] : [] },
    };
  }

  if (method === 'tools/call') {
    if (isNotification) return null;
    const name = params?.name;
    if (typeof name !== 'string') {
      return { type: 'error', id, code: -32602, message: 'tools/call requires params.name' };
    }

    const caller = checkToolCaller(env);
    if (!caller.allowed) {
      return {
        type: 'result',
        id,
        result: toolResult(
          {
            ok: false,
            reply: '',
            model: null,
            elapsed_ms: 0,
            elapsed_seconds: 0,
            error: caller.error,
            usage: buildUsage(),
          },
          true,
        ),
      };
    }

    if (name !== 'ask_deepseek') {
      return {
        type: 'result',
        id,
        result: toolResult(
          {
            ok: false,
            reply: '',
            model: null,
            elapsed_ms: 0,
            elapsed_seconds: 0,
            error: `Unknown tool: ${name}`,
            usage: buildUsage(),
          },
          true,
        ),
      };
    }

    const args = params?.arguments === undefined ? {} : params.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return {
        type: 'error',
        id,
        code: -32602,
        message: 'tools/call params.arguments must be an object',
      };
    }

    const response = await callDeepSeekImpl(args);
    return {
      type: 'result',
      id,
      result: toolResult(response, response.ok !== true),
    };
  }

  if (isNotification) return null;
  return { type: 'error', id, code: -32601, message: `Method not found: ${method}` };
}

function startServer() {
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});

  let chain = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      rpcError(null, -32700, 'Parse error');
      return;
    }

    chain = chain.then(async () => {
      try {
        const reply = await handleRpcMessage(parsed);
        if (!reply) return;
        if (reply.type === 'result') {
          rpcResult(reply.id, reply.result);
        } else {
          rpcError(reply.id, reply.code, reply.message, reply.data);
        }
      } catch (err) {
        if (parsed?.id !== undefined && parsed?.id !== null) {
          rpcError(parsed.id, -32603, 'Internal error', boundError(err));
        }
      }
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer();
}
