/**
 * The pure local path grammar of the file tools (docs/design/mcp-execution.md
 * sections 11.3 and 13, decision D14, Appendix A.1 and A.8). No filesystem,
 * process or platform access: the platform's rules arrive as a value from the
 * infrastructure module (`node/files.ts`), which takes them from `node:path`.
 *
 * A local path is accepted only in canonical absolute form, so its lexical
 * parent and final name are unambiguous before any real path is resolved:
 * - POSIX: `/` followed by `/`-separated names;
 * - Windows: a drive root (`C:\`) or a UNC share (`\\server\share\`)
 *   followed by `\`-separated names. A forward slash, a root-relative
 *   `\name`, a drive-relative `C:name` and the `\\?\` and `\\.\` device
 *   namespaces are refused.
 * Every name is nonempty and neither `.` nor `..`, and contains no NUL; a
 * trailing separator is refused. On Windows a name also has no character
 * outside the Win32 file-name rules (`<>:"/\|?*` and control characters;
 * `:` would name an alternate data stream), does not end in `.` or a space
 * (Win32 silently strips them), and is not a reserved device name (`CON`,
 * `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, with or without an
 * extension, in any case).
 *
 * Containment compares the segment arrays of two real paths exactly: case
 * is never folded on any platform (A.8).
 */

/** The platform's path rules, from `node:path` in the infrastructure module. */
export interface PathPlatform {
  /** True when the platform uses Windows path semantics. */
  readonly windows: boolean;
  /** The list delimiter of `FILESTOR_MCP_ROOTS` (`:` on POSIX, `;` on Windows). */
  readonly delimiter: string;
}

/** A parsed canonical absolute path: its root and its names. */
export interface LocalPath {
  /** `/`, `C:\` or `\\server\share\`. */
  readonly root: string;
  readonly segments: readonly string[];
}

const reservedDevice = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/u;
// Win32 file-name rules: no `<>:"/\|?*` and no control characters.
const windowsInvalid = /[<>:"/\\|?*\u0000-\u001f]/u;
const driveRoot = /^[A-Za-z]:\\/u;
const uncRoot = /^\\\\([^\\/]+)\\([^\\/]+)(\\|$)/u;

/** Whether `name` is a valid file name under the platform's rules. */
export function validName(name: string, windows: boolean): boolean {
  if (name === '' || name === '.' || name === '..' || name.includes('\0')) return false;
  if (!windows) return !name.includes('/');
  if (windowsInvalid.test(name) || name.endsWith('.') || name.endsWith(' ')) return false;
  // `NUL.txt` and `con ` name the device too: compare the part before the first dot, without trailing spaces.
  const stem = name.split('.')[0] ?? '';
  return !reservedDevice.test(stem.trimEnd().toLowerCase());
}

/** Parses a canonical absolute local path, or returns undefined. */
export function parseLocalPath(value: unknown, platform: PathPlatform): LocalPath | undefined {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) return undefined;
  let root: string;
  if (!platform.windows) {
    if (!value.startsWith('/')) return undefined;
    root = '/';
  } else {
    if (value.includes('/')) return undefined;
    const unc = uncRoot.exec(value);
    if (driveRoot.test(value)) {
      root = value.slice(0, 3);
    } else if (unc !== null) {
      const [, server = '', share = ''] = unc;
      // `\\?\` and `\\.\` are device namespaces, never a server.
      if (server === '?' || server === '.' || !validName(server, true) || !validName(share, true)) return undefined;
      root = '\\\\' + server + '\\' + share + '\\';
      // `\\server\share` without a trailing separator is the share root itself.
      if (value.length === root.length - 1) return Object.freeze({ root, segments: Object.freeze([]) });
    } else {
      return undefined;
    }
  }
  const rest = value.slice(root.length);
  if (rest === '') return Object.freeze({ root, segments: Object.freeze([]) });
  const segments = rest.split(platform.windows ? '\\' : '/');
  if (!segments.every((segment) => validName(segment, platform.windows))) return undefined;
  return Object.freeze({ root, segments: Object.freeze(segments) });
}

/** The path text of a parsed path. */
export const formatPath = (path: LocalPath, platform: PathPlatform): string => path.root + path.segments.join(platform.windows ? '\\' : '/');

/** True when `candidate` equals `root` or extends it by at least one name,
 * comparing the root and each name exactly (A.8). */
export function within(candidate: LocalPath, root: LocalPath): boolean {
  return candidate.root === root.root && candidate.segments.length >= root.segments.length
    && root.segments.every((segment, index) => candidate.segments.at(index) === segment);
}

/** The maximum number of configured roots (A.1). */
export const maxRoots = 16;

/**
 * The `FILESTOR_MCP_ROOTS` grammar (A.1): the value split on the platform
 * delimiter, at most 16 items, no empty or duplicate item, each a canonical
 * absolute path that is not a filesystem root. Returns the frozen paths, or
 * undefined when the value is invalid. Existence and real paths are checked
 * at startup by the infrastructure module.
 */
export function rootList(value: string, platform: PathPlatform): readonly string[] | undefined {
  const items = value.split(platform.delimiter);
  if (items.length > maxRoots || new Set(items).size !== items.length) return undefined;
  for (const item of items) {
    const parsed = parseLocalPath(item, platform);
    if (parsed === undefined || parsed.segments.length === 0) return undefined;
  }
  return Object.freeze(items);
}
