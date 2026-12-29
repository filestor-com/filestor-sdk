/**
 * The local path policy of the Node file helpers (docs/design/transfer-helpers.md
 * decision D12, Appendix A.8). There is no implicit working directory: a
 * local path must be a string without NUL that is absolute on its own. On
 * POSIX that is `path.posix.isAbsolute`. On Windows it must be
 * drive-qualified (`C:\…`) or UNC (`\\server\share\…`); a root-relative
 * `\file` or `/file` and a drive-relative `C:file` depend on the process's
 * current drive or directory and are refused. Windows is recognized from
 * `node:path`'s own platform semantics (`sep`), never from `process`.
 */
import { posix, sep, win32 } from 'node:path';

/** True on a platform with Windows path semantics. */
export const windowsPaths: boolean = sep === '\\';

/** Whether `value` is an absolute local path under the platform's rules. */
export function absoluteLocalPath(value: unknown, windows: boolean): value is string {
  if (typeof value !== 'string' || value.includes('\0')) return false;
  if (!windows) return posix.isAbsolute(value);
  const root = win32.parse(value).root;
  return /^[A-Za-z]:[\\/]$/.test(root) || /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.test(root);
}
