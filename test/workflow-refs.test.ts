import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTree } from '../src/engine/apply.ts';
import { workflow, prepareWorkflow } from '../src/entities/workflow.ts';
import { resolvePromptDocs } from '../src/engine/state.ts';
import { MemoryStore } from '../src/store/memory.ts';
import { createVars } from '../src/vars.ts';

// Made-up IDs: the default environment's are the ones workflow-ids.json lists.
const DEFAULT_IDS = { orders: 'DefOrders0000001', billing: 'DefBilling000002' };
const STAGING_IDS = { orders: 'StgOrders0000001' };
const LISTED = { DefOrders0000001: 'orders', DefBilling000002: 'billing', DefRetired000003: 'retired' };
const EXEC = 'n8n-nodes-base.executeWorkflow';

function project(): { dir: string; root: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'n8c-refs-'));
  const root = join(dir, 'n8c');
  mkdirSync(root, { recursive: true });
  return { dir, root, done: () => rmSync(dir, { recursive: true, force: true }) };
}
function write(file: string, text: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
}
function flatWorkflow(root: string, id: string, body: any): void {
  write(join(root, 'workflows', id, 'metadata.json'), JSON.stringify({ name: body.name }));
  write(join(root, 'workflows', id, 'apply.ts'), `export default ${JSON.stringify(body)};\n`);
}
const exec = (name: string, workflowId: unknown) => ({ id: `id-${name}`, name, type: EXEC, typeVersion: 1, position: [0, 0], parameters: { workflowId } });

// A project with three workflow folders and the default environment's ID list.
async function setup(env: string, ids: Record<string, string>, overlay?: string): Promise<{ p: ReturnType<typeof project>; ctx: any; store: MemoryStore }> {
  const p = project();
  for (const id of ['orders', 'billing', 'reports']) flatWorkflow(p.root, id, { name: id, nodes: [], connections: {} });
  write(join(p.root, 'workflow-ids.json'), JSON.stringify(LISTED));
  if (overlay) write(join(p.dir, `n8c.overlay.${env}.ts`), overlay);
  const store = new MemoryStore();
  await store.withTransaction((s) => store.putDefinitions(env, 'workflows', ids, s));
  const ctx: any = {
    env, encrypted: false, isDefaultEnv: env === 'default', n8nHost: 'n8n.example.com',
    files: { env, vars: createVars({}, env === 'default' ? '.env' : `.env.${env}`) },
    getDefinitions: (k: string) => store.getDefinitions(env, k),
  };
  await readTree(p.root, ctx, {}, ['workflows']); // as every plan and apply does first
  return { p, ctx, store };
}

test('prepareWorkflow: the default environment sends its listed raw IDs as written and records the use', async () => {
  const { p, ctx } = await setup('default', DEFAULT_IDS);
  try {
    const r = await prepareWorkflow(ctx, 'reports', { name: 'R', nodes: [exec('Call', 'DefOrders0000001')], connections: {} }, {});
    assert.equal(r.body.nodes[0].parameters.workflowId, 'DefOrders0000001');
    assert.deepEqual(r.uses, [{ localId: 'orders', path: 'nodes[0].parameters.workflowId', node: 'Call', blocksPublish: true }]);
    assert.deepEqual([r.problems, r.notices, r.pending], [[], [], []]);
  } finally { p.done(); }
});

test('prepareWorkflow: the default environment falls back to its own mapping without workflow-ids.json', async () => {
  const { p, ctx } = await setup('default', DEFAULT_IDS);
  try {
    rmSync(join(p.root, 'workflow-ids.json'));
    await readTree(p.root, ctx, {}, ['workflows']);
    const r = await prepareWorkflow(ctx, 'reports', { name: 'R', nodes: [exec('Call', 'DefBilling000002')], connections: {} }, {});
    assert.deepEqual(r.uses.map((u) => u.localId), ['billing']);
    assert.deepEqual(r.problems, []);
  } finally { p.done(); }
});

test('prepareWorkflow: another environment gets its own IDs for tokens and listed IDs', async () => {
  const { p, ctx } = await setup('staging', STAGING_IDS);
  try {
    const body = { name: 'R', nodes: [exec('A', '{{n8c:workflow:orders}}'), exec('B', 'DefOrders0000001'), exec('C', '{{n8c:workflow:billing}}')], connections: {} };
    const r = await prepareWorkflow(ctx, 'reports', body, {});
    assert.deepEqual(r.body.nodes.map((n: any) => n.parameters.workflowId), ['StgOrders0000001', 'StgOrders0000001', '{{n8c:workflow:billing}}']);
    assert.deepEqual(r.pending, ['billing']); // in the files, so this plan creates it first
    assert.deepEqual(r.problems, []);
  } finally { p.done(); }
});

test('prepareWorkflow: an unlisted raw ID outside the default environment is a problem naming workflow, node and path', async () => {
  const { p, ctx } = await setup('staging', STAGING_IDS);
  try {
    const r = await prepareWorkflow(ctx, 'reports', { name: 'R', nodes: [exec('Call', 'Unlisted00000099')], connections: {} }, {});
    assert.deepEqual(r.problems, [
      'workflow "reports": node "Call": parameters.workflowId: "Unlisted00000099" is an n8n ID that n8c/workflow-ids.json does not list, so n8c cannot tell which workflow it means here — write {{n8c:workflow:<localId>}}, or list the ID there',
    ]);
  } finally { p.done(); }
});

test('prepareWorkflow: a reference to an excluded workflow with no ID here is a problem that says so, in every environment', async () => {
  const overlay = "export default { exclude: ['billing'] };\n";
  for (const [env, ids, ref] of [['staging', STAGING_IDS, '{{n8c:workflow:billing}}'], ['default', { orders: DEFAULT_IDS.orders }, 'DefBilling000002']] as const) {
    const { p, ctx } = await setup(env, ids, overlay);
    try {
      const r = await prepareWorkflow(ctx, 'reports', { name: 'R', nodes: [exec('Call', ref)], connections: {} }, {});
      assert.deepEqual(r.problems, [
        `workflow "reports": node "Call": parameters.workflowId: ${ref} names workflow "billing", which n8c.overlay.${env}.ts excludes, so this environment does not have it — include it, or remove the reference`,
      ], env);
    } finally { p.done(); }
  }
});

test('a reference to an excluded workflow that has an ID here resolves to it: ID fields, text, callerIds and prompts', async () => {
  const overlay = "export default { exclude: ['billing'] };\n";
  for (const [env, ids] of [['staging', { ...STAGING_IDS, billing: 'StgBilling000002' }], ['default', DEFAULT_IDS]] as const) {
    const { p, ctx } = await setup(env, ids, overlay);
    try {
      const code = (id: string) => ({ id: 'c1', name: 'Code', type: 'n8n-nodes-base.code', typeVersion: 2, position: [0, 0], parameters: { jsCode: `return '${id}';` } });
      for (const ref of ['{{n8c:workflow:billing}}', 'DefBilling000002']) {
        const body = { name: 'R', nodes: [exec('Call', ref), code(ref)], connections: {}, settings: { errorWorkflow: ref, callerIds: `${ref},{{n8c:workflow:orders}}` } };
        const r = await prepareWorkflow(ctx, 'reports', body, {});
        assert.deepEqual([r.problems, r.notices, r.pending], [[], [], []], `${env} ${ref}`);
        assert.equal(r.body.nodes[0].parameters.workflowId, ids.billing);
        assert.equal(r.body.nodes[1].parameters.jsCode, `return '${ids.billing}';`);
        assert.deepEqual(r.body.settings, { errorWorkflow: ids.billing, callerIds: `${ids.billing},${ids.orders}` });
        assert.deepEqual(await workflow.beforePush!(ctx, body, {}), r.body, 'a push sends the same body');
        const prompt = await resolvePromptDocs(ctx, 'prompts', [{ localId: 'ask', name: 'ask', checksum: 'x', body: { key: 'ask', content: `call ${ref}`, source: { workflow: ref } } }]);
        assert.deepEqual(prompt.problems, []);
        assert.deepEqual(prompt.docs[0].resolved ?? prompt.docs[0].body, { key: 'ask', content: `call ${ids.billing}`, source: { workflow: ids.billing } });
      }
    } finally { p.done(); }
  }
});

test('prepareWorkflow: a token for a workflow with no folder, and a malformed token', async () => {
  const { p, ctx } = await setup('staging', STAGING_IDS);
  try {
    const r = await prepareWorkflow(ctx, 'reports', { name: 'R', nodes: [exec('A', '{{n8c:workflow:gone}}'), exec('B', '{{n8c:workflw:orders}}')], connections: {} }, {});
    assert.deepEqual(r.problems, [
      'workflow "reports": node "A": parameters.workflowId: {{n8c:workflow:gone}} names workflow "gone", which has no folder under workflows/ — use a workflow\'s folder name',
      'workflow "reports": node "B": parameters.workflowId: {{n8c:workflw:orders}} is not a reference n8c can read — write {{n8c:workflow:<localId>}}',
    ]);
  } finally { p.done(); }
});

test('prepareWorkflow: forbidden text left in a Code node, and in the n8n address, are problems; pinData is not sent, so not checked', async () => {
  const { p, ctx } = await setup('staging', STAGING_IDS, "export default { forbid: ['old.example.com'] };\n");
  try {
    const body = {
      name: 'R', connections: {}, pinData: { Code: [{ json: { url: 'http://old.example.com' } }] },
      nodes: [{ id: 'c1', name: 'Code', type: 'n8n-nodes-base.code', typeVersion: 2, position: [0, 0], parameters: { jsCode: 'return fetch("http://OLD.example.com/x")' } }],
    };
    const r = await prepareWorkflow(ctx, 'reports', body, {});
    assert.deepEqual(r.problems, ['workflow "reports": node "Code": parameters.jsCode: holds "old.example.com", which n8c.overlay.staging.ts forbids — give this environment\'s value in the overlay']);
    assert.ok(!('pinData' in r.body));
    ctx.n8nHost = 'old.example.com:5678';
    const host = await prepareWorkflow(ctx, 'reports', { name: 'R', nodes: [], connections: {} }, {});
    assert.deepEqual(host.problems, ['N8N_BASE: its host holds "old.example.com", which n8c.overlay.staging.ts forbids — set N8N_BASE in .env.staging to this environment\'s n8n']);
  } finally { p.done(); }
});

test('prepareWorkflow: an empty nodeGroups is not sent, an empty callerIds is sent as "", and notices never block', async () => {
  const { p, ctx } = await setup('staging', STAGING_IDS);
  try {
    const body = { name: 'R', nodes: [], connections: {}, nodeGroups: [], settings: { callerPolicy: 'workflowsFromAList', callerIds: 'DefRetired000003' } };
    const r = await prepareWorkflow(ctx, 'reports', body, {});
    assert.ok(!('nodeGroups' in r.body));
    // retired is listed but has no folder: the entry goes, which only narrows who may call.
    assert.deepEqual(r.body.settings, { callerPolicy: 'workflowsFromAList', callerIds: '' });
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.notices, ['workflow "reports": settings.callerIds: entry "DefRetired000003" is left out: its workflow is not in this environment']);
    const ws = await prepareWorkflow(ctx, 'reports', { ...body, settings: { callerIds: '  ' }, nodeGroups: [{ id: 'g', nodeIds: [] }] }, {});
    assert.deepEqual(ws.body.settings, { callerIds: '' });
    assert.deepEqual(ws.body.nodeGroups, [{ id: 'g', nodeIds: [] }]);
  } finally { p.done(); }
});

test('beforePush refuses a body with problems, or with a reference to a workflow not created yet, listing them all', async () => {
  const { p, ctx } = await setup('staging', STAGING_IDS);
  try {
    const bad = { name: 'R', nodes: [exec('A', 'Unlisted00000099'), exec('B', '{{n8c:workflow:gone}}')], connections: {} };
    await assert.rejects(Promise.resolve(workflow.beforePush!(ctx, bad, {})), (e: Error) => {
      assert.match(e.message, /^workflow "R" cannot be sent \(2\):\n  • workflow "R": node "A": .*Unlisted00000099.*\n  • workflow "R": node "B": .*gone/);
      return true;
    });
    const pending = { name: 'R', nodes: [exec('A', '{{n8c:workflow:billing}}')], connections: {} };
    await assert.rejects(Promise.resolve(workflow.beforePush!(ctx, pending, {})),
      /^Error: workflow "R" calls billing, which has no n8n ID in this environment yet — push it first$/);
    const ok = await workflow.beforePush!(ctx, { name: 'R', nodes: [exec('A', '{{n8c:workflow:orders}}')], connections: {} }, {}) as any;
    assert.equal(ok.nodes[0].parameters.workflowId, 'StgOrders0000001');
  } finally { p.done(); }
});

test('beforePush without a tree read for this context treats a hand-built default context as the default environment', async () => {
  const store = new MemoryStore();
  await store.withTransaction((s) => store.putDefinitions('default', 'workflows', DEFAULT_IDS, s));
  const ctx: any = { env: 'default', encrypted: false, getDefinitions: (k: string) => store.getDefinitions('default', k) };
  const out = await workflow.beforePush!(ctx, { name: 'R', nodes: [exec('A', 'DefOrders0000001'), exec('B', '{{n8c:workflow:billing}}')], connections: {} }, {}) as any;
  assert.deepEqual(out.nodes.map((n: any) => n.parameters.workflowId), ['DefOrders0000001', 'DefBilling000002']);
});

test('prompts: a token in a prompt content reaches the store as this environment\'s ID; the body keeps the token', async () => {
  const { p, ctx } = await setup('staging', STAGING_IDS);
  try {
    const docs = [{ localId: 'faq', name: 'faq', body: { key: 'faq', content: 'Call {{n8c:workflow:orders}} first' }, checksum: 'c' }];
    const { docs: out, problems } = await resolvePromptDocs(ctx, 'promptContents', docs);
    assert.deepEqual(problems, []);
    assert.deepEqual(out[0].resolved, { key: 'faq', content: 'Call StgOrders0000001 first' });
    assert.deepEqual(out[0].body, docs[0].body);
    // No reference: no resolved body, the doc as before.
    const plain = await resolvePromptDocs(ctx, 'prompts', [{ localId: 'p', name: 'p', body: { key: 'p', content: 'hi' }, checksum: 'x' }]);
    assert.ok(!('resolved' in plain.docs[0]));
  } finally { p.done(); }
});

test('prompts: problems and forbidden text name the prompt and the path', async () => {
  const { p, ctx } = await setup('staging', STAGING_IDS, "export default { forbid: ['old.example.com'] };\n");
  try {
    const docs = [{ localId: 'faq', name: 'faq', body: { key: 'faq', content: 'see old.example.com and {{n8c:workflow:gone}}' }, checksum: 'c' }];
    const { problems } = await resolvePromptDocs(ctx, 'prompts', docs);
    assert.deepEqual(problems, [
      'prompt "faq": content: {{n8c:workflow:gone}} names workflow "gone", which has no folder under workflows/ — use a workflow\'s folder name',
      'prompt "faq": content: holds "old.example.com", which n8c.overlay.staging.ts forbids — give this environment\'s value in the overlay',
    ]);
  } finally { p.done(); }
});

test('prompts: source.workflow becomes this environment\'s ID where the workflow exists, and is left as it is where it does not', async () => {
  const body = (workflow: string) => ({ key: 'k', content: 'x', source: { workflow, nodeName: 'Agent', nodeType: 'agent', index: 0 } });
  const doc = (workflow: string) => [{ localId: 'k', name: 'k', body: body(workflow), checksum: 'c' }];
  const staging = await setup('staging', STAGING_IDS);
  try {
    const a = await resolvePromptDocs(staging.ctx, 'prompts', doc('DefOrders0000001'));
    assert.deepEqual(a.docs[0].resolved, body('StgOrders0000001'));
    assert.deepEqual(Object.keys((a.docs[0].resolved as any).source), ['workflow', 'nodeName', 'nodeType', 'index']);
    const b = await resolvePromptDocs(staging.ctx, 'prompts', doc('DefBilling000002'));
    assert.deepEqual([b.problems, 'resolved' in b.docs[0]], [[], false]);
    const c = await resolvePromptDocs(staging.ctx, 'prompts', doc('{{n8c:workflow:reports}}'));
    assert.deepEqual([c.problems, 'resolved' in c.docs[0]], [[], false]);
  } finally { staging.p.done(); }
  const def = await setup('default', DEFAULT_IDS);
  try {
    const d = await resolvePromptDocs(def.ctx, 'prompts', doc('DefBilling000002'));
    assert.deepEqual([d.problems, 'resolved' in d.docs[0]], [[], false]);
    const e = await resolvePromptDocs(def.ctx, 'prompts', doc('{{n8c:workflow:orders}}'));
    assert.deepEqual(e.docs[0].resolved, body('DefOrders0000001'));
  } finally { def.p.done(); }
});

test('apply gives prompt contents their resolved body, and writes none of them when one has a problem', async () => {
  const { applyFromState } = await import('../src/engine/apply-state.ts');
  const { p, ctx, store } = await setup('staging', STAGING_IDS);
  const row = (localId: string): any => ({ kind: 'promptContents', localId, name: localId, action: 'create', fromChecksum: null, toChecksum: 'x' });
  const state = (...ids: string[]): any => ({ env: 'staging', n8cVersion: '0', createdAt: '', desiredChecksum: '', summary: {}, resources: ids.map(row), applied: null });
  try {
    write(join(p.root, 'prompt-contents', 'faq', 'metadata.json'), JSON.stringify({ name: 'faq' }));
    write(join(p.root, 'prompt-contents', 'faq', 'apply.ts'), 'export default { key: "faq", content: "Call {{n8c:workflow:orders}}" };\n');
    write(join(p.root, 'prompt-contents', 'other', 'metadata.json'), JSON.stringify({ name: 'other' }));
    write(join(p.root, 'prompt-contents', 'other', 'apply.ts'), 'export default { key: "other", content: "Call {{n8c:workflow:gone}}" };\n');
    await assert.rejects(applyFromState(store, p.root, ctx, state('faq', 'other')), /^Error: this plan cannot be applied \(1\), and nothing was changed[^\n]*\n  • prompt content "other": content: \{\{n8c:workflow:gone\}\} names workflow "gone"/);
    assert.deepEqual(await store.getLive('promptContents'), []);
    await applyFromState(store, p.root, ctx, state('faq'));
    assert.deepEqual((await store.getLive('promptContents'))[0].resolved, { key: 'faq', content: 'Call StgOrders0000001' });
  } finally { p.done(); }
});

test('refOptionsFor: every lookup goes by own key, so "constructor" or "__proto__" finds nothing', async () => {
  const { refOptionsFor } = await import('../src/engine/apply.ts');
  const { p, ctx } = await setup('staging', STAGING_IDS);
  try {
    const r = await refOptionsFor(ctx);
    assert.equal(r.localIdOf('StgOrders0000001'), 'orders');
    assert.equal(r.idOf('orders'), 'StgOrders0000001');
    for (const key of ['constructor', '__proto__', 'toString']) {
      assert.equal(r.localIdOf(key), undefined, key);
      assert.equal(r.idOf(key), undefined, key);
      assert.equal(r.willExist(key), false, key);
    }
  } finally { p.done(); }
});
