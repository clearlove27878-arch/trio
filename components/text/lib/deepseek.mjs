import { readApiKey } from './credential.mjs';
import { httpsRequestJson, readWindowsSystemProxy } from './proxy.mjs';
import { boundError, redactText } from './security.mjs';
import {
  DEFAULT_SESSION_DIR,
  SESSION_ID_PATTERN,
  checkSessionCapacity,
  withSession,
} from './sessions.mjs';

export const API_BASE = 'https://api.deepseek.com';
export const CHAT_COMPLETIONS_URL = `${API_BASE}/chat/completions`;
export const MODELS_URL = `${API_BASE}/models`;
export const DEFAULT_MODEL = 'deepseek-flash';
export const DEFAULT_TIMEOUT_SECONDS = 120;
export const MIN_TIMEOUT_SECONDS = 5;
export const MAX_TIMEOUT_SECONDS = 360;
export const MAX_TEXT_BYTES = 200_000;
export const MAX_INSTRUCTION_BYTES = 16_000;
export const MAX_SYSTEM_PROMPT_BYTES = 16_000;
export const MAX_SHARED_CONTEXT_BYTES = 200_000;

const REVIEWER_ROLE =
  'You are an independent text reviewer. Respond to the task in the latest user message. ' +
  'Base your assessment on the provided material and return only your final answer.';

const ALLOWED_ARG_KEYS = new Set([
  'text',
  'instruction',
  'model',
  'thinking',
  'reasoning_effort',
  'timeout_seconds',
  'session_id',
  'system_prompt',
  'shared_context',
  'reset_session',
]);
const ALLOWED_REASONING_EFFORTS = new Set(['low', 'high', 'max']);
const MODEL_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const ROLLING_LATEST_ALIASES = new Set(['latest', 'auto']);
const MODEL_UNAVAILABLE_PATTERN =
  /model.*(?:not.*exist|not.*found|unknown|invalid|deprecated|retired|unsupported)|does not exist/i;

function parseVersionTuple(versionStr) {
  return String(versionStr)
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

function compareVersionDesc(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (bv !== av) return bv - av;
  }
  return 0;
}

/**
 * Picks the latest rolling official model from `/models` catalog, preferring
 * the unpinned `deepseek-flash` alias and otherwise selecting the newest Flash/V* release.
 */
export function pickLatestModelFromCatalog(modelIds) {
  if (!Array.isArray(modelIds)) return null;
  const clean = [];
  const seen = new Set();
  for (const raw of modelIds) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    clean.push(id);
  }
  if (clean.length === 0) return null;

  const exactFlash = clean.find((id) => id.toLowerCase() === DEFAULT_MODEL);
  if (exactFlash) return exactFlash;

  const versionedFlash = clean
    .map((id) => {
      const m = id.match(/^deepseek-v(\d+(?:\.\d+)?)-flash$/i);
      return m ? { id, ver: parseVersionTuple(m[1]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => compareVersionDesc(a.ver, b.ver));
  if (versionedFlash.length > 0) return versionedFlash[0].id;

  const anyFlash = clean.filter((id) => /flash/i.test(id));
  if (anyFlash.length > 0) return anyFlash[0];

  const versionedAny = clean
    .map((id) => {
      const m = id.match(/^deepseek-v(\d+(?:\.\d+)?)/i);
      return m ? { id, ver: parseVersionTuple(m[1]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => compareVersionDesc(a.ver, b.ver));
  if (versionedAny.length > 0) return versionedAny[0].id;

  return clean[0];
}

export function validateCallArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw new Error('Arguments must be a JSON object.');
  }
  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_ARG_KEYS.has(key)) {
      throw new Error(`Unsupported argument: ${key}`);
    }
  }

  const { text, instruction, model, thinking, reasoning_effort, timeout_seconds } = rawArgs;
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('`text` must be a non-empty string.');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw new Error(`\`text\` exceeds the ${MAX_TEXT_BYTES} byte limit.`);
  }

  let cleanInstruction = null;
  if (instruction !== undefined && instruction !== null) {
    if (typeof instruction !== 'string') {
      throw new Error('`instruction` must be a string when provided.');
    }
    if (Buffer.byteLength(instruction, 'utf8') > MAX_INSTRUCTION_BYTES) {
      throw new Error(`\`instruction\` exceeds the ${MAX_INSTRUCTION_BYTES} byte limit.`);
    }
    if (instruction.trim()) {
      cleanInstruction = instruction.trim();
    }
  }

  let effectiveModel = DEFAULT_MODEL;
  let requestedRollingLatest = false;
  if (model === undefined || model === null || (typeof model === 'string' && !model.trim())) {
    effectiveModel = DEFAULT_MODEL;
    requestedRollingLatest = true;
  } else if (typeof model !== 'string') {
    throw new Error('`model` must be a valid DeepSeek model ID.');
  } else {
    const trimmedModel = model.trim();
    if (!MODEL_ID_PATTERN.test(trimmedModel)) {
      throw new Error('`model` must be a valid DeepSeek model ID.');
    }
    if (ROLLING_LATEST_ALIASES.has(trimmedModel.toLowerCase())) {
      effectiveModel = DEFAULT_MODEL;
      requestedRollingLatest = true;
    } else {
      effectiveModel = trimmedModel;
      requestedRollingLatest = trimmedModel.toLowerCase() === DEFAULT_MODEL;
    }
  }

  const effectiveThinking = thinking === undefined || thinking === null ? true : thinking;
  if (typeof effectiveThinking !== 'boolean') {
    throw new Error('`thinking` must be a boolean.');
  }

  let effectiveReasoningEffort = null;
  if (reasoning_effort !== undefined && reasoning_effort !== null) {
    if (typeof reasoning_effort !== 'string') {
      throw new Error('`reasoning_effort` must be one of "low", "high", or "max".');
    }
    const trimmedEffort = reasoning_effort.trim().toLowerCase();
    if (trimmedEffort) {
      if (!ALLOWED_REASONING_EFFORTS.has(trimmedEffort)) {
        throw new Error('`reasoning_effort` must be one of "low", "high", or "max".');
      }
      if (!effectiveThinking) {
        throw new Error('`reasoning_effort` requires `thinking` to be true.');
      }
      effectiveReasoningEffort = trimmedEffort;
    }
  }

  const effectiveTimeout =
    timeout_seconds === undefined || timeout_seconds === null
      ? DEFAULT_TIMEOUT_SECONDS
      : timeout_seconds;
  if (
    !Number.isInteger(effectiveTimeout) ||
    effectiveTimeout < MIN_TIMEOUT_SECONDS ||
    effectiveTimeout > MAX_TIMEOUT_SECONDS
  ) {
    throw new Error(
      `\`timeout_seconds\` must be an integer between ${MIN_TIMEOUT_SECONDS} and ${MAX_TIMEOUT_SECONDS}.`,
    );
  }

  const { session_id, system_prompt, shared_context, reset_session } = rawArgs;
  if (
    session_id !== undefined &&
    (typeof session_id !== 'string' || !SESSION_ID_PATTERN.test(session_id) || session_id !== session_id.trim())
  ) {
    throw new Error('`session_id` must start with a letter or digit and contain 1–64 letters, digits, underscores or hyphens.');
  }
  if (reset_session !== undefined && typeof reset_session !== 'boolean') {
    throw new Error('`reset_session` must be a boolean when provided.');
  }
  if (reset_session && !session_id) {
    throw new Error('`reset_session` requires `session_id`.');
  }

  return {
    text,
    instruction: cleanInstruction,
    model: effectiveModel,
    requestedRollingLatest,
    thinking: effectiveThinking,
    reasoningEffort: effectiveReasoningEffort,
    timeoutSeconds: effectiveTimeout,
    sessionId: session_id,
    systemPrompt: validatePrefixModule(system_prompt, 'system_prompt', MAX_SYSTEM_PROMPT_BYTES),
    sharedContext: validatePrefixModule(shared_context, 'shared_context', MAX_SHARED_CONTEXT_BYTES),
    resetSession: reset_session === true,
  };
}

function validatePrefixModule(value, name, maxBytes) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`\`${name}\` must be a string when provided.`);
  }
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new Error(`\`${name}\` exceeds the ${maxBytes} byte limit.`);
  }
  return value;
}

function resolvePrefix(validated, stored) {
  const { systemPrompt, sharedContext } = validated;
  if (stored) {
    if (
      (systemPrompt !== undefined && systemPrompt !== stored.systemPrompt) ||
      (sharedContext !== undefined && sharedContext !== stored.sharedContext)
    ) {
      throw new Error('DeepSeek session prefix is fixed. Use a new session_id or reset_session to change it.');
    }
    return stored;
  }
  const sections = [REVIEWER_ROLE];
  if (systemPrompt) sections.push(`System prompt:\n${systemPrompt}`);
  if (sharedContext) sections.push(`Shared context:\n${sharedContext}`);
  return {
    systemPrompt: systemPrompt ?? '',
    sharedContext: sharedContext ?? '',
    message: sections.join('\n\n'),
  };
}

function buildUserMessage({ text, instruction }) {
  return instruction ? `Instruction:\n${instruction}\n\nText:\n${text}` : text;
}

function buildMessages(prefix, turns, currentUser) {
  const messages = [{ role: 'system', content: prefix.message }];
  for (const { user, assistant } of turns) {
    messages.push({ role: 'user', content: user }, { role: 'assistant', content: assistant });
  }
  messages.push({ role: 'user', content: currentUser });
  return messages;
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function buildUsage(usage) {
  const prompt = tokenCount(usage?.prompt_tokens);
  const hit = tokenCount(usage?.prompt_cache_hit_tokens);
  const miss = tokenCount(usage?.prompt_cache_miss_tokens);
  const denominator = prompt ?? (hit !== null && miss !== null ? tokenCount(hit + miss) : null);
  return {
    prompt_tokens: prompt,
    completion_tokens: tokenCount(usage?.completion_tokens),
    prompt_cache_hit_tokens: hit,
    prompt_cache_miss_tokens: miss,
    cache_hit_ratio: hit !== null && denominator > 0 && hit <= denominator ? hit / denominator : null,
  };
}

function buildElapsed(startedAt) {
  const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
  return {
    elapsed_ms: elapsedMs,
    elapsed_seconds: Number((elapsedMs / 1000).toFixed(3)),
  };
}

function failure(startedAt, error, model = null, usage = buildUsage()) {
  return { ok: false, reply: '', model, ...buildElapsed(startedAt), error, usage };
}

async function fetchCatalogIds({ apiKey, proxy, doRequest, timeoutMs }) {
  const res = await doRequest({
    url: MODELS_URL,
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
    timeoutMs,
    proxy,
  });
  const parsed = JSON.parse(res.bodyText);
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(parsed?.error?.message || `HTTP ${res.statusCode}`);
  }
  return Array.isArray(parsed?.data)
    ? parsed.data.map((m) => m?.id).filter((id) => typeof id === 'string')
    : [];
}

async function requestCompletion(validated, messages, { apiKey, proxy, doRequest, deadlineAt, startedAt }) {
  const sendCompletion = async (targetModel, timeoutMs) => {
    const payload = {
      model: targetModel,
      messages,
      stream: false,
      thinking: { type: validated.thinking ? 'enabled' : 'disabled' },
      ...(validated.reasoningEffort ? { reasoning_effort: validated.reasoningEffort } : {}),
    };
    const res = await doRequest({
      url: CHAT_COMPLETIONS_URL,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      timeoutMs,
      proxy,
    });
    let parsed = null;
    try {
      parsed = JSON.parse(res.bodyText);
    } catch {
      parsed = null;
    }
    return { res, parsed };
  };

  const initialTimeoutMs = Math.floor(deadlineAt - performance.now());
  if (initialTimeoutMs <= 0) return failure(startedAt, 'DeepSeek request timed out before the API call.');
  let targetModel = validated.model;
  let { res, parsed } = await sendCompletion(targetModel, initialTimeoutMs);

  if (
    validated.requestedRollingLatest &&
    (res.statusCode === 400 || res.statusCode === 404) &&
    MODEL_UNAVAILABLE_PATTERN.test(String(parsed?.error?.message || parsed?.message || ''))
  ) {
    const remainingMs = Math.floor(deadlineAt - performance.now());
    if (remainingMs > 1500) {
      try {
        const catalogIds = await fetchCatalogIds({
          apiKey,
          proxy,
          doRequest,
          timeoutMs: Math.min(15_000, remainingMs),
        });
        const discovered = pickLatestModelFromCatalog(catalogIds);
        const afterCatalogMs = Math.floor(deadlineAt - performance.now());
        if (discovered && discovered !== targetModel && afterCatalogMs > 1000) {
          const attempt = await sendCompletion(discovered, afterCatalogMs);
          ({ res, parsed } = attempt);
          targetModel = discovered;
        }
      } catch {
        // Preserve the original API error if catalog fallback fails.
      }
    }
  }

  const usage = buildUsage(parsed?.usage);
  if (res.statusCode < 200 || res.statusCode >= 300) {
    const apiErrMsg = parsed?.error?.message || parsed?.message || `HTTP ${res.statusCode}`;
    return failure(startedAt, boundError(`DeepSeek API error (${res.statusCode}): ${apiErrMsg}`, apiKey), null, usage);
  }
  if (!parsed || typeof parsed !== 'object') {
    return failure(startedAt, 'DeepSeek API returned invalid JSON.');
  }

  const model = typeof parsed.model === 'string' && parsed.model && redactText(parsed.model, apiKey) === parsed.model
    ? parsed.model
    : targetModel;
  const content = parsed?.choices?.[0]?.message?.content;
  const reply = typeof content === 'string' ? redactText(content, apiKey) : '';
  if (!reply.trim()) return failure(startedAt, 'DeepSeek returned an empty final reply.', model, usage);
  return { ok: true, reply, model, ...buildElapsed(startedAt), error: null, usage };
}

/**
 * Calls the official DeepSeek API. Stateful calls commit only complete, successful turns.
 */
export async function callDeepSeek(rawArgs, deps = {}) {
  const startedAt = performance.now();
  let apiKey = '';
  let usage;

  try {
    const validated = validateCallArgs(rawArgs);
    const getApiKey = deps.readApiKey || readApiKey;
    const getProxy = deps.readWindowsSystemProxy || readWindowsSystemProxy;
    const doRequest = deps.httpsRequestJson || httpsRequestJson;
    const deadlineAt = startedAt + validated.timeoutSeconds * 1000;
    const currentUser = buildUserMessage(validated);

    const complete = async (state, commit) => {
      const prefix = resolvePrefix(validated, state?.prefix);
      const turns = state?.turns ?? [];
      if (commit) checkSessionCapacity(prefix, turns, currentUser);

      const messages = buildMessages(prefix, turns, currentUser);
      apiKey = getApiKey();
      if (
        redactText(validated.model, apiKey) !== validated.model ||
        messages.some(({ content }) => redactText(content, apiKey) !== content)
      ) {
        throw new Error('Remove credentials from DeepSeek text, context, and other input before sending.');
      }
      const proxy = getProxy('api.deepseek.com');
      const result = await requestCompletion(validated, messages, { apiKey, proxy, doRequest, deadlineAt, startedAt });
      usage = result.usage;
      if (result.ok && commit) {
        await commit(prefix, [...turns, { user: currentUser, assistant: result.reply }]);
        Object.assign(result, buildElapsed(startedAt));
      }
      return result;
    };

    if (!validated.sessionId) return await complete(null);
    return await withSession({
      sessionDir: deps.sessionDir ?? DEFAULT_SESSION_DIR,
      sessionId: validated.sessionId,
      deadlineAt,
      reset: validated.resetSession,
    }, complete);
  } catch (err) {
    return failure(startedAt, boundError(err, apiKey), null, usage);
  } finally {
    apiKey = '';
  }
}

/**
 * Diagnostic helper (not exposed as an MCP tool) to list official DeepSeek model IDs.
 */
export async function listOfficialModels(deps = {}) {
  let apiKey = '';
  try {
    const getApiKey = deps.readApiKey || readApiKey;
    const getProxy = deps.readWindowsSystemProxy || readWindowsSystemProxy;
    const doRequest = deps.httpsRequestJson || httpsRequestJson;

    apiKey = getApiKey();
    const proxy = getProxy('api.deepseek.com');
    const models = await fetchCatalogIds({
      apiKey,
      proxy,
      doRequest,
      timeoutMs: 20_000,
    });
    return { ok: true, models };
  } catch (err) {
    return { ok: false, models: [], error: boundError(err, apiKey) };
  } finally {
    apiKey = '';
  }
}
