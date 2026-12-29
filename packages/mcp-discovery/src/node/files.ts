/**
 * The file tools' infrastructure (docs/design/mcp-execution.md sections 11
 * and 13, decisions D13 and D14, Appendix A.6, A.8 and the Appendix B "#59
 * round 4" finding): operator-root resolution, real-path containment and
 * the `@filestor/sdk/node` helper calls. It adds no transfer logic: the
 * helpers own the upload identity checks and the atomic no-replace
 * download commit.
 *
 * - **Roots.** Each configured root is resolved once, at startup, with the
 *   native real-path call and must be an existing directory other than a
 *   filesystem root; otherwise the server does not start.
 * - **Containment.** A local path must be canonical and absolute
 *   (`paths.ts`). The upload source's real path, and the download
 *   destination parent's real path, must equal a root's real path or extend
 *   it, compared segment by segment exactly: `fs.realpath.native` returns
 *   each component's on-disk spelling, and case is never folded (A.8). The
 *   download's final name must not exist, as a file, a symbolic link or
 *   anything else. The canonical real path, not the model's string, goes to
 *   the helper. A process that can rename directories inside a root
 *   concurrently is inside the trust boundary (section 11.3).
 * - **Transfers.** Upload: `uploadFile` without `overwrite` (the helper
 *   sends `exclusive: true`), with the 1 GiB byte bound. Download:
 *   `downloadToFile` without `overwrite`, with the byte bound and `inline=1`
 *   (the helper's own), under the MCP-owned transfer deadline: the client's
 *   deadline ends when headers arrive, so a deadline signal combined with
 *   the request signal bounds the body (A.6). The upload's client deadline
 *   covers sending the body, so the upload passes the same fixed bound as
 *   its per-call `timeoutMs`.
 * - **Value-free.** The Node error objects, which carry paths, are dropped:
 *   the real-path wrapper reports failure as undefined, and only an
 *   `lstat` error's `code` is read.
 *
 * Only `realpath` (for `realpath.native`, which `node:fs/promises` lacks)
 * comes from `node:fs`, through the one bounded Promise wrapper below.
 */
import { realpath } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { delimiter, sep } from 'node:path';
import { downloadToFile, uploadFile } from '@filestor/sdk/node';
import type { DownloadToFileOptions, UploadFileInput } from '@filestor/sdk/node';
import type { CallClient, CallOptionsShape, ContainmentCode, DownloadRequest, FileOutcome, FilePort, UploadRequest } from '../execute.js';
import { formatPath, parseLocalPath, within } from '../paths.js';
import type { LocalPath, PathPlatform } from '../paths.js';

/** The platform's path rules, from `node:path` (never `process.platform`). */
export const localPlatform: PathPlatform = Object.freeze({ windows: sep === '\\', delimiter });

/** The fixed file-tool bounds (A.6, A.8). */
export const transferLimits = Object.freeze({
  /** Bytes per upload source or download body. */
  maxBytes: 1024 * 1024 * 1024,
  /** The MCP-owned transfer deadline, in milliseconds (15 minutes). */
  deadlineMs: 15 * 60 * 1000,
});

/**
 * The bounded wrapper around the callback-only native real-path call: one
 * call, settled exactly once with the real path or undefined. The Node
 * error, which carries the path, is dropped, and a synchronous throw is a
 * failure too.
 */
const realPath = (target: string): Promise<string | undefined> => new Promise((resolve) => {
  try {
    realpath.native(target, (error, resolved) => resolve(error === null ? resolved : undefined));
  } catch {
    resolve(undefined);
  }
});

/** The entry kinds an `lstat` result is classified by. */
export interface EntryStats {
  isFile(): boolean;
  isDirectory(): boolean;
}

/** The primitives of the file tools. The composition root's tools always use
 * the real ones; the internal seam exists so tests can inject real-path
 * results (case-preserving or case-sensitive file systems), `lstat` results
 * and helper outcomes. */
export interface FilePrimitives {
  readonly realPath: (target: string) => Promise<string | undefined>;
  readonly lstat: (target: string) => Promise<EntryStats>;
  readonly uploadFile: (client: never, input: UploadFileInput, options: CallOptionsShape & { readonly timeoutMs: number }) => Promise<unknown>;
  readonly downloadToFile: (client: never, input: { readonly path: string }, destination: string, options: DownloadToFileOptions) => Promise<unknown>;
}

// The real primitives themselves, with no other wrapper (the boundary
// checker admits only this shape).
export const filePrimitives: FilePrimitives = Object.freeze({ realPath, lstat, uploadFile, downloadToFile });

const record = (value: unknown): value is Readonly<Record<string, unknown>> => value !== null && typeof value === 'object';
/** An error's own `code` data field, or undefined; nothing else is read. */
const codeOf = (error: unknown): unknown => (record(error) ? error.code : undefined);

/** The parsed real path of `target`, or undefined. */
async function resolvedPath(primitives: FilePrimitives, platform: PathPlatform, target: string): Promise<LocalPath | undefined> {
  const real = await primitives.realPath(target);
  return real === undefined ? undefined : parseLocalPath(real, platform);
}

/**
 * Resolves the configured roots once: each real path must parse as a
 * canonical absolute path, must not be a filesystem root and must be a
 * directory. Returns the frozen real roots, or null when any root fails, so
 * the server does not start.
 */
export async function resolveRoots(primitives: FilePrimitives, platform: PathPlatform, roots: readonly string[])
  : Promise<readonly LocalPath[] | null> {
  const resolved: LocalPath[] = [];
  for (const root of roots) {
    const real = await resolvedPath(primitives, platform, root);
    if (real === undefined || real.segments.length === 0) return null;
    try {
      if (!(await primitives.lstat(formatPath(real, platform))).isDirectory()) return null;
    } catch {
      return null;
    }
    resolved.push(real);
  }
  return Object.freeze(resolved);
}

type Contained = { readonly ok: true; readonly path: string } | { readonly ok: false; readonly code: ContainmentCode };
const refuse = (code: ContainmentCode): Contained => ({ ok: false, code });
const inside = (candidate: LocalPath, roots: readonly LocalPath[]): boolean => roots.some((root) => within(candidate, root));

/** The upload source: its real path, after every symbolic link, inside a root. */
export async function containedSource(primitives: FilePrimitives, platform: PathPlatform, roots: readonly LocalPath[], localPath: string)
  : Promise<Contained> {
  if (parseLocalPath(localPath, platform) === undefined) return refuse('PATH_INVALID');
  const real = await resolvedPath(primitives, platform, localPath);
  if (real === undefined) return refuse('PATH_INVALID');
  if (!inside(real, roots)) return refuse('PATH_OUTSIDE_ROOTS');
  return { ok: true, path: formatPath(real, platform) };
}

/** The download destination: its parent's real path inside a root, and a
 * final name that does not exist in any form. */
export async function containedDestination(primitives: FilePrimitives, platform: PathPlatform, roots: readonly LocalPath[], localPath: string)
  : Promise<Contained> {
  const parsed = parseLocalPath(localPath, platform);
  const name = parsed?.segments.at(-1);
  if (parsed === undefined || name === undefined) return refuse('PATH_INVALID');
  const parent = await resolvedPath(primitives, platform, formatPath({ root: parsed.root, segments: parsed.segments.slice(0, -1) }, platform));
  if (parent === undefined) return refuse('PATH_INVALID');
  if (!inside(parent, roots)) return refuse('PATH_OUTSIDE_ROOTS');
  const destination = formatPath({ root: parent.root, segments: [...parent.segments, name] }, platform);
  try {
    // The helper's own classification: a regular file exists; anything else is invalid.
    return refuse((await primitives.lstat(destination)).isFile() ? 'DESTINATION_EXISTS' : 'DESTINATION_INVALID');
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') return refuse('PATH_INVALID');
  }
  return { ok: true, path: destination };
}

/**
 * The file port over the given primitives, platform, resolved roots and
 * deadline (the internal seam). The client is the one the composition root
 * created; the helpers reach the server only through it.
 */
export function fileToolsWith(primitives: FilePrimitives, platform: PathPlatform, roots: readonly LocalPath[], deadlineMs: number, client: CallClient)
  : FilePort {
  const upload = async (request: UploadRequest, options: CallOptionsShape): Promise<FileOutcome> => {
    const source = await containedSource(primitives, platform, roots, request.localPath);
    if (!source.ok) return { kind: 'refused', code: source.code };
    const input: UploadFileInput = { sourcePath: source.path, targetDir: request.targetDir, maxBytes: transferLimits.maxBytes,
      ...(request.filename === undefined ? {} : { filename: request.filename }) };
    // Never `overwrite`: the helper sends `exclusive: true`, so a collision is the server's 409.
    const result = await primitives.uploadFile(client as never, input, { signal: options.signal, retry: false, timeoutMs: deadlineMs });
    return { kind: 'done', result };
  };
  const download = async (request: DownloadRequest, options: CallOptionsShape): Promise<FileOutcome> => {
    const destination = await containedDestination(primitives, platform, roots, request.localPath);
    if (!destination.ok) return { kind: 'refused', code: destination.code };
    const deadline = AbortSignal.timeout(deadlineMs);
    const signal = AbortSignal.any([options.signal, deadline]);
    try {
      // Never `overwrite`: the helper commits with its atomic no-replace link.
      const result = await primitives.downloadToFile(client as never, { path: request.path }, destination.path,
        { signal, retry: options.retry, maxBytes: transferLimits.maxBytes });
      return { kind: 'done', result };
    } catch (error) {
      // The deadline, not the request, aborted the transfer: the helper has discarded the reservation.
      if (deadline.aborted && !options.signal.aborted && codeOf(error) === 'ABORTED') {
        return { kind: 'timeout', performed: record(error) && error.performed === true };
      }
      throw error;
    }
  };
  return Object.freeze({ upload, download });
}

/**
 * Creates the file port for the composition root: resolves the configured
 * roots once with the real primitives and the platform's rules. Returns null
 * when a root is not an existing directory, or resolves to a filesystem
 * root, so the server refuses to start.
 */
export async function createFileTools(client: CallClient, roots: readonly string[]): Promise<FilePort | null> {
  const resolved = await resolveRoots(filePrimitives, localPlatform, roots);
  return resolved === null ? null : fileToolsWith(filePrimitives, localPlatform, resolved, transferLimits.deadlineMs, client);
}
