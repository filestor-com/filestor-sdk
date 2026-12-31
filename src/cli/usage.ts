/**
 * The command help table of the `filestor` binary and the pure selection of
 * help and usage text from argv (FIX-41; docs/design/cli-discovery.md
 * "Command help and usage errors"). It has no imports and no I/O. The
 * argument grammar (`args.ts`) and the execution adapters cite it in their
 * `USAGE` errors; discovery receives it from the composition root, so the
 * discovery formatter stays import-free. Help never echoes argv: only fixed
 * command words are compared, and every text here is a literal.
 */

/** One command the binary accepts: the argv words that select it, its usage
 * forms, a summary and the meaning of each flag. Fixed text only: no shell
 * quoting and no credential argument. */
export interface CommandHelp {
  readonly path: readonly string[];
  readonly summary: string;
  readonly forms: readonly string[];
  readonly options: Readonly<Record<string, string>>;
}
const retry = 'Apply the client retry policy; admitted only for retry-safe operations.';
/** What a server path is (FIX-60): every files path starts with a storage
 * root's path, which roots.list returns. */
const serverPath = 'a path that starts with the path of a storage root from filestor call roots.list (not /)';
/** The `files.listPage` `sort` and `order` values (FIX-60). A test keeps
 * them equal to the contract's enums. */
export const listSorts: readonly string[] = ['name', 'size', 'modified', 'type'];
export const listOrders: readonly string[] = ['asc', 'desc'];
/** The `list --page-size` range (FIX-64): `files.listPage`'s `limit`
 * minimum and maximum, and the server's default. A test keeps them equal to
 * the contract. */
export const listPageSizes = { min: 1, max: 500, serverDefault: 200 } as const;
/** The `list --max-pages` range and default (FIX-64): `directoryPages`'
 * `maxPages` bounds. A test keeps them equal to the iterator's. */
export const listMaxPages = { min: 1, max: 100_000, default: 1_000 } as const;
const timeout = 'Per-attempt deadline in milliseconds, 1 to 600000.';
/** The package version `filestor --version` prints and a skill manifest
 * records (FIX-49). A test keeps it equal to package.json, and the installed
 * package test compares the installed binary's output with the installed
 * manifest, so the two cannot drift. */
export const sdkVersion = '0.1.0';
const skillOptions = { '--target': 'The agent product: claude-code or codex.',
  '--project': 'Use the working directory instead of the home directory.',
  '--confirm': 'Apply the change; without it only the plan is printed.',
  '--force': 'Also replace or remove skill files that were edited locally.' };
/** Every command, in help order. A test keeps it equal to the commands and
 * flags the argument grammar accepts. */
export const commandHelp: readonly CommandHelp[] = [
  { path: ['operations', 'list'], summary: 'List the bundled operation catalog.',
    forms: ['filestor operations list', 'filestor operations list --domain <catalog-domain>'],
    options: { '--domain': 'Only the operations whose ID starts with this domain and a dot. filestor operations domains lists the domains.' } },
  { path: ['operations', 'domains'], summary: 'List every catalog domain with its operation count.',
    forms: ['filestor operations domains'], options: {} },
  { path: ['operations', 'describe'], summary: 'Print one operation’s contract metadata and the schema components it references.',
    forms: ['filestor operations describe <operation-id>'], options: {} },
  { path: ['operations', 'check'], summary: 'Report whether call would admit the operation under the current configuration, and the scopes it'
      + ' needs. No network call, so scopes are not checked here: the server checks them on the call.',
    forms: ['filestor operations check <operation-id>'], options: {} },
  { path: ['call'], summary: 'Execute one catalog operation.',
    forms: ['filestor call <operation-id> [--input <json> | --input @<file> | --input -] [--confirm] [--capture] [--retry] [--timeout-ms <n>]'
      + ' [--output <path> [--overwrite]]'],
    options: { '--input': 'The operation input as one JSON object with path, query, headers and body members: inline, @<file> or - for stdin.'
        + ' Omitted means {}. operations describe lists the members as input.',
      '--confirm': 'Acknowledge an operation with write risk. It is not authorization.',
      '--capture': 'Write the full result to the capture directory set by FILESTOR_CAPTURE_DIR.',
      '--retry': retry, '--timeout-ms': timeout,
      '--output': 'The local file for a binary stream result.', '--overwrite': 'Replace an existing file at --output.' } },
  { path: ['upload'], summary: 'Upload one local file into a server directory.',
    forms: ['filestor upload --file <local> --target-dir <dir> [--name <filename>] [--overwrite] --confirm [--timeout-ms <n>]'],
    options: { '--file': 'The local file to upload.', '--target-dir': 'The server directory: ' + serverPath + ', for example r2://acme-files/projects.',
      '--name': 'The stored filename; defaults to the local file name.', '--overwrite': 'Replace a server file of the same name.',
      '--confirm': 'Acknowledge the write. Required.', '--timeout-ms': 'Deadline for the whole upload in milliseconds, 1 to 86400000.' } },
  { path: ['download'], summary: 'Download one server file to a local file.',
    forms: ['filestor download --path <path> --output <local> [--overwrite] [--max-bytes <n>] [--capture] [--retry] [--timeout-ms <n>]'],
    options: { '--path': 'The server file: ' + serverPath + ', for example r2://acme-files/projects/report.pdf.', '--output': 'The local destination file.',
      '--overwrite': 'Replace an existing local file.',
      '--max-bytes': 'Fail instead of writing more than this many bytes.',
      '--capture': 'Write a signed redirect to the capture directory set by FILESTOR_CAPTURE_DIR.', '--retry': retry, '--timeout-ms': timeout } },
  { path: ['list'], summary: 'List one server directory, following page cursors.',
    forms: ['filestor list --path <dir> [--sort <s>] [--order <o>] [--page-size <n>] [--max-pages <n>] [--cursor <c>] [--retry] [--timeout-ms <n>]'],
    options: { '--path': 'The server directory: ' + serverPath + ', for example r2://acme-files/projects.',
      '--sort': 'The sort field, one of: ' + listSorts.join(', ') + '.', '--order': 'The sort order, one of: ' + listOrders.join(', ') + '.',
      '--page-size': `Entries per page, ${listPageSizes.min} to ${listPageSizes.max}; the server default is ${listPageSizes.serverDefault}.`,
      '--max-pages': `Stop after this many pages, ${listMaxPages.min} to ${listMaxPages.max}; default ${listMaxPages.default}.`,
      '--cursor': 'An opaque cursor from an earlier listing to resume from.', '--retry': retry, '--timeout-ms': timeout } },
  // FIX-68: where the context is in the envelope, and how to delete a refused image's asset.
  { path: ['board', 'context'], summary: 'Print the bounded work context of one Board issue, with its ID and revisions for writes.'
      + ' The context is the result member itself, not result.data as in call: result.issue.id and result.issue.revisions are the write'
      + ' handles, result.openQuestion.commentId names the open question (openQuestion is null when there is none) and result.comments'
      + ' holds the newest comments. For example: filestor board context <board-id> <issue-id> | jq .result.issue.revisions',
    forms: ['filestor board context <board-id> <issue-id> [--timeout-ms <n>]'], options: { '--timeout-ms': timeout } },
  { path: ['board', 'upload-image'], summary: 'Upload one local PNG, JPEG or WebP image to a Board issue.'
      + ' A refusal after the server reserved an asset (such as 415 BOARD_IMAGE_UNSUPPORTED, 422 BOARD_IMAGE_INVALID, or 413'
      + ' BOARD_IMAGE_TOO_LARGE raised while decoding) leaves a failed asset, and its error carries conflict.assetId.'
      + ' Delete that asset with filestor call boardAssets.delete --confirm, whose --input path member holds boardId, issueId and assetId;'
      + ' it takes no Idempotency-Key. A 413 from the size check before the reservation has no conflict and leaves no asset.',
    forms: ['filestor board upload-image <board-id> <issue-id> --file <local> --idempotency-key <uuid> [--name <filename>] --confirm [--timeout-ms <n>]'],
    options: { '--file': 'The local image file.', '--idempotency-key': 'A UUID you generate once per image; repeat it only to repeat the same upload.',
      '--name': 'The stored filename; defaults to the local file name.', '--confirm': 'Acknowledge the write. Required.',
      '--timeout-ms': 'Deadline for the whole upload in milliseconds, 1 to 86400000.' } },
  { path: ['skill', 'install'], summary: 'Install or upgrade an agent skill. The package ships filestor-board.',
    forms: ['filestor skill install <skill> --target claude-code|codex [--project] [--confirm] [--force]'], options: skillOptions },
  { path: ['skill', 'uninstall'], summary: 'Remove an installed agent skill.',
    forms: ['filestor skill uninstall <skill> --target claude-code|codex [--project] [--confirm] [--force]'], options: skillOptions },
  { path: ['skill', 'status'], summary: 'Report the installed filestor-board skill in every product and scope.',
    forms: ['filestor skill status'], options: {} },
];
const helpForms = ['filestor <command> --help', 'filestor --help', 'filestor --version'];

/** The environment variables the binary reads, by name with a fixed meaning
 * and never a value (FIX-49). Top-level help prints them; a test keeps the
 * names equal to the `FILESTOR_*` variables the composition root reads. */
export const environmentHelp = {
  required: {
    FILESTOR_BASE_URL: 'The Filestor server origin, with no path. Required by call, operations check, upload, download, list and the board commands;'
      + ' the skill commands do not use it, and discovery, --help and --version read no environment.',
    FILESTOR_API_TOKEN: 'The API token sent as a bearer credential. Every operation that needs authentication needs it; without it only unauthenticated operations run.',
  },
  optional: {
    FILESTOR_CLIENT_LABEL: 'The Filestor-Client label sent beside the token, name[/version]. Defaults to filestor-cli.',
    FILESTOR_CONTEXT_REVISION: 'Revision of private agent instructions reviewed for this task.',
    FILESTOR_CAPTURE_DIR: 'The private directory that --capture writes full results to.',
    FILESTOR_FRONTEND_ORIGIN: 'The web app origin reported when an operation needs a browser.',
    FILESTOR_ALLOW_LOCALHOST_HTTP: 'Set to 1 to admit an http base URL on a loopback host, for local development.',
  },
} as const;

/** The flag a usage error may name (FIX-56): the help table's own literal
 * spelled exactly like `word`, or undefined. The name printed is therefore
 * always one of these fixed literals, never argv text. */
export function flagNamed(word: string | undefined): string | undefined {
  return commandHelp.flatMap(entry => Object.keys(entry.options)).find(name => name === word);
}

/** `--help` or `-h` anywhere selects help, which never executes anything. */
export const helpRequested = (argv: readonly string[]): boolean => argv.some(word => word === '--help' || word === '-h');

/** `--version` or `-V` as the only argument selects the version (FIX-49).
 * Anywhere else it is an unknown flag. Help is selected first, so
 * `--version --help` is help for no command: a usage error. */
export const versionRequested = (argv: readonly string[]): boolean => argv.length === 1 && (argv[0] === '--version' || argv[0] === '-V');

/** The commands argv names: the one command its first two words select, every
 * command of a group named by its first word alone (`board`, `operations`,
 * `skill`), or none. Only fixed command words are compared; nothing is echoed. */
function selected(argv: readonly string[]): readonly CommandHelp[] {
  const words = argv.filter(word => word !== '--help' && word !== '-h');
  const group = commandHelp.filter(entry => entry.path.at(0) === words.at(0));
  const exact = group.filter(entry => entry.path.every((word, index) => words.at(index) === word));
  return exact.length > 0 ? exact : group;
}
const formsOf = (entries: readonly CommandHelp[]): string[] => entries.flatMap(entry => entry.forms);

/** The command-word position a usage error names when the word is absent
 * (FIX-70): `command` for `filestor` alone (the `<command>` of
 * `filestor <command> --help`), `subcommand` for a group word alone
 * (`filestor board`, `filestor operations`, `filestor skill`). */
export type CommandWord = 'command' | 'subcommand';
export type CommandRefusal = { readonly reason: 'unknown'; readonly flag?: string } | { readonly reason: 'missing'; readonly argument: CommandWord };

/** The refusal of argv whose command words select no command, or undefined
 * when they select one. A first word that is not a command or group word, or
 * a group word (`board`, `operations`, `skill`) followed by a word that is
 * none of the group's subcommands, is `unknown` (FIX-58); the refused word is
 * named only through `flagNamed`, so the result holds fixed literals. No
 * word at all, or a group word with nothing after it, is `missing`, naming
 * the absent position (FIX-70). Help words are ignored, as in `selected`; the
 * usage forms the error carries already list the valid commands. */
export function commandRefusal(argv: readonly string[]): CommandRefusal | undefined {
  const words = argv.filter(word => word !== '--help' && word !== '-h');
  const first = words.at(0), second = words.at(1);
  if (first === undefined) return { reason: 'missing', argument: 'command' };
  const group = commandHelp.filter(entry => entry.path.at(0) === first);
  let refused: string | undefined;
  if (group.length === 0) refused = first;
  else if (group.some(entry => entry.path.length === 1)) return undefined;
  else if (second === undefined) return { reason: 'missing', argument: 'subcommand' };
  else if (!group.some(entry => entry.path.at(1) === second)) refused = second;
  else return undefined;
  const flag = flagNamed(refused);
  return flag === undefined ? { reason: 'unknown' } : { reason: 'unknown', flag };
}

/** The usage forms a usage error carries: those of the command argv names,
 * or every form when argv names none. */
export function usageFor(argv: readonly string[]): string[] {
  const entries = selected(argv);
  return entries.length > 0 ? formsOf(entries) : [...formsOf(commandHelp), ...helpForms];
}

/** Help for argv that requests it: every form and the environment variables
 * for `filestor --help` (or `-h`), the forms and details of the command argv names, or undefined when
 * argv names no command, which is a usage error. */
export interface HelpTopic {
  readonly commands: readonly string[];
  readonly environment?: typeof environmentHelp;
  readonly details?: readonly { readonly command: string; readonly summary: string; readonly options: Readonly<Record<string, string>> }[];
}
export function helpFor(argv: readonly string[]): HelpTopic | undefined {
  if (argv.every(word => word === '--help' || word === '-h')) return { commands: [...formsOf(commandHelp), ...helpForms], environment: environmentHelp };
  const entries = selected(argv);
  if (entries.length === 0) return undefined;
  return { commands: formsOf(entries),
    details: entries.map(entry => ({ command: 'filestor ' + entry.path.join(' '), summary: entry.summary, options: entry.options })) };
}
