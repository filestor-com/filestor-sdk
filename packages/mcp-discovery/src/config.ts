/**
 * Pure validation of the operator environment (docs/design/mcp-execution.md
 * sections 4.1–4.5, decision D16 and Appendix A.1). The composition root
 * reads each listed variable by its literal name, once, at startup, and
 * passes the values here before any I/O or protocol traffic. Nothing here
 * returns a value in a diagnostic: an invalid environment is one fixed line,
 * `MCP_CONFIG_INVALID <VARIABLE_NAME>`, naming the variable but never its
 * value.
 *
 * `FILESTOR_API_TOKEN` never reaches this module. The root passes only its
 * length, so presence, nonemptiness and the value bound are checked without
 * holding the credential; the deferred provider reads the value only when the
 * client calls it for a token-mapped operation, and the client checks its
 * grammar (typed-client section 15.3).
 *
 * The base URL and frontend Origin follow the typed client's origin rules
 * (typed-client section 4.4), so the diagnostic can name the variable before
 * the client is created; `createClient` remains the authority and is created
 * from these normalized values. `FILESTOR_FRONTEND_ORIGIN` is validated in
 * both modes because it is the one configured value that may appear in a
 * result, as `continuationOrigin` (section 7.3).
 *
 * The operator exposure policy (section 5, decisions D5, D12 and D16,
 * Appendix A.1) has closed value grammars:
 * - `FILESTOR_MCP_EXPOSURE` and `FILESTOR_MCP_RISKS` are comma-separated
 *   lists, with no whitespace and no empty or duplicate item, over the
 *   case-sensitive enableable vocabularies of `policy.ts`. A never-enableable
 *   tier (`trusted-sdk`, `browser-only`, `infrastructure`) or risk
 *   (`credential-input`, `secret-output`, `infrastructure`) is outside the
 *   vocabulary, so naming one refuses startup instead of being ignored.
 * - `FILESTOR_MCP_OPERATIONS` is the same list shape over the catalog's own
 *   operation IDs and the domains that at least one operation has. It only
 *   narrows.
 * - `FILESTOR_MCP_RETRY` admits exactly `1`.
 * Unset, the policy is the default: the `read-safe` tier alone, no risk
 * category, no allowlist and no retry.
 *
 * `FILESTOR_MCP_ROOTS` (section 11.3, decision D14, A.1) is the file tools'
 * operator roots: split on the platform delimiter, at most 16 canonical
 * absolute paths per the platform's rules (`paths.ts`), none a filesystem
 * root, with no empty or duplicate item. The platform's rules arrive from the
 * composition root, which takes them from the infrastructure module. Each
 * root must also be an existing directory; that is checked, and its real
 * path resolved, once at startup by the infrastructure module, which refuses
 * startup with the same value-free diagnostic.
 */
import { domainOf, enableableRisks, mcpTiers } from './policy.js';
import { rootList } from './paths.js';
import type { PathPlatform } from './paths.js';

type Dictionary = Readonly<Record<string, unknown>>;

/** The listed environment values, as the composition root read them. */
export interface OperatorEnvironment {
  /** `FILESTOR_BASE_URL`. */
  readonly baseUrl: string | undefined;
  /** `FILESTOR_ALLOW_LOCALHOST_HTTP`. */
  readonly allowLocalhostHttp: string | undefined;
  /** The length of `FILESTOR_API_TOKEN`, or undefined when it is unset. */
  readonly apiTokenLength: number | undefined;
  /** `FILESTOR_FRONTEND_ORIGIN`. */
  readonly frontendOrigin: string | undefined;
  /** `FILESTOR_MCP_EXPOSURE`. */
  readonly exposure: string | undefined;
  /** `FILESTOR_MCP_RISKS`. */
  readonly risks: string | undefined;
  /** `FILESTOR_MCP_OPERATIONS`. */
  readonly operations: string | undefined;
  /** `FILESTOR_MCP_RETRY`. */
  readonly retry: string | undefined;
  /** `FILESTOR_MCP_ROOTS`. */
  readonly roots: string | undefined;
}

/** The client mode: never `session` (section 4.2). */
export type ExecutionMode = 'none' | 'apiToken';

/** The MCP process exposure policy (section 5.1). */
export interface ExposurePolicy {
  /** Enabled exposure tiers. */
  readonly tiers: readonly string[];
  /** Enabled risk categories. */
  readonly risks: readonly string[];
  /** The narrowing allowlist of operation IDs and domains, or undefined. */
  readonly operations: readonly string[] | undefined;
  /** Opt-in retry for retry-safe operations (section 10). */
  readonly retry: boolean;
}

export interface OperatorConfiguration {
  /** The fixed startup diagnostic line, or undefined when the environment is valid. */
  readonly diagnostic: string | undefined;
  /** The client mode, or null when execution is not configured (discovery only, section 4.5). */
  readonly mode: ExecutionMode | null;
  /** True exactly when `FILESTOR_API_TOKEN` is set; reported as a boolean only. */
  readonly tokenConfigured: boolean;
  /** The normalized API origin. */
  readonly baseUrl: string | undefined;
  readonly allowLocalhostHttp: boolean;
  /** The normalized frontend Origin. Passed to the client in `none` mode
   * only (section 4.4); reported only as `continuationOrigin`. */
  readonly frontendOrigin: string | undefined;
  readonly policy: ExposurePolicy;
  /** The configured file-tool roots, in canonical absolute form, or empty
   * when `FILESTOR_MCP_ROOTS` is unset. Never reported: the check tool reads
   * only whether any root is configured. */
  readonly roots: readonly string[];
}

/** The section 4.1 variables, in diagnostic order. */
export const variableNames = ['FILESTOR_BASE_URL', 'FILESTOR_ALLOW_LOCALHOST_HTTP', 'FILESTOR_API_TOKEN', 'FILESTOR_FRONTEND_ORIGIN',
  'FILESTOR_MCP_EXPOSURE', 'FILESTOR_MCP_RISKS', 'FILESTOR_MCP_OPERATIONS', 'FILESTOR_MCP_RETRY', 'FILESTOR_MCP_ROOTS'] as const;
export type VariableName = typeof variableNames[number];

/** Each value is at most 16 KiB, counted in UTF-16 code units (A.1). */
export const maxEnvironmentValue = 16 * 1024;

/** The default policy (decision D4): the `read-safe` tier alone. */
export const defaultPolicy: ExposurePolicy = Object.freeze({
  tiers: Object.freeze(['read-safe']), risks: Object.freeze([]), operations: undefined, retry: false,
});

const bounded = (value: number): boolean => value % 1 === 0 && value >= 1 && value <= maxEnvironmentValue;
/** A set value must be a nonempty string within the bound; an empty string
 * is a configuration error, never an unset variable. */
const textValid = (value: string | undefined): boolean => value === undefined || (typeof value === 'string' && bounded(value.length));

const originText = /^https?:\/\/[^/?#\\@\x00-\x20\x7f]+\/?$/iu;
const loopbackHosts: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/** The client's origin rules (typed-client section 4.4): `https:`, or
 * `http:` for a loopback host when admitted; no user information, path,
 * query or fragment. Returns the serialized origin, or undefined. */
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

/**
 * A list value (A.1): comma-separated items with no empty or duplicate item,
 * each in `vocabulary`. Whitespace is never trimmed, so an item with
 * whitespace is outside every vocabulary. Returns the frozen items, or
 * undefined when the value is invalid; unset is the caller's default.
 */
function listValue(value: string, vocabulary: readonly string[]): readonly string[] | undefined {
  if (!textValid(value)) return undefined;
  const items = value.split(',');
  if (new Set(items).size !== items.length || !items.every((item) => vocabulary.includes(item))) return undefined;
  return Object.freeze(items);
}

/** The allowlist vocabulary: the catalog's own operation IDs, and every
 * domain that at least one operation has. */
function allowlistVocabulary(catalog: Dictionary): readonly string[] {
  // A malformed catalog entry throws in `domainOf`, so the server does not start.
  const domains = Object.entries(catalog).map(([, operation]) => domainOf(operation as Dictionary));
  return [...Object.keys(catalog), ...new Set(domains)];
}

/** The fixed one-line startup diagnostic for an invalid variable. */
export const diagnosticFor = (name: VariableName): string => 'MCP_CONFIG_INVALID ' + name + '\n';

const noRoots: readonly string[] = Object.freeze([]);

const invalid = (name: VariableName): OperatorConfiguration => Object.freeze({
  diagnostic: diagnosticFor(name), mode: null, tokenConfigured: false, baseUrl: undefined, allowLocalhostHttp: false, frontendOrigin: undefined,
  policy: defaultPolicy, roots: noRoots,
});

/** The discovery-only configuration (section 4.5): no listed variable is set. */
export const discoveryOnly: OperatorConfiguration = Object.freeze({
  diagnostic: undefined, mode: null, tokenConfigured: false, baseUrl: undefined, allowLocalhostHttp: false, frontendOrigin: undefined,
  policy: defaultPolicy, roots: noRoots,
});

/**
 * Validates the environment once against the bundled catalog (for the
 * allowlist vocabulary) and the platform's path rules (for the roots).
 * Returns the discovery-only configuration when no listed variable is set,
 * a frozen execution configuration, or a
 * configuration whose `diagnostic` names the first invalid variable in
 * section 4.1 order. An execution variable set without `FILESTOR_BASE_URL`
 * names `FILESTOR_BASE_URL`.
 */
export function operatorConfiguration(environment: OperatorEnvironment, catalog: Dictionary, platform: PathPlatform): OperatorConfiguration {
  const { baseUrl, allowLocalhostHttp, apiTokenLength, frontendOrigin, exposure, risks, operations, retry, roots } = environment;
  const texts: readonly (readonly [VariableName, string | undefined])[] = [
    ['FILESTOR_BASE_URL', baseUrl], ['FILESTOR_ALLOW_LOCALHOST_HTTP', allowLocalhostHttp], ['FILESTOR_FRONTEND_ORIGIN', frontendOrigin],
    ['FILESTOR_MCP_EXPOSURE', exposure], ['FILESTOR_MCP_RISKS', risks], ['FILESTOR_MCP_OPERATIONS', operations], ['FILESTOR_MCP_RETRY', retry],
    ['FILESTOR_MCP_ROOTS', roots],
  ];
  if (apiTokenLength === undefined && texts.every(([, value]) => value === undefined)) return discoveryOnly;
  if (baseUrl === undefined || !textValid(baseUrl)) return invalid('FILESTOR_BASE_URL');
  if (allowLocalhostHttp !== undefined && allowLocalhostHttp !== '1') return invalid('FILESTOR_ALLOW_LOCALHOST_HTTP');
  const allow = allowLocalhostHttp === '1';
  const origin = normalizedOrigin(baseUrl, allow);
  if (origin === undefined) return invalid('FILESTOR_BASE_URL');
  if (apiTokenLength !== undefined && (typeof apiTokenLength !== 'number' || !bounded(apiTokenLength))) return invalid('FILESTOR_API_TOKEN');
  let continuation: string | undefined;
  if (frontendOrigin !== undefined) {
    continuation = textValid(frontendOrigin) ? normalizedOrigin(frontendOrigin, allow) : undefined;
    if (continuation === undefined) return invalid('FILESTOR_FRONTEND_ORIGIN');
  }
  const tiers = exposure === undefined ? defaultPolicy.tiers : listValue(exposure, mcpTiers);
  if (tiers === undefined) return invalid('FILESTOR_MCP_EXPOSURE');
  const enabledRisks = risks === undefined ? defaultPolicy.risks : listValue(risks, enableableRisks);
  if (enabledRisks === undefined) return invalid('FILESTOR_MCP_RISKS');
  let allowlist: readonly string[] | undefined;
  if (operations !== undefined) {
    allowlist = listValue(operations, allowlistVocabulary(catalog));
    if (allowlist === undefined) return invalid('FILESTOR_MCP_OPERATIONS');
  }
  if (retry !== undefined && retry !== '1') return invalid('FILESTOR_MCP_RETRY');
  let configuredRoots = noRoots;
  if (roots !== undefined) {
    const list = textValid(roots) ? rootList(roots, platform) : undefined;
    if (list === undefined) return invalid('FILESTOR_MCP_ROOTS');
    configuredRoots = list;
  }
  const policy: ExposurePolicy = exposure === undefined && risks === undefined && operations === undefined && retry === undefined ? defaultPolicy
    : Object.freeze({ tiers, risks: enabledRisks, operations: allowlist, retry: retry === '1' });
  const tokenConfigured = apiTokenLength !== undefined;
  return Object.freeze({
    diagnostic: undefined, mode: tokenConfigured ? 'apiToken' : 'none', tokenConfigured, baseUrl: origin, allowLocalhostHttp: allow,
    frontendOrigin: continuation, policy, roots: configuredRoots,
  });
}
