import type { Store, Doc } from '../store/store.ts';
import type { EntityDescriptor, EntityContext } from '../entities/types.ts';
import { canonicalize, checksum } from '../checksum.ts';
import { nextVersionId } from '../version.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import nodeModule from 'node:module';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readEntity, writeEntity, entityDir, listEntityIds, stripManagedMarker } from '../layout.ts';
import { applyOverlay, isExcluded, overlayPath, type EnvOverlay } from '../overlay.ts';
import { registerSecret } from '../mask.ts';
import { materializeWorkflowSource, relinkCredentials } from './materialize.ts';
import { decryptCredentialData } from '../entities/credential.ts';
import { prepareWorkflow, UNSET_SETTINGS } from '../entities/workflow.ts';
import { ON_N8N, sameTags, storedTags, tagsOf } from '../entities/workflow-tags.ts';
import { buildDocs, filesOf, readTree, refOptionsFor, type RefLookups } from './apply.ts';
import { credIndex } from './cred-map.ts';
import { planDiff } from './plan.ts';
import { resolveRefs, resolveTables, tablesToTokens, toTokens } from './refs.ts';
import { tableParts, tableProblems } from '../entities/data-table.ts';
import { resolvePromptDocs } from './state.ts';
import { scanWorkflowSecrets } from './secret-scan.ts';
import { CREDENTIAL_DATA_EXAMPLE } from './credential-examples.ts';

// Render a credential apply.ts: name/type + a commented hint for the secret.
// The real `data` value (resolved from process.env at read time) is NEVER written
// back to a file — that would leak the secret into a committed source file.
function credentialSource(body: any): string {
  const example = CREDENTIAL_DATA_EXAMPLE[body.type] ?? '{ apiKey: process.env.MY_TOKEN }';
  const hint = [
    '  // Secret from .env — never write a real value here (n8c/ is committed).',
    `  // \`data\` keys come from the credential type (${body.type}) in n8n:`,
    `  // data: ${example},`,
  ].join('\n');
  // `import type` + the return-type annotation are erasable, so Node still runs
  // this file as-is; the editor gets the real field names from n8c.types.ts. The
  // type argument keeps `data` checked against THIS credential's type.
  return `import type { Credential } from '../../n8c.types.ts';\n\n`
    + `export default (): Credential<${JSON.stringify(body.type)}> => ({\n`
    + `  name: ${JSON.stringify(body.name)},\n  type: ${JSON.stringify(body.type)},\n${hint}\n});\n`;
}

const isRecord = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const same = (a: unknown, b: unknown): boolean => canonicalize(a) === canonicalize(b);
const asJson = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

// ---- how references are written --------------------------------------------------

// How files name another workflow: by its n8n ID, or by {{n8c:workflow:<localId>}}.
export type RefForm = 'id' | 'token';

// What n8c.config.json's workflowRefs asks for. A raw ID in a file is the default
// environment's, so what comes from any other n8n is written with tokens whatever
// the config says.
export function refForm(ctx: EntityContext, config: Record<string, unknown> | undefined): RefForm {
  const form = config?.workflowRefs ?? 'id';
  if (form !== 'id' && form !== 'token') throw new Error(`n8c.config.json: workflowRefs must be "token" or "id", not ${JSON.stringify(form)}`);
  return ctx.isDefaultEnv === false ? 'token' : form;
}

const TOKEN = /^\{\{n8c:workflow:([^\s{}]+)\}\}$/;
const TOKENABLE = /^[^\s{}]+$/; // a folder name with a space or brace cannot be read back from a token
export const tokenOf = (localId: string): string | undefined => (TOKENABLE.test(localId) ? `{{n8c:workflow:${localId}}}` : undefined);

// The localId of the workflow a prompt's source.workflow names, however it is
// written: a token, this environment's n8n ID, the default environment's, or
// already the localId. What names nothing known is returned as it is.
export function sourceWorkflow(written: unknown, lookups: RefLookups): string {
  const text = String(written);
  return TOKEN.exec(text)?.[1] ?? lookups.localIdOf(text) ?? (Object.hasOwn(lookups.listedIds, text) ? lookups.listedIds[text] : text);
}

// ---- what a folder gives now -----------------------------------------------------

// The built src/ units, by node ID, or why they do not build.
export interface Units { codeByNode: Record<string, string>; error?: string; }
const NO_UNITS: Units = { codeByNode: {} };

// One entity as its files give it in this environment. `raw`: before the units and
// the overlay. `error`: why its files cannot be evaluated; it has no bodies then.
export interface Current {
  localId: string; name?: string; raw?: any; body?: any;
  reads: string[];   // which of env, process.env and vars its source read
  touched: boolean;  // the overlay changes it
  error?: string;
}

// A src/ unit replaces its target node's code, as it does for a plan.
function withUnits(body: any, codeByNode: Record<string, string>): any {
  if (!Array.isArray(body.nodes)) return body;
  return { ...body, nodes: body.nodes.map((n: any) => (Object.hasOwn(codeByNode, n.id) ? { ...n, parameters: { ...n.parameters, jsCode: codeByNode[n.id] } } : n)) };
}

// A source that reads a variable straight from the process (a credential's
// `data: process.env.X`, as `n8c create credential` writes it) depends on the
// environment as much as one that reads env or vars. Its reads are recorded through
// a stand-in for process.env that only code run for a readCurrent gets, each call
// with its own record, so reads made at the same time do not mix. Node's module
// loader reads process.env too; those reads are not the source's.
interface Reading { read: Set<string>; tag?: string }
const reading = new AsyncLocalStorage<Reading>();
let watchers = 0;
let restore: (() => void) | undefined;
let hooked = false; // whether helpers can load afresh: Node has module hooks

// Whether the code that read process.env is Node's own: the first frame outside this module.
const byNode = (): boolean => /^\s*at (?:.*\()?node:/.test(new Error().stack?.split('\n').slice(1).find((frame) => !frame.includes(import.meta.url)) ?? '');

// A module is loaded once per process, so a helper that reads process.env when it
// loads would record the read for the first file that imports it only, and every
// later one would read as independent of the environment. During a readCurrent's
// second pass, the project's own modules (any file not in node_modules) are loaded
// afresh for it: each gets the pass's tag in its URL, and passes it on to what it
// imports, so a helper's read is recorded for every file that imports it, at any
// depth, while one file's imports of the same helper stay one module. A module Node
// loads as CommonJS is cached by its path whatever its URL, and one without hooks
// cannot be told apart: those count as reading process.env, so a file is kept
// rather than lost.
const TAG = 'n8c-read';
const tagged = new Map<string, Set<string>>();
let tags = 0;
const tagOf = (url: string | undefined): string | undefined => (url?.startsWith('file:') ? new URL(url).searchParams.get(TAG) ?? undefined : undefined);
const ownModule = (url: string): boolean => url.startsWith('file:') && !new URL(url).pathname.split('/').includes('node_modules');

// Installed and removed with the stand-in; undefined where Node has no module hooks.
function loadingAfresh(): { deregister(): void } | undefined {
  if (typeof nodeModule.registerHooks !== 'function') return undefined;
  return nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      // The importer's tag, while its read lasts: a module kept from an earlier read,
      // through globalThis say, that imports later loads afresh for the current one.
      const tag = [tagOf(context.parentURL), reading.getStore()?.tag].find((t) => t !== undefined && tagged.has(t));
      const read = tagged.get(tag!);
      if (!read || !ownModule(resolved.url)) return resolved;
      // A list, or on some Node 22 releases a Set, for a require().
      if ([...context.conditions].includes('require')) { read.add('process.env'); return resolved; }
      const url = new URL(resolved.url);
      url.searchParams.set(TAG, tag!);
      return { ...resolved, url: url.href };
    },
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (String(loaded.format).startsWith('commonjs')) tagged.get(tagOf(url)!)?.add('process.env');
      return loaded;
    },
  });
}

// `afresh`: load the project's modules afresh for this run, to record their reads.
async function watchingProcessEnv<T>(read: Set<string>, afresh: boolean, run: () => Promise<T>): Promise<T> {
  if (watchers++ === 0) {
    const saved = Object.getOwnPropertyDescriptor(process, 'env')!;
    const env = process.env;
    const note = (): void => { if (!byNode()) reading.getStore()?.read.add('process.env'); };
    const stand = new Proxy(env, {
      get(target, key) { note(); return Reflect.get(target, key); },
      has(target, key) { note(); return Reflect.has(target, key); },
      ownKeys(target) { note(); return Reflect.ownKeys(target); },
      getOwnPropertyDescriptor(target, key) { note(); return Reflect.getOwnPropertyDescriptor(target, key); },
      // Set on process.env itself, as outside a read: with the stand-in as receiver,
      // process.env would refuse a variable that is already set.
      set(target, key, value) { return Reflect.set(target, key, value); },
    });
    Object.defineProperty(process, 'env', {
      configurable: true, enumerable: saved.enumerable,
      get: () => (reading.getStore() ? stand : env),
    });
    const hooks = loadingAfresh();
    hooked = hooks !== undefined;
    restore = () => { hooks?.deregister(); Object.defineProperty(process, 'env', saved); };
  }
  const tag = afresh ? String(++tags) : undefined;
  if (tag !== undefined) {
    if (!hooked) read.add('process.env');
    tagged.set(tag, read);
  }
  try {
    return await reading.run({ read, tag }, run);
  } finally {
    if (tag !== undefined) tagged.delete(tag);
    if (--watchers === 0) restore!();
  }
}

// Whether a source depends on the environment is seen by evaluating it: its text may
// name vars in a comment only, or pass its context on to a helper without naming it.
// It is evaluated twice. First as a plan and apply evaluate it, with the helpers all
// files share, so its body holds what another file put in them; then with helpers of
// its own, loaded afresh, only to record what they read when they load. The body
// pass comes first so that it sees shared state as a plan does: the second pass
// changes no shared helper of the project, but its own file may change a package in
// node_modules or globalThis again. When the second pass throws, its record may miss
// a read, so the file counts as reading process.env.
export async function readCurrent(root: string, kind: string, localId: string, ctx: EntityContext, overlay: EnvOverlay | undefined, units: Units = NO_UNITS): Promise<Current> {
  const files = filesOf(ctx);
  const read = new Set<string>();
  const watched = { get env() { read.add('env'); return files.env; }, get vars() { read.add('vars'); return files.vars; } };
  try {
    const { metadata, body: raw } = await watchingProcessEnv(read, false, () => readEntity(root, kind, localId, {}, watched));
    await watchingProcessEnv(read, true, () => readEntity(root, kind, localId, {}, watched)).catch(() => read.add('process.env'));
    if (!isRecord(raw)) throw new Error('its export is not an object');
    if (kind === 'workflows' && !Array.isArray(raw.nodes ?? [])) throw new Error('its nodes are not a list');
    const built = kind === 'workflows' ? withUnits(raw, units.codeByNode) : raw;
    if (kind === 'credentials') registerSecret(built.data);
    const { body, touched } = applyOverlay(kind, localId, built, overlay);
    if (kind === 'credentials') registerSecret((body as any).data);
    // As readTree gives it, so its checksum is the one a plan computes.
    const defined = Object.fromEntries(Object.entries(body as any).filter(([, v]) => v !== undefined));
    return { localId, name: metadata.name, raw, body: defined, reads: [...read].sort(), touched };
  } catch (e) {
    return { localId, reads: [...read].sort(), touched: false, error: messageOf(e).split('\n')[0] };
  }
}

// A folder with no source holds nothing that could be lost: a metadata.json alone,
// or an empty folder.
const hasSource = (root: string, kind: string, localId: string): boolean =>
  ['apply.ts', 'nodes'].some((name) => existsSync(join(entityDir(root, kind, localId), name)));

// ---- how a folder differs from what is exported ----------------------------------

// What the n8n editor stores next to a workflow's ID for its own display.
export function withoutCaches(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutCaches);
  if (!isRecord(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'cachedResultName' && k !== 'cachedResultUrl').map(([k, x]) => [k, withoutCaches(x)]));
}

// Settings n8n adds by itself, or that mean the same as no setting.
const N8N_SETTINGS: Readonly<Record<string, unknown>> = { callerPolicy: 'workflowsFromSameOwner', availableInMCP: false, executionOrder: 'v1', ...UNSET_SETTINGS };

// `pushed`: what a push of `mine` would change on an n8n holding `theirs`, by field,
// node name or `active`, compared as a plan does. `unset`: what `theirs` has and
// `mine` does not name, so a push would leave it.
// Tags are compared by planExport: they are metadata.json's, not the source's.
async function workflowParts(ctx: EntityContext, localId: string, mine: any, theirs: any, credDefs: Record<string, unknown>): Promise<{ pushed: string[]; unset: string[] }> {
  const sent = async (b: any) => ({ ...(await prepareWorkflow(ctx, localId, b, credDefs, { plan: true })).body, active: b.active });
  const [a, b] = [await sent(mine), await sent(theirs)];
  const d = planDiff(a, b);
  const pushed = [...(d.fields ?? []), ...d.nodes.filter((n) => n.status !== 'identical').map((n) => n.name), ...(d.setActive === undefined ? [] : ['active'])];
  const unset = Object.keys(b.settings).filter((k) => a.settings[k] === undefined && b.settings[k] !== N8N_SETTINGS[k]).map((k) => `settings.${k}`);
  if (a.description === undefined && stripManagedMarker(b.description) !== '') unset.push('description');
  if (a.nodeGroups === undefined && b.nodeGroups !== undefined) unset.push('nodeGroups');
  return { pushed, unset };
}

// The differing top-level fields of a credential or prompt. A credential's data can
// never be read back from n8n, so it says nothing; a prompt's references are
// compared as this environment resolves them.
async function leafParts(ctx: EntityContext, kind: string, mine: any, theirs: any, lookups: RefLookups): Promise<string[]> {
  if (kind === 'dataTables') return tableProblems('', mine, undefined).length ? ['columns'] : tableParts(mine, theirs);
  if (kind === 'credentials') return ['name', 'type'].filter((k) => !same(mine[k], theirs[k]));
  const { docs } = await resolvePromptDocs(ctx, kind, [mine, theirs].map((body) => ({ localId: '', name: '', body: asJson(body), checksum: '' })));
  const [a, b] = docs.map((d): any => {
    const body: any = d.resolved ?? d.body;
    return isRecord(body.source) ? { ...body, source: { ...body.source, workflow: sourceWorkflow(body.source.workflow, lookups) } } : body;
  });
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !same(a[k], b[k]));
}

// Are these two bodies the same prompt here, whatever form their references have?
export const samePrompt = async (ctx: EntityContext, mine: unknown, theirs: unknown, lookups: RefLookups): Promise<boolean> =>
  !(await leafParts(ctx, 'prompts', mine, theirs, lookups)).length;

// The tags metadata.json gets: those the document names. A document that says nothing
// leaves what the files declare, and no tags are written as an empty list only where the
// files declared some, so files that never named tags still leave n8n's alone.
function tagsForFile(body: unknown, declared: string[] | undefined): string[] | undefined {
  const had = storedTags(body, declared);
  if (!had) return declared;
  return had.length || declared ? had : undefined;
}

// Did pull or restore write this workflow's files, with no change by hand since?
// Rendering what they give then results in the same text. Such files are kept equal
// to everything n8n has, editor data included: nobody's work is in them.
function isGenerated(root: string, c: Current): boolean {
  const dir = entityDir(root, 'workflows', c.localId);
  if (readdirSync(dir).some((name) => !['metadata.json', 'apply.ts', 'environment.json'].includes(name))) return false;
  const { description: _description, tags: _tags, ...body } = c.raw;
  const unix = (text: string) => text.replace(/\r\n/g, '\n');
  return unix(readFileSync(join(dir, 'apply.ts'), 'utf8')) === unix(materializeWorkflowSource(body));
}

// ---- the plan --------------------------------------------------------------------

export interface ExportOptions {
  form?: RefForm;             // refForm's answer (default: raw IDs, and tokens outside the default environment)
  force?: boolean;            // write what is otherwise kept and reported
  units?: Units;
  from?: 'n8n' | 'release';   // what the docs are (default: n8n)
  idList?: boolean;           // also write workflow-ids.json
}

// An entity whose folder stays as it is although it differs. `why` is absent outside
// the default environment, where one reason holds for all of them.
export interface Kept { kind: string; localId: string; name: string; what: string; why?: string; }

// The changes one export makes to the files, worked out before any of them is made.
// `write` puts an entity's new files under the folder it is given, in the same place
// they have under the n8c root.
export interface ExportPlan {
  kind: string;
  writes: { localId: string; write: (root: string) => void }[];
  removes: string[];
  idList?: string;    // workflow-ids.json's new text
  holds: string[];    // the localIds whose files give what was exported, once written
  kept: Kept[];
  warnings: string[]; // hardcoded-secret findings (n8c/ is committed)
}

// Render a set of entity docs to files, and say what stayed as it was. A workflow
// becomes a single readable `apply.ts` + `metadata.json`; credentials and prompts
// export as a leaf apply.ts.
export async function exportDocs(desc: EntityDescriptor, root: string, docs: Doc[], ctx?: EntityContext, opts?: ExportOptions): Promise<ExportPlan> {
  const plan = await planExport(desc, root, docs, ctx, opts);
  writeExport(root, [plan]);
  return plan;
}

// The same for a stored VERSION.
export async function exportVersion(store: Store, desc: EntityDescriptor, root: string, versionId: string, ctx?: EntityContext, opts?: ExportOptions): Promise<ExportPlan> {
  const plan = await planVersion(store, desc, root, versionId, ctx, opts);
  writeExport(root, [plan]);
  return plan;
}

// Throws if the version has no docs.
export async function planVersion(store: Store, desc: EntityDescriptor, root: string, versionId: string, ctx?: EntityContext, opts?: ExportOptions): Promise<ExportPlan> {
  const docs = await store.getVersion(desc.kind, versionId);
  if (!docs.length) throw new Error(`version ${versionId} not found for ${desc.kind}`);
  return planExport(desc, root, docs, ctx, { ...opts, from: 'release' });
}

// A caller with no environment (tests, a one-off export): the default one, no IDs.
const BARE: EntityContext = { env: 'default', encrypted: false, getDefinitions: async () => ({}) };

// What exporting `docs` changes, with nothing changed yet: an error here leaves the
// files as they are. `docs` is the FULL set for the kind (a pull, or a full version),
// so a folder that is not in it is an orphan and goes: left behind, it would read as
// a phantom "create" in every plan.
//
// Every environment shares the files, so some are only reported on unless `force` is
// given: all of them, outside the default environment; and in it, a folder whose
// source reads env or vars, that the overlay changes, or that cannot be evaluated.
// Files that already give what is exported stay as they are, to the byte. What the
// overlay excludes is neither written, removed nor reported, `force` or not: its
// folder may be the only copy of the source.
export async function planExport(desc: EntityDescriptor, root: string, docs: Doc[], ctx: EntityContext = BARE, opts: ExportOptions = {}): Promise<ExportPlan> {
  const { kind } = desc;
  const { overlay } = await readTree(root, ctx, {}, []);
  const { units = NO_UNITS, force = false, from = 'n8n' } = opts;
  const isDefault = ctx.isDefaultEnv !== false;
  const form = opts.form ?? (isDefault ? 'id' : 'token');
  const lookups = await refOptionsFor(ctx);
  const ownIds = byN8nId(await ctx.getDefinitions('workflows'));
  const credDefs = kind === 'workflows' ? await ctx.getDefinitions('credentials') : {};
  const folders = listEntityIds(root, kind).filter((id) => !isExcluded(overlay, id));
  const source = from === 'release' ? 'the release' : kind === 'promptContents' ? 'the database' : 'n8n';
  const plan: ExportPlan = { kind, writes: [], removes: [], holds: [], kept: [], warnings: [] };

  // A prompt pulled from an excluded workflow is excluded with it.
  const isOut = (body: any): boolean => kind === 'prompts' && isRecord(body?.source) && isExcluded(overlay, sourceWorkflow(body.source.workflow, lookups));
  const guardOf = (c: Current): string | undefined =>
    c.error ? `its files cannot be evaluated (${c.error})`
      : c.touched ? `${basename(overlayPath('', ctx.env))} changes it`
      : c.reads.length ? `its source reads ${c.reads.join(' and ')}` : undefined;
  const keep = (localId: string, name: string | undefined, what: string, why?: string): void => { plan.kept.push({ kind, localId, name: name ?? localId, what, why }); };

  for (const d of docs) {
    if (isExcluded(overlay, d.localId) || isOut(d.body)) continue;
    const warn = (): void => { if (kind === 'workflows') for (const f of scanWorkflowSecrets(d.body)) plan.warnings.push(`${d.name} (${d.localId}) → ${f}`); };
    const current = folders.includes(d.localId) && hasSource(root, kind, d.localId) ? await readCurrent(root, kind, d.localId, ctx, overlay, units) : undefined;
    const verdict = current ? await compare(current, d) : isDefault || force ? 'write' : { what: `on ${source}, with no files` };
    if (verdict === 'tags') {
      plan.holds.push(d.localId);
      plan.writes.push({ localId: d.localId, write: writesTags(root, d.localId, tagsForFile(d.body, tagsOf(current!.raw))!) });
      continue;
    }
    if (verdict === 'same') { plan.holds.push(d.localId); if (isDefault) warn(); continue; }
    if (verdict !== 'write') { keep(d.localId, current?.name ?? d.name, verdict.what, verdict.why); continue; }
    const { body, stays } = inForm(d.body);
    if (stays.length) { keep(d.localId, current?.name ?? d.name, `not written, because IDs of this environment's n8n would go into the shared files: ${stays.join('; ')}`); continue; }
    warn();
    plan.holds.push(d.localId);
    plan.writes.push({ localId: d.localId, write: renderEntity(kind, { ...d, body }, ctx, credDefs, tagsOf(current?.raw)) });
  }

  const exported = new Set(docs.map((d) => d.localId));
  for (const localId of folders.filter((id) => !exported.has(id))) {
    const orphan = hasSource(root, kind, localId) ? await readCurrent(root, kind, localId, ctx, overlay, units) : undefined;
    if (isOut(orphan?.body)) continue;
    const why = orphan && guardOf(orphan);
    if (isDefault && !why) plan.removes.push(localId);
    else keep(localId, orphan?.name, `not ${source === 'n8n' ? 'on' : 'in'} ${source}`, isDefault ? why : undefined);
  }
  if (opts.idList && isDefault) plan.idList = changedIdList(root, ownIds);
  return plan;

  // 'same': the files give it already. 'write': replace them. 'tags': only metadata.json's
  // list of tags changes, whatever the source reads. Otherwise what differs,
  // and why they stay.
  async function compare(c: Current, d: Doc): Promise<'same' | 'write' | 'tags' | { what: string; why?: string }> {
    const guard = guardOf(c);
    if (c.error) return force ? 'write' : { what: '', why: guard };
    const stay = (parts: string[], why?: string) => ({ what: `differs from ${source} in ${parts.join(', ')}`, why: isDefault ? why : undefined });
    if (kind !== 'workflows') {
      const parts = await leafParts(ctx, kind, c.body, d.body, lookups);
      if (!parts.length) return 'same';
      return force || (isDefault && !guard) ? 'write' : stay(parts, guard);
    }
    if (isDefault && !guard && isGenerated(root, c)) return sameGenerated(c, d) ? 'same' : 'write';
    const now = await workflowParts(ctx, d.localId, c.body, d.body, credDefs);
    const pins = isDefault && !same(c.body.pinData ?? {}, (d.body as any).pinData ?? {}) ? ['pinData'] : [];
    const others = [...now.pushed, ...now.unset, ...pins];
    const [declared, sent] = [tagsOf(c.raw), tagsOf(c.body)];
    const parts = sameTags(sent, tagsForFile(d.body, sent)) ? others : [...others, 'tags'];
    if (!parts.length) return 'same';
    const itsOwn = declared !== undefined || from === 'release';
    if (!others.length && (isDefault || force) && sameTags(declared, sent) && (itsOwn || force)) return 'tags';
    if (force) return 'write';
    if (!isDefault || guard) return stay(parts, guard);
    // Written by hand. It is replaced for a difference its own files make: not for the
    // code of a src/ unit nor, on a pull, for what n8n has and the files never set.
    const own = (await workflowParts(ctx, d.localId, c.body, withUnits(d.body, units.codeByNode), credDefs)).pushed;
    if (from === 'release') own.push(...now.unset);
    if (!own.length) return stay(parts, 'its files do not set that');
    return units.error && from === 'n8n' ? stay(parts, `src/ does not build (${units.error})`) : 'write';
  }

  // Compares all a generated file holds, n8n's own keys included. What the editor
  // cached next to an ID counts only where files keep it: not beside a token.
  function sameGenerated(c: Current, d: Doc): boolean {
    const tokens = form === 'token' || /\{\{n8c:(workflow|dataTable):/.test(JSON.stringify(c.raw));
    const toLocal = Object.fromEntries(credIndex(credDefs));
    const all = (body: any): unknown => {
      const { tags: _tags, [ON_N8N]: _onN8n, ...b } = resolveTables(resolveRefs(asJson(body) as any, lookups).body, lookups.tables).body;
      const linked = { ...b, nodes: relinkCredentials(b.nodes ?? [], toLocal) };
      return tokens ? withoutCaches(linked) : linked;
    };
    const declared = tagsOf(c.raw);
    return c.name === d.name && same(all(c.raw), all(d.body)) && sameTags(declared, tagsForFile(d.body, declared));
  }

  // A body as the files are to hold it. Outside the default environment nothing that
  // names a workflow of this n8n may reach them: `stays` lists what could not be
  // turned into a token.
  function inForm(body: any): { body: any; stays: string[] } {
    if (form === 'id' && kind === 'workflows') return { body: tablesToTokens(body, lookups.tables.localIdOf), stays: [] };
    if (form === 'id' || kind === 'credentials' || kind === 'dataTables') return { body, stays: [] };
    const notWorkflow = kind !== 'workflows';
    const stays: string[] = [];
    const listedIds = { ...lookups.listedIds, ...ownIds };
    const known = new Set([...listEntityIds(root, 'workflows'), ...Object.values(listedIds)]);
    let out: any;
    if (isDefault) out = toTokens(body, lookups.localIdOf, { notWorkflow });
    else {
      // The walk that resolves references, told that no workflow has an ID: it leaves
      // a token for each workflow it knows, and reports every other ID.
      const r = resolveRefs(body, { isDefaultEnv: false, notWorkflow, listedIds, idOf: () => undefined, willExist: (id) => known.has(id) && TOKENABLE.test(id) });
      out = r.body;
      for (const p of [...r.problems, ...r.notices]) stays.push(`"${p.ref}" in ${p.node === undefined ? p.path : `node "${p.node}" (${p.path})`}`);
    }
    if (kind === 'workflows') {
      out = tablesToTokens(out, lookups.tables.localIdOf);
      if (!isDefault) for (const t of resolveTables(out, { idOf: () => undefined, willExist: () => true }).raw) stays.push(`"${t.id}" in node "${t.node}" (${t.path})`);
    }
    if (kind === 'prompts' && isRecord(body.source)) {
      // A workflow that is gone may have left its raw ID here.
      const from = sourceWorkflow(body.source.workflow, lookups);
      if (known.has(from)) out = { ...out, source: { ...out.source, workflow: tokenOf(from) ?? from } };
      else if (!isDefault) stays.push(`"${from}" in source.workflow`);
    }
    return { body: out, stays };
  }
}

// The same folder with another list of tags in its metadata.json.
const writesTags = (from: string, localId: string, tags: string[]) => (root: string): void => {
  const dir = entityDir(root, 'workflows', localId);
  cpSync(entityDir(from, 'workflows', localId), dir, { recursive: true, verbatimSymlinks: true });
  const file = join(dir, 'metadata.json');
  writeFileSync(file, json({ ...JSON.parse(readFileSync(file, 'utf8')), tags }));
};

// ---- workflow-ids.json -----------------------------------------------------------

const ID_LIST = 'workflow-ids.json';

// A workflow mapping the other way round: n8n ID → localId.
const byN8nId = (defs: Record<string, unknown>): Record<string, string> => Object.fromEntries(Object.entries(defs).map(([localId, id]) => [String(id), localId]));

// The default environment's n8n workflow ID → localId, so every other one can read
// the raw IDs in the files. Undefined when the file says so already.
function changedIdList(root: string, ids: Record<string, string>): string | undefined {
  const text = json(Object.fromEntries(Object.entries(ids).sort(([a], [b]) => (a < b ? -1 : 1))));
  const file = join(root, ID_LIST);
  // Line endings aside: a Windows checkout may hold the file with CRLF.
  return existsSync(file) && readFileSync(file, 'utf8').replace(/\r\n/g, '\n') === text ? undefined : text;
}

// ---- writing ---------------------------------------------------------------------

// An entity's new files. They are rendered here, so whatever cannot be rendered
// fails before any file changes; the function returned only writes them.
// `declared`: the tags a workflow's files name now.
function renderEntity(kind: string, d: Doc, ctx: EntityContext, credDefs: Record<string, unknown>, declared: string[] | undefined): (root: string) => void {
  if (kind === 'workflows') return writesFiles(kind, d.localId, renderWorkflow(d, credDefs, tagsForFile(d.body, declared)));
  if (kind === 'credentials') {
    // decrypt (keeps env: markers) so the file shows markers, not a blob.
    const body = decryptCredentialData(ctx, d.body as any);
    return writesFiles(kind, d.localId, { 'metadata.json': json({ name: d.name }), 'apply.ts': credentialSource(body) });
  }
  return (root) => writeEntity(root, kind, d.localId, { name: d.name }, d.body);
}

const json = (value: unknown): string => JSON.stringify(value, null, 2) + '\n';

const writesFiles = (kind: string, localId: string, files: Record<string, string>) => (root: string): void => {
  const dir = entityDir(root, kind, localId);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
};

function renderWorkflow(d: Doc, credDefs: Record<string, unknown>, tags: string[] | undefined): Record<string, string> {
  // n8nCredId → credentialLocalId (UUID-preferring), so exported files reference
  // credentials by env-neutral localId — never the sticky n8n id.
  const n8nIdToLocal = Object.fromEntries(credIndex(credDefs));
  // Validate credential refs FIRST — no silent fallback to raw n8n id.
  const used: Record<string, unknown> = {};
  for (const node of (d.body as any)?.nodes ?? []) {
    for (const ref of Object.values<any>(node?.credentials ?? {})) {
      if (!ref?.id) continue;
      // relink an n8n id → localId, OR keep a ref that's ALREADY a localId
      // (idempotent — a re-export of an applied workflow shouldn't throw).
      const localId = n8nIdToLocal[String(ref.id)] ?? (Object.hasOwn(credDefs, String(ref.id)) ? String(ref.id) : undefined);
      if (!localId) throw new Error(`workflow "${d.name ?? d.localId}": credential ${ref.id}${ref.name ? ` (${ref.name})` : ''} has no localId mapping. ` +
        `A pull maps every credential referenced by a workflow node, so this usually means the credential is not reachable by your API key — ` +
        `e.g. it lives in a different n8n project (set \`n8nProjectId\` in n8c.config.json) or the key lacks access to it.`);
      used[localId] = { name: ref.name };
    }
  }
  // The description goes to metadata.json, as in the nodes/ layout: the flat reader
  // passes it through to the body, and it stays editable there. In apply.ts it would
  // win over metadata.json, so an edit made in metadata.json would silently do nothing.
  // The tags are read from metadata.json alone.
  const { description, tags: _tags, [ON_N8N]: _onN8n, ...body } = d.body as any;
  const meta: any = { name: d.name };
  if (typeof description === 'string' && description !== '') meta.description = description;
  if (tags) meta.tags = tags;
  const files: Record<string, string> = { 'metadata.json': json(meta), 'apply.ts': materializeWorkflowSource(body, n8nIdToLocal) };
  // environment.json: the credentials this workflow uses, by env-neutral
  // localId + name — a committed record of the credentials this workflow uses.
  if (Object.keys(used).length) files['environment.json'] = json({ credentials: used });
  return files;
}

// Make every planned change, or none. The new folders are written complete in a
// working folder next to the old ones first (a full disk stops there), then swapped
// in by renames, the old ones moved aside; if one fails, every move is undone. The
// old folders are deleted last, once everything is in place.
export function writeExport(root: string, plans: ExportPlan[]): void {
  if (!plans.some((p) => p.writes.length || p.removes.length || p.idList !== undefined)) return;
  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, '.n8c-export-'));
  const undo: (() => void)[] = [];
  const move = (from: string, to: string): void => {
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
    undo.unshift(() => renameSync(to, from));
  };
  // `at`: where a folder or file is below the root, and below new/ and old/.
  const swap = (at: string, isNew: boolean): void => {
    if (existsSync(join(root, at))) move(join(root, at), join(work, 'old', at));
    if (isNew) move(join(work, 'new', at), join(root, at));
  };
  try {
    mkdirSync(join(work, 'new'));
    for (const p of plans) {
      for (const w of p.writes) w.write(join(work, 'new'));
      if (p.idList !== undefined) writeFileSync(join(work, 'new', ID_LIST), p.idList);
    }
    for (const p of plans) {
      for (const w of p.writes) swap(entityDir('', p.kind, w.localId), true);
      for (const localId of p.removes) swap(entityDir('', p.kind, localId), false);
      if (p.idList !== undefined) swap(ID_LIST, true);
    }
  } catch (e) {
    try { for (const back of undo) back(); } catch {
      throw new Error(`${messageOf(e)}; the files it had moved aside could not be put back, and are in ${join(basename(root), basename(work))}: move them back by hand`);
    }
    rmSync(work, { recursive: true, force: true });
    throw e;
  }
  rmSync(work, { recursive: true, force: true });
}

export async function importDir(store: Store, desc: EntityDescriptor, root: string, ctx: EntityContext): Promise<{ versionId: string }> {
  const docs = await buildDocs(desc, root, ctx);
  const bundleChecksum = checksum(docs.map((d) => d.checksum).sort());
  const versionId = nextVersionId();
  await store.withTransaction((session) => store.createSnapshot(desc.kind, versionId, docs, bundleChecksum, session));
  return { versionId };
}
