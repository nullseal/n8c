import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveRefs, type RefOptions } from '../src/engine/refs.ts';

// Made-up n8n IDs. The default environment's are the ones workflow-ids.json lists;
// legacy has a short ID, as old n8n installations used.
const DEFAULT_IDS: Record<string, string> = { orders: 'DefOrders0000001', billing: 'DefBilling000002', alerts: 'DefAlerts0000003', legacy: '12' };
const STAGING_IDS: Record<string, string> = { orders: 'StgOrders0000001', billing: 'StgBilling000002', alerts: 'StgAlerts0000003', legacy: 'StgLegacy0000004', reports: 'StgReports000005' };
const PROD_IDS: Record<string, string> = { orders: 'PrdOrders0000001', billing: 'PrdBilling000002', alerts: 'PrdAlerts0000003', legacy: 'PrdLegacy0000004', reports: 'PrdReports000005' };
const LISTED: Record<string, string> = Object.fromEntries(Object.entries(DEFAULT_IDS).map(([localId, id]) => [id, localId]));
const FILES = ['orders', 'billing', 'alerts', 'legacy', 'reports', 'newflow'];

function envOpts(ids: Record<string, string>, isDefaultEnv = false, listedIds: Record<string, string> = LISTED): RefOptions {
  return {
    isDefaultEnv,
    idOf: (localId) => (Object.hasOwn(ids, localId) ? ids[localId] : undefined),
    willExist: (localId) => FILES.includes(localId),
    listedIds,
  };
}
const DEFAULT = envOpts(DEFAULT_IDS, true);
const STAGING = envOpts(STAGING_IDS);
const PROD = envOpts(PROD_IDS);
// A new environment where nothing has been created yet.
const FRESH = envOpts({});

const node = (name: string, type: string, parameters: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ id: `id-${name}`, name, type, typeVersion: 1, position: [0, 0], parameters, ...extra });
const EXEC = 'n8n-nodes-base.executeWorkflow';
const TOOL = '@n8n/n8n-nodes-langchain.toolWorkflow';
const RETRIEVER = '@n8n/n8n-nodes-langchain.retrieverWorkflow';
const exec = (name: string, workflowId: unknown, extra: Record<string, unknown> = {}) => node(name, EXEC, { workflowId, ...extra });
const locator = (value: unknown) => ({ __rl: true, mode: 'list', value, cachedResultName: 'Orders', cachedResultUrl: `/workflow/${value}` });
const wf = (nodes: any[], settings: Record<string, any> = {}): any => ({ name: 'Caller', nodes, connections: {}, settings });

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

// ---- ID fields ----

test('resolveRefs: an Execute Workflow token becomes this environment\'s ID', () => {
  const r = resolveRefs(wf([exec('Call orders', '{{n8c:workflow:orders}}')]), STAGING);
  assert.equal(r.body.nodes[0].parameters.workflowId, 'StgOrders0000001');
  assert.deepEqual(r.uses, [{ localId: 'orders', path: 'nodes[0].parameters.workflowId', node: 'Call orders', blocksPublish: true }]);
  assert.deepEqual(r.pending, []);
  assert.deepEqual(r.problems, []);
});

test('resolveRefs: a workflow locator holding a default-environment ID is resolved and loses its cached fields', () => {
  const body = wf([exec('Call orders', locator('DefOrders0000001'))]);
  const r = resolveRefs(body, STAGING);
  assert.deepEqual(r.body.nodes[0].parameters.workflowId, { __rl: true, mode: 'list', value: 'StgOrders0000001' });
  assert.deepEqual(r.uses, [{ localId: 'orders', path: 'nodes[0].parameters.workflowId.value', node: 'Call orders', blocksPublish: true }]);
  assert.deepEqual(r.problems, []);
});

test('resolveRefs: in the default environment a raw ID and its cached fields stay, but the use is listed', () => {
  const body = wf([exec('Call orders', locator('DefOrders0000001')), exec('Call billing', 'DefBilling000002')]);
  const r = resolveRefs(body, DEFAULT);
  assert.deepEqual(r.body, body);
  assert.deepEqual(r.uses, [
    { localId: 'orders', path: 'nodes[0].parameters.workflowId.value', node: 'Call orders', blocksPublish: true },
    { localId: 'billing', path: 'nodes[1].parameters.workflowId', node: 'Call billing', blocksPublish: true },
  ]);
  assert.deepEqual(r.problems, []);
});

test('resolveRefs: a token in the default environment is resolved and keeps the locator cache', () => {
  const r = resolveRefs(wf([exec('Call', locator('{{n8c:workflow:billing}}'))]), DEFAULT);
  assert.deepEqual(r.body.nodes[0].parameters.workflowId, { ...locator('{{n8c:workflow:billing}}'), value: 'DefBilling000002' });
});

test('resolveRefs: Call n8n Workflow Tool and Workflow Retriever IDs resolve in both shapes but never block publishing', () => {
  const body = wf([
    node('Tool a', TOOL, { workflowId: '{{n8c:workflow:billing}}' }),
    node('Tool b', TOOL, { workflowId: locator('DefAlerts0000003') }),
    node('Retriever a', RETRIEVER, { workflowId: 'DefBilling000002' }),
    node('Retriever b', RETRIEVER, { workflowId: locator('{{n8c:workflow:orders}}') }),
  ]);
  const r = resolveRefs(body, STAGING);
  const ids = r.body.nodes.map((n: any) => n.parameters.workflowId);
  assert.deepEqual(ids, [
    'StgBilling000002',
    { __rl: true, mode: 'list', value: 'StgAlerts0000003' },
    'StgBilling000002',
    { __rl: true, mode: 'list', value: 'StgOrders0000001' },
  ]);
  assert.deepEqual(r.uses.map((u) => [u.localId, u.path, u.blocksPublish]), [
    ['billing', 'nodes[0].parameters.workflowId', false],
    ['alerts', 'nodes[1].parameters.workflowId.value', false],
    ['billing', 'nodes[2].parameters.workflowId', false],
    ['orders', 'nodes[3].parameters.workflowId.value', false],
  ]);
  assert.deepEqual(r.problems, []);
});

test('resolveRefs: Execute Workflow counts as an ID field only when its source is missing or database', () => {
  const body = wf([
    exec('From JSON', 'Unlisted00000099', { source: 'parameter', workflowJson: '{}' }),
    exec('From file', 'Unlisted00000099', { source: 'localFile' }),
    exec('From database', 'DefOrders0000001', { source: 'database' }),
  ]);
  const r = resolveRefs(body, STAGING);
  assert.equal(r.body.nodes[0].parameters.workflowId, 'Unlisted00000099');
  assert.equal(r.body.nodes[1].parameters.workflowId, 'Unlisted00000099');
  assert.equal(r.body.nodes[2].parameters.workflowId, 'StgOrders0000001');
  assert.deepEqual(r.problems, []);
});

test('resolveRefs: settings.errorWorkflow resolves a token, a raw ID or a bare localId, and leaves DEFAULT alone', () => {
  for (const value of ['{{n8c:workflow:alerts}}', 'DefAlerts0000003', 'alerts']) {
    const r = resolveRefs(wf([], { errorWorkflow: value }), STAGING);
    assert.equal(r.body.settings.errorWorkflow, 'StgAlerts0000003', value);
    assert.deepEqual(r.uses, [{ localId: 'alerts', path: 'settings.errorWorkflow', blocksPublish: false }], value);
  }
  const r = resolveRefs(wf([], { errorWorkflow: 'DEFAULT' }), STAGING);
  assert.equal(r.body.settings.errorWorkflow, 'DEFAULT');
  assert.deepEqual([r.uses, r.problems], [[], []]);
});

test('resolveRefs: settings.callerIds resolves every entry and keeps its spacing', () => {
  const r = resolveRefs(wf([], { callerIds: 'DefOrders0000001, {{n8c:workflow:billing}} ,alerts,  12' }), STAGING);
  assert.equal(r.body.settings.callerIds, 'StgOrders0000001, StgBilling000002 ,StgAlerts0000003,  StgLegacy0000004');
  assert.deepEqual(r.uses.map((u) => [u.localId, u.path, u.blocksPublish]), [
    ['orders', 'settings.callerIds', false],
    ['billing', 'settings.callerIds', false],
    ['alerts', 'settings.callerIds', false],
    ['legacy', 'settings.callerIds', false],
  ]);
  const empty = resolveRefs(wf([], { callerIds: 'DefOrders0000001,,' }), STAGING);
  assert.equal(empty.body.settings.callerIds, 'StgOrders0000001,,');
});

test('resolveRefs: a bare localId in an ID field resolves in every environment', () => {
  assert.equal(resolveRefs(wf([exec('Call', 'orders')]), DEFAULT).body.nodes[0].parameters.workflowId, 'DefOrders0000001');
  assert.equal(resolveRefs(wf([exec('Call', 'orders')]), STAGING).body.nodes[0].parameters.workflowId, 'StgOrders0000001');
});

test('resolveRefs: a short legacy ID resolves in an ID field', () => {
  const r = resolveRefs(wf([exec('Call legacy', '12')]), STAGING);
  assert.equal(r.body.nodes[0].parameters.workflowId, 'StgLegacy0000004');
  assert.deepEqual(r.uses.map((u) => u.localId), ['legacy']);
});

test('resolveRefs: a numeric ID resolves to a string, and stays a number in the default environment', () => {
  assert.equal(resolveRefs(wf([exec('Call', 12)]), STAGING).body.nodes[0].parameters.workflowId, 'StgLegacy0000004');
  const r = resolveRefs(wf([exec('Call', locator(12))]), DEFAULT);
  assert.equal(r.body.nodes[0].parameters.workflowId.value, 12);
  assert.deepEqual(r.uses.map((u) => u.localId), ['legacy']);
});

test('resolveRefs: a workflow not created yet keeps its token and is pending', () => {
  const body = wf([
    exec('Raw', 'DefOrders0000001'),
    exec('Bare', locator('billing')),
    exec('Token', '{{n8c:workflow:alerts}}'),
    exec('Again', '{{n8c:workflow:alerts}}'),
  ], { errorWorkflow: 'DefAlerts0000003' });
  const r = resolveRefs(body, FRESH);
  assert.deepEqual(r.body.nodes.map((n: any) => n.parameters.workflowId), [
    '{{n8c:workflow:orders}}',
    { __rl: true, mode: 'list', value: '{{n8c:workflow:billing}}' },
    '{{n8c:workflow:alerts}}',
    '{{n8c:workflow:alerts}}',
  ]);
  assert.equal(r.body.settings.errorWorkflow, '{{n8c:workflow:alerts}}');
  assert.deepEqual(r.pending, ['alerts', 'billing', 'orders']);
  assert.equal(r.uses.length, 5);
  assert.deepEqual(r.problems, []);
});

test('resolveRefs: a workflow known to this environment wins over one only in the files', () => {
  const r = resolveRefs(wf([exec('Call', '{{n8c:workflow:newflow}}')]), envOpts({ newflow: 'StgNewflow000006' }));
  assert.equal(r.body.nodes[0].parameters.workflowId, 'StgNewflow000006');
  assert.deepEqual(r.pending, []);
});

test('resolveRefs: a token for a workflow that exists nowhere is an unknown-workflow problem', () => {
  const r = resolveRefs(wf([exec('Call ghost', '{{n8c:workflow:ghost}}')]), STAGING);
  assert.equal(r.body.nodes[0].parameters.workflowId, '{{n8c:workflow:ghost}}');
  assert.deepEqual(r.problems, [{ path: 'nodes[0].parameters.workflowId', node: 'Call ghost', kind: 'unknown-workflow', ref: '{{n8c:workflow:ghost}}' }]);
  assert.deepEqual(r.pending, []);
});

test('resolveRefs: a listed ID whose workflow is gone becomes a token and a problem outside the default environment', () => {
  const listed = { ...LISTED, DefGone000000009: 'gone' };
  const body = wf([exec('Call gone', 'DefGone000000009')]);
  const staging = resolveRefs(body, envOpts(STAGING_IDS, false, listed));
  assert.equal(staging.body.nodes[0].parameters.workflowId, '{{n8c:workflow:gone}}');
  assert.deepEqual(staging.problems, [{ path: 'nodes[0].parameters.workflowId', node: 'Call gone', kind: 'unknown-workflow', ref: 'DefGone000000009' }]);
  // The default environment sends raw IDs as it always did.
  const dflt = resolveRefs(body, envOpts(DEFAULT_IDS, true, listed));
  assert.deepEqual([dflt.body, dflt.problems], [body, []]);
  assert.deepEqual(dflt.uses.map((u) => u.localId), ['gone']);
});

test('resolveRefs: a raw ID that workflow-ids.json does not list is an unlisted-id problem outside the default environment', () => {
  const body = wf([exec('Call', 'Unlisted00000099')], { errorWorkflow: 'Unlisted00000098' });
  const dflt = resolveRefs(body, DEFAULT);
  assert.deepEqual([dflt.body, dflt.uses, dflt.problems], [body, [], []]);
  const staging = resolveRefs(body, STAGING);
  assert.deepEqual(staging.body.nodes[0].parameters.workflowId, 'Unlisted00000099');
  assert.deepEqual(staging.problems, [
    { path: 'nodes[0].parameters.workflowId', node: 'Call', kind: 'unlisted-id', ref: 'Unlisted00000099' },
    { path: 'settings.errorWorkflow', kind: 'unlisted-id', ref: 'Unlisted00000098' },
  ]);
});

test('resolveRefs: a name that only the object prototype knows is not a workflow', () => {
  const r = resolveRefs(wf([exec('Call', 'constructor')]), STAGING);
  assert.equal(r.body.nodes[0].parameters.workflowId, 'constructor');
  assert.deepEqual(r.problems.map((p) => p.kind), ['unlisted-id']);
});

test('resolveRefs: an ID field that is not exactly one valid token is a malformed-token problem', () => {
  for (const value of ['{{n8c:workflow:orders', '{{n8c:workflow:orders}} ', 'x{{n8c:workflow:orders}}', '{{n8c:credential:orders}}', '{{ n8c:workflow:orders }}', '{{n8c:workflow:}}']) {
    const r = resolveRefs(wf([exec('Call', value)]), STAGING);
    assert.equal(r.body.nodes[0].parameters.workflowId, value);
    assert.deepEqual(r.problems, [{ path: 'nodes[0].parameters.workflowId', node: 'Call', kind: 'malformed-token', ref: value }], value);
    assert.deepEqual(r.uses, []);
  }
});

test('resolveRefs: a disabled Execute Workflow node is resolved but does not block publishing', () => {
  const r = resolveRefs(wf([exec('Off', '{{n8c:workflow:orders}}', {}), { ...exec('Off', '{{n8c:workflow:orders}}'), disabled: true }]), STAGING);
  assert.equal(r.body.nodes[1].parameters.workflowId, 'StgOrders0000001');
  assert.deepEqual(r.uses.map((u) => u.blocksPublish), [true, false]);
});

test('resolveRefs: an empty ID field is not a reference', () => {
  const r = resolveRefs(wf([exec('Unset', ''), exec('Unset locator', { __rl: true, mode: 'list', value: '' })]), STAGING);
  assert.deepEqual([r.uses, r.problems], [[], []]);
});

test('resolveRefs: the input body is not changed', () => {
  const body = deepFreeze(wf([exec('Call', locator('DefOrders0000001'))], { errorWorkflow: '{{n8c:workflow:alerts}}', callerIds: 'billing' }));
  const copy = structuredClone(body);
  const r = resolveRefs(body, STAGING);
  assert.deepEqual(body, copy);
  assert.notEqual(r.body.nodes, body.nodes);
});

test('resolveRefs: odd shapes pass through as they are', () => {
  const bodies = [
    { name: 'x', nodes: 'not a list', settings: 'not an object' },
    { name: 'x', nodes: [null, 'text', { ...exec('No params', 'x'), parameters: null }], settings: { errorWorkflow: null, callerIds: [] } },
    { name: 'x', nodes: [exec('Expression', '={{ $json.id }}'), exec('Locator expression', { __rl: true, mode: 'id', value: '={{ $json.id }}' })], settings: { errorWorkflow: '={{ $json.id }}' } },
  ];
  for (const body of bodies) {
    const r = resolveRefs(body, STAGING);
    assert.deepEqual([r.body, r.uses, r.problems], [body, [], []], JSON.stringify(body));
  }
});
