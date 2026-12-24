import type { Doc } from '../store/store.ts';
import { checksum } from '../checksum.ts';
import { prepareWorkflow, preparePush, descriptionMark, settingMark, REFUSED_DESCRIPTIONS, REFUSED_SETTINGS, UNSTARTED, type Prepared } from '../entities/workflow.ts';
import { ON_N8N, sameTags, serverTags, tagsOf, withStoredTags } from '../entities/workflow-tags.ts';
import { stripManagedMarker } from '../layout.ts';
import { rawMessage } from '../n8n/base.ts';
import { publishOrder } from './publish-order.ts';
import type { RefUse } from './refs.ts';
import { isPublished } from './verify.ts';
import { Tags } from './apply-tags.ts';
import { explained, noClearAnswer, ProgressError, type ApplyRun } from './apply-run.ts';
import type { Resource } from './state.ts';

// The workflow part of an apply, in the order n8n needs it:
//
//   1. a shell for every new workflow, so each has an ID others can name
//   2. the content of every workflow n8n does not run
//   3. called workflows first: publish the new ones, update the ones n8n runs (n8n
//      publishes those again on every update, so what they call must be ready)
//   4. unpublish, then delete
//
// A workflow's tags follow its content, and one of which only the tags change is not sent
// at all: n8n would publish it again.
//
// Two things cannot be sent in one go, and are completed as soon as what they wait for
// is published: a call that closes a circle of new workflows (sent disabled), and an
// error workflow (n8n 2.49+ refuses one that is not published).
//
// n8n 2.40+ starts triggers after it has answered, so everything that goes live is
// confirmed (ApplyRun.confirmStarted) before its row is done and before what depends on
// it is sent. A start that is not confirmed is remembered (UNSTARTED) until one is: n8n
// lists the workflow as published all the same, so no later plan or run could tell.

const ERROR_WORKFLOW = 'settings.errorWorkflow';
// n8n's words for an error workflow whose publication has not arrived yet.
const HANDLER_NOT_READY = /selected error workflow has no published version|selected error workflow has no active Error Trigger/;

export interface Item {
  row: Resource; doc: Doc;
  id?: string;
  server?: any;        // n8n's copy; absent for a new workflow
  start?: unknown;     // what is remembered of its last start (UNSTARTED)
  unsure: boolean;     // n8n has not said which of its versions runs: maybe the one before
  created: boolean;    // by this plan, in this run or in one that stopped
  adopted: boolean;    // known by the localId in its meta alone: its ID is not stored yet
  live: boolean;       // n8n runs it right now
  publish: boolean;    // to be published by this run
  unpublish: boolean;
  previous?: unknown;  // the body last applied here
  prepared: Prepared;  // as read before anything was written: for its name and references
  credentials: string[];
  circle: string[];    // the circle of new workflows it is in
  cut: string[];       // workflows its calls to are disabled for now
  sent?: { cut: string[]; handler?: string }; // what its copy on n8n still lacks
  out: boolean;        // published or updated by this run
  tagsOnly: boolean;   // the plan found nothing else to change
  tagError?: unknown;  // why its tags were not set, told once everything else is done
}

const endsLive = (i: Item): boolean => i.publish || (i.live && !i.unpublish);
const lacks = (i: Item): boolean => !!i.sent && (i.sent.cut.length > 0 || i.sent.handler !== undefined);

// Every workflow the plan creates or updates, as n8n has it now, with what its
// references need. Reads only. `problems`: why nothing may be sent at all.
export async function readWorkflows(run: ApplyRun, rows: Resource[], docs: Map<string, Doc>, listed: Map<string, any>, problems: string[]): Promise<Map<string, Item>> {
  const { mapping, state } = run;
  const adopted = new Set<string>();
  const last = new Map((await run.store.getLive('workflows')).map((d) => [d.localId, d.body]));
  const unstarted = await run.ctx.getDefinitions(UNSTARTED);
  const servers = new Map<string, any>();
  for (const r of rows) {
    const mapped = mapping.workflows[r.localId];
    if (mapped === undefined) {
      // The plan may know it by the localId in its meta, as plan does: the last one wins.
      const marked = r.action === 'update' ? [...listed.values()].filter((w) => w.meta?.n8cLocalId === r.localId).at(-1) : undefined;
      if (!marked) continue;
      mapping.workflows[r.localId] = String(marked.id);
      servers.set(r.localId, marked);
      adopted.add(r.localId);
      continue;
    }
    const server = listed.get(String(mapped));
    if (server) { servers.set(r.localId, server); continue; }
    if (r.action !== 'create') continue;
    // A create with an ID: n8n lost the workflow, or this plan made it in a run that
    // stopped (maybe before it was moved into the project, where the list shows it).
    try { servers.set(r.localId, await run.n8n.getWorkflow(String(mapped))); }
    catch (e: any) {
      if (e?.status !== 404) throw e;
      delete mapping.workflows[r.localId]; // nothing may name the old ID any more
    }
  }

  const items = new Map<string, Item>();
  for (const row of rows) {
    const doc = docs.get(row.localId);
    if (!doc) continue;
    const id = mapping.workflows[row.localId];
    const server = servers.get(row.localId);
    const previous = last.get(row.localId);
    const prepared = await prepareWorkflow(run.ctx, row.localId, doc.body, mapping.credentials, { plan: true, previous, server });
    problems.push(...prepared.problems);
    // n8n does not list it: what the plan saw has to do.
    const live = server ? isPublished(server) : row.setActive === false;
    // The plan saw it running and the files want that, and n8n lists it as unpublished
    // now: n8n does that to a workflow whose start it gives up on, and before 2.40 to one
    // whose update it refuses. Saving it as a draft would leave it off.
    const stopped = !!server && !live && row.setActive === undefined && row.action === 'update' && !!(doc.body as any)?.active;
    const start = unstarted[row.localId];
    const tagsOnly = !!server && !stopped && row.action === 'update' && row.setActive === undefined && !row.nodes?.length && row.fields?.join() === 'tags';
    items.set(row.localId, {
      row, doc, id: id === undefined ? undefined : String(id), server, previous, prepared, live, start, unsure: start === 'unclear',
      created: row.action === 'create' && !(state.known?.workflows ?? []).includes(String(id)), adopted: adopted.has(row.localId),
      publish: (row.setActive === true || stopped) && !live, unpublish: row.setActive === false && live,
      credentials: credentialsOf(doc.body), circle: [], cut: [], out: false, tagsOnly,
    });
  }
  return items;
}

function credentialsOf(body: any): string[] {
  return [...new Set<string>((body?.nodes ?? []).flatMap((n: any) => Object.values<any>(n.credentials ?? {}).map((c) => c?.id)))];
}

// 1. A shell has no nodes, so it can be made before what it calls, and n8n cannot
// publish it. Without a description: n8n 2.17 to about 2.41 refuse one here and take
// it with the content.
export async function createShells(run: ApplyRun, items: Map<string, Item>, listed: Map<string, any>): Promise<void> {
  for (const i of items.values()) {
    await run.attempt(i.row, async () => {
      let place = i.created && i.id !== undefined && !listed.has(i.id);
      if (i.id === undefined) {
        if (i.row.action !== 'create') throw new Error('no n8n ID is recorded for it in this environment — run `n8c plan` again');
        const { name, staticData } = i.prepared.body;
        const shell = { name, nodes: [], connections: {}, settings: {}, ...(staticData === undefined ? {} : { staticData }) };
        place = await run.create(i.row, { name }, (keep) => run.n8n.createWorkflow(shell, keep));
        i.id = run.mapping.workflows[i.row.localId];
      }
      if (i.adopted) await run.saveId('workflows', i.row.localId, i.id);
      if (place && run.n8n.createsElsewhere) await run.call(i.row, () => run.n8n.placeWorkflow(i.id!));
    });
  }
}

// 2. to 4., without the deletes.
export async function sendWorkflows(run: ApplyRun, every: Map<string, Item>): Promise<void> {
  const items = new Map([...every].filter(([, i]) => !i.tagsOnly));
  const tags = new Tags(run);
  const order = orderOf(items);
  const all = [...items.values()];
  const refs = (i: Item): Parameters<ApplyRun['failedOf']>[0] => [
    ...i.prepared.tables.map((l): ['dataTables', string] => ['dataTables', l]),
    ...[...i.prepared.uses.map((u) => u.localId), ...i.circle].filter((l) => l !== i.row.localId).map((l): ['workflows', string] => ['workflows', l]),
    ...i.credentials.map((l): ['credentials', string] => ['credentials', l]),
  ];
  // Whether n8n can take this one as an error workflow: nothing here changes it, or it
  // was published or updated already, or it stays inactive and n8n decides.
  const ready = (localId: string): boolean => { const t = items.get(localId); return !t || t.out || !endsLive(t); };

  // A table that is to be made again still has the ID n8n lost.
  const newTables = new Set(run.state.resources.filter((r) => r.kind === 'dataTables' && r.action === 'create').map((r) => r.localId));

  const send = async (i: Item): Promise<void> => {
    const failed = run.failedOf([
      ...i.prepared.tables.filter((l) => run.mapping.dataTables[l] === undefined || newTables.has(l)).map((l): ['dataTables', string] => ['dataTables', l]),
      ...i.prepared.uses.filter((u) => run.mapping.workflows[u.localId] === undefined).map((u): ['workflows', string] => ['workflows', u.localId]),
      ...i.credentials.filter((c) => run.mapping.credentials[c] === undefined).map((c): ['credentials', string] => ['credentials', c]),
    ]);
    if (failed) throw new Error(`not sent, because ${failed}`);
    const { body, uses } = await preparePush(run.ctx, i.row.localId, i.doc.body, run.mapping.credentials, { previous: i.previous, server: i.server });
    // n8n's own runtime state (polling cursors, dedupe keys): only a workflow that this
    // plan made and that never ran gets the files' copy.
    if (!i.created || i.live) delete body.staticData;
    for (const u of uses) if (u.blocksPublish && i.cut.includes(u.localId)) nodeOf(body, u).disabled = true;
    let handler = uses.find((u) => u.path === ERROR_WORKFLOW)?.localId;
    // n8n does not check a value it already stores.
    if (handler !== undefined && (ready(handler) || body.settings.errorWorkflow === i.server?.settings?.errorWorkflow)) handler = undefined;
    if (handler !== undefined) delete body.settings.errorWorkflow;
    const answer = await run.change(i.row, 'workflows', i.id!, () =>
      run.patiently(() => run.n8n.updateWorkflow(i.id!, body), (e) => HANDLER_NOT_READY.test(rawMessage(e))));
    i.server = { ...i.server, ...answer };
    i.sent = { cut: i.cut, handler };
    await markDescription(run, i.row.localId, body.description);
    await markSetting(run, i, body.settings?.timeSavedMode);
  };

  // What a workflow still lacks, as the end of "it is live …".
  const missing = (cut: string[], handler?: string): string => [
    ...(cut.length ? [`with its call to ${cut.map((l) => `"${items.get(l)?.row.name ?? l}"`).join(' and ')} disabled`] : []),
    ...(handler === undefined ? [] : [`without its error workflow "${items.get(handler)?.row.name ?? handler}"`]),
  ].join(' and ');
  const unfinished = (i: Item): string => `${i.live ? 'is live' : 'was saved'} ${missing(i.sent!.cut, i.sent!.handler)}`;
  const again = 'run `n8c apply` again to finish';
  // After a publish, or an update of a workflow n8n runs.
  const confirm = async (i: Item): Promise<void> => {
    try { await run.confirmStarted(i.row, i.id!, i.server); }
    catch (e: any) {
      i.unsure = !!e.unclear;
      await markStart(run, i, e.unclear ? 'unclear' : 'failed');
      throw lacks(i) ? explained(e, `${e.message} Until then n8n has it ${missing(i.sent!.cut, i.sent!.handler)}.`) : e;
    }
    i.unsure = false;
    await markStart(run, i, undefined);
  };

  // Everything else about the workflow is on n8n. Its tags are no reason to hold back what
  // depends on it, so a refusal fails the row only at the end.
  const finish = async (i: Item): Promise<void> => {
    const want = i.prepared.tags;
    const have = serverTags(i.server);
    // An n8n that does not report a workflow's tags has them turned off; plan says so.
    if (want && !sameTags(want, have ?? (i.created ? [] : want))) {
      try {
        await tags.set(i.row, i.id!, want);
        i.server.tags = want.map((name) => ({ name }));
      } catch (e) {
        if (e instanceof ProgressError) throw e;
        i.tagError = e;
        const body = withStoredTags(i.doc.body, have ?? [], undefined);
        await run.sent(i.row, { ...i.doc, body, checksum: checksum(body) });
        return;
      }
    }
    await run.done(i.row, i.doc);
  };

  // Completes what was sent in part, as soon as everything it waits for is published.
  const complete = async (): Promise<void> => {
    for (const i of all) {
      if (!lacks(i) || run.hasFailed(i.row) || (endsLive(i) && !i.out)) continue;
      const { cut, handler } = i.sent!;
      const what = unfinished(i);
      const failed = run.failedOf([...(cut.length ? i.circle : []), ...(handler === undefined ? [] : [handler])].map((l) => ['workflows', l]));
      if (failed) { await run.fail(i.row, `${what}, because ${failed} — ${again}`); continue; }
      if ((cut.length && !i.circle.every((l) => items.get(l)!.out)) || (handler !== undefined && !ready(handler))) continue;
      await run.attempt(i.row, async () => {
        i.cut = [];
        try { await send(i); }
        catch (e: any) { throw explained(e, `${what}: ${e?.message} — ${again}`); }
        if (i.live) await confirm(i);
        await finish(i);
      });
    }
  };

  for (const i of all) {
    if (i.live || run.hasFailed(i.row)) continue;
    await run.attempt(i.row, async () => {
      await send(i);
      if (!i.publish && !lacks(i)) await finish(i);
    });
  }
  await complete();

  for (const i of order) {
    if (!run.hasFailed(i.row)) await run.attempt(i.row, async () => {
      const failed = run.failedOf(refs(i));
      if (failed && !i.live) throw new Error(`not published, because ${failed}`);
      if (failed) {
        // Left by a run that stopped between the two versions of a circle's workflow.
        const cut = i.prepared.uses.filter((u) => u.blocksPublish && sameNode(i.server, nodeOf(i.prepared.body, u))?.disabled).map((u) => u.localId);
        throw new Error(`not updated, because ${failed}; n8n still runs the version it had${cut.length ? `, ${missing(cut)}` : ''}`);
      }
      if (i.live || (i.sent!.handler !== undefined && ready(i.sent!.handler))) {
        await send(i);
        if (i.live) await confirm(i);
      }
      if (!i.live) {
        try { i.server = { ...i.server, ...await run.change(i.row, 'workflows', i.id!, () => run.n8n.activateWorkflow(i.id!)) }; }
        catch (e: any) {
          if (lacks(i) && noClearAnswer(e)) throw explained(e, `${e?.message} — it may be live ${missing(i.sent!.cut, i.sent!.handler)}; ${again}`);
          throw e;
        }
        i.live = true;
        await confirm(i);
      }
      i.out = true;
      if (!lacks(i)) await finish(i);
    });
    await complete();
  }

  for (const i of all) {
    if (!i.unpublish || run.hasFailed(i.row)) continue;
    await run.attempt(i.row, async () => {
      const user = stillNamedBy(run, items, i.id!);
      if (user) throw new Error(`not unpublished, because ${user}`);
      await run.change(i.row, 'workflows', i.id!, () => run.n8n.deactivateWorkflow(i.id!));
      i.live = false;
      await markStart(run, i, undefined);
      await send(i);
      if (!lacks(i)) await finish(i);
    });
  }
  await complete();

  for (const i of every.values()) if (i.tagsOnly && !run.hasFailed(i.row)) await run.attempt(i.row, () => finish(i));
  for (const i of every.values()) {
    if (i.tagError) await run.fail(i.row, `this workflow is ${i.live ? 'deployed' : 'saved'}, but its tags were not set: ${(i.tagError as Error).message}`);
  }
}

// Before a release is written: each workflow's document says which tags the workflow has
// now, also of one that this apply did not send. `declared`: the workflows of the files,
// with the tags they name. n8n is asked once more; where it does not answer, the documents
// stay as they are, since everything the plan wanted is done.
export async function recordTags(run: ApplyRun, declared: Map<string, string[] | undefined>): Promise<void> {
  const live = await run.store.getLive('workflows');
  if (!run.ctx.n8n || !live.some((d) => declared.has(d.localId))) return;
  let listed: Map<string, any>;
  try { listed = new Map((await run.patiently(() => run.n8n.listWorkflows(), noClearAnswer)).map((w) => [String(w.id), w])); }
  catch { return; }
  const next = live.map((d) => {
    const onN8n = serverTags(listed.get(String(run.mapping.workflows[d.localId])));
    if (!declared.has(d.localId) || !onN8n) return d;
    const named = declared.get(d.localId) !== undefined;
    const [holds, other] = [tagsOf(d.body), tagsOf({ tags: (d.body as any)[ON_N8N] })];
    if (named ? sameTags(holds, onN8n) : !holds && sameTags(other, onN8n)) return d;
    const body = withStoredTags(d.body, named ? onN8n : undefined, onN8n);
    return { ...d, body, checksum: checksum(body) };
  });
  if (next.some((d, n) => d !== live[n])) await run.store.withTransaction((s) => run.store.putLive('workflows', next, s));
}

const nodeOf = (body: any, u: RefUse): any => body.nodes[Number(/^nodes\[(\d+)\]/.exec(u.path)![1])];
const sameNode = (server: any, node: any): any => (server?.nodes ?? []).find((n: any) => (node.id !== undefined ? n.id === node.id : n.name === node.name));

// The workflows that end up live, called ones first. What n8n checks decides: a call
// to a workflow that is not published yet. Other references only prefer an order, so
// they never make a circle, and one among workflows n8n runs needs no disabled call.
function orderOf(items: Map<string, Item>): Item[] {
  const ids = [...items.values()].filter(endsLive).map((i) => i.row.localId);
  const edges = ids.flatMap((from) => items.get(from)!.prepared.uses.map((u) => ({ from, to: u.localId, hard: u.blocksPublish && !!items.get(u.localId)?.publish })));
  let plan = publishOrder(ids, edges);
  const circleOf = new Map(plan.cycles.flatMap((c, n) => c.members.map((m): [string, number] => [m, n])));
  if (circleOf.size) plan = publishOrder(ids, edges.filter((e) => e.hard || !circleOf.has(e.from) || circleOf.get(e.from) !== circleOf.get(e.to)));
  for (const { members, closing } of plan.cycles) {
    for (const m of members) items.get(m)!.circle = members;
    for (const { from, to } of closing) items.get(from)!.cut.push(to);
  }
  return plan.order.map((localId) => items.get(localId)!);
}

// Why this ID must stay as it is: a workflow whose update failed runs on in its old
// version, and that one names it. Where n8n took an update without saying which version
// runs by now (`unsure`), in this run or in an earlier one, its copy is no guide to what
// the running version names: nothing is taken away.
export function stillNamedBy(run: ApplyRun, items: Map<string, Item>, id: string): string | undefined {
  const failed = [...items.values()].filter((i) => i.live && run.hasFailed(i.row));
  const unsure = failed.find((i) => i.unsure);
  if (unsure) return `workflow "${unsure.row.name}" failed and n8c cannot tell which of its versions n8n runs`;
  const user = failed.find((i) => JSON.stringify([i.server?.nodes, i.server?.settings]).includes(JSON.stringify(id)));
  return user && `workflow "${user.row.name}" failed and its live version still uses this one`;
}

// Keeps what is known of a workflow's last start (UNSTARTED): nothing once it is confirmed.
async function markStart(run: ApplyRun, i: Item, how: 'failed' | 'unclear' | undefined): Promise<void> {
  if (i.start === how) return;
  const { [i.row.localId]: _before, ...marks } = await run.ctx.getDefinitions(UNSTARTED);
  if (how !== undefined) marks[i.row.localId] = how;
  await run.saveDefinitions(UNSTARTED, marks);
  i.start = how;
}

// Remembers a description this n8n refused, and forgets it once n8n takes one.
async function markDescription(run: ApplyRun, localId: string, description: unknown): Promise<void> {
  const mark = run.n8n.descriptionRefused?.update && stripManagedMarker(description) !== '' ? descriptionMark(localId, description) : undefined;
  const { [localId]: before, ...marks } = await run.ctx.getDefinitions(REFUSED_DESCRIPTIONS);
  if (before === mark) return;
  if (mark !== undefined) marks[localId] = mark;
  await run.saveDefinitions(REFUSED_DESCRIPTIONS, marks);
}

// The same for a settings.timeSavedMode this n8n refused, where plan would list it again:
// "fixed" means the same as no value. `theirs`: what n8n stores, which an editor before
// 2.33 could write although the API refuses the key.
async function markSetting(run: ApplyRun, i: Item, value: unknown): Promise<void> {
  const localId = i.row.localId;
  const theirs = i.server?.settings?.timeSavedMode;
  const plain = (v: unknown) => (v === 'fixed' ? undefined : v);
  const mark = run.n8n.timeSavedModeRefused && value !== undefined && plain(value) !== plain(theirs) ? settingMark(localId, value) : undefined;
  // The client warns about every value it drops but the default, which n8n keeps here.
  if (mark !== undefined && value === 'fixed') console.error(`  ⚠ workflow "${i.row.name}" keeps settings.timeSavedMode "${theirs}" on n8n: this n8n refuses the setting through its API (n8n takes it from 2.33 on), so n8c cannot set it to "fixed". \`n8c plan\` does not list it as a change again.`);
  const { [localId]: before, ...marks } = await run.ctx.getDefinitions(REFUSED_SETTINGS);
  if (before === mark) return;
  if (mark !== undefined) marks[localId] = mark;
  await run.saveDefinitions(REFUSED_SETTINGS, marks);
}

// 4. Archived, not deleted, where n8n can (from 2.15): an archived workflow can be
// brought back. One that is archived already is deleted for good.
export async function deleteWorkflows(run: ApplyRun, rows: Resource[], items: Map<string, Item>, listed: Map<string, any>): Promise<void> {
  for (const row of rows) {
    await run.attempt(row, async () => {
      // A workflow without an ID here has the one the plan read off n8n: it was made in
      // the n8n UI, or an earlier delete archived it and dropped its ID.
      const id = run.mapping.workflows[row.localId] ?? row.serverId;
      if (id !== undefined) {
        const user = stillNamedBy(run, items, String(id));
        if (user) throw new Error(`not deleted, because ${user}`);
        await gone(async () => {
          // n8n 2.49+ refuses to delete a published workflow, and does not finish
          // unpublishing it before it answers.
          if (isPublished(listed.get(String(id)) ?? {})) await run.change(row, 'workflows', String(id), () => run.n8n.deactivateWorkflow(String(id)));
          await run.change(row, 'workflows', String(id), () =>
            run.patiently(() => (row.archived ? run.n8n.deleteWorkflow(String(id)) : run.n8n.archiveWorkflow(String(id))), (e) => e?.status === 409).then(() => undefined));
        });
      }
      await run.removed(row);
    });
  }
}

// What is no longer on n8n needs no deleting. Only the status says so: the message also
// carries the request path and n8n's answer.
export async function gone(remove: () => Promise<unknown>): Promise<void> {
  try { await remove(); }
  catch (e: any) { if (e?.status !== 404) throw e; }
}
