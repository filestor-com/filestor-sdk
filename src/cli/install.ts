/**
 * Pure orchestration of `filestor skill install|uninstall|status`
 * (docs/design/board-skill.md section 3). It parses argv, renders the
 * packaged `filestor-board` source with `skill.ts`, builds and compares the
 * `filestor-skill.json` manifest, computes a plan and, only with
 * `--confirm`, carries it out through the skill file port: the
 * infrastructure module `node/skill-files.ts`, which alone touches the
 * filesystem. No I/O, process or environment access of its own.
 *
 * - **Destinations.** Personal by default, under the home directory the
 *   composition root read from the environment; `--project` uses the working
 *   directory. Claude Code uses `.claude/skills/filestor-board`, Codex
 *   `.agents/skills/filestor-board`. One scope and one product per run.
 * - **Preview first.** Without `--confirm` the command prints the plan and
 *   writes nothing.
 * - **Manifest.** Fixed fields only: the skill, its version (a digest of the
 *   workflow source), the SDK version, the supported filestor-web revision
 *   (from the bundled catalog's Board source namespace), the target, the
 *   scope and the SHA-256 of each installed file. No path, user, URL or
 *   credential.
 * - **Edited files.** A file whose content differs from its recorded hash
 *   (or that exists with no valid manifest) was edited by the user: it is
 *   never overwritten or removed without `--force`. Uninstall removes only
 *   the files the manifest lists, then the manifest, then the directory if
 *   it is empty. A file the manifest does not list is never touched.
 * - **Scope.** A manifest belongs to the scope it records: a command for one
 *   scope never updates or removes another scope's install, even when both
 *   resolve to the same directory (a working directory that is the home).
 * - **Project confinement.** A project skill directory must stay inside the
 *   checkout: an existing `.claude`, `.agents` or `skills` directory on the
 *   way to it that is a symlink, or not a directory, refuses the command, so
 *   a checkout cannot redirect it to another install such as the personal one.
 */
import { parseSkill } from './args.js';
import type { UsageRefusal } from './args.js';
import { sdkVersion, usageFor } from './usage.js';
import type { CallOutcome } from './run.js';
import { renderSkill, skillName, skillTargets, validSkillSource } from './skill.js';
import type { SkillTarget } from './skill.js';

type Dictionary = Readonly<Record<string, unknown>>;

export const skillFileName = 'SKILL.md';
export const manifestName = 'filestor-skill.json';
/** The installed files the installer may ever write or remove. */
const managedNames: readonly string[] = [skillFileName, manifestName];

export type SkillScope = 'personal' | 'project';
export type FileChange = 'create' | 'overwrite' | 'unchanged' | 'modified' | 'remove' | 'absent';

/** One file in the skill directory, read without following a symlink. */
export type SkillFileState = { readonly kind: 'absent' } | { readonly kind: 'file'; readonly text: string } | { readonly kind: 'other' };
/**
 * The skill directory: absent, a real directory with the requested files, or refused (a symlink or not a directory).
 * `identity` is opaque: writes and removals are bound to the directory it names and refuse one that has since been replaced.
 */
export type SkillDirectoryState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'directory'; readonly identity: string; readonly files: ReadonlyMap<string, SkillFileState> };

/** The filesystem port, implemented by `node/skill-files.ts`. */
export interface SkillFilePort {
  /** The packaged workflow source, or undefined when it cannot be read. */
  readonly readSource: () => Promise<string | undefined>;
  readonly join: (base: string, ...segments: string[]) => string;
  readonly inspect: (directory: string, names: readonly string[]) => Promise<SkillDirectoryState>;
  /**
   * True when every existing entry of `parents`, walked down from `base`, is a real directory and never a symlink, so
   * the skill directory beneath them resolves inside `base`. An absent entry counts as confined: a write creates it as
   * a real directory.
   */
  readonly confined: (base: string, parents: readonly string[]) => Promise<boolean>;
  /** SHA-256 of the UTF-8 text, lowercase hex. */
  readonly digest: (text: string) => string;
  /**
   * Atomically writes one file into the directory with `identity`, or, when `identity` is undefined, into the directory
   * it creates. Returns the identity of the directory written into, or undefined on any failure, including a directory
   * that is no longer the one named.
   */
  readonly write: (directory: string, identity: string | undefined, name: string, text: string) => Promise<string | undefined>;
  /**
   * Removes one regular file from the directory with `identity`, only while the file's SHA-256 is still `sha256` (the
   * bytes inspected and previewed). False on any failure or mismatch; an absent file counts as removed.
   */
  readonly remove: (directory: string, identity: string, name: string, sha256: string) => Promise<boolean>;
  /** Removes the directory with `identity` only when it is empty; false otherwise. */
  readonly removeDirectory: (directory: string, identity: string) => Promise<boolean>;
}

/** The home directory variables, as the composition root read them. */
export interface SkillEnvironment {
  readonly home: string | undefined;
  readonly userProfile: string | undefined;
  readonly windows: boolean;
}

export interface SkillPorts {
  readonly catalog: Dictionary;
  readonly skillEnvironment: SkillEnvironment;
  readonly skillFiles: SkillFilePort;
  /** The root's working-directory resolver; `localPath('.')` is the project root. */
  readonly transfer: { readonly localPath: (local: string) => string };
}

/** The product directory of each target. */
const productDirectories: ReadonlyMap<SkillTarget, string> = new Map<SkillTarget, string>([['claude-code', '.claude'], ['codex', '.agents']]);

const record = (value: unknown): value is Dictionary => value !== null && typeof value === 'object' && !Array.isArray(value);
const field = (value: unknown, key: string): unknown => record(value) ? Object.entries(value).find(([name]) => name === key)?.[1] : undefined;

/** The error envelope; `fields` holds only fixed, value-free members. It
 * carries every member of the execution envelope's common shape (FIX-63):
 * the skill commands run no operation and send nothing, so `operationId` is
 * null and `outcomeUnknown` false. */
function errorText(code: string, exitCode: number, fields: Dictionary = {}): string {
  return JSON.stringify({ version: 1, error: { code, exitCode, operationId: null, ...fields, outcomeUnknown: false } }) + '\n';
}
const failure = (code: string, exitCode: CallOutcome['exitCode'], files?: readonly string[]): CallOutcome =>
  ({ exitCode, stdout: '', stderr: errorText(code, exitCode, files === undefined ? {} : { files }), stdoutFailure: '' });
/** A usage error with the parser's reason and flag literal (FIX-56) and
 * the fixed usage forms of the skill command argv names (FIX-41). */
const usageFailure = (argv: readonly string[], refusal: UsageRefusal = { ok: false }, known: Dictionary = {}): CallOutcome =>
  ({ exitCode: 2, stdout: '', stderr: errorText('USAGE', 2, { reason: refusal.reason, flag: refusal.flag, argument: refusal.argument, usage: usageFor(argv),
    ...known }), stdoutFailure: '' });
/** A personal install without a usable home directory: `INVALID_CONFIG`
 * naming `HOME`, or `USERPROFILE` on Windows, never its value (FIX-43). */
function homeFailure(environment: SkillEnvironment): CallOutcome {
  const value = environment.windows ? environment.userProfile : environment.home;
  const fields = { reason: value === undefined ? 'missing' : 'invalid', variable: environment.windows ? 'USERPROFILE' : 'HOME' };
  return { exitCode: 2, stdout: '', stderr: errorText('INVALID_CONFIG', 2, fields), stdoutFailure: '' };
}
const success = (value: Dictionary): CallOutcome => ({
  exitCode: 0, stdout: JSON.stringify({ version: 1, ...value }) + '\n', stderr: '', stdoutFailure: errorText('OUTPUT_IO', 1),
});

/** An absolute home or project path for the platform, with no NUL. */
function absolute(value: string | undefined, windows: boolean): value is string {
  if (value === undefined || value === '' || value.includes('\0')) return false;
  return windows ? /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(value) : value.startsWith('/');
}

/** The supported filestor-web revision: the single `web-boards-<sha>`
 * source namespace of the bundled catalog's Board operations. */
export function supportedWebRevision(catalog: Dictionary): string | undefined {
  const namespaces = new Set<unknown>();
  for (const [id, operation] of Object.entries(catalog)) {
    if (!id.startsWith('board')) continue;
    const sources = field(operation, 'x-filestor-source');
    for (const source of Array.isArray(sources) ? sources : []) namespaces.add(field(source, 'namespace'));
  }
  const [only] = [...namespaces];
  const match = namespaces.size === 1 && typeof only === 'string' ? /^web-boards-([0-9a-f]{7,40})$/u.exec(only) : null;
  return match?.[1];
}

/** The manifest's fixed content. */
export interface Manifest {
  readonly manifestVersion: 1;
  readonly skill: string;
  readonly skillVersion: string;
  readonly sdkVersion: string;
  readonly webRevision: string;
  readonly target: SkillTarget;
  readonly scope: SkillScope;
  readonly files: readonly { readonly path: string; readonly sha256: string }[];
}

/** The manifest's exact text: fixed key order, two-space indentation, LF. */
export const manifestText = (manifest: Manifest): string => JSON.stringify({
  manifestVersion: manifest.manifestVersion, skill: manifest.skill, skillVersion: manifest.skillVersion, sdkVersion: manifest.sdkVersion,
  webRevision: manifest.webRevision, target: manifest.target, scope: manifest.scope,
  files: manifest.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
}, null, 2) + '\n';

const sha256Pattern = /^[0-9a-f]{64}$/u;
const textField = (value: unknown, key: string, pattern: RegExp): string | undefined => {
  const member = field(value, key);
  return typeof member === 'string' && pattern.test(member) ? member : undefined;
};

/** A manifest this installer wrote for `target` and `scope`, or undefined.
 * Only `SKILL.md` may be listed, so no other file can ever be removed, and a
 * manifest of the other scope is not this scope's install (issue #179). */
export function parseManifest(text: string, target: SkillTarget, scope: SkillScope): Manifest | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!record(value) || Object.keys(value).join(',') !== 'manifestVersion,skill,skillVersion,sdkVersion,webRevision,target,scope,files') return undefined;
  const skillVersion = textField(value, 'skillVersion', /^sha256-[0-9a-f]{16}$/u);
  const version = textField(value, 'sdkVersion', /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u);
  const webRevision = textField(value, 'webRevision', /^[0-9a-f]{7,40}$/u);
  const files = field(value, 'files');
  if (field(value, 'manifestVersion') !== 1 || field(value, 'skill') !== skillName || field(value, 'target') !== target
    || field(value, 'scope') !== scope || skillVersion === undefined || version === undefined || webRevision === undefined
    || !Array.isArray(files) || files.length !== 1) return undefined;
  const listed = files.flatMap((file: unknown) => {
    const path = field(file, 'path'), sha256 = textField(file, 'sha256', sha256Pattern);
    return record(file) && Object.keys(file).join(',') === 'path,sha256' && path === skillFileName && sha256 !== undefined ? [{ path, sha256 }] : [];
  });
  if (listed.length !== 1) return undefined;
  return { manifestVersion: 1, skill: skillName, skillVersion, sdkVersion: version, webRevision, target, scope, files: listed };
}

/** What this SDK would install for one target and scope. */
interface Desired {
  readonly skill: string;
  readonly manifest: Manifest;
  readonly manifestText: string;
}

function desired(port: SkillFilePort, source: string, webRevision: string, target: SkillTarget, scope: SkillScope): Desired | undefined {
  const skill = renderSkill(source, target);
  if (skill === undefined) return undefined;
  const manifest: Manifest = {
    manifestVersion: 1, skill: skillName, skillVersion: 'sha256-' + port.digest(source).slice(0, 16), sdkVersion, webRevision, target, scope,
    files: [{ path: skillFileName, sha256: port.digest(skill) }],
  };
  return { skill, manifest, manifestText: manifestText(manifest) };
}

const fileOf = (state: SkillDirectoryState, name: string): SkillFileState =>
  state.kind === 'directory' ? state.files.get(name) ?? { kind: 'absent' } : { kind: 'absent' };

/** The context every command needs: the source, the revision and a destination resolver. */
type Context = { readonly ok: true; readonly source: string; readonly webRevision: string } | { readonly ok: false; readonly outcome: CallOutcome };

async function context(ports: SkillPorts): Promise<Context> {
  const source = await ports.skillFiles.readSource();
  const webRevision = supportedWebRevision(ports.catalog);
  if (!validSkillSource(source) || webRevision === undefined) return { ok: false, outcome: failure('INTERNAL', 1) };
  return { ok: true, source, webRevision };
}

/** Where one target and scope installs: the base, the parents beneath it and the skill directory. */
interface Place {
  readonly base: string;
  readonly parents: readonly string[];
  readonly directory: string;
}

/** The skill directory of one target and scope, or undefined without a usable base. */
function destination(ports: SkillPorts, target: SkillTarget, scope: SkillScope): Place | undefined {
  const environment = ports.skillEnvironment;
  const base = scope === 'project' ? ports.transfer.localPath('.') : environment.windows ? environment.userProfile : environment.home;
  const product = productDirectories.get(target);
  if (!absolute(base, environment.windows) || product === undefined) return undefined;
  const parents = [product, 'skills'];
  return { base, parents, directory: ports.skillFiles.join(base, ...parents, skillName) };
}

/**
 * A project skill directory reached through a symlinked or non-directory parent: it would leave the checkout. The
 * personal parents are the user's own configuration and may be symlinks.
 */
async function escapes(port: SkillFilePort, place: Place, scope: SkillScope): Promise<boolean> {
  return scope === 'project' && !await port.confined(place.base, place.parents);
}

interface PlannedFile {
  readonly path: string;
  readonly change: FileChange;
}

/** The install plan: each managed file's change, from the manifest and current hashes. */
function installPlan(port: SkillFilePort, state: SkillDirectoryState, want: Desired): readonly PlannedFile[] {
  const skill = fileOf(state, skillFileName), manifestFile = fileOf(state, manifestName);
  const manifest = manifestFile.kind === 'file' ? parseManifest(manifestFile.text, want.manifest.target, want.manifest.scope) : undefined;
  let skillChange: FileChange;
  if (skill.kind !== 'file') skillChange = 'create';
  else if (manifest === undefined || port.digest(skill.text) !== manifest.files[0]?.sha256) skillChange = 'modified';
  else skillChange = skill.text === want.skill ? 'unchanged' : 'overwrite';
  let manifestChange: FileChange;
  if (manifestFile.kind !== 'file') manifestChange = 'create';
  else if (manifest === undefined) manifestChange = 'modified';
  else manifestChange = manifestFile.text === want.manifestText ? 'unchanged' : 'overwrite';
  return [{ path: skillFileName, change: skillChange }, { path: manifestName, change: manifestChange }];
}

/** A file that is neither absent nor a regular file refuses the command. */
const refusedFile = (state: SkillDirectoryState): boolean => managedNames.some((name) => fileOf(state, name).kind === 'other');

type Resolved = { readonly ok: true; readonly target: SkillTarget; readonly scope: SkillScope; readonly place: Place }
  | { readonly ok: false; readonly outcome: CallOutcome };

function resolve(ports: SkillPorts, argv: readonly string[], skill: string, target: string, project: boolean): Resolved {
  const known = skillTargets.find((item) => item === target);
  // An unknown skill name is the `skill` argument's unknown value; an unknown
  // target is `--target`'s invalid value, like an unknown `--domain`. Each
  // lists the valid names, which are constants; the refused text is never
  // echoed (FIX-58).
  if (skill !== skillName) return { ok: false, outcome: usageFailure(argv, { ok: false, argument: 'skill', reason: 'unknown' }, { skills: [skillName] }) };
  if (known === undefined) {
    return { ok: false, outcome: usageFailure(argv, { ok: false, flag: '--target', reason: 'invalid' }, { targets: [...skillTargets] }) };
  }
  const scope: SkillScope = project ? 'project' : 'personal';
  const place = destination(ports, known, scope);
  if (place === undefined) return { ok: false, outcome: scope === 'personal' ? homeFailure(ports.skillEnvironment) : failure('INVALID_CONFIG', 2) };
  return { ok: true, target: known, scope, place };
}

type Target = { readonly target: SkillTarget; readonly scope: SkillScope; readonly place: Place };

async function install(ports: SkillPorts, resolved: Target, confirm: boolean, force: boolean): Promise<CallOutcome> {
  const port = ports.skillFiles;
  const ready = await context(ports);
  if (!ready.ok) return ready.outcome;
  const want = desired(port, ready.source, ready.webRevision, resolved.target, resolved.scope);
  if (want === undefined) return failure('INTERNAL', 1);
  if (await escapes(port, resolved.place, resolved.scope)) return failure('SKILL_PATH_REFUSED', 4);
  const directory = resolved.place.directory;
  const state = await port.inspect(directory, managedNames);
  if (state.kind === 'refused' || refusedFile(state)) return failure('SKILL_PATH_REFUSED', 4);
  const plan = installPlan(port, state, want);
  const modified = plan.filter((file) => file.change === 'modified').map((file) => file.path);
  const blocked = modified.length > 0 && !force;
  const current = plan.every((file) => file.change === 'unchanged');
  const action = blocked ? 'blocked' : current ? 'current' : state.kind === 'absent' ? 'create' : 'update';
  // With --force an edited file is overwritten.
  const files = plan.map((file) => ({ path: file.path, change: file.change === 'modified' && force ? 'overwrite' : file.change }));
  const view = {
    command: 'skill install', skill: skillName, target: resolved.target, scope: resolved.scope, destination: directory, action, files,
    skillVersion: want.manifest.skillVersion, sdkVersion, webRevision: ready.webRevision, confirmed: confirm,
  };
  if (!confirm) return success({ ...view, written: false });
  if (blocked) return failure('SKILL_MODIFIED', 4, modified);
  if (current) return success({ ...view, written: false });
  // The skill file first, the manifest last: a manifest always describes a completed write. Every write is bound to
  // the inspected directory, or to the one the first write created.
  let identity = state.kind === 'directory' ? state.identity : undefined;
  for (const file of files) {
    if (file.change === 'unchanged') continue;
    const text = file.path === skillFileName ? want.skill : want.manifestText;
    identity = await port.write(directory, identity, file.path, text);
    if (identity === undefined) return failure('LOCAL_IO', 1);
  }
  return success({ ...view, written: true });
}

async function uninstall(ports: SkillPorts, resolved: Target, confirm: boolean, force: boolean): Promise<CallOutcome> {
  const port = ports.skillFiles;
  // A project uninstall never follows the checkout out to another install, such as the personal one (issue #179).
  if (await escapes(port, resolved.place, resolved.scope)) return failure('SKILL_PATH_REFUSED', 4);
  const directory = resolved.place.directory;
  const state = await port.inspect(directory, managedNames);
  if (state.kind === 'refused' || refusedFile(state)) return failure('SKILL_PATH_REFUSED', 4);
  const view = { command: 'skill uninstall', skill: skillName, target: resolved.target, scope: resolved.scope, destination: directory,
    confirmed: confirm };
  if (state.kind === 'absent') return success({ ...view, action: 'not-installed', files: [], written: false });
  const manifestFile = fileOf(state, manifestName);
  const manifest = manifestFile.kind === 'file' ? parseManifest(manifestFile.text, resolved.target, resolved.scope) : undefined;
  if (manifest === undefined) {
    // Without a manifest of this scope nothing here is known to be ours: never removed, even with --force.
    return confirm ? failure('SKILL_NOT_MANAGED', 4) : success({ ...view, action: 'unmanaged', files: [], written: false });
  }
  const listed = manifest.files.map((entry) => {
    const file = fileOf(state, entry.path);
    const change: FileChange = file.kind !== 'file' ? 'absent' : port.digest(file.text) === entry.sha256 ? 'remove' : 'modified';
    return { path: entry.path, change };
  });
  const modified = listed.filter((file) => file.change === 'modified').map((file) => file.path);
  const blocked = modified.length > 0 && !force;
  const files = [...listed.map((file) => ({ path: file.path, change: file.change === 'modified' && force ? 'remove' : file.change })),
    { path: manifestName, change: 'remove' as const }];
  const preview = { ...view, action: blocked ? 'blocked' : 'remove', files };
  if (!confirm) return success({ ...preview, written: false });
  if (blocked) return failure('SKILL_MODIFIED', 4, modified);
  // Each removal is bound to the inspected directory and to the exact bytes inspected, so a directory or file
  // replaced since the preview is refused rather than deleted.
  for (const file of files) {
    if (file.change !== 'remove') continue;
    const inspected = fileOf(state, file.path);
    if (inspected.kind !== 'file') continue;
    if (!await port.remove(directory, state.identity, file.path, port.digest(inspected.text))) return failure('LOCAL_IO', 1);
  }
  const directoryRemoved = await port.removeDirectory(directory, state.identity);
  return success({ ...preview, written: true, directoryRemoved });
}

/** One install's state for `skill status`. */
function installState(port: SkillFilePort, state: SkillDirectoryState, want: Desired): { state: string; manifest?: Manifest } {
  if (state.kind === 'refused' || refusedFile(state)) return { state: 'refused' };
  const skill = fileOf(state, skillFileName), manifestFile = fileOf(state, manifestName);
  const manifest = manifestFile.kind === 'file' ? parseManifest(manifestFile.text, want.manifest.target, want.manifest.scope) : undefined;
  if (manifest === undefined) return { state: skill.kind === 'file' || manifestFile.kind === 'file' ? 'unmanaged' : 'absent' };
  if (skill.kind !== 'file') return { state: 'incomplete', manifest };
  if (port.digest(skill.text) !== manifest.files[0]?.sha256) return { state: 'modified', manifest };
  return { state: skill.text === want.skill && manifestFile.kind === 'file' && manifestFile.text === want.manifestText ? 'current' : 'outdated', manifest };
}

async function status(ports: SkillPorts): Promise<CallOutcome> {
  const port = ports.skillFiles;
  const ready = await context(ports);
  if (!ready.ok) return ready.outcome;
  const installs: Dictionary[] = [];
  let skillVersion: string | undefined;
  for (const target of skillTargets) {
    for (const scope of ['personal', 'project'] as const) {
      const place = destination(ports, target, scope);
      const want = desired(port, ready.source, ready.webRevision, target, scope);
      if (want === undefined) return failure('INTERNAL', 1);
      skillVersion = want.manifest.skillVersion;
      if (place === undefined) {
        installs.push({ target, scope, destination: null, state: 'unavailable', skillVersion: null, sdkVersion: null, webRevision: null });
        continue;
      }
      const found = await escapes(port, place, scope) ? { state: 'refused' } : installState(port, await port.inspect(place.directory, managedNames), want);
      installs.push({ target, scope, destination: place.directory, state: found.state, skillVersion: found.manifest?.skillVersion ?? null,
        sdkVersion: found.manifest?.sdkVersion ?? null, webRevision: found.manifest?.webRevision ?? null });
    }
  }
  return success({ command: 'skill status', skill: skillName, skillVersion, sdkVersion, webRevision: ready.webRevision, installs });
}

/** Runs `filestor skill install|uninstall|status`. Never throws. */
export async function runSkill(argv: readonly string[], ports: SkillPorts): Promise<CallOutcome> {
  try {
    const parsed = parseSkill(argv);
    if (!parsed.ok) return usageFailure(argv, parsed);
    const args = parsed.value;
    if (args.action === 'status') return await status(ports);
    const resolved = resolve(ports, argv, args.skill, args.target, args.project);
    if (!resolved.ok) return resolved.outcome;
    return args.action === 'install' ? await install(ports, resolved, args.confirm, args.force) : await uninstall(ports, resolved, args.confirm, args.force);
  } catch {
    return failure('INTERNAL', 1);
  }
}
