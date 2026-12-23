import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { State } from '../src/engine/state.ts';
import { verifyBeforeApply } from '../src/engine/verify.ts';
import type { N8nVersion } from '../src/n8n/index.ts';
import type { FakeN8nVersion } from './helpers/fake-n8n.ts';
import { apply, call, changes, connect, copy, deploy, endState, environment, failOn, idOf, onError, plan, project, ref, savedState, set, start, stopped, wf, type Env, type Stop } from './helpers/apply-harness.ts';

// An apply that is stopped anywhere and run again ends as one that was never stopped:
// the same on n8n and in the store, with nothing made twice.

const CLIENTS: [FakeN8nVersion, N8nVersion][] = [['2.14', '2'], ['2.22', '2'], ['2.49', '2'], ['2.49', '3'], ['3.3', '3'], ['3.8', '3']];
const cred = (name: string, value: string) => ({ name, type: 'httpHeaderAuth', data: { name: 'X-Api-Key', value } });
const using = (id: string, extra: any = {}) => set(`Use ${id}`, {}, { credentials: { httpHeaderAuth: { id, name: id } }, ...extra });

// Said once per run by the descriptions of old n8n versions; thousands of runs here.
async function muted(fn: () => Promise<void>): Promise<void> {
  const error = console.error;
  console.error = () => {};
  try { await fn(); } finally { console.error = error; }
}

// An empty instance: credentials, prompts, a chain, a circle of two and one of three, a
// workflow that calls itself, one that is its own error handler, and one left inactive.
function emptyInstance(p: ReturnType<typeof project>): void {
  p.credential('api', cred('Api', 'token-one'));
  p.credential('db', cred('Db', 'token-two'));
  p.prompt('hello', { key: 'hello', content: 'Hi' });
  p.content('faq', { key: 'faq', content: `Ask ${ref('b-sub')}` });
  p.workflow('a-main', wf('Main', [start, using('api'), call('b-sub'), call('p-one')], { description: 'The entry', settings: { errorWorkflow: ref('h-errors') } }));
  p.workflow('b-sub', wf('Sub', [start, using('db')], { staticData: { cursor: 7 } }));
  p.workflow('h-errors', wf('Errors', [onError], { settings: { errorWorkflow: ref('h-errors') } }));
  p.workflow('i-draft', wf('Draft', [call('a-main')], { active: false, staticData: { cursor: 8 } }));
  p.workflow('p-one', wf('One', [start, call('p-two')]));
  p.workflow('p-two', wf('Two', [start, call('p-one')]));
  p.workflow('s-loop', wf('Loop', [start, call('s-loop')]));
  p.workflow('x', wf('X', [start, call('y')]));
  p.workflow('y', wf('Y', [start, call('z')]));
  p.workflow('z', wf('Z', [start, call('x')]));
}

// What runs here before the plan of the mixed instance…
function before(p: ReturnType<typeof project>): void {
  p.credential('api', cred('Api', 'token-one'));
  p.credential('old', cred('Old', 'token-old'));
  p.prompt('hello', { key: 'hello', content: 'Hi' });
  p.prompt('bye', { key: 'bye', content: 'Bye' });
  p.workflow('a-main', wf('Main', [start, using('old'), call('c-gone')], { description: 'Before' }));
  p.workflow('b-sub', wf('Sub', [start]));
  p.workflow('c-gone', wf('Gone', [start]));
  p.workflow('h-errors', wf('Errors', [onError]));
  p.workflow('n-none', wf('None', [start]));
  p.workflow('u-stop', wf('Stop', [start, set('Work')]));
}
// …and what the plan changes: updates, creates, an unpublish, deletes, a circle, a
// workflow that calls itself, a new error handler, a live caller of a new workflow.
function after(p: ReturnType<typeof project>): void {
  p.credential('api', cred('Api 2', 'token-three'));
  p.credential('new', cred('New', 'token-four'));
  p.remove('credentials', 'old');
  p.prompt('hello', { key: 'hello', content: 'Hello' });
  p.remove('prompts', 'bye');
  p.content('faq', { key: 'faq', content: `Ask ${ref('d-new')}` });
  p.workflow('a-main', wf('Main', [start, using('new'), call('b-sub'), call('d-new')], { description: 'After', settings: { errorWorkflow: ref('e-handler') } }));
  p.workflow('b-sub', wf('Sub', [start, using('api'), call('p-one')]));
  p.remove('workflows', 'c-gone');
  p.workflow('d-new', wf('New', [start]));
  p.workflow('e-handler', wf('Handler', [onError, call('b-sub')]));
  p.workflow('p-one', wf('One', [start, call('p-two')]));
  p.workflow('p-two', wf('Two', [start, call('p-one')], { settings: { errorWorkflow: ref('h-errors') } }));
  p.workflow('s-loop', wf('Loop', [start, call('s-loop')]));
  p.workflow('u-stop', wf('Stop', [start, set('Less')], { active: false }));
}

// Every way to stop, at every call and every state write of the run, each gone on with
// by running the saved plan once more.
async function everyStop(p: ReturnType<typeof project>, e: Env, version: FakeN8nVersion, state: State, atLeast = 25): Promise<void> {
  const run = (c: Env, stop: Stop) => stopped(p.root, c, structuredClone(state), stop);
  const one = copy(e, version);
  const calls = (await run(one, { what: 'call', how: 'dies before', n: Infinity })).seen;
  assert.deepEqual(savedState(one).applied!.failed, []);
  const whole = await endState(one);
  const writes = (await run(copy(e, version), { what: 'state', how: 'dies before', n: Infinity })).seen;
  assert.ok(calls > atLeast && writes > atLeast, `${calls} calls, ${writes} state writes`);
  for (const [what, how, count] of [
    ['call', 'dies before', calls], ['call', 'dies after', calls], ['call', 'lost before', calls], ['call', 'lost after', calls],
    ['state', 'dies before', writes], ['state', 'dies after', writes],
  ] as const) {
    for (let n = 0; n < count; n++) {
      const c = copy(e, version);
      const label = `${what} ${n} of ${count}, ${how}`;
      assert.ok((await run(c, { what, how, n })).reached, label);
      const last = savedState(c);
      const finished = last.applied && !last.release && last.resources.every((r) => r.action === 'noop' || r.appliedAt);
      const done = finished ? last : await apply(p.root, c, last, { message: 'release' });
      assert.deepEqual(done.applied!.failed, [], label);
      assert.deepEqual(await endState(c), whole, label);
      assert.deepEqual(changes(await plan(p.root, c)), [], `${label}: the next plan`);
    }
  }
}

for (const [version, client] of CLIENTS) {
  test(`n8n ${version} (client ${client}): an empty instance, stopped after every single call, ends as if never stopped`, () => muted(async () => {
    const p = project();
    try {
      emptyInstance(p);
      const e = environment(version, { client });
      await everyStop(p, e, version, await plan(p.root, e));
    } finally { p.done(); }
  }));

  test(`n8n ${version} (client ${client}): a mixed instance, stopped after every single call, ends as if never stopped`, () => muted(async () => {
    const p = project();
    try {
      before(p);
      const e = environment(version, { client });
      await deploy(p.root, e);
      after(p);
      await everyStop(p, e, version, await plan(p.root, e, { destroy: true }));
    } finally { p.done(); }
  }));
}

// n8n 2.x makes a new workflow or credential outside the project and then moves it, so
// what a stopped create made is not in the project's own list.
for (const version of ['2.14', '2.22'] as const) {
  test(`n8n ${version}, in a project: stopped after every single call, also between making an item and moving it`, () => muted(async () => {
    const p = project();
    try {
      p.credential('api', cred('Api', 'token-one'));
      p.workflow('a', wf('A', [start, using('api'), call('b')]));
      p.workflow('b', wf('B', [start, call('a')]));
      p.workflow('c', wf('C', [start], { active: false }));
      const e = environment(version, { client: '2', projectId: 'PROJ' });
      // Another project has workflows of the same names: those are never taken.
      for (const id of ['THEIRS-1', 'THEIRS-2']) {
        e.fake.workflows.set(id, { id, name: id === 'THEIRS-1' ? 'A' : 'B', active: false, activeVersionId: null, versionId: 'v', nodes: [], connections: {}, settings: {}, updatedAt: 'T' });
        e.home.set(id, 'OTHER');
      }
      await everyStop(p, e, version, await plan(p.root, e), 10);
    } finally { p.done(); }
  }));
}

// A repeatable sequence of stops, each in the run that goes on from the one before.
for (const version of ['2.14', '3.3'] as const) {
  test(`n8n ${version}: stopped again and again, the last run ends as if never stopped`, () => muted(async () => {
    const p = project();
    try {
      before(p);
      const e = environment(version);
      await deploy(p.root, e);
      after(p);
      const state = await plan(p.root, e, { destroy: true });
      const one = copy(e, version);
      await apply(p.root, one, structuredClone(state), { message: 'release' });
      const whole = await endState(one);
      let seed = 7;
      const next = (below: number) => { seed = (seed * 48271) % 2147483647; return seed % below; };
      for (let round = 0; round < 40; round++) {
        const c = copy(e, version);
        const stops: Stop[] = [];
        let last = structuredClone(state);
        for (;;) {
          const stop: Stop = { what: next(3) ? 'call' : 'state', how: (['dies before', 'dies after', 'lost before', 'lost after'] as const)[next(4)], n: next(60) };
          if (stop.what === 'state') stop.how = next(2) ? 'dies before' : 'dies after';
          stops.push(stop);
          const { reached } = await stopped(p.root, c, last, stop);
          last = savedState(c);
          if (!reached) break;
        }
        assert.deepEqual(last.applied!.failed, [], JSON.stringify(stops));
        assert.deepEqual(await endState(c), whole, JSON.stringify(stops));
      }
    } finally { p.done(); }
  }));
}

// ---- a create without a clear answer ---------------------------------------------

const errorsOf = (s: State) => Object.fromEntries(s.applied!.failed.map((f) => [f.localId, f.error]));
const named = (e: Env, name: string) => [...e.fake.workflows.values()].filter((w) => w.name === name);
// Made on n8n by someone else after the plan: unpublished, and in no mapping.
const stranger = (e: Env, id: string, name: string) =>
  e.fake.workflows.set(id, { id, name, active: false, activeVersionId: null, versionId: 'v', nodes: [], connections: {}, settings: {}, updatedAt: 'T' });

test('a create whose answer is lost is looked up in the same run, and what n8n made is used', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.credential('api', cred('Api', 'token-one'));
    p.workflow('a', wf('A', [start, using('api')]));
    const state = await plan(p.root, e);
    failOn(e, 'POST credentials Api', 'lost-after');
    failOn(e, 'POST workflows A', 'lost-after');
    const done = await apply(p.root, e, state);
    assert.deepEqual(done.applied!.failed, []);
    assert.deepEqual([named(e, 'A').length, e.fake.credentials.size], [1, 1]);
    assert.equal(await idOf(e, 'a'), named(e, 'A')[0].id);
    assert.ok(named(e, 'A')[0].activeVersionId);
    assert.deepEqual(changes(await plan(p.root, e)), []);
  } finally { p.done(); }
});

test('what this run made itself is never taken for a lost create of the same name', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.workflow('a', wf('Same', [start]));
    p.workflow('b', wf('Same', [start, set('Other')]));
    const state = await plan(p.root, e);
    // b's create is lost on the way: n8n made nothing, and lists only a's by that name.
    let posts = 0;
    connect(e, (async (url: any, init: any) => {
      if (init.method === 'POST' && String(url).endsWith('/workflows') && ++posts === 2) throw new TypeError('fetch failed');
      return e.server(url, init);
    }) as typeof fetch);
    const first = await apply(p.root, e, state);
    connect(e, e.server);
    assert.match(errorsOf(first).b ?? '', /lists no new one now/);
    assert.equal(named(e, 'Same').length, 1);
    assert.equal((await e.store.getDefinitions('default', 'workflows')).b, undefined, 'b does not get a\'s ID');
    const done = await apply(p.root, e, first);
    assert.deepEqual(done.applied!.failed, []);
    assert.equal(named(e, 'Same').length, 2);
    assert.notEqual(await idOf(e, 'a'), await idOf(e, 'b'));
    assert.deepEqual(changes(await plan(p.root, e)), []);
  } finally { p.done(); }
});

test('a lost create that more than one workflow on n8n could be is not guessed: the row stops and says what to check', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.workflow('a', wf('A', [start]));
    p.workflow('b', wf('B', [start]));
    const state = await plan(p.root, e);
    stranger(e, 'STRANGER', 'A');
    failOn(e, 'POST workflows A', 'lost-after');
    const done = await apply(p.root, e, state);
    assert.deepEqual(done.applied!.ok, ['b']);
    const made = named(e, 'A').find((w) => w.id !== 'STRANGER')!;
    assert.equal(errorsOf(done).a, `fetch failed — n8n may have made workflow "A" already, and n8c cannot tell whether it is one of these: STRANGER, ${made.id}. Look at them on n8n, delete what does not belong there, then run \`n8c apply\` again`);
    assert.equal(named(e, 'A').length, 2, 'nothing more was made');
    assert.equal((await e.store.getDefinitions('default', 'workflows')).a, undefined);
    // Once the other one is gone, the next run takes the one n8n made.
    e.fake.workflows.delete('STRANGER');
    const next = await apply(p.root, e, done);
    assert.deepEqual(next.applied!.failed, []);
    assert.equal(await idOf(e, 'a'), made.id);
    assert.deepEqual(changes(await plan(p.root, e)), []);
  } finally { p.done(); }
});

test('a lost create is not guessed when the plan could not read what n8n had', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.workflow('a', wf('A', [start]));
    const state = await plan(p.root, e);
    delete state.known;
    failOn(e, 'POST workflows A', 'lost-after');
    const done = await apply(p.root, e, state);
    assert.match(errorsOf(done).a, new RegExp(`cannot tell whether it is one of these: ${named(e, 'A')[0].id}\\.`));
    assert.equal(named(e, 'A').length, 1);
  } finally { p.done(); }
});

// What a run that stopped right after making it leaves, when it was then deleted on n8n.
test('a create whose recorded ID n8n no longer has is made again, for a workflow and a credential', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.credential('api', cred('Api', 'token-one'));
    p.workflow('a', wf('A', [start, using('api')]));
    const state = await plan(p.root, e);
    await e.store.putDefinitions('default', 'workflows', { a: 'GONE-WF' }, { id: 'test' } as any);
    await e.store.putDefinitions('default', 'credentials', { api: { id: 'GONE-CRED', name: 'Api' } }, { id: 'test' } as any);
    const done = await apply(p.root, e, state);
    assert.deepEqual(done.applied!.failed, []);
    assert.deepEqual([named(e, 'A').length, e.fake.credentials.size], [1, 1]);
    const [made] = e.fake.credentials.keys();
    assert.equal(await idOf(e, 'a'), named(e, 'A')[0].id);
    assert.equal((await e.store.getDefinitions('default', 'credentials')).api.id, made);
    assert.equal(named(e, 'A')[0].nodes[1].credentials.httpHeaderAuth.id, made);
    assert.deepEqual(changes(await plan(p.root, e)), []);
  } finally { p.done(); }
});

// ---- what a stopped run leaves -----------------------------------------------------

test('what a stopped run made is checked like the rest: a change made to it on n8n since stops the next run', async () => {
  const p = project();
  try {
    let e = environment('3.3');
    p.credential('api', cred('Api', 'token-one'));
    p.workflow('a', wf('A', [start]));
    p.workflow('b', wf('B', [start]));
    const state = await plan(p.root, e);
    // Stopped once the state written before B's create is saved: Api and A are made,
    // and their answers are in.
    let c = e;
    for (let n = 0; ; n++) {
      c = copy(e, '3.3');
      assert.ok((await stopped(p.root, c, structuredClone(state), { what: 'state', how: 'dies after', n })).reached);
      if (savedState(c).resources.find((r) => r.localId === 'b')?.startedAt) break;
    }
    e = c;
    const [idA, idApi] = [await idOf(e, 'a'), (await e.store.getDefinitions('default', 'credentials')).api.id];
    assert.ok(e.fake.workflows.has(idA) && e.fake.credentials.has(idApi));
    const gate = async () => verifyBeforeApply(e.ctx, savedState(e));
    assert.deepEqual((await gate()).decision, 'proceed');
    e.fake.workflows.get(idA).updatedAt = '2030-01-01T00:00:00.000Z';
    e.fake.credentials.get(idApi).updatedAt = '2030-01-01T00:00:00.000Z';
    const { decision, drift } = await gate();
    assert.deepEqual([decision, drift.map((d) => `${d.kind} ${d.name} ${d.change}`).sort()], ['block', ['credentials Api changed', 'workflows A changed']]);
  } finally { p.done(); }
});

// The power goes after the credentials' snapshot, before the workflows'.
async function cutWhileReleasing(e: Env, run: () => Promise<unknown>): Promise<void> {
  const snapshot = e.store.createSnapshot;
  e.store.createSnapshot = async function (kind, ...rest) {
    if (kind === 'workflows') throw new Error('power cut');
    return snapshot.call(this, kind, ...rest);
  };
  try { await assert.rejects(run(), /power cut/); } finally { e.store.createSnapshot = snapshot; }
}
const releases = async (e: Env, kind: string) => Promise.all((await e.store.listVersions(kind)).map(async (v) =>
  [v.message, v.isActive, (await e.store.getVersion(kind, v.versionId)).map((d) => d.localId).sort()]));
const versionIds = async (e: Env, kind: string) => (await e.store.listVersions(kind)).map((v) => v.versionId);

test('a release that a stopped run was writing is finished under the same version: no kind gets it twice', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.credential('api', cred('Api', 'token-one'));
    p.workflow('a', wf('A', [start]));
    await cutWhileReleasing(e, async () => apply(p.root, e, await plan(p.root, e), { message: 'first' }));
    const done = await apply(p.root, e, savedState(e), { message: 'first' });
    assert.deepEqual([done.applied!.failed, done.release], [[], undefined]);
    assert.deepEqual(await releases(e, 'credentials'), [['first', true, ['api']]]);
    assert.deepEqual(await releases(e, 'workflows'), [['first', true, ['a']]]);
    assert.deepEqual(await versionIds(e, 'credentials'), await versionIds(e, 'workflows'));
  } finally { p.done(); }
});

test('a release that a stopped run was writing is finished under its own version before failed rows are tried again', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.credential('api', cred('Api', 'token-one'));
    p.credential('db', cred('Db', 'token-two'));
    p.workflow('a', wf('A', [start]));
    const state = await plan(p.root, e);
    failOn(e, 'POST credentials Db', { status: 403, body: { message: 'no' } });
    await cutWhileReleasing(e, () => apply(p.root, e, state, { message: 'first' }));
    const done = await apply(p.root, e, savedState(e), { message: 'second' });
    assert.deepEqual(done.applied!.failed, []);
    assert.deepEqual(await releases(e, 'credentials'), [['first', false, ['api']], ['second', true, ['api', 'db']]]);
    assert.deepEqual(await releases(e, 'workflows'), [['first', false, ['a']], ['second', true, ['a']]]);
    assert.deepEqual(await versionIds(e, 'credentials'), await versionIds(e, 'workflows'), 'both kinds under the same two versions');
  } finally { p.done(); }
});
