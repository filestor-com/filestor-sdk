/**
 * Pure validation of the operator environment (docs/design/cli-execution.md
 * sections 3.1–3.3 and A.3). The composition root reads each listed variable
 * by its literal name and passes the values here before any I/O. No value is
 * ever returned in a diagnostic: an invalid environment is one fixed
 * `INVALID_CONFIG` refusal that names the variable, never its value (FIX-43).
 *
 * `FILESTOR_API_TOKEN` never reaches this module. The root passes only its
 * length (`apiTokenLength`), so the release-gated slice can check presence,
 * nonemptiness and the value bound without holding the credential. The
 * token-release PR adds grammar validation through the client's provider
 * path.
 *
 * `FILESTOR_CAPTURE_DIR` (section 6.2, A.6) is the operator's POSIX capture
 * directory. Where the platform has a secure sink it must be a canonical
 * absolute POSIX path (a leading `/`, no empty, `.` or `..` component, no
 * trailing `/` and no NUL), because the preflight requires its `realpath`
 * to equal the configured path. On Windows, where capture is refused before
 * dispatch (section 6.5), the value is only bounded and never used.
 *
 * `FILESTOR_FRONTEND_ORIGIN` is normalized here in both modes (A.10): it is
 * the only configured value the CLI ever prints, as `continuationOrigin` in a
 * browser-continuation refusal, so it must be an origin with no path, query,
 * fragment or user information. The rules are the client's `frontendOrigin`
 * rules; in `none` mode the client still validates the value it receives.
 *
 * `FILESTOR_CLIENT_LABEL` (docs/design/board-agent-workflow.md section 2) is
 * the `Filestor-Client` label an installed skill sets, `name[/version]` in
 * the server's grammar; unset, it is `filestor-cli`. A value outside the
 * grammar is `INVALID_CONFIG`, never rewritten. The client re-checks it and
 * sends it only on requests that carry the bearer token.
 */

/** The listed environment values, as the composition root read them. */
export interface OperatorEnvironment {
  /** `FILESTOR_BASE_URL`. */
  readonly baseUrl: string | undefined;
  /** `FILESTOR_ALLOW_LOCALHOST_HTTP`. */
  readonly allowLocalhostHttp: string | undefined;
  /** `FILESTOR_FRONTEND_ORIGIN`. */
  readonly frontendOrigin: string | undefined;
  /** The length of `FILESTOR_API_TOKEN`, or undefined when it is unset. */
  readonly apiTokenLength: number | undefined;
  /** `FILESTOR_CAPTURE_DIR`. */
  readonly captureDirectory: string | undefined;
  /** `FILESTOR_CONTEXT_REVISION` for the current task. */
  readonly contextRevision?: string;
  /** `FILESTOR_CLIENT_LABEL`. */
  readonly clientLabel: string | undefined;
}

/** The client mode the CLI uses: never `session` (decision D1). */
export type CliMode = 'none' | 'apiToken';

export interface OperatorConfig {
  readonly mode: CliMode;
  /** True exactly when `FILESTOR_API_TOKEN` is set; reported as a boolean only. */
  readonly tokenConfigured: boolean;
  readonly baseUrl: string;
  readonly allowLocalhostHttp: boolean;
  /** The normalized frontend origin. Passed to the client only in `none`
   * mode (section 3.4); reported only as `continuationOrigin` (section 4.4). */
  readonly frontendOrigin: string | undefined;
  /** The configured capture directory, or undefined when unset or when the
   * platform has no secure sink. Never printed. */
  readonly captureDirectory: string | undefined;
  readonly contextRevision?: string;
  /** The `Filestor-Client` label: `FILESTOR_CLIENT_LABEL`, else `filestor-cli`.
   * Passed to the client in `apiToken` mode only. */
  readonly clientLabel: string;
}

/** The label when `FILESTOR_CLIENT_LABEL` is unset. */
export const defaultClientLabel = 'filestor-cli';
// The server's `Filestor-Client` grammar, as the client checks it: name
// `^[a-z][a-z0-9-]{0,31}$`, optional `/` and version `^[0-9A-Za-z.+-]{1,32}$`.
const clientLabelGrammar = /^[a-z][a-z0-9-]{0,31}(?:\/[0-9A-Za-z.+-]{1,32})?$/;

/** Each value is at most 16 KiB, counted in UTF-16 code units (A.3). */
export const maxEnvironmentValue = 16 * 1024;

const bounded = (value: number): boolean => value % 1 === 0 && value >= 1 && value <= maxEnvironmentValue;

/** A set value must be a nonempty string within the bound: an empty string is
 * a configuration error, never an unset variable. */
function optionalText(value: string | undefined): { readonly ok: boolean; readonly value: string | undefined } {
  if (value === undefined) return { ok: true, value: undefined };
  return { ok: typeof value === 'string' && bounded(value.length), value };
}

const originText = /^https?:\/\/[^/?#\\@\x00-\x20\x7f]+\/?$/iu;
const loopbackHosts: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/** The client's origin rules (typed-client section 4.4): `https:`, or `http:`
 * for a loopback host when admitted; no user information, path, query or
 * fragment. Returns the serialized origin, or undefined. */
export function normalizedOrigin(raw: string, allowLocalhostHttp: boolean): string | undefined {
  if (!originText.test(raw) || !raw.isWellFormed()) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const secure = url.protocol === 'https:';
  const loopback = url.protocol === 'http:' && allowLocalhostHttp && loopbackHosts.includes(url.hostname);
  if (!(secure || loopback) || url.username !== '' || url.password !== '' || url.hostname === '' || url.pathname !== '/'
    || url.search !== '' || url.hash !== '') return undefined;
  return url.origin;
}

/** A canonical absolute POSIX path: `/`, or `/`-separated components that
 * are neither empty, `.` nor `..`, with no NUL. */
export function canonicalAbsolutePath(value: string): boolean {
  if (value === '/') return true;
  if (!value.startsWith('/') || value.includes('\0')) return false;
  return value.slice(1).split('/').every((component) => component !== '' && component !== '.' && component !== '..');
}

/** The operator variable a refused configuration names (FIX-43): its literal
 * name, never its value. */
export type ConfigVariable = 'FILESTOR_BASE_URL' | 'FILESTOR_ALLOW_LOCALHOST_HTTP' | 'FILESTOR_FRONTEND_ORIGIN' | 'FILESTOR_API_TOKEN'
  | 'FILESTOR_CAPTURE_DIR' | 'FILESTOR_CLIENT_LABEL' | 'FILESTOR_CONTEXT_REVISION';

/** A configuration check: the configuration, or the first variable that is
 * `missing` (required and unset) or `invalid` (set to a value the CLI or the
 * client refuses). Checks run in a fixed order, so one environment always
 * names the same variable. */
export type ConfigCheck = { readonly ok: true; readonly config: OperatorConfig }
  | { readonly ok: false; readonly variable: ConfigVariable; readonly reason: 'missing' | 'invalid' };

const refuse = (variable: ConfigVariable, reason: 'missing' | 'invalid' = 'invalid'): ConfigCheck => ({ ok: false, variable, reason });

/** Validates the environment and selects the mode, or names the first
 * refused variable. `FILESTOR_BASE_URL` is checked with the client's origin
 * rules (typed-client section 4.4), so a base URL `createClient` would
 * refuse is reported here with its variable name; `createClient` remains the
 * authority and refuses it again. `captureSupported` is false exactly on
 * Windows (section 6.5). */
export function checkOperatorConfig(environment: OperatorEnvironment, captureSupported: boolean): ConfigCheck {
  const baseUrl = optionalText(environment.baseUrl);
  const frontendOrigin = optionalText(environment.frontendOrigin);
  const captureDirectory = optionalText(environment.captureDirectory);
  if (!captureDirectory.ok) return refuse('FILESTOR_CAPTURE_DIR');
  if (captureSupported && captureDirectory.value !== undefined && !canonicalAbsolutePath(captureDirectory.value)) return refuse('FILESTOR_CAPTURE_DIR');
  const allow = environment.allowLocalhostHttp;
  const tokenLength = environment.apiTokenLength;
  if (!baseUrl.ok) return refuse('FILESTOR_BASE_URL');
  if (baseUrl.value === undefined) return refuse('FILESTOR_BASE_URL', 'missing');
  if (!frontendOrigin.ok) return refuse('FILESTOR_FRONTEND_ORIGIN');
  if (allow !== undefined && allow !== '1') return refuse('FILESTOR_ALLOW_LOCALHOST_HTTP');
  if (tokenLength !== undefined && (typeof tokenLength !== 'number' || !bounded(tokenLength))) return refuse('FILESTOR_API_TOKEN');
  if (normalizedOrigin(baseUrl.value, allow === '1') === undefined) return refuse('FILESTOR_BASE_URL');
  const tokenConfigured = tokenLength !== undefined;
  const origin = frontendOrigin.value === undefined ? undefined : normalizedOrigin(frontendOrigin.value, allow === '1');
  if (frontendOrigin.value !== undefined && origin === undefined) return refuse('FILESTOR_FRONTEND_ORIGIN');
  const revision = environment.contextRevision;
  if (revision !== undefined && (!tokenConfigured || typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision))) {
    return refuse('FILESTOR_CONTEXT_REVISION');
  }
  const label = environment.clientLabel;
  if (label !== undefined && (typeof label !== 'string' || !clientLabelGrammar.test(label))) return refuse('FILESTOR_CLIENT_LABEL');
  return { ok: true, config: {
    mode: tokenConfigured ? 'apiToken' : 'none',
    tokenConfigured,
    baseUrl: baseUrl.value,
    allowLocalhostHttp: allow === '1',
    frontendOrigin: origin,
    captureDirectory: captureSupported ? captureDirectory.value : undefined,
    clientLabel: label ?? defaultClientLabel,
    ...(revision === undefined ? {} : { contextRevision: revision }),
  } };
}

/** The configuration, or undefined for a refused one. */
export function operatorConfig(environment: OperatorEnvironment, captureSupported: boolean): OperatorConfig | undefined {
  const checked = checkOperatorConfig(environment, captureSupported);
  return checked.ok ? checked.config : undefined;
}
