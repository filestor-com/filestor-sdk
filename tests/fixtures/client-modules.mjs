import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { parseGeneratedCatalog } from '../../scripts/lib/catalog.mjs';

// Transpiles the actual client, helper and Node helper sources and generated validators (no logic is
// substituted) into a temporary module tree with the same relative layout.
const root = new URL('../../', import.meta.url);
const directory = await mkdtemp(path.join(os.tmpdir(), 'filestor-client-'));
process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
const sources = [
  ...(await readdir(new URL('src/client/', root))).filter((name) => name.endsWith('.ts')).map((name) => `client/${name}`),
  ...(await readdir(new URL('src/helpers/', root))).filter((name) => name.endsWith('.ts')).map((name) => `helpers/${name}`),
  ...(await readdir(new URL('src/node/', root))).filter((name) => name.endsWith('.ts')).map((name) => `node/${name}`),
  'generated/validators.ts',
  'generated/catalog.ts',
  'generated/input-schemas.ts',
  'contract.ts',
];
for (const file of sources) {
  const text = await readFile(new URL('src/' + file, root), 'utf8');
  const output = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }, reportDiagnostics: true });
  assert.deepEqual(output.diagnostics, [], file);
  const target = path.join(directory, file.replace(/\.ts$/, '.js'));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, output.outputText);
}
const load = (name) => import(pathToFileURL(path.join(directory, name)).href);
/** A fresh, separately evaluated copy of one compiled client module. */
export const freshImport = (name, tag) => import(pathToFileURL(path.join(directory, name)).href + '?' + encodeURIComponent(tag));
export const errors = await load('client/errors.js');
export const gate = await load('client/gate.js');
export const snapshot = await load('client/snapshot.js');
export const validate = await load('client/validate.js');
export const serialize = await load('client/serialize.js');
export const cookies = await load('client/cookies.js');
export const config = await load('client/config.js');
export const response = await load('client/response.js');
export const retry = await load('client/retry.js');
export const multipart = await load('client/multipart.js');
export const transport = await load('client/transport.js');
export const client = await load('client/index.js');
/** The pure transfer and pagination helpers (docs/design/transfer-helpers.md). */
export const helpers = await load('helpers/index.js');
/** The Node file helpers (`@filestor/sdk/node`) and their internal
 * file-system seams, for injected primitive results. */
export const nodeHelpers = await load('node/index.js');
export const nodeDestination = await load('node/destination.js');
export const nodeUpload = await load('node/upload-file.js');
export const nodeBoardImage = await load('node/board-image-file.js');
export const nodePaths = await load('node/paths.js');
/** The compiled module tree, for subprocess tests. */
export const compiledDirectory = directory;
export const generatedValidators = (await load('generated/validators.js')).operationValidators;
export const catalog = parseGeneratedCatalog(await readFile(new URL('src/generated/catalog.ts', root), 'utf8')).operationCatalog;
export const origin = 'https://api.filestor.example';

/** Snapshot, validate and serialize exactly as the client pipeline will. */
export function prepareInput(operationId, input) {
  const shape = validate.inputShape(operationId);
  const taken = snapshot.snapshotInput(shape, input);
  validate.validateInput(operationId, taken);
  return serialize.prepare(operationId, catalog[operationId], taken, origin);
}

/** Captures a thrown client error, asserting its class and code. */
export function thrown(fn, Class, code) {
  try { fn(); } catch (error) {
    assert(error instanceof Class, `expected ${Class.name}, got ${error?.constructor?.name}: ${error?.message}`);
    if (code) assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected ${Class.name}`);
}
