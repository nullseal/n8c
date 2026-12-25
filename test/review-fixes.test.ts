import { test } from 'node:test';
import assert from 'node:assert/strict';
import { explainCredentialError, pushCredential } from '../src/entities/credential.ts';
import { registerSecret } from '../src/mask.ts';
import { workspace } from './helpers/workspace.ts';
import { apply, deploy, environment, plan, project, set, start, wf, writes, changes } from './helpers/apply-harness.ts';

// Corrections found by the review of the multi-environment work: each test failed
// before its correction.

const cred = { name: 'Api', type: 'httpHeaderAuth', data: { name: 'X-Api-Key', value: 'token-for-the-api' } };
const using = () => set('Use', {}, { credentials: { httpHeaderAuth: { id: 'api', name: 'Api' } } });

test('a plan whose N8N_BASE names a forbidden host asks that host nothing before it refuses', async () => {
  const p = project();
  try {
    const e = environment('3.3', { name: 'staging' });
    p.credential('api', cred);
    p.workflow('main', wf('Main', [start]));
    p.overlay('staging', "export default { forbid: ['staging.example.com'] };\n");
    await assert.rejects(plan(p.root, e), /N8N_BASE: its host holds "staging\.example\.com"/);
    assert.deepEqual([e.fake.calls, e.fake.definitionReads()], [[], 0], 'not even a read: it carries the API key');
  } finally { p.done(); }
});

test('apply and restore --apply check N8N_BASE against the forbid of the overlay as it is now, before any request: forbid is not part of the plan\'s checksum', async (t) => {
  const w = await workspace(t);
  w.write('n8c/workflows/main/metadata.json', '{ "name": "Main" }\n');
  w.write('n8c/workflows/main/apply.ts', "export default { name: 'Main', nodes: [], connections: {} };\n");
  await w.cli('apply', '--force');
  const [release] = await w.store('default', (s) => s.listVersions('workflows'));
  await w.cli('plan');
  w.write('n8c.overlay.default.ts', "export default { forbid: ['def.example.com'] };\n");
  const from = w.n8n.default.calls.length;
  const reads = w.n8n.default.definitionReads();
  for (const args of [['apply'], ['apply', '--no-verify'], ['restore', release.versionId, '--apply']]) {
    assert.match(await w.fails(...args), /N8N_BASE: its host holds "def\.example\.com", which n8c\.overlay\.default\.ts forbids/);
  }
  assert.deepEqual(w.n8n.default.calls.slice(from).map((c) => `${c.method} ${c.path}`), [], 'not even a read: it carries the API key');
  assert.equal(w.n8n.default.definitionReads(), reads);
});

test('a credential mapped in the oldest form, a bare n8n ID, is planned as what apply does with it, and never made twice', async () => {
  const p = project();
  try {
    const e = environment('2.49', { projectId: 'P1' });
    p.credential('api', cred);
    p.workflow('main', wf('Main', [start, using()]));
    await deploy(p.root, e);
    // A database written by an old n8c: the credential maps to its bare ID.
    const id = (await e.store.getDefinitions('default', 'credentials')).api.id;
    await e.store.withTransaction((s) => e.store.putDefinitions('default', 'credentials', { api: id }, s));
    assert.deepEqual(changes(await plan(p.root, e)), [], 'it is there, unchanged');
    p.credential('api', { ...cred, data: { ...cred.data, value: 'a-new-token-value' } });
    const state = await plan(p.root, e);
    assert.deepEqual(changes(state), ['credentials:api:update']);
    const from = e.fake.calls.length;
    const done = await apply(p.root, e, state);
    assert.deepEqual(done.applied!.failed, []);
    assert.deepEqual(writes(e, from), ['PATCH Api']);
    assert.equal(e.fake.credentials.size, 1);
  } finally { p.done(); }
});

test('the missing fields of a refused credential are read from what n8n said, and only masked text is shown', async () => {
  // A secret whose value is also a word of n8n's message: masked, the message no
  // longer says which field is missing.
  registerSecret('requires');
  registerSecret('the-client-secret');
  const raw = 'request.body.data requires property "clientSecret" (sent "the-client-secret")';
  assert.equal(explainCredentialError('Api', 'oAuth2Api', true, raw), 'credential "Api" (oAuth2Api): n8n rejected `data` — missing required field(s): clientSecret.');
  assert.equal(explainCredentialError('Api', 'oAuth2Api', false, raw), 'credential "Api": request.body.data *** property "clientSecret" (sent "***")');
  // Through a push: n8n refuses the update, and again without data.
  const e = environment('3.3');
  const id = (await e.ctx.n8n.createCredential({ name: 'Api', type: 'oAuth2Api', data: { clientId: 'abcd' } })).id;
  e.fake.fail({ method: 'PATCH', path: /credentials/ }, { status: 400, body: { message: raw } }, 2);
  const error = console.error;
  console.error = () => {};
  try {
    await assert.rejects(pushCredential(e.ctx, { name: 'Api', body: { name: 'Api', type: 'oAuth2Api', data: { clientId: 'abcd' } } }, String(id)),
      (err: any) => { assert.equal(err.message, 'credential "Api" (oAuth2Api): n8n rejected `data` — missing required field(s): clientSecret.'); return true; });
  } finally { console.error = error; }
});

test('restore --apply saves its progress as apply does: a run that dies after n8n made a workflow makes no second one', async (t) => {
  const w = await workspace(t);
  w.write('n8c/workflows/main/metadata.json', '{"name":"Main"}\n');
  w.write('n8c/workflows/main/apply.ts', "export default { name: 'Main', active: false, nodes: [], connections: {} };\n");
  await w.cli('plan');
  await w.cli('apply', '-m', 'r1');
  const release = (await w.store('default', (s) => s.listVersions('workflows'))).at(-1)!.versionId;
  const fake = w.n8n.default;
  fake.workflows.clear();
  // n8n makes the workflow, and the process dies before its answer arrives.
  const send = fake.fetch;
  let made = () => {};
  const reached = new Promise<void>((r) => { made = r; });
  fake.fetch = (async (url: any, init: any) => {
    const answer = await send(url, init);
    if (init?.method !== 'POST' || !String(url).endsWith('/api/v1/workflows')) return answer;
    made();
    return new Promise(() => {});
  }) as typeof fetch;
  void w.cli('restore', release, '--apply').catch(() => {});
  await reached;
  fake.fetch = send;
  const saved = JSON.parse(w.read('.states/n8c.state.json'));
  assert.ok(saved.resources.find((r: any) => r.localId === 'main').startedAt, 'the state on disk says the create was out');
  await w.cli('apply');
  assert.deepEqual([...fake.workflows.values()].map((x) => x.name), ['Main']);
});

test('a pull leaves n8c/workflow-ids.json alone when only its line endings differ, as after a Windows checkout', async (t) => {
  const w = await workspace(t);
  await w.workflow('default', 'AFirst0000000000', { name: 'First', nodes: [] }, 'first');
  await w.cli('pull', '-y');
  const crlf = w.read('n8c/workflow-ids.json').replace(/\n/g, '\r\n');
  w.write('n8c/workflow-ids.json', crlf);
  await w.cli('pull', '-y');
  assert.equal(w.read('n8c/workflow-ids.json'), crlf);
});
