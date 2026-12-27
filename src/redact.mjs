const REDACTED = '[REDACTED]';
const REDACTED_PRIVATE_KEY = '[REDACTED_PRIVATE_KEY]';

export const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
export const PEM_END_RE = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;

// Linear-time redaction patterns ordered from structured blocks to specific key prefixes to generic assignments.
const PEM_CLOSED_RE =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,32768}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;

const PEM_TRUNCATED_REAL_RE =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[^\r\n"]*(?:\r?\n(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset):[^\r\n"]{0,120}){0,8}(?:\r?\n[ \t]*(?=\r?\n)){0,2}(?:\r?\n[A-Za-z0-9+/=_-]{4,120}){0,140}/g;

const PEM_TRUNCATED_ESCAPED_RE =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:\\r?\\n(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset):[^"\\]{0,120}){0,8}(?:\\r?\\n(?=\\r?\\n)){0,2}(?:\\r?\\n[A-Za-z0-9+/=_-]{4,120}){0,140}/g;

const CONNECTION_STRING_RE =
  /\b(https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/([^:\s/@"'\\]{1,64}):([^@\s"'\\]{1,512})@/gi;

const AUTH_HEADER_RE =
  /\b(Authorization\s*:\s*(?:Bearer|Basic|Token|ApiKey)\s+)([^\s"'\\\r\n]{8,})/gi;

const API_KEY_HEADER_RE =
  /\b((?:X-Api-Key|X-Auth-Token|Api-Key)\s*:\s*)([^\s"'\\\r\n]{8,})/gi;

const STANDALONE_BEARER_RE = /\b(Bearer)\s+([A-Za-z0-9._~+/=-]{16,})/gi;
const STANDALONE_BASIC_RE = /\b(Basic)\s+([A-Za-z0-9+/=]{16,})/g;

// Allow word boundary OR JSON-escaped boundary (\n, \r, \t, \", \') before token prefixes
const KEY_BOUNDARY = '(?:(?<=^|[^A-Za-z0-9_])|(?<=\\\\[nrt"\']))';

const JWT_RE = new RegExp(
  `${KEY_BOUNDARY}eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b`,
  'g'
);

const KNOWN_KEY_PREFIXES_RE = new RegExp(
  [
    // Ultra-distinct high-entropy token prefixes (zero English prose collisions even when concatenated)
    'github_pat_[A-Za-z0-9_]{20,}\\b',
    'gh[pousr]_[A-Za-z0-9]{20,}\\b',
    'AIza[0-9A-Za-z_-]{30,}\\b',
    'ya29\\.[0-9A-Za-z_-]{20,}\\b',
    'sk-ant-[A-Za-z0-9_-]{20,}\\b',
    'sk-(?:proj|svcacct|live|test)-[A-Za-z0-9_-]{20,}\\b',
    // Shorter prefixes requiring word or JSON-escaped boundary
    `${KEY_BOUNDARY}(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\\b`,
    `${KEY_BOUNDARY}sk-[A-Za-z0-9_-]{20,}\\b`,
    `${KEY_BOUNDARY}(?:pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\\b`,
    `${KEY_BOUNDARY}xox[baprs]-[A-Za-z0-9-]{10,}\\b`,
    `${KEY_BOUNDARY}re_[A-Za-z0-9_]{20,}\\b`,
    `${KEY_BOUNDARY}hf_[A-Za-z0-9]{20,}\\b`,
    `${KEY_BOUNDARY}npm_[A-Za-z0-9]{20,}\\b`,
    `${KEY_BOUNDARY}pypi-[A-Za-z0-9_-]{20,}\\b`,
    `${KEY_BOUNDARY}SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}\\b`,
  ].join('|'),
  'g'
);

// Supports real quotes, JSON-escaped quotes (\"), unquoted values, and JSON-escaped line boundaries (\n, \r, \t).
const ENV_SECRET_ASSIGN_RE =
  /(^|[\s,{;]|\\[nrt])((?:\\"|"|')?([A-Za-z0-9_.-]*(?:API_KEY|API_SECRET|SECRET_KEY|ACCESS_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SESSION_TOKEN|PRIVATE_KEY|CLIENT_SECRET|SIGNING_SECRET|WEBHOOK_SECRET|PASSWORD|PASSWD|AWS_SECRET_ACCESS_KEY)|[A-Za-z0-9_.-]+_(?:TOKEN|SECRET)|TOKEN|SECRET)(?:\\"|"|')?\s*([:=])\s*)(?:\\"((?:[^"\\\r\n]|\\(?!")){8,4096})\\"|"([^"\r\n]{8,4096})"|'([^'\r\n]{8,4096})'|([^\s'",}\]\r\n\\]{8,4096}))/gi;

const NON_SECRET_PLACEHOLDERS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'string',
  'number',
  'boolean',
  '[redacted]',
  '[redacted_private_key]',
]);

const FUNCTION_CALL_RE = /^[A-Za-z_$][A-Za-z0-9_$.]*\([^)]*\);?$/;
const ENV_VAR_REF_RE =
  /^(?:\$\{[A-Za-z0-9_.-]+\}?|\$[A-Za-z_][A-Za-z0-9_]*|(?:process\.env|import\.meta\.env)\.[A-Za-z0-9_]+|os\.environ(?:\.get)?[^;\r\n]*);?$/;
const COMMON_FILENAME_RE =
  /^[A-Za-z0-9_./-]+\.(?:md|txt|json|mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|html|css|svg|png|jpg|jpeg|webp|yaml|yml|toml|lock);?$/i;

function looksLikeBase64Credential(token) {
  if (!token || token.length < 16) return false;
  if (/[0-9+/=]/.test(token)) return true;
  // Mixed upper+lower letters of >=20 chars without separators can be base64
  if (token.length >= 20 && /[A-Z]/.test(token) && /[a-z]/.test(token)) return true;
  return false;
}

function looksLikePlainProseWord(val) {
  return /^[a-z]+(?:[_-][a-z]+)*$/.test(val);
}

/**
 * Redact common secrets (API keys, tokens, Bearer/Basic credentials, JWTs, PEM/PGP private key
 * blocks, DB/HTTP URL credentials, .env secret assignments) without corrupting normal prose,
 * code expressions, filenames, env-var references, or UUIDs.
 */
export function redactSecrets(input) {
  if (typeof input !== 'string' || input.length === 0) return input;

  let text = input;
  text = text.replace(PEM_CLOSED_RE, REDACTED_PRIVATE_KEY);
  text = text.replace(PEM_TRUNCATED_REAL_RE, REDACTED_PRIVATE_KEY);
  text = text.replace(PEM_TRUNCATED_ESCAPED_RE, REDACTED_PRIVATE_KEY);
  text = text.replace(CONNECTION_STRING_RE, `$1://$2:${REDACTED}@`);
  text = text.replace(AUTH_HEADER_RE, `$1${REDACTED}`);
  text = text.replace(API_KEY_HEADER_RE, `$1${REDACTED}`);

  text = text.replace(STANDALONE_BEARER_RE, (full, scheme, tok) => {
    if (looksLikePlainProseWord(tok) && tok.length < 32) return full;
    return `${scheme} ${REDACTED}`;
  });

  text = text.replace(STANDALONE_BASIC_RE, (full, scheme, tok) => {
    if (!looksLikeBase64Credential(tok)) return full;
    return `${scheme} ${REDACTED}`;
  });

  text = text.replace(JWT_RE, REDACTED);
  text = text.replace(KNOWN_KEY_PREFIXES_RE, REDACTED);

  text = text.replace(
    ENV_SECRET_ASSIGN_RE,
    (full, lead, prefix, keyName, op, escDqVal, dqVal, sqVal, rawVal) => {
      const val = escDqVal ?? dqVal ?? sqVal ?? rawVal ?? '';
      const openQuote =
        escDqVal !== undefined ? '\\"' : dqVal !== undefined ? '"' : sqVal !== undefined ? "'" : '';
      const closeQuote = openQuote;
      const trimmed = val.trim();
      const lower = trimmed.toLowerCase();

      if (NON_SECRET_PLACEHOLDERS.has(lower)) return full;
      if (ENV_VAR_REF_RE.test(trimmed)) return full;
      if (trimmed.startsWith('<') && trimmed.endsWith('>')) return full;

      const isUnquoted = openQuote === '';
      if (isUnquoted && FUNCTION_CALL_RE.test(trimmed)) return full;
      if (isUnquoted && COMMON_FILENAME_RE.test(trimmed)) return full;

      // Avoid redacting bare lowercase prose like "token: management" or "secret: architecture"
      const isBareGenericKey = keyName.toLowerCase() === 'token' || keyName.toLowerCase() === 'secret';
      const isQuotedKey = prefix.startsWith('"') || prefix.startsWith("'") || prefix.startsWith('\\"');
      const isAllCapsKey = keyName === keyName.toUpperCase();
      if (isBareGenericKey && op === ':' && !isQuotedKey && !isAllCapsKey && isUnquoted) {
        if (looksLikePlainProseWord(trimmed)) return full;
      }

      return `${lead}${prefix}${openQuote}${REDACTED}${closeQuote}`;
    }
  );

  return text;
}

/**
 * Recursively redact all string values inside a JSON-compatible object/array before serialization.
 */
export function redactObjectStrings(value, depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') return redactSecrets(value);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (depth > 10) return '[truncated]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => redactObjectStrings(item, depth + 1, seen));
  }

  const out = {};
  const entries = Object.entries(value).slice(0, 100);
  for (const [k, v] of entries) {
    out[k] = redactObjectStrings(v, depth + 1, seen);
  }
  return out;
}

/**
 * Check whether text contains a PEM/PGP private key BEGIN header that is not closed by an END footer.
 */
export function hasUnclosedPrivateKeyBlock(text) {
  if (typeof text !== 'string' || !text) return false;
  const beginMatches = text.match(new RegExp(PEM_BEGIN_RE.source, 'g'));
  if (!beginMatches || beginMatches.length === 0) return false;
  const lastBeginIdx = text.lastIndexOf(beginMatches[beginMatches.length - 1]);
  const afterLastBegin = text.slice(lastBeginIdx);
  return !PEM_END_RE.test(afterLastBegin);
}
