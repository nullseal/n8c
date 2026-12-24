import type { Store, Doc } from '../store/store.ts';
import type { EntityDescriptor, EntityContext } from '../entities/types.ts';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { checksum } from '../checksum.ts';
import { readEntity, listEntityIds, kindDir } from '../layout.ts';
import { nextVersionId } from '../version.ts';
import { buildSources } from './build.ts';
import { loadOverlay, applyOverlay, isExcluded, findForbidden, overlayPath, type EnvOverlay } from '../overlay.ts';
import type { RefOptions, RefUse, RefProblem, RefNotice, TableRefs } from './refs.ts';
import { createVars, type FileContext } from '../vars.ts';
import { envFileName } from '../env.ts';
import { registerSecret } from '../mask.ts';

type NodeRow = { id: string; name: string; checksum: string; status: 'identical' | 'changed' | 'new' | 'removed' };
type PlanRow = { localId: string; status: 'identical' | 'changed' | 'new'; checksum: string; nodes?: NodeRow[] };

// Per-node diff of a workflow body against its previous live body (match by
// node id, else name). Node checksum ignores volatile fields (incl. id).
export function diffNodes(desiredBody: any, liveBody: any): NodeRow[] {
  const key = (n: any) => n?.id ?? n?.name;
  const live = new Map<string, string>();
  for (const n of liveBody?.nodes ?? []) live.set(key(n), checksum(n));
  const rows: NodeRow[] = [];
  const seen = new Set<string>();
  for (const n of desiredBody?.nodes ?? []) {
    const k = key(n); seen.add(k);
    const h = checksum(n);
    const prev = live.get(k);
    rows.push({ id: n?.id ?? k, name: n?.name ?? k, checksum: h, status: prev === undefined ? 'new' : prev === h ? 'identical' : 'changed' });
  }
  for (const n of liveBody?.nodes ?? []) if (!seen.has(key(n))) rows.push({ id: n?.id ?? key(n), name: n?.name ?? key(n), checksum: checksum(n), status: 'removed' });
  return rows;
}

// Every kind the files can hold, in the order a plan deploys them.
export const KINDS = ['credentials', 'dataTables', 'prompts', 'promptContents', 'workflows'];

// The kinds this store/env actually processes. promptContents is Mongo-only —
// skip it when the active store doesn't serve it (e.g. sqlite). Undefined means
// enabled (backward compatible with hand-built contexts in tests).
export function activeKinds(ctx: EntityContext): string[] {
  return ctx.promptContentsEnabled === false ? KINDS.filter((k) => k !== 'promptContents') : KINDS;
}

// What tree files are evaluated with. A context built by hand (tests) has no
// files: its environment then has no variables, so vars.require fails, naming it.
export function filesOf(ctx: EntityContext): FileContext {
  return ctx.files ?? { env: ctx.env, vars: createVars({}, envFileName(ctx.env)) };
}

// One entity as this environment gets it. `raw` is the files' body, before the
// overlay: the overlay's own check compares with it. `body` is what n8n or the
// store receives: the overlay applied, then any top-level field whose value is
// undefined dropped, as JSON would drop it.
export interface TreeEntry {
  localId: string; name: string; metadata: any;
  raw: unknown; body: unknown;
  added: string[];     // overlay paths the plan shows (applyOverlay's `added`)
  replaced: string[];  // replace keys that matched this body
  touched: boolean;    // the overlay changes it
  prompts: TreeEntry[]; // a workflow's node prompts (prompt.ts), as kind prompts
}
export interface Tree {
  overlay: EnvOverlay | undefined;       // the object loadOverlay returned
  entries: Record<string, TreeEntry[]>;  // kind → each entity this environment deploys
  excluded: Record<string, string[]>;    // kind → the localIds the overlay excludes
}

function dropUndefined(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  return Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
}

function entryOf(kind: string, localId: string, name: string, metadata: any, raw: unknown, overlay: EnvOverlay | undefined, prompts: TreeEntry[] = []): TreeEntry {
  const applied = applyOverlay(kind, localId, raw, overlay);
  const body = dropUndefined(applied.body);
  // The overlay's data may be literal text in its file, not read through vars.
  if (kind === 'credentials') registerSecret((body as any)?.data);
  return { localId, name, metadata, raw, body, added: applied.added, replaced: applied.replaced, touched: applied.touched, prompts };
}

// Read the files for this environment: every reader (validation, plan, the
// bundle checksum, collectExtra) goes through here, so they all see the same
// bodies. Excluded entities are skipped before their files are evaluated. The
// overlay is read next to n8c.config.json, which is not the n8c root's parent when
// the config's `root` is nested ("infra/n8c") or the project folder itself (".").
export async function readTree(root: string, ctx: EntityContext, codeByNode: Record<string, string> = {}, kinds: string[] = KINDS): Promise<Tree> {
  const files = filesOf(ctx);
  const overlay = await loadOverlay(ctx.projectDir ?? dirname(root), files);
  const workflowIds = listEntityIds(root, 'workflows');
  factsOf.set(ctx, {
    deployed: new Set(workflowIds.filter((id) => !isExcluded(overlay, id))),
    excluded: new Set(workflowIds.filter((id) => isExcluded(overlay, id))),
    forbid: overlay?.forbid ?? [],
    listedIds: readListedIds(root),
    tables: new Set(listEntityIds(root, 'dataTables').filter((id) => !isExcluded(overlay, id))),
    excludedTables: new Set(listEntityIds(root, 'dataTables').filter((id) => isExcluded(overlay, id))),
  });
  const entries: Record<string, TreeEntry[]> = {};
  const excluded: Record<string, string[]> = {};
  for (const kind of kinds) {
    entries[kind] = [];
    excluded[kind] = [];
    for (const localId of listEntityIds(root, kind)) {
      if (isExcluded(overlay, localId)) { excluded[kind].push(localId); continue; }
      let read: Awaited<ReturnType<typeof readEntity>>;
      try {
        read = await readEntity(root, kind, localId, kind === 'workflows' ? codeByNode : {}, files);
      } catch (e) {
        // Which file: a variable's error names the variable and its env file, not the entity.
        throw new Error(`${kindDir(kind)}/${localId}: ${e instanceof Error ? e.message : String(e)}`);
      }
      const { metadata, body, prompts } = read;
      if (kind === 'credentials') registerSecret((body as any)?.data);
      const carried = prompts.map((p) => entryOf('prompts', p.localId, p.name, {}, p.body, overlay));
      entries[kind].push(entryOf(kind, localId, metadata.name ?? localId, metadata, body, overlay, carried));
    }
  }
  return { overlay, entries, excluded };
}

// ---- workflow references --------------------------------------------------------

// What a run learns from the files that the push of one workflow needs too: which
// workflows this environment deploys, which the overlay excludes, its forbidden
// text, and the default environment's listed IDs. Kept per context by readTree,
// which every plan and apply calls before comparing or pushing.
interface TreeFacts {
  deployed: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
  forbid: readonly string[];
  listedIds: Record<string, string> | undefined;
  tables: ReadonlySet<string>;          // the data tables this environment deploys
  excludedTables: ReadonlySet<string>;
  tableIds?: Record<string, string | undefined>; // see adoptTableIds
  unmade?: ReadonlySet<string>;                  // those n8n offers no way to make
}
const factsOf = new WeakMap<object, TreeFacts>();

// What a plan found out about n8n's data tables, for the rest of it: the ID of each table
// n8n has, undefined for one the plan makes. `deployed`: false when n8n offers none, so a
// table without an ID gets none either.
export function adoptTableIds(ctx: EntityContext, ids: Record<string, string | undefined>, deployed: boolean): void {
  const facts = factsOf.get(ctx)!;
  factsOf.set(ctx, { ...facts, tableIds: ids, ...(deployed ? {} : { tables: new Set<string>(), unmade: facts.tables }) });
}

// n8c/workflow-ids.json: the default environment's n8n workflow ID → localId.
function readListedIds(root: string): Record<string, string> | undefined {
  const file = join(root, 'workflow-ids.json');
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, 'utf8');
  let ids: unknown;
  try { ids = JSON.parse(text); } catch { ids = undefined; } // not JSON: the same fix
  if (!ids || typeof ids !== 'object' || Array.isArray(ids) || Object.values(ids).some((v) => typeof v !== 'string')) {
    throw new Error(`${join(basename(root), 'workflow-ids.json')}: must map each of the default environment's n8n workflow IDs to a localId (a folder name under workflows/) — fix the file, or delete it and run \`n8c pull\` in the default environment, which writes it again`);
  }
  return ids as Record<string, string>;
}

export interface RefLookups extends RefOptions {
  localIdOf(n8nId: string): string | undefined; // this environment's n8n ID → localId
  excluded: ReadonlySet<string>;                // workflows the overlay excludes and that have no ID here
  forbid: readonly string[];
  tables: {
    idOf(localId: string): string | undefined;    // this environment's n8n ID of a data table
    willExist(localId: string): boolean;          // in the files here, so this plan makes it
    localIdOf(n8nId: string): string | undefined;
    excluded: ReadonlySet<string>;
    offered(localId: string): boolean;            // in the files here, and n8n offers no tables
  };
}

// The lookups resolveRefs needs for this environment, all by own key, so a localId
// or an ID such as "constructor" never finds an Object member. A reference to an
// excluded workflow goes to the copy whose ID is recorded here, and is reported when
// there is none. In the default environment its own mapping counts as listed too:
// n8c/workflow-ids.json may not exist yet.
export async function refOptionsFor(ctx: EntityContext): Promise<RefLookups> {
  const facts = factsOf.get(ctx);
  const isDefaultEnv = ctx.isDefaultEnv ?? ctx.env === 'default';
  const mapping = await ctx.getDefinitions('workflows');
  // fromEntries and spread define own keys: a "__proto__" key stays a key.
  const pairs = Object.entries(mapping).filter(([, id]) => typeof id === 'string' || typeof id === 'number').map(([localId, id]) => [localId, String(id)]);
  const ids: Record<string, string> = Object.fromEntries(pairs);
  const localIds: Record<string, string> = Object.fromEntries(pairs.map(([localId, id]) => [id, localId]));
  const listedIds: Record<string, string> = { ...facts?.listedIds, ...(isDefaultEnv ? localIds : {}) };
  return {
    isDefaultEnv,
    idOf: (localId) => (Object.hasOwn(ids, localId) ? ids[localId] : undefined),
    willExist: (localId) => facts?.deployed.has(localId) ?? false,
    listedIds,
    localIdOf: (n8nId) => (Object.hasOwn(localIds, n8nId) ? localIds[n8nId] : undefined),
    excluded: new Set([...(facts?.excluded ?? [])].filter((localId) => !Object.hasOwn(ids, localId))),
    forbid: facts?.forbid ?? [],
    tables: await tableLookups(ctx, facts),
  };
}

async function tableLookups(ctx: EntityContext, facts: TreeFacts | undefined): Promise<RefLookups['tables']> {
  const ids = new Map<string, unknown>([...Object.entries(await ctx.getDefinitions('dataTables')), ...Object.entries(facts?.tableIds ?? {})]);
  const localIds = new Map([...ids].map(([localId, id]) => [String(id), localId]));
  return {
    idOf: (localId) => { const id = ids.get(localId); return id === undefined ? undefined : String(id); },
    willExist: (localId) => facts?.tables.has(localId) ?? false,
    localIdOf: (n8nId) => localIds.get(n8nId),
    excluded: facts?.excludedTables ?? new Set(),
    offered: (localId) => facts?.unmade?.has(localId) ?? false,
  };
}

const TOKEN = /^\{\{n8c:workflow:([^\s{}]+)\}\}$/;

// "workflow "x": node "N": parameters.url" — the node's own path when there is a node.
function place(label: string, path: string, node?: string): string {
  return node === undefined ? `${label}: ${path || '(body)'}` : `${label}: node "${node}": ${path.replace(/^nodes\[\d+\]\.?/, '') || '(node)'}`;
}

function overlayFile(env: string): string {
  return basename(overlayPath('', env));
}

// Every reference problem and notice of one body as a line naming the body, the
// node and the path, with the next step. `label`: workflow "x", prompt "y".
export function refLines(label: string, env: string, r: { uses: RefUse[]; problems: RefProblem[]; notices: RefNotice[] }, lookups: RefLookups): { problems: string[]; notices: string[] } {
  const localIdOf = (ref: string): string => TOKEN.exec(ref)?.[1] ?? (Object.hasOwn(lookups.listedIds, ref) ? lookups.listedIds[ref] : ref);
  const excludedText = (ref: string, localId: string) =>
    `${ref} names workflow "${localId}", which ${overlayFile(env)} excludes, so this environment does not have it — include it, or remove the reference`;
  const problems = r.problems.map((p) => {
    const where = place(label, p.path, p.node);
    switch (p.kind) {
      case 'malformed-token': return `${where}: ${p.ref} is not a reference n8c can read — write {{n8c:workflow:<localId>}}`;
      case 'unknown-workflow': {
        const localId = localIdOf(p.ref);
        return `${where}: ${lookups.excluded.has(localId) ? excludedText(p.ref, localId) : `${p.ref} names workflow "${localId}", which has no folder under workflows/ — use a workflow's folder name`}`;
      }
      case 'unlisted-id': return `${where}: "${p.ref}" is an n8n ID that n8c/workflow-ids.json does not list, so n8c cannot tell which workflow it means here — write {{n8c:workflow:<localId>}}, or list the ID there`;
      case 'leftover-id': return `${where}: "${p.ref}", the default environment's ID of workflow "${localIdOf(p.ref)}", is still here where n8c cannot replace it — write {{n8c:workflow:<localId>}} in its place`;
      case 'duplicate-name': return `${where}: with references replaced, this node has the name of node "${p.ref}" — rename one of them`;
    }
  });
  // The default environment sends its listed IDs as written, so a call to an
  // excluded workflow by raw ID raises no problem in resolveRefs.
  const reported = new Set(r.problems.map((p) => p.path));
  for (const u of r.uses) {
    if (!lookups.excluded.has(u.localId) || reported.has(u.path)) continue;
    reported.add(u.path);
    const written = Object.keys(lookups.listedIds).find((id) => lookups.listedIds[id] === u.localId) ?? u.localId;
    problems.push(`${place(label, u.path, u.node)}: ${excludedText(written, u.localId)}`);
  }
  const notices = r.notices.map((n) => n.kind === 'caller-dropped'
    ? `${place(label, n.path, n.node)}: entry "${n.ref}" is left out: its workflow is not in this environment`
    : `${place(label, n.path, n.node)}: ID "${n.ref}" stays as written: an n8n API node may reach another n8n — check that it names the workflow meant`);
  return { problems, notices };
}

// The same for the data tables a workflow's nodes name.
export function tableLines(label: string, env: string, r: TableRefs, lookups: RefLookups): string[] {
  return r.problems.map((p) => {
    const where = place(label, p.path, p.node);
    if (p.kind === 'malformed-token') return `${where}: ${p.ref} is not a reference n8c can read — write {{n8c:dataTable:<localId>}}`;
    const localId = p.ref.slice('{{n8c:dataTable:'.length, -2);
    if (lookups.tables.excluded.has(localId)) return `${where}: ${p.ref} names data table "${localId}", which ${overlayFile(env)} excludes, so this environment does not have it — include it, or remove the reference`;
    return lookups.tables.offered(localId)
      ? `${where}: ${p.ref} names a data table that has no ID in this environment, and it cannot be made here`
      : `${where}: ${p.ref} names data table "${localId}", which has no folder under data-tables/ — use a data table's folder name`;
  });
}
export const placeOf = place;

// Forbidden text in what is sent, by path.
export function forbiddenLines(label: string, env: string, body: unknown, forbid: readonly string[]): string[] {
  return findForbidden(body, [...forbid]).map((h) => `${place(label, h.path === '(body)' ? '' : h.path, h.node)}: holds "${h.text}", which ${overlayFile(env)} forbids — give this environment's value in the overlay`);
}

// Forbidden text in the n8n address: this run would reach another environment's n8n.
export function hostLines(ctx: EntityContext, forbid: readonly string[]): string[] {
  if (ctx.n8nHost === undefined) return [];
  return findForbidden(ctx.n8nHost, [...forbid]).map((h) =>
    `N8N_BASE: its host holds "${h.text}", which ${overlayFile(ctx.env)} forbids — set N8N_BASE in ${envFileName(ctx.env)} to this environment's n8n`);
}

// Build the desired Doc[] from disk. The checksum is taken over the PLAINTEXT
// body (identity = the content the user wrote), while the stored body runs
// through beforeSave (e.g. credential encryption). This keeps identity stable
// even though encryption is non-deterministic (random salt/IV per call).
// `tree`: already read for this kind (with the same codeByNode), so it is not read again.
export async function buildDocs(desc: EntityDescriptor, root: string, ctx: EntityContext, codeByNode: Record<string, string> = {}, tree?: Tree): Promise<Doc[]> {
  const t = tree ?? await readTree(root, ctx, codeByNode, [desc.kind]);
  return t.entries[desc.kind].map((e) => {
    const saved = desc.beforeSave ? desc.beforeSave(ctx, e.body) : e.body;
    return { localId: e.localId, name: e.name, body: saved, checksum: checksum(e.body) };
  });
}

function computePlan(desired: Doc[], live: Doc[], kind: string): PlanRow[] {
  const liveById = new Map(live.map((d) => [d.localId, d]));
  return desired.map((d) => {
    const prev = liveById.get(d.localId);
    const status = !prev ? 'new' : prev.checksum === d.checksum ? 'identical' : 'changed';
    const row: PlanRow = { localId: d.localId, status, checksum: d.checksum };
    if (kind === 'workflows' && status !== 'identical') row.nodes = diffNodes(d.body, prev?.body);
    return row;
  });
}

export async function planApply(store: Store, desc: EntityDescriptor, root: string, ctx: EntityContext): Promise<PlanRow[]> {
  const desired = await buildDocs(desc, root, ctx);
  return computePlan(desired, await store.getLive(desc.kind), desc.kind);
}

export async function applyEntity(
  store: Store, desc: EntityDescriptor, root: string, ctx: EntityContext, opts: { dry: boolean; message?: string; draft?: boolean },
): Promise<{ plan: PlanRow[]; bundleChecksum: string; versionId?: string; draft?: boolean }> {
  // For workflows, build source units (src/* → dist/) and inject the resulting
  // jsCode into the targeted nodes. cwd is the parent of the n8c root.
  const codeByNode = desc.kind === 'workflows' ? (await buildSources(dirname(root))).codeByNode : {};
  const desired = await buildDocs(desc, root, ctx, codeByNode);
  const plan = computePlan(desired, await store.getLive(desc.kind), desc.kind);
  const bundleChecksum = checksum(desired.map((d) => d.checksum).sort());
  // collectExtra runs even on --dry so its validation (e.g. duplicate prompt
  // keys) is enforced; the writes below are still skipped on --dry.
  const extras = desc.collectExtra ? await desc.collectExtra(root, ctx) : [];
  if (opts.dry) return { plan, bundleChecksum };

  const versions = await store.listVersions(desc.kind);
  // Draft snapshots never count toward dedup — a later real apply must still
  // publish (putLive + markActive) even if a matching draft was captured.
  const nonDraft = versions.filter((v) => !v.draft);
  const newest = nonDraft[nonDraft.length - 1];
  const isDup = newest && newest.checksum === bundleChecksum;
  let versionId: string | undefined;
  let serverDefs: Record<string, unknown> = {};

  if (opts.draft) {
    // Draft: capture a snapshot for UI preview but do NOT publish — no putLive,
    // no markActive, and always snapshot (bypass the newest-checksum dedup).
    versionId = nextVersionId();
    await store.withTransaction((session) =>
      store.createSnapshot(desc.kind, versionId!, desired, bundleChecksum, session, opts.message, true));
  } else {
    await store.withTransaction(async (session) => {
      await store.putLive(desc.kind, desired, session);
      if (!isDup) {
        versionId = nextVersionId();
        await store.createSnapshot(desc.kind, versionId, desired, bundleChecksum, session, opts.message);
        await store.markActive(desc.kind, versionId, session);
      } else {
        // Content matches an existing version (e.g. the snapshot a pull made):
        // no new version, but live now IS that content → make it active so
        // live and the active pointer stay coherent.
        versionId = newest!.versionId;
        await store.markActive(desc.kind, versionId, session);
      }
      // Prompts extracted from workflow nodes become live prompt docs. They are
      // NOT server-backed and not resolved via an n8n id, so no definition
      // mapping is written for them (a bogus one would only pollute the env map).
      for (const g of extras) await store.upsertLive(g.kind, g.docs, session);
    });
  }

  // Draft never touches n8n; a real apply pushes. status lets the impl skip
  // redundant server writes (no duplicate credentials on unchanged applies).
  if (!opts.draft && desc.hasServer && ctx.n8n && desc.pushToServer) {
    const status: Record<string, string> = {};
    for (const row of plan) status[row.localId] = row.status;
    serverDefs = await desc.pushToServer(ctx, desired as any, status);
    if (Object.keys(serverDefs).length) {
      await store.withTransaction((session) => store.putDefinitions(ctx.env, desc.kind, serverDefs, session));
    }
  }
  return { plan, bundleChecksum, versionId, draft: opts.draft || undefined };
}
