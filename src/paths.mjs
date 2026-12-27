import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SURFACES = Object.freeze([
  Object.freeze({ name: 'app', dirName: 'antigravity' }),
  Object.freeze({ name: 'cli', dirName: 'antigravity-cli' }),
  Object.freeze({ name: 'ide', dirName: 'antigravity-ide' }),
]);

export const SURFACE_BY_NAME = Object.freeze(
  Object.fromEntries(SURFACES.map((s) => [s.name, s]))
);

const SENSITIVE_BASENAMES = new Set([
  'mcp_oauth_tokens.json',
  'antigravity-oauth-token',
  'plugin-secrets.json',
  'plugin_data',
  '.env',
]);

const SENSITIVE_PATH_PATTERN =
  /(?:token|secret|cred|oauth|\.key$|\.pem$|\.p12$|\.pfx$|\.jks$|(?:^|[/\\])\.env(?:\.|$))/i;

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Resolve the configured Gemini home directory (~/.gemini or AGY_GEMINI_HOME).
 * Returns { configuredPath, realRoot } where realRoot is null if missing or unreadable.
 */
export function resolveGeminiHome(env = process.env) {
  const override = typeof env?.AGY_GEMINI_HOME === 'string' ? env.AGY_GEMINI_HOME.trim() : '';
  const configuredPath = override ? path.resolve(override) : path.join(os.homedir(), '.gemini');
  try {
    const stat = fs.statSync(configuredPath);
    if (!stat.isDirectory()) {
      return { configuredPath, realRoot: null };
    }
    const realRoot = fs.realpathSync(configuredPath);
    return { configuredPath, realRoot };
  } catch {
    return { configuredPath, realRoot: null };
  }
}

/**
 * Verify that realTarget is equal to or strictly nested within realRoot.
 * Handles both POSIX and Windows paths safely without prefix-collision bugs.
 */
export function isInsideRoot(realRoot, realTarget) {
  if (!realRoot || !realTarget) return false;
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  if (normTarget === normRoot) return true;
  const rel = path.relative(normRoot, normTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Check whether a relative path inside geminiHome looks like a credential/secret/sensitive path.
 */
export function isSensitiveRelativePath(relativePath) {
  if (!relativePath || typeof relativePath !== 'string') return false;
  const normalized = relativePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    if (SENSITIVE_BASENAMES.has(seg.toLowerCase())) {
      return true;
    }
  }
  return SENSITIVE_PATH_PATTERN.test(normalized);
}

/**
 * Validate a single path segment identifier (e.g. conversationId).
 * Rejects path separators, traversal, null bytes, URL-encoded traversal, and control chars.
 */
export function isValidSegmentId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
  if (value.includes('\0') || value.includes('..') || value.includes('/') || value.includes('\\')) {
    return false;
  }
  return SAFE_ID_PATTERN.test(value);
}

/**
 * Validate a direct filename inside a session directory (e.g. artifactName).
 */
export function isValidArtifactName(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) return false;
  if (
    value.includes('\0') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('..') ||
    /%2e|%2f|%5c|%00/i.test(value)
  ) {
    return false;
  }
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  if (value === '.' || value === '..' || value.startsWith('.')) return false;
  if (value.endsWith('.metadata.json') || /\.resolved(?:\.\d+)?$/i.test(value)) return false;
  if (isSensitiveRelativePath(value)) return false;
  return true;
}

/**
 * Resolve a candidate path and verify it stays strictly within boundaryRoot (and geminiRealRoot)
 * and does not match sensitive credential paths relative to geminiRealRoot.
 * Returns { realPath, stat } or null if missing, escaped, sensitive, or unreadable.
 */
export function safeResolvePath(geminiRealRoot, boundaryRealRoot, candidatePath, options = {}) {
  const { allowDirectory = false, allowFile = true } = options;
  if (!geminiRealRoot || !boundaryRealRoot || !candidatePath) return null;
  if (typeof candidatePath !== 'string' || candidatePath.includes('\0')) return null;

  const logicalRel = path.relative(geminiRealRoot, path.resolve(candidatePath));
  if (logicalRel && !logicalRel.startsWith('..') && isSensitiveRelativePath(logicalRel)) {
    return null;
  }

  let realPath;
  let stat;
  try {
    realPath = fs.realpathSync(candidatePath);
    stat = fs.statSync(realPath);
  } catch {
    return null;
  }

  if (!isInsideRoot(geminiRealRoot, realPath)) return null;
  if (!isInsideRoot(boundaryRealRoot, realPath)) return null;

  const realRel = path.relative(geminiRealRoot, realPath);
  if (realRel && isSensitiveRelativePath(realRel)) return null;

  if (stat.isDirectory() && !allowDirectory) return null;
  if (stat.isFile() && !allowFile) return null;
  if (!stat.isDirectory() && !stat.isFile()) return null;

  return { realPath, stat };
}

/**
 * Resolve a direct regular file inside boundaryRealRoot, rejecting symlinks and nested paths.
 */
export function safeResolveDirectFile(geminiRealRoot, boundaryRealRoot, candidatePath) {
  if (!geminiRealRoot || !boundaryRealRoot || !candidatePath) return null;
  if (typeof candidatePath !== 'string' || candidatePath.includes('\0')) return null;

  try {
    const lst = fs.lstatSync(candidatePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
  } catch {
    return null;
  }

  const resolved = safeResolvePath(geminiRealRoot, boundaryRealRoot, candidatePath, {
    allowDirectory: false,
    allowFile: true,
  });
  if (!resolved) return null;

  const normDir =
    process.platform === 'win32'
      ? path.dirname(resolved.realPath).toLowerCase()
      : path.dirname(resolved.realPath);
  const normBoundary =
    process.platform === 'win32' ? boundaryRealRoot.toLowerCase() : boundaryRealRoot;
  if (normDir !== normBoundary) return null;

  return resolved;
}

/**
 * Safely list directory entries inside a confined directory.
 * Returns array of Dirent objects, or [] on error.
 */
export function safeReaddir(geminiRealRoot, boundaryRealRoot, dirPath) {
  const resolved = safeResolvePath(geminiRealRoot, boundaryRealRoot, dirPath, {
    allowDirectory: true,
    allowFile: false,
  });
  if (!resolved) return { dirRealPath: null, entries: [] };
  try {
    const entries = fs.readdirSync(resolved.realPath, { withFileTypes: true });
    return { dirRealPath: resolved.realPath, entries };
  } catch {
    return { dirRealPath: resolved.realPath, entries: [] };
  }
}

/**
 * Safely read a bounded UTF-8 file strictly inside boundaryRealRoot and geminiRealRoot.
 * Uses open/read to avoid loading oversized files into memory.
 */
export function safeReadBoundedText(geminiRealRoot, boundaryRealRoot, candidatePath, maxBytes = 1024 * 1024) {
  const resolved = safeResolvePath(geminiRealRoot, boundaryRealRoot, candidatePath, {
    allowDirectory: false,
    allowFile: true,
  });
  if (!resolved) return null;

  let fd = null;
  try {
    fd = fs.openSync(resolved.realPath, 'r');
    const bytesToRead = Math.min(resolved.stat.size, maxBytes);
    const buffer = Buffer.alloc(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const n = fs.readSync(fd, buffer, totalRead, bytesToRead - totalRead, totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    const slice = buffer.subarray(0, totalRead);
    return {
      text: slice.toString('utf8'),
      sizeBytes: resolved.stat.size,
      bytesRead: totalRead,
      truncated: resolved.stat.size > totalRead,
      stat: resolved.stat,
      realPath: resolved.realPath,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

/**
 * Safely read a UTF-8 slice of a text file starting at byte/char offset with binary detection.
 */
export function safeReadTextSlice(
  geminiRealRoot,
  boundaryRealRoot,
  candidatePath,
  { charOffset = 0, maxChars = 12000, maxScanBytes = 2 * 1024 * 1024 } = {}
) {
  const resolved = safeResolvePath(geminiRealRoot, boundaryRealRoot, candidatePath, {
    allowDirectory: false,
    allowFile: true,
  });
  if (!resolved) return null;

  const probeBytes = Math.min(resolved.stat.size, 8192);
  let fd = null;
  try {
    fd = fs.openSync(resolved.realPath, 'r');
    if (probeBytes > 0) {
      const probe = Buffer.alloc(probeBytes);
      const n = fs.readSync(fd, probe, 0, probeBytes, 0);
      if (looksBinaryBuffer(probe.subarray(0, n), candidatePath)) {
        return {
          isBinary: true,
          sizeBytes: resolved.stat.size,
          stat: resolved.stat,
          realPath: resolved.realPath,
          text: '',
          hasMore: false,
          truncated: false,
        };
      }
    }

    // Read enough bytes to satisfy charOffset + maxChars (UTF-8 max 4 bytes/char), bounded by maxScanBytes.
    const desiredBytes = Math.min(
      resolved.stat.size,
      maxScanBytes,
      Math.max(4096, (charOffset + maxChars + 16) * 4)
    );
    const buffer = Buffer.alloc(desiredBytes);
    let totalRead = 0;
    while (totalRead < desiredBytes) {
      const n = fs.readSync(fd, buffer, totalRead, desiredBytes - totalRead, totalRead);
      if (n <= 0) break;
      totalRead += n;
    }

    const decoded = buffer.subarray(0, totalRead).toString('utf8');
    const slice = decoded.slice(charOffset, charOffset + maxChars);
    const moreInDecoded = charOffset + slice.length < decoded.length;
    const moreInFile = totalRead < resolved.stat.size;
    return {
      isBinary: false,
      sizeBytes: resolved.stat.size,
      stat: resolved.stat,
      realPath: resolved.realPath,
      text: slice,
      hasMore: moreInDecoded || moreInFile,
      truncated: moreInDecoded || moreInFile,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff',
  '.pdf', '.zip', '.gz', '.tar', '.7z', '.rar',
  '.mp4', '.mov', '.webm', '.avi', '.mp3', '.wav', '.ogg',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.db', '.sqlite', '.sqlite3', '.bin', '.exe', '.dll', '.so', '.dylib', '.wasm',
]);

export function hasBinaryExtension(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

export function looksBinaryBuffer(buf, filePath = '') {
  if (hasBinaryExtension(filePath)) return true;
  if (!buf || buf.length === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32 && b !== 27)) {
      suspicious++;
    }
  }
  return suspicious / buf.length > 0.15;
}

/**
 * Normalize a workspace path or file:// URI across macOS, Linux, and Windows.
 * Examples:
 *   "file:///c%3A/Users/Alice/Repo/" -> "C:/Users/Alice/Repo"
 *   "file:///C:/users/Alice/Repo"    -> "C:/users/Alice/Repo"
 *   "C:\\users\\Alice\\Repo\\"       -> "C:/users/Alice/Repo"
 *   "file:///home/alice/my%20app/"   -> "/home/alice/my app"
 */
export function normalizeWorkspacePath(raw) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (!value || value.includes('\0')) return null;

  if (/^file:\/\//i.test(value)) {
    value = value.replace(/^file:\/\//i, '');
    if (/^localhost\//i.test(value)) {
      value = value.slice('localhost'.length);
    }
    try {
      value = decodeURIComponent(value);
    } catch {
      // keep raw percent sequences if malformed
    }
    if (/^\/[A-Za-z]:[\\/]/.test(value)) {
      value = value.slice(1);
    }
  }

  const isUnc = value.startsWith('\\\\') || value.startsWith('//');
  value = value.replace(/\\/g, '/');
  if (isUnc) {
    value = '//' + value.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  } else {
    value = value.replace(/\/{2,}/g, '/');
  }

  if (/^[a-z]:(?:\/|$)/i.test(value)) {
    value = value[0].toUpperCase() + value.slice(1);
  }

  // Strip trailing slashes except root "/" or "C:/"
  if (value.length > 1 && !/^[A-Za-z]:\/$/.test(value)) {
    value = value.replace(/\/+$/, '');
  }

  return value || null;
}

/**
 * Canonical comparison key for normalized workspace paths (case-insensitive for Windows drive/UNC paths).
 */
export function workspaceCompareKey(normalizedPath) {
  if (!normalizedPath) return '';
  if (/^[A-Za-z]:/.test(normalizedPath) || normalizedPath.startsWith('//')) {
    return normalizedPath.toLowerCase();
  }
  return normalizedPath;
}

/**
 * Extract human-friendly basename from a normalized workspace path.
 */
export function workspaceBasename(normalizedPath) {
  if (!normalizedPath) return 'unknown';
  const trimmed = normalizedPath.replace(/\/+$/, '');
  if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) return normalizedPath;
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) || normalizedPath : trimmed;
}
