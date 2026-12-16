import type { Store, Doc } from '../store/store.ts';
import type { EntityDescriptor, EntityContext } from '../entities/types.ts';
import { dirname } from 'node:path';
import { checksum } from '../checksum.ts';
import { readEntity, listEntityIds, kindDir } from '../layout.ts';
import { nextVersionId } from '../version.ts';
import { buildSources } from './build.ts';
import { loadOverlay, applyOverlay, isExcluded, type EnvOverlay } from '../overlay.ts';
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
export const KINDS = ['credentials', 'prompts', 'promptContents', 'workflows'];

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
  return { localId, name, metadata, raw, body, added: applied.added, replaced: applied.replaced, prompts };
}

// Read the files for this environment: every reader (validation, plan, the
// bundle checksum, collectExtra) goes through here, so they all see the same
// bodies. Excluded entities are skipped before their files are evaluated. The
// overlay is read from the project folder, the n8c root's parent, where
// buildSources looks for src/ too.
export async function readTree(root: string, ctx: EntityContext, codeByNode: Record<string, string> = {}, kinds: string[] = KINDS): Promise<Tree> {
  const files = filesOf(ctx);
  const overlay = await loadOverlay(dirname(root), files);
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
