/**
 * Client input types (docs/design/typed-client.md sections 2.2 and 2.3),
 * derived from the generated operation declarations with the three generated
 * overrides: content-typed parameters, multi-representation bodies with an
 * explicit `mediaType`, and FilePart multipart fields. Result types belong
 * to the transport slice.
 */
import type { operations } from '../generated/api.js';
import type { OperationCatalog, OperationId } from '../generated/catalog.js';
import type { ContentParameterTypes, FilePart, MultipartFileFields } from '../generated/client.js';
import type { CookieJar } from './cookies.js';

export type { FilePart };
export type AuthMode = 'none' | 'session' | 'apiToken';

/** Operations whose catalog entry is `supported` in mode `M`. Runtime gating
 * stays authoritative, because JavaScript callers bypass types. */
export type ExecutableOperationId<M extends AuthMode> = {
  [Id in OperationId]: OperationCatalog[Id]['x-filestor-execution']['modes'][M] extends { readonly state: 'supported' } ? Id : never;
}[OperationId];

type Params<Id extends OperationId> = operations[Id]['parameters'];
type Defined<T> = Exclude<T, undefined>;
type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;
type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** One namespace key: absent when the operation declares none, required when
 * the generated declaration marks it required. */
type Namespace<Key extends string, Value, Optional extends boolean> = [Defined<Value>] extends [never] ? {}
  : Optional extends true ? { [K in Key]?: Defined<Value> } : { [K in Key]: Defined<Value> };

type ContentOverride<Id extends OperationId, Location extends string, Value> = Id extends keyof ContentParameterTypes
  ? Location extends keyof ContentParameterTypes[Id] ? Simplify<Omit<Value, keyof ContentParameterTypes[Id][Location]> & ContentParameterTypes[Id][Location]> : Value
  : Value;

type OptionalKey<T, K extends PropertyKey> = K extends keyof T ? (undefined extends T[K] ? true : false) : true;

type PathPart<Id extends OperationId> = Namespace<'path', Params<Id>['path'], false>;
type QueryPart<Id extends OperationId> = Namespace<'query', ContentOverride<Id, 'query', Defined<Params<Id>['query']>>, OptionalKey<Params<Id>, 'query'>>;
type HeaderPart<Id extends OperationId> = Namespace<'headers', Params<Id>['header'], OptionalKey<Params<Id>, 'header'>>;

type BodyContent<Id extends OperationId> = [Defined<operations[Id]['requestBody']>] extends [never] ? never
  : Defined<operations[Id]['requestBody']> extends { content: infer C } ? C : never;
type FileFields<Id extends OperationId, Media> = Id extends keyof MultipartFileFields
  ? Media extends keyof MultipartFileFields[Id] ? MultipartFileFields[Id][Media] : never : never;
/** Multipart binary fields take a FilePart; every other field is unchanged. */
type BodyValue<Id extends OperationId, Media extends keyof BodyContent<Id>> = [FileFields<Id, Media>] extends [never]
  ? BodyContent<Id>[Media]
  : { [K in keyof BodyContent<Id>[Media]]: K extends FileFields<Id, Media> ? FilePart : BodyContent<Id>[Media][K] };
type BodyPart<Id extends OperationId> = [BodyContent<Id>] extends [never] ? {}
  : IsUnion<keyof BodyContent<Id>> extends true
    ? { [Media in keyof BodyContent<Id>]: { mediaType: Media; body: BodyValue<Id, Media> } }[keyof BodyContent<Id>]
    : { body: BodyValue<Id, keyof BodyContent<Id>> };

/** The closed input of one operation: `path`, `query`, `headers`, `body` and
 * `mediaType` exactly as the operation declares them. */
export type OperationInput<Id extends OperationId> = Simplify<PathPart<Id> & QueryPart<Id> & HeaderPart<Id>> & BodyPart<Id>;

// Result types (section 2.4): a union over the operation's declared 2xx and
// 3xx statuses, one member per status following its response kind.
type Responses<Id extends OperationId> = OperationCatalog[Id]['responses'];
type SuccessKey<Id extends OperationId> = Extract<keyof Responses<Id>, `2${string}` | `3${string}`>;
type StatusOf<Key> = Key extends `${infer N extends number}` ? N : never;
type KindOf<Id extends OperationId, Key extends keyof Responses<Id>> = Responses<Id>[Key] extends { readonly 'x-filestor-response-kind': infer K } ? K : never;
type WireResponse<Id extends OperationId, Key> = StatusOf<Key> extends keyof operations[Id]['responses'] ? operations[Id]['responses'][StatusOf<Key>] : never;
type JsonData<Id extends OperationId, Key> = WireResponse<Id, Key> extends { content: { 'application/json': infer T } } ? T : never;
/** Declared headers of one status, contract-cased, without Set-Cookie or the
 * generated open index signature. */
type HeadersOf<Id extends OperationId, Key> = WireResponse<Id, Key> extends { headers: infer H }
  ? Readonly<{ [K in keyof H as string extends K ? never : K extends 'Set-Cookie' ? never : K]: Extract<H[K], string> }> : {};

/** A matched `x-filestor-outcomes` entry: HTTP success that still needs user action. */
export interface Outcome {
  readonly kind: string;
  readonly reason: string;
}
export type DataResult<Status extends number, Data, Headers> = { readonly kind: 'data'; readonly status: Status; readonly data: Data; readonly headers: Headers; readonly outcome?: Outcome };
export type StreamResult<Status extends number, Headers> = { readonly kind: 'stream'; readonly status: Status; readonly body: ReadableStream<Uint8Array>; readonly contentType?: string; readonly headers: Headers };
export type RedirectResult<Status extends number, Headers> = { readonly kind: 'redirect'; readonly status: Status; readonly location: string; readonly headers: Headers };
export type EmptyResult<Status extends number, Headers> = { readonly kind: 'empty'; readonly status: Status; readonly headers: Headers };

type Member<Id extends OperationId, Key extends SuccessKey<Id>, Kind> = Kind extends 'json' ? DataResult<StatusOf<Key>, JsonData<Id, Key>, HeadersOf<Id, Key>>
  : Kind extends 'binary' ? StreamResult<StatusOf<Key>, HeadersOf<Id, Key>>
    : Kind extends 'redirect' ? RedirectResult<StatusOf<Key>, HeadersOf<Id, Key>>
      : Kind extends 'empty' ? EmptyResult<StatusOf<Key>, HeadersOf<Id, Key>>
        : Kind extends readonly (infer Each)[] ? Member<Id, Key, Each> : never;

/** The result of one operation: error statuses never appear; they throw. */
export type OperationResult<Id extends OperationId> = { [Key in SuccessKey<Id>]: Member<Id, Key, KindOf<Id, Key>> }[SuccessKey<Id>];

/** The fetch the transport calls; `globalThis.fetch` by default. */
export type FetchFunction = (input: string, init: RequestInit) => Promise<Response>;

/** A user API token provider (sections 4.3 and 15.3). `getToken` is
 * captured once and called as a plain function, with no receiver, once per
 * attempt of an operation that needs the token. It returns the token
 * (`fst_pat_v1_...`) or a promise of it; `signal` aborts at the attempt
 * deadline or on caller abort. A failure is `TOKEN_PROVIDER_FAILED`. */
export interface ApiTokenProvider {
  getToken(context: { readonly origin: string; readonly signal: AbortSignal }): Promise<string> | string;
}

/** An opt-in retry policy (section 9): a closed record whose missing fields
 * take their defaults. `maxAttempts` counts every attempt, including the
 * first. It applies only to operations whose `x-filestor-retry-safe` is
 * true; on any other operation it is accepted and has no effect. */
export interface RetryPolicy {
  /** Integer 2 to 5; default 3. */
  readonly maxAttempts?: number;
  /** Integer 1 to 60,000; default 200. */
  readonly baseDelayMs?: number;
  /** Integer from `baseDelayMs` to 300,000; default 5,000. */
  readonly maxDelayMs?: number;
  /** Integer 0 to 300,000; default 30,000. A larger `Retry-After` stops retrying. */
  readonly maxRetryAfterMs?: number;
}

/** Fields shared by every authentication mode (section 2.1). */
interface ClientConfigBase {
  readonly baseUrl: string;
  readonly allowLocalhostHttp?: boolean;
  readonly fetch?: FetchFunction;
  /** Integer 1 to 600,000; default 60,000. The default per-attempt deadline. */
  readonly timeoutMs?: number;
  readonly maxJsonBytes?: number;
  readonly maxErrorBodyBytes?: number;
  /** `false` (the default) or the policy for calls that set none. */
  readonly retry?: RetryPolicy | false;
  /** The `Filestor-Client` label, `name[/version]` in the server's grammar
   * (name `^[a-z][a-z0-9-]{0,31}$`, version `^[0-9A-Za-z.+-]{1,32}$`), or a
   * synchronous getter returning one, called with no receiver per attempt
   * that sends it. It is sent only in `apiToken` mode, on exactly the
   * requests that carry the bearer token; it is display-only server-side. An
   * invalid label is `INVALID_CONFIG` before dispatch, never rewritten. */
  readonly clientLabel?: string | (() => string);
}

/** No credentials. `frontendOrigin`, when set, is sent as `Origin` on
 * requests other than GET, HEAD and OPTIONS. */
export interface NoneClientConfig extends ClientConfigBase {
  readonly auth: { readonly mode: 'none' };
  readonly frontendOrigin?: string;
}

/** Session cookies from an explicit jar, with a required trusted
 * `frontendOrigin` sent as `Origin` on requests other than GET, HEAD and
 * OPTIONS (section 4.2). */
export interface SessionClientConfig extends ClientConfigBase {
  readonly auth: { readonly mode: 'session'; readonly cookies: CookieJar };
  readonly frontendOrigin: string;
}

/** A token client (sections 4.3 and 15): public operations with no
 * credentials, and token-mapped operations with `Authorization: Bearer`
 * from the provider. No Origin, no cookies. */
export interface ApiTokenClientConfig extends ClientConfigBase {
  readonly auth: { readonly mode: 'apiToken'; readonly token: ApiTokenProvider };
  readonly frontendOrigin?: never;
}

/** Client configuration (section 2.1): a closed record whose `auth` member
 * is a discriminated union on `mode`. */
export type ClientConfig = NoneClientConfig | SessionClientConfig | ApiTokenClientConfig;

/** Per-call options (section 2.2). `retry`, `false` included, overrides the
 * client-level policy for this call. */
export interface CallOptions {
  /** Acknowledges guidance reviewed for this work. Only sent on mapped bearer requests. */
  readonly contextRevision?: string;
  readonly signal?: AbortSignal;
  /** Integer 1 to 86,400,000; the per-attempt deadline for this call. */
  readonly timeoutMs?: number;
  readonly retry?: RetryPolicy | false;
}

type OptionalIfEmpty<Input, Rest extends unknown[]> = {} extends Input ? [input?: Input, ...rest: Rest] : [input: Input, ...rest: Rest];

/** A client bound to one origin and authentication mode. */
export interface Client<M extends AuthMode> {
  call<Id extends ExecutableOperationId<M>>(operationId: Id, ...args: OptionalIfEmpty<OperationInput<Id>, [options?: CallOptions]>): Promise<OperationResult<Id>>;
}

/** Operations declared for the separate trusted continuation API. */
export type ActionOperationId = {
  [Id in OperationId]: OperationCatalog[Id] extends { readonly 'x-filestor-action-continuation': { readonly version: 1; readonly principal: 'apiToken' } } ? Id : never;
}[OperationId];
export type ActionInput<Id extends ActionOperationId> = Omit<OperationInput<Id>, 'headers'> & { readonly headers?: never };
export interface ActionClientConfig extends ClientConfigBase {
  readonly frontendOrigin: string;
  readonly auth: { readonly mode: 'apiToken'; readonly token: ApiTokenProvider };
}
export type ActionState = 'pending' | 'approving' | 'approved' | 'redeemed' | 'denied' | 'canceled' | 'expired' | 'invalid';
/** Private access is deliberate: inspection/JSON never reveals a reference or URL. */
export interface ActionObservation {
  readonly operationId: ActionOperationId;
  readonly state: ActionState;
  readonly expiresAt: string;
  reference(): string;
  approvalUrl(): string;
  toJSON(): { readonly operationId: ActionOperationId; readonly state: ActionState; readonly expiresAt: string };
}
export type ActionRequestResult<Id extends ActionOperationId> =
  | { readonly kind: 'performed'; readonly result: OperationResult<Id> }
  | { readonly kind: 'approval-required'; readonly handoff: ActionObservation };
export interface ActionHandle<Id extends ActionOperationId> {
  request(options?: CallOptions): Promise<ActionRequestResult<Id>>;
  status(options?: CallOptions): Promise<ActionObservation>;
  cancel(options?: CallOptions): Promise<OperationResult<'apiToken.actionProof.cancel'>>;
  redeem(options?: CallOptions): Promise<OperationResult<Id>>;
}
export interface ActionClient {
  prepare<Id extends ActionOperationId>(operationId: Id, input: ActionInput<Id>): ActionHandle<Id>;
}
