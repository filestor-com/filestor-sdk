/**
 * Bounded input readers for `filestor call --input @<file>` and
 * `--input -` (docs/design/cli-execution.md section 2.3 and A.2). This is
 * the only CLI module that reads user files, and it reads stdin only from the
 * handle the composition root passes for `--input -`.
 *
 * - A file is opened read-only and non-blocking (so a FIFO cannot hang the
 *   open), checked with `fstat` to be a regular file within the byte bound,
 *   then read in bounded chunks until EOF, refusing growth past the bound.
 * - Stdin is refused when it is a terminal (the CLI never prompts), and is
 *   counted while reading. Exceeding the bound or a signal destroys it.
 * - Bytes must be strict UTF-8 with no byte-order mark.
 *
 * Results are fixed codes: no path, byte or error detail is returned.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { InputRead } from '../run.js';

/** The stdin handle, as passed by the composition root. */
export interface InputStream {
  readonly isTTY?: boolean | undefined;
  on(event: 'data', listener: (chunk: unknown) => void): unknown;
  on(event: 'end' | 'error', listener: () => void): unknown;
  off(event: 'data', listener: (chunk: unknown) => void): unknown;
  off(event: 'end' | 'error', listener: () => void): unknown;
  destroy(): unknown;
}

const unavailable: InputRead = { ok: false, code: 'INPUT_UNAVAILABLE' };
const tooLarge: InputRead = { ok: false, code: 'INPUT_TOO_LARGE' };
const encoding: InputRead = { ok: false, code: 'INPUT_ENCODING' };
const aborted: InputRead = { ok: false, code: 'ABORTED' };
const chunkBytes = 64 * 1024;

function decode(chunks: readonly Uint8Array[], total: number): InputRead {
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    // ignoreBOM keeps a leading byte-order mark in the text, so it is refused below.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return encoding;
  }
  return text.startsWith('﻿') ? encoding : { ok: true, text };
}

/** Reads one regular file of at most `maxBytes`. */
export async function readInputFile(path: string, maxBytes: number, signal: AbortSignal): Promise<InputRead> {
  if (signal.aborted) return aborted;
  let handle;
  try {
    // O_NONBLOCK is absent on Windows, where opening never waits for a writer.
    handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    return unavailable;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return unavailable;
    if (info.size > maxBytes) return tooLarge;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      if (signal.aborted) return aborted;
      const buffer = new Uint8Array(chunkBytes);
      const { bytesRead } = await handle.read(buffer, 0, chunkBytes, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return tooLarge;
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return decode(chunks, total);
  } catch {
    return unavailable;
  } finally {
    try {
      await handle.close();
    } catch {
      // The descriptor is released on exit either way; no detail is reported.
    }
  }
}

/** Reads stdin to EOF, at most `maxBytes`. */
export function readInputStream(stream: InputStream, maxBytes: number, signal: AbortSignal): Promise<InputRead> {
  return new Promise((resolve) => {
    // An interrupt before the read is ABORTED, as for a file, even on a terminal.
    if (signal.aborted) {
      resolve(aborted);
      return;
    }
    if (stream.isTTY === true) {
      resolve(unavailable);
      return;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: InputRead, destroy: boolean): void => {
      if (settled) return;
      settled = true;
      stream.off('data', onData);
      stream.off('end', onEnd);
      signal.removeEventListener('abort', onAbort);
      if (destroy) stream.destroy();
      resolve(result);
    };
    const onData = (chunk: unknown): void => {
      if (!(chunk instanceof Uint8Array)) {
        finish(unavailable, true);
        return;
      }
      total += chunk.byteLength;
      if (total > maxBytes) finish(tooLarge, true);
      else chunks.push(chunk);
    };
    const onEnd = (): void => finish(decode(chunks, total), false);
    // A late stream error after settlement stays handled.
    const onError = (): void => finish(unavailable, true);
    const onAbort = (): void => finish(aborted, true);
    stream.on('error', onError);
    stream.on('data', onData);
    stream.on('end', onEnd);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}
