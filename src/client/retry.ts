/**
 * Opt-in retry (docs/design/typed-client.md sections 2.5, 7.3 and 9):
 * `Retry-After` parsing, which failures are retryable, full-jitter backoff
 * and the abortable sleep. The transport owns the attempt loop and only
 * consults this module for an operation whose `x-filestor-retry-safe` is
 * true; a non-retry-safe operation is never replayed. Nothing here fetches,
 * attaches credentials, logs in or refreshes.
 */
import { FilestorHttpError, FilestorTimeoutError, FilestorTransportError } from './errors.js';
import type { RetrySettings } from './snapshot.js';

const deltaSeconds = /^[0-9]+$/;
// RFC 9110 section 5.6.7 HTTP-date forms. Only a value matching one of them
// is converted, so JavaScript-parseable non-HTTP values such as
// `2026-10-03` or an ISO timestamp are ignored.
const imfFixdate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), ([0-9]{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([0-9]{4}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) GMT$/;
const rfc850 = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), ([0-9]{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) GMT$/;
const asctime = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([0-9]{2}| [0-9]) ([0-9]{2}):([0-9]{2}):([0-9]{2}) ([0-9]{4})$/;
const months: readonly string[] = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Delta-seconds longer than this are clamped so milliseconds stay safe integers.
const maxDeltaDigits = 12;
const maxSafeMs = 9_007_199_254_740_991;
const yearMs = 31_556_952_000;
const fiftyYearsMs = 50 * yearMs;

interface DateFields {
  readonly day: number;
  readonly month: number;
  readonly year: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const pad = (value: number, width: number): string => `${value}`.padStart(width, '0');

function daysInMonth(month: number, year: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Milliseconds for calendar-valid fields, else undefined. The fields are
 * range-checked first, so `Date.parse` never normalizes an impossible date
 * such as 31 February into another day. */
function fieldsMs(fields: DateFields): number | undefined {
  const { day, month, year, hour, minute, second } = fields;
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(month, year) || hour > 23 || minute > 59 || second > 59) return undefined;
  const iso = `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}T${pad(hour, 2)}:${pad(minute, 2)}:${pad(second, 2)}Z`;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? at : undefined;
}

/** An HTTP-date in milliseconds, or undefined. A two-digit rfc850 year that
 * would fall more than 50 years in the future is the most recent past year
 * with those digits (RFC 9110 section 5.6.7). */
function httpDateMs(text: string, current: number): number | undefined {
  const monthOf = (name: string | undefined): number => months.indexOf(name ?? '') + 1;
  const imf = imfFixdate.exec(text);
  if (imf !== null) {
    return fieldsMs({ day: +(imf[1] ?? ''), month: monthOf(imf[2]), year: +(imf[3] ?? ''), hour: +(imf[4] ?? ''), minute: +(imf[5] ?? ''), second: +(imf[6] ?? '') });
  }
  const asc = asctime.exec(text);
  if (asc !== null) {
    return fieldsMs({ day: +(asc[2] ?? '').trim(), month: monthOf(asc[1]), year: +(asc[6] ?? ''), hour: +(asc[3] ?? ''), minute: +(asc[4] ?? ''), second: +(asc[5] ?? '') });
  }
  const old = rfc850.exec(text);
  if (old === null) return undefined;
  const elapsedYears = current / yearMs;
  const thisYear = Math.floor(elapsedYears) + 1970;
  const century = thisYear - (thisYear % 100);
  const fields = { day: +(old[1] ?? ''), month: monthOf(old[2]), year: century + +(old[3] ?? ''), hour: +(old[4] ?? ''), minute: +(old[5] ?? ''), second: +(old[6] ?? '') };
  const at = fieldsMs(fields);
  if (at === undefined || at <= current + fiftyYearsMs) return at;
  return fieldsMs({ ...fields, year: fields.year - 100 });
}

// Declared or `default` statuses that may be retried (section 9). 401, 402,
// 403 and 409, like every other status, never are.
const retryStatuses: readonly number[] = [408, 429, 502, 503, 504];

/** Milliseconds from a valid `Retry-After` value (delta-seconds or an
 * HTTP-date, a past date counting as zero), else null. */
export function retryAfterMs(value: string | null, now: () => number = systemNow): number | null {
  if (value === null) return null;
  const text = value.trim();
  if (deltaSeconds.test(text)) return text.length > maxDeltaDigits ? maxSafeMs : +text * 1000;
  const current = now();
  if (!Number.isFinite(current)) return null;
  const at = httpDateMs(text, current);
  if (at === undefined) return null;
  const delta = at - current;
  return delta > 0 ? Math.floor(delta) : 0;
}

/** The clock, randomness and sleep the attempt loop uses. The client always
 * uses `systemRetrySources`; tests inject fakes through the internal
 * transport seam. None of these is part of the public API. */
export interface RetrySources {
  /** A number in [0, 1); anything else counts as 0. */
  readonly random: () => number;
  /** Resolves after `ms`, or as soon as `signal` aborts. Never rejects. */
  readonly sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  /** The clock for an HTTP-date `Retry-After`. */
  readonly now: () => number;
}

function systemNow(): number {
  return Date.now();
}

function systemRandom(): number {
  return Math.random();
}

/**
 * Waits `ms`, or until `signal` aborts, then resolves; it never rejects, so
 * the caller's next pre-dispatch abort check reports the abort. The timer
 * is cleared on abort and the listener removed when the timer fires, so
 * neither outlives the sleep. `signal` is a signal the transport derived
 * with `AbortSignal.any`, never the caller's own object, so no caller hook
 * runs here.
 */
export function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal === undefined) {
      setTimeout(resolve, ms);
      return;
    }
    if (signal.aborted) {
      resolve();
      return;
    }
    const abort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export const systemRetrySources: RetrySources = Object.freeze({ random: systemRandom, sleep, now: systemNow });

/**
 * Whether a failed attempt may be retried (section 9): a network error with
 * no response (`unanswered`: fetch itself rejected), a timeout, or an HTTP
 * error with status 408, 429, 502, 503 or 504. A caller abort, a cookie-jar
 * failure, a protocol error, a network failure after a response arrived and
 * every other status are final.
 */
export function retryable(error: unknown, unanswered: boolean): boolean {
  if (error instanceof FilestorTimeoutError) return true;
  if (error instanceof FilestorTransportError) return unanswered && error.code === 'NETWORK';
  return error instanceof FilestorHttpError && error.serverCode !== 'AGENT_CONTEXT_UNAVAILABLE' && error.serverCode !== 'AGENT_CONTEXT_TOO_LARGE' && retryStatuses.includes(error.status);
}

/** A full-jitter delay: a uniform integer from 0 to
 * `min(maxDelayMs, baseDelayMs * 2^(retry - 1))` inclusive. */
export function backoffMs(policy: RetrySettings, retry: number, random: () => number): number {
  const grown = policy.baseDelayMs * 2 ** (retry - 1);
  const limit = policy.maxDelayMs;
  const ceiling = Math.min(limit, grown);
  const sample = random();
  const unit = typeof sample === 'number' && sample >= 0 && sample < 1 ? sample : 0;
  const scaled = unit * (ceiling + 1);
  const delay = Math.floor(scaled);
  return Math.min(ceiling, delay);
}

/**
 * The wait before the next attempt after attempt `attempt` (1-based) failed
 * with `error`, or null to stop and throw that error. A valid `Retry-After`
 * overrides the backoff; one larger than `maxRetryAfterMs` stops retrying.
 */
export function retryDelay(policy: RetrySettings, attempt: number, error: unknown, unanswered: boolean, random: () => number): number | null {
  if (attempt >= policy.maxAttempts || !retryable(error, unanswered)) return null;
  const after = error instanceof FilestorHttpError ? error.retryAfterMs : null;
  if (after !== null) return after > policy.maxRetryAfterMs ? null : after;
  return backoffMs(policy, attempt, random);
}
