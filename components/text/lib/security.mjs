export const BRIDGE_DEPTH_ENV = 'CODEX_ANTIGRAVITY_BRIDGE_DEPTH';

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SK_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const KV_SECRET_PATTERN = /(\b(?:api[_-]?key|authorization)\b\s*[:=]\s*["']?)[^\s"',;}]+/gi;

/**
 * Fail closed if CODEX_ANTIGRAVITY_BRIDGE_DEPTH (any case) is set to anything other than strictly "0".
 */
export function checkBridgeDepth(env = process.env) {
  if (!env || typeof env !== 'object') {
    return { allowed: true, depth: 0 };
  }
  for (const [key, value] of Object.entries(env)) {
    if (!/^codex_antigravity_bridge_depth$/i.test(key)) continue;
    if (value === undefined) continue;
    if (typeof value !== 'string' || value !== '0') {
      return {
        allowed: false,
        code: 'bridge_depth_blocked',
        error:
          'Blocked: CODEX_ANTIGRAVITY_BRIDGE_DEPTH is non-zero or invalid; bridged/nested subagents cannot call ask_deepseek.',
      };
    }
  }
  return { allowed: true, depth: 0 };
}

/**
 * Redacts the active API key and common bearer/key patterns from strings.
 */
export function redactText(text, secret = '') {
  if (text === null || text === undefined) return '';
  let out = String(text);
  if (typeof secret === 'string' && secret.length >= 6) {
    out = out.split(secret).join('[REDACTED]');
  }
  out = out.replace(BEARER_PATTERN, 'Bearer [REDACTED]');
  out = out.replace(SK_PATTERN, '[REDACTED]');
  out = out.replace(KV_SECRET_PATTERN, '$1[REDACTED]');
  return out;
}

/**
 * Formats an error into a single-line bounded, redacted summary (max 400 chars).
 */
export function boundError(errOrMessage, secret = '', maxChars = 400) {
  const raw =
    errOrMessage instanceof Error
      ? errOrMessage.message || errOrMessage.name || 'Error'
      : String(errOrMessage ?? 'unknown error');
  const cleaned = redactText(raw, secret).replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'unknown error';
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 3))}...`;
}
