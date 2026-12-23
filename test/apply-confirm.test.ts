import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { State } from '../src/engine/state.ts';
import { registerSecret } from '../src/mask.ts';
import { refreshedServerFacts } from '../src/engine/verify.ts';
import type { FakeN8nVersion } from './helpers/fake-n8n.ts';
import { apply, call, changes, deploy, environment, failOn, onError, onN8n, plan, project, ref, set, start, wf, writes, type Env } from './helpers/apply-harness.ts';
import { node, workspace, type Workspace } from './helpers/workspace.ts';

// n8n 2.40+ answers a publish before it has started the triggers. Where it reports how
// that went (3.7+), apply waits for the report; elsewhere the CLI names what it could
// not confirm.

const errorsOf = (s: State) => Object.fromEntries(s.applied!.failed.map((f) => [f.localId, f.error]));
const AGAIN = 'Fix the cause, then run `n8c plan` and `n8c apply` again: the plan lists this workflow until n8n confirms that it runs.';
const RETRY = 'Run `n8c plan` and `n8c apply` again: the plan lists this workflow until n8n confirms that it runs.';
const marks = async (e: Env): Promise<Record<string, unknown>> => e.store.getDefinitions(e.name, 'unstartedWorkflows');
const rowOf = (s: State, localId: string) => s.resources.find((r) => r.localId === localId)!;
const telegram = { id: 't1', name: 'Telegram', type: 'n8n-nodes-base.telegramTrigger', typeVersion: 1, position: [0, 0], parameters: {} };
const isStatus = (c: { path: string }) => c.path.endsWith('/publication-status');
const asked = (e: Env, from = 0): number => e.fake.calls.slice(from).filter(isStatus).length;

async function on(version: FakeN8nVersion, run: (p: ReturnType<typeof project>, e: Env) => Promise<void>): Promise<void> {
  const p = project();
  try { await run(p, environment(version)); } finally { p.done(); }
}
// An apply that keeps its pauses, and the rows it could not confirm.
async function watched(root: string, e: Env, state: State): Promise<{ done: State; waits: number[]; unconfirmed: string[] }> {
  const waits: number[] = [];
  const unconfirmed: string[] = [];
  const done = await apply(root, e, state, { wait: async (ms) => { waits.push(ms); }, onUnconfirmed: (r) => { unconfirmed.push(r.name); } });
  return { done, waits, unconfirmed };
}

test('a new workflow is done once n8n reports that its triggers run', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [telegram]));
  p.workflow('i-draft', wf('Draft', [start], { active: false }));
  const state = await plan(p.root, e);
  e.fake.nextPublications('A', { polls: 6 });
  const { done, waits, unconfirmed } = await watched(p.root, e, state);
  assert.deepEqual(done.applied, { at: done.applied!.at, ok: ['i-draft', 'a'], failed: [] });
  assert.deepEqual(waits, [250, 500, 1000, 2000, 2000, 2000]);
  assert.equal(asked(e), 7, 'the draft is not asked about');
  assert.deepEqual(unconfirmed, []);
}));

test('a new workflow whose trigger does not start fails with n8n\'s words, and what calls it is not published', () => on('3.8', async (p, e) => {
  registerSecret({ token: 'sekret-bot-token' });
  p.workflow('a', wf('A', [telegram]));
  p.workflow('b', wf('B', [start, call('a')]));
  const state = await plan(p.root, e);
  e.fake.nextPublications('A', { status: 'failed', message: 'Unauthorized: sekret-bot-token' });
  const done = await apply(p.root, e, state);
  assert.deepEqual(done.applied!.ok, []);
  assert.deepEqual(errorsOf(done), {
    a: `n8n did not start the triggers of this workflow (Unauthorized: ***). Not started: "Telegram". n8n lists the workflow as published although none of its triggers runs. ${AGAIN}`,
    b: 'not published, because workflow "A" failed',
  });
  assert.doesNotMatch(e.saved! + JSON.stringify(done), /sekret/);
  assert.ok(!done.resources.some((r) => r.appliedAt));
  assert.equal(onN8n(e, 'B').activeVersionId, null);
  // n8n lists A as published and its copy is the files', so only what n8c remembers
  // puts it on a new plan.
  assert.deepEqual(await marks(e), { a: 'failed' });
  const fresh = await plan(p.root, e);
  assert.deepEqual(changes(fresh), ['workflows:a:update', 'workflows:b:update']);
  assert.deepEqual([rowOf(fresh, 'a').fields, rowOf(fresh, 'a').nodes, rowOf(fresh, 'a').setActive], [['triggers not started'], [], undefined]);

  // Sent again as it is, which makes n8n start the triggers again, and asked about again.
  const from = e.fake.calls.length;
  const next = await apply(p.root, e, fresh);
  assert.deepEqual([next.applied!.failed, next.applied!.ok], [[], ['a', 'b']]);
  assert.deepEqual(writes(e, from), ['PUT B', 'PUT A', 'POST B/publish']);
  assert.equal(asked(e, from), 4);
  assert.deepEqual(await marks(e), {});
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('the plan that failed can be applied again as well', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [telegram]));
  const state = await plan(p.root, e);
  e.fake.nextPublications('A', { status: 'failed' });
  const done = await apply(p.root, e, state);
  const from = e.fake.calls.length;
  assert.deepEqual((await apply(p.root, e, done)).applied!.ok, ['a']);
  assert.deepEqual(writes(e, from), ['PUT A']);
  assert.deepEqual(await marks(e), {});
}));

// The usual cause is a credential, which is in the files: the saved plan is refused for
// that, and the new one has to bring the workflow along.
test('a credential corrected after a failed start: the new plan lists the workflow too, and apply confirms it', () => on('3.8', async (p, e) => {
  const bot = (value: string) => ({ name: 'Bot', type: 'httpHeaderAuth', data: { name: 'Authorization', value } });
  p.credential('c-bot', bot('wrong'));
  p.workflow('a', wf('A', [{ ...telegram, credentials: { httpHeaderAuth: { id: 'c-bot', name: 'Bot' } } }]));
  e.fake.nextPublications('A', { status: 'failed', message: 'Unauthorized' });
  assert.deepEqual(Object.keys(errorsOf(await apply(p.root, e, await plan(p.root, e)))), ['a']);
  p.credential('c-bot', bot('right'));
  const fresh = await plan(p.root, e);
  assert.deepEqual(changes(fresh), ['credentials:c-bot:update', 'workflows:a:update']);
  const from = e.fake.calls.length;
  assert.deepEqual((await apply(p.root, e, fresh)).applied!.failed, []);
  assert.deepEqual(writes(e, from), ['PATCH Bot', 'PUT A']);
  assert.equal(asked(e, from), 2);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('what n8c remembers of a failed start goes when the workflow is not to run any more, and is no change by itself then', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [telegram]));
  e.fake.nextPublications('A', { status: 'failed' });
  await apply(p.root, e, await plan(p.root, e));
  p.workflow('a', wf('A', [telegram], { active: false }));
  const off = await plan(p.root, e);
  assert.deepEqual([changes(off), rowOf(off, 'a').fields, rowOf(off, 'a').setActive], [['workflows:a:update'], undefined, false]);
  assert.deepEqual((await apply(p.root, e, off)).applied!.failed, []);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('an update of a live workflow that does not start fails, again on the next apply, until it starts', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [telegram]));
  await deploy(p.root, e);
  p.workflow('a', wf('A', [telegram, set('More')]));
  p.workflow('b', wf('B', [start, call('a')]));
  const state = await plan(p.root, e);
  e.fake.nextPublications('A', { status: 'failed', message: 'no' }, { status: 'failed', message: 'still no' });
  const first = await apply(p.root, e, state);
  assert.match(errorsOf(first).a, /^n8n did not start the triggers of this workflow \(no\)\. Not started: "Telegram"\./);
  assert.equal(errorsOf(first).b, 'not published, because workflow "A" failed');
  const second = await apply(p.root, e, first);
  assert.match(errorsOf(second).a, /\(still no\)/);
  const from = e.fake.calls.length;
  const third = await apply(p.root, e, second);
  assert.deepEqual(third.applied!.failed, []);
  assert.deepEqual(writes(e, from), ['PUT B', 'PUT A', 'POST B/publish']);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('a workflow with some triggers running names only the others', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [start, telegram]));
  const state = await plan(p.root, e);
  e.fake.nextPublications('A', { status: 'partial', failed: ['Telegram'], message: 'no' });
  assert.equal(errorsOf(await apply(p.root, e, state)).a,
    `n8n did not start all triggers of this workflow (Some triggers failed to activate: "Telegram": no). Not started: "Telegram". n8n lists the workflow as published although only some of its triggers run. ${AGAIN}`);
}));

test('a workflow that n8n then reports as not published fails', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [start]));
  const state = await plan(p.root, e);
  e.fake.nextPublications('A', { status: 'not_published' });
  assert.equal(errorsOf(await apply(p.root, e, state)).a,
    'n8n took the publish and now reports this workflow as not published, so none of its triggers runs. Run `n8c plan` and `n8c apply` again.');
}));

test('a workflow whose triggers are not started after 120 seconds of pauses fails', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [start]));
  const state = await plan(p.root, e);
  e.fake.nextPublications('A', { status: 'in_progress' });
  const { done, waits } = await watched(p.root, e, state);
  assert.equal(errorsOf(done).a, `n8n had not finished starting the triggers of this workflow after 120 s, so n8c cannot tell whether it runs. ${RETRY}`);
  assert.deepEqual(await marks(e), { a: 'unclear' });
  assert.equal(waits.reduce((a, b) => a + b, 0), 120_000);
  assert.deepEqual(waits.slice(0, 6), [250, 500, 1000, 2000, 2000, 2000]);
  assert.ok(Math.max(...waits) === 2000);
}));

test('a status that still describes the version before is waited out, however that one ended', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [start]));
  await deploy(p.root, e);
  for (const [text, end] of [['One', { status: 'failed' }], ['Two', {}]] as const) {
    p.workflow('a', wf('A', [start, set(text)]));
    const state = await plan(p.root, e);
    e.fake.nextPublications('A', { ...end, previous: 3, polls: 0 });
    const { done, waits } = await watched(p.root, e, state);
    assert.deepEqual(waits, [250, 500, 1000]);
    assert.deepEqual(Object.keys(errorsOf(done)), text === 'One' ? ['a'] : []);
  }
}));

test('a trigger that n8c does not know by name is told by its ID, and n8n\'s silence about the reason is no reason', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [start]));
  const state = await plan(p.root, e);
  const status = { status: 'failed', liveVersionId: null, errorMessage: null, triggers: [{ nodeId: 'x9', status: 'failed', errorMessage: 'why' }, { nodeId: 'x8', status: 'failed' }] };
  const answer = (triggers: unknown) => {
    e.ctx.n8n.publicationStatus = async () => ({ ...status, triggers, versionId: onN8n(e, 'A').versionId });
    return apply(p.root, e, structuredClone(state), {});
  };
  assert.match(errorsOf(await answer(status.triggers)).a, /^n8n did not start the triggers of this workflow \(why\)\. Not started: "x9", "x8"\. n8n lists/);
}));

test('a failure that says nothing more is still a failure', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [start]));
  const state = await plan(p.root, e);
  e.ctx.n8n.publicationStatus = async () => ({ status: 'failed', versionId: onN8n(e, 'A').versionId });
  assert.match(errorsOf(await apply(p.root, e, state)).a, /^n8n did not start the triggers of this workflow\. n8n lists/);
}));

// ---- circles and error workflows ---------------------------------------------------

function circle(p: ReturnType<typeof project>): void {
  p.workflow('a', wf('A', [start, call('b')]));
  p.workflow('b', wf('B', [start, call('a')]));
  p.workflow('outside', wf('Outside', [start, call('a')]));
}

test('in a circle every publish and the completing update are confirmed', () => on('3.8', async (p, e) => {
  circle(p);
  const { done } = await watched(p.root, e, await plan(p.root, e));
  assert.deepEqual(done.applied!.failed, []);
  const name = (path: string) => e.fake.workflows.get(path.split('/')[4])!.name;
  const seen = e.fake.calls.filter((c) => isStatus(c) || (c.method !== 'GET' && !c.path.endsWith('/workflows'))).map((c) => `${isStatus(c) ? 'status' : c.method} ${name(c.path)}`);
  assert.deepEqual(seen, [
    'PUT A', 'PUT B', 'PUT Outside',
    'POST A', 'status A', 'status A', 'POST B', 'status B', 'status B',
    'PUT A', 'status A', 'status A', 'POST Outside', 'status Outside', 'status Outside',
  ]);
}));

test('in a circle a publication that fails is told on its row, and the next run completes it', () => on('3.8', async (p, e) => {
  circle(p);
  let state = await plan(p.root, e);
  e.fake.nextPublications('A', { status: 'failed', message: 'first' }, {}, { status: 'failed', message: 'third' });
  // A's publish, with its call to B disabled.
  state = await apply(p.root, e, state);
  assert.match(errorsOf(state).a, /^n8n did not start the triggers of this workflow \(first\).* Until then n8n has it with its call to "B" disabled\.$/);
  assert.deepEqual([errorsOf(state).b, errorsOf(state).outside], ['not published, because workflow "A" failed', 'not published, because workflow "A" failed']);
  // A is published as far as n8n lists it, so B goes out once A is there again.
  state = await apply(p.root, e, state);
  assert.deepEqual(state.applied!.failed, []);
  assert.ok(!onN8n(e, 'A').nodes.some((n: any) => n.disabled));

  // The completing update fails: it is A's, and what is on n8n has no disabled call.
  const f = environment('3.8', { name: 'other' });
  state = await plan(p.root, f);
  f.fake.nextPublications('A', {}, { status: 'failed', message: 'second' });
  state = await apply(p.root, f, state);
  assert.deepEqual(state.applied!.ok, ['b']);
  assert.match(errorsOf(state).a, /^n8n did not start the triggers of this workflow \(second\)/);
  assert.doesNotMatch(errorsOf(state).a, /disabled/);
  assert.equal(errorsOf(state).outside, 'not published, because workflow "A" failed');
  assert.deepEqual((await apply(p.root, f, state)).applied!.failed, []);
  assert.deepEqual(changes(await plan(p.root, f)), []);
}));

test('an error workflow that does not start is not named, and what waits for it says so', () => on('3.8', async (p, e) => {
  p.workflow('h-errors', wf('Errors', [onError]));
  p.workflow('i-draft', wf('Draft', [start], { active: false, settings: { errorWorkflow: ref('h-errors') } }));
  const state = await plan(p.root, e);
  e.fake.nextPublications('Errors', { status: 'failed' });
  const from = e.fake.calls.length;
  const done = await apply(p.root, e, state);
  assert.equal(errorsOf(done)['i-draft'], 'was saved without its error workflow "Errors", because workflow "Errors" failed — run `n8c apply` again to finish');
  const next = await apply(p.root, e, done);
  assert.deepEqual(next.applied!.failed, []);
  const drafts = new Set(e.fake.calls.slice(from).filter(isStatus).map((c) => c.path.split('/')[4]));
  assert.ok(!drafts.has(onN8n(e, 'Draft').id), 'completing a draft publishes nothing');
}));

// ---- the status cannot be read -----------------------------------------------------

for (const [how, said] of [[{ status: 500, body: { message: 'boom' } }, /-> 500 .*boom/], ['lost-before', /fetch failed/]] as const) {
  test(`a status that cannot be read (${typeof how === 'string' ? how : how.status}) is asked for again, and a row without one is not done`, () => on('3.8', async (p, e) => {
    p.workflow('a', wf('A', [start]));
    p.workflow('b', wf('B', [start]));
    const state = await plan(p.root, e);
    // Twice for A, which is then read; then for good.
    e.fake.fail({ method: 'GET', path: /publication-status$/ }, how, 2);
    const one = await watched(p.root, e, structuredClone(state));
    assert.deepEqual([one.done.applied!.failed, one.waits.slice(0, 3)], [[], [250, 500, 250]]);
    p.workflow('a', wf('A', [start, set('More')]));
    const later = await plan(p.root, e);
    e.fake.fail({ method: 'GET', path: /publication-status$/ }, how, 5);
    const { done, waits, unconfirmed } = await watched(p.root, e, later);
    assert.deepEqual([done.applied!.ok, waits, unconfirmed], [[], [250, 500, 1000, 2000], []]);
    assert.match(errorsOf(done).a, said);
    assert.ok(errorsOf(done).a.startsWith('n8n lists this workflow as published, and n8c could not read whether its triggers run: ') && errorsOf(done).a.endsWith(`. ${RETRY}`), errorsOf(done).a);
    assert.deepEqual((await apply(p.root, e, done)).applied!.failed, []);
  }));
}

test('a workflow deleted right after its publish fails, and the other ones are still confirmed', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [start]));
  p.workflow('b', wf('B', [start]));
  const state = await plan(p.root, e);
  const send = e.ctx.n8n.activateWorkflow.bind(e.ctx.n8n);
  e.ctx.n8n.activateWorkflow = async (id: string) => {
    const answer = await send(id);
    if (answer.name === 'A') e.fake.workflows.delete(id);
    return answer;
  };
  const { done, unconfirmed } = await watched(p.root, e, state);
  assert.match(errorsOf(done).a, /^this workflow was sent, and is not on n8n any more \(.*does not exist.*\) — run `n8c plan` again$/);
  assert.deepEqual([done.applied!.ok, unconfirmed, asked(e)], [['b'], [], 3]);
}));

// An update that n8n is still busy with may leave the version before running, and n8n's
// copy does not say which one runs. So nothing is taken away until n8n has said, in this
// run or in a later one.
test('while n8n has not said which version of a workflow runs, nothing is unpublished or deleted, in this run and the next', () => on('3.8', async (p, e) => {
  p.credential('c-old', { name: 'Old key', type: 'httpHeaderAuth', data: { name: 'Authorization', value: 'x' } });
  p.workflow('a', wf('A', [start, call('b-old'), set('Use', {}, { credentials: { httpHeaderAuth: { id: 'c-old', name: 'Old key' } } })]));
  p.workflow('b-old', wf('Old', [start]));
  p.workflow('c-off', wf('Off', [start]));
  await deploy(p.root, e);
  p.workflow('a', wf('A', [start]));
  p.workflow('c-off', wf('Off', [start], { active: false }));
  p.remove('workflows', 'b-old');
  p.remove('credentials', 'c-old');
  const state = await plan(p.root, e, { destroy: true });
  e.fake.nextPublications('A', { status: 'in_progress' }, { status: 'in_progress' });
  const why = 'workflow "A" failed and n8c cannot tell which of its versions n8n runs';
  const held = { 'b-old': `not deleted, because ${why}`, 'c-old': `not deleted, because ${why}`, 'c-off': `not unpublished, because ${why}` };
  const first = await apply(p.root, e, state);
  assert.deepEqual({ ...errorsOf(first), a: undefined }, { ...held, a: undefined });
  assert.deepEqual(await marks(e), { a: 'unclear' });

  // Again, by another process: n8n's copy of A is the new one by now, and names nothing.
  const from = e.fake.calls.length;
  const second = await apply(p.root, e, first);
  assert.deepEqual({ ...errorsOf(second), a: undefined }, { ...held, a: undefined });
  assert.deepEqual(writes(e, from), ['PUT A']);

  // A new plan, and an update that n8n refuses: still nothing is known.
  const fresh = await plan(p.root, e, { destroy: true });
  assert.deepEqual(rowOf(fresh, 'a').fields, ['start of triggers not confirmed']);
  failOn(e, 'PUT A', { status: 500, body: { message: 'boom' } });
  assert.deepEqual({ ...errorsOf(await apply(p.root, e, fresh)), a: undefined }, { ...held, a: undefined });

  // n8n reports that the new version runs: the old one does not, so what it used can go.
  const last = await apply(p.root, e, await plan(p.root, e, { destroy: true }));
  assert.deepEqual(last.applied!.failed, []);
  assert.deepEqual(await marks(e), {});
  assert.equal(onN8n(e, 'Off').activeVersionId, null);
}));

// A start that n8n reported as failed leaves nothing running, so what the version before
// used can go.
test('a start that failed holds back only what n8n\'s copy names', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [start, call('b-old')]));
  p.workflow('b-old', wf('Old', [start]));
  p.workflow('z-gone', wf('Gone', [start]));
  await deploy(p.root, e);
  p.workflow('a', wf('A', [start, set('More')]));
  p.remove('workflows', 'b-old');
  p.remove('workflows', 'z-gone');
  e.fake.nextPublications('A', { status: 'failed' });
  const done = await apply(p.root, e, await plan(p.root, e, { destroy: true }));
  assert.deepEqual(Object.keys(errorsOf(done)), ['a']);
}));

// ---- n8n ends otherwise than n8c asked ---------------------------------------------------

// n8n unpublishes a workflow whose start it gives up on (and before 2.40, one whose update
// it refuses). The files still want it to run.
test('a live workflow that n8n lists as unpublished when its plan is applied again is published again, not saved as a draft', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [start]));
  await deploy(p.root, e);
  p.workflow('a', wf('A', [start, set('More')]));
  const state = await plan(p.root, e);
  assert.equal(rowOf(state, 'a').setActive, undefined);
  e.fake.nextPublications('A', { status: 'not_published' });
  const first = await apply(p.root, e, state);
  assert.match(errorsOf(first).a, /now reports this workflow as not published/);
  onN8n(e, 'A').activeVersionId = null;
  first.serverFacts = (await refreshedServerFacts(e.ctx))!; // as the CLI does at the end of an apply
  const from = e.fake.calls.length;
  const second = await apply(p.root, e, first);
  assert.deepEqual(second.applied!.failed, []);
  assert.deepEqual(writes(e, from), ['PUT A', 'POST A/publish']);
  assert.notEqual(onN8n(e, 'A').activeVersionId, null);
}));

test('a workflow of which another version went live meanwhile fails after ten seconds, and says so', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [start]));
  await deploy(p.root, e);
  p.workflow('a', wf('A', [start, set('More')]));
  const state = await plan(p.root, e);
  e.ctx.n8n.publicationStatus = async () => ({ status: 'published', versionId: 'someone-elses', liveVersionId: 'someone-elses', pendingVersionId: null, errorMessage: null, triggers: [] });
  const { done, waits } = await watched(p.root, e, state);
  assert.equal(errorsOf(done).a, 'n8n reports on another version of this workflow than the one n8c sent: someone may have saved or published it in the meantime. Run `n8c plan` again.');
  assert.deepEqual(waits, [250, 500, 1000, 2000, 2000, 2000, 2000, 2000]);
  assert.deepEqual(await marks(e), { a: 'unclear' });
}));

// ---- an API key that may not read the status -----------------------------------------

test('a key that may not read the status: rows are done, asked once, and told as unconfirmed', () => on('3.8', async (p, e) => {
  p.workflow('a', wf('A', [start]));
  p.workflow('b', wf('B', [start]));
  const state = await plan(p.root, e);
  e.fake.fail({ method: 'GET', path: /publication-status$/ }, { status: 403, body: { message: 'Forbidden' } }, 9);
  const { done, waits, unconfirmed } = await watched(p.root, e, state);
  assert.deepEqual([done.applied!.failed, waits, unconfirmed, asked(e)], [[], [], ['A', 'B'], 1]);
  assert.match(e.ctx.n8n.statusRefused!, /-> 403 .*Forbidden/);
}));

// ---- n8n without the status ----------------------------------------------------------

for (const version of ['2.14', '2.22', '2.49', '3.3'] as const) {
  test(`n8n ${version}: rows are done without a status, which is asked for once, and are told as unconfirmed`, () => on(version, async (p, e) => {
    p.workflow('x', wf('X', [start]));
    p.workflow('y', wf('Y', [start]));
    p.workflow('i-draft', wf('Draft', [start], { active: false }));
    await deploy(p.root, e);
    p.workflow('x', wf('X', [start, set('More')]));
    p.workflow('i-draft', wf('Draft', [start, set('More')], { active: false }));
    p.workflow('z', wf('Z', [start]));
    const state = await plan(p.root, e);
    e.ctx = { ...e.ctx, n8n: environment(version, { name: 'default' }).ctx.n8n };
    e.ctx.n8n.fetchImpl = e.server; // a new client, as another process has
    const from = e.fake.calls.length;
    const { done, waits, unconfirmed } = await watched(p.root, e, state);
    assert.deepEqual(done.applied!.failed, []);
    assert.deepEqual(waits, []);
    assert.equal(asked(e, from), 1);
    assert.deepEqual(unconfirmed.sort(), ['X', 'Z']);
    assert.doesNotMatch(e.saved!, /unconfirmed/);
  }));
}

// ---- the CLI -------------------------------------------------------------------------

const workflow = (w: Workspace, id: string, name: string, extra: any = {}): void => {
  w.write(`n8c/workflows/${id}/metadata.json`, JSON.stringify({ name }));
  w.write(`n8c/workflows/${id}/apply.ts`, `export default ${JSON.stringify(wf(name, [start, ...(extra.nodes ?? [])], { active: extra.active ?? true }))};\n`);
};
const stderr = (): string[] => (console.error as any).mock.calls.map((c: any) => c.arguments.join(' '));
const specs = (w: Workspace): number => w.n8n.default.calls.filter((c) => c.path === '/api/v1/openapi.yml').length;

test('the CLI: a workflow that does not start is a failed row and exit code 1', async (t) => {
  const w = await workspace(t, {}, { default: '3.8' });
  workflow(w, 'a', 'A');
  workflow(w, 'b', 'B');
  w.n8n.default.nextPublications('A', { status: 'failed', message: 'Bad token', polls: 0 });
  w.n8n.default.nextPublications('B', { polls: 0 });
  const said = await w.cli('apply', '--force');
  assert.match(said, /✗ workflow A — n8n did not start the triggers of this workflow \(Bad token\)\. Not started: "Start"/);
  assert.match(await w.cli('plan'), /A {2}\(triggers not started\)/);
  assert.match(said, /Apply complete: 1 applied, 1 failed\./);
  assert.equal(process.exitCode, 1);
  assert.equal(specs(w), 0, 'all is known, so nothing is asked');
});

for (const [version, stated] of [['2.49', '2.49.0'], ['3.3', '3.3.0']] as const) {
  test(`the CLI: n8n ${version} cannot confirm, so one line names what was published or updated while live`, async (t) => {
    const w = await workspace(t, { n8nVersion: version[0] }, { default: version });
    workflow(w, 'a', 'A');
    workflow(w, 'b', 'B');
    workflow(w, 'd', 'Draft', { active: false });
    const line = (names: string) => `  ⚠ n8n ${stated} does not report through its API whether triggers started (n8n 3.7 and later do), and by default it starts them after it has answered. n8c could not confirm that these workflows run: ${names}. Check them in n8n.`;
    const first = (await w.cli('apply', '--force')).split('\n');
    assert.equal(first.at(-1), 'Apply complete: 3 applied, 0 failed.');
    assert.equal(first.at(-2), line('"A", "B"'));
    assert.ok(stderr().includes(line('"A", "B"')), 'on stderr');

    workflow(w, 'b', 'B', { nodes: [node('More')] });
    workflow(w, 'd', 'Draft', { active: false, nodes: [node('More')] });
    assert.equal((await w.cli('apply', '--force')).split('\n').at(-2), line('"B"'));

    // Nothing that n8n runs: nothing to report, so the version is not read.
    const before = specs(w);
    workflow(w, 'd', 'Draft', { active: false });
    assert.doesNotMatch(await w.cli('apply', '--force'), /⚠/);
    assert.equal(specs(w), before);
    assert.equal(before, 2);
  });
}

for (const version of ['2.14', '2.22'] as const) {
  test(`the CLI: n8n ${version} does not state its version, so nothing is said`, async (t) => {
    const w = await workspace(t, { n8nVersion: '2' }, { default: version });
    workflow(w, 'a', 'A');
    const said = await w.cli('apply', '--force');
    assert.match(said, /Apply complete: 1 applied, 0 failed\./);
    assert.doesNotMatch(said, /⚠/);
    assert.equal(specs(w), 1);
  });
}

// n8n 3.7 and later has the status. Where it answers 404 all the same, background publishing
// is turned off there, and a publish that fails is refused.
test('the CLI: only n8n 2.40 to 3.6 is told about; before and after, n8n checks a publish itself when it has no status', async (t) => {
  const w = await workspace(t, { n8nVersion: '2' }, { default: '2.49' });
  for (const [n, version, told] of [[1, '2.39.9', false], [2, '2.40.0', true], [3, '3.6.4', true], [4, '3.7.0', false], [5, '10.1.0', false]] as const) {
    workflow(w, 'a', 'A', { nodes: [node(`Node ${n}`)] });
    w.n8n.default.fail({ method: 'GET', path: /openapi\.yml$/ }, { status: 200, body: `info:\n  x-n8n-version: ${version}\npaths:\n` });
    assert.equal((await w.cli('apply', '--force')).includes(`⚠ n8n ${version} does not report`), told, version);
  }
});

test('the CLI: a key that may not read the status of an n8n that has one is told with n8n\'s refusal', async (t) => {
  const w = await workspace(t, {}, { default: '3.8' });
  workflow(w, 'a', 'A');
  w.n8n.default.fail({ method: 'GET', path: /publication-status$/ }, { status: 403, body: { message: 'Forbidden' } }, 9);
  const said = (await w.cli('apply', '--force')).split('\n');
  assert.equal(said.at(-1), 'Apply complete: 1 applied, 0 failed.');
  assert.match(said.at(-2)!, /^  ⚠ n8n refused to tell this API key whether triggers started \(.*-> 403 .*Forbidden.*\), so n8c could not confirm that these workflows run: "A"\. Check them in n8n, or give the key the scope workflow:read\.$/);
});

test('the CLI: restore --apply tells what it could not confirm as well', async (t) => {
  const w = await workspace(t);
  workflow(w, 'a', 'A');
  await w.cli('apply', '--force', '-m', 'first');
  const [first] = await w.store('default', (s) => s.listVersions('workflows'));
  workflow(w, 'a', 'A', { nodes: [node('More')] });
  await w.cli('apply', '--force', '-m', 'second');
  assert.match(await w.cli('restore', first.versionId, '--apply', '--force'), /n8c could not confirm that these workflows run: "A"\. Check them in n8n\.\nApply complete/);
});
