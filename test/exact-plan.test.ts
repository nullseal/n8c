import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removedFromFiles, prepareWorkflow } from '../src/entities/workflow.ts';
import { computePlan, desiredBundleChecksum, type State } from '../src/engine/state.ts';
import { applyFromState } from '../src/engine/apply-state.ts';
import { readTree } from '../src/engine/apply.ts';
import { checksum } from '../src/checksum.ts';
import { MemoryStore } from '../src/store/memory.ts';
import { SqliteStore } from '../src/store/sqlite.ts';
import { createN8nClient } from '../src/n8n/index.ts';
import { createVars } from '../src/vars.ts';
import { fakeN8n, type FakeN8n } from './helpers/fake-n8n.ts';

// ---- a project, its environments, and a fake n8n for each -----------------------

const EXEC = 'n8n-nodes-base.executeWorkflow';
const exec = (name: string, workflowId: unknown, extra: any = {}) => ({ id: `id-${name}`, name, type: EXEC, typeVersion: 1, position: [0, 0], parameters: { workflowId }, ...extra });
const node = (name: string, parameters: any = {}, extra: any = {}) => ({ id: `id-${name}`, name, type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters, ...extra });
const trigger = { id: 'id-Start', name: 'Start', type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1, position: [0, 0], parameters: {} };

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'n8c-exact-'));
  const root = join(dir, 'n8c');
  mkdirSync(root, { recursive: true });
  const write = (file: string, text: string) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text); };
  return {
    dir, root, write,
    workflow: (id: string, body: any) => {
      write(join(root, 'workflows', id, 'metadata.json'), JSON.stringify({ name: body.name }));
      write(join(root, 'workflows', id, 'apply.ts'), `export default ${JSON.stringify(body)};\n`);
    },
    credential: (id: string, body: any) => {
      write(join(root, 'credentials', id, 'metadata.json'), JSON.stringify({ name: body.name }));
      write(join(root, 'credentials', id, 'apply.ts'), `export default ${JSON.stringify(body)};\n`);
    },
    overlay: (env: string, text: string) => write(join(dir, `n8c.overlay.${env}.ts`), text),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// One environment: its own database and its own n8n, as n8c would build them.
function environment(name: string, idPrefix: string, vars: Record<string, string> = {}) {
  const fake = fakeN8n({ base: `https://${idPrefix.toLowerCase()}.example.com`, version: '3.3', idPrefix });
  const store = new MemoryStore();
  const ctx: any = {
    env: name, encrypted: false, isDefaultEnv: name === 'default',
    n8n: createN8nClient('3', fake.base, 'test-key', fake.fetch),
    n8nHost: new URL(fake.base).host, databaseId: `db-${name}`,
    files: { env: name, vars: createVars(vars, name === 'default' ? '.env' : `.env.${name}`) },
    getDefinitions: (k: string) => store.getDefinitions(name, k),
  };
  return { name, fake, store, ctx };
}
type Env = ReturnType<typeof environment>;

async function plan(root: string, e: Env, opts: { destroy?: boolean } = {}): Promise<{ state: State; warnings: string[] }> {
  const warnings: string[] = [];
  const state = await computePlan(e.store, root, e.ctx, { destroy: !!opts.destroy, version: '0', onWarning: (m) => warnings.push(m) });
  return { state, warnings };
}
// Plan and apply once; everything must go through.
async function deploy(root: string, e: Env): Promise<void> {
  const { state } = await plan(root, e);
  assert.deepEqual((await applyFromState(e.store, root, e.ctx, state)).applied!.failed, []);
}
const row = (state: State, kind: string, localId: string) => state.resources.find((r) => r.kind === kind && r.localId === localId)!;
const onServer = (e: Env, name: string) => [...e.fake.workflows.values()].find((w) => w.name === name);
const idOf = async (e: Env, localId: string) => String((await e.store.getDefinitions(e.name, 'workflows'))[localId]);

test('removedFromFiles: what the last version had, the files dropped and n8n still has', () => {
  const previous = {
    description: 'Handles refunds', nodeGroups: [{ id: 'g' }],
    settings: { errorWorkflow: 'X', timezone: 'Europe/Berlin', executionTimeout: 300, saveManualExecutions: true, callerPolicy: 'any' },
  };
  const sent = { settings: { callerPolicy: 'any' } };
  const server = {
    description: 'Handles refunds\n[n8c-managed]', nodeGroups: [{ id: 'g' }],
    settings: { errorWorkflow: 'X', executionTimeout: 300, saveManualExecutions: true, callerPolicy: 'any', binaryMode: 'default' },
  };
  assert.deepEqual(removedFromFiles(previous, sent, server), {
    unset: ['executionTimeout', 'errorWorkflow'],
    kept: ['settings.saveManualExecutions', 'description', 'nodeGroups'],
  });
  assert.deepEqual(removedFromFiles(undefined, sent, server), { unset: [], kept: [] }, 'no last version: nothing was removed');
  assert.deepEqual(removedFromFiles(previous, sent, undefined), { unset: [], kept: [] }, 'not on n8n: nothing to keep');
  assert.deepEqual(removedFromFiles({ description: '[n8c-managed]', nodeGroups: [] }, {}, { description: 'x', nodeGroups: [{}] }), { unset: [], kept: [] },
    'the marker alone and an empty nodeGroups are nothing to remove');
});

test('prepareWorkflow: a setting the files dropped is cleared where n8n lets it be', async () => {
  const p = project();
  try {
    const e = environment('default', 'Def');
    await readTree(p.root, e.ctx, {}, ['workflows']);
    const previous = { name: 'W', nodes: [], connections: {}, settings: { errorWorkflow: 'DefHandler00001', timezone: 'Europe/Berlin', executionTimeout: 300, saveManualExecutions: true } };
    const server = { settings: { errorWorkflow: 'DefHandler00001', timezone: 'Europe/Berlin', saveManualExecutions: true } };
    const r = await prepareWorkflow(e.ctx, 'w', { name: 'W', nodes: [], connections: {} }, {}, { plan: true, previous, server });
    assert.deepEqual(r.body.settings, { errorWorkflow: 'DEFAULT', timezone: 'DEFAULT' }, 'executionTimeout is not on n8n any more; saveManualExecutions n8n keeps');
    const settingsAsString = await prepareWorkflow(e.ctx, 'w', { name: 'W', nodes: [], connections: {}, settings: 'none' }, {}, { plan: true, previous, server });
    assert.equal(settingsAsString.body.settings, 'none', 'nothing is put into settings that are not an object');
    // timeSavedMode: "fixed" is n8n's default, and what clears "dynamic".
    const timed = { name: 'W', nodes: [], connections: {}, settings: { timeSavedMode: 'dynamic' } };
    const mode = async (onN8n: unknown) => (await prepareWorkflow(e.ctx, 'w', { name: 'W', nodes: [], connections: {} }, {}, { plan: true, previous: timed, server: { settings: onN8n } })).body.settings;
    assert.deepEqual(await mode({ timeSavedMode: 'dynamic' }), { timeSavedMode: 'fixed' });
    assert.deepEqual(await mode({}), {}, 'an n8n that never stored it is sent nothing');
    assert.deepEqual(removedFromFiles(timed, { settings: {} }, { settings: { timeSavedMode: 'fixed' } }), { unset: ['timeSavedMode'], kept: [] }, 'not reported as kept');
  } finally { p.done(); }
});

test('the same tree planned for two n8n instances: each gets its own IDs, and n8n\'s own keys are not changes', async () => {
  const p = project();
  try {
    p.workflow('child', { name: 'Child', nodes: [trigger], connections: {} });
    p.workflow('main', { name: 'Main', connections: {}, nodes: [
      exec('Call', '{{n8c:workflow:child}}'),
      // n8n gives each of these a webhookId, and every node an id when it has none.
      { name: 'Hook', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], parameters: { path: 'orders' } },
      { name: 'Form', type: 'n8n-nodes-base.formTrigger', typeVersion: 2.2, position: [0, 0], parameters: {} },
      { name: 'Chat', type: '@n8n/n8n-nodes-langchain.chatTrigger', typeVersion: 1.1, position: [0, 0], parameters: {} },
      { name: 'Mcp', type: '@n8n/n8n-nodes-langchain.mcpTrigger', typeVersion: 2, position: [0, 0], parameters: {} },
      { name: 'Wait', type: 'n8n-nodes-base.wait', typeVersion: 1.1, position: [0, 0], parameters: {} },
    ] });
    const def = environment('default', 'Def');
    const stg = environment('staging', 'Stg');
    for (const e of [def, stg]) {
      await deploy(p.root, e);
      const child = await idOf(e, 'child');
      assert.ok(child.startsWith(e.name === 'default' ? 'Def' : 'Stg'), child);
      const main = onServer(e, 'Main');
      assert.equal(main.nodes.find((n: any) => n.name === 'Call').parameters.workflowId, child, `${e.name} calls its own child`);
      assert.ok(main.nodes.every((n: any) => n.id), 'n8n gave every node an id');
      assert.equal(main.nodes.filter((n: any) => n.webhookId).length, 5, 'and a webhookId to each node with webhooks');
      const { state } = await plan(p.root, e);
      assert.deepEqual(state.resources.map((r) => [r.localId, r.action]), [['child', 'noop'], ['main', 'noop']], e.name);
      assert.deepEqual(state.target, { env: e.name, n8nHost: `${e.name === 'default' ? 'def' : 'stg'}.example.com`, databaseId: `db-${e.name}` });
      assert.deepEqual(row(state, 'workflows', 'main').refs, { uses: ['child'], blocksPublish: ['child'] });
    }
  } finally { p.done(); }
});

test('a tree with raw IDs and no overlay plans as before: the same rows, checksums and pushed body', async () => {
  const p = project();
  try {
    const def = environment('default', 'Def');
    p.workflow('child', { name: 'Child', nodes: [trigger], connections: {} });
    await deploy(p.root, def);
    const child = await idOf(def, 'child');
    // As pulled from the default environment: its raw n8n ID, no token, no overlay.
    const body = { name: 'Main', nodes: [exec('Call', child), node('Set', { x: 1 })], connections: {}, settings: { executionOrder: 'v1' } };
    p.workflow('main', body);
    await deploy(p.root, def);
    assert.equal(onServer(def, 'Main').nodes[0].parameters.workflowId, child, 'the raw ID is sent as written');
    const before = (await plan(p.root, def)).state;
    assert.deepEqual(row(before, 'workflows', 'main').toChecksum, checksum(body), 'the checksum of the body as written');
    p.workflow('main', { ...body, nodes: [exec('Call', child), node('Set', { x: 2 })] });
    const { state } = await plan(p.root, def);
    const { kind, localId, name, action, fromChecksum, toChecksum, nodes, fields, setActive } = row(state, 'workflows', 'main');
    assert.deepEqual({ kind, localId, name, action, fromChecksum, toChecksum, nodes, fields, setActive }, {
      kind: 'workflows', localId: 'main', name: 'Main', action: 'update',
      fromChecksum: checksum({ ...body, nodes: [exec('Call', child), node('Set', { x: 2 })] }),
      toChecksum: checksum({ ...body, nodes: [exec('Call', child), node('Set', { x: 2 })] }),
      nodes: [{ name: 'Set', status: 'changed' }], fields: undefined, setActive: undefined,
    });
  } finally { p.done(); }
});

test('what the overlay excludes is left out of the plan entirely, also with --destroy: workflows, credentials, prompts and prompt contents', async () => {
  const p = project();
  const leaf = (dir: string, id: string) => {
    p.write(join(p.root, dir, id, 'metadata.json'), JSON.stringify({ name: id }));
    p.write(join(p.root, dir, id, 'apply.ts'), `export default { key: '${id}', content: 'text' };\n`);
  };
  // Every kind gets three entities, all deployed: one kept, one whose folder goes, one excluded.
  const ids = (what: string) => [`wf-${what}`, `cred-${what}`, `prompt-${what}`, `content-${what}`] as const;
  const dirs = ['workflows', 'credentials', 'prompts', 'prompt-contents'];
  try {
    const stg = environment('staging', 'Stg');
    for (const what of ['kept', 'gone', 'excluded', 'archived']) {
      const [wf, cred, prompt, content] = ids(what);
      p.workflow(wf, { name: wf, nodes: [node('Set')], connections: {} });
      p.credential(cred, { name: cred, type: 'httpHeaderAuth', data: { name: 'X-Api-Key', value: `${cred}-token` } });
      leaf('prompts', prompt);
      leaf('prompt-contents', content);
    }
    await deploy(p.root, stg);
    for (const [i, id] of ids('gone').entries()) rmSync(join(p.root, dirs[i], id), { recursive: true });
    Object.assign(onServer(stg, 'wf-archived'), { isArchived: true });
    const out = [...ids('excluded'), ...ids('archived')];
    p.overlay('staging', `export default { exclude: ${JSON.stringify(out)} };\n`);
    for (const [i, id] of ids('excluded').entries()) p.write(join(p.root, dirs[i], id, 'apply.ts'), "throw new Error('excluded files are not evaluated');\n");

    const rows = (state: State) => state.resources.map((r) => [r.kind, r.localId, r.action]);
    const kinds = ['workflows', 'credentials', 'prompts', 'promptContents'];
    const order = ['prompts', 'promptContents', 'credentials', 'workflows'];
    const expected = (what: string, action: string) => order.map((k) => [k, ids(what)[kinds.indexOf(k)], action]);
    const { state } = await plan(p.root, stg);
    assert.deepEqual(rows(state), expected('kept', 'noop'));
    assert.deepEqual(state.orphans!.map((o) => [o.kind, o.localId]), expected('gone', '').map(([k, id]) => [k, id]), 'a folder that is gone is still reported');
    const destroy = (await plan(p.root, stg, { destroy: true })).state;
    assert.deepEqual(rows(destroy).sort(), [...expected('kept', 'noop'), ...expected('gone', 'delete')].sort(), 'and it alone is deleted');
    assert.deepEqual(destroy.summary, { create: 0, update: 0, noop: 4, delete: 4 });
    for (const s of [state, destroy]) {
      const { resources, orphans, ignored } = s;
      assert.doesNotMatch(JSON.stringify({ resources, orphans, ignored }), /excluded|wf-archived/, 'no row of any kind names them');
    }
    await applyFromState(stg.store, p.root, stg.ctx, destroy);
    assert.deepEqual([...stg.fake.credentials.values()].map((c) => c.name).sort(), ['cred-archived', 'cred-excluded', 'cred-kept']);
    assert.deepEqual([onServer(stg, 'wf-excluded').isArchived, !!onServer(stg, 'wf-archived'), onServer(stg, 'wf-gone').isArchived], [false, true, true]);
    for (const [kind, i] of [['prompts', 2], ['promptContents', 3]] as const) {
      assert.deepEqual((await stg.store.getLive(kind)).map((d) => d.localId).sort(), [ids('archived')[i], ids('excluded')[i], ids('kept')[i]]);
    }
  } finally { p.done(); }
});

test('excluding an entity after the plan makes the plan stale, so its saved delete is not run', async () => {
  const p = project();
  try {
    const stg = environment('staging', 'Stg');
    const debug = { name: 'Debug', nodes: [node('Set')], connections: {} };
    p.workflow('debug', debug);
    const before = await desiredBundleChecksum(p.root, stg.ctx);
    await deploy(p.root, stg);
    rmSync(join(p.root, 'workflows', 'debug'), { recursive: true });
    const { state } = await plan(p.root, stg, { destroy: true });
    assert.equal(row(state, 'workflows', 'debug').action, 'delete');
    p.workflow('debug', debug);
    assert.equal(await desiredBundleChecksum(p.root, stg.ctx), before, 'nothing excluded: the checksum is the documents\' alone');
    p.overlay('staging', "export default { exclude: ['debug'] };\n");
    assert.notEqual(await desiredBundleChecksum(p.root, stg.ctx), state.desiredChecksum);
  } finally { p.done(); }
});

test('forbidden text in a credential fails the plan and the push, naming the field and never the value around it', async () => {
  const p = project();
  try {
    const stg = environment('staging', 'Stg');
    stg.ctx.encrypted = true;
    stg.ctx.encryptionKey = 'k'.repeat(32);
    p.credential('db', { name: 'DB', type: 'postgres', data: { host: 'db.prod.example.com', password: 'hunter2-prod.example.com-x' } });
    p.overlay('staging', "export default { forbid: ['prod.example.com'] };\n");
    const lines = ['data.host', 'data.password'].map((at) => `  • credential "db": ${at}: holds "prod.example.com", which n8c.overlay.staging.ts forbids — give this environment's value in the overlay`).join('\n');
    await assert.rejects(plan(p.root, stg), { message: `validation failed (2):\n${lines}` });
    const saved: any = { env: 'staging', resources: [{ kind: 'credentials', localId: 'db', name: 'DB', action: 'create' }], applied: null };
    await assert.rejects(applyFromState(stg.store, p.root, stg.ctx, saved), { message: `this plan cannot be applied (2), and nothing was changed — correct it and run \`n8c plan\` again:\n${lines}` });
    assert.equal(stg.fake.credentials.size, 0);
    p.overlay('staging', "export default { forbid: ['prod.example.com'], credentials: { db: { data: { host: 'db.stg.example.com', password: 'other-pass' } } } };\n");
    assert.equal(row((await plan(p.root, stg)).state, 'credentials', 'db').action, 'create');
  } finally { p.done(); }
});

test('a credential mapping of the old form, the bare n8n ID, still binds a node and is no change', async () => {
  const p = project();
  try {
    const def = environment('default', 'Def');
    p.credential('api', { name: 'Api', type: 'httpHeaderAuth', data: { name: 'X-Api-Key', value: 'api-token' } });
    p.workflow('main', { name: 'Main', connections: {}, nodes: [node('Call', {}, { credentials: { httpHeaderAuth: { id: 'api', name: 'Api' } } })] });
    await deploy(p.root, def);
    const id = ((await def.store.getDefinitions('default', 'credentials')).api as any).id;
    await def.store.withTransaction((s) => def.store.putDefinitions('default', 'credentials', { api: id }, s));
    assert.equal(row((await plan(p.root, def)).state, 'workflows', 'main').action, 'noop');
    const sent = await prepareWorkflow(def.ctx, 'main', { name: 'Main', nodes: [node('Call', {}, { credentials: { httpHeaderAuth: { id: 'api' } } })], connections: {} }, { api: id });
    assert.equal(sent.body.nodes[0].credentials.httpHeaderAuth.id, id);
  } finally { p.done(); }
});

test('a prompt with an undefined, null or Date value is no change once applied, whatever the store keeps of it', async () => {
  const p = project();
  try {
    p.write(join(p.root, 'prompts', 'ask', 'metadata.json'), '{"name":"ask"}');
    p.write(join(p.root, 'prompts', 'ask', 'apply.ts'), "export default { key: 'ask', content: 'text', options: { temperature: undefined, top: null, since: new Date(0), list: [undefined, 1] } };\n");
    const sqlite = new SqliteStore(':memory:');
    await sqlite.init();
    for (const store of [new MemoryStore(), sqlite]) {
      const def = environment('default', 'Def');
      def.store = store as MemoryStore;
      def.ctx.getDefinitions = (k: string) => store.getDefinitions('default', k);
      await deploy(p.root, def);
      assert.equal(row((await plan(p.root, def)).state, 'prompts', 'ask').action, 'noop', store.constructor.name);
    }
  } finally { p.done(); }
});

test('the plan fails on every problem at once: excluded and unlisted references, forbidden text in a Code node, the overlay', async () => {
  const p = project();
  try {
    const stg = environment('staging', 'Stg');
    p.write(join(p.root, 'workflow-ids.json'), JSON.stringify({ DefChild00000001: 'child' }));
    p.workflow('child', { name: 'Child', nodes: [trigger], connections: {} });
    p.workflow('debug', { name: 'Debug', nodes: [trigger], connections: {} });
    p.workflow('main', { name: 'Main', connections: {}, nodes: [
      exec('Excluded', '{{n8c:workflow:debug}}'),
      exec('Unlisted', 'DefUnknown000009'),
      { id: 'id-Code', name: 'Code', type: 'n8n-nodes-base.code', typeVersion: 2, position: [0, 0], parameters: { jsCode: "return fetch('https://def.example.com/api');" } },
    ] });
    p.overlay('staging', "export default { exclude: ['debug'], forbid: ['def.example.com'], nodes: { main: { Missing: { parameters: { x: 1 } } } } };\n");
    const err = await plan(p.root, stg).then(() => undefined, (e: Error) => e.message);
    assert.match(err!, /^validation failed \(4\):\n/);
    assert.match(err!, /• n8c\.overlay\.staging\.ts: nodes\.main\.Missing: .*/);
    assert.match(err!, /• workflow "main": node "Excluded": parameters\.workflowId: \{\{n8c:workflow:debug\}\} names workflow "debug", which n8c\.overlay\.staging\.ts excludes/);
    assert.match(err!, /• workflow "main": node "Unlisted": parameters\.workflowId: "DefUnknown000009" is an n8n ID that n8c\/workflow-ids\.json does not list/);
    assert.match(err!, /• workflow "main": node "Code": parameters\.jsCode: holds "def\.example\.com", which n8c\.overlay\.staging\.ts forbids/);
    assert.equal(stg.fake.calls.filter((c) => c.method !== 'GET').length, 0, 'nothing was sent');
  } finally { p.done(); }
});

test('a variable a file needs and this environment does not set fails the plan, naming both', async () => {
  const p = project();
  try {
    const stg = environment('staging', 'Stg');
    p.write(join(p.root, 'workflows', 'main', 'metadata.json'), JSON.stringify({ name: 'Main' }));
    p.write(join(p.root, 'workflows', 'main', 'apply.ts'),
      "export default ({ vars }) => ({ name: 'Main', nodes: [], connections: {}, settings: { timezone: vars.require('TZ_NAME') } });\n");
    await assert.rejects(plan(p.root, stg), /^Error: workflows\/main: variable TZ_NAME is not set in \.env\.staging: set it there$/);
    const set = environment('staging', 'Stg', { TZ_NAME: 'Asia/Ho_Chi_Minh' });
    assert.deepEqual((await plan(p.root, set)).state.resources.map((r) => [r.localId, r.action]), [['main', 'create']]);
  } finally { p.done(); }
});

test('a setting and a connection taken out of the files: cleared where n8n lets them be, otherwise kept and said so', async () => {
  const p = project();
  try {
    const def = environment('default', 'Def');
    const body = (settings: any, connections: any) => ({ name: 'Main', settings, connections, nodes: [node('A'), node('B')] });
    p.workflow('main', body({ executionOrder: 'v1', timezone: 'Europe/Berlin', saveManualExecutions: true }, { A: { main: [[{ node: 'B', type: 'main', index: 0 }]] } }));
    await deploy(p.root, def);
    p.workflow('main', body({ executionOrder: 'v1' }, {}));
    const r = row((await plan(p.root, def)).state, 'workflows', 'main');
    assert.equal(r.action, 'update');
    assert.deepEqual(r.fields, ['connections', 'settings.timezone']);
    assert.deepEqual(r.nodes, []);
    assert.deepEqual(r.kept, ['settings.saveManualExecutions'], 'n8n keeps it, and it is no change');
    assert.deepEqual(r.split, { baseline: true, files: ['connections', 'settings.timezone'], n8n: [] });
  } finally { p.done(); }
});

test('the split: changes in the files, changes on n8n, and one group with no version applied here', async () => {
  const p = project();
  try {
    const def = environment('default', 'Def');
    p.workflow('main', { name: 'Main', connections: {}, nodes: [node('A', { x: 1 }), node('B', { y: 1 })] });
    await deploy(p.root, def);
    p.workflow('main', { name: 'Main', connections: {}, nodes: [node('A', { x: 2 }), node('B', { y: 1 })] });
    onServer(def, 'Main').nodes.find((n: any) => n.name === 'B').parameters.y = 9; // edited in n8n
    const r = row((await plan(p.root, def)).state, 'workflows', 'main');
    assert.deepEqual(r.nodes, [{ name: 'A', status: 'changed' }, { name: 'B', status: 'changed' }]);
    assert.deepEqual(r.split, { baseline: true, files: ['A'], n8n: ['B'] });
    await def.store.withTransaction((s) => def.store.putLive('workflows', [], s));
    assert.deepEqual(row((await plan(p.root, def)).state, 'workflows', 'main').split, { baseline: false, changes: ['A', 'B'] });
  } finally { p.done(); }
});

test('a credential without data: creating it fails the plan, naming the file or the overlay entry; updating it does not', async () => {
  const p = project();
  try {
    const stg = environment('staging', 'Stg');
    p.credential('c1', { name: 'Api', type: 'httpHeaderAuth' });
    await assert.rejects(plan(p.root, stg),
      /• credential "c1": n8n cannot create a credential without data, and credentials\/c1\/apply\.ts gives none — add data there, or under credentials\.c1\.data in n8c\.overlay\.staging\.ts$/);
    p.overlay('staging', "export default { credentials: { c1: { name: 'Staging Api' } } };\n");
    await assert.rejects(plan(p.root, stg),
      /• credential "c1": n8n cannot create a credential without data, and credentials\.c1 in n8c\.overlay\.staging\.ts gives none — add data there, or in credentials\/c1\/apply\.ts$/);
    p.overlay('staging', "export default { credentials: { c1: { data: { name: 'X-Api-Key', value: 'staging-token' } } } };\n");
    await deploy(p.root, stg);
    p.overlay('staging', 'export default {};\n');
    assert.equal(row((await plan(p.root, stg)).state, 'credentials', 'c1').action, 'update', 'n8n keeps the data it has');
  } finally { p.done(); }
});

test('an overlay that only changes which credential a node uses is a change', async () => {
  const p = project();
  try {
    const def = environment('default', 'Def');
    for (const id of ['c1', 'c2']) p.credential(id, { name: id, type: 'httpHeaderAuth', data: { name: 'X-Api-Key', value: `${id}-token` } });
    p.workflow('main', { name: 'Main', connections: {}, nodes: [node('HTTP', {}, { type: 'n8n-nodes-base.httpRequest', typeVersion: 4, credentials: { httpHeaderAuth: { id: 'c1', name: 'c1' } } })] });
    await deploy(p.root, def);
    p.overlay('default', "export default { nodes: { main: { HTTP: { credentials: { httpHeaderAuth: 'c2' } } } } };\n");
    const r = row((await plan(p.root, def)).state, 'workflows', 'main');
    assert.equal(r.action, 'update');
    assert.deepEqual(r.nodes, [{ name: 'HTTP', status: 'changed' }]);
    assert.deepEqual(r.split, { baseline: true, files: ['HTTP'], n8n: [] });
  } finally { p.done(); }
});

test('a token in a prompt content reaches the database as this environment\'s ID, and a new ID there is a change', async () => {
  const p = project();
  try {
    const def = environment('default', 'Def');
    p.workflow('child', { name: 'Child', nodes: [trigger], connections: {} });
    await deploy(p.root, def);
    p.write(join(p.root, 'prompt-contents', 'faq', 'metadata.json'), JSON.stringify({ name: 'faq' }));
    p.write(join(p.root, 'prompt-contents', 'faq', 'apply.ts'), 'export default { key: "faq", content: "Call {{n8c:workflow:child}}" };\n');
    await deploy(p.root, def);
    const [live] = await def.store.getLive('promptContents');
    assert.deepEqual(live.resolved, { key: 'faq', content: `Call ${await idOf(def, 'child')}` });
    assert.deepEqual(live.body, { key: 'faq', content: 'Call {{n8c:workflow:child}}' }, 'the body keeps the token');
    assert.equal(row((await plan(p.root, def)).state, 'promptContents', 'faq').action, 'noop');
    await def.store.withTransaction((s) => def.store.putDefinitions('default', 'workflows', { child: 'DefChildNew00009' }, s));
    assert.equal(row((await plan(p.root, def)).state, 'promptContents', 'faq').action, 'update', 'same files, another ID');
  } finally { p.done(); }
});

test('warnings: a call n8n would refuse to publish, what the overlay adds, notices; refs and errorWorkflow in the state', async () => {
  const p = project();
  try {
    const def = environment('default', 'Def');
    p.workflow('child', { name: 'Child', nodes: [trigger], connections: {} });
    p.workflow('handler', { name: 'Handler', nodes: [{ id: 'e', name: 'On Error', type: 'n8n-nodes-base.errorTrigger', typeVersion: 1, position: [0, 0], parameters: {} }], connections: {} });
    p.workflow('main', { name: 'Main', active: true, connections: {}, settings: { errorWorkflow: '{{n8c:workflow:handler}}' }, nodes: [
      { ...trigger, name: 'Start' }, exec('Call child', '{{n8c:workflow:child}}'), exec('Call me', '{{n8c:workflow:main}}'), node('Set'),
    ] });
    p.overlay('default', "export default { nodes: { main: { Set: { parameters: { added: 1 } } } } };\n");
    const { state, warnings } = await plan(p.root, def);
    assert.deepEqual(warnings, [
      'n8c.overlay.default.ts: nodes.main.Set.parameters.added is not in the files, so the overlay adds it — check the name if that is not meant',
      'workflow "main" is active and calls workflow "child", which is not active in this environment — n8n refuses to publish "main" until "child" is published',
    ]);
    assert.deepEqual(row(state, 'workflows', 'main').refs, { uses: ['child', 'main', 'handler'], blocksPublish: ['child', 'main'], errorWorkflow: 'handler' });
    assert.equal(JSON.stringify(state).includes('n8c:workflow'), false, 'no bodies or values in the state');
  } finally { p.done(); }
});

test('warnings: a call to a workflow whose folder is gone is reported only when n8n shows it inactive', async () => {
  const p = project();
  try {
    const def = environment('default', 'Def');
    p.workflow('child', { name: 'Child', active: true, nodes: [trigger], connections: {} });
    await deploy(p.root, def);
    const child = await idOf(def, 'child');
    rmSync(join(p.root, 'workflows', 'child'), { recursive: true });
    p.workflow('main', { name: 'Main', active: true, nodes: [trigger, exec('Call', child)], connections: {} });
    assert.deepEqual((await plan(p.root, def)).warnings, []);
    await def.ctx.n8n.deactivateWorkflow(child);
    assert.deepEqual((await plan(p.root, def)).warnings, ['workflow "main" is active and calls workflow "child", which is not active in this environment — n8n refuses to publish "main" until "child" is published']);
  } finally { p.done(); }
});

test('a call to an excluded workflow that has an ID here: no change, pushed with that ID, and a warning only when n8n shows it inactive', async () => {
  const p = project();
  try {
    const stg = environment('staging', 'Stg');
    const main = (extra: any[] = []) => p.workflow('main', { name: 'Main', active: true, nodes: [trigger, exec('Call', '{{n8c:workflow:child}}'), ...extra], connections: {} });
    p.workflow('child', { name: 'Child', active: true, nodes: [trigger], connections: {} });
    main();
    await deploy(p.root, stg);
    const child = await idOf(stg, 'child');
    const reads = async () => { stg.fake.calls.length = 0; const r = await plan(p.root, stg); return { ...r, calls: stg.fake.calls.map((c) => `${c.method} ${c.path}`).sort() }; };
    const before = await reads();

    p.overlay('staging', "export default { exclude: ['child'] };\n");
    const same = await reads();
    assert.deepEqual(same.state.resources.map((r) => [r.localId, r.action]), [['main', 'noop']]);
    assert.deepEqual(same.warnings, []);
    await stg.ctx.n8n.deactivateWorkflow(child);
    const off = await reads();
    assert.deepEqual(off.warnings, ['workflow "main" is active and calls workflow "child", which is not active in this environment — n8n refuses to publish "main" until "child" is published']);
    assert.deepEqual([same.calls, off.calls], [before.calls, before.calls], 'no request is added');

    await stg.ctx.n8n.activateWorkflow(child);
    main([node('Set')]);
    const { state } = await plan(p.root, stg);
    await applyFromState(stg.store, p.root, stg.ctx, state);
    assert.deepEqual(state.resources.map((r) => [r.localId, r.action, r.appliedAt !== undefined]), [['main', 'update', true]]);
    assert.equal(onServer(stg, 'Main').nodes.find((n: any) => n.name === 'Call').parameters.workflowId, child);
    assert.equal((await stg.store.getDefinitions('staging', 'workflows')).child, child, 'the apply keeps the excluded workflow\'s ID');
  } finally { p.done(); }
});

test('plan refuses a database that holds another environment\'s IDs and none of its own', async () => {
  const p = project();
  try {
    const stg = environment('staging', 'Stg');
    await stg.store.withTransaction((s) => stg.store.putDefinitions('default', 'workflows', { main: 'DefMain00000001' }, s));
    await assert.rejects(plan(p.root, stg), /this database holds the n8n IDs of "default" and none of "staging"/);
  } finally { p.done(); }
});

test('n8c/workflow-ids.json that does not map IDs to localIds fails the plan, naming the file', async () => {
  const p = project();
  try {
    const def = environment('default', 'Def');
    for (const text of ['["DefMain00000001"]', '{"DefMain00000001": 1}', 'null', '{ not json']) {
      p.write(join(p.root, 'workflow-ids.json'), text);
      await assert.rejects(plan(p.root, def), /^Error: n8c\/workflow-ids\.json: must map each of the default environment's n8n workflow IDs to a localId \(a folder name under workflows\/\) — fix the file, or delete it and run `n8c pull` in the default environment, which writes it again$/, text);
    }
  } finally { p.done(); }
});
