/**
 * Pure argv grammar for `filestor call`, `filestor operations check`, the
 * file commands `upload`, `download` and `list`, `filestor board
 * context`, `filestor board upload-image` (docs/design/board-image-upload.md
 * section 4) and `filestor skill install|uninstall|status`
 * (docs/design/board-skill.md section 3; docs/design/cli-execution.md sections 2.1–2.4 and A.1,
 * docs/design/transfer-helpers.md section 10,
 * docs/design/board-agent-workflow.md section 3). No I/O, environment or
 * process access.
 *
 * Discovery commands (`operations list|describe`, `--help`/`-h`) keep their own
 * grammar in `discovery.ts`; this module only selects which grammar applies
 * and parses the execution commands. `usage.ts` owns the help table that
 * usage errors cite (FIX-41). Flags take a separate value argument,
 * `--flag=value` forms are refused and each flag may appear at most once.
 * Local paths are returned as given: the composition root alone resolves a
 * relative path against the working directory (transfer decision D12).
 * Diagnostics never echo an argv value: a refusal names at most a flag
 * literal of the grammar or the help table, with a fixed reason (FIX-56).
 */

import { flagNamed, helpRequested, listMaxPages, listPageSizes } from './usage.js';

/** Where the operation input comes from (section 2.3). */
export type InputSource =
  | { readonly kind: 'none' }
  | { readonly kind: 'inline'; readonly text: string }
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'stdin' };

export interface CallArguments {
  /** The caller-supplied operation ID; never echoed. Resolution is admission step 2. */
  readonly operationId: string;
  readonly input: InputSource;
  /** `--confirm`: the per-invocation acknowledgement of `write` risk (section 4.3). */
  readonly confirm: boolean;
  /** `--capture`: writes the full result to the operator's capture directory (section 6). */
  readonly capture: boolean;
  readonly retry: boolean;
  /** The per-attempt deadline, 1 to 600,000, or undefined for the client default. */
  readonly timeoutMs: number | undefined;
  /** `--output`: the local destination of a binary stream result (section 5.6), as given. */
  readonly output: string | undefined;
  /** `--overwrite`: replace an existing regular file at the commit point; only with `--output`. */
  readonly overwrite: boolean;
}

/** `filestor upload` (transfer-helpers section 10). */
export interface UploadArguments {
  /** `--file`: the local source, as given. */
  readonly file: string;
  /** `--target-dir`: the server directory. */
  readonly targetDir: string;
  /** `--name`: the stored filename; defaults to the source's basename. */
  readonly name: string | undefined;
  readonly overwrite: boolean;
  readonly confirm: boolean;
  /** 1 to 86,400,000: an upload deadline spans the whole body (transfer D9). */
  readonly timeoutMs: number | undefined;
}

/** `filestor download` (transfer-helpers section 10). */
export interface DownloadArguments {
  /** `--path`: the server file. */
  readonly path: string;
  /** `--output`: the local destination, as given. */
  readonly output: string;
  readonly overwrite: boolean;
  /** `--max-bytes`: an integer from 0 to `Number.MAX_SAFE_INTEGER`. */
  readonly maxBytes: number | undefined;
  readonly capture: boolean;
  readonly retry: boolean;
  readonly timeoutMs: number | undefined;
}

/** `filestor list` (transfer-helpers section 10). */
export interface ListArguments {
  /** `--path`: the server directory. */
  readonly path: string;
  readonly sort: string | undefined;
  readonly order: string | undefined;
  /** `--page-size`: the `limit` query value of every page, 1 to 500 (FIX-64). */
  readonly pageSize: number | undefined;
  /** `--max-pages`: the iterator's page bound, 1 to 100,000 (FIX-64). */
  readonly maxPages: number | undefined;
  /** `--cursor`: an opaque starting cursor, passed verbatim. */
  readonly cursor: string | undefined;
  readonly retry: boolean;
  readonly timeoutMs: number | undefined;
}

/** `filestor board context <boardId> <issueId>` (board-agent-workflow section 3). */
export interface BoardContextArguments {
  readonly boardId: string;
  readonly issueId: string;
  readonly timeoutMs: number | undefined;
}

/** `filestor board upload-image <boardId> <issueId>` (board-image-upload section 4). */
export interface BoardImageArguments {
  readonly boardId: string;
  readonly issueId: string;
  /** `--file`: the local image, as given. */
  readonly file: string;
  /** `--idempotency-key`: the caller's UUID, passed verbatim; the client validates it. */
  readonly idempotencyKey: string;
  /** `--name`: the part's filename; defaults to the source's basename. */
  readonly name: string | undefined;
  readonly confirm: boolean;
  /** 1 to 86,400,000, as for `upload`: the deadline spans the whole body. */
  readonly timeoutMs: number | undefined;
}

/** `filestor skill install|uninstall <skill> --target <t> [--project]
 * [--confirm] [--force]` and `filestor skill status` (board-skill.md section 3). */
export type SkillArguments =
  | { readonly action: 'install' | 'uninstall'; readonly skill: string; readonly target: string; readonly project: boolean;
    readonly confirm: boolean; readonly force: boolean }
  | { readonly action: 'status' };

/** Why a flag was refused (FIX-56): `missing`, a required flag or a flag's
 * value is absent; `invalid`, its value is out of range or malformed, or the
 * flag repeats; `unknown`, an argument this command does not accept. */
export type UsageReason = 'missing' | 'invalid' | 'unknown';
/** The fixed name of a positional argument, as its usage form spells it
 * between angle brackets (`<operation-id>`). */
export type PositionalArgument = 'operation-id' | 'board-id' | 'issue-id' | 'skill';
/** A usage refusal. `flag` is a literal of the grammar or the help table,
 * never argv text; an argument that is not a flag literal is `unknown`
 * without `flag`. A missing positional argument, or a flag in its position,
 * is `missing` with `argument`, the fixed name of the first such position
 * (FIX-63); a positional name outside its closed list (the skill name) is
 * `unknown` with `argument` (FIX-58). */
export interface UsageRefusal {
  readonly ok: false; readonly flag?: string; readonly argument?: PositionalArgument; readonly reason?: UsageReason;
}
export type CallParse = { readonly ok: true; readonly value: CallArguments } | UsageRefusal;
export type CheckParse = { readonly ok: true; readonly operationId: string } | UsageRefusal;
export type Parse<T> = { readonly ok: true; readonly value: T } | UsageRefusal;

/** The execution commands, each reading the operator environment. */
export type ExecutionCommand = 'call' | 'check' | 'upload' | 'download' | 'list' | 'board' | 'board-image' | 'skill';

/** The client's per-attempt deadline range for `call` (typed-client section 2.2). */
export const minTimeoutMs = 1;
export const maxTimeoutMs = 600_000;
/** The client's per-call maximum, admitted for `upload` (transfer D9 (b)). */
export const maxUploadTimeoutMs = 86_400_000;
/** `Number.MAX_SAFE_INTEGER`, the largest count the grammar accepts. */
export const maxCount = 9_007_199_254_740_991;

const usage: UsageRefusal = { ok: false };
const refuse = (flag: string, reason: UsageReason): UsageRefusal => ({ ok: false, flag, reason });
/** A positional word that is absent, or a flag standing in its position. */
const absent = (word: string | undefined): boolean => word === undefined || word.startsWith('-');
/** The first absent position (FIX-63): a constant name, never argv text. */
const missingArgument = (argument: PositionalArgument): UsageRefusal => ({ ok: false, argument, reason: 'missing' });
/** The first absent Board ID of a `board` command, or undefined. */
const missingBoardIds = (boardId: string | undefined, issueId: string | undefined): UsageRefusal | undefined =>
  absent(boardId) ? missingArgument('board-id') : absent(issueId) ? missingArgument('issue-id') : undefined;
/** An argument the command does not accept, named only when it is exactly a
 * flag of the help table (another command's flag, for example). */
function unknownArgument(word: string | undefined): UsageRefusal {
  const flag = flagNamed(word);
  return flag === undefined ? { ok: false, reason: 'unknown' } : { ok: false, flag, reason: 'unknown' };
}
const digits = '0123456789';

/** The argv words that select each execution command. `operations list`,
 * `operations describe` and help belong to discovery. */
export const executionPaths: readonly (readonly [readonly string[], ExecutionCommand])[] = [[['call'], 'call'], [['upload'], 'upload'],
  [['download'], 'download'], [['list'], 'list'], [['operations', 'check'], 'check'], [['board', 'context'], 'board'],
  [['board', 'upload-image'], 'board-image'],
  [['skill', 'install'], 'skill'], [['skill', 'uninstall'], 'skill'], [['skill', 'status'], 'skill']];

/** The execution command argv selects, or undefined when argv belongs to
 * discovery. Only these commands read the operator environment. `--help` or
 * `-h` anywhere selects discovery's help, so asking for help never reads the
 * environment (FIX-41). */
export function executionCommand(argv: readonly string[]): ExecutionCommand | undefined {
  if (helpRequested(argv)) return undefined;
  return executionPaths.find(([path]) => path.every((word, index) => argv.at(index) === word))?.[1];
}

/** A decimal integer with no sign, exponent or leading zero, from `min` to
 * `max`. A value above `Number.MAX_SAFE_INTEGER` rounds to at least 2^53,
 * so the range check still refuses it. */
function decimal(value: string, min: number, max: number): number | undefined {
  if (!/^(0|[1-9][0-9]{0,15})$/u.test(value)) return undefined;
  let result = 0;
  for (const character of value) result = result * 10 + digits.indexOf(character);
  return result >= min && result <= max ? result : undefined;
}

function inputSource(value: string): InputSource | undefined {
  if (value === '-') return { kind: 'stdin' };
  // A JSON value cannot start with `@`, so this is always a file reference.
  if (value.startsWith('@')) return value.length > 1 ? { kind: 'file', path: value.slice(1) } : undefined;
  return { kind: 'inline', text: value };
}

/** A local destination must name a file. The composition root's resolution
 * normalizes a path lexically and drops a trailing separator, so a value
 * whose last component (split at `/` and `\`, the separators of either
 * platform family) is empty, `.` or `..` is refused before it is resolved,
 * rather than turned into a file name. */
function destination(value: string): boolean {
  const last = value.split(/[\\/]/u).at(-1);
  return last !== undefined && last !== '' && last !== '.' && last !== '..';
}

/** How a flag is read: a switch, a text value, a nonempty local source, a
 * local destination, a count, a deadline with its command's maximum, or a
 * `list` page size or page bound in its stated range (FIX-64). */
type FlagKind = 'switch' | 'text' | 'local' | 'destination' | 'count' | 'timeout' | 'upload-timeout' | 'page-size' | 'max-pages';
type FlagValue = string | number | true;

/** Consumes flags front to back, with no runtime-computed index. Unknown,
 * repeated or valueless flags and invalid values are usage errors, each
 * naming the grammar's literal (FIX-56). */
function flags(rest: string[], grammar: ReadonlyMap<string, FlagKind>): Map<string, FlagValue> | UsageRefusal {
  const values = new Map<string, FlagValue>();
  for (let word = rest.shift(); word !== undefined; word = rest.shift()) {
    const flag = [...grammar.keys()].find((name) => name === word);
    const kind = flag === undefined ? undefined : grammar.get(flag);
    if (flag === undefined || kind === undefined) return unknownArgument(word);
    if (values.has(flag)) return refuse(flag, 'invalid');
    if (kind === 'switch') {
      values.set(flag, true);
      continue;
    }
    const value = rest.shift();
    if (value === undefined) return refuse(flag, 'missing');
    let parsed: FlagValue | undefined = value;
    if (kind === 'local') parsed = value === '' ? undefined : value;
    else if (kind === 'destination') parsed = destination(value) ? value : undefined;
    else if (kind === 'count') parsed = decimal(value, 0, maxCount);
    else if (kind === 'timeout') parsed = decimal(value, minTimeoutMs, maxTimeoutMs);
    else if (kind === 'upload-timeout') parsed = decimal(value, minTimeoutMs, maxUploadTimeoutMs);
    else if (kind === 'page-size') parsed = decimal(value, listPageSizes.min, listPageSizes.max);
    else if (kind === 'max-pages') parsed = decimal(value, listMaxPages.min, listMaxPages.max);
    if (parsed === undefined) return refuse(flag, 'invalid');
    values.set(flag, parsed);
  }
  return values;
}
/** A refusal is the only result with an own `ok` member; a Map has none. */
const isRefusal = (values: Map<string, FlagValue> | UsageRefusal): values is UsageRefusal => Object.hasOwn(values, 'ok');

function textOf(values: ReadonlyMap<string, FlagValue>, flag: string): string | undefined {
  const value = values.get(flag);
  return typeof value === 'string' ? value : undefined;
}
function countOf(values: ReadonlyMap<string, FlagValue>, flag: string): number | undefined {
  const value = values.get(flag);
  return typeof value === 'number' ? value : undefined;
}
const switchOf = (values: ReadonlyMap<string, FlagValue>, flag: string): boolean => values.get(flag) === true;

/** Parses `operations check <operation-id>`: exactly one operation ID and no flags. */
export function parseCheck(argv: readonly string[]): CheckParse {
  const operationId = argv[2];
  if (argv[0] !== 'operations' || argv[1] !== 'check') return usage;
  if (operationId === undefined || operationId.startsWith('-')) return missingArgument('operation-id');
  return argv.length === 3 ? { ok: true, operationId } : unknownArgument(argv[3]);
}

const callGrammar: ReadonlyMap<string, FlagKind> = new Map<string, FlagKind>([['--input', 'text'], ['--confirm', 'switch'],
  ['--capture', 'switch'], ['--retry', 'switch'], ['--timeout-ms', 'timeout'], ['--output', 'destination'], ['--overwrite', 'switch']]);

/** Parses `call <operation-id> [--input <source>] [--confirm] [--capture]
 * [--retry] [--timeout-ms <n>] [--output <path> [--overwrite]]`. */
export function parseCall(argv: readonly string[]): CallParse {
  const operationId = argv[1];
  if (argv[0] !== 'call') return usage;
  if (operationId === undefined || operationId.startsWith('-')) return missingArgument('operation-id');
  const values = flags(argv.slice(2), callGrammar);
  if (isRefusal(values)) return values;
  const raw = textOf(values, '--input');
  const input: InputSource | undefined = raw === undefined ? { kind: 'none' } : inputSource(raw);
  const output = textOf(values, '--output');
  const overwrite = switchOf(values, '--overwrite');
  if (input === undefined) return refuse('--input', 'invalid');
  // `--overwrite` needs `--output`.
  if (overwrite && output === undefined) return refuse('--output', 'missing');
  return { ok: true, value: { operationId, input, confirm: switchOf(values, '--confirm'), capture: switchOf(values, '--capture'),
    retry: switchOf(values, '--retry'), timeoutMs: countOf(values, '--timeout-ms'), output, overwrite } };
}

const uploadGrammar: ReadonlyMap<string, FlagKind> = new Map<string, FlagKind>([['--file', 'local'], ['--target-dir', 'text'],
  ['--name', 'text'], ['--overwrite', 'switch'], ['--confirm', 'switch'], ['--timeout-ms', 'upload-timeout']]);

/** Parses `upload --file <local> --target-dir <dir> [--name <filename>]
 * [--overwrite] --confirm [--timeout-ms <n>]`. A missing `--confirm` is
 * admission's `CONFIRMATION_REQUIRED`, not a usage error. */
export function parseUpload(argv: readonly string[]): Parse<UploadArguments> {
  if (argv[0] !== 'upload') return usage;
  const values = flags(argv.slice(1), uploadGrammar);
  if (isRefusal(values)) return values;
  const file = textOf(values, '--file');
  const targetDir = textOf(values, '--target-dir');
  if (file === undefined) return refuse('--file', 'missing');
  if (targetDir === undefined) return refuse('--target-dir', 'missing');
  return { ok: true, value: { file, targetDir, name: textOf(values, '--name'), overwrite: switchOf(values, '--overwrite'),
    confirm: switchOf(values, '--confirm'), timeoutMs: countOf(values, '--timeout-ms') } };
}

const downloadGrammar: ReadonlyMap<string, FlagKind> = new Map<string, FlagKind>([['--path', 'text'], ['--output', 'destination'],
  ['--overwrite', 'switch'], ['--max-bytes', 'count'], ['--capture', 'switch'], ['--retry', 'switch'], ['--timeout-ms', 'timeout']]);

/** Parses `download --path <path> --output <local> [--overwrite]
 * [--max-bytes <n>] [--capture] [--retry] [--timeout-ms <n>]`. */
export function parseDownload(argv: readonly string[]): Parse<DownloadArguments> {
  if (argv[0] !== 'download') return usage;
  const values = flags(argv.slice(1), downloadGrammar);
  if (isRefusal(values)) return values;
  const path = textOf(values, '--path');
  const output = textOf(values, '--output');
  if (path === undefined) return refuse('--path', 'missing');
  if (output === undefined) return refuse('--output', 'missing');
  return { ok: true, value: { path, output, overwrite: switchOf(values, '--overwrite'), maxBytes: countOf(values, '--max-bytes'),
    capture: switchOf(values, '--capture'), retry: switchOf(values, '--retry'), timeoutMs: countOf(values, '--timeout-ms') } };
}

const listGrammar: ReadonlyMap<string, FlagKind> = new Map<string, FlagKind>([['--path', 'text'], ['--sort', 'text'], ['--order', 'text'],
  ['--page-size', 'page-size'], ['--max-pages', 'max-pages'], ['--cursor', 'text'], ['--retry', 'switch'], ['--timeout-ms', 'timeout']]);

/** Parses `list --path <dir> [--sort <s>] [--order <o>] [--page-size <n>]
 * [--max-pages <n>] [--cursor <c>] [--retry] [--timeout-ms <n>]`. The two
 * counts are checked against the ranges the help states (FIX-64), so a
 * refusal names the flag rather than the wire `limit` or a bare
 * `INVALID_OPTIONS`; the client and the iterator still check them too.
 * `--sort` and `--order` are the client's to check. */
export function parseList(argv: readonly string[]): Parse<ListArguments> {
  if (argv[0] !== 'list') return usage;
  const values = flags(argv.slice(1), listGrammar);
  if (isRefusal(values)) return values;
  const path = textOf(values, '--path');
  if (path === undefined) return refuse('--path', 'missing');
  return { ok: true, value: { path, sort: textOf(values, '--sort'), order: textOf(values, '--order'), pageSize: countOf(values, '--page-size'),
    maxPages: countOf(values, '--max-pages'), cursor: textOf(values, '--cursor'), retry: switchOf(values, '--retry'),
    timeoutMs: countOf(values, '--timeout-ms') } };
}

const boardContextGrammar: ReadonlyMap<string, FlagKind> = new Map<string, FlagKind>([['--timeout-ms', 'timeout']]);

/** Parses `board context <boardId> <issueId> [--timeout-ms <n>]`. The IDs are
 * positional and passed verbatim; the client validates them. */
export function parseBoardContext(argv: readonly string[]): Parse<BoardContextArguments> {
  const boardId = argv[2], issueId = argv[3];
  if (argv[0] !== 'board' || argv[1] !== 'context') return usage;
  const missing = missingBoardIds(boardId, issueId);
  if (missing !== undefined || boardId === undefined || issueId === undefined) return missing ?? usage;
  const values = flags(argv.slice(4), boardContextGrammar);
  if (isRefusal(values)) return values;
  return { ok: true, value: { boardId, issueId, timeoutMs: countOf(values, '--timeout-ms') } };
}

const boardImageGrammar: ReadonlyMap<string, FlagKind> = new Map<string, FlagKind>([['--file', 'local'], ['--idempotency-key', 'text'],
  ['--name', 'text'], ['--confirm', 'switch'], ['--timeout-ms', 'upload-timeout']]);

/** Parses `board upload-image <boardId> <issueId> --file <local>
 * --idempotency-key <uuid> [--name <filename>] --confirm [--timeout-ms <n>]`.
 * The IDs and the key are passed verbatim; the client validates them. A
 * missing `--confirm` is admission's `CONFIRMATION_REQUIRED`, not a usage
 * error. */
export function parseBoardImage(argv: readonly string[]): Parse<BoardImageArguments> {
  const boardId = argv[2], issueId = argv[3];
  if (argv[0] !== 'board' || argv[1] !== 'upload-image') return usage;
  const missing = missingBoardIds(boardId, issueId);
  if (missing !== undefined || boardId === undefined || issueId === undefined) return missing ?? usage;
  const values = flags(argv.slice(4), boardImageGrammar);
  if (isRefusal(values)) return values;
  const file = textOf(values, '--file');
  const idempotencyKey = textOf(values, '--idempotency-key');
  if (file === undefined) return refuse('--file', 'missing');
  if (idempotencyKey === undefined) return refuse('--idempotency-key', 'missing');
  return { ok: true, value: { boardId, issueId, file, idempotencyKey, name: textOf(values, '--name'), confirm: switchOf(values, '--confirm'),
    timeoutMs: countOf(values, '--timeout-ms') } };
}

const skillGrammar: ReadonlyMap<string, FlagKind> = new Map<string, FlagKind>([['--target', 'text'], ['--project', 'switch'],
  ['--confirm', 'switch'], ['--force', 'switch']]);

/** Parses `skill install|uninstall <skill> --target <t> [--project]
 * [--confirm] [--force]` and `skill status`. The skill name and target are
 * returned as given; the skill module checks them against its closed lists. */
export function parseSkill(argv: readonly string[]): Parse<SkillArguments> {
  if (argv[0] !== 'skill') return usage;
  if (argv[1] === 'status') return argv.length === 2 ? { ok: true, value: { action: 'status' } } : unknownArgument(argv[2]);
  const action = argv[1], skill = argv[2];
  // A word that is no skill subcommand is unknown, as in discovery (FIX-58).
  if (action !== undefined && action !== 'install' && action !== 'uninstall') return unknownArgument(action);
  if (action === undefined) return usage;
  if (skill === undefined || skill.startsWith('-')) return missingArgument('skill');
  const values = flags(argv.slice(3), skillGrammar);
  if (isRefusal(values)) return values;
  const target = textOf(values, '--target');
  if (target === undefined) return refuse('--target', 'missing');
  return { ok: true, value: { action, skill, target, project: switchOf(values, '--project'), confirm: switchOf(values, '--confirm'),
    force: switchOf(values, '--force') } };
}

/** The flags of each execution command, keyed by its command words. A
 * command absent here takes none. A test keeps help equal to these (FIX-41). */
export const commandFlags: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([['call', [...callGrammar.keys()]],
  ['upload', [...uploadGrammar.keys()]], ['download', [...downloadGrammar.keys()]], ['list', [...listGrammar.keys()]],
  ['board context', [...boardContextGrammar.keys()]], ['board upload-image', [...boardImageGrammar.keys()]], ['skill install', [...skillGrammar.keys()]],
  ['skill uninstall', [...skillGrammar.keys()]]]);
