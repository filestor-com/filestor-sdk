/**
 * The skill installer's filesystem port (docs/design/board-skill.md section
 * 3). The only CLI module that writes or removes a skill file. The
 * composition root creates it with the URL of the packaged workflow source.
 *
 * - **No symlink is followed into or out of the skill directory.** The skill
 *   directory and each managed file are checked with `lstat`; a symlink, or
 *   anything that is not a real directory or regular file, is refused. Files
 *   are opened with `O_NOFOLLOW` where the platform has it. The parents of
 *   the skill directory (`.claude/skills`, `.agents/skills`) are created if
 *   missing. `confined` checks them with `lstat` for a project install, which
 *   must stay inside the checkout (issue #179); personal parents are the
 *   user's own configuration and may be symlinks.
 * - **Bound to the inspected directory.** `inspect` reports the directory's
 *   device and inode as an opaque identity. Every write and removal
 *   re-checks it with `lstat` immediately before its commit point (the
 *   rename or unlink) and refuses a directory that has since been replaced,
 *   for example by a symlink. A removal also re-reads the file and deletes
 *   it only while its SHA-256 is still the one inspected. Node has no
 *   `unlinkat`/`renameat`, so the remaining window is the few system calls
 *   between that last check and the commit.
 * - **Atomic replace**, as the download helpers publish a file: an
 *   owner-writable temporary file with a random name is created exclusively
 *   in the skill directory, written, synced and closed, then renamed over the
 *   target. Every failure removes the temporary file. The directory is
 *   synced on a best-effort basis.
 * - **Bounded reads.** A managed file larger than 1 MiB is treated as not
 *   ours (`other`).
 * - Results are booleans and fixed states; no error, path or content of
 *   another file is reported.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rmdir, unlink } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { SkillDirectoryState, SkillFilePort, SkillFileState } from '../install.js';

const maxFileBytes = 1024 * 1024;
const noFollow = constants.O_NOFOLLOW ?? 0;

const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The code of a filesystem error, read as data. */
function code(error: unknown): unknown {
  return error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
}

/** One managed file, read without following a symlink. */
async function readManaged(path: string): Promise<SkillFileState> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    return code(error) === 'ENOENT' ? { kind: 'absent' } : { kind: 'other' };
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > maxFileBytes) return { kind: 'other' };
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | noFollow);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maxFileBytes || opened.ino !== info.ino) return { kind: 'other' };
    return { kind: 'file', text: await handle.readFile('utf8') };
  } catch {
    return { kind: 'other' };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** The directory's device and inode, or undefined unless it is a real directory (never a symlink). */
async function identityOf(directory: string): Promise<string | undefined> {
  try {
    const info = await lstat(directory, { bigint: true });
    return !info.isSymbolicLink() && info.isDirectory() ? `${info.dev}:${info.ino}` : undefined;
  } catch {
    return undefined;
  }
}

/** The skill directory and its managed files. */
async function inspect(directory: string, names: readonly string[]): Promise<SkillDirectoryState> {
  let info;
  try {
    info = await lstat(directory);
  } catch (error) {
    return code(error) === 'ENOENT' ? { kind: 'absent' } : { kind: 'refused' };
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return { kind: 'refused' };
  const identity = await identityOf(directory);
  if (identity === undefined) return { kind: 'refused' };
  const files = new Map<string, SkillFileState>();
  for (const name of names) files.set(name, await readManaged(join(directory, name)));
  // A directory replaced while its files were read is refused rather than described.
  if (await identityOf(directory) !== identity) return { kind: 'refused' };
  return { kind: 'directory', identity, files };
}

/** True unless an existing parent, walked down from `base`, is a symlink or not a directory. */
async function confined(base: string, parents: readonly string[]): Promise<boolean> {
  let current = base;
  for (const segment of parents) {
    current = join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return false;
    } catch (error) {
      // An absent parent, and everything beneath it, is created by a write as a real directory.
      return code(error) === 'ENOENT';
    }
  }
  return true;
}

/**
 * The identity of the skill directory to write into: the expected one, which must still be in place, or, when none is
 * expected, a directory this call creates (an existing one was not inspected, so it is refused).
 */
async function ensureDirectory(directory: string, expected: string | undefined): Promise<string | undefined> {
  if (expected !== undefined) return await identityOf(directory) === expected ? expected : undefined;
  try {
    await mkdir(dirname(directory), { recursive: true });
    await mkdir(directory);
  } catch {
    return undefined;
  }
  return identityOf(directory);
}

/** Writes one file atomically: an exclusive temporary file, then rename, both inside the bound directory. */
async function write(directory: string, expected: string | undefined, name: string, text: string): Promise<string | undefined> {
  const identity = await ensureDirectory(directory, expected);
  if (identity === undefined) return undefined;
  const target = join(directory, name);
  try {
    const existing = await lstat(target);
    if (existing.isSymbolicLink() || !existing.isFile()) return undefined;
  } catch (error) {
    if (code(error) !== 'ENOENT') return undefined;
  }
  const temporary = join(directory, '.filestor-skill-' + randomBytes(16).toString('hex') + '.tmp');
  let handle;
  let created = false;
  try {
    handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o644);
    created = true;
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (await identityOf(directory) !== identity) throw new Error('directory replaced');
    await rename(temporary, target);
    created = false;
  } catch {
    await handle?.close().catch(() => undefined);
    if (created) await unlink(temporary).catch(() => undefined);
    return undefined;
  }
  // Best effort: the rename is the commit point.
  let directoryHandle;
  try {
    directoryHandle = await open(directory, 'r');
    await directoryHandle.sync();
  } catch {
    // Some platforms cannot sync a directory.
  } finally {
    await directoryHandle?.close().catch(() => undefined);
  }
  return identity;
}

/**
 * Removes one managed regular file from the bound directory, only while it still holds the inspected bytes; never
 * follows a symlink.
 */
async function remove(directory: string, identity: string, name: string, sha256: string): Promise<boolean> {
  if (await identityOf(directory) !== identity) return false;
  const target = join(directory, name);
  const current = await readManaged(target);
  if (current.kind === 'absent') return true;
  if (current.kind !== 'file' || digest(current.text) !== sha256) return false;
  try {
    if (await identityOf(directory) !== identity) return false;
    await unlink(target);
    return true;
  } catch (error) {
    return code(error) === 'ENOENT';
  }
}

/** Removes the bound skill directory only if it is empty. */
async function removeDirectory(directory: string, identity: string): Promise<boolean> {
  try {
    if (await identityOf(directory) !== identity) return false;
    await rmdir(directory);
    return true;
  } catch {
    return false;
  }
}

/** The port over the packaged source at `source`, a file URL the root computed. */
export function createSkillFiles(source: URL): SkillFilePort {
  return {
    readSource: async () => {
      try {
        return await readFile(source, 'utf8');
      } catch {
        return undefined;
      }
    },
    join: (base: string, ...segments: string[]) => join(base, ...segments),
    inspect, confined, digest, write, remove, removeDirectory,
  };
}
