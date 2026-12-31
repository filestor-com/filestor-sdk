#!/usr/bin/env node
import { resolve } from 'node:path';
import process from 'node:process';

let failed = false;
let diagnosticAttempted = false;
// Discovery's fixed diagnostic, with every common error member (FIX-63);
// `call` replaces it with its value-free OUTPUT_IO envelope, which reports
// that the operation was performed.
let stdoutFailureText = '{"version":1,"error":{"code":"OUTPUT_IO","exitCode":1,"operationId":null,"outcomeUnknown":false}}\n';
process.exitCode = 1;

function diagnose(text, exitCode) {
  if (diagnosticAttempted) return;
  diagnosticAttempted = true;
  process.exitCode = exitCode;
  try {
    process.stderr.write(text, error => {
      if (error) { failed = true; process.exitCode = 1; }
    });
  } catch { failed = true; process.exitCode = 1; }
}
function outputFailure() {
  failed = true;
  process.exitCode = 1;
  diagnose(stdoutFailureText, 1);
}
// Keep these handlers through process exit: a stream error can follow its callback.
process.stdout.on('error', outputFailure);
process.stderr.on('error', () => { failed = true; process.exitCode = 1; });

function emit(stdout, exitCode) {
  try {
    process.stdout.write(stdout, error => {
      if (error) outputFailure();
      else if (!failed) process.exitCode = exitCode;
    });
  } catch { outputFailure(); }
}

// `call`, `operations check`, the file commands (`upload`, `download`,
// `list`), `board context`, `board upload-image` and `skill` read the closed environment-variable
// list; discovery never does.
// Check makes no network call, reads no input and creates no file: it builds
// the same client the call would use and, for a capture operation, runs only
// the non-mutating capture preflight. The reserved capture file and the
// reserved output file of a command are removed by the run on every exit
// that does not commit them, before the signal handlers below are removed.
async function execute(args, command) {
  // SIGINT/SIGTERM abort the in-flight call. The handlers stay installed
  // until the run, including its cleanup, has settled, so a repeated signal
  // cannot skip cleanup; afterwards a signal takes its default action.
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  let outcome;
  try {
    const { createClient } = await import('@filestor/sdk');
    const { operationCatalog } = await import('@filestor/sdk/contract');
    const { downloadToFile, reserveDestination, uploadBoardImageFile, uploadFile } = await import('@filestor/sdk/node');
    const { runCall, runCheck } = await import('../dist/cli/run.js');
    const { runBoardImage, runDownload, runList, runUpload } = await import('../dist/cli/transfer.js');
    const { runBoardContext } = await import('../dist/cli/board.js');
    const { runSkill } = await import('../dist/cli/install.js');
    const { createSkillFiles } = await import('../dist/cli/node/skill-files.js');
    const { readInputFile, readInputStream } = await import('../dist/cli/node/input.js');
    const { inspectCaptureDirectory, reserveCaptureFile } = await import('../dist/cli/node/capture.js');
    const ports = {
      catalog: operationCatalog,
      // The closed variable list, each read by its literal name. The token
      // itself never leaves the provider: only its length is validated here.
      environment: {
        baseUrl: process.env.FILESTOR_BASE_URL,
        allowLocalhostHttp: process.env.FILESTOR_ALLOW_LOCALHOST_HTTP,
        frontendOrigin: process.env.FILESTOR_FRONTEND_ORIGIN,
        apiTokenLength: process.env.FILESTOR_API_TOKEN?.length,
        captureDirectory: process.env.FILESTOR_CAPTURE_DIR,
        clientLabel: process.env.FILESTOR_CLIENT_LABEL,
        contextRevision: process.env.FILESTOR_CONTEXT_REVISION,
      },
      // The only client wiring (sections 3.2-3.4): `none` or `apiToken`,
      // never a session, cookie jar or custom fetch. The token provider is
      // created per invocation and reads the environment only when the client
      // calls it, once per attempt of a token-mapped operation (typed-client
      // section 15.3); the client checks the token grammar. The frontend
      // Origin is passed in `none` mode only, and the Filestor-Client label
      // (FILESTOR_CLIENT_LABEL or `filestor-cli`) in `apiToken` mode only.
      connect: config => config.mode === 'apiToken'
        ? createClient({ baseUrl: config.baseUrl, allowLocalhostHttp: config.allowLocalhostHttp, clientLabel: config.clientLabel,
          auth: { mode: 'apiToken', token: { getToken: async () => process.env.FILESTOR_API_TOKEN ?? '' } } })
        : config.frontendOrigin === undefined
          ? createClient({ baseUrl: config.baseUrl, allowLocalhostHttp: config.allowLocalhostHttp, auth: { mode: 'none' } })
          : createClient({ baseUrl: config.baseUrl, allowLocalhostHttp: config.allowLocalhostHttp, frontendOrigin: config.frontendOrigin,
            auth: { mode: 'none' } }),
      readFile: (path, maxBytes) => readInputFile(path, maxBytes, controller.signal),
      // Stdin is touched only for `--input -`.
      readStdin: maxBytes => readInputStream(process.stdin, maxBytes, controller.signal),
      // The POSIX capture sink (section 6), with the current user ID. Windows
      // has none, so every capture is refused before dispatch (section 6.5).
      capture: process.platform === 'win32' ? undefined : {
        inspect: directory => inspectCaptureDirectory(directory, process.getuid()),
        reserve: directory => reserveCaptureFile(directory, process.getuid()),
      },
      // The Node file helpers, the only file writer and upload source reader
      // (transfer helpers D14). They take absolute paths only, so this root,
      // and nothing else, resolves a relative local path argument against
      // the working directory (D12).
      transfer: {
        uploadFile,
        uploadBoardImageFile,
        downloadToFile,
        reserveDestination,
        localPath: local => resolve(process.cwd(), local),
      },
      // The skill installer (board-skill.md section 3): the home directory
      // variables, read by their literal names, and the port over the packaged
      // workflow source, located beside this binary as the package ships it.
      // The project root is the working directory, through `transfer.localPath`.
      skillEnvironment: { home: process.env.HOME, userProfile: process.env.USERPROFILE, windows: process.platform === 'win32' },
      skillFiles: createSkillFiles(new URL('../skills/filestor-board/SKILL.src.md', import.meta.url)),
      signal: controller.signal,
    };
    if (command === 'call') outcome = await runCall(args, ports);
    else if (command === 'check') outcome = await runCheck(args, ports);
    else if (command === 'upload') outcome = await runUpload(args, ports);
    else if (command === 'download') outcome = await runDownload(args, ports);
    else if (command === 'board') outcome = await runBoardContext(args, ports);
    else if (command === 'board-image') outcome = await runBoardImage(args, ports);
    else if (command === 'skill') outcome = await runSkill(args, ports);
    else outcome = await runList(args, ports);
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
  if (outcome.stdout === '') diagnose(outcome.stderr, outcome.exitCode);
  else {
    stdoutFailureText = outcome.stdoutFailure;
    emit(outcome.stdout, outcome.exitCode);
  }
}

const args = process.argv.slice(2);
let execution = false;
try {
  const { executionCommand } = await import('../dist/cli/args.js');
  const command = executionCommand(args);
  execution = command !== undefined;
  if (execution) await execute(args, command);
  else {
    const { operationCatalog, operationInputSchemas, schemaComponents } = await import('@filestor/sdk/contract');
    const { discover } = await import('../dist/cli/discovery.js');
    // The command help table (FIX-41) and the version (FIX-49), passed in so
    // discovery stays import-free.
    const { flagNamed, helpFor, helpRequested, sdkVersion, commandRefusal, usageFor, versionRequested } = await import('../dist/cli/usage.js');
    const result = discover(args, operationCatalog, schemaComponents,
      { flagNamed, helpFor, helpRequested, commandRefusal, usageFor, versionRequested, sdkVersion },
      operationInputSchemas);
    if (result.exitCode !== 0) diagnose(result.stderr, result.exitCode);
    else emit(result.stdout, 0);
  }
} catch {
  diagnose('{"version":1,"error":{"code":"INTERNAL","exitCode":1,"operationId":null,"outcomeUnknown":false}}\n', 1);
}
