import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, rmSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import type { Store, Doc } from '../store/store.ts';
import { assertDatabaseForEnv } from '../store/store.ts';
import type { EntityContext } from '../entities/types.ts';
import { checksum, canonicalize } from '../checksum.ts';
import { resolveRefs } from './refs.ts';
import { readServerFacts, type ServerFacts } from './verify.ts';
import { buildDocs, readTree, activeKinds, refOptionsFor, refLines, forbiddenLines, hostLines, filesOf, type RefLookups, type Tree } from './apply.ts';
import { buildSources } from './build.ts';
import { planAgainstServer, type PlanRow, type Split, type Refs } from './plan.ts';
import { validateAll } from './validate.ts';
import { forbiddenInTables, listTables, planTables, type Listed, type TablePlan } from './data-tables.ts';
import { entityByKind } from '../entities/index.ts';
import { prepareWorkflow } from '../entities/workflow.ts';
import { overlayPath, applyOverlay } from '../overlay.ts';
import { readEntity } from '../layout.ts';
import { maskSecrets } from '../mask.ts';

export type Action = 'create' | 'update' | 'noop' | 'delete';
export interface Resource {
  kind: string; localId: string; name: string; action: Action;
  fromChecksum: string | null; toChecksum: string | null;
  nodes?: { name: string; status: string }[];
  // Fields outside `nodes` that a push would change (name, description, connections,
  // settings.*, nodeGroups; never staticData, which diffPushedFields skips). Display
  // only — apply pushes the whole body.
  fields?: string[];
  setActive?: boolean; // workflows: activate/deactivate to reach the desired state
  // workflows: which side each difference comes from (see plan.ts), what n8n keeps
  // that the files no longer name, and the workflows this one references.
  split?: Split;
  kept?: string[];
  refs?: Refs;
  tags?: { add: string[]; remove: string[] }; // workflows: the tags apply adds and removes
  archived?: boolean;  // a delete of an already-archived workflow → hard delete, not archive
  // workflows only, deletes only: the n8n id read off the server at plan time. A
  // workflow with no file may have no env mapping either (made in the n8n UI, or
  // its mapping was dropped by an earlier destroy), and then `localId` is a UUID
  // invented for this run — this is the only handle apply can delete by.
  serverId?: string;
  // Stamped with `applied.at` once apply has carried this row out. A later apply of
  // the same saved plan skips stamped rows, so retrying after a partial failure
  // re-runs only what failed or was never reached — never a create that succeeded.
  appliedAt?: string;
  // Set before each call to n8n for this row and cleared by its answer. Still set when
  // apply stopped, or when the answer was lost: n8n may have carried the call out. A
  // create is then looked up on n8n instead of sent again.
  startedAt?: string;
}
// An entity that still exists in the DB / on n8n but has no file — planned as a
// delete only with --destroy, otherwise reported so `plan` never hides it.
// `archived` (workflows): already archived on n8n, so --destroy removes it for good
// rather than archiving it — worth saying, since an archived workflow keeps coming
// back from listWorkflows() and would otherwise look like a destroy that did nothing.
export interface Orphan { kind: string; localId: string; name: string; archived?: boolean; }
export interface State {
  env: string; n8cVersion: string; createdAt: string;
  // What this plan was made against: n8n's host (none when N8N_BASE could hide a
  // password there) and a hash of the database address. Optional: older state files.
  target?: { env: string; n8nHost?: string; databaseId?: string };
  desiredChecksum: string;
  // The instance as `plan` saw it — apply re-reads and refuses if something it is
  // about to write has drifted. Optional: state files written before this existed
  // simply skip the check.
  serverFacts?: ServerFacts;
  // The n8n IDs that existed when the plan was made, which serverFacts stops telling
  // once apply updates it: a create whose answer was lost made something that is not
  // in here. Absent when the lists could not be read.
  known?: { workflows: string[]; credentials: string[] };
  // false when the credential listing failed (expired key, missing permission).
  // The plan is then file-vs-live only, and apply must say so rather than imply
  // it verified against n8n. The failure's message is NOT stored here — it can
  // carry the raw n8n response body — it is surfaced to the operator only as a
  // transient value inside the `plan` CLI handler (see computePlan's opts).
  // Optional because every state file readState() parses from before this field
  // existed has no such key at all — that absence is what tells verifyBeforeApply
  // "this plan predates verification" instead of "verification failed" (Fix 2).
  serverListed?: boolean;
  summary: { create: number; update: number; noop: number; delete: number };
  resources: Resource[];
  orphans?: Orphan[];
  // Archived workflows that still have a file whose body differs: the n8n API
  // rejects updates to an archived workflow, so the change is skipped and reported
  // here rather than planned as a push that would fail.
  ignored?: Orphan[];
  applied: { at: string; ok: string[]; failed: { localId: string; error: string }[] } | null;
  // Rows were applied and the release that records them is not written yet. versionId:
  // it was being written, so some kinds may have it.
  release?: { message?: string; versionId?: string };
}

// Terraform-style state file, per env, mirroring the .env naming (env.ts):
// default → .states/n8c.state.json; named → .states/n8c.state.<env>.json.
export function statePath(cwd: string, env: string): string {
  const name = !env || env === 'default' ? 'n8c.state.json' : `n8c.state.${env}.json`;
  return join(cwd, '.states', name);
}
// Written to a temporary file and renamed: apply writes it after every step, and one
// that stops while writing must leave the last whole state, not half a file.
export function writeState(cwd: string, env: string, state: State): string {
  const file = statePath(cwd, env);
  const temporary = `${file}.${process.pid}.tmp`;
  const text = JSON.stringify(state, null, 2) + '\n';
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(temporary, text);
    renameSync(temporary, file);
  } catch (e) { rmSync(temporary, { force: true }); throw e; }
  return file;
}
export function readState(cwd: string, env: string): State {
  const file = statePath(cwd, env);
  if (!existsSync(file)) throw new Error(`no plan for env "${env}" — run \`n8c plan\` first (${file} not found)`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

// The changes of a plan that no run has carried out yet.
export const pendingRows = (state: State): Resource[] => state.resources.filter((r) => r.action !== 'noop' && !r.appliedAt);

// Why a saved plan may not run here, or undefined when it may: it was made for another
// environment, n8n or database, or there is nothing left of it. A plan that stopped
// half way is continued, so that is no reason.
export function planMisfit(state: State, ctx: EntityContext): string | undefined {
  const again = 'run `n8c plan` again';
  if (!state.target) return `this plan was saved by an older n8c and does not say which n8n and database it was made for — ${again}`;
  const { target } = state;
  const otherEnv = [target, state].find((s) => s.env !== ctx.env);
  if (otherEnv) return `this plan was made for environment "${otherEnv.env}", not "${ctx.env}" — ${again}`;
  // Without a connection there is nothing to compare: apply refuses what needs n8n.
  if (ctx.n8n && target.n8nHost !== ctx.n8nHost) {
    const name = (host: string | undefined) => host ?? 'an address n8c did not record';
    return `this plan was made against n8n at ${name(target.n8nHost)}, and N8N_BASE now names ${name(ctx.n8nHost)} — set N8N_BASE back, or ${again}`;
  }
  if (target.databaseId !== ctx.databaseId) return `this plan was made with another database than this environment has now — set the database back, or ${again}`;
  if (state.applied && !state.release && !pendingRows(state).length) return `this plan was already applied completely (${state.applied.at}) — ${again} to make a new one`;
  return undefined;
}

// activeKinds lives with the tree reader, which needs it too; kept here for its callers.
export { activeKinds };

// Bundle checksum over ALL desired docs (every kind) — the staleness guard: apply
// refuses to run if the files changed since plan. What the overlay excludes counts
// too: a plan made before may hold a delete for it. With nothing excluded the
// checksum is the documents' alone, so saved plans without an overlay stay valid.
// `tree`: every active kind, already read with the built units, so not read again.
export async function desiredBundleChecksum(root: string, ctx: EntityContext, tree?: Tree): Promise<string> {
  const t = tree ?? await readTree(root, ctx, (await buildSources(dirname(root))).codeByNode, activeKinds(ctx));
  const parts: string[] = [];
  for (const kind of activeKinds(ctx)) {
    const docs = await buildDocs(entityByKind[kind], root, ctx, {}, t);
    for (const d of docs) parts.push(`${kind}:${d.localId}:${d.checksum}`);
    for (const localId of t.excluded[kind]) parts.push(`${kind}:${localId}:excluded`);
  }
  return checksum(parts.sort());
}

function statusToAction(status: string): Action {
  return status === 'new' ? 'create' : status === 'removed' ? 'delete' : status === 'identical' ? 'noop' : 'update';
}

// Compute the plan: desired (files) vs live. Workflows AND credentials diff
// against the LIVE n8n server; prompts diff against the DB live docs (not
// server-backed). The files are read once, for this environment; every problem
// found before anything is compared is reported at once, and none is written.
// `onWarning`: what is worth telling but never blocks (default: printed to stderr).
export async function computePlan(store: Store, root: string, ctx: EntityContext, opts: { destroy?: boolean; version: string; onCredentialsListError?: (message: string) => void; onWarning?: (message: string) => void } ): Promise<State> {
  const warn = opts.onWarning ?? ((m: string) => console.error(`  ⚠ ${m}`));
  await assertDatabaseForEnv(store, ctx.env, warn);
  // Built units (src/<unit>): the same inlined code applyFromState pushes, so plan
  // compares against n8n what apply would deploy.
  const codeByNode = (await buildSources(dirname(root))).codeByNode;
  const tree = await readTree(root, ctx, codeByNode, activeKinds(ctx));
  const overlayFile = basename(overlayPath('', ctx.env));
  const problems = await validateAll(root, ctx, store, tree);
  const notices: string[] = [];
  for (const e of tree.entries.workflows ?? []) {
    for (const a of e.added) notices.push(`${overlayFile}: ${a} is not in the files, so the overlay adds it — check the name if that is not meant`);
  }

  // prompts + promptContents: references resolved and forbidden text looked for in
  // what the live doc gets.
  const promptDocs: Record<string, Doc[]> = {};
  for (const kind of activeKinds(ctx).filter((k) => k === 'prompts' || k === 'promptContents')) {
    const r = await resolvePromptDocs(ctx, kind, await buildDocs(entityByKind[kind], root, ctx, {}, tree));
    problems.push(...r.problems);
    notices.push(...r.notices);
    promptDocs[kind] = r.docs;
  }
  // Workflows as a push would send them: every reference and forbidden text.
  const lookups = await refOptionsFor(ctx);
  problems.push(...hostLines(ctx, lookups.forbid), ...forbiddenInCredentials(ctx, tree, lookups.forbid), ...forbiddenInTables(ctx, tree, lookups.forbid));
  // Every request carries the API key, so a host the overlay forbids is asked nothing.
  const forbiddenHost = hostLines(ctx, lookups.forbid).length > 0;
  // Before the workflows are prepared: their references need the IDs found here.
  const tables: TablePlan = forbiddenHost ? { rows: [], problems: [], notices: [] } : await planTables(store, ctx, tree);
  problems.push(...tables.problems);
  notices.push(...tables.notices);
  const tableIds: { id: string; where: string }[] = [];
  const credDefs = await ctx.getDefinitions('credentials');
  for (const e of tree.entries.workflows ?? []) {
    const p = await prepareWorkflow(ctx, e.localId, e.body, credDefs, { plan: true });
    problems.push(...p.problems);
    notices.push(...p.notices);
    tableIds.push(...p.tableIds);
  }
  const refuse = (): never => {
    for (const n of new Set(notices)) warn(n);
    const all = [...new Set(problems)];
    throw new Error(`validation failed (${all.length}):\n` + all.map((p) => '  • ' + p).join('\n'));
  };
  if (forbiddenHost) refuse();
  if (tableIds.length && ctx.n8n) notices.push(...foreignTables(ctx, tableIds, tables.listed ?? await listTables(ctx, true)));

  // Baseline capture happens FIRST, right after the files are checked and before any
  // other server read (Fix 1). An n8n UI edit landing after this point is then
  // detected as drift at apply time; capturing it AFTER the reads it's meant to
  // protect (the old order) would silently bake a mid-plan edit into the "before"
  // picture.
  //
  // The credential list is fetched here once and reused below by the credentials
  // diff, instead of listing twice. Whether the call succeeded is also decided
  // here (`listed`), so the diff and the baseline agree on it.
  let listed = false;
  let credentialsListFailed = false;
  let rawCredentials: any[] = [];
  if (ctx.n8n && (ctx.n8n as any).listCredentials) {
    try { rawCredentials = await ctx.n8n.listCredentials(); listed = true; }
    catch (e: any) {
      credentialsListFailed = true;
      // Never silently degraded: the message goes straight to the CLI handler's
      // transient local via callback, never into the returned State (it can carry
      // the raw, unbounded n8n response body).
      opts.onCredentialsListError?.(String(e?.message ?? e));
    }
  }
  // A failed listing must not read as an empty baseline (that would look like every
  // credential/workflow vanished and block a legitimate apply on drift) — leave
  // serverFacts unset instead, which already means "skip the drift check". Skip
  // straight to undefined rather than re-attempting a listCredentials call we
  // already know just failed.
  let serverFacts: ServerFacts | undefined;
  let known: State['known'];
  if (!credentialsListFailed) {
    try {
      serverFacts = await readServerFacts(ctx, { credentials: rawCredentials });
      // A client that makes a new workflow outside the project first may lose its answer
      // there, so what exists there already counts as well.
      const workflows = ctx.n8n?.createsElsewhere ? (await ctx.n8n.listWorkflows({ everywhere: true })).map((w) => String(w.id)) : Object.keys(serverFacts.workflows);
      known = { workflows, credentials: Object.keys(serverFacts.credentials) };
    } catch { /* no baseline recorded this run */ }
  }

  const resources: Resource[] = [...tables.rows];
  // Entities that exist in the DB/on n8n but no longer have a file — i.e. you
  // deleted the directory. Deletes are only PLANNED with --destroy (the instance is
  // shared); without it they're collected as `orphans` so the plan can still say
  // they exist instead of silently ignoring them. What this environment's overlay
  // excludes is neither: n8c leaves it as it is here, so the plan has no row for it.
  const orphans: Orphan[] = [];
  const ignored: Orphan[] = [];

  // prompts + promptContents: DB-live diff (no n8n). prompts = build-time prompts;
  // promptContents = runtime docs the load_prompts node reads (Mongo-only — dropped
  // by activeKinds when the store doesn't serve it). Both are DB-only. A prompt
  // whose files are unchanged still changes when what its references resolve to
  // does: the live doc holds the resolved body.
  for (const [dbKind, desired] of Object.entries(promptDocs)) {
    const liveById = new Map((await store.getLive(dbKind)).map((d) => [d.localId, d]));
    for (const d of desired) {
      const prev = liveById.get(d.localId);
      const same = prev !== undefined && prev.checksum === d.checksum && asStored(d.resolved ?? d.body) === asStored(prev.resolved ?? prev.body);
      const action: Action = !prev ? 'create' : same ? 'noop' : 'update';
      resources.push({ kind: dbKind, localId: d.localId, name: d.name, action, fromChecksum: prev?.checksum ?? null, toChecksum: d.checksum });
    }
    const known = new Set([...desired.map((d) => d.localId), ...tree.excluded[dbKind]]);
    for (const [localId, live] of liveById) {
      if (known.has(localId)) continue;
      if (!opts.destroy) { orphans.push({ kind: dbKind, localId, name: live.name }); continue; }
      resources.push({ kind: dbKind, localId, name: live.name, action: 'delete', fromChecksum: live.checksum, toChecksum: null });
    }
  }

  // credentials: diff desired files vs the LIVE n8n credentials. n8n's API (1.1.x)
  // returns id/name/type + updatedAt (no secrets) and supports PATCH, so we
  // reconcile in place (no duplicate POSTs). Signals:
  //   mapped id gone on server → create (recreate + rebind)
  //   updatedAt drift (edited on n8n) OR name/type drift OR file changed vs live → update (PATCH)
  //   else → noop; unmapped → create.
  // If we can't list (key isn't owner/admin, or the call fails) fall back to
  // file-vs-live only so a failed list never triggers a mass-recreate.
  // (`listed` + `rawCredentials` were already fetched above, alongside the
  // baseline capture, so this block reuses them instead of listing again.)
  {
    const liveById = new Map((await store.getLive('credentials')).map((d) => [d.localId, d]));
    const serverById = new Map<string, any>();
    for (const c of rawCredentials) serverById.set(String(c.id), c);
    const desired = await buildDocs(entityByKind['credentials'], root, ctx, {}, tree);
    const plainById = new Map((tree.entries.credentials ?? []).map((e) => [e.localId, e.body as any]));
    for (const d of desired) {
      const body = plainById.get(d.localId);
      // Older databases map a credential to its bare n8n ID: apply updates that one.
      const value = credDefs[d.localId] as any;
      const mapped: { id: string; updatedAt?: string } | undefined = value === undefined || value === null ? undefined : typeof value === 'object' ? value : { id: String(value) };
      const prev = liveById.get(d.localId);
      // A credential's secret can never be read back from n8n, so the ONLY baseline
      // for the file's content is the live doc written by a previous apply. With no
      // live doc we cannot prove the file matches what's deployed — treat it as an
      // update rather than silently skipping a real edit (the exact trap: editing
      // `data` on a pulled-but-never-applied credential showed "no changes").
      const fileChanged = prev === undefined || prev.checksum !== d.checksum;
      let action: Action;
      if (!mapped) action = 'create';
      else if (listed) {
        const server = serverById.get(String(mapped.id));
        if (!server) action = 'create';
        else {
          const nameTypeDrift = server.name !== body.name || String(server.type) !== String(body.type);
          const externalEdit = mapped.updatedAt !== undefined && String(server.updatedAt) !== String(mapped.updatedAt);
          action = (nameTypeDrift || externalEdit || fileChanged) ? 'update' : 'noop';
        }
      } else {
        action = fileChanged ? 'update' : 'noop';
      }
      // n8n has no credential without its data; an update may leave the data as it is.
      if (action === 'create' && body?.data === undefined) {
        problems.push(Object.hasOwn(tree.overlay?.credentials ?? {}, d.localId)
          ? `credential "${d.localId}": n8n cannot create a credential without data, and credentials.${d.localId} in ${overlayFile} gives none — add data there, or in credentials/${d.localId}/apply.ts`
          : `credential "${d.localId}": n8n cannot create a credential without data, and credentials/${d.localId}/apply.ts gives none — add data there, or under credentials.${d.localId}.data in ${overlayFile}`);
      }
      resources.push({ kind: 'credentials', localId: d.localId, name: d.name, action, fromChecksum: prev?.checksum ?? null, toChecksum: d.checksum });
    }
    // A credential is "known" if it has a live doc OR an env mapping; either way,
    // no file means you deleted it.
    const known = new Set([...desired.map((d) => d.localId), ...tree.excluded.credentials]);
    for (const localId of new Set([...liveById.keys(), ...Object.keys(credDefs)])) {
      if (known.has(localId)) continue;
      const name = liveById.get(localId)?.name ?? (credDefs[localId] as any)?.name ?? localId;
      if (!opts.destroy) { orphans.push({ kind: 'credentials', localId, name }); continue; }
      resources.push({ kind: 'credentials', localId, name, action: 'delete', fromChecksum: liveById.get(localId)?.checksum ?? null, toChecksum: null });
    }
  }

  if (problems.length) refuse();
  for (const n of new Set(notices)) warn(n);

  // workflows: diff desired files vs the live n8n server
  const rows = await planAgainstServer(store, entityByKind['workflows'], root, ctx, codeByNode, tree);
  const lookalikes = opts.destroy ? await excludedLookalikes(root, ctx, tree, rows) : { keep: new Set<PlanRow>(), notices: [] };
  for (const n of new Set(lookalikes.notices)) warn(n);
  for (const r of rows) {
    if (r.status === 'removed') {
      // File deleted locally. On a shared instance never delete implicitly — report
      // as an orphan unless --destroy. An archived workflow hard-deletes (archiving
      // an already-archived one is meaningless); a live one archives (see apply).
      if (!opts.destroy) { orphans.push({ kind: 'workflows', localId: r.localId, name: r.name, archived: r.archived }); continue; }
      if (lookalikes.keep.has(r)) continue;
      resources.push({ kind: 'workflows', localId: r.localId, name: r.name, action: 'delete', fromChecksum: r.checksum || null, toChecksum: null, archived: r.archived, serverId: r.serverId });
      continue;
    }
    if (r.archived) {
      // Present on the server but archived — the API rejects updates, so never plan a
      // push. Surface it only when the file actually differs, so the operator knows
      // the change is waiting on an unarchive rather than silently not applying.
      if (r.status === 'changed') ignored.push({ kind: 'workflows', localId: r.localId, name: r.name });
      resources.push({ kind: 'workflows', localId: r.localId, name: r.name, action: 'noop', fromChecksum: r.checksum || null, toChecksum: r.checksum || null, refs: r.refs });
      continue;
    }
    const action = statusToAction(r.status);
    resources.push({
      kind: 'workflows', localId: r.localId, name: r.name, action,
      fromChecksum: action === 'create' ? null : (r.checksum || null),
      toChecksum: r.checksum || null,
      nodes: (r.nodes ?? []).filter((n: any) => n.status !== 'identical').map((n: any) => ({ name: n.name, status: n.status })),
      fields: r.fields,
      setActive: r.setActive,
      split: r.split, kept: r.kept, refs: r.refs, tags: r.tags,
    });
  }
  for (const w of unpublishable(tree, rows)) warn(w);
  const unknown = rows.filter((r) => r.tagsUnknown).map((r) => `workflow "${r.localId}"`);
  if (unknown.length) warn(`this n8n does not report the tags of its workflows (they may be turned off there), so the tags in the files are not compared: ${unknown.join(', ')}`);

  const summary = { create: 0, update: 0, noop: 0, delete: 0 };
  for (const r of resources) summary[r.action]++;
  return {
    env: ctx.env, n8cVersion: opts.version, createdAt: new Date().toISOString(),
    target: { env: ctx.env, n8nHost: ctx.n8nHost, databaseId: ctx.databaseId },
    desiredChecksum: await desiredBundleChecksum(root, ctx, tree),
    serverFacts, known,
    // serverListed means "a baseline was recorded", not just "the listing call
    // succeeded" — the two can diverge if the baseline read itself throws right
    // below (credentialsListFailed false, but readServerFacts's catch still fires),
    // which would otherwise leave a false "verified" flag on an unverified plan.
    serverListed: listed && serverFacts !== undefined,
    summary, resources, orphans, ignored, applied: null,
    ...unanswered(root, ctx, resources, known),
  };
}

// Data tables that nodes name by a raw ID this n8n does not have: most likely another
// environment's. A warning, not a refusal: the API key may not see every table. Where n8n
// does not say, only the default environment's IDs are taken for its own.
function foreignTables(ctx: EntityContext, ids: { id: string; where: string }[], listed: Listed): string[] {
  const { tables, refused } = listed;
  if (!tables) return ctx.isDefaultEnv === false ? ids.map((t) => `${t.where}: n8c cannot tell whether the data table ID "${t.id}" is one of this n8n: ${refused}`) : [];
  const known = new Set(tables.map((t) => String(t.id)));
  return ids.filter((t) => !known.has(t.id)).map((t) => `${t.where}: this n8n has no data table with the ID "${t.id}" that the API key can see, so the ID may be another environment's — write {{n8c:dataTable:<localId>}}, or give this environment's ID in the overlay`);
}

// The workflows on n8n that --destroy leaves alone because they may be one the
// overlay excludes. An excluded workflow whose n8n ID this environment's database
// has is known and gets no row (planAgainstServer). Without that ID (made on n8n by
// hand, or a new database) it reads as a workflow with no file, and only its name
// can tell: a `removed` row with no ID recorded here and the name of an excluded
// workflow is kept. The excluded files are read only for that, through the same
// reader and overlay as every other file, and only when such a row exists: readTree
// skips them, and in this environment they may not evaluate at all. When one does
// not, its name is unknown and any of those rows could be it, so none is deleted.
async function excludedLookalikes(root: string, ctx: EntityContext, tree: Tree, rows: PlanRow[]): Promise<{ keep: Set<PlanRow>; notices: string[] }> {
  const recorded = new Set(Object.values(await ctx.getDefinitions('workflows')).map(String));
  const unknown = rows.filter((r) => r.status === 'removed' && !recorded.has(String(r.serverId)));
  const keep = new Set<PlanRow>();
  const notices: string[] = [];
  if (!unknown.length || !tree.excluded.workflows.length) return { keep, notices };
  const byName = new Map<string, string[]>();
  const unreadable: string[] = [];
  for (const localId of tree.excluded.workflows) {
    try {
      const { body } = await readEntity(root, 'workflows', localId, {}, filesOf(ctx));
      const name = (applyOverlay('workflows', localId, body, tree.overlay).body as any)?.name;
      if (typeof name !== 'string') throw new Error('it gives no name');
      byName.set(name, [...(byName.get(name) ?? []), localId]);
    } catch (e) {
      unreadable.push(`workflow "${localId}" is excluded in this environment and its name could not be read (workflows/${localId}: ${maskSecrets(e instanceof Error ? e.message : String(e))}), so --destroy deletes no workflow that is on n8n with no file and no ID recorded here — any of them could be it; make the file evaluate here, or delete the one you mean on n8n by hand`);
    }
  }
  for (const r of unknown) {
    const same = byName.get(r.name);
    if (!same && !unreadable.length) continue;
    keep.add(r);
    if (!same) continue;
    const which = same.length === 1 ? `the excluded workflow "${same[0]}"` : `the excluded workflows ${same.map((id) => `"${id}"`).join(' and ')}`;
    notices.push(`workflow "${r.name}" is on n8n with no file and no ID recorded in this environment, and has the name of ${which} — left alone, not deleted`);
  }
  return { keep, notices: [...notices, ...unreadable] };
}

// Creates that n8n never answered, in the plan this one replaces: n8n may have made
// them, and only that plan says so. Their rows take the mark over, with the IDs that
// were there before, so apply looks for them instead of making a second one.
function unanswered(root: string, ctx: EntityContext, resources: Resource[], known: State['known']): Pick<State, 'known'> | undefined {
  let before: State;
  try { before = readState(ctx.projectDir ?? dirname(root), ctx.env); } catch { return undefined; } // none to replace
  if (before.target?.n8nHost !== ctx.n8nHost || before.target?.databaseId !== ctx.databaseId) return undefined;
  let found = false;
  for (const was of pendingRows(before)) {
    const row = was.action === 'create' && was.startedAt ? resources.find((r) => r.action === 'create' && r.kind === was.kind && r.localId === was.localId) : undefined;
    if (row) { row.startedAt = was.startedAt; found = true; }
  }
  if (!found) return undefined;
  const still = (kind: 'workflows' | 'credentials') => known![kind].filter((id) => before.known![kind].includes(id));
  return { known: known && before.known ? { workflows: still('workflows'), credentials: still('credentials') } : undefined };
}

// A prompt body as any store gives it back: SQLite keeps JSON, so a date becomes
// text and an undefined value goes, and MongoDB turns undefined into null.
function asStored(body: unknown): string {
  return canonicalize(JSON.parse(JSON.stringify(body, (_k, v) => v ?? undefined) ?? 'null'));
}

// n8n refuses to publish a workflow whose enabled Execute Workflow node calls a
// workflow that is not published. A call to itself is no reason: n8n accepts it.
// A called workflow that the files do not deploy here counts when n8n shows it inactive.
function unpublishable(tree: Tree, rows: { localId: string; refs?: Refs; inactive?: string[] }[]): string[] {
  const entries = tree.entries.workflows ?? [];
  const here = new Set(entries.map((e) => e.localId));
  const active = new Set(entries.filter((e) => !!(e.body as any)?.active).map((e) => e.localId));
  const out: string[] = [];
  for (const r of rows) {
    if (!active.has(r.localId)) continue;
    for (const target of r.refs?.blocksPublish ?? []) {
      if (target === r.localId || active.has(target) || !(here.has(target) || r.inactive?.includes(target))) continue;
      out.push(`workflow "${r.localId}" is active and calls workflow "${target}", which is not active in this environment — n8n refuses to publish "${r.localId}" until "${target}" is published`);
    }
  }
  return out;
}

const isRecord = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

// A prompt's references, resolved as text. Its source.workflow names the workflow
// the prompt was pulled from: where that workflow has an ID here it becomes that ID,
// and otherwise it is left as written — it records where the prompt came from, so
// a workflow this environment lacks is no problem, and a token would only hide it.
function resolvePrompt(body: unknown, opts: RefLookups) {
  const prompt = { ...opts, notWorkflow: true };
  const source = isRecord(body) && Object.hasOwn(body, 'source') ? body.source : undefined;
  const from = isRecord(source) && Object.hasOwn(source, 'workflow') ? source.workflow : undefined;
  if (typeof from !== 'string') return resolveRefs(body, prompt);
  const { workflow: _from, ...rest } = source as Record<string, unknown>;
  const r = resolveRefs({ ...(body as Record<string, unknown>), source: rest }, prompt);
  const one = resolveRefs(from, prompt);
  const value = one.problems.length || one.pending.length ? from : one.body;
  const out = r.body as Record<string, any>;
  out.source = Object.fromEntries(Object.keys(source as object).map((k) => [k, k === 'workflow' ? value : out.source[k]]));
  return { ...r, pending: [...r.pending, ...one.pending] };
}

// Prompts and prompt contents with their references resolved for this
// environment. n8n reads a prompt content's live doc, so the live doc gets the
// resolved body (`resolved`, set only where it differs); versions keep the body as
// written. Forbidden text is looked for in what the live doc gets. `pending`: by
// localId, the workflows a prompt names that this plan creates, so with no ID yet.
export async function resolvePromptDocs(ctx: EntityContext, kind: string, docs: Doc[]): Promise<{ docs: Doc[]; problems: string[]; notices: string[]; pending: Map<string, string[]> }> {
  const lookups = await refOptionsFor(ctx);
  const problems: string[] = [];
  const notices: string[] = [];
  const pending = new Map<string, string[]>();
  const out = docs.map((d) => {
    const r = resolvePrompt(d.body, lookups);
    const label = `${kind === 'promptContents' ? 'prompt content' : 'prompt'} "${d.localId}"`;
    const lines = refLines(label, ctx.env, r, lookups);
    problems.push(...lines.problems, ...forbiddenLines(label, ctx.env, r.body, lookups.forbid));
    notices.push(...lines.notices);
    if (r.pending.length) pending.set(d.localId, r.pending);
    return canonicalize(r.body) === canonicalize(d.body) ? d : { ...d, resolved: r.body };
  });
  return { docs: out, problems, notices, pending };
}

// Forbidden text in what n8n gets for each credential: looked for in the files'
// bodies, as a Doc's data may be encrypted.
export function forbiddenInCredentials(ctx: EntityContext, tree: Tree, forbid: readonly string[]): string[] {
  return tree.entries.credentials.flatMap((e) => forbiddenLines(`credential "${e.localId}"`, ctx.env, e.body, forbid));
}
