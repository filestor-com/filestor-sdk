/**
 * The user API token provider call (docs/design/typed-client.md section 15,
 * decisions T2–T4). The transport calls `providerToken` once per attempt of
 * an operation whose `apiToken` entry has `credentials:"api-token"`, after the
 * gate, validation and preparation and before `fetch`.
 *
 * The provider is operator-owned trusted code captured once by `createClient`
 * and called as a plain function, with no receiver. It may return a string or
 * a promise. The result is raced against the attempt's signal (the caller's
 * signal plus the attempt deadline): if the signal fires first the outcome is
 * `aborted`, and a later settlement, including a rejection, is absorbed.
 *
 * A throw, a rejection, a non-string or a value outside the server's exact
 * `fst_pat_v1_` grammar is the value-free `TOKEN_PROVIDER_FAILED`. Neither the
 * provider's error nor the returned value is kept, compared beyond the
 * grammar or reported.
 */
import { FilestorConfigError } from './errors.js';

/** The provider function captured from `auth.token.getToken`. */
export type TokenProvider = (context: { readonly origin: string; readonly signal: AbortSignal }) => unknown;

/** The userApiToken grammar: the server parser's exact token form
 * (filestor-web 7a20ca4, middleware/api-token-credentials.ts:37-41). */
const tokenGrammar = /^fst_pat_v1_[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;

/** A settled provider result, or the attempt signal firing first. */
type Settled = { readonly kind: 'value'; readonly value: unknown } | { readonly kind: 'failed' } | { readonly kind: 'aborted' };

/**
 * Waits for `pending` or for `signal` to abort, whichever comes first, and
 * never rejects. The abort listener is removed once the value settles. A
 * settlement after the abort is ignored, and a late rejection is absorbed.
 * `signal` is a signal the transport created or derived, never the caller's
 * own object.
 */
function settle(pending: unknown, signal: AbortSignal): Promise<Settled> {
  return new Promise<Settled>((resolve) => {
    if (signal.aborted) {
      resolve({ kind: 'aborted' });
      return;
    }
    const abort = (): void => {
      resolve({ kind: 'aborted' });
    };
    signal.addEventListener('abort', abort, { once: true });
    const observe = async (): Promise<void> => {
      let outcome: Settled;
      try {
        outcome = { kind: 'value', value: await pending };
      } catch {
        outcome = { kind: 'failed' };
      }
      signal.removeEventListener('abort', abort);
      resolve(outcome);
    };
    void observe();
  });
}

/** The bearer token for one attempt, or `undefined` when the attempt signal
 * fired first (the transport then reports the timeout or abort). */
export async function providerToken(provider: TokenProvider, origin: string, signal: AbortSignal, operationId: string): Promise<string | undefined> {
  let returned: unknown;
  try {
    returned = provider(Object.freeze({ origin, signal }));
  } catch {
    throw new FilestorConfigError('TOKEN_PROVIDER_FAILED', operationId);
  }
  const settled = typeof returned === 'string' ? { kind: 'value', value: returned } as const : await settle(returned, signal);
  if (settled.kind === 'aborted') return undefined;
  if (settled.kind === 'failed' || typeof settled.value !== 'string' || !tokenGrammar.test(settled.value)) {
    throw new FilestorConfigError('TOKEN_PROVIDER_FAILED', operationId);
  }
  return settled.value;
}

/** One handle owns one token. Only validated, non-aborted resolution is retained. */
export function pinnedTokenProvider(provider: TokenProvider, operationId: string): TokenProvider {
  let pinned: string | undefined;
  return async ({ origin, signal }) => {
    if (pinned !== undefined) return pinned;
    const value = await providerToken(provider, origin, signal, operationId);
    if (value !== undefined && !signal.aborted) pinned = value;
    return value;
  };
}
