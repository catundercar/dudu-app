// GENERATED from shared/domain/paths.js@34813d0092ad — DO NOT EDIT DIRECTLY
// Cross-platform (POSIX & Windows) pure path helpers.
// Never assumes `/` as the sole path separator.

/**
 * Normalize a directory path for equality/prefix comparison across POSIX and Windows:
 * converts `\` to `/` and strips trailing slashes while preserving root (`/`, `C:/`).
 *
 * @param {string | null | undefined} path
 * @returns {string}
 */
export function normalizeDirPath(path) {
  if (typeof path !== 'string' || !path) return '';
  const normalized = path.replace(/\\/g, '/');
  if (/^[A-Za-z]:\/+$/.test(normalized)) return `${normalized.slice(0, 2)}/`;
  const trimmed = normalized.replace(/\/+$/, '');
  return trimmed || '/';
}

/**
 * Last path segment of a folder path, compatible with both `/` and `\`.
 *
 * @param {string | null | undefined} path
 * @returns {string}
 */
export function folderName(path) {
  return String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
}

/**
 * True when `path` equals `root` or sits inside `root`, compatible with `/` and `\`.
 *
 * @param {string | null | undefined} path
 * @param {string | null | undefined} root
 * @returns {boolean}
 */
export function isSubpath(path, root) {
  const p = normalizeDirPath(path);
  const r = normalizeDirPath(root);
  if (!p || !r) return false;
  if (p === r) return true;
  const prefix = r.endsWith('/') ? r : `${r}/`;
  return p.startsWith(prefix);
}
