import { basename, dirname } from 'node:path';
import type { Store, Doc } from '../store/store.ts';
import type { EntityContext } from '../entities/types.ts';
import { checksum } from '../checksum.ts';
import { nextVersionId } from '../version.ts';
import { overlayPath } from '../overlay.ts';
import { buildSources } from './build.ts';
import { entityByKind } from '../entities/index.ts';
import { pushCredential } from '../entities/credential.ts';
import { buildDocs, readTree, refOptionsFor, hostLines, type Tree } from './apply.ts';
import { ApplyRun, NOUN, type ApplyOptions } from './apply-run.ts';
import { tagsOf } from '../entities/workflow-tags.ts';
import { createShells, deleteWorkflows, recordTags, gone, readWorkflows, sendWorkflows, stillNamedBy, type Item } from './apply-workflows.ts';
import { forbiddenInTables, recordTables, sendTable } from './data-tables.ts';
import { activeKinds, forbiddenInCredentials, pendingRows, resolvePromptDocs, type State, type Resource } from './state.ts';

export type { ApplyOptions } from './apply-run.ts';

// Execute a saved plan. Everything that can refuse it as a whole is checked before
// anything is written; from then on an error ends one row and what depends on it.
//
// A row is sent to n8n first, then committed to the live documents, so a failed push
// never leaves the database claiming "deployed". A new n8n ID goes into the database as
// soon as n8n returns it, and the state is handed to opts.onProgress before every call
// and after every row. So an apply that stops anywhere is gone on with by running the
// same plan again: rows that are done (`appliedAt`) are skipped, and a create whose
// answer was lost (`startedAt`) is looked up on n8n instead of sent again.
//
// The order: credentials, data tables, the prompts that need no new ID, a shell for every new
// workflow, the other prompts, then the workflows (see apply-workflows.ts), and the
// deletes last, when nothing names them any more.
//
// One apply = one RELEASE. If the apply changed anything, EVERY kind is snapshotted
// under a single shared `generation` versionId (no dedup) and marked active — so the
// version timelines stay aligned across kinds and `restore <generation>` rolls back
// all kinds to one coherent point (see cli restore). Kinds with no live docs are
// skipped (nothing to snapshot).
export async function applyFromState(store: Store, root: string, ctx: EntityContext, state: State, opts: ApplyOptions = {}): Promise<State> {
  const kinds = activeKinds(ctx);
  const rows = pendingRows(state).filter((r) => kinds.includes(r.kind));
  // Credentials and workflows can only be deployed to n8n. Without a client (e.g.
  // N8N_BASE unset when applying a plan saved with it), refuse BEFORE any write:
  // skipping their pushes while still committing live docs, mappings and a release
  // would record a deploy that never happened — and a skipped credential delete
  // would drop the mapping of a credential that is still on n8n. Rows that need no
  // server (prompts, noop rows, rows an earlier attempt applied) do not block.
  if (!ctx.n8n) {
    const serverRows = rows.filter((r) => entityByKind[r.kind].hasServer);
    if (serverRows.length) {
      const names = [...new Set(serverRows.map((r) => `${NOUN[r.kind]}s`))].join(' and ');
      throw new Error(`apply needs an n8n connection (set N8N_BASE + N8N_API_KEY): ${serverRows.length} change(s) to ${names} must be deployed to n8n. Nothing was applied.`);
    }
  }
  const run = await ApplyRun.open(store, ctx, state, opts);
  const work = rows.length ? await readWork(run, root, rows) : undefined;
  state.applied = run.applied;
  // A release that an earlier run was writing when it stopped.
  if (state.release?.versionId) await writeRelease(run, kinds);
  if (work) await carryOut(run, work);
  if (state.release) {
    // A run that goes on after the last row of a stopped one read no files yet.
    const tree = work?.tree ?? await readTree(root, run.ctx, {}, ['workflows', 'dataTables']);
    await recordTags(run, new Map(tree.entries.workflows.map((e) => [e.localId, tagsOf(e.body)])));
    await recordTables(run, tree, await buildDocs(entityByKind.dataTables, root, run.ctx, {}, tree));
    await writeRelease(run, kinds);
  }
  return state;
}

interface Work {
  of(kind: string, ...actions: Resource['action'][]): Resource[];
  docs: Record<string, Map<string, Doc>>;
  items: Map<string, Item>;
  listed: Map<string, any>;         // n8n's workflows by ID
  waiting: Map<string, string[]>;   // "kind localId" of a prompt → the new workflows it names
  tree: Tree;
}

// What the rows send, with every reason not to start. Reads only.
async function readWork(run: ApplyRun, root: string, rows: Resource[]): Promise<Work> {
  const { ctx } = run;
  const of: Work['of'] = (kind, ...actions) => rows.filter((r) => r.kind === kind && actions.includes(r.action));
  const tree = await readTree(root, ctx, (await buildSources(dirname(root))).codeByNode, activeKinds(ctx));
  const problems: string[] = [];
  for (const r of rows) {
    if (tree.excluded[r.kind].includes(r.localId)) problems.push(`${NOUN[r.kind]} "${r.localId}": ${basename(overlayPath('', ctx.env))} excludes it, so this environment leaves it as it is`);
  }

  const docs: Work['docs'] = {};
  const waiting: Work['waiting'] = new Map();
  const isNew = new Set(of('workflows', 'create').map((r) => r.localId));
  // A workflow without an ID here that this plan does not make either.
  const needs = (label: string, pending: string[]) => {
    for (const p of pending) if (!isNew.has(p)) problems.push(`${label} names workflow "${p}", which has no n8n ID in this environment, and this plan does not create it`);
  };
  for (const kind of new Set(rows.map((r) => r.kind))) {
    const wanted = new Set(of(kind, 'create', 'update').map((r) => r.localId));
    const desired = (await buildDocs(entityByKind[kind], root, ctx, {}, tree)).filter((d) => wanted.has(d.localId));
    docs[kind] = new Map(desired.map((d) => [d.localId, d]));
  }
  const listed = new Map<string, any>();
  if (docs.workflows) for (const w of await run.n8n.listWorkflows()) listed.set(String(w.id), w);
  const items = docs.workflows ? await readWorkflows(run, of('workflows', 'create', 'update'), docs.workflows, listed, problems) : new Map<string, Item>();
  const newTables = new Set(of('dataTables', 'create', 'update').map((r) => r.localId));
  const newCredentials = new Set(of('credentials', 'create').map((r) => r.localId));
  for (const i of items.values()) {
    needs(`workflow "${i.row.localId}"`, i.prepared.pending);
    for (const t of i.prepared.newTables) if (!newTables.has(t)) problems.push(`workflow "${i.row.localId}" uses data table "${t}", which has no n8n ID in this environment, and this plan does not create it`);
    for (const c of i.credentials) if (!run.mapping.credentials[c] && !newCredentials.has(c)) problems.push(`workflow "${i.row.localId}" uses credential "${c}", which has no n8n ID in this environment, and this plan does not create it`);
  }
  for (const kind of ['prompts', 'promptContents']) {
    if (!docs[kind]) continue;
    const r = await resolvePromptDocs(ctx, kind, [...docs[kind].values()]);
    problems.push(...r.problems);
    docs[kind] = new Map(r.docs.map((d) => [d.localId, d]));
    for (const [localId, pending] of r.pending) { needs(`${NOUN[kind]} "${localId}"`, pending); waiting.set(`${kind} ${localId}`, pending); }
  }
  const { forbid } = await refOptionsFor(ctx);
  problems.push(...hostLines(ctx, forbid), ...forbiddenInCredentials(ctx, tree, forbid), ...forbiddenInTables(ctx, tree, forbid));
  const all = [...new Set(problems)];
  if (all.length) throw new Error(`this plan cannot be applied (${all.length}), and nothing was changed — correct it and run \`n8c plan\` again:\n` + all.map((p) => `  • ${p}`).join('\n'));
  return { of, docs, items, listed, waiting, tree };
}

async function carryOut(run: ApplyRun, { of, docs, items, listed, waiting, tree }: Work): Promise<void> {
  const docOf = (r: Resource): Doc => {
    const d = docs[r.kind].get(r.localId);
    if (!d) throw new Error('desired doc missing (files changed?)');
    return d;
  };
  for (const r of of('credentials', 'create', 'update')) {
    await run.attempt(r, async () => { await sendCredential(run, r, docOf(r)); await run.done(r, docOf(r)); });
  }
  // Updates first: a rename may free the name that a new table takes.
  for (const r of [...of('dataTables', 'update'), ...of('dataTables', 'create')]) {
    await run.attempt(r, async () => { await sendTable(run, r, docOf(r), tree); await run.done(r, docOf(r)); });
  }
  const prompts = ['prompts', 'promptContents'].flatMap((kind) => of(kind, 'create', 'update', 'delete'));
  const waits = (r: Resource) => waiting.has(`${r.kind} ${r.localId}`);
  for (const r of prompts.filter((r) => !waits(r))) await run.attempt(r, async () => (r.action === 'delete' ? run.removed(r) : run.done(r, docOf(r))));
  for (const r of of('workflows', 'create', 'update')) if (!items.has(r.localId)) await run.attempt(r, async () => { docOf(r); });
  await createShells(run, items, listed);
  for (const r of prompts.filter(waits)) {
    await run.attempt(r, async () => {
      const failed = run.failedOf(waiting.get(`${r.kind} ${r.localId}`)!.filter((w) => run.mapping.workflows[w] === undefined).map((w) => ['workflows', w]));
      if (failed) throw new Error(`not written, because ${failed}`);
      const { docs: [doc], problems } = await resolvePromptDocs(run.ctx, r.kind, [docOf(r)]);
      if (problems.length) throw new Error(problems.join('; '));
      await run.done(r, doc);
    });
  }
  await sendWorkflows(run, items);
  await deleteWorkflows(run, of('workflows', 'delete'), items, listed);
  for (const r of of('credentials', 'delete')) {
    await run.attempt(r, async () => {
      const id = idOf(run.mapping.credentials[r.localId]);
      if (id !== undefined) {
        const user = stillNamedBy(run, items, id);
        if (user) throw new Error(`not deleted, because ${user}`);
        await gone(() => run.change(r, 'credentials', id, () => run.n8n.deleteCredential(id).then(() => undefined)));
      }
      await run.removed(r);
    });
  }
}

// Older databases map a credential to its bare n8n ID.
const idOf = (mapped: any): string | undefined => (mapped === undefined || mapped === null ? undefined : String(mapped.id ?? mapped));

// Creates or updates one credential. A create whose credential has an ID here already
// was carried out by a run that stopped, or is to replace one that n8n lost: an update
// tells which, and completes the first.
async function sendCredential(run: ApplyRun, r: Resource, doc: Doc): Promise<void> {
  const { name, type } = doc.body as { name: string; type: string };
  const isNew = r.action === 'create';
  const id = idOf(run.mapping.credentials[r.localId]);
  let place = isNew;
  let lost = id === undefined;
  if (id !== undefined) {
    try {
      const { type: _type, ...mapping } = await run.change(r, 'credentials', id, async () => ({ ...(await pushCredential(run.ctx, doc, id)), type }));
      await run.saveId('credentials', r.localId, mapping);
    } catch (e: any) {
      if (!isNew || e?.status !== 404) throw e;
      lost = true;
    }
  }
  if (lost) {
    if (!isNew) throw new Error('no n8n ID is recorded for it in this environment — run `n8c plan` again');
    place = await run.create(r, { name, type }, (keep) => pushCredential(run.ctx, doc, undefined, keep, { gone: id !== undefined }));
  }
  if (place && run.n8n.createsElsewhere) await run.call(r, () => run.n8n.placeCredential(idOf(run.mapping.credentials[r.localId])!));
}

// Every kind under one new version. Its ID is saved first, so a run that stops in
// between is completed under the same ID, skipping the kinds that have it.
async function writeRelease(run: ApplyRun, kinds: string[]): Promise<void> {
  const { store, state } = run;
  const release = state.release!;
  release.versionId ??= nextVersionId();
  const versionId = release.versionId;
  await run.save();
  for (const kind of kinds) {
    const live = await store.getLive(kind);
    if (!live.length || (await store.listVersions(kind)).some((v) => v.versionId === versionId)) continue;
    const bundle = checksum(live.map((d) => d.checksum).sort());
    await store.withTransaction(async (s) => {
      await store.createSnapshot(kind, versionId, live, bundle, s, release.message);
      await store.markActive(kind, versionId, s);
    });
  }
  delete state.release;
  await run.save();
}
