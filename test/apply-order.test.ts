import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyFromState } from '../src/engine/apply-state.ts';
import { computePlan, type State } from '../src/engine/state.ts';
import type { FakeN8nVersion } from './helpers/fake-n8n.ts';
import { apply, call, changes, connect, copy, deploy, environment, failOn, idOf, onError, onN8n, plan, project, ref, savedState, set, start, wf, writes, type Env } from './helpers/apply-harness.ts';

// What one apply sends, in which order, and what it does with the rest when a part
// fails. Stopping and going on: test/apply-resume.test.ts.

const VERSIONS: FakeN8nVersion[] = ['2.14', '2.22', '2.49', '3.3', '3.8'];
const errorsOf = (s: State) => Object.fromEntries(s.applied!.failed.map((f) => [f.localId, f.error]));
const cred = { name: 'Api', type: 'httpHeaderAuth', data: { name: 'X-Api-Key', value: 'token-for-the-api' } };
const using = (extra: any = {}) => set('Use', {}, { credentials: { httpHeaderAuth: { id: 'api', name: 'Api' } }, ...extra });

// Another process, with the fake's own answers again unless told otherwise.
const connectAgain = (e: Env, send: typeof fetch = e.server): void => connect(e, send);

async function quiet<T>(fn: () => Promise<T>): Promise<{ result: T; said: string }> {
  const error = console.error;
  const lines: string[] = [];
  console.error = (...a: any[]) => { lines.push(a.join(' ')); };
  try { return { result: await fn(), said: lines.join('\n') }; } finally { console.error = error; }
}
// One test per n8n version, each on an empty project.
function onEach(name: string, run: (p: ReturnType<typeof project>, e: Env, version: FakeN8nVersion) => Promise<void>, versions = VERSIONS): void {
  for (const version of versions) test(`n8n ${version}: ${name}`, async () => {
    const p = project();
    try { await run(p, environment(version), version); } finally { p.done(); }
  });
}

// ---- an empty instance -----------------------------------------------------------

onEach('one apply fills an empty instance, and the next plan has no changes', async (p, e, version) => {
  p.credential('api', cred);
  p.workflow('a-main', wf('Main', [start, using(), call('b-sub'), call('c-deep')], { description: 'The entry', settings: { errorWorkflow: ref('h-errors') } }));
  p.workflow('b-sub', wf('Sub', [start, call('c-deep')]));
  p.workflow('c-deep', wf('Deep', [start, set('Work')]));
  p.workflow('h-errors', wf('Errors', [onError]));
  p.workflow('i-draft', wf('Draft', [call('b-sub')], { active: false, staticData: { cursor: 7 } }));
  p.workflow('s-loop', wf('Loop', [start, call('s-loop')]));
  p.content('faq', { key: 'faq', content: `Ask ${ref('b-sub')}` });
  p.prompt('hello', { key: 'hello', content: 'Hi' });
  await quiet(() => deploy(p.root, e));
  for (const name of ['Main', 'Sub', 'Deep', 'Errors', 'Loop']) assert.ok(onN8n(e, name).activeVersionId, `${name} is published`);
  assert.equal(onN8n(e, 'Main').settings.errorWorkflow, onN8n(e, 'Errors').id);
  assert.equal(onN8n(e, 'Main').nodes[2].parameters.workflowId, onN8n(e, 'Sub').id);
  assert.equal(onN8n(e, 'Loop').nodes[1].parameters.workflowId, onN8n(e, 'Loop').id, 'a workflow that calls itself has its own ID');
  assert.deepEqual([onN8n(e, 'Draft').activeVersionId, onN8n(e, 'Draft').staticData], [null, { cursor: 7 }]);
  assert.deepEqual([(await e.store.getLive('promptContents'))[0].resolved], [{ key: 'faq', content: `Ask ${onN8n(e, 'Sub').id}` }], 'the prompt content has the ID of a workflow this apply made');
  assert.equal(onN8n(e, 'Main').description, version === '2.14' ? null : 'The entry');
  assert.equal((await e.store.listVersions('workflows')).length, 1, 'one release');
  assert.deepEqual(changes(await plan(p.root, e)), []);
});

test('the order: credentials, prompts, shells, waiting prompts, content, publishing with the called ones first', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.credential('api', cred);
    p.workflow('a-main', wf('Main', [start, using(), call('b-sub')], { staticData: { since: 1 }, description: 'The entry' }));
    p.workflow('b-sub', wf('Sub', [start, call('c-deep')]));
    p.workflow('c-deep', wf('Deep', [start]));
    p.workflow('d-draft', wf('Draft', [start, call('a-main')], { active: false }));
    p.content('early', { key: 'early', content: 'No reference' });
    p.content('late', { key: 'late', content: ref('c-deep') });
    const state = await plan(p.root, e);
    const order: string[] = [];
    const before = e.fake.calls.length;
    const saved = new Set<string>();
    const done = await applyFromState(e.store, p.root, e.ctx, state, {
      onProgress: (s) => {
        const sent = writes(e, before);
        order.push(...sent.slice(order.filter((o) => !o.startsWith('done')).length));
        for (const r of s.resources) if (r.appliedAt && !saved.has(r.localId)) { saved.add(r.localId); order.push(`done ${r.localId}`); }
      },
    });
    assert.deepEqual(done.applied!.failed, []);
    assert.deepEqual(order, [
      'POST credentials Api', 'done api', 'done early',
      'POST workflows Main', 'POST workflows Sub', 'POST workflows Deep', 'POST workflows Draft', 'done late',
      'PUT Main', 'PUT Sub', 'PUT Deep', 'PUT Draft', 'done d-draft',
      'POST Deep/publish', 'done c-deep', 'POST Sub/publish', 'done b-sub', 'POST Main/publish', 'done a-main',
    ]);
    const [shell, , , , main] = e.fake.calls.slice(before).filter((c) => c.method !== 'GET' && c.path.includes('workflows')).map((c) => c.body);
    assert.deepEqual(shell, { name: 'Main', nodes: [], connections: {}, settings: {}, staticData: { since: 1 } }, 'a shell: no nodes, no description');
    assert.equal(main.description, 'The entry', 'the content carries it');
  } finally { p.done(); }
});

onEach('live workflows are updated with the called ones first, and a new one before its live caller', async (p, e) => {
  p.workflow('a-main', wf('Main', [start, call('b-sub')]));
  p.workflow('b-sub', wf('Sub', [start]));
  await deploy(p.root, e);
  p.workflow('a-main', wf('Main', [start, set('More'), call('b-sub'), call('c-new')]));
  p.workflow('b-sub', wf('Sub', [start, set('More')]));
  p.workflow('c-new', wf('New', [start]));
  const from = e.fake.calls.length;
  await deploy(p.root, e);
  const sent = writes(e, from);
  assert.deepEqual(sent.map((s) => s.replace('/publish', '')), ['POST workflows New', 'PUT New', 'PUT Sub', 'POST New', 'PUT Main']);
  assert.equal(onN8n(e, 'Main').activeVersionId, onN8n(e, 'Main').versionId);
  assert.deepEqual(changes(await plan(p.root, e)), []);
});

// ---- circles ---------------------------------------------------------------------

onEach('new workflows that call each other in a circle are published with one call disabled, then completed', async (p, e) => {
  p.workflow('a', wf('A', [start, call('b')]));
  p.workflow('b', wf('B', [start, call('a')]));
  p.workflow('x', wf('X', [start, call('y')]));
  p.workflow('y', wf('Y', [start, call('z')]));
  p.workflow('z', wf('Z', [start, call('x')]));
  p.workflow('outside', wf('Outside', [start, call('x')]));
  const from = e.fake.calls.length;
  await deploy(p.root, e);
  for (const name of ['A', 'B', 'X', 'Y', 'Z', 'Outside']) {
    const w = onN8n(e, name);
    assert.equal(w.activeVersionId, w.versionId, `${name} runs its last version`);
    assert.ok(!w.nodes.some((n: any) => n.disabled), `${name} has no call disabled`);
  }
  const sent = e.fake.calls.slice(from).filter((c) => c.method === 'PUT');
  const cut = sent.filter((c) => c.body.nodes.some((n: any) => n.disabled)).map((c) => c.body.name);
  assert.deepEqual(cut, ['A', 'X'], 'one call in each circle');
  assert.equal(sent.length, 8, 'only those two are sent twice');
  assert.deepEqual(changes(await plan(p.root, e)), []);

  // Live ones that call each other need none of that.
  for (const [id, to] of [['a', 'b'], ['b', 'a']]) p.workflow(id, wf(id.toUpperCase(), [start, set('More'), call(to)]));
  const again = e.fake.calls.length;
  await deploy(p.root, e);
  assert.deepEqual(writes(e, again).sort(), ['PUT A', 'PUT B']);
});

onEach('a circle that cannot be completed says what is live with a call disabled, and the next run completes it', async (p, e) => {
  p.workflow('a', wf('A', [start, call('b')]));
  p.workflow('b', wf('B', [start, call('c')]));
  p.workflow('c', wf('C', [start, call('a')]));
  p.workflow('outside', wf('Outside', [start, call('a')]));
  p.workflow('other', wf('Other', [start]));
  const state = await plan(p.root, e);
  // The order is a (its call to b disabled), c, b: the second one is refused.
  failOn(e, 'POST C/publish', { status: 403, body: { message: 'no' } });
  const done = await apply(p.root, e, state);
  assert.deepEqual(done.applied!.ok, ['other']);
  const errors = errorsOf(done);
  assert.equal(errors.a, 'is live with its call to "B" disabled, because workflow "C" failed — run `n8c apply` again to finish');
  assert.match(errors.c, /403/);
  assert.equal(errors.b, 'not published, because workflow "C" and workflow "A" failed');
  assert.equal(errors.outside, 'not published, because workflow "A" failed');
  const next = await apply(p.root, e, done);
  assert.deepEqual(next.applied!.failed, []);
  assert.ok(!onN8n(e, 'A').nodes.some((n: any) => n.disabled));
  assert.deepEqual(changes(await plan(p.root, e)), []);
});

// ---- error workflows -------------------------------------------------------------

onEach('an error workflow is named only once it is published, also by itself and by what it calls', async (p, e) => {
  p.workflow('a-main', wf('Main', [start], { settings: { errorWorkflow: ref('h-errors') } }));
  p.workflow('b-helper', wf('Helper', [start], { settings: { errorWorkflow: ref('h-errors') } }));
  p.workflow('h-errors', wf('Errors', [onError, call('b-helper')], { settings: { errorWorkflow: ref('h-errors') } }));
  p.workflow('i-draft', wf('Draft', [start], { active: false, settings: { errorWorkflow: ref('h-errors') } }));
  await deploy(p.root, e);
  const id = onN8n(e, 'Errors').id;
  for (const name of ['Main', 'Helper', 'Errors', 'Draft']) assert.equal(onN8n(e, name).settings.errorWorkflow, id, name);
  assert.equal(onN8n(e, 'Draft').activeVersionId, null);
  assert.deepEqual(changes(await plan(p.root, e)), []);

  // Live ones too: a new handler that needs a live workflow which names it.
  p.workflow('a-main', wf('Main', [start], { settings: { errorWorkflow: ref('k-new') } }));
  p.workflow('b-helper', wf('Helper', [start], { settings: { errorWorkflow: ref('k-new') } }));
  p.workflow('k-new', wf('New', [onError, call('b-helper')]));
  await deploy(p.root, e);
  for (const name of ['Main', 'Helper']) assert.equal(onN8n(e, name).settings.errorWorkflow, onN8n(e, 'New').id, name);
  assert.deepEqual(changes(await plan(p.root, e)), []);
});

test('n8n publishes in the background: an error workflow refused for a moment is sent again, and another refusal is not', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.workflow('a-main', wf('Main', [start], { settings: { errorWorkflow: ref('h-errors') } }));
    p.workflow('h-errors', wf('Errors', [onError]));
    const state = await plan(p.root, e);
    // Main: the content without its error workflow, then with it, once Errors is out.
    failOn(e, 'PUT Main', { status: 400, body: { message: 'The selected error workflow has no published version.' } }, 3);
    const waits: number[] = [];
    const done = await applyFromState(e.store, p.root, e.ctx, state, { wait: async (ms) => { waits.push(ms); } });
    assert.deepEqual(done.applied!.failed, []);
    assert.deepEqual(waits, [250, 500, 1000]);

    p.workflow('a-main', wf('Main', [start, set('More')], { settings: { errorWorkflow: ref('h-errors') } }));
    failOn(e, 'PUT Main', { status: 400, body: { message: 'The selected error workflow has no published version.' } }, 9);
    waits.length = 0;
    const gaveUp = await applyFromState(e.store, p.root, e.ctx, await plan(p.root, e), { wait: async (ms) => { waits.push(ms); } });
    assert.match(errorsOf(gaveUp)['a-main'], /has no published version/);
    assert.deepEqual(waits, [250, 500, 1000, 2000]);
    connectAgain(e);
    failOn(e, 'PUT Main', { status: 400, body: { message: 'The selected error workflow does not allow this workflow to call it.' } });
    waits.length = 0;
    await applyFromState(e.store, p.root, e.ctx, await plan(p.root, e), { wait: async (ms) => { waits.push(ms); } });
    assert.deepEqual(waits, []);
  } finally { p.done(); }
});

test('a live workflow whose new error workflow fails says that it runs without it', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.workflow('a-main', wf('Main', [start]));
    await deploy(p.root, e);
    // Main names New, and New calls Main: neither can have the other ready.
    p.workflow('a-main', wf('Main', [start, set('More')], { settings: { errorWorkflow: ref('k-new') } }));
    p.workflow('i-draft', wf('Draft', [start], { active: false, settings: { errorWorkflow: ref('k-new') } }));
    p.workflow('k-new', wf('New', [onError, call('a-main')]));
    const state = await plan(p.root, e);
    failOn(e, 'POST New/publish', { status: 403, body: { message: 'no' } });
    const done = await apply(p.root, e, state);
    const { 'a-main': main, 'i-draft': draft } = errorsOf(done);
    assert.equal(main, 'is live without its error workflow "New", because workflow "New" failed — run `n8c apply` again to finish');
    assert.equal(draft, 'was saved without its error workflow "New", because workflow "New" failed — run `n8c apply` again to finish');
    assert.deepEqual((await apply(p.root, e, done)).applied!.failed, []);
    assert.equal(onN8n(e, 'Main').settings.errorWorkflow, onN8n(e, 'New').id);
    assert.deepEqual(changes(await plan(p.root, e)), []);
  } finally { p.done(); }
});

// ---- failures --------------------------------------------------------------------

onEach('a failed update stops what calls it, live or new, and nothing else', async (p, e) => {
  p.workflow('b-sub', wf('Sub', [start]));
  p.workflow('c-caller', wf('Caller', [start, call('b-sub')]));
  await deploy(p.root, e);
  const ran = onN8n(e, 'Caller').activeVersionId;
  p.workflow('b-sub', wf('Sub', [start, set('More')]));
  p.workflow('c-caller', wf('Caller', [start, set('More'), call('b-sub')]));
  p.workflow('d-new', wf('New', [start, call('c-caller')]));
  p.workflow('e-other', wf('Other', [start]));
  p.workflow('f-draft', wf('Draft', [start, call('b-sub')], { active: false }));
  const state = await plan(p.root, e);
  failOn(e, 'PUT Sub', { status: 400, body: { message: 'no' } });
  const done = await apply(p.root, e, state, { message: 'first' });
  assert.deepEqual(done.applied!.ok, ['f-draft', 'e-other']);
  const errors = errorsOf(done);
  assert.match(errors['b-sub'], /400/);
  assert.equal(errors['c-caller'], 'not updated, because workflow "Sub" failed; n8n still runs the version it had');
  assert.equal(errors['d-new'], 'not published, because workflow "Caller" failed');
  assert.equal(onN8n(e, 'Caller').activeVersionId, ran);
  assert.equal(onN8n(e, 'New').activeVersionId, null);
  const next = await apply(p.root, e, done);
  assert.deepEqual(next.applied!.failed, []);
  assert.deepEqual(next.applied!.ok.sort(), ['b-sub', 'c-caller', 'd-new']);
  assert.deepEqual(changes(await plan(p.root, e)), []);
});

test('what has no ID, because its create failed, is not sent into a workflow or a prompt', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.credential('api', cred);
    p.content('faq', { key: 'faq', content: ref('b-sub') });
    p.workflow('a-main', wf('Main', [start, call('b-sub')]));
    p.workflow('b-sub', wf('Sub', [start]));
    p.workflow('c-uses', wf('Uses', [start, using()], { active: false }));
    const state = await plan(p.root, e);
    failOn(e, 'POST workflows Sub', { status: 403, body: { message: 'no' } });
    failOn(e, 'POST credentials Api', { status: 403, body: { message: 'no' } });
    const done = await apply(p.root, e, state);
    assert.deepEqual(done.applied!.ok, []);
    const errors = errorsOf(done);
    assert.equal(errors['a-main'], 'not sent, because workflow "Sub" failed');
    assert.equal(errors['c-uses'], 'not sent, because credential "Api" failed');
    assert.equal(errors.faq, 'not written, because workflow "Sub" failed');
    assert.deepEqual([onN8n(e, 'Main').nodes, onN8n(e, 'Uses').nodes], [[], []], 'both are still shells');
    assert.equal(done.release, undefined);
    assert.deepEqual(await e.store.listVersions('workflows'), [], 'nothing was applied: no release');
    assert.deepEqual((await apply(p.root, e, done)).applied!.failed, []);
    assert.deepEqual(changes(await plan(p.root, e)), []);
  } finally { p.done(); }
});

test('a credential whose update fails keeps the workflows that use it from going live', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.credential('api', cred);
    await deploy(p.root, e);
    p.credential('api', { ...cred, data: { name: 'X-Api-Key', value: 'another-token' } });
    p.workflow('a-main', wf('Main', [start, using()]));
    const state = await plan(p.root, e);
    failOn(e, 'PATCH Api', { status: 403, body: { message: 'no' } });
    const done = await apply(p.root, e, state);
    assert.equal(errorsOf(done)['a-main'], 'not published, because credential "Api" failed');
    assert.equal(onN8n(e, 'Main').nodes.length, 2, 'it has its content');
    assert.deepEqual((await apply(p.root, e, done)).applied!.failed, []);
    assert.equal([...e.fake.credentials.values()].length, 1);
  } finally { p.done(); }
});

test('a circle whose last update fails, or whose publishing is not answered, says what may be live', async () => {
  const p = project();
  try {
    p.workflow('a', wf('A', [start, call('b')]));
    p.workflow('b', wf('B', [start, call('a')]));
    const first = environment('3.3');
    const state = await plan(p.root, first);
    // PUT A: the version with a call disabled, then the final one.
    let puts = 0;
    const send = first.fetch;
    connectAgain(first, (async (url: any, init: any) => {
      if (init.method === 'PUT' && JSON.parse(init.body).name === 'A' && ++puts === 2) throw new TypeError('fetch failed');
      return send(url, init);
    }) as typeof fetch);
    const done = await apply(p.root, first, state);
    assert.deepEqual(done.applied!.ok, ['b']);
    assert.equal(errorsOf(done).a, 'is live with its call to "B" disabled: fetch failed — run `n8c apply` again to finish');
    connectAgain(first);
    assert.deepEqual((await apply(p.root, first, done)).applied!.failed, []);
    assert.ok(!onN8n(first, 'A').nodes.some((n: any) => n.disabled));

    const second = environment('3.3');
    const again = await plan(p.root, second);
    failOn(second, 'POST A/publish', 'lost-after');
    const unclear = await apply(p.root, second, again);
    assert.equal(errorsOf(unclear).a, 'fetch failed — it may be live with its call to "B" disabled; run `n8c apply` again to finish');
    assert.equal(errorsOf(unclear).b, 'not published, because workflow "A" failed');
    // It is live, so going on updates it; while B fails, that is not sent, and is said.
    failOn(second, 'POST B/publish', { status: 403, body: { message: 'no' } });
    const still = await apply(p.root, second, unclear);
    assert.equal(errorsOf(still).a, 'not updated, because workflow "B" failed; n8n still runs the version it had, with its call to "B" disabled');
    assert.deepEqual((await apply(p.root, second, still)).applied!.failed, []);
    assert.deepEqual(changes(await plan(p.root, second)), []);
  } finally { p.done(); }
});

// ---- unpublish and delete --------------------------------------------------------

onEach('what is unpublished or deleted goes last, and is unpublished before it is deleted', async (p, e, version) => {
  p.credential('api', cred);
  p.workflow('a-main', wf('Main', [start, using(), call('b-old'), call('c-stop')]));
  p.workflow('b-old', wf('Old', [start]));
  p.workflow('c-stop', wf('Stop', [start]));
  await deploy(p.root, e);
  p.workflow('a-main', wf('Main', [start]));
  p.workflow('c-stop', wf('Stop', [start, set('Less')], { active: false }));
  p.remove('workflows', 'b-old');
  p.remove('credentials', 'api');
  const from = e.fake.calls.length;
  // n8n 2.49+ is still busy unpublishing it.
  if (version !== '2.14' && version !== '2.22') failOn(e, 'POST Old/archive', { status: 409, body: { message: 'Workflow is still being unpublished. Please try again in a few moments.' } }, 2);
  const { result } = await quiet(() => deploy(p.root, e, { destroy: true }));
  assert.deepEqual(result.applied!.ok, ['a-main', 'c-stop', 'b-old', 'api']);
  const names = writes(e, from).map((w) => (/^\S+ Def/.test(w) ? w.replace(/Def\w+/, 'gone') : w));
  assert.deepEqual(names.slice(0, 3), ['PUT Main', 'POST Stop/unpublish', 'PUT Stop']);
  assert.deepEqual(names.slice(3), version === '2.14' ? ['POST gone/unpublish', 'POST gone/archive', 'DELETE gone', 'DELETE gone']
    : version === '2.22' ? ['POST Old/unpublish', 'POST Old/archive', 'DELETE gone']
      : ['POST Old/unpublish', 'POST Old/archive', 'POST Old/archive', 'POST Old/archive', 'DELETE gone']);
  assert.deepEqual([onN8n(e, 'Stop').activeVersionId, onN8n(e, 'Stop').nodes.length, e.fake.credentials.size], [null, 2, 0]);
  assert.deepEqual(Object.keys(await e.store.getDefinitions('default', 'workflows')), ['a-main', 'c-stop']);
});

test('what a failed workflow still runs with is neither unpublished nor deleted', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.credential('api', cred);
    p.workflow('a-main', wf('Main', [start, using(), call('b-old'), call('c-stop')]));
    p.workflow('b-old', wf('Old', [start]));
    p.workflow('c-stop', wf('Stop', [start]));
    await deploy(p.root, e);
    p.workflow('a-main', wf('Main', [start]));
    p.workflow('c-stop', wf('Stop', [start], { active: false }));
    p.remove('workflows', 'b-old');
    p.remove('credentials', 'api');
    const state = await plan(p.root, e, { destroy: true });
    failOn(e, 'PUT Main', { status: 400, body: { message: 'no' } });
    const done = await apply(p.root, e, state);
    assert.deepEqual(done.applied!.ok, []);
    const errors = errorsOf(done);
    const why = 'workflow "Main" failed and its live version still uses this one';
    assert.deepEqual([errors['c-stop'], errors['b-old'], errors.api], [`not unpublished, because ${why}`, `not deleted, because ${why}`, `not deleted, because ${why}`]);
    assert.ok(onN8n(e, 'Old').activeVersionId && onN8n(e, 'Stop').activeVersionId && e.fake.credentials.size);
    assert.deepEqual((await apply(p.root, e, done)).applied!.failed, []);
    assert.equal(onN8n(e, 'Old').isArchived, true);
  } finally { p.done(); }
});

// ---- descriptions ----------------------------------------------------------------

test('n8n 2.22 refuses a description when creating and takes it when updating: new and live workflows both keep theirs', async () => {
  const p = project();
  try {
    const e = environment('2.22');
    p.workflow('a', wf('A', [start], { description: 'First' }));
    p.workflow('b', wf('B', [start], { active: false, description: 'Second' }));
    const { said } = await quiet(() => deploy(p.root, e));
    assert.equal(said, '', 'nothing to warn about');
    assert.deepEqual([onN8n(e, 'A').description, onN8n(e, 'B').description], ['First', 'Second']);
    p.workflow('a', wf('A', [start], { description: 'Changed' }));
    await deploy(p.root, e);
    assert.equal(onN8n(e, 'A').description, 'Changed');
    assert.deepEqual(changes(await plan(p.root, e)), []);
  } finally { p.done(); }
});

test('n8n 2.14 stores no description: that is said once per push, and is no change for ever', async () => {
  const p = project();
  try {
    const e = environment('2.14');
    // The same text twice: each workflow has a record of its own.
    for (const [id, name] of [['a', 'A'], ['b', 'B']]) p.workflow(id, wf(name, [start], { description: 'Same text' }));
    const first = await quiet(() => deploy(p.root, e));
    assert.match(first.said, /workflow "A" was saved without its description.*\n.*workflow "B" was saved without its description/);
    assert.deepEqual(changes(await plan(p.root, e)), []);
    p.workflow('a', wf('A', [start], { description: 'Edited' }));
    assert.deepEqual(changes(await plan(p.root, e)), ['workflows:a:update'], 'an edited one is a change once');
    await quiet(() => deploy(p.root, e));
    assert.deepEqual(changes(await plan(p.root, e)), []);
    // Another change is not mixed up with it.
    p.workflow('b', wf('B', [start, set('More')], { description: 'Same text' }));
    const state = await plan(p.root, e);
    assert.deepEqual([changes(state), state.resources.find((r) => r.localId === 'b')!.fields], [['workflows:b:update'], undefined]);

    // n8n is upgraded: the next update of a workflow brings its description along.
    const newer = copy(e, '2.49');
    await deploy(p.root, newer);
    assert.equal(onN8n(newer, 'B').description, 'Same text');
    onN8n(newer, 'B').description = null;
    assert.deepEqual(changes(await plan(p.root, newer)), ['workflows:b:update'], 'a description removed on n8n shows again');
  } finally { p.done(); }
});

// ---- what may not be sent --------------------------------------------------------

test('a secret in n8n\'s answer reaches neither the state file nor the result', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.credential('api', { ...cred, data: { name: 'X-Api-Key', value: 'sekret-value-in-the-answer' } });
    p.workflow('a', wf('A', [start, using()]));
    const state = await plan(p.root, e);
    failOn(e, 'POST credentials Api', { status: 400, body: { message: 'data.value "sekret-value-in-the-answer" is not allowed' } });
    const upsertLive = e.store.upsertLive;
    e.store.upsertLive = async () => { throw new Error('cannot store sekret-value-in-the-answer'); };
    const done = await apply(p.root, e, state);
    e.store.upsertLive = upsertLive;
    assert.match(errorsOf(done).api, /is not allowed/);
    assert.doesNotMatch(e.saved! + JSON.stringify(done), /sekret/);
    assert.match(e.saved!, /\*\*\*/);
  } finally { p.done(); }
});

// A reference to an excluded workflow, or to one whose folder is gone, goes to the copy
// this environment has. That copy has no row in the plan: it is there already.
onEach('a reference to an excluded workflow, or to one without a folder, neither waits nor fails', async (p, e) => {
  const stg = environment(e.ctx.client === '3' ? '3.3' : '2.22', { name: 'staging' });
  for (const id of ['kept', 'gone', 'handler']) p.workflow(id, wf(id, [id === 'handler' ? onError : start]));
  await deploy(p.root, stg);
  p.remove('workflows', 'gone');
  p.overlay('staging', "export default { exclude: ['kept', 'handler'] };\n");
  p.workflow('a-main', wf('Main', [start, call('kept'), call('gone')], { settings: { errorWorkflow: ref('handler') } }));
  p.workflow('b-loop', wf('Loop', [start, call('a-main'), call('kept')]));
  const { result } = await quiet(() => deploy(p.root, stg));
  assert.deepEqual(result.applied!.ok, ['a-main', 'b-loop']);
  const main = onN8n(stg, 'Main');
  assert.deepEqual([main.nodes[1].parameters.workflowId, main.nodes[2].parameters.workflowId, main.settings.errorWorkflow], [await idOf(stg, 'kept'), await idOf(stg, 'gone'), await idOf(stg, 'handler')]);
  assert.ok(main.activeVersionId);
  assert.deepEqual(changes(await plan(p.root, stg)), []);
}, ['2.22', '3.3']);

test('a plan that cannot go through is refused as a whole, naming everything, before anything is written', async () => {
  const p = project();
  try {
    const e = environment('3.3', { name: 'staging' });
    p.credential('api', cred);
    p.workflow('a-main', wf('Main', [start, call('b-sub'), using()]));
    p.workflow('b-sub', wf('Sub', [start]));
    p.workflow('c-old', wf('Old', [start]));
    p.content('faq', { key: 'faq', content: ref('b-sub') });
    const state = await plan(p.root, e);
    const refuses = async (s: State, ...lines: RegExp[]) => {
      const from = e.fake.calls.length;
      await assert.rejects(applyFromState(e.store, p.root, e.ctx, structuredClone(s)), (err: any) => {
        assert.match(err.message, new RegExp(`^this plan cannot be applied \\(${lines.length}\\), and nothing was changed — correct it and run \`n8c plan\` again:\\n`));
        for (const l of lines) assert.match(err.message, l);
        return true;
      });
      assert.deepEqual(writes(e, from), []);
      assert.deepEqual([e.fake.workflows.size, await e.store.getLive('workflows')], [0, []]);
    };
    const without = (...ids: string[]): State => ({ ...state, resources: state.resources.filter((r) => !ids.includes(r.localId)) });
    await refuses(without('b-sub', 'api'),
      /workflow "a-main" names workflow "b-sub", which has no n8n ID in this environment, and this plan does not create it/,
      /prompt content "faq" names workflow "b-sub"/,
      /workflow "a-main" uses credential "api", which has no n8n ID in this environment/);
    // Excluded after the plan was made: never written, never deleted, also with --force.
    p.overlay('staging', "export default { exclude: ['c-old'] };\n");
    const del: State = { ...state, resources: [{ ...state.resources.find((r) => r.localId === 'c-old')!, action: 'delete', serverId: 'X' }] };
    await refuses(del, /workflow "c-old": n8c\.overlay\.staging\.ts excludes it, so this environment leaves it as it is/);
    p.overlay('staging', "export default { forbid: ['staging.example.com'] };\n");
    await refuses(without('a-main', 'b-sub', 'c-old', 'faq'), /N8N_BASE: its host holds/);
  } finally { p.done(); }
});

test('an update without a recorded ID is never sent as a create', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.credential('api', cred);
    p.workflow('a', wf('A', [start]));
    p.workflow('m', wf('M', [start]));
    await deploy(p.root, e);
    for (const id of ['a', 'm']) p.workflow(id, wf(id.toUpperCase(), [start, set('More')]));
    p.credential('api', { ...cred, name: 'Api 2' });
    const state = await plan(p.root, e);
    // M carries its localId on n8n, as a workflow imported from n8c's files does.
    const id = onN8n(e, 'M').id;
    onN8n(e, 'M').meta = { n8cLocalId: 'm' };
    for (const kind of ['workflows', 'credentials']) await e.store.putDefinitions('default', kind, {}, { id: 'test' });
    const done = await apply(p.root, e, state);
    assert.deepEqual(done.applied!.ok, ['m']);
    for (const left of ['a', 'api']) assert.match(errorsOf(done)[left], /no n8n ID is recorded for it in this environment — run `n8c plan` again/);
    assert.deepEqual([e.fake.workflows.size, e.fake.credentials.size], [2, 1]);
    assert.deepEqual(await e.store.getDefinitions('default', 'workflows'), { m: id });
  } finally { p.done(); }
});

test('apply stops when its progress cannot be saved, instead of making what it could not recognise', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.workflow('a', wf('A', [start, call('b')]));
    p.workflow('b', wf('B', [start, call('a')]));
    const state = await plan(p.root, e);
    let saves = 0;
    const whole = copy(e, '3.3');
    await applyFromState(whole.store, p.root, whole.ctx, structuredClone(state), { onProgress: () => { saves++; } });
    assert.ok(saves > 8);
    for (let n = 0; n < saves; n++) {
      const c = copy(e, '3.3');
      let left = n;
      const sent = { before: 0 };
      await assert.rejects(applyFromState(c.store, p.root, c.ctx, structuredClone(state), {
        onProgress: () => { sent.before = writes(c).length; if (left-- === 0) throw new Error('disk full'); },
      }), /^Error: apply stopped, because its progress could not be saved: disk full$/);
      assert.equal(writes(c).length, sent.before, 'nothing is sent after that');
    }
  } finally { p.done(); }
});

test('without a wait of its own, apply pauses for real before it sends a refused call again', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.workflow('a-old', wf('Old', [start]));
    await deploy(p.root, e);
    p.remove('workflows', 'a-old');
    const state = await plan(p.root, e, { destroy: true });
    failOn(e, 'POST Old/archive', { status: 409, body: { message: 'Workflow is still being unpublished. Please try again in a few moments.' } });
    const started = Date.now();
    const done = await applyFromState(e.store, p.root, e.ctx, state);
    assert.deepEqual(done.applied!.failed, []);
    assert.ok(Date.now() - started >= 240, 'the first pause is 250 ms');
    assert.equal(onN8n(e, 'Old').isArchived, true);
  } finally { p.done(); }
});

// ---- static data -----------------------------------------------------------------

test('n8n\'s static data of a workflow it runs is never sent back: only a new one gets the files\' copy', async () => {
  const p = project();
  try {
    const e = environment('3.3');
    p.workflow('a', wf('A', [start, call('b')], { staticData: { cursor: 1 } }));
    p.workflow('b', wf('B', [start, call('a')]));
    const from = e.fake.calls.length;
    await deploy(p.root, e);
    // A goes out with its call to B disabled, and is live when it gets its final version.
    const sent = e.fake.calls.slice(from).filter((c) => c.method === 'PUT' && c.body.name === 'A').map((c) => c.body.staticData);
    assert.deepEqual(sent, [{ cursor: 1 }, undefined]);
    // n8n moved the cursor on; the next change to the files leaves it there.
    onN8n(e, 'A').staticData = { cursor: 50 };
    p.workflow('a', wf('A', [start, set('More'), call('b')], { staticData: { cursor: 1 } }));
    const again = e.fake.calls.length;
    await deploy(p.root, e);
    const [put] = e.fake.calls.slice(again).filter((c) => c.method === 'PUT');
    assert.equal('staticData' in put.body, false);
    assert.deepEqual(onN8n(e, 'A').staticData, { cursor: 50 });
  } finally { p.done(); }
});

// ---- timeSavedMode ---------------------------------------------------------------

const timed = (name: string, timeSavedMode?: string, extra: any = {}) => wf(name, [start], { ...extra, ...(timeSavedMode ? { settings: { timeSavedMode } } : {}) });
const puts = (e: Env, from = 0): [string, string | undefined][] => e.fake.calls.slice(from).filter((c) => c.method === 'PUT').map((c: any) => [c.body.name, c.body.settings.timeSavedMode]);
const marks = async (e: Env): Promise<string[]> => Object.keys(await e.store.getDefinitions('default', 'refusedSettings'));
const WARNED = /was saved without settings\.timeSavedMode/g;

onEach('timeSavedMode is sent and stored', async (p, e) => {
  p.workflow('a', timed('A', 'dynamic'));
  const { said } = await quiet(() => deploy(p.root, e));
  assert.equal(said, '');
  assert.equal(onN8n(e, 'A').settings.timeSavedMode, 'dynamic');
  assert.deepEqual(puts(e), [['A', 'dynamic']]);
  assert.deepEqual(changes(await plan(p.root, e)), []);
  assert.deepEqual(await marks(e), []);
}, ['2.49', '3.3']);

onEach('a refused timeSavedMode is left out, and is no change for ever', async (p, e) => {
  for (const [id, name] of [['a', 'A'], ['b', 'B']]) p.workflow(id, timed(name, 'dynamic'));
  const first = await quiet(() => deploy(p.root, e));
  assert.deepEqual(puts(e), [['A', 'dynamic'], ['A', undefined], ['B', undefined]]);
  assert.equal(first.said.match(WARNED)!.length, 2, 'once for each workflow');
  assert.equal(onN8n(e, 'A').settings.timeSavedMode, undefined);
  assert.deepEqual(await marks(e), ['a', 'b']);
  assert.deepEqual(changes(await plan(p.root, e)), []);

  // Sent again for another change: the mark stays.
  p.workflow('a', wf('A', [start, set('More')], { settings: { timeSavedMode: 'dynamic' } }));
  await quiet(() => deploy(p.root, e));
  assert.deepEqual(await marks(e), ['a', 'b']);

  // The files change the value, or drop it: the mark goes.
  // An n8n without the key has nothing to change for that alone, so the workflow is
  // sent, and its mark removed, only with its next change.
  p.workflow('a', wf('A', [start], { settings: { timeSavedMode: 'fixed' } }));
  p.workflow('b', wf('B', [start, set('More')]));
  const second = await quiet(() => deploy(p.root, e));
  assert.equal(second.said, '');
  assert.deepEqual(await marks(e), []);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}, ['2.14', '2.22']);

onEach('a refused timeSavedMode "fixed" needs no word', async (p, e) => {
  p.workflow('a', timed('A', 'fixed'));
  const { said } = await quiet(() => deploy(p.root, e));
  assert.equal(said, '');
  assert.deepEqual(puts(e), [['A', 'fixed'], ['A', undefined]]);
  assert.deepEqual(await marks(e), []);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}, ['2.14', '2.22']);

// The editor of an n8n before 2.33 can store the setting that its API refuses. Whatever
// n8n stores then, n8c cannot change it: said once, and no change after that.
onEach('a refused timeSavedMode settles as well when n8n stores another value', async (p, e) => {
  p.workflow('a', wf('A', [start]));
  p.workflow('b', wf('B', [start]));
  p.workflow('c', timed('C', 'dynamic'));
  await quiet(() => deploy(p.root, e));
  onN8n(e, 'A').settings.timeSavedMode = 'fixed';
  onN8n(e, 'B').settings.timeSavedMode = 'dynamic';
  onN8n(e, 'C').settings.timeSavedMode = 'dynamic';
  p.workflow('a', timed('A', 'dynamic'));
  p.workflow('b', timed('B', 'fixed'));
  p.workflow('c', wf('C', [start])); // taken out of the files: n8c would clear it with "fixed"
  const state = await plan(p.root, e);
  assert.deepEqual(changes(state), ['workflows:a:update', 'workflows:b:update', 'workflows:c:update']);
  assert.deepEqual(state.resources.map((r) => r.fields), [['settings.timeSavedMode'], ['settings.timeSavedMode'], ['settings.timeSavedMode']]);
  const { said } = await quiet(() => apply(p.root, e, state));
  assert.deepEqual(said.match(/workflow "\w" (was saved without settings\.timeSavedMode|keeps settings\.timeSavedMode "dynamic" on n8n)/g),
    ['workflow "A" was saved without settings.timeSavedMode', 'workflow "B" keeps settings.timeSavedMode "dynamic" on n8n', 'workflow "C" keeps settings.timeSavedMode "dynamic" on n8n']);
  assert.match(said, /so n8c cannot set it to "fixed"\. `n8c plan` does not list it as a change again\./);
  assert.deepEqual(['A', 'B', 'C'].map((n) => onN8n(e, n).settings.timeSavedMode), ['fixed', 'dynamic', 'dynamic']);
  assert.deepEqual(changes(await plan(p.root, e)), []);

  // Sent again for another change: still nothing to list, and nothing new to say for B.
  p.workflow('a', wf('A', [start, set('More')], { settings: { timeSavedMode: 'dynamic' } }));
  p.workflow('b', wf('B', [start, set('More')], { settings: { timeSavedMode: 'fixed' } }));
  const again = await quiet(() => deploy(p.root, e));
  assert.equal(again.said.match(/keeps settings\.timeSavedMode/g)?.length, 1);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}, ['2.14', '2.22']);

test('n8n 2.14 refuses a description and timeSavedMode: both are left out, with one request each', async () => {
  const p = project();
  try {
    const e = environment('2.14');
    for (const [id, name] of [['a', 'A'], ['b', 'B']]) p.workflow(id, timed(name, 'dynamic', { description: 'Text' }));
    const { said } = await quiet(() => deploy(p.root, e));
    assert.equal(puts(e).length, 4);
    assert.equal(said.match(/"A" was saved without its description/g)!.length, 1);
    assert.equal(said.match(/"A" was saved without settings\.timeSavedMode/g)!.length, 1);
    assert.deepEqual(changes(await plan(p.root, e)), []);

    // n8n is upgraded: the next update of a workflow brings the setting along.
    const newer = copy(e, '2.49');
    p.workflow('a', wf('A', [start, set('More')], { description: 'Text', settings: { timeSavedMode: 'dynamic' } }));
    await deploy(p.root, newer);
    assert.equal(onN8n(newer, 'A').settings.timeSavedMode, 'dynamic');
    assert.deepEqual(await marks(newer), ['b']);
    assert.deepEqual(changes(await plan(p.root, newer)), []);
  } finally { p.done(); }
});
