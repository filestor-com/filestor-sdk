import { cp, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A synthetic credential-free copy of the built companion for end-to-end runs
 * of token-mapped operations without a token (docs/design/mcp-execution.md
 * section 14). It predates the token release (typed-client section 15),
 * when every workspace operation was `api-token-release-gated`. In the real
 * package these operations are now `supported` with `credentials:"api-token"`
 * in `apiToken` mode only; the real-package tests cover that bearer path.
 * This copy changes exactly one thing: the generated catalog module of its
 * `@filestor/sdk` peer marks `releasedOperations` `supported` with
 * `credentials:"none"` in the `none` and `apiToken` modes, the shape of a
 * public operation, as the CLI's released fixture does. The companion's
 * `bin` and `dist` and the SDK's client, helpers and contract entries are
 * the unchanged built files, and the client attaches no credential to these
 * operations. It is test-only evidence of the adapter wiring (policy,
 * annotations, retry, file tools, outcomes and partial failure) in both
 * modes, not of token execution.
 */
export const releasedOperations = ['files.bulkDelete', 'files.content', 'files.create', 'files.delete', 'files.listPage', 'files.upload', 'search.reindex',
  'stripe.reactivateSubscription'];

const companion = fileURLToPath(new URL('../', import.meta.url));

/** Builds the copy in a fresh directory whose path contains spaces. */
export async function releasedPackage() {
  const directory = await mkdtemp(path.join(tmpdir(), 'mcp released companion '));
  const root = path.join(directory, 'released mcp companion');
  await mkdir(path.join(root, 'node_modules', '@filestor'), { recursive: true });
  for (const name of ['package.json', 'bin', 'dist']) await cp(path.join(companion, name), path.join(root, name), { recursive: true });
  const sdk = path.join(root, 'node_modules', '@filestor', 'sdk');
  await cp(path.join(companion, 'node_modules', '@filestor', 'sdk'), sdk, { recursive: true, dereference: true });
  // The MCP SDK closure is used in place: its real path resolves its own dependencies.
  await symlink(path.join(companion, 'node_modules', '@modelcontextprotocol'), path.join(root, 'node_modules', '@modelcontextprotocol'), 'junction');
  const generated = path.join(sdk, 'dist', 'generated');
  await rename(path.join(generated, 'catalog.js'), path.join(generated, 'catalog-source.js'));
  await writeFile(path.join(generated, 'catalog.js'), `
import { operations } from './catalog-source.js';
export * from './catalog-source.js';
// Synthetic release for tests only: contract.js freezes the result.
for (const id of ${JSON.stringify(releasedOperations)}) {
  const modes = operations[id]['x-filestor-execution'].modes;
  modes.none = { state: 'supported', credentials: 'none' };
  modes.apiToken = { state: 'supported', credentials: 'none' };
}
`);
  return { bin: path.join(root, 'bin', 'filestor-mcp.mjs'), cleanup: () => rm(directory, { recursive: true, force: true }) };
}
