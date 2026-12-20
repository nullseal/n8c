import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workspace, node, code, type EnvName, type Workspace } from './helpers/workspace.ts';
import type { FakeN8n } from './helpers/fake-n8n.ts';

// One tree of files, two environments, through the real commands: "default" and
// "prod", each with its own fake n8n and its own SQLite database (see workspace.ts).

const ref = (localId: string) => `{{n8c:workflow:${localId}}}`;
const at = { typeVersion: 1, position: [0, 0] };
const start = { id: 'id-Start', name: 'Start', type: 'n8n-nodes-base.executeWorkflowTrigger', ...at, parameters: {} };
const schedule = { id: 'id-Every hour', name: 'Every hour', type: 'n8n-nodes-base.scheduleTrigger', ...at, parameters: {} };
const onError = { id: 'id-On Error', name: 'On Error', type: 'n8n-nodes-base.errorTrigger', ...at, parameters: {} };
const callOf = (localId: string, extra: any = {}) => node(`Call ${localId}`, { workflowId: { __rl: true, value: ref(localId), mode: 'id' } }, { type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2, ...extra });
const http = node('Fetch', { url: 'https://api.staging.example.com/v1/items' }, { type: 'n8n-nodes-base.httpRequest', typeVersion: 4, credentials: { httpHeaderAuth: { id: 'api', name: 'Api' } } });
const wf = (name: string, nodes: any[], extra: any = {}) => ({ name, active: true, nodes, connections: {}, settings: { executionOrder: 'v1' }, ...extra });

const json = (v: unknown) => JSON.stringify(v, null, 2);
function workflowFile(w: Workspace, localId: string, body: any): void {
  w.write(`n8c/workflows/${localId}/metadata.json`, json({ name: body.name }) + '\n');
  w.write(`n8c/workflows/${localId}/apply.ts`, `export default ${json(body)};\n`);
}
function credentialFile(w: Workspace): void {
  w.write('n8c/credentials/api/metadata.json', json({ name: 'Api' }) + '\n');
  w.write('n8c/credentials/api/apply.ts', "export default ({ vars }) => ({ name: 'Api', type: 'httpHeaderAuth', data: { name: 'X-Api-Key', value: vars.require('API_TOKEN') } });\n");
}
const overlay = (w: Workspace, env: EnvName, value: unknown) => w.write(`n8c.overlay.${env}.ts`, `export default ${json(value)};\n`);

// The shared tree: Main calls Sub and uses Api, Errors handles Main's errors, Ping and
// Pong call each other, Report runs on its own, and Prod Only is excluded in "default".
function tree(w: Workspace): void {
  credentialFile(w);
  workflowFile(w, 'main', wf('Main', [schedule, callOf('sub'), http, code('Table', "return [{ json: { api: 'https://api.staging.example.com' } }];")], {
    description: 'The entry point', settings: { executionOrder: 'v1', errorWorkflow: ref('errors') },
  }));
  workflowFile(w, 'sub', wf('Sub', [start, node('Work')]));
  workflowFile(w, 'errors', wf('Errors', [onError, node('Tell')]));
  workflowFile(w, 'ping', wf('Ping', [start, callOf('pong')]));
  workflowFile(w, 'pong', wf('Pong', [start, callOf('ping')]));
  workflowFile(w, 'report', wf('Report', [schedule, node('Count')]));
  workflowFile(w, 'prod-only', wf('Prod Only', [schedule, callOf('sub')]));
  overlay(w, 'default', { exclude: ['prod-only'] });
  // Production: its own address, time zone and token, Report switched off there.
  overlay(w, 'prod', {
    replace: { 'https://api.staging.example.com': 'https://api.example.com' },
    settings: { timezone: 'Europe/Berlin' },
    active: { report: false },
    forbid: ['staging.example.com', 'def.example.com'],
  });
}

// Two environments on two n8n versions, with the tree written and the tokens in place.
async function twoEnvironments(t: any, versions: { default?: any; prod?: any } = { default: '2.22', prod: '2.49' }) {
  const w = await workspace(t, { workflowRefs: 'token', n8nVersion: '2' }, versions);
  w.variable('default', 'API_TOKEN', 'token-of-staging-0001');
  w.variable('prod', 'API_TOKEN', 'token-of-prod-0002');
  tree(w);
  return w;
}

const sendsNothing = /Plan: 0 to create, 0 to update, 0 to destroy\./;
const byName = (fake: FakeN8n, name: string) => {
  const rows = [...fake.workflows.values()].filter((x) => x.name === name);
  assert.equal(rows.length, 1, `${fake.base} has ${rows.length} workflows named "${name}"`);
  return rows[0];
};
const names = (fake: FakeN8n) => [...fake.workflows.values()].map((x) => x.name).sort();
const idsOf = (fake: FakeN8n) => [...fake.workflows.keys(), ...fake.credentials.keys()];
const writesTo = (fake: FakeN8n) => fake.calls.filter((c) => c.method !== 'GET');
const deploy = async (w: Workspace, ...env: string[]) => {
  await w.cli(...env, 'plan');
  const out = await w.cli(...env, 'apply');
  assert.match(out, /Apply complete: \d+ applied, 0 failed\./);
  assert.equal(process.exitCode ?? 0, 0);
};

// ---- an empty second instance, filled in one apply ----------------------------------

test('one tree on n8n 2.22 and 2.49: each empty instance is filled in one apply, with its own IDs and values, and the next plans are empty', async (t) => {
  const w = await twoEnvironments(t);
  const files = w.files('.');
  await deploy(w);
  await deploy(w, '-e', 'prod');
  for (const env of [[], ['-e', 'prod']]) assert.match(await w.cli(...env, 'plan'), sendsNothing);
  const { default: def, prod } = w.n8n;

  assert.deepEqual(names(def), ['Errors', 'Main', 'Ping', 'Pong', 'Report', 'Sub']);
  assert.deepEqual(names(prod), ['Errors', 'Main', 'Ping', 'Pong', 'Prod Only', 'Report', 'Sub']);
  // Each n8n got its own IDs, and never one of the other's.
  for (const [to, from] of [[prod, def], [def, prod]]) {
    const sent = JSON.stringify(to.calls.map((c) => c.body ?? null));
    for (const id of idsOf(from)) assert.ok(!sent.includes(id), `${to.base} was sent ${id}, an ID of ${from.base}`);
  }
  // The references: each n8n's own IDs, in a call and in the error workflow setting.
  for (const fake of [def, prod]) {
    const main = byName(fake, 'Main');
    assert.equal(main.nodes.find((n: any) => n.name === 'Call sub').parameters.workflowId.value, byName(fake, 'Sub').id);
    assert.equal(main.settings.errorWorkflow, byName(fake, 'Errors').id);
    assert.equal(byName(fake, 'Ping').nodes[1].parameters.workflowId.value, byName(fake, 'Pong').id);
    assert.equal(byName(fake, 'Pong').nodes[1].parameters.workflowId.value, byName(fake, 'Ping').id);
    // Every workflow in the circle is published, with its call enabled.
    for (const name of ['Ping', 'Pong']) {
      const row = byName(fake, name);
      assert.notEqual(row.activeVersionId, null, `${name} is published on ${fake.base}`);
      assert.equal(row.activeVersionId, row.versionId, `${name} runs its final version on ${fake.base}`);
      assert.equal(row.nodes[1].disabled, undefined);
    }
    // 2.22 refuses a description when creating: the content update carries it.
    assert.equal(main.description?.replace(/\s*\[n8c-managed\]\s*/, ''), 'The entry point');
  }
  // Production's own values.
  const [dMain, pMain] = [byName(def, 'Main'), byName(prod, 'Main')];
  assert.equal(dMain.nodes.find((n: any) => n.name === 'Fetch').parameters.url, 'https://api.staging.example.com/v1/items');
  assert.equal(pMain.nodes.find((n: any) => n.name === 'Fetch').parameters.url, 'https://api.example.com/v1/items');
  assert.equal(pMain.nodes.find((n: any) => n.name === 'Table').parameters.jsCode, "return [{ json: { api: 'https://api.example.com' } }];");
  assert.equal(dMain.settings.timezone, undefined);
  assert.equal(pMain.settings.timezone, 'Europe/Berlin');
  assert.notEqual(byName(def, 'Report').activeVersionId, null);
  assert.equal(byName(prod, 'Report').activeVersionId, null, 'Report is off in production');
  assert.deepEqual([...def.credentials.values()].map((c) => c.data.value), ['token-of-staging-0001']);
  assert.deepEqual([...prod.credentials.values()].map((c) => c.data.value), ['token-of-prod-0002']);
  assert.equal(pMain.nodes.find((n: any) => n.name === 'Fetch').credentials.httpHeaderAuth.id, [...prod.credentials.keys()][0]);
  // The shared files are byte for byte what they were; only states and databases are new.
  const changed = Object.entries(w.files('.')).filter(([f, text]) => files[f] !== text).map(([f]) => f);
  assert.deepEqual(changed.filter((f) => !f.endsWith('.sqlite') && !f.startsWith('./.states/')), []);
  // Each database knows its own environment's IDs only.
  for (const env of ['default', 'prod'] as const) {
    const fake = w.n8n[env];
    const ids = await w.store(env, async (s) => ({ ...(await s.getDefinitions(env, 'workflows')) }));
    for (const [localId, id] of Object.entries(ids)) assert.ok(fake.workflows.has(String(id)), `${env}: ${localId} → ${id}`);
    assert.deepEqual(await w.store(env, (s) => s.definitionEnvs()), [env]);
  }
});

test('the same tree on two instances of one n8n version (3.3), with different IDs and no ID crossing over', async (t) => {
  const w = await twoEnvironments(t, {});
  w.write('n8c.config.json', json({ database: 'sqlite', workflowRefs: 'token' }) + '\n');
  await deploy(w);
  await deploy(w, '-e', 'prod');
  for (const env of [[], ['-e', 'prod']]) assert.match(await w.cli(...env, 'plan'), sendsNothing);
  const { default: def, prod } = w.n8n;
  assert.ok(idsOf(def).every((id) => id.startsWith('Def')) && idsOf(prod).every((id) => id.startsWith('Prod')));
  for (const [to, from] of [[prod, def], [def, prod]]) {
    const sent = JSON.stringify(to.calls.map((c) => c.body ?? null));
    for (const id of idsOf(from)) assert.ok(!sent.includes(id), `${to.base} was sent ${id}`);
  }
  // A change in the files reaches both, each with its own IDs again.
  workflowFile(w, 'sub', wf('Sub', [start, node('Work'), node('More')]));
  await deploy(w);
  await deploy(w, '-e', 'prod');
  for (const fake of [def, prod]) assert.deepEqual(byName(fake, 'Sub').nodes.map((n: any) => n.name), ['Start', 'Work', 'More']);
  assert.match(await w.cli('-e', 'prod', 'plan'), sendsNothing);
});

// ---- stopped and run again ------------------------------------------------------

test('an apply that loses the answer to a create and cannot look it up stops that part; the next run makes nothing twice', async (t) => {
  const w = await twoEnvironments(t);
  await deploy(w);
  const prod = w.n8n.prod;
  const send = prod.fetch;
  let creates = 0;
  let listFails = false;
  prod.fetch = (async (url: any, init: any) => {
    const path = new URL(String(url)).pathname;
    if (listFails && init?.method === 'GET' && path === '/api/v1/workflows') { listFails = false; return new Response('{"message":"busy"}', { status: 503 }); }
    const answer = await send(url, init);
    // The third new workflow: n8n makes it, and its answer never arrives.
    if (init?.method === 'POST' && path === '/api/v1/workflows' && ++creates === 3) { listFails = true; throw new TypeError('fetch failed'); }
    return answer;
  }) as typeof fetch;
  await w.cli('-e', 'prod', 'plan');
  const first = await w.cli('-e', 'prod', 'apply');
  assert.equal(process.exitCode, 1);
  process.exitCode = undefined;
  assert.match(first, /failed ✗ workflow Ping — fetch failed — n8n GET \/api\/v1\/workflows -> 503 \{"message":"busy"\} — n8n may have made workflow "Ping" already: run `n8c apply` again, and it looks for it first/);
  assert.match(first, /Apply complete: \d+ applied, [1-9]\d* failed\./);
  const made = names(prod);
  assert.equal(new Set(made).size, made.length, 'no name twice after the first run');
  prod.fetch = send;
  // The same plan, run again: what n8n made is found, not made again.
  const second = await w.cli('-e', 'prod', 'apply');
  assert.match(second, /resuming this plan/);
  assert.match(second, /Apply complete: \d+ applied, 0 failed\./);
  assert.deepEqual(names(prod), ['Errors', 'Main', 'Ping', 'Pong', 'Prod Only', 'Report', 'Sub']);
  assert.equal(prod.credentials.size, 1);
  assert.match(await w.cli('-e', 'prod', 'plan'), sendsNothing);
});

test('an apply killed right after n8n made a workflow: the next apply finds it instead of making a second one', async (t) => {
  const w = await twoEnvironments(t);
  const prod = w.n8n.prod;
  const send = prod.fetch;
  let creates = 0;
  let died = () => {};
  const dead = new Promise<void>((r) => { died = r; });
  prod.fetch = (async (url: any, init: any) => {
    const answer = await send(url, init);
    if (init?.method === 'POST' && new URL(String(url)).pathname === '/api/v1/workflows' && ++creates === 2) { died(); return new Promise(() => {}); }
    return answer;
  }) as typeof fetch;
  await w.cli('-e', 'prod', 'plan');
  void w.cli('-e', 'prod', 'apply').catch(() => {});
  await dead;
  prod.fetch = send;
  assert.equal(prod.workflows.size, 2);
  const out = await w.cli('-e', 'prod', 'apply');
  assert.match(out, /Apply complete: \d+ applied, 0 failed\./);
  assert.deepEqual(names(prod), ['Errors', 'Main', 'Ping', 'Pong', 'Prod Only', 'Report', 'Sub']);
  assert.match(await w.cli('-e', 'prod', 'plan'), sendsNothing);
});

// ---- a workflow of one environment ----------------------------------------------

test('a workflow only production has: excluded in default, deployed in prod, and its folder stays through a pull from each', async (t) => {
  const w = await twoEnvironments(t, {});
  w.write('n8c.config.json', json({ database: 'sqlite', workflowRefs: 'token' }) + '\n');
  await deploy(w);
  await deploy(w, '-e', 'prod');
  const folder = w.files('n8c/workflows/prod-only');
  assert.equal(w.n8n.default.workflows.size, 6);
  assert.doesNotMatch(await w.cli('plan', '--destroy'), /Prod Only/);
  assert.ok(byName(w.n8n.prod, 'Prod Only'));
  await w.cli('pull', '-y');
  assert.deepEqual(w.files('n8c/workflows/prod-only'), folder, 'pull from default');
  await w.cli('-e', 'prod', 'pull');
  assert.deepEqual(w.files('n8c/workflows/prod-only'), folder, 'pull from prod');
  await w.cli('pull', '-y', '--force');
  assert.deepEqual(w.files('n8c/workflows/prod-only'), folder, 'pull --force from default');
  for (const env of [[], ['-e', 'prod']]) assert.match(await w.cli(...env, 'plan'), sendsNothing);
});

test('what an environment excludes is never written or deleted, also by apply --force --destroy', async (t) => {
  const w = await twoEnvironments(t, {});
  w.write('n8c.config.json', json({ database: 'sqlite', workflowRefs: 'token' }) + '\n');
  await deploy(w, '-e', 'prod');
  // Report becomes production's own business, changed there by hand.
  const report = byName(w.n8n.prod, 'Report');
  report.nodes[1].parameters = { by: 'hand' };
  overlay(w, 'prod', { exclude: ['report'], replace: { 'https://api.staging.example.com': 'https://api.example.com' }, settings: { timezone: 'Europe/Berlin' } });
  const from = w.n8n.prod.calls.length;
  const out = await w.cli('-e', 'prod', 'apply', '--force', '--destroy');
  assert.doesNotMatch(out, /Report/);
  assert.ok(!w.n8n.prod.calls.slice(from).some((c) => c.method !== 'GET' && c.path.includes(report.id)), 'nothing was sent to Report');
  assert.deepEqual(byName(w.n8n.prod, 'Report').nodes[1].parameters, { by: 'hand' });
  assert.equal(byName(w.n8n.prod, 'Report').isArchived, false);
});

// ---- what stops a plan ------------------------------------------------------------

test('a missing variable stops the plan, and so do a call to an excluded workflow, an unresolved ID and forbidden text, all named at once; nothing is sent', async (t) => {
  const w = await twoEnvironments(t, {});
  w.write('n8c.config.json', json({ database: 'sqlite', workflowRefs: 'token' }) + '\n');
  const env = w.read('.env.prod');
  w.write('.env.prod', env.replace(/^API_TOKEN=.*\n/m, ''));
  // A file that cannot be evaluated stops the plan before anything else is looked at.
  assert.equal(await w.fails('-e', 'prod', 'plan'), 'credentials/api: variable API_TOKEN is not set in .env.prod: set it there');
  w.write('.env.prod', env);
  workflowFile(w, 'report', wf('Report', [schedule, node('Count'), code('Note', "// copied from https://def.example.com/workflow/1\nreturn [];"),
    node('Other', { workflowId: { __rl: true, value: 'NotAnyWorkflow01', mode: 'id' } }, { type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2 })]));
  overlay(w, 'prod', { exclude: ['sub'], replace: { 'https://api.staging.example.com': 'https://api.example.com' }, forbid: ['def.example.com'] });
  const message = await w.fails('-e', 'prod', 'plan');
  for (const line of [/workflow "main".*"sub"/, /workflow "prod-only".*"sub"/, /workflow "report": node "Note": parameters\.jsCode: holds "def\.example\.com"/, /workflow "report".*NotAnyWorkflow01/]) {
    assert.match(message, line);
  }
  assert.deepEqual(writesTo(w.n8n.prod), []);
  assert.throws(() => w.read('.states/n8c.state.prod.json'), /ENOENT/);
});

// ---- moving a copied production tree to the overlay ---------------------------------

test('a production database that already maps the same folders plans as no change once its copied tree becomes the shared one with an overlay', async (t) => {
  const w = await twoEnvironments(t, {});
  w.write('n8c.config.json', json({ database: 'sqlite', workflowRefs: 'token' }) + '\n');
  // Before: production had a copy of the tree with its values written into the files.
  overlay(w, 'prod', {});
  const copied = (text: string) => text.split('https://api.staging.example.com').join('https://api.example.com');
  for (const [file, text] of Object.entries(w.files('n8c/workflows'))) {
    const body = text.startsWith('export default {') ? copied(text).replace('"executionOrder": "v1"', '"executionOrder": "v1",\n    "timezone": "Europe/Berlin"') : text;
    w.write(file, file.includes('/report/') ? body.replace('"active": true', '"active": false') : body);
  }
  await deploy(w, '-e', 'prod');
  const ids = [...w.n8n.prod.workflows.keys()];
  // After: the shared tree, and production's differences in its overlay.
  tree(w);
  const out = await w.cli('-e', 'prod', 'plan');
  assert.match(out, sendsNothing);
  assert.deepEqual([...w.n8n.prod.workflows.keys()], ids);
  assert.deepEqual(writesTo(w.n8n.default), []);
});
