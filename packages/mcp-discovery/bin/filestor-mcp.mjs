#!/usr/bin/env node
import process from 'node:process';
let transport;
// The fixed failure line; an invalid environment replaces it with the
// value-free `MCP_CONFIG_INVALID <VARIABLE_NAME>` line before any connect.
let diagnostic = 'MCP_DISCOVERY_FAILED\n';
function finish(failed) {
  if (failed) {
    process.stderr.write(diagnostic, () => {});
    process.exitCode = 1;
    process.exit(1);
  }
}
process.stderr.on('error', () => {});
try {
  if (process.argv.length !== 2) throw new Error('USAGE');
  const { operationCatalog, operationInputSchemas, schemaComponents } = await import('@filestor/sdk/contract');
  const { createClient } = await import('@filestor/sdk');
  const { operatorConfiguration } = await import('../dist/config.js');
  const { createFilestorServer } = await import('../dist/server.js');
  const { DiscoveryTransport } = await import('../dist/transport.js');
  const { createFileTools, localPlatform } = await import('../dist/node/files.js');
  const { createClientLabel } = await import('../dist/label.js');
  // The closed variable list (docs/design/mcp-execution.md section 4.1), each
  // read once by its literal name; the environment is never enumerated. The
  // token itself never leaves the provider: only its length is validated.
  // The bundled catalog is the allowlist vocabulary of FILESTOR_MCP_OPERATIONS,
  // and the platform's path rules are the grammar of FILESTOR_MCP_ROOTS.
  const configuration = operatorConfiguration({
    baseUrl: process.env.FILESTOR_BASE_URL,
    allowLocalhostHttp: process.env.FILESTOR_ALLOW_LOCALHOST_HTTP,
    apiTokenLength: process.env.FILESTOR_API_TOKEN?.length,
    frontendOrigin: process.env.FILESTOR_FRONTEND_ORIGIN,
    exposure: process.env.FILESTOR_MCP_EXPOSURE,
    risks: process.env.FILESTOR_MCP_RISKS,
    operations: process.env.FILESTOR_MCP_OPERATIONS,
    retry: process.env.FILESTOR_MCP_RETRY,
    roots: process.env.FILESTOR_MCP_ROOTS,
  }, operationCatalog, localPlatform);
  if (configuration.diagnostic !== undefined) {
    diagnostic = configuration.diagnostic;
    throw new Error('CONFIG');
  }
  // The Filestor-Client label cell (board-agent-workflow.md section 2):
  // `filestor-mcp` until the MCP client initializes, then fixed by the server
  // from its `clientInfo.name` through the allowlist. No variable sets it.
  const label = createClientLabel();
  // The only client wiring (sections 4.2-4.4): `none` or `apiToken`, never a
  // session, cookie jar or custom fetch, created once. The provider reads the
  // token only when the client calls it, once per attempt of a token-mapped
  // operation (typed-client section 15.3). The frontend Origin is passed in
  // `none` mode only, and the label getter in `apiToken` mode only.
  const client = configuration.mode === null ? undefined
    : configuration.mode === 'apiToken'
      ? createClient({ baseUrl: configuration.baseUrl, allowLocalhostHttp: configuration.allowLocalhostHttp, clientLabel: label.current,
        auth: { mode: 'apiToken', token: { getToken: async () => process.env.FILESTOR_API_TOKEN ?? '' } } })
      : configuration.frontendOrigin === undefined
        ? createClient({ baseUrl: configuration.baseUrl, allowLocalhostHttp: configuration.allowLocalhostHttp, auth: { mode: 'none' } })
        : createClient({ baseUrl: configuration.baseUrl, allowLocalhostHttp: configuration.allowLocalhostHttp,
          frontendOrigin: configuration.frontendOrigin, auth: { mode: 'none' } });
  // The file tools exist only with operator roots (section 11): each root is
  // resolved once, here, to the real path of an existing directory.
  const files = client === undefined || configuration.roots.length === 0 ? undefined : await createFileTools(client, configuration.roots);
  if (files === null) {
    diagnostic = 'MCP_CONFIG_INVALID FILESTOR_MCP_ROOTS\n';
    throw new Error('CONFIG');
  }
  const server = createFilestorServer(operationCatalog, schemaComponents, operationInputSchemas, configuration, client, files, label);
  transport = new DiscoveryTransport(process.stdin, process.stdout, finish);
  server.onerror = () => transport.fail();
  process.once('SIGTERM', () => transport.fail()); process.once('SIGINT', () => transport.fail());
  await server.connect(transport);
} catch { finish(true); }
