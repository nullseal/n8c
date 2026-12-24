import type { Store } from '../store/store.ts';
import type { EntityDescriptor, EntityContext } from '../entities/types.ts';
import { readTree, type Tree } from './apply.ts';
import type { RefUse } from './refs.ts';
import { checksum, canonicalize } from '../checksum.ts';
import { stripManagedMarker, WRITABLE, WRITABLE_SETTINGS, WRITABLE_NODE } from '../layout.ts';
import { prepareWorkflow, removedFromFiles, UNSTARTED } from '../entities/workflow.ts';
import { sameTags, tagChange, tagsOf } from '../entities/workflow-tags.ts';

export type PlanStatus = 'new' | 'changed' | 'identical' | 'removed';
export type NodeRow = { id: string; name: string; status: PlanStatus };
// Which side each difference comes from, against the version last applied to this
// environment: `files` differ from it, `n8n` differs from it (a part in both was
// changed on both sides). Without such a version there is one group, `changes`.
export type Split = { baseline: true; files: string[]; n8n: string[] } | { baseline: false; changes: string[] };
// The workflows a body references, by localId: those n8n checks when publishing it,
// and the one its settings.errorWorkflow names. No bodies, no values.
export type Refs = { uses: string[]; blocksPublish: string[]; errorWorkflow?: string };
// setActive: desired active state to enforce (activate/deactivate) when it differs
// from the server; undefined = leave active state as-is.
// serverId: the n8n id, carried on `removed` rows only. Those are the rows with no
// file and possibly no env mapping — a workflow made in the n8n UI has neither, so
// pullFromServer invents a localId for it and the n8n id is the ONLY handle apply
// can delete by. (Rows that DO have a file resolve their id through the mapping.)
// kept: what the files no longer name that n8n keeps on update (see removedFromFiles).
// tags: those an apply adds and removes. tagsUnknown: the files name tags, and n8n does
// not say which the workflow has.
// inactive: workflows it calls that the files do not deploy here (excluded, or the
// folder is gone) and that n8n shows as not active.
export type PlanRow = {
  localId: string; name: string; status: PlanStatus; checksum: string; nodes?: NodeRow[]; fields?: string[];
  setActive?: boolean; archived?: boolean; serverId?: string; split?: Split; kept?: string[]; refs?: Refs; inactive?: string[];
  tags?: { add: string[]; remove: string[] }; tagsUnknown?: boolean;
};

// Put both sides of the diff in ONE credential-id namespace. Files store
// env-neutral localIds (transfer.ts materializes them); n8n returns its own ids.
// Resolving the desired side through this env's mapping — the same lookup
// beforePush does at push time — lets a real rebinding surface as a change
// without every credentialed node reading as changed forever.
//
// Only the binding id is compared: `name` is display-only and a rename is
// already planned by the credentials kind, so diffing it would re-add the false
// positives this normalization exists to prevent.
//
// The resolved id is emitted under `credentialId`, not `id`: checksum()'s
// DEFAULT_VOLATILE list strips any key literally named `id` at EVERY nesting
// depth (src/checksum.ts), which would erase this value again before diffNodes
// ever hashes it. This projection is comparison-only (never pushed to n8n), so
// renaming the key here is free and lets diffNodes' normal checksum comparison
// catch binding drift on its own — no second pass needed.
export function normalizeCredentials(body: any, credMap: Record<string, string>): any {
  const b = JSON.parse(JSON.stringify(body ?? {}));
  for (const n of b.nodes ?? []) {
    if (!n.credentials) { delete n.credentials; continue; }
    const out: Record<string, { credentialId: string }> = {};
    for (const [type, ref] of Object.entries<any>(n.credentials)) {
      const id = ref?.id;
      if (id === undefined || id === null) continue;
      // An id with no mapping stays as-is and compares unequal — correct: either
      // it is already an n8n id, or its credential does not exist yet.
      out[type] = { credentialId: String(credMap[String(id)] ?? id) };
    }
    if (Object.keys(out).length) n.credentials = out; else delete n.credentials;
  }
  return b;
}

// Everything a push sends EXCEPT `nodes` (compared node by node) and `staticData` —
// n8n's runtime scratch space, which $getWorkflowStaticData rewrites between
// executions. staticData is sent on create only (never on update) and cannot be a
// reason to plan an update, or every workflow that uses it would drift on its own
// schedule. The rest is taken from the entity's own writable whitelist so the two
// can never fall out of step: a field n8c pushes but does not diff is a change that
// applies silently, which is exactly how renaming a workflow came to be a no-op.
const PUSHED_FIELDS = WRITABLE.filter((k) => k !== 'nodes' && k !== 'staticData');

// Setting values n8n does not store (WorkflowHelpers.removeDefaultValues): sent, they
// read back as no setting at all. -1 is n8n's default execution timeout.
const NOT_STORED: Readonly<Record<string, unknown>> = {
  errorWorkflow: 'DEFAULT', timezone: 'DEFAULT', saveDataErrorExecution: 'DEFAULT', saveDataSuccessExecution: 'DEFAULT',
  saveManualExecutions: 'DEFAULT', saveExecutionProgress: 'DEFAULT', executionTimeout: -1,
  // n8n does store "fixed", which the editor writes when settings are saved; it only
  // means the default, as no value does.
  timeSavedMode: 'fixed',
};
// n8n keeps a resource locator's display cache itself; it says nothing about what runs.
const CACHE_KEYS = new Set(['cachedResultName', 'cachedResultUrl']);

const isRecord = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => canonicalize(a) === canonicalize(b);

function withoutCache(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutCache);
  if (!isRecord(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !CACHE_KEYS.has(k)).map(([k, x]) => [k, withoutCache(x)]));
}

// A node as a push sets it: only the keys n8n's API accepts. n8n gives a node with no
// id an id, and a node with webhooks a webhookId, so those count only where `sent`,
// the node the push sends, names them.
function nodeView(n: any, sent: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of WRITABLE_NODE) {
    if (n?.[k] === undefined) continue;
    if ((k === 'id' || k === 'webhookId') && sent?.[k] === undefined) continue;
    out[k] = withoutCache(n[k]);
  }
  return out;
}
const sameNode = (a: any, b: any, sent: any): boolean =>
  a === undefined || b === undefined ? a === b : same(nodeView(a, sent), nodeView(b, sent));

// The node of `nodes` that is `n`: the one with its id, else the one with its name.
function findNode(nodes: any[], n: any): any {
  return (n?.id !== undefined ? nodes.find((o) => o?.id === n.id) : undefined) ?? nodes.find((o) => o?.name === n?.name);
}

// Each node of `sent` with its counterpart in `other`, then those of `other` left over.
function pairNodes(sent: any[], other: any[]): [any, any][] {
  const left = [...other];
  const pairs: [any, any][] = sent.map((n) => {
    const o = findNode(left, n);
    if (o !== undefined) left.splice(left.indexOf(o), 1);
    return [n, o];
  });
  return [...pairs, ...left.map((o): [any, any] => [undefined, o])];
}

const nodesOf = (b: any): any[] => (Array.isArray(b?.nodes) ? b.nodes : []);
const groupsOf = (b: any): unknown[] => (Array.isArray(b?.nodeGroups) ? b.nodeGroups : []);
const settingOf = (b: any, k: string): unknown => {
  const v = isRecord(b?.settings) ? b.settings[k] : undefined;
  return v !== undefined && v === NOT_STORED[k] ? undefined : v;
};
// One field of two bodies, `a` the one a push sends. description: the
// [n8c-managed] marker is n8c's own text, so it is left out of both sides.
function fieldDiffers(k: string, a: any, b: any): boolean {
  if (k === 'description') return stripManagedMarker(a?.description) !== stripManagedMarker(b?.description);
  if (k === 'tags') return !sameTags(tagsOf(a), tagsOf(b));
  if (k === 'nodeGroups') return !same(groupsOf(a), groupsOf(b));
  if (k.startsWith('settings.')) return !same(settingOf(a, k.slice(9)), settingOf(b, k.slice(9)));
  return !same(a?.[k], b?.[k]);
}

// Does a push change anything outside `nodes`? Only what a push sends is compared:
//
//  • A key the push does not send is skipped. n8n keeps it, and fills in its own
//    `settings` defaults — demanding equality there would leave every n8c-created
//    workflow permanently "changed". An empty nodeGroups is never sent.
//  • `settings` is compared key by key over the keys n8n's API accepts. Its GET
//    returns UI-only extras (binaryMode) that its PUT rejects, so a diff on one of
//    those could never be applied anyway.
export function diffPushedFields(desiredBody: any, serverBody: any): string[] {
  const changed: string[] = [];
  for (const k of PUSHED_FIELDS) {
    const want = desiredBody?.[k];
    if (want === undefined || (k === 'nodeGroups' && !groupsOf(desiredBody).length)) continue;
    const parts = k === 'settings' ? WRITABLE_SETTINGS.filter((sk) => want?.[sk] !== undefined).map((sk) => `settings.${sk}`) : [k];
    for (const part of parts) if (fieldDiffers(part, desiredBody, serverBody)) changed.push(part);
  }
  return changed;
}

// The exact comparison of the body a push sends (`desiredBody`) with n8n's. Not
// checksum(): it drops every key named `id`, at any depth, and a parameter may be
// one. Nodes are matched by id, else name. Also reconciles the `active` flag: a
// desired active state differing from the server makes the workflow non-noop and
// sets `setActive` for apply to enforce. `credMap` maps the files' credential
// localIds to this environment's n8n IDs, for a body not yet mapped.
export function planDiff(
  desiredBody: any, serverBody: any | undefined, credMap: Record<string, string> = {},
): { status: PlanStatus; nodes: NodeRow[]; fields?: string[]; setActive?: boolean } {
  const wantActive = !!desiredBody?.active;
  const row = (n: any, status: PlanStatus): NodeRow => ({ id: n?.id ?? n?.name, name: n?.name ?? n?.id, status });
  if (!serverBody) {
    return { status: 'new', nodes: nodesOf(desiredBody).map((n) => row(n, 'new')), setActive: wantActive ? true : undefined };
  }
  const desired = normalizeCredentials(desiredBody, credMap);
  const server = normalizeCredentials(serverBody, {});
  const nodes = pairNodes(nodesOf(desired), nodesOf(server)).map(([d, s]) =>
    row(d ?? s, !s ? 'new' : !d ? 'removed' : sameNode(d, s, d) ? 'identical' : 'changed'));
  const fields = diffPushedFields(desiredBody, serverBody);
  if (tagChange(tagsOf(desiredBody), tagsOf(serverBody))) fields.push('tags');
  const activeChanged = wantActive !== !!serverBody?.active;
  const status: PlanStatus = nodes.some((n) => n.status !== 'identical') || fields.length > 0 || activeChanged ? 'changed' : 'identical';
  return { status, nodes, fields: fields.length ? fields : undefined, setActive: activeChanged ? wantActive : undefined };
}

// Which side each difference planDiff found comes from: compared with `last`, the
// version last applied here, prepared as a push would send it. A part is a field
// (settings.x for a setting), a node's name, or `active`.
export function splitChanges(sent: any, server: any, last: any, diff: ReturnType<typeof planDiff>): Split {
  const s = normalizeCredentials(sent, {});
  const v = normalizeCredentials(server, {});
  const parts: { name: string; files: boolean; n8n: boolean }[] = [];
  const l = last === undefined ? undefined : normalizeCredentials(last, {});
  // A version applied by an older n8c says nothing about tags, so nothing about who changed them.
  for (const f of diff.fields ?? []) parts.push({ name: f, files: !!l && fieldDiffers(f, s, l), n8n: !!l && fieldDiffers(f, l, v) && !(f === 'tags' && !tagsOf(l)) });
  // The same pairs, in the same order, as planDiff's node rows.
  const pairs = pairNodes(nodesOf(s), nodesOf(v));
  diff.nodes.forEach((n, i) => {
    if (n.status === 'identical') return;
    const [mine, theirs] = pairs[i];
    const before = l && findNode(nodesOf(l), mine ?? theirs);
    parts.push({ name: n.name, files: !!l && !sameNode(mine, before, mine ?? before), n8n: !!l && !sameNode(before, theirs, before ?? theirs) });
  });
  if (diff.setActive !== undefined) parts.push({ name: 'active', files: !!l && !!s.active !== !!l.active, n8n: !!l && !!l.active !== !!v.active });
  if (!l) return { baseline: false, changes: parts.map((p) => p.name) };
  return { baseline: true, files: parts.filter((p) => p.files).map((p) => p.name), n8n: parts.filter((p) => p.n8n).map((p) => p.name) };
}

function refsOf(uses: RefUse[]): Refs | undefined {
  if (!uses.length) return undefined;
  const ids = (us: RefUse[]) => [...new Set(us.map((u) => u.localId))];
  const errorWorkflow = uses.find((u) => u.path === 'settings.errorWorkflow')?.localId;
  return { uses: ids(uses), blocksPublish: ids(uses.filter((u) => u.blocksPublish)), ...(errorWorkflow === undefined ? {} : { errorWorkflow }) };
}

// Verify the desired files against the LIVE n8n server (uses the API key).
// Writes nothing and pushes nothing — the read-only "what would change?" view.
// Each workflow is compared as prepareWorkflow makes it for a push: credentials
// and references mapped to this environment, only the writable keys, and the
// settings the files dropped cleared where n8n lets them be.
//
// `codeByNode` is the built `src/<unit>` code apply inlines into its target Code
// nodes (buildSources): the desired side must be the exact body apply will push, or
// a unit-only edit plans as noop (never deployed) and a deployed unit never plans as
// in sync. `tree`: the files already read with it, so they are not read again.
export async function planAgainstServer(store: Store, desc: EntityDescriptor, root: string, ctx: EntityContext, codeByNode: Record<string, string> = {}, tree?: Tree): Promise<PlanRow[]> {
  if (!ctx.n8n) throw new Error('--plan needs an n8n connection (set N8N_BASE + N8N_API_KEY)');
  if (!desc.pullFromServer) throw new Error(`--plan is not supported for ${desc.kind} (no server state to compare)`);
  const { entries, excluded } = tree ?? await readTree(root, ctx, codeByNode, [desc.kind]);
  const server = await desc.pullFromServer(ctx);
  const credDefs = await ctx.getDefinitions('credentials');
  const lastById = new Map((await store.getLive(desc.kind)).map((d) => [d.localId, d.body]));
  const serverByLocal = new Map(server.map((s: any) => [s.localId, s.body]));
  const archivedByLocal = new Map(server.map((s: any) => [s.localId, !!s.archived]));
  // What the overlay excludes gets no row, whether or not n8n has it.
  const seen = new Set<string>(excluded[desc.kind]);
  const deployed = new Set(entries[desc.kind].map((e) => e.localId));
  const unstarted = desc.kind === 'workflows' ? await ctx.getDefinitions(UNSTARTED) : {};
  const rows: PlanRow[] = [];
  for (const e of entries[desc.kind]) {
    seen.add(e.localId);
    const theirs = serverByLocal.get(e.localId);
    const last: any = lastById.get(e.localId);
    const p = await prepareWorkflow(ctx, e.localId, e.body, credDefs, { plan: true, previous: last, server: theirs });
    const sent = { ...p.body, active: (e.body as any)?.active, tags: p.tags };
    const { status, nodes, fields, setActive } = planDiff(sent, theirs);
    const row: PlanRow = { localId: e.localId, name: e.name, status, checksum: checksum(e.body), nodes: status === 'identical' ? undefined : nodes, fields, setActive, archived: archivedByLocal.get(e.localId) ?? false };
    if (status === 'changed') {
      const before = last === undefined ? undefined : { ...(await prepareWorkflow(ctx, e.localId, last, credDefs, { plan: true })).body, active: last?.active, tags: tagsOf(last) };
      row.split = splitChanges(sent, theirs, before, { status, nodes, fields, setActive });
    }
    // n8n lists a workflow as published also when its triggers did not start, so there
    // is nothing to compare: what apply remembers decides. An update with the same
    // content makes n8n start them again.
    const start = unstarted[e.localId];
    const tagsOnly = !setActive && fields?.length === 1 && fields[0] === 'tags' && nodes.every((n) => n.status === 'identical');
    if ((status === 'identical' || tagsOnly) && sent.active && start !== undefined) {
      row.status = 'changed';
      row.fields = [...(fields ?? []), start === 'unclear' ? 'start of triggers not confirmed' : 'triggers not started'];
    }
    const tags = tagChange(p.tags, theirs ? tagsOf(theirs) : []);
    if (tags) row.tags = tags;
    if (theirs && p.tags?.length && !tagsOf(theirs)) row.tagsUnknown = true;
    const { kept } = removedFromFiles(last, p.body, theirs);
    if (kept.length) row.kept = kept;
    const refs = refsOf(p.uses);
    if (refs) row.refs = refs;
    const inactive = refs?.blocksPublish.filter((id) => !deployed.has(id) && serverByLocal.get(id)?.active === false);
    if (inactive?.length) row.inactive = inactive;
    rows.push(row);
  }
  // Deployed on the server but absent from the files → drift the other way.
  for (const s of server as any[]) if (!seen.has(s.localId)) rows.push({ localId: s.localId, name: s.name, status: 'removed', checksum: '', archived: !!s.archived, serverId: s.serverId ? String(s.serverId) : undefined });
  return rows;
}
