# Filestor SDK

Use the TypeScript client, the `filestor` CLI or the local MCP server to work
with [Filestor](https://www.filestor.com). The client includes typed operations,
file transfers, pagination and Board helpers. See the [API guide](https://www.filestor.com/docs/api)
and [CLI guide](https://www.filestor.com/docs/api/cli).

## Try it without an account

Install Node.js 22 or 24 and npm. From a fresh checkout, build the SDK and
inspect the bundled catalog. These examples do not send requests to Filestor.

```sh
git clone https://github.com/filestor-com/filestor-sdk.git
cd filestor-sdk
npm ci --ignore-scripts
npm run build
node examples/catalog.mjs
node bin/filestor.mjs operations list --domain files
node bin/filestor.mjs operations describe files.listPage
```

## Install in a project

Both packages are distributed as source. They are marked private to prevent
accidental npm publication. From the repository root, run `npm pack --ignore-scripts`
after building. In your consuming project, install the resulting file with
`npm install --ignore-scripts /absolute/path/to/filestor-sdk-0.1.0.tgz`.
For the CLI, use `npm install --global /absolute/path/to/filestor-sdk-0.1.0.tgz`.

## List files

Provide a scoped API token through your application's secret store and set
`FILESTOR_ROOT` to a storage path returned by `roots.list`. Use the trusted
HTTPS API origin for your deployment. Never put a token in source control.

```ts
import { createClient } from '@filestor/sdk';

const client = createClient({
  baseUrl: 'https://app.filestor.com',
  auth: { mode: 'apiToken', token: { getToken: () => process.env.FILESTOR_API_TOKEN! } },
});
const result = await client.call('files.listPage', {
  query: { path: process.env.FILESTOR_ROOT! },
});
```

| Entry point | Contents |
| --- | --- |
| `@filestor/sdk` | Client, authentication and typed results |
| `@filestor/sdk/contract` | Types, operation catalog and schemas |
| `@filestor/sdk/helpers` | Transfer, pagination and Board helpers |
| `@filestor/sdk/node` | Local file upload and download helpers |

## MCP server

For a local stdio server, follow the [MCP setup guide](https://github.com/filestor-com/filestor-sdk/blob/main/packages/mcp-discovery/README.md).
It uses this SDK as an exact peer. Start with discovery and enable only
the tools and local directories your agent needs.

## Verification and compatibility

Run `npm run check` in the root. Then run
`npm --prefix packages/mcp-discovery run verify` to build, test and install
both packages in a temporary consumer. Verification uses fixtures and loopback
services. The server is available separately as [Filestor App](https://github.com/filestor-com/filestor-app).

The [OpenAPI contract](openapi/filestor.openapi.json) and generated sources
are snapshots. Source annotations identify the server revisions used to model
the API. A catalog entry does not guarantee that every authentication mode,
CLI command, MCP tool or deployed server supports the operation. Browser
approvals stay in the browser. Native Windows and macOS behavior and live
provider flows have not been verified in this distribution.

## License

Copyright © 2026 Mediumworx LLC. The SDK, CLI and MCP companion use the
[Sustainable Use License v1.0](LICENSE.md). See the [third-party notices](THIRD_PARTY_NOTICES.md)
for the generated validators. This source distribution adapts the documentation,
package scripts and test selection for public use.
