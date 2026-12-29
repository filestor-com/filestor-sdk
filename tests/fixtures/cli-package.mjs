import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdtemp, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

// Transpiles every actual source module (no logic is substituted) into a
// temporary package tree named @filestor/sdk, in a path containing spaces,
// with the real composition root at bin/filestor.mjs. The root resolves
// `@filestor/sdk` and `@filestor/sdk/contract` by package self-reference,
// exactly as an installed package does. CLI execution design section 10.
const root = new URL('../../', import.meta.url);
const directory = await mkdtemp(path.join(os.tmpdir(), 'filestor cli package '));
process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
export const packageRoot = path.join(directory, 'filestor sdk');

async function sources(relative) {
  const result = [];
  for (const entry of await readdir(new URL('src/' + relative, root), { withFileTypes: true })) {
    const name = relative ? relative + '/' + entry.name : entry.name;
    if (entry.isDirectory()) result.push(...await sources(name));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) result.push(name);
  }
  return result;
}
for (const file of await sources('')) {
  const text = await readFile(new URL('src/' + file, root), 'utf8');
  const output = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }, reportDiagnostics: true });
  assert.deepEqual(output.diagnostics, [], file);
  const target = path.join(packageRoot, 'dist', file.replace(/\.ts$/, '.js'));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, output.outputText);
}
const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
  name: manifest.name, version: manifest.version, private: true, type: 'module', exports: manifest.exports, bin: manifest.bin,
}));
await mkdir(path.join(packageRoot, 'bin'));
export const bin = path.join(packageRoot, 'bin', 'filestor.mjs');
await copyFile(new URL('bin/filestor.mjs', root), bin);
// The packaged filestor-board workflow source, where the binary reads it (board-skill.md section 3).
await mkdir(path.join(packageRoot, 'skills', 'filestor-board'), { recursive: true });
await copyFile(new URL('skills/filestor-board/SKILL.src.md', root), path.join(packageRoot, 'skills', 'filestor-board', 'SKILL.src.md'));

const load = (name) => import(pathToFileURL(path.join(packageRoot, 'dist', name)).href);
export const args = await load('cli/args.js');
export const config = await load('cli/config.js');
export const admission = await load('cli/admission.js');
export const run = await load('cli/run.js');
export const project = await load('cli/project.js');
/** The query scalar mapping of `call` (cli-execution.md section 2.3.1). */
export const query = await load('cli/query.js');
export const input = await load('cli/node/input.js');
export const capture = await load('cli/node/capture.js');
export const discovery = await load('cli/discovery.js');
/** The command help table (FIX-41). */
export const usage = await load('cli/usage.js');
export const transfer = await load('cli/transfer.js');
/** `filestor board context` (board-agent-workflow.md section 3). */
export const board = await load('cli/board.js');
/** The filestor-board skill renderer (board-skill.md section 2). */
export const skill = await load('cli/skill.js');
/** The skill installer and its filesystem port (board-skill.md section 3). */
export const install = await load('cli/install.js');
export const skillFiles = await load('cli/node/skill-files.js');
export const sdk = await load('client/index.js');
/** The `@filestor/sdk/helpers` entry, which the CLI's pure modules import. */
export const helpers = await load('helpers/index.js');
/** The `@filestor/sdk/node` entry the composition root wires as the transfer port. */
export const nodeHelpers = await load('node/index.js');
export const { operationCatalog: catalog, schemaComponents: components } = await load('contract.js');
export const scratch = path.join(directory, 'scratch files');
await mkdir(scratch);

/**
 * A parent for capture directories with a trusted ancestor chain
 * (docs/design/cli-execution.md section 6.2), or undefined when none is
 * available, with the reason. `os.tmpdir()` is normally world-writable and
 * is refused by design, so the parent lives under this checkout's ignored
 * `node_modules/.cache`, in a path containing spaces. Every ancestor must be
 * a real directory owned by root or the current user and not writable by
 * group or others; this oracle is independent of src/cli/node/capture.ts.
 * Never used on Windows.
 */
export async function trustedCaptureParent() {
  if (process.platform === 'win32') return { parent: undefined, reason: 'Windows has no POSIX capture sink' };
  const base = path.join(fileURLToPath(root), 'node_modules', '.cache', 'filestor capture tests');
  await mkdir(base, { recursive: true, mode: 0o700 });
  await chmod(base, 0o700);
  const uid = process.getuid();
  const parts = base.split('/').filter(Boolean);
  for (const ancestor of ['/', ...parts.map((_, index) => '/' + parts.slice(0, index + 1).join('/'))]) {
    const info = await lstat(ancestor);
    if (info.isSymbolicLink() || !info.isDirectory() || (info.uid !== 0 && info.uid !== uid) || (info.mode & 0o022) !== 0) {
      return { parent: undefined, reason: 'the checkout has no trusted ancestor chain for capture directories' };
    }
  }
  if (await realpath(base) !== base) return { parent: undefined, reason: 'the checkout path is not canonical' };
  const parent = await mkdtemp(path.join(base, 'run '));
  await chmod(parent, 0o700);
  process.once('exit', () => rmSync(parent, { recursive: true, force: true }));
  return { parent, reason: undefined };
}

/** A new, empty capture directory (mode 0700) under the trusted parent. */
export async function captureDirectory(parent, name = 'capture') {
  const directory = await mkdtemp(path.join(parent, name + ' '));
  await chmod(directory, 0o700);
  return directory;
}

/** A contract-valid one-time signup token (43 URL-safe characters) that
 * carries `sentinel`, for `signup.verifyCode` 200 bodies. */
export const signupToken = (sentinel) => (sentinel + '-'.repeat(43)).slice(0, 43);

/** A contract-valid `setup.create` 201 body whose personal data carries `sentinel`. */
export function setupCreated(sentinel) {
  const at = '2026-01-01T00:00:00.000Z';
  return {
    user: { id: 'u1', name: sentinel, email: sentinel + '@example.com', emailVerified: false, image: null, createdAt: at, updatedAt: at, role: null,
      banned: null, banReason: null, banExpires: null, username: 'owner', displayUsername: null, appRole: 'app_admin', twoFactorEnabled: false },
    organization: { id: 'o1', name: sentinel, slug: 'org', logo: null, createdAt: at,
      members: [{ id: 'm1', organizationId: 'o1', userId: 'u1', role: 'owner', createdAt: at }] },
  };
}

export const tokenSentinel = 'synthetic-TOKEN-SENTINEL-do-not-reflect';
/** The five public reads the execution core (PR 1) admitted: no sensitive
 * input or output, no write and a JSON success only. */
export const publicReads = ['auth.getConfig', 'auth.ok', 'setup.getStatus', 'stripe.getConfig', 'system.health'];
/** The 20 operations admitted without capture: the 25 public operations
 * (24 at base, plus SDK update PR 7's auth.resetPasswordRecovery) less the
 * browser-continuation refusal of `stripe.createSignupCheckout` and the four
 * other capture-required operations, which need `--capture` and a usable
 * POSIX capture directory (PR 3). */
export const admitted = ['auth.getConfig', 'auth.getPasswordResetContinuation', 'auth.isUsernameAvailable', 'auth.ok', 'auth.requestPasswordReset',
  'auth.resetPassword', 'auth.resetPasswordRecovery', 'invitation.get', 'publish.getPublicAssetByDomain', 'publish.getPublicAssetBySlug', 'publish.getPublicAssetByToken',
  'publish.getPublicPageByDomain', 'publish.getPublicPageBySlug', 'publish.getPublicPageByToken', 'setup.getStatus', 'shares.getPublicInfo',
  'signup.getIntent', 'signup.sendVerification', 'stripe.getConfig', 'system.health'];
/** The four capture-required public operations admitted with `--capture`
 * when a POSIX capture directory is configured (PR 3). */
export const captureAdmitted = ['setup.create', 'shares.getPublicDownload', 'signup.createEmailIntent', 'signup.verifyCode'];

/**
 * A preload that admits only TCP connections and fetches to 127.0.0.1 on
 * `port` (or nothing when `port` is null). Any other attempt throws and
 * makes the process exit 97, even when the attempt is caught.
 */
export async function networkSentinel(port) {
  const file = path.join(directory, `network sentinel ${port ?? 'none'}.mjs`);
  await writeFile(file, `
    import net from 'node:net'; import tls from 'node:tls'; import http from 'node:http'; import https from 'node:https';
    import dgram from 'node:dgram';
    const port = ${JSON.stringify(port)};
    let attempted = false;
    process.once('exit', () => { if (attempted) process.exitCode = 97; });
    const blocked = () => { attempted = true; throw new Error('NETWORK_SENTINEL'); };
    const target = (args) => {
      const first = Array.isArray(args[0]) ? args[0][0] : args[0];
      return first !== null && typeof first === 'object' ? { port: Number(first.port), host: first.host } : { port: Number(first), host: args[1] };
    };
    const allowed = ({ port: p, host }) => port !== null && p === port && host === '127.0.0.1';
    for (const [owner, key] of [[net, 'connect'], [net, 'createConnection'], [net.Socket.prototype, 'connect']]) {
      const original = owner[key];
      owner[key] = function (...args) { return allowed(target(args)) ? original.apply(this, args) : blocked(); };
    }
    for (const [owner, key] of [[net.Server.prototype, 'listen'], [tls, 'connect'], [http, 'request'], [http, 'get'], [https, 'request'],
      [https, 'get'], [dgram, 'createSocket']]) owner[key] = blocked;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      return port !== null && url.origin === 'http://127.0.0.1:' + port ? originalFetch(input, init) : blocked();
    };
    globalThis.WebSocket = blocked;
  `);
  return file;
}

/** The base environment of a CLI subprocess: nothing is inherited. */
export function cliEnvironment(values = {}) {
  const env = { ...values };
  if (process.env.SYSTEMROOT !== undefined) env.SYSTEMROOT = process.env.SYSTEMROOT;
  return env;
}

/**
 * Spawns the composition root with `process.execPath` and no shell, after
 * the `imports` preloads (by default only `preload`).
 * `stdin` is written and closed when given; otherwise the pipe stays open
 * and idle until the child exits. `onSpawn` receives the child. `entry`
 * selects another composition root (the synthetic released-transfer
 * package of cli-transfer-package.mjs) and `cwd` its working directory.
 */
export function runCli(cliArgs, { env = cliEnvironment(), preload, imports = preload ? [preload] : [], stdin, onSpawn, timeoutMs = 15_000,
  entry = bin, cwd = scratch } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...imports.flatMap((file) => ['--import', pathToFileURL(file).href]), entry, ...cliArgs],
      { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [], stderr = [];
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    // The child may stop reading stdin early (a bounded refusal).
    child.stdin.on('error', () => {});
    if (stdin !== undefined) child.stdin.end(stdin);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      child.stdin.destroy();
      resolve({ code, signal, timedOut, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
    onSpawn?.(child);
  });
}

/**
 * A loopback node:http fixture on 127.0.0.1. `respond(request, response,
 * record)` answers; every request is recorded with its method, URL, raw
 * headers and body.
 */
export async function loopback(respond) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const record = { method: request.method, url: request.url, headers: request.headers, rawHeaders: request.rawHeaders,
        body: Buffer.concat(chunks).toString('utf8') };
      requests.push(record);
      respond(request, response, record);
    });
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port, requests, baseUrl: 'http://127.0.0.1:' + port,
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }),
  };
}

/** Answers with a JSON body. */
export function json(response, status, value, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(typeof value === 'string' ? value : JSON.stringify(value));
}

/** Parses the single error envelope on stderr of a failed run, with empty stdout. */
export function errorEnvelope(result, exitCode) {
  assert.equal(result.timedOut, false);
  assert.equal(result.signal, null);
  assert.equal(result.code, exitCode, result.stderr);
  assert.equal(result.stdout, '');
  assert(result.stderr.endsWith('\n') && result.stderr.indexOf('\n') === result.stderr.length - 1, result.stderr);
  const envelope = JSON.parse(result.stderr);
  assert.deepEqual(Object.keys(envelope), ['version', 'error']);
  assert.equal(envelope.version, 1);
  assert.equal(envelope.error.exitCode, exitCode);
  assert.equal(typeof envelope.error.outcomeUnknown, 'boolean');
  // FIX-63: every error envelope starts with the common members and ends with outcomeUnknown.
  assert.deepEqual(Object.keys(envelope.error).slice(0, 3), ['code', 'exitCode', 'operationId']);
  assert.equal(Object.keys(envelope.error).at(-1), 'outcomeUnknown');
  assert(envelope.error.operationId === null || typeof envelope.error.operationId === 'string');
  return envelope.error;
}

/** Parses the single result envelope on stdout of a successful run, with empty stderr. */
export function resultEnvelope(result, exitCode = 0) {
  assert.equal(result.timedOut, false);
  assert.equal(result.code, exitCode, result.stderr);
  assert.equal(result.stderr, '');
  assert(result.stdout.endsWith('\n') && result.stdout.indexOf('\n') === result.stdout.length - 1);
  const envelope = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(envelope), ['version', 'operationId', 'mode', 'result', 'outcome', 'partialFailure', 'projection', 'capture']);
  return envelope;
}
