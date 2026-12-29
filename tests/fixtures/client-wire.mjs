import assert from 'node:assert/strict';
import { catalog, config, errors, origin, prepareInput, transport } from './client-modules.mjs';

// Offline wire helpers for the typed-client transport tests: injected fetch
// fakes, bodies that count reads and cancellations, and pending-timer checks.
export const secret = 'synthetic-SECRET-do-not-reflect';
export const encoder = new TextEncoder();

/** A body stream that records pulls and cancellations. With `stall`, the
 * stream waits forever after its chunks until `signal` aborts it. */
export function trackedBody(chunks = [], { error, stall, signal } = {}) {
  const tracker = { pulls: 0, cancels: 0 };
  const queue = chunks.map((chunk) => typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
  tracker.stream = new ReadableStream({
    start(controller) {
      signal?.addEventListener('abort', () => { try { controller.error(signal.reason); } catch { /* closed */ } }, { once: true });
    },
    pull(controller) {
      tracker.pulls += 1;
      if (queue.length) { controller.enqueue(queue.shift()); return undefined; }
      if (error) { controller.error(error); return undefined; }
      if (stall) return new Promise(() => {});
      controller.close();
      return undefined;
    },
    cancel() { tracker.cancels += 1; },
  }, { highWaterMark: 0 });
  return tracker;
}

/** Reads a streamed multipart request body (typed-client.md section 5.7)
 * inside an injected fetch, before it answers: the client releases the
 * encoder when the attempt ends, so the body cannot be read afterwards.
 * Returns the exact bytes and the fields parsed by the runtime's own
 * multipart parser. */
export async function readMultipart(url, init) {
  const wire = Buffer.from(await new Request(url, init).arrayBuffer());
  const form = await new Response(wire, { headers: { 'content-type': init.headers.get('content-type') } }).formData();
  return { wire, form };
}

/** A fetch fake that records each call and answers with `respond(url, init, calls)`.
 * A streamed multipart body is read first and recorded as the call's `wire`
 * bytes and parsed `form`. */
export function fakeFetch(respond) {
  const calls = [];
  const fetch = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    if (init.body instanceof ReadableStream) Object.assign(call, await readMultipart(url, init));
    return respond(url, init, calls);
  };
  return { fetch, calls };
}

export const json = (status, value, headers = {}) => new Response(typeof value === 'string' ? value : JSON.stringify(value),
  { status, headers: { 'content-type': 'application/json', ...headers } });

export function settings(fetch, extra = {}) {
  return config.clientSettings({ baseUrl: origin, auth: { mode: 'none' }, fetch, ...extra });
}

/** Runs the internal transport seam with real catalog metadata. */
export function send(id, input, fetch, { options = {}, extra = {} } = {}) {
  return transport.send(settings(fetch, extra), id, catalog[id], prepareInput(id, input), options);
}

export const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;

/** Asserts a rejection's class and code, that its JSON carries none of the
 * given sensitive strings, and that no attempt timer is left pending. */
export async function rejection(promise, Class, code, { leaks = [], baseline } = {}) {
  let caught;
  try { await promise; } catch (error) { caught = error; }
  assert(caught instanceof Class, `expected ${Class.name}, got ${caught?.constructor?.name}: ${caught?.message}`);
  if (code) assert.equal(caught.code, code);
  assert(caught instanceof errors.FilestorError);
  assert(!Object.hasOwn(caught, 'cause'));
  const text = JSON.stringify(caught) + caught.message;
  for (const leak of [secret, ...leaks]) assert(!text.includes(leak), `error must not contain ${leak}`);
  if (baseline !== undefined) assert.equal(timers(), baseline, 'no attempt timer may outlive its attempt');
  return caught;
}

export async function bytes(stream) {
  return Buffer.from(await new Response(stream).arrayBuffer());
}
