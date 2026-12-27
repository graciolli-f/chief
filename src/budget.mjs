/**
 * Shared JSON-serialized character budgeting helpers.
 * All measurements use exact JSON.stringify().length (including JSON escaping and delimiters)
 * so every budgeted payload stays strictly within maxChars.
 */

export function jsonLength(value) {
  return JSON.stringify(value).length;
}

/**
 * Trim a string so JSON.stringify(result.text).length <= maxJsonChars.
 * Accounts for JSON escaping (\n, \", \\, control escapes) and avoids splitting UTF-16 surrogate pairs.
 */
export function trimStringToJsonBudget(str, maxJsonChars) {
  if (!str) return { text: '', truncated: false };
  if (jsonLength(str) <= maxJsonChars) {
    return { text: str, truncated: false };
  }
  if (maxJsonChars < 2) {
    return { text: '', truncated: true };
  }

  const useEllipsis = maxJsonChars >= 6; // at least "\"x...\"" = 6 chars
  const suffix = useEllipsis ? '...' : '';

  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    let candidate = str.slice(0, mid);
    // Avoid leaving a dangling high surrogate at the cut boundary
    if (candidate.length > 0) {
      const code = candidate.charCodeAt(candidate.length - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        candidate = candidate.slice(0, -1);
      }
    }
    if (jsonLength(`${candidate}${suffix}`) <= maxJsonChars) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  let out = str.slice(0, lo);
  if (out.length > 0) {
    const code = out.charCodeAt(out.length - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      out = out.slice(0, -1);
    }
  }
  const finalText = out.length > 0 ? `${out}${suffix}` : useEllipsis && jsonLength('...') <= maxJsonChars ? '...' : '';
  return { text: finalText, truncated: true };
}
