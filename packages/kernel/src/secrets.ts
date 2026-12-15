/** Replacement written in place of a secret. */
export const REDACTED = '[REDACTED]';

/** Object keys whose (non-numeric) values are always redacted. */
export const SECRET_KEY_PATTERN = /token|key|secret|password/i;

/**
 * Patterns of common secret shapes, redacted wherever they appear in text.
 * Shared by the logger, tool-call recording and the activity log.
 */
export const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  // OpenAI / OpenRouter / Anthropic style keys: sk-…, sk-or-v1-…, sk-ant-…
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  // Discord bot token: base64 user id . timestamp . HMAC
  /\b[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,40}\b/g,
  // GitHub tokens
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  // Slack tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  // AWS access key id
  /\bAKIA[0-9A-Z]{16}\b/g,
  // Tavily / Brave style API keys
  /\btvly-[A-Za-z0-9_-]{16,}\b/g,
  // Bearer tokens in headers
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
  // PEM private keys
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/** Replace every substring that looks like a secret. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_VALUE_PATTERNS) out = out.replace(re, REDACTED);
  return out;
}

/** True when `text` contains something that looks like a secret. */
export function containsSecret(text: string): boolean {
  return SECRET_VALUE_PATTERNS.some((re) => {
    re.lastIndex = 0;
    const hit = re.test(text);
    re.lastIndex = 0;
    return hit;
  });
}

/**
 * Deep copy of `value` with secrets removed: string values of keys matching
 * {@link SECRET_KEY_PATTERN} become {@link REDACTED}; every other string is
 * passed through {@link redactSecrets}. Numbers and booleans are kept (token
 * counts such as `input_tokens` are not secrets). Errors become plain objects.
 */
export function redactDeep(value: unknown): unknown {
  return redactInner(value, new WeakSet(), 0);
}

function redactInner(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 12) return '[depth limit]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);

  if (Array.isArray(value)) return value.map((v) => redactInner(v, seen, depth + 1));
  if (value instanceof Date) return value;

  const source: Record<string, unknown> =
    value instanceof Error ? errorToObject(value) : (value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if (
      SECRET_KEY_PATTERN.test(k) &&
      v !== null &&
      typeof v !== 'number' &&
      typeof v !== 'boolean'
    ) {
      out[k] = REDACTED;
    } else {
      out[k] = redactInner(v, seen, depth + 1);
    }
  }
  return out;
}

function errorToObject(e: Error): Record<string, unknown> {
  const obj: Record<string, unknown> = { type: e.name, message: e.message };
  if (e.stack !== undefined) obj.stack = e.stack;
  for (const [k, v] of Object.entries(e)) obj[k] = v;
  if (e.cause !== undefined) obj.cause = e.cause;
  return obj;
}
