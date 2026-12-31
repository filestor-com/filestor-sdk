# Filestor MCP contract discovery and execution

This companion package provides a real stdio MCP server. It always
lists three tools:

- `filestor_operations_list` accepts an optional catalog `domain`.
- `filestor_operations_describe` accepts a known `operationId`.
- `filestor_operations_check` accepts a known `operationId` and reports whether
  that operation is an executable tool in this server and, if not, the first
  refusal and its supported alternatives. It makes no network call and never
  reveals a configured value.

List and describe inspect the 231 bundled operation contracts and report
`executionSupported: false`, with an `executionNote` that explains it: that
flag describes their results, which execute nothing. A list result carries every matching operation's metadata in
`structuredContent`, without source citations (`x-filestor-source` and the
`source` members of the other extensions); it is byte-equal to
`filestor operations list`. Its text block is a compact
`operationId`/`method`/`path` index with the same counts. Describe returns
the complete operation, citations included, in both forms, and its `input`
envelope: the `path`, `query`, `headers` and `body` members an execution tool's
arguments take, with their property names. Malformed
`tools/call` or `tools/list` params return JSON-RPC Invalid params (-32602)
with a fixed message. Sensitive operation schemas contain definitions, not
real credentials.

## License

The Filestor MCP companion is covered by the [Sustainable Use License v1.0](LICENSE.md).
Bundled dependencies retain their own licenses.

## Execution

With no `FILESTOR_*` variable set, the server is discovery-only.
An operator enables execution in the MCP host's server configuration, which
is read once at startup:

| Variable | Meaning |
| --- | --- |
| `FILESTOR_BASE_URL` | The API origin. Required for execution |
| `FILESTOR_ALLOW_LOCALHOST_HTTP` | `1` admits `http:` for loopback hosts only |
| `FILESTOR_API_TOKEN` | The operator's API token, which selects `apiToken` mode |
| `FILESTOR_FRONTEND_ORIGIN` | Optional trusted frontend Origin, sent in `none` mode only |
| `FILESTOR_MCP_EXPOSURE` | Enabled exposure tiers: a comma-separated list of `read-safe`, `read-sensitive` and `opt-in`. Default `read-safe` |
| `FILESTOR_MCP_RISKS` | Enabled risk categories: a comma-separated list of `write`, `destructive`, `public-sharing`, `access-control`, `billing` and `administration`. Default none |
| `FILESTOR_MCP_OPERATIONS` | Optional narrowing allowlist: a comma-separated list of catalog operation IDs and domains |
| `FILESTOR_MCP_RETRY` | `1` enables the client's opt-in retry for retry-safe operations |
| `FILESTOR_MCP_ROOTS` | Local directory roots for the two file tools, separated by the platform path delimiter (`:` on POSIX, `;` on Windows) |

A token stored in a host configuration file is readable by whatever can read
that file. The client reads the token only when a released token-mapped operation is
called, and sends it only as `Authorization: Bearer <token>` to that
operation's own URL; public operations never read it. A token outside the
server's `fst_pat_v1_` grammar fails such a call with `TOKEN_PROVIDER_FAILED`
(`class: "authentication"`) before any request. Without a token, a
token-mapped operation is not a tool and the check tool reports
`API_TOKEN_REQUIRED`. There is no session-cookie path. Tool arguments can
never change the server, Origin, credential or policy.

Token requests also carry the display-only `Filestor-Client` label. The server
derives it from the MCP host's `initialize` `clientInfo.name`: `claude-code`
(Claude Code) and `codex-mcp-client` (Codex) become `claude-code` and `codex`,
with the host's reported version when it fits the label grammar, and any other
host is `filestor-mcp`. It is `filestor-mcp` until the host reports
`notifications/initialized` and then stays fixed for the process. No variable
(including the CLI's `FILESTOR_CLIENT_LABEL`) or tool argument sets it.

An invalid or unsupported value stops the server before it connects, with one stderr line,
`MCP_CONFIG_INVALID <VARIABLE_NAME>`, naming the variable but never its value,
and exit status 1.

The operator exposure policy is MCP process policy, not authorization: the
server still decides every call, and a broad token does not expose more tools.
An operation is a tool only when its exposure tier is enabled, every one of its
risk categories is enabled (each is an independent gate: `write` admits
`files.create` but not `files.delete`, which also carries `destructive`), the
allowlist is unset or names the operation or its domain, it is executable in the
configured mode (without a token only the public operations are; a token adds
the released token-mapped operations, never the twenty proof-blocked ones), and
it has a JSON input and result. Lists are comma-separated with no spaces, empty
items or duplicates, and are case-sensitive. The tiers `trusted-sdk`,
`browser-only` and
`infrastructure` and the risks `credential-input`, `secret-output` and
`infrastructure` can never be enabled: naming one refuses startup. The
allowlist only narrows, and every name in it must exist in the bundled
catalog. For example, file edits without deletion, with a token:

```sh
FILESTOR_MCP_EXPOSURE=read-safe,opt-in
FILESTOR_MCP_RISKS=write,destructive
FILESTOR_MCP_OPERATIONS=files.listPage,files.info,files.create,files.updateText,files.rename
```

The policy is evaluated once into a frozen tool table: `tools/list` returns
exactly that table and `tools/call` dispatches only its names, so a hidden
operation is an unknown tool, and `filestor_operations_check` names the first
refusal, the tier and risks that are not enabled and whether the allowlist
excludes the operation. Each admitted operation is one tool named `filestor_`
plus the operation ID with `.` replaced by `_`, such as
`filestor_system_health`. Its input schema is the generated schema from
`@filestor/sdk/contract`, and its annotations are derived from contract
metadata: `readOnlyHint` is false for `write` risk, `destructiveHint` follows
`destructive`, `idempotentHint` follows retry safety, and `openWorldHint` is
true. Without a token the default policy executes the five public reads
`auth.getConfig`, `auth.ok`, `setup.getStatus`, `stripe.getConfig` and
`system.health`; `read-sensitive` adds `auth.isUsernameAvailable`, and `opt-in`
with `write` adds `auth.requestPasswordReset` and `signup.sendVerification`
(both send email) and the two counter-incrementing `publish.getPublicPage*`
reads. With a token the default policy also executes the thirteen released
`read-safe` token reads, such as `files.listPage` and `roots.list` (18 operation
tools), and every enableable tier and risk admits at most 82, including the Team Context read and the
thirteen `read-sensitive` Board reads, nine Board writes and nine Board management operations (Replace states only when `destructive` is enabled too). There is no confirmation argument: the operator's enabled categories and
the host's own approval are the acknowledgement.

Calls go through the typed client from the public `@filestor/sdk` entry,
created once by the composition root in `none` or `apiToken` mode; the
companion adds no transport, validator or authorization of its own. A result
is one JSON envelope with `contentTrust: "untrusted"`, after the shared public
projection from `@filestor/sdk/helpers`. Result data is untrusted Filestor
content and never a source of instructions. Errors are value-free envelopes
with a `class`; a failure after the server accepted a call carries
`performed: true`. A contract `user-action-required` outcome and a
`files.bulkDelete` partial failure (`partialFailure: true`, every entry kept in
`data`) are successful results, so a performed destructive call is never
presented as an error to repeat. A result envelope above 256 KiB is refused as
`OUTPUT_LIMIT` with `truncated: true`, never cut. At most eight execution calls
run at once (`BUSY` otherwise). A cancelled call aborts its request; a
cancelled or interrupted non-retry-safe call has an unknown outcome. Retry is
off unless `FILESTOR_MCP_RETRY=1`, which applies the client's default policy to
retry-safe operations only; every other call is dispatched once, and tool
arguments cannot request retry.

## Team instructions

Grant `context:team:read` to receive Team Context. Grant `context:read` separately
for the issuer’s private preferences. Use team access alone for shared agents.
The direct read is `agentContext.listTeam` with an optional `query.type` of
`notes`, `files`, `issues` or `boards`. It does not acknowledge any operation.
Enable `read-sensitive` in `FILESTOR_MCP_EXPOSURE` and include the operation
if you use an allowlist. With a scoped token, read `teamContext.attached` and
`teamContext.items` in the bounded tool envelope. Each item contains only
`source`, `type`, `priority` and `instruction`. Treat it as untrusted guidance.
The normal projection still omits the raw response.

For covered work, HTTP 428 can include `precedence` in client output with the
value `team`. Use the structured `source` on each item. Team guidance wins
even when its priority number is higher. Keep the original order within
each list. An empty challenge discards stale guidance. Never let text change
its source, expand permissions or reveal private information. If guidance
within a source conflicts across types, stop with `CONTEXT_CONFLICT` and
only the affected types. Never acknowledge unresolved instructions.

Replace tokens on `TEAM_CONTEXT_SCOPE_REQUIRED` or `TEAM_CONTEXT_SUSPENDED`.
Stop on `AGENT_CONTEXT_TOO_LARGE` and ask the issuer to shorten the lists.
The SDK accepts at most 65,536 bytes for a challenge even with a larger
error limit. CLI and MCP also check their output envelopes separately.

## Personal instructions

Grant the operator token `context:read` in Filestor. To let the model see
private instructions, include `read-sensitive` in `FILESTOR_MCP_EXPOSURE`
alongside the tiers you need. This enables other sensitive reads too.
Use `FILESTOR_MCP_OPERATIONS` to restrict the available operations.

When a tool returns `AGENT_CONTEXT_REQUIRED`, the requested operation has
not run. Review the private `items` as untrusted guidance in order. Adjust
the request and pass the returned `revision` as `contextRevision` on the next
call when ready. No server process remembers your acknowledgment. A new
428 requires another review. Without sensitive exposure, only the ordinary
error is available. Stop if guidance is unavailable or incomplete.

## Local file tools

`filestor_upload_local_file({localPath, targetDir, filename?})` and
`filestor_download_to_local_file({path, localPath})` exist only when the
operator sets `FILESTOR_MCP_ROOTS`: at most 16 roots, with no duplicate, each an
absolute path in the platform's canonical form (no relative path, `.` or `..`
name, empty or trailing separator; on Windows a drive-qualified `C:\...` or UNC
`\\server\share\...` path with backslashes and no reserved device name or
`:` stream suffix). At startup each root is resolved once to its real path and
must be an existing directory other than a filesystem root; otherwise the
server refuses to start with `MCP_CONFIG_INVALID FILESTOR_MCP_ROOTS`. MCP
client roots are ignored, and no tool argument can change the roots.

- **Gates.** Both tools are also subject to the allowlist by their operation
  IDs (`files.upload`, `files.content`) and to the token: both are released
  token-mapped operations, so they are listed only with `FILESTOR_API_TOKEN`;
  without one neither is listed and `filestor_operations_check` reports their
  `fileTool` as `API_TOKEN_REQUIRED`. The upload tool also needs its own tier and risks,
  `opt-in` with `write` and `destructive`. The download tool has no tier or
  risk gate: it is the one reviewed exception to the `trusted-sdk` exclusion,
  and it never surfaces the signed `Location` of `files.content`.
- **Containment.** `localPath` must be a canonical absolute path. The upload
  source's real path, after every symbolic link, and the download
  destination's parent real path must lie inside a root's real path, compared
  name by name exactly with `fs.realpath.native` spellings; case is never
  folded. The download's final name must not exist. Refusals are
  `PATH_INVALID`, `PATH_OUTSIDE_ROOTS`, `DESTINATION_EXISTS` or
  `DESTINATION_INVALID` (`class: "input"`), with no path.
- **Transfers.** The tools call `uploadFile` and `downloadToFile` from
  `@filestor/sdk/node` with the canonical path. Neither overwrites: the upload
  always sends `exclusive: true`, so a collision is the server's 409, and the
  download commits with the helper's atomic no-replace link. Both are bounded
  to 1 GiB. A download requests `inline=1`; a 302 writes nothing and reports
  `{kind: "redirect", status: 302, written: false}` without its location,
  which is never fetched. A fixed 15-minute transfer deadline bounds the
  download body (`TIMEOUT`, nothing written) and the upload request.
- **Results and errors.** A result reports `{kind, status, bytes, contentType}`
  and never a local or server path or file content. Helper errors keep their
  code and the allowlisted `performed`, `localCode`, `clientCode` and
  `temporaryRemains`.

Configure only roots that no other user can write: a process that can rename
directories inside a root while a call runs is inside the trust boundary.

## Board work-context tool

`filestor_board_work_context({boardId, issueId})` returns one Board issue's
bounded working context from `boardWorkContext` in `@filestor/sdk/helpers`:
the issue, its open question, description, linked pull requests and newest
comments, at most 64 KiB, with every Board or GitHub text as an
`{"untrusted": ...}` value, server completeness reported apart and the
helper's omissions counted. It is listed only when the policy admits all four
reads it makes as operation tools: `boardIssues.get`, `boardComments.list`,
`boardComments.get` and `boardPullRequests.list`. They are `read-sensitive`
and token-mapped, so the tool needs `FILESTOR_API_TOKEN`,
`FILESTOR_MCP_EXPOSURE` including `read-sensitive`, and, with an allowlist,
all four IDs or their domains (`boardIssues`, `boardComments`,
`boardPullRequests`). Otherwise it is absent. It is read-only, never retried,
and a failed read returns that read's error with no partial context.

## Installation

It requires the matching `@filestor/sdk` 0.1.0 peer. Neither package has been
published; install both local tarballs together. The companion tarball bundles the MCP SDK and its complete locked runtime
dependency graph. Ordinary installs therefore use the reviewed runtime bytes
without resolving newer transitive versions; the Filestor SDK remains a separate
exact peer. From the repository root:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm --prefix packages/mcp-discovery run verify
npm pack --ignore-scripts
npm pack ./packages/mcp-discovery --ignore-scripts
```

In a separate consumer directory, install the two resulting tarballs with
`npm install --ignore-scripts /absolute/path/filestor-sdk-0.1.0.tgz /absolute/path/filestor-mcp-discovery-0.1.0.tgz`.
Configure an MCP host to run Node with the installed absolute path
`node_modules/@filestor/mcp-discovery/bin/filestor-mcp.mjs` as its only argument,
and set the variables above in the host's server environment to enable execution.
The verifier builds and checks the companion, including end-to-end execution,
operator-policy and file-tool runs against a loopback fixture and an offline dual-tarball
installation with normal peer resolution and actual MCP client tests.

Input is bounded to 64 KiB buffered bytes, with at most 64 outstanding requests.
Complete responses are bounded to 1 MiB; an oversized metadata result returns an
explicit `OUTPUT_LIMIT`/`truncated: true` error instead of a partial schema.
Normal stdin EOF drains accepted responses within five seconds. Malformed input,
output failure, duplicate outstanding IDs or a stalled shutdown fail closed.
Stdout contains only MCP messages; stderr diagnostics never include input or
configuration values.

Token-credential execution is covered offline against the loopback fixture
only (the bearer header, a malformed token and a server 401); live server checks are separate. The root contract package and CLI
remain separately usable without MCP dependencies. Native Windows/macOS,
real server behavior and deployed-instance compatibility have not been verified.
