import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyFromState } from '../src/engine/apply-state.ts';
import { computePlan, type State } from '../src/engine/state.ts';
import type { FakeN8nVersion } from './helpers/fake-n8n.ts';
import { apply, call, changes, deploy, environment, failOn, idOf, onError, onN8n, plan, project, ref, savedState, set, start, wf, writes, type Env } from './helpers/apply-harness.ts';

// What one apply sends, in which order, and what it does with the rest when a part
// fails. Stopping and going on: test/apply-resume.test.ts.

const VERSIONS: FakeN8nVersion[] = ['2.14', '2.22', '2.49', '3.3'];
const errorsOf = (s: State) => Object.fromEntries(s.applied!.failed.map((f) => [f.localId, f.error]));
const cred = { name: 'Api', type: 'httpHeaderAuth', data: { name: 'X-Api-Key', value: 'token-for-the-api' } };
const using = (extra: any = {}) => set('Use', {}, { credentials: { httpHeaderAuth: { id: 'api', name: 'Api' } }, ...extra });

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
