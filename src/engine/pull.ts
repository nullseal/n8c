import type { Store, Doc, Session } from '../store/store.ts';
import type { EntityDescriptor, EntityContext } from '../entities/types.ts';
import { checksum } from '../checksum.ts';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { listEntityIds } from '../layout.ts';
import { isExcluded, type EnvOverlay } from '../overlay.ts';
import { readTree, refOptionsFor } from './apply.ts';
import { resolveRefs, tablesToTokens, toTokens } from './refs.ts';
import { tablesRefused, type Refused } from './data-tables.ts';
import { readCurrent, refForm, sourceWorkflow, type RefForm } from './transfer.ts';

// count: what n8n (or, for a kind only the DB holds, the DB) has. docs: that, and the
// documents kept for what the overlay excludes.
// refused: why n8n gave none of this kind, so that what is stored stays; status: its answer.
export interface PullResult { kind: string; count: number; checksum: string; docs: Doc[]; refused?: Refused['refused']; status?: number; }

// Live docs and n8n IDs are saved as a whole set per kind, and n8n may not list what
// this environment's overlay excludes (it is in another project, say). Dropping its
// document or ID would not be leaving it alone: a reference to it would be refused
// from then on, and including it again would create a second one.
export async function withExcluded(store: Store, kind: string, docs: Doc[], overlay: EnvOverlay | undefined): Promise<Doc[]> {
  const pulled = new Set(docs.map((d) => d.localId));
  return [...docs, ...(await store.getLive(kind)).filter((d) => isExcluded(overlay, d.localId) && !pulled.has(d.localId))];
}
// Outside the default environment a raw workflow ID in the files is the default
// environment's, and only n8c/workflow-ids.json says which workflow it names. A pull
// without that list would take a prompt pulled from such a workflow for another one,
// and give it a second folder. Refused before anything is written, naming where the
// files hold such IDs; a project whose files hold tokens only does not need the list.
export async function assertIdListFor(root: string, ctx: EntityContext): Promise<void> {
  if (ctx.isDefaultEnv !== false || existsSync(join(root, 'workflow-ids.json'))) return;
  const { overlay } = await readTree(root, ctx, {}, []);
  const lookups = await refOptionsFor(ctx);
  const workflows = new Set(listEntityIds(root, 'workflows'));
  const found: string[] = [];
  for (const kind of ['workflows', 'prompts']) {
    for (const localId of listEntityIds(root, kind).filter((id) => !isExcluded(overlay, id))) {
      const { body } = await readCurrent(root, kind, localId, ctx, overlay);
      if (!body) continue; // what cannot be evaluated is reported by the pull, as it is today
      if (kind === 'prompts') {
        const written = body.source?.workflow;
        // n8n's IDs are letters and digits; anything else names no workflow of n8n.
        if (typeof written === 'string' && /^[A-Za-z0-9]+$/.test(written) && !workflows.has(sourceWorkflow(written, lookups))) found.push(`${kind}/${localId}: source.workflow "${written}"`);
        continue;
      }
      const r = resolveRefs(body, { isDefaultEnv: false, listedIds: {}, idOf: lookups.idOf, willExist: (id) => workflows.has(id) });
      const ids = [...new Set(r.problems.filter((p) => p.kind === 'unlisted-id').map((p) => `"${p.ref}"`))];
      if (ids.length) found.push(`${kind}/${localId}: ${ids.join(', ')}`);
    }
  }
  if (found.length) {
    throw new Error(`${join(basename(root), 'workflow-ids.json')} is missing, and the files name workflows by the default environment's n8n IDs, which only that list maps to folders — run \`n8c pull\` in the default environment first, which writes it. Nothing was changed. Where the files hold them:\n` + found.map((f) => `  • ${f}`).join('\n'));
  }
}

const n8nIdOf = (value: any): string => String(value?.id ?? value);

// n8n never gives a credential's data back, so a pulled document has none, and `plan`
// compares the files with it. Pull now leaves a file that holds data in place: with
// that document beside it, every such credential would plan as changed after a pull.
// The stored document stays instead, as long as the file still gives it and n8n's
// credential is the one last pushed or pulled (`untouched`: by its updatedAt).
async function withCredentialData(store: Store, docs: Doc[], root: string, ctx: EntityContext, overlay: EnvOverlay | undefined, untouched: (localId: string) => boolean): Promise<Doc[]> {
  const live = new Map((await store.getLive('credentials')).map((d) => [d.localId, d]));
  const folders = new Set(listEntityIds(root, 'credentials'));
  return Promise.all(docs.map(async (d) => {
    const stored = live.get(d.localId);
    if (!stored || !folders.has(d.localId) || !untouched(d.localId)) return d;
    const { name, type } = stored.body as any;
    if (checksum({ name, type }) !== d.checksum) return d;
    const { body } = await readCurrent(root, 'credentials', d.localId, ctx, overlay);
    return body && checksum(body) === stored.checksum ? stored : d;
  }));
}

// The data tables of the files: the name each has here → localId. One that cannot be
// evaluated is left out: the export reports it. An excluded one counts, so that n8n's table
// gets no second folder.
async function tableNames(root: string, ctx: EntityContext, overlay: EnvOverlay | undefined): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const folders = listEntityIds(root, 'dataTables');
  for (const localId of [...folders.filter((id) => !isExcluded(overlay, id)), ...folders.filter((id) => isExcluded(overlay, id))]) {
    const { body } = await readCurrent(root, 'dataTables', localId, ctx, overlay);
    if (typeof body?.name === 'string' && !names.has(body.name)) names.set(body.name, localId);
  }
  return names;
}

// Fetch one kind's current reality — from the n8n server for server-backed kinds,
// else from the DB live docs. Records the per-env localId→n8nId mapping (ids stay
// stable across envs/re-pulls) but writes NO version: versioning is generation-wide
// and committed once by commitPullGeneration, so every kind of a pull shares one id.
export async function pullEntity(
  store: Store, desc: EntityDescriptor, root: string, ctx: EntityContext, form: RefForm = refForm(ctx, undefined),
): Promise<PullResult> {
  const { overlay } = await readTree(root, ctx, {}, []);
  let docs: Doc[];
  const before = await ctx.getDefinitions(desc.kind);
  const defMapping: Record<string, unknown> = {};
  if (desc.hasServer && ctx.n8n && desc.pullFromServer) {
    let pulled: Awaited<ReturnType<typeof desc.pullFromServer>>;
    if (desc.kind !== 'dataTables') pulled = await desc.pullFromServer(ctx);
    else {
      const folders = new Set(listEntityIds(root, desc.kind));
      const named = await tableNames(root, ctx, overlay);
      try { pulled = await desc.pullFromServer(ctx, { folders, named }); }
      catch (e) {
        docs = await store.getLive(desc.kind);
        return { kind: desc.kind, count: 0, checksum: checksum(docs.map((d) => d.checksum).sort()), docs, ...tablesRefused(e, !docs.length && !folders.size) };
      }
    }
    docs = pulled.map((p) => ({ localId: p.localId, name: p.name, body: p.body, checksum: checksum(p.body) }));
    for (const p of pulled) {
      const v = p.defValue ?? p.serverId;
      if (v !== undefined) defMapping[p.localId] = v;
    }
  } else {
    docs = await store.getLive(desc.kind);
  }
  const count = docs.length;
  docs = await withExcluded(store, desc.kind, docs, overlay);
  if (Object.keys(defMapping).length) {
    const taken = new Set(Object.values(defMapping).map(n8nIdOf));
    for (const [localId, value] of Object.entries(before)) {
      if (isExcluded(overlay, localId) && !Object.hasOwn(defMapping, localId) && !taken.has(n8nIdOf(value))) defMapping[localId] = value;
    }
    await store.withTransaction((session: Session) => store.putDefinitions(ctx.env, desc.kind, defMapping, session));
  }
  // A stored token still names the right workflow after that one is created again
  // with another ID, and a release holds what its files did.
  if (desc.kind === 'workflows') {
    const localIds = new Map(Object.entries(defMapping).map(([localId, value]) => [n8nIdOf(value), localId]));
    const { tables } = await refOptionsFor(ctx);
    docs = docs.map((d) => {
      // Tables get a token whatever the form: no list says which table a raw ID means elsewhere.
      const body = tablesToTokens(form === 'token' ? toTokens(d.body, (id) => localIds.get(id)) : d.body, tables.localIdOf);
      return { ...d, body, checksum: checksum(body) };
    });
  }
  if (desc.kind === 'credentials') docs = await withCredentialData(store, docs, root, ctx, overlay, (localId) => {
    const [was, is] = [before[localId], defMapping[localId]].map((v: any) => v?.updatedAt);
    return was !== undefined && String(was) === String(is);
  });
  // Adopt the pulled state as the live baseline for this kind. Two reasons:
  //
  //  - credentials: a secret can never be read back, so this is the ONLY thing
  //    `plan` can diff a credential file against. Without it every credential looks
  //    changed after a pull and apply pushes `data` on all of them.
  //  - every kind: `apply` snapshots a generation from the LIVE docs and skips kinds
  //    with none. A kind that was pulled but never applied would be missing from the
  //    release — leaving its active pointer on an older generation (two `*` in
  //    `n8c list`) and making `restore <generation>` silently skip it.
  //
  // Workflow planning diffs against the n8n server, not live, so this never affects
  // the workflow plan.
  await store.withTransaction((session: Session) => store.putLive(desc.kind, docs, session));
  return { kind: desc.kind, count, checksum: checksum(docs.map((d) => d.checksum).sort()), docs };
}

// Did this pull change `result.kind`, relative to its member in the active
// generation? A kind that is empty and has no member (a project with no credentials,
// say) is unchanged — commitPullGeneration never snapshots an empty kind, so it can
// never have a member, and comparing against `undefined` would report a change on
// every pull. A kind that became empty (member exists, no docs now) IS changed.
export function isKindChanged(member: { checksum: string } | undefined, result: PullResult): boolean {
  return member ? member.checksum !== result.checksum : result.docs.length > 0;
}

// Commit one pull as a single RELEASE: every non-empty kind is snapshotted under
// the SAME generation versionId and marked active — mirroring `apply`, so a pull
// produces one coherent generation instead of a per-kind version each.
export async function commitPullGeneration(
  store: Store, versionId: string, results: PullResult[], message?: string,
): Promise<void> {
  for (const r of results) {
    // An empty kind is never snapshotted: exportVersion throws "version not found" for
    // a version with no docs, so `restore` would fail on an empty member, and `apply`
    // skips empty kinds the same way. Consequence: when a kind BECOMES empty the new
    // generation lacks it and its active pointer stays on the older generation; the
    // next pull then sees no member and no docs, so isKindChanged is false and no
    // further generation is created.
    if (!r.docs.length) continue;
    await store.withTransaction(async (session: Session) => {
      await store.createSnapshot(r.kind, versionId, r.docs, r.checksum, session, message);
      await store.markActive(r.kind, versionId, session);
    });
  }
}
