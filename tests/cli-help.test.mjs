import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { args, catalog, cliEnvironment, errorEnvelope, helpers, networkSentinel, runCli, tokenSentinel, usage } from './fixtures/cli-package.mjs';

// Command help and usage errors (FIX-41; docs/design/cli-discovery.md
// "Command help and usage errors"), over the actual sources and the real
// composition root. The help table must cover every command and flag the
// argument grammar accepts, so the two cannot drift apart again.
const key = (path) => path.join(' ');
// Discovery's own commands and flags; every other command is an execution
// command, whose paths and flags `args.ts` exports.
const discoveryFlags = new Map([['operations list', ['--domain']], ['operations describe', []], ['operations domains', []]]);
const flagsOf = (text) => [...new Set(text.match(/--[a-z][a-z-]*/g) ?? [])].sort();

test('help lists exactly the commands the argument grammar accepts', () => {
  const help = usage.commandHelp.map(entry => key(entry.path));
  assert.equal(new Set(help).size, help.length);
  assert.deepEqual([...help].sort(), [...discoveryFlags.keys(), ...args.executionPaths.map(([path]) => key(path))].sort());
  // Each execution path selects its command; help never does.
  for (const [path, command] of args.executionPaths) {
    assert.equal(args.executionCommand([...path]), command);
    assert.equal(args.executionCommand([...path, 'x', '--help']), undefined);
    assert.equal(args.executionCommand([...path, '-h']), undefined);
  }
  for (const path of discoveryFlags.keys()) assert.equal(args.executionCommand(path.split(' ')), undefined);
  // The version flag belongs to discovery too (FIX-49).
  for (const flag of ['--version', '-V']) assert.equal(args.executionCommand([flag]), undefined);
  // Every grammar with flags belongs to a listed command.
  for (const command of args.commandFlags.keys()) assert(help.includes(command), command);
});

test('each command lists exactly the flags its grammar accepts, in its forms and its option meanings', () => {
  for (const entry of usage.commandHelp) {
    const command = key(entry.path);
    const grammar = [...(discoveryFlags.get(command) ?? args.commandFlags.get(command) ?? [])].sort();
    assert.deepEqual(flagsOf(entry.forms.join(' ')), grammar, command);
    assert.deepEqual(Object.keys(entry.options).sort(), grammar, command);
    assert(entry.forms.every(form => form.startsWith('filestor ' + command)), command);
    assert(entry.summary.length > 0 && Object.values(entry.options).every(text => text.length > 0), command);
  }
});

// FIX-60: the file commands say what a server path is, and list's --sort
// and --order name exactly the contract's values.
test('file command help names root paths and the contract\'s sort values', () => {
  const options = (command) => usage.commandHelp.find(entry => key(entry.path) === command).options;
  for (const [command, flag] of [['list', '--path'], ['upload', '--target-dir'], ['download', '--path']]) {
    const text = options(command)[flag];
    assert(text.includes('storage root') && text.includes('roots.list') && text.includes('(not /)') && text.includes('r2://acme-files/projects'), command);
  }
  const enumOf = (name) => catalog['files.listPage'].parameters.find(parameter => parameter.in === 'query' && parameter.name === name).schema.enum;
  assert.deepEqual(usage.listSorts, enumOf('sort'));
  assert.deepEqual(usage.listOrders, enumOf('order'));
  assert.equal(options('list')['--sort'], 'The sort field, one of: ' + enumOf('sort').join(', ') + '.');
  assert.equal(options('list')['--order'], 'The sort order, one of: ' + enumOf('order').join(', ') + '.');
});

// FIX-64: list's --page-size and --max-pages state their ranges, which are
// the contract's `limit` bounds and the iterator's `maxPages` bounds.
test('list help states the page size and page bound ranges of the contract and the iterator', () => {
  const options = usage.commandHelp.find(entry => key(entry.path) === 'list').options;
  const limit = catalog['files.listPage'].parameters.find(parameter => parameter.in === 'query' && parameter.name === 'limit').schema;
  assert.deepEqual(usage.listPageSizes, { min: limit.minimum, max: limit.maximum, serverDefault: limit.default });
  assert.equal(options['--page-size'], `Entries per page, ${limit.minimum} to ${limit.maximum}; the server default is ${limit.default}.`);
  const { min, max, default: fallback } = usage.listMaxPages;
  assert.equal(options['--max-pages'], `Stop after this many pages, ${min} to ${max}; default ${fallback}.`);
  // The iterator admits exactly this range (it is lazy, so nothing is sent).
  const client = { call: () => assert.fail('no request expected') };
  for (const maxPages of [min, max]) helpers.directoryPages(client, { path: '/a' }, { maxPages });
  for (const maxPages of [min - 1, max + 1]) assert.throws(() => helpers.directoryPages(client, { path: '/a' }, { maxPages }), { code: 'INVALID_OPTIONS' });
  // An omitted bound stops after the stated default.
  let calls = 0;
  const endless = { call: async () => ({ kind: 'data', status: 200, data: { entries: [], nextCursor: `c${calls += 1}` }, headers: {} }) };
  return (async () => {
    await assert.rejects(async () => { for await (const page of helpers.directoryPages(endless, { path: '/a' })) void page; }, { code: 'PAGE_LIMIT_EXCEEDED' });
    assert.equal(calls, fallback);
  })();
});

// FIX-68: board context help says where the context is in the envelope, with
// a jq example; board upload-image help says how to delete a refused image's
// asset, naming exactly boardAssets.delete's input members.
test('board help names the context paths and the failed image cleanup', () => {
  const summary = (command) => usage.commandHelp.find(entry => key(entry.path) === command).summary;
  const context = summary('board context');
  for (const text of ['not result.data as in call', 'result.issue.id', 'result.issue.revisions', 'result.openQuestion.commentId',
    'openQuestion is null when there is none', 'result.comments', 'filestor board context <board-id> <issue-id> | jq .result.issue.revisions']) {
    assert(context.includes(text), text);
  }
  const image = summary('board upload-image');
  for (const text of ['415 BOARD_IMAGE_UNSUPPORTED', '422 BOARD_IMAGE_INVALID', '413 BOARD_IMAGE_TOO_LARGE raised while decoding', 'conflict.assetId',
    'filestor call boardAssets.delete --confirm', 'it takes no Idempotency-Key',
    'A 413 from the size check before the reservation has no conflict and leaves no asset']) {
    assert(image.includes(text), text);
  }
  // The named members are exactly the operation's input: path parameters
  // only, no header and no body; and the write needs --confirm.
  const members = image.match(/--input path member holds (\w+), (\w+) and (\w+);/).slice(1);
  const operation = catalog['boardAssets.delete'];
  assert.deepEqual([...members].sort(), operation.parameters.filter(parameter => parameter.in === 'path').map(parameter => parameter.name).sort());
  assert.deepEqual(operation.parameters.filter(parameter => parameter.in !== 'path'), []);
  assert.equal(operation.requestBody, undefined);
  assert(operation['x-filestor-risk'].includes('write'));
});

// FIX-56: a usage error names a flag only by a literal of this table.
test('flagNamed returns the help table literal for exactly the flags some command accepts', () => {
  const every = [...new Set([...discoveryFlags.values(), ...args.commandFlags.values()].flat())].sort();
  for (const flag of every) assert.equal(usage.flagNamed(flag), flag);
  for (const word of [undefined, '', '--help', '-h', '--version', '-V', '--token', '--Timeout-ms', '--timeout-ms=5', ' --retry', 'retry', '-retry',
    'constructor', '__proto__', 'toString', tokenSentinel]) {
    assert.equal(usage.flagNamed(word), undefined, String(word));
  }
});

test('top-level help lists every form, and every command form appears in it once', () => {
  const all = usage.helpFor(['--help']).commands;
  assert.deepEqual(all, [...usage.commandHelp.flatMap(entry => entry.forms), 'filestor <command> --help', 'filestor --help', 'filestor --version']);
  assert.deepEqual(usage.helpFor(['-h']), usage.helpFor(['--help']));
  assert.equal(new Set(all).size, all.length);
});

test('top-level help names exactly the FILESTOR_* variables the composition root reads, with no value', async () => {
  const root = await readFile(new URL('../bin/filestor.mjs', import.meta.url), 'utf8');
  const read = [...new Set([...root.matchAll(/process\.env\.(FILESTOR_[A-Z_]+)/g)].map(match => match[1]))].sort();
  const { environment } = usage.helpFor(['--help']);
  assert.deepEqual([...Object.keys(environment.required), ...Object.keys(environment.optional)].sort(), read);
  assert.deepEqual(Object.keys(environment.required), ['FILESTOR_BASE_URL', 'FILESTOR_API_TOKEN']);
  for (const text of [...Object.values(environment.required), ...Object.values(environment.optional)]) {
    assert(text.length > 0 && !/https?:\/\/|fst_pat|'|"/.test(text), text);
  }
  // Only top-level help carries it.
  assert.equal(usage.helpFor(['call', '--help']).environment, undefined);
});

test('--version and operations domains read no environment and make no network call', async () => {
  const preload = await networkSentinel(null);
  const env = cliEnvironment({ FILESTOR_BASE_URL: 'http://api.example/' + tokenSentinel, FILESTOR_API_TOKEN: tokenSentinel });
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const argv of [['--version'], ['-V']]) {
    const result = await runCli(argv, { env, preload });
    assert.deepEqual([result.code, result.stderr, result.timedOut], [0, '', false], JSON.stringify(argv));
    assert.equal(JSON.parse(result.stdout).sdkVersion, manifest.version);
    assert(!result.stdout.includes(tokenSentinel));
  }
  const domains = await runCli(['operations', 'domains'], { env, preload });
  assert.deepEqual([domains.code, domains.stderr], [0, '']);
  assert.equal(JSON.parse(domains.stdout).domains.reduce((total, entry) => total + entry.operations, 0), 231);
  // An unknown domain lists the valid ones, never the argument.
  const unknown = await runCli(['operations', 'list', '--domain', 'board'], { env, preload });
  assert.deepEqual([unknown.code, unknown.stdout], [2, '']);
  assert.deepEqual(JSON.parse(unknown.stderr).error.domains, JSON.parse(domains.stdout).domains.map(entry => entry.domain));
});

test('help needs no configuration, reads no environment and makes no network call', async () => {
  const preload = await networkSentinel(null);
  // An invalid configuration that `call` would refuse with INVALID_CONFIG.
  const env = cliEnvironment({ FILESTOR_BASE_URL: 'http://api.example/' + tokenSentinel, FILESTOR_API_TOKEN: tokenSentinel });
  for (const [argv, command] of [[['call', '--help'], 'filestor call'], [['call', 'system.health', '-h'], 'filestor call'],
    [['operations', 'check', 'system.health', '--help'], 'filestor operations check'], [['upload', '--help'], 'filestor upload'],
    [['download', '-h'], 'filestor download'], [['list', '--help'], 'filestor list'], [['board', 'context', '--help'], 'filestor board context'],
    [['skill', 'status', '--help'], 'filestor skill status'], [['skill', 'install', '-h'], 'filestor skill install']]) {
    const result = await runCli(argv, { env, preload });
    assert.deepEqual([result.code, result.stderr, result.timedOut], [0, '', false], JSON.stringify(argv));
    const value = JSON.parse(result.stdout);
    assert.deepEqual(value.details.map(detail => detail.command), [command]);
    assert(!result.stdout.includes(tokenSentinel));
  }
  for (const [argv, commands] of [[['board', '--help'], ['filestor board context', 'filestor board upload-image']], [['skill', '-h'], ['filestor skill install', 'filestor skill uninstall',
    'filestor skill status']]]) {
    const result = await runCli(argv, { env, preload });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).details.map(detail => detail.command), commands);
  }
});

test('a bare or incomplete command is a usage error that carries its usage forms', async () => {
  const preload = await networkSentinel(null);
  const env = cliEnvironment({ FILESTOR_BASE_URL: 'https://api.filestor.example' });
  const contextForms = ['filestor board context <board-id> <issue-id> [--timeout-ms <n>]'];
  const imageForms = ['filestor board upload-image <board-id> <issue-id> --file <local> --idempotency-key <uuid> [--name <filename>] --confirm [--timeout-ms <n>]'];
  const skillForms = usage.commandHelp.filter(entry => entry.path[0] === 'skill').flatMap(entry => entry.forms);
  const installForms = ['filestor skill install <skill> --target claude-code|codex [--project] [--confirm] [--force]'];
  const missing = (argument) => ({ reason: 'missing', argument });
  // FIX-63: discovery, execution and skill usage errors share one envelope:
  // code, exitCode, operationId (null) and outcomeUnknown (false, nothing was
  // sent). A missing positional argument, or a flag in its place, names the
  // first such position from the usage form; a missing command word names
  // `command` or `subcommand` (FIX-70).
  for (const [argv, forms, refusal = {}] of [[['board'], [...contextForms, ...imageForms], missing('subcommand')], [['skill'], skillForms, missing('subcommand')],
    [['operations'], usage.commandHelp.filter(entry => entry.path[0] === 'operations').flatMap(entry => entry.forms), missing('subcommand')],
    [[], usage.helpFor(['--help']).commands, missing('command')],
    [['operations', 'describe'], ['filestor operations describe <operation-id>'], missing('operation-id')],
    [['operations', 'describe', '--input'], ['filestor operations describe <operation-id>'], missing('operation-id')],
    [['operations', 'check'], ['filestor operations check <operation-id>'], missing('operation-id')],
    [['call', '--confirm'], usage.commandHelp.find(entry => entry.path.join(' ') === 'call').forms, missing('operation-id')],
    [['board', 'context'], contextForms, missing('board-id')], [['board', 'context', 'b'], contextForms, missing('issue-id')],
    [['board', 'context', 'b', 'i', '--retry'], contextForms, { reason: 'unknown', flag: '--retry' }],
    [['board', 'upload-image', 'b', '--file', 'red.png', '--idempotency-key', 'k', '--confirm'], imageForms, missing('issue-id')],
    [['skill', 'install'], installForms, missing('skill')], [['skill', 'install', '--target', 'codex'], installForms, missing('skill')],
    [['skill', 'status', 'extra'], ['filestor skill status'], { reason: 'unknown' }]]) {
    const result = await runCli(argv, { env, preload });
    assert.deepEqual(errorEnvelope(result, 2), { code: 'USAGE', exitCode: 2, operationId: null, ...refusal, usage: forms, outcomeUnknown: false },
      JSON.stringify(argv));
  }
  // An unknown command or skill subcommand cites every form of its group, or every form, with `reason:"unknown"` (FIX-58).
  const unknown = await runCli(['calls'], { env, preload });
  assert.deepEqual(errorEnvelope(unknown, 2), { code: 'USAGE', exitCode: 2, operationId: null, reason: 'unknown', usage: usage.helpFor(['--help']).commands,
    outcomeUnknown: false });
  const subcommand = await runCli(['skill', 'remove', 'filestor-board'], { env, preload });
  assert.deepEqual(errorEnvelope(subcommand, 2), { code: 'USAGE', exitCode: 2, operationId: null, reason: 'unknown', usage: skillForms, outcomeUnknown: false });
  // The fifth retest's other short envelopes: an unknown subcommand, an extra argument and an unknown domain.
  for (const [argv, fields] of [[['operations', 'bogus'], { reason: 'unknown' }], [['--version', 'extra'], { reason: 'unknown' }],
    [['operations', 'list', '--domain', 'board'], { reason: 'invalid', flag: '--domain' }]]) {
    const error = errorEnvelope(await runCli(argv, { env, preload }), 2);
    assert.deepEqual([error.code, error.operationId, error.reason, error.flag, error.outcomeUnknown], ['USAGE', null, fields.reason, fields.flag, false]);
  }
});

// FIX-58: a name outside a closed list gets one specific refusal in every
// command, never echoing the name: an operation ID is UNKNOWN_OPERATION
// (exit 2) in describe, check and call; a skill name or target lists the
// valid constants.
test('unknown operation IDs, skill names and targets get specific refusals in every command', async () => {
  const preload = await networkSentinel(null);
  const env = cliEnvironment({ FILESTOR_BASE_URL: 'https://api.filestor.example' });
  const sentinel = 'synthetic-name-DO-NOT-REFLECT.op';
  for (const argv of [['operations', 'describe', sentinel], ['operations', 'check', sentinel], ['call', sentinel]]) {
    const result = await runCli(argv, { env, preload });
    // FIX-63: the same envelope from discovery and execution.
    assert.deepEqual(errorEnvelope(result, 2), { code: 'UNKNOWN_OPERATION', exitCode: 2, operationId: null, outcomeUnknown: false }, JSON.stringify(argv));
    assert(!result.stderr.includes('DO-NOT-REFLECT'));
  }
  const skillForms = ['filestor skill install <skill> --target claude-code|codex [--project] [--confirm] [--force]'];
  for (const [argv, expected] of [
    [['skill', 'install', sentinel, '--target', 'claude-code'], { code: 'USAGE', exitCode: 2, operationId: null, reason: 'unknown', argument: 'skill',
      usage: skillForms, skills: ['filestor-board'], outcomeUnknown: false }],
    [['skill', 'install', 'filestor-board', '--target', sentinel], { code: 'USAGE', exitCode: 2, operationId: null, reason: 'invalid', flag: '--target',
      usage: skillForms, targets: ['claude-code', 'codex'], outcomeUnknown: false }]]) {
    const result = await runCli(argv, { env, preload });
    assert.deepEqual(errorEnvelope(result, 2), expected, JSON.stringify(argv));
    assert.deepEqual(Object.keys(JSON.parse(result.stderr).error), Object.keys(expected), JSON.stringify(argv));
    assert(!result.stderr.includes('DO-NOT-REFLECT'));
  }
});

// FIX-70: a missing command word is named by its position; an unknown word
// keeps FIX-58's refusal; a word that selects a command is no refusal.
test('commandRefusal names a missing command word and keeps unknown words', () => {
  for (const [argv, expected] of [[[], { reason: 'missing', argument: 'command' }], [['board'], { reason: 'missing', argument: 'subcommand' }],
    [['operations'], { reason: 'missing', argument: 'subcommand' }], [['skill'], { reason: 'missing', argument: 'subcommand' }],
    [['board', '--help'], { reason: 'missing', argument: 'subcommand' }], [['board', 'nope'], { reason: 'unknown' }],
    [['board', '--retry'], { reason: 'unknown', flag: '--retry' }], [['bogus'], { reason: 'unknown' }], [['call'], undefined],
    [['board', 'context'], undefined], [['operations', 'list'], undefined], [['skill', 'status', 'extra'], undefined]]) {
    assert.deepEqual(usage.commandRefusal(argv), expected, JSON.stringify(argv));
  }
});

// FIX-63: each positional argument name a usage error can report is spelled
// `<name>` in the usage forms of every command that reports it.
test('every missing-argument name appears in its command\'s usage forms', () => {
  const formsOf = (words) => usage.commandHelp.find(entry => entry.path.join(' ') === words).forms;
  for (const [words, names] of [['call', ['operation-id']], ['operations check', ['operation-id']], ['operations describe', ['operation-id']],
    ['board context', ['board-id', 'issue-id']], ['board upload-image', ['board-id', 'issue-id']], ['skill install', ['skill']],
    ['skill uninstall', ['skill']]]) {
    for (const name of names) assert(formsOf(words).every(form => form.includes('<' + name + '>')), words + ' ' + name);
  }
  for (const [argv, name] of [[['call'], 'operation-id'], [['operations', 'check'], 'operation-id'], [['board', 'context'], 'board-id'],
    [['board', 'context', 'b'], 'issue-id'], [['board', 'upload-image', 'b'], 'issue-id'], [['skill', 'install'], 'skill']]) {
    const parser = { call: args.parseCall, check: args.parseCheck, board: args.parseBoardContext, 'board-image': args.parseBoardImage,
      skill: args.parseSkill }[args.executionCommand(argv)];
    assert.deepEqual(parser(argv), { ok: false, argument: name, reason: 'missing' }, JSON.stringify(argv));
  }
});
