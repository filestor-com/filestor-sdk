/**
 * The POSIX secure one-time capture sink for `filestor call --capture`
 * (docs/design/cli-execution.md section 6 and A.6). This is the only CLI
 * module that creates a file. The composition root wires it only on macOS
 * and Linux and passes the current user ID; on Windows it is never used
 * (section 6.5).
 *
 * Preflight (section 6.2), with `lstat` throughout so no symlink is
 * followed:
 *
 * - every ancestor of the configured canonical absolute path, from `/`
 *   down, is a real directory owned by root or the current user and not
 *   writable by group or others, so no other non-root user can rename,
 *   replace or redirect a component between the check and the creation (a
 *   world-writable ancestor such as `/tmp` is refused, sticky bit or not);
 * - the directory itself is a real directory owned by the current user,
 *   with owner write and search permission and no group or other bits, and
 *   its `realpath` equals the configured path.
 *
 * Reservation: a new file with a 128-bit random hex name and a `.json`
 * suffix is created with `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` and mode
 * 0600. The open handle is verified with `fstat` (a regular file with one
 * link, owned by the user, mode 0600, on the directory's device), and the
 * directory's device and inode are re-checked against the preflight. Any
 * failure removes the created file.
 *
 * Commit (section 6.3): the text is written through the handle, flushed
 * with `fsync` and the handle closed; the directory is then synced on a
 * best-effort basis. A write, flush or close failure removes the partial
 * file (best effort) and reports failure. Discard closes and removes the
 * reserved file. Results carry fixed check names only, never a path or
 * error detail; the caller reports at most the file name.
 */
import { constants } from 'node:fs';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import type { CaptureInspection, CaptureReservation, CaptureReserve } from '../run.js';

type Handle = Awaited<ReturnType<typeof open>>;

interface Identity {
  readonly dev: number;
  readonly ino: number;
}

type Checked = { readonly ok: true; readonly identity: Identity } | { readonly ok: false; readonly check: string };

const refuse = (check: string): { readonly ok: false; readonly check: string } => ({ ok: false, check });

/** The path components of a canonical absolute POSIX path, or undefined. */
function components(directory: string): readonly string[] | undefined {
  if (!isAbsolute(directory) || !directory.startsWith('/') || directory.includes('\0')) return undefined;
  if (directory === '/') return [];
  const parts = directory.slice(1).split('/');
  return parts.every((part) => part !== '' && part !== '.' && part !== '..') ? parts : undefined;
}

/** The directory and ancestor-chain checks; returns the directory identity. */
async function inspect(directory: string, uid: number): Promise<Checked> {
  const parts = components(directory);
  if (parts === undefined) return refuse('path');
  const chain = ['/'];
  let prefix = '';
  for (const part of parts.slice(0, -1)) {
    prefix += '/' + part;
    chain.push(prefix);
  }
  try {
    for (const ancestor of chain) {
      const info = await lstat(ancestor);
      if (info.isSymbolicLink() || !info.isDirectory()) return refuse('ancestor-type');
      if (info.uid !== 0 && info.uid !== uid) return refuse('ancestor-owner');
      if ((info.mode & 0o022) !== 0) return refuse('ancestor-mode');
    }
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) return refuse('type');
    if (info.uid !== uid) return refuse('owner');
    if ((info.mode & 0o077) !== 0 || (info.mode & 0o300) !== 0o300) return refuse('mode');
    if (await realpath(directory) !== directory) return refuse('realpath');
    return { ok: true, identity: { dev: info.dev, ino: info.ino } };
  } catch {
    return refuse('unavailable');
  }
}

/** The non-mutating preflight `operations check` runs: no file is created. */
export async function inspectCaptureDirectory(directory: string, uid: number): Promise<CaptureInspection> {
  const checked = await inspect(directory, uid);
  return checked.ok ? { ok: true } : checked;
}

/** Best-effort directory sync, so the new entry reaches stable storage where
 * the filesystem supports a directory `fsync`. */
async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | constants.O_NOFOLLOW);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Some filesystems refuse a directory fsync; the file itself is synced.
  }
}

function reservation(directory: string, file: string, handle: Handle): CaptureReservation {
  const path = join(directory, file);
  let active = true;
  let removed = false;
  const close = async (): Promise<void> => {
    if (!active) return;
    active = false;
    try {
      await handle.close();
    } catch {
      // The descriptor is released on exit either way.
    }
  };
  const remove = async (): Promise<void> => {
    await close();
    if (removed) return;
    removed = true;
    try {
      await unlink(path);
    } catch {
      // Best effort: no detail is reported.
    }
  };
  const commit = async (text: string): Promise<boolean> => {
    if (!active) return false;
    try {
      const bytes = new TextEncoder().encode(text);
      let offset = 0;
      while (offset < bytes.byteLength) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset, null);
        if (bytesWritten <= 0) throw new Error('Short write');
        offset += bytesWritten;
      }
      await handle.sync();
      active = false;
      await handle.close();
    } catch {
      await remove();
      return false;
    }
    await syncDirectory(directory);
    return true;
  };
  return { file, commit, discard: remove };
}

/** The full preflight and an exclusive, verified file reservation. */
export async function reserveCaptureFile(directory: string, uid: number): Promise<CaptureReserve> {
  const checked = await inspect(directory, uid);
  if (!checked.ok) return checked;
  const file = randomBytes(16).toString('hex') + '.json';
  let handle: Handle;
  try {
    handle = await open(join(directory, file), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  } catch {
    return refuse('create');
  }
  const reserved = reservation(directory, file, handle);
  let failed: string | undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== uid || (info.mode & 0o777) !== 0o600 || info.dev !== checked.identity.dev) {
      failed = 'verify';
    } else {
      const after = await lstat(directory);
      if (after.isSymbolicLink() || !after.isDirectory() || after.dev !== checked.identity.dev || after.ino !== checked.identity.ino) failed = 'identity';
    }
  } catch {
    failed = 'verify';
  }
  if (failed === undefined) return { ok: true, reservation: reserved };
  await reserved.discard();
  return refuse(failed);
}
