import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveRefs, toTokens, type RefOptions } from '../src/engine/refs.ts';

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

// Message an Agent (typeVersion 2 on) with its agent defined inline, as n8n 2.49 stores it.
const AGENT = 'n8n-nodes-base.messageAnAgent';
const inlineAgent = (tools: unknown[], instructions = 'Answer briefly.') => ({
  config: { name: 'Helper', model: '', instructions, tools },
});
const agentNode = (name: string, inlineAgentParam: unknown, type = AGENT) =>
  node(name, type, { agentSource: 'inline', agentId: { __rl: true, mode: 'list', value: 'agent-0001' }, inlineAgent: inlineAgentParam, message: 'hi' }, { typeVersion: 3.1 });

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

test('resolveRefs: workflowId is an ID field unless the source is a parameter, a local file or a URL', () => {
  for (const type of [EXEC, TOOL, RETRIEVER]) {
    const elsewhere = ['parameter', 'localFile', 'url'].map((source) => node(`From ${source}`, type, { source, workflowId: 'Unlisted00000099' }));
    const r = resolveRefs(wf(elsewhere), STAGING);
    // n8n ignores workflowId then, so a stale one is no problem.
    assert.deepEqual(r.body.nodes.map((n: any) => n.parameters.workflowId), ['Unlisted00000099', 'Unlisted00000099', 'Unlisted00000099'], type);
    assert.deepEqual([r.uses, r.problems], [[], []], type);
    for (const source of [undefined, '', 'database', '={{ $json.source }}', 'other', null]) {
      const byId = resolveRefs(wf([node('By ID', type, { source, workflowId: 'DefOrders0000001' })]), STAGING);
      assert.equal(byId.body.nodes[0].parameters.workflowId, 'StgOrders0000001', `${type} ${source}`);
      const unlisted = resolveRefs(wf([node('By ID', type, { source, workflowId: 'Unlisted00000099' })]), STAGING);
      assert.deepEqual(unlisted.problems.map((p) => p.kind), ['unlisted-id'], `${type} ${source}`);
    }
  }
});

test('resolveRefs: only an enabled Execute Workflow node reading from the database blocks publishing', () => {
  const blocks = (n: any) => resolveRefs(wf([n]), STAGING).uses.map((u) => u.blocksPublish);
  assert.deepEqual(blocks(exec('Call', 'DefOrders0000001')), [true]);
  for (const source of ['', 'database', null]) assert.deepEqual(blocks(exec('Call', 'DefOrders0000001', { source })), [true], String(source));
  assert.deepEqual(blocks(exec('Call', 'DefOrders0000001', { source: '={{ $json.source }}' })), [false]);
  assert.deepEqual(blocks({ ...exec('Call', 'DefOrders0000001'), disabled: 1 }), [false]);
  assert.deepEqual(blocks(node('Tool', TOOL, { source: 'database', workflowId: 'DefOrders0000001' })), [false]);
});

test('resolveRefs: an expression that is a constant ID (= without {{) is an ID field, and keeps its =', () => {
  const body = wf([
    exec('Raw', '=DefOrders0000001'),
    exec('Bare', '=billing'),
    exec('Short', '=12'),
    exec('Locator', { __rl: true, mode: 'id', value: '=DefAlerts0000003', cachedResultName: 'Alerts' }),
    exec('Unlisted', '=Unlisted00000099'),
    exec('Empty', '='),
  ]);
  const r = resolveRefs(body, STAGING);
  assert.deepEqual(r.body.nodes.map((n: any) => n.parameters.workflowId), [
    '=StgOrders0000001', '=StgBilling000002', '=StgLegacy0000004', { __rl: true, mode: 'id', value: '=StgAlerts0000003' }, '=Unlisted00000099', '=',
  ]);
  // n8n does not check an expression when publishing.
  assert.deepEqual(r.uses.map((u) => [u.localId, u.path, u.blocksPublish]), [
    ['orders', 'nodes[0].parameters.workflowId', false],
    ['billing', 'nodes[1].parameters.workflowId', false],
    ['legacy', 'nodes[2].parameters.workflowId', false],
    ['alerts', 'nodes[3].parameters.workflowId.value', false],
  ]);
  assert.deepEqual(r.problems, [{ path: 'nodes[4].parameters.workflowId', node: 'Unlisted', kind: 'unlisted-id', ref: 'Unlisted00000099' }]);
  // The default environment keeps its raw IDs; a bare localId resolves everywhere.
  const dflt = resolveRefs(body, DEFAULT);
  assert.deepEqual(dflt.body.nodes.map((n: any) => n.parameters.workflowId), body.nodes.map((n: any, i: number) => (i === 1 ? '=DefBilling000002' : n.parameters.workflowId)));
  assert.deepEqual(dflt.problems, []);
  assert.equal(resolveRefs(wf([exec('Token', '={{n8c:workflow:orders}}')]), FRESH).body.nodes[0].parameters.workflowId, '={{n8c:workflow:orders}}');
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

test('resolveRefs: a callerIds entry for a listed workflow missing here is dropped with a notice', () => {
  const listed = { ...LISTED, DefGone000000009: 'gone' };
  const settings = { callerPolicy: 'workflowsFromAList', callerIds: 'DefOrders0000001, DefGone000000009 ,{{n8c:workflow:gone}},gone, Unlisted00000099, {{n8c:workflow:ghost}}' };
  const r = resolveRefs(wf([], settings), envOpts(STAGING_IDS, false, listed));
  // A workflow that is not here cannot call anything: dropping it only narrows who may call.
  assert.equal(r.body.settings.callerIds, 'StgOrders0000001, Unlisted00000099, {{n8c:workflow:ghost}}');
  assert.deepEqual(r.notices, ['DefGone000000009', '{{n8c:workflow:gone}}', 'gone'].map((ref) => ({ path: 'settings.callerIds', kind: 'caller-dropped', ref })));
  // What workflow-ids.json does not list stays a problem.
  assert.deepEqual(r.problems, [
    { path: 'settings.callerIds', kind: 'unlisted-id', ref: 'Unlisted00000099' },
    { path: 'settings.callerIds', kind: 'unknown-workflow', ref: '{{n8c:workflow:ghost}}' },
  ]);
  assert.deepEqual(r.uses.map((u) => u.localId), ['orders', 'ghost']);
  assert.equal(resolveRefs(wf([], { callerIds: 'DefGone000000009' }), envOpts(STAGING_IDS, false, listed)).body.settings.callerIds, '');
  // The default environment sends its raw IDs as written.
  const dflt = resolveRefs(wf([], { callerIds: 'DefOrders0000001,DefGone000000009' }), envOpts(DEFAULT_IDS, true, listed));
  assert.deepEqual([dflt.body.settings.callerIds, dflt.problems, dflt.notices], ['DefOrders0000001,DefGone000000009', [], []]);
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
    { name: 'x', nodes: [], connections: 'not an object', pinData: 'not an object' },
    { name: 'x', nodes: [node('A', CODE, {})], connections: { A: { main: [[{ node: 7 }]] } } },
    { name: 'x', nodes: [
      agentNode('No config', { config: 'text' }),
      agentNode('No tools', { config: { tools: 'none' } }),
      agentNode('Odd tools', inlineAgent([7, { type: 'node', node: 'n' }, { type: 'node', node: { nodeType: TOOL, nodeParameters: 'p' } }])),
      agentNode('Not an agent', 7),
    ] },
  ];
  for (const body of bodies) {
    const r = resolveRefs(body, STAGING);
    assert.deepEqual([r.body, r.uses, r.problems], [body, [], []], JSON.stringify(body));
  }
});

test('resolveRefs: an inline agent\'s workflow tools and node tools are ID fields', () => {
  const agent = inlineAgent([
    { type: 'workflow', workflow: 'Orders', workflowId: 'DefOrders0000001' },
    { type: 'workflow', workflow: 'Billing', workflowId: '{{n8c:workflow:billing}}' },
    { type: 'workflow', workflow: 'Ghost', workflowId: 'Unlisted00000099' },
    { type: 'node', name: 'Alerts', node: {
      nodeType: TOOL, nodeTypeVersion: 2.2,
      nodeParameters: { source: 'database', workflowId: locator('DefAlerts0000003') },
      credentials: { someApi: { id: 'DefOrders0000001', name: 'Key' } },
    } },
    { type: 'node', name: 'From JSON', node: { nodeType: TOOL, nodeTypeVersion: 2.2, nodeParameters: { source: 'parameter', workflowId: 'Unlisted00000098' } } },
    { type: 'custom', id: 'calc', code: 'return 1;' },
  ], 'Look orders up with DefOrders0000001.');
  const r = resolveRefs(wf([agentNode('Ask', agent)]), STAGING);
  const out = r.body.nodes[0].parameters;
  assert.deepEqual(out.inlineAgent.config.tools.map((t: any) => t.workflowId ?? t.node?.nodeParameters?.workflowId), [
    'StgOrders0000001', 'StgBilling000002', 'Unlisted00000099', { __rl: true, mode: 'list', value: 'StgAlerts0000003' }, 'Unlisted00000098', undefined,
  ]);
  assert.deepEqual(out.inlineAgent.config.tools[3].node.credentials, (agent.config.tools[3] as any).node.credentials);
  assert.equal(out.inlineAgent.config.instructions, 'Look orders up with StgOrders0000001.');
  // An agent is not a workflow.
  assert.deepEqual(out.agentId, { __rl: true, mode: 'list', value: 'agent-0001' });
  const at = 'nodes[0].parameters.inlineAgent.config';
  assert.deepEqual(r.uses.map((u) => [u.localId, u.path, u.blocksPublish]), [
    ['orders', `${at}.instructions`, false],
    ['orders', `${at}.tools[0].workflowId`, false],
    ['billing', `${at}.tools[1].workflowId`, false],
    ['alerts', `${at}.tools[3].node.nodeParameters.workflowId.value`, false],
  ]);
  assert.deepEqual(r.problems, [{ path: `${at}.tools[2].workflowId`, node: 'Ask', kind: 'unlisted-id', ref: 'Unlisted00000099' }]);
});

test('resolveRefs: outside its tools an inline agent is ordinary text, a stored agent\'s guardrails included', () => {
  // n8n's inline agent schema is strict and has no config.config block; only a
  // stored agent has tool guardrails.
  const agent = { config: { ...inlineAgent([]).config, config: { guardrails: { tools: [{ id: 'g', kind: 'pii', tools: [{ type: 'workflow', workflowId: 'Unlisted00000099' }] }] } } } };
  const r = resolveRefs(wf([agentNode('Ask', agent)]), STAGING);
  assert.deepEqual([r.body.nodes[0].parameters.inlineAgent, r.uses, r.problems], [agent, [], []]);
});

test('resolveRefs: an inline agent written as JSON text is read as JSON, and rewritten only where it changes', () => {
  const agent = inlineAgent([
    { type: 'workflow', workflow: 'Orders', workflowId: 'DefOrders0000001' },
    { type: 'node', name: 'Admin', node: { nodeType: 'n8n-nodes-base.n8n', nodeTypeVersion: 1, nodeParameters: { workflowId: 'DefBilling000002' } } },
  ]);
  const text = JSON.stringify(agent, null, 2);
  const body = wf([agentNode('Ask', text), agentNode('Ask tool', text, `${AGENT}Tool`)]);
  const r = resolveRefs(body, STAGING);
  for (const n of r.body.nodes) {
    const parsed = JSON.parse(n.parameters.inlineAgent);
    assert.equal(parsed.config.tools[0].workflowId, 'StgOrders0000001');
    // The n8n API node as a tool keeps its IDs, with a notice.
    assert.deepEqual(parsed.config.tools[1], agent.config.tools[1]);
  }
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.notices.map((n) => [n.path, n.kind, n.ref]), [
    ['nodes[0].parameters.inlineAgent.config.tools[1].node.nodeParameters.workflowId', 'n8n-api-node', 'DefBilling000002'],
    ['nodes[1].parameters.inlineAgent.config.tools[1].node.nodeParameters.workflowId', 'n8n-api-node', 'DefBilling000002'],
  ]);
  // Unchanged JSON text keeps its layout.
  assert.deepEqual(resolveRefs(body, DEFAULT).body, body);
});

test('resolveRefs: an inline agent that is an expression or not JSON is ordinary text', () => {
  const body = wf([agentNode('Expr', "={{ $json.agent }} DefOrders0000001"), agentNode('Broken', '{ "config": DefOrders0000001')]);
  const r = resolveRefs(body, STAGING);
  assert.deepEqual(r.body.nodes.map((n: any) => n.parameters.inlineAgent), ['={{ $json.agent }} StgOrders0000001', '{ "config": StgOrders0000001']);
  assert.deepEqual(r.problems, []);
});

// ---- ordinary text ----

const CODE = 'n8n-nodes-base.code';
const ROUTING = [
  'const routes = {',
  "  orders: 'DefOrders0000001',",
  '  billing: "DefBilling000002",',
  '  alerts: `DefAlerts0000003`,',
  "  reports: '{{n8c:workflow:reports}}',",
  '};',
  "const link = 'https://n8n.example.com/workflow/DefOrders0000001?tab=executions';",
  '// not references: xDefOrders0000001 DefOrders0000001x DefOrders00000011 DefOrders0000001é éDefOrders0000001',
  'return [{ json: { route: routes[$json.kind] } }];',
].join('\n');
// The same without the line of IDs inside longer words.
const ROUTING_REFS = ROUTING.split('\n').filter((line) => !line.startsWith('// not references')).join('\n');

test('resolveRefs: a routing table in Code node JavaScript maps every quoted ID and token, and nothing else', () => {
  const r = resolveRefs(wf([node('Route', CODE, { jsCode: ROUTING_REFS })]), STAGING);
  assert.equal(r.body.nodes[0].parameters.jsCode, ROUTING_REFS
    .replace("'DefOrders0000001'", "'StgOrders0000001'")
    .replace('"DefBilling000002"', '"StgBilling000002"')
    .replace('`DefAlerts0000003`', '`StgAlerts0000003`')
    .replace("'{{n8c:workflow:reports}}'", "'StgReports000005'")
    .replace('/workflow/DefOrders0000001?', '/workflow/StgOrders0000001?'));
  assert.deepEqual(r.uses.map((u) => u.localId), ['orders', 'billing', 'alerts', 'reports', 'orders']);
  assert.ok(r.uses.every((u) => u.path === 'nodes[0].parameters.jsCode' && u.node === 'Route' && u.blocksPublish === false));
  assert.deepEqual(r.problems, []);
});

test('resolveRefs: an ID that is part of a longer word is not replaced, and is reported as left over', () => {
  const text = 'xDefOrders0000001 DefOrders0000001x DefOrders00000011 DefOrders0000001é éDefOrders0000001 1DefOrders0000001';
  const r = resolveRefs(wf([node('Note', CODE, { jsCode: text })]), STAGING);
  assert.equal(r.body.nodes[0].parameters.jsCode, text);
  assert.deepEqual(r.uses, []);
  assert.deepEqual(r.problems, [{ path: 'nodes[0].parameters.jsCode', node: 'Note', kind: 'leftover-id', ref: 'DefOrders0000001' }]);
  // The default environment sends its own IDs, so nothing there is left over.
  assert.deepEqual(resolveRefs(wf([node('Note', CODE, { jsCode: text })]), DEFAULT).problems, []);
});

test('resolveRefs: a listed ID after an escape, URL-encoded or in a key is reported where it is left', () => {
  const body = {
    ...wf([
      node('Code', CODE, { jsCode: 'const s = "line\\nDefBilling000002";' }),
      node('Fetch', 'n8n-nodes-base.httpRequest', { url: 'https://n8n.example.com/next?to=%2FDefAlerts0000003' }),
    ]),
    pinData: { Code: [{ json: { DefOrders0000001: true } }] },
  };
  const r = resolveRefs(body, STAGING);
  assert.deepEqual(r.body, body);
  assert.deepEqual(r.problems, [
    { path: 'nodes[0].parameters.jsCode', node: 'Code', kind: 'leftover-id', ref: 'DefBilling000002' },
    { path: 'nodes[1].parameters.url', node: 'Fetch', kind: 'leftover-id', ref: 'DefAlerts0000003' },
    { path: 'pinData.Code[0].json.DefOrders0000001', kind: 'leftover-id', ref: 'DefOrders0000001' },
  ]);
});

test('resolveRefs: a token left for a folder whose name holds a raw ID is not a leftover, but an ID beside it is', () => {
  const folder = 'orders-DefOrders0000001';
  const opts = { ...STAGING, willExist: (l: string) => l === folder || FILES.includes(l) };
  const token = `{{n8c:workflow:${folder}}}`;
  const body = {
    ...wf([
      exec('Call', token),
      // Without the token in between, neither side is an ID.
      node('Code', CODE, { jsCode: `go('${token}'); a${token}DefBilling000002x; DefOrd${token}ers0000001` }),
    ]),
    pinData: { Code: [{ json: { [token]: 1 } }] },
  };
  const r = resolveRefs(body, opts);
  assert.deepEqual(r.pending, [folder]);
  assert.deepEqual(r.problems, [{ path: 'nodes[1].parameters.jsCode', node: 'Code', kind: 'leftover-id', ref: 'DefBilling000002' }]);
});

test('resolveRefs: an ID this environment also uses for a workflow is not a leftover', () => {
  // A copy of the default environment keeps its IDs.
  const copy = envOpts({ ...STAGING_IDS, orders: 'DefOrders0000001' });
  const r = resolveRefs(wf([node('Note', CODE, { jsCode: 'xDefOrders0000001 xDefBilling000002' })]), copy);
  assert.deepEqual(r.problems.map((p) => p.ref), ['DefBilling000002']);
});

test('resolveRefs: punctuation, not just spaces, bounds an ID in text', () => {
  const r = resolveRefs(wf([node('Note', CODE, { jsCode: 'a(DefOrders0000001)b-DefBilling000002_c DefAlerts0000003.' })]), STAGING);
  assert.equal(r.body.nodes[0].parameters.jsCode, 'a(StgOrders0000001)b-StgBilling000002_c StgAlerts0000003.');
});

test('resolveRefs: a listed ID or token inside an expression is mapped', () => {
  const expr = "={{ $json.target === 'DefBilling000002' ? 'billing' : '{{n8c:workflow:alerts}}' }}";
  const r = resolveRefs(wf([node('Pick', 'n8n-nodes-base.set', { assignments: { assignments: [{ name: 'target', value: expr }] } })]), STAGING);
  assert.equal(r.body.nodes[0].parameters.assignments.assignments[0].value, "={{ $json.target === 'StgBilling000002' ? 'billing' : 'StgAlerts0000003' }}");
  assert.deepEqual(r.uses.map((u) => [u.localId, u.path]), [
    ['billing', 'nodes[0].parameters.assignments.assignments[0].value'],
    ['alerts', 'nodes[0].parameters.assignments.assignments[0].value'],
  ]);
});

test('resolveRefs: an expression in an ID field is ordinary text, so only listed IDs and tokens change', () => {
  const expr = "={{ $json.vip ? 'DefBilling000002' : $json.other ? 'Unlisted00000099' : '{{n8c:workflow:orders}}' }}";
  const dynamic = { __rl: true, mode: 'id', value: expr, cachedResultName: 'DefOrders0000001', cachedResultUrl: '/workflow/DefOrders0000001' };
  const r = resolveRefs(wf([exec('Dynamic', expr), exec('Dynamic locator', dynamic)]), STAGING);
  const mapped = "={{ $json.vip ? 'StgBilling000002' : $json.other ? 'Unlisted00000099' : 'StgOrders0000001' }}";
  assert.equal(r.body.nodes[0].parameters.workflowId, mapped);
  // Outside the default environment a locator loses its cached fields, whatever its value.
  assert.deepEqual(r.body.nodes[1].parameters.workflowId, { __rl: true, mode: 'id', value: mapped });
  assert.ok(r.uses.every((u) => !u.blocksPublish));
  assert.deepEqual(r.uses.map((u) => u.path), [
    'nodes[0].parameters.workflowId', 'nodes[0].parameters.workflowId',
    'nodes[1].parameters.workflowId.value', 'nodes[1].parameters.workflowId.value',
  ]);
  assert.deepEqual(r.problems, []);
  // The default environment keeps them, as ordinary text.
  const dflt = resolveRefs(wf([exec('Dynamic locator', dynamic)]), DEFAULT);
  assert.deepEqual(dflt.body.nodes[0].parameters.workflowId, { ...dynamic, value: expr.replace('{{n8c:workflow:orders}}', 'DefOrders0000001') });
});

test('resolveRefs: a prompt, a URL and the workflow description are ordinary text too', () => {
  const body = {
    ...wf([node('Agent', '@n8n/n8n-nodes-langchain.agent', { options: { systemMessage: 'Escalate via {{n8c:workflow:alerts}}.' } }),
      node('Fetch', 'n8n-nodes-base.httpRequest', { url: 'https://n8n.example.com/webhook/DefOrders0000001/run' })]),
    description: 'Calls DefBilling000002',
    pinData: { 'My Node': [{ json: { target: 'DefOrders0000001' } }] },
  };
  const r = resolveRefs(body, STAGING);
  assert.equal(r.body.nodes[0].parameters.options.systemMessage, 'Escalate via StgAlerts0000003.');
  assert.equal(r.body.nodes[1].parameters.url, 'https://n8n.example.com/webhook/StgOrders0000001/run');
  assert.equal(r.body.description, 'Calls StgBilling000002');
  assert.equal(r.body.pinData['My Node'][0].json.target, 'StgOrders0000001');
  assert.deepEqual(r.uses.map((u) => u.path), [
    'nodes[0].parameters.options.systemMessage', 'nodes[1].parameters.url', 'description', 'pinData["My Node"][0].json.target',
  ]);
});

test('resolveRefs: in the default environment raw IDs in text stay, while tokens are resolved', () => {
  const r = resolveRefs(wf([node('Route', CODE, { jsCode: ROUTING })]), DEFAULT);
  // reports is in the files but not created in the default environment yet.
  assert.equal(r.body.nodes[0].parameters.jsCode, ROUTING);
  assert.deepEqual(r.pending, ['reports']);
  assert.deepEqual(r.uses.map((u) => u.localId), ['orders', 'billing', 'alerts', 'reports', 'orders']);
  const created = resolveRefs(wf([node('Route', CODE, { jsCode: ROUTING })]), envOpts({ ...DEFAULT_IDS, reports: 'DefReports000005' }, true));
  assert.equal(created.body.nodes[0].parameters.jsCode, ROUTING.replace('{{n8c:workflow:reports}}', 'DefReports000005'));
});

test('resolveRefs: a workflow not created yet keeps its token in text and is pending', () => {
  const r = resolveRefs(wf([node('Route', CODE, { jsCode: "go('DefOrders0000001', '{{n8c:workflow:newflow}}')" })]), FRESH);
  assert.equal(r.body.nodes[0].parameters.jsCode, "go('{{n8c:workflow:orders}}', '{{n8c:workflow:newflow}}')");
  assert.deepEqual(r.pending, ['newflow', 'orders']);
});

test('resolveRefs: an unknown workflow in text is a problem', () => {
  const r = resolveRefs(wf([node('Route', CODE, { jsCode: "go('{{n8c:workflow:ghost}}')" })]), STAGING);
  assert.deepEqual(r.problems, [{ path: 'nodes[0].parameters.jsCode', node: 'Route', kind: 'unknown-workflow', ref: '{{n8c:workflow:ghost}}' }]);
});

test('resolveRefs: text that starts like a token but is not one is a malformed-token problem and stays as written', () => {
  const text = [
    'a {{n8c:workflow:orders',
    'b {{n8c:wf:orders}}',
    'c {{ n8c:workflow:orders }}',
    'd {{n8c:workflow:}}',
    'e {{n8c:workflow:orders} x',
    'f {{n8c:workflow:orders {{n8c:workflow:billing}}',
  ].join('\n');
  const r = resolveRefs(wf([node('Note', CODE, { jsCode: text })]), STAGING);
  assert.equal(r.body.nodes[0].parameters.jsCode, text.replace('{{n8c:workflow:billing}}', 'StgBilling000002'));
  assert.deepEqual(r.problems.map((p) => [p.kind, p.ref]), [
    ['malformed-token', '{{n8c:workflow:orders'],
    ['malformed-token', '{{n8c:wf:orders}}'],
    ['malformed-token', '{{ n8c:workflow:orders }}'],
    ['malformed-token', '{{n8c:workflow:}}'],
    ['malformed-token', '{{n8c:workflow:orders}'],
    ['malformed-token', '{{n8c:workflow:orders'],
  ]);
  assert.deepEqual(r.uses.map((u) => u.localId), ['billing']);
});

test('resolveRefs: short legacy IDs are skipped in text but still resolve in ID fields', () => {
  const listed = { ...LISTED, Short07: 'alerts', Eight008: 'billing' };
  const code = "if (id === 12) return '12'; const s = 'Short07'; const e = 'Eight008';";
  const r = resolveRefs(wf([node('Code', CODE, { jsCode: code }), exec('Call', '12')]), envOpts(STAGING_IDS, false, listed));
  assert.equal(r.body.nodes[0].parameters.jsCode, code.replace('Eight008', 'StgBilling000002'));
  assert.equal(r.body.nodes[1].parameters.workflowId, 'StgLegacy0000004');
  assert.deepEqual(r.problems, []);
});

test('resolveRefs: the n8n API node keeps its IDs, with a notice for each listed ID left in it', () => {
  const api = node('Get DefOrders0000001', 'n8n-nodes-base.n8n', {
    resource: 'workflow', operation: 'get',
    workflowId: { __rl: true, mode: 'id', value: 'DefOrders0000001', cachedResultName: 'Orders', cachedResultUrl: '/workflow/DefOrders0000001' },
    filters: { note: '{{n8c:workflow:orders}} {{n8c:broken DefBilling000002' },
  });
  const body = {
    ...wf([api, node('Use', 'n8n-nodes-base.set', { value: "={{ $('Get DefOrders0000001').item.json.id }}" })]),
    connections: { 'Get DefOrders0000001': { main: [[{ node: 'Use', type: 'main', index: 0 }]] } },
  };
  const r = resolveRefs(body, STAGING);
  // Its name is ordinary text, like any node name, so what names it follows.
  assert.deepEqual(r.body.nodes[0], { ...api, name: 'Get StgOrders0000001' });
  assert.equal(r.body.nodes[1].parameters.value, "={{ $('Get StgOrders0000001').item.json.id }}");
  assert.deepEqual(Object.keys(r.body.connections), ['Get StgOrders0000001']);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.notices, [
    { path: 'nodes[0].parameters.workflowId.value', node: 'Get DefOrders0000001', kind: 'n8n-api-node', ref: 'DefOrders0000001' },
    { path: 'nodes[0].parameters.workflowId.cachedResultUrl', node: 'Get DefOrders0000001', kind: 'n8n-api-node', ref: 'DefOrders0000001' },
    { path: 'nodes[0].parameters.filters.note', node: 'Get DefOrders0000001', kind: 'n8n-api-node', ref: 'DefBilling000002' },
  ]);
  const dflt = resolveRefs(body, DEFAULT);
  assert.deepEqual([dflt.body, dflt.problems, dflt.notices], [body, [], []]);
});

test('resolveRefs: node ids, webhook ids, credentials and meta are never touched', () => {
  const body = {
    ...wf([node('Call', CODE, { jsCode: '' }, {
      id: 'DefOrders0000001', webhookId: 'DefBilling000002',
      credentials: { httpHeaderAuth: { id: 'DefAlerts0000003', name: '{{n8c:workflow:orders}}' } },
    })]),
    meta: { n8cLocalId: 'DefOrders0000001', templateId: '{{n8c:workflow:orders}}' },
  };
  const r = resolveRefs(body, STAGING);
  assert.deepEqual(r.body, body);
  assert.deepEqual([r.uses, r.problems], [[], []]);
});

test('resolveRefs: a node name is ordinary text, and its connections, pin data and expressions follow it', () => {
  const body = {
    ...wf([
      node('Start', 'n8n-nodes-base.manualTrigger', {}),
      node('Call DefOrders0000001', CODE, { jsCode: 'return [];' }),
      node('Use', 'n8n-nodes-base.set', { value: "={{ $('Call DefOrders0000001').item.json.x }}" }),
    ]),
    connections: {
      Start: { main: [[{ node: 'Call DefOrders0000001', type: 'main', index: 0 }]] },
      'Call DefOrders0000001': { main: [[{ node: 'Use', type: 'main', index: 0 }], null] },
    },
    pinData: { 'Call DefOrders0000001': [{ json: { x: 1 } }] },
  };
  const r = resolveRefs(body, STAGING);
  assert.deepEqual(r.body.nodes.map((n: any) => n.name), ['Start', 'Call StgOrders0000001', 'Use']);
  assert.equal(r.body.nodes[2].parameters.value, "={{ $('Call StgOrders0000001').item.json.x }}");
  assert.deepEqual(r.body.connections, {
    Start: { main: [[{ node: 'Call StgOrders0000001', type: 'main', index: 0 }]] },
    'Call StgOrders0000001': { main: [[{ node: 'Use', type: 'main', index: 0 }], null] },
  });
  assert.deepEqual(r.body.pinData, { 'Call StgOrders0000001': [{ json: { x: 1 } }] });
  // uses and problems name the node as the files do.
  assert.deepEqual(r.uses.map((u) => [u.path, u.node]), [
    ['nodes[1].name', 'Call DefOrders0000001'],
    ['nodes[2].parameters.value', 'Use'],
  ]);
  assert.deepEqual(resolveRefs(body, DEFAULT).body, body);
});

test('resolveRefs: static data kept for a node follows the node when its name changes', () => {
  const body = {
    ...wf([node('Poll DefOrders0000001', 'n8n-nodes-base.rssFeedReadTrigger', {})]),
    staticData: { global: { seen: 1 }, 'node:Poll DefOrders0000001': { lastItemDate: '2026-01-01' }, 'node:Old DefBilling000002': {} },
  };
  const r = resolveRefs(body, STAGING);
  assert.deepEqual(r.body.staticData, { global: { seen: 1 }, 'node:Poll StgOrders0000001': { lastItemDate: '2026-01-01' }, 'node:Old DefBilling000002': {} });
  // A key naming no node of this workflow keeps what it holds, and is reported.
  assert.deepEqual(r.problems, [{ path: 'staticData["node:Old DefBilling000002"]', kind: 'leftover-id', ref: 'DefBilling000002' }]);
});

test('resolveRefs: a body that is not a workflow is ordinary text everywhere, meta and connections included', () => {
  const prompt = {
    name: 'Triage', meta: { owner: 'DefOrders0000001' }, connections: { route: '{{n8c:workflow:alerts}}' },
    nodes: [{ id: 'DefBilling000002', name: 'n', type: EXEC, parameters: { workflowId: 'Unlisted00000099' } }],
    settings: { errorWorkflow: 'Unlisted00000098' }, text: 'xDefOrders0000001',
  };
  const r = resolveRefs(prompt, { ...STAGING, notWorkflow: true });
  assert.deepEqual(r.body, {
    ...prompt, meta: { owner: 'StgOrders0000001' }, connections: { route: 'StgAlerts0000003' },
    nodes: [{ ...prompt.nodes[0], id: 'StgBilling000002' }],
  });
  assert.deepEqual(r.uses, [
    { localId: 'orders', path: 'meta.owner', blocksPublish: false },
    { localId: 'alerts', path: 'connections.route', blocksPublish: false },
    { localId: 'billing', path: 'nodes[0].id', blocksPublish: false },
  ]);
  assert.deepEqual(r.problems, [{ path: 'text', kind: 'leftover-id', ref: 'DefOrders0000001' }]);
  assert.deepEqual(resolveRefs({ 'DefOrders0000001 key': 1 }, { ...STAGING, notWorkflow: true }).problems,
    [{ path: '["DefOrders0000001 key"]', kind: 'leftover-id', ref: 'DefOrders0000001' }]);
});

test('resolveRefs: nodes that end up with the same name are a duplicate-name problem', () => {
  const body = wf([
    node('Call StgOrders0000001', CODE, {}),
    node('Call DefOrders0000001', CODE, {}),
    node('Call {{n8c:workflow:orders}}', CODE, {}),
    node('Call DefBilling000002', CODE, {}),
  ]);
  const r = resolveRefs(body, STAGING);
  assert.deepEqual(r.problems, [
    { path: 'nodes[1].name', node: 'Call DefOrders0000001', kind: 'duplicate-name', ref: 'Call StgOrders0000001' },
    { path: 'nodes[2].name', node: 'Call {{n8c:workflow:orders}}', kind: 'duplicate-name', ref: 'Call StgOrders0000001' },
  ]);
  const dflt = resolveRefs(wf([node('Call DefOrders0000001', CODE, {}), node('Call {{n8c:workflow:orders}}', CODE, {})]), DEFAULT);
  assert.deepEqual(dflt.problems.map((p) => [p.kind, p.path]), [['duplicate-name', 'nodes[1].name']]);
  // Names that were the same in the files are not this module's business.
  assert.deepEqual(resolveRefs(wf([node('Same', CODE, {}), node('Same', CODE, {})]), STAGING).problems, []);
});

test('resolveRefs: a body that is plain text is ordinary text', () => {
  const r = resolveRefs('Escalate via {{n8c:workflow:alerts}} or DefOrders0000001', STAGING);
  assert.equal(r.body, 'Escalate via StgAlerts0000003 or StgOrders0000001');
  assert.deepEqual(r.uses, [{ localId: 'alerts', path: '', blocksPublish: false }, { localId: 'orders', path: '', blocksPublish: false }]);
});

test('resolveRefs: the same body resolved for two environments holds no ID from the other, nor from the default', () => {
  const body = wf([
    exec('Call', locator('DefOrders0000001')),
    exec('Call token', '{{n8c:workflow:reports}}'),
    node('Tool', TOOL, { workflowId: 'billing' }),
    node('Route', CODE, { jsCode: ROUTING_REFS }),
    node('Pick', 'n8n-nodes-base.set', { value: "={{ $json.a ? 'DefAlerts0000003' : 'x' }}" }),
  ], { errorWorkflow: 'DefAlerts0000003', callerIds: 'DefOrders0000001, legacy' });
  const staging = JSON.stringify(resolveRefs(body, STAGING).body);
  const prod = JSON.stringify(resolveRefs(body, PROD).body);
  const long = (ids: Record<string, string>) => Object.values(ids).filter((id) => id.length >= 8);
  for (const id of [...long(DEFAULT_IDS), ...long(PROD_IDS)]) assert.ok(!staging.includes(id), `staging holds ${id}`);
  for (const id of [...long(DEFAULT_IDS), ...long(STAGING_IDS)]) assert.ok(!prod.includes(id), `prod holds ${id}`);
  assert.ok(!staging.includes('{{n8c:') && !prod.includes('{{n8c:'), 'every token resolved');
  for (const id of long(STAGING_IDS)) assert.ok(staging.includes(id), `staging uses ${id}`);
  for (const id of long(PROD_IDS)) assert.ok(prod.includes(id), `prod uses ${id}`);
});

test('resolveRefs: an existing tree in the default environment comes out exactly as it went in', () => {
  const body = wf([exec('Call', locator('Old0000000000001')), node('Route', CODE, { jsCode: "go('Old0000000000002')" })], { errorWorkflow: 'Old0000000000003' });
  const r = resolveRefs(body, envOpts({}, true, {}));
  assert.deepEqual(r, { body, uses: [], pending: [], problems: [], notices: [] });
});

test('resolveRefs: a node without a name gives uses and problems without one', () => {
  const nameless = { type: EXEC, parameters: { workflowId: '{{n8c:workflow:orders}}', note: 'DefBilling000002 {{n8c:workflow:ghost}}' } };
  const r = resolveRefs(wf([nameless]), STAGING);
  assert.deepEqual(r.uses, [
    { localId: 'orders', path: 'nodes[0].parameters.workflowId', blocksPublish: true },
    { localId: 'billing', path: 'nodes[0].parameters.note', blocksPublish: false },
    { localId: 'ghost', path: 'nodes[0].parameters.note', blocksPublish: false },
  ]);
  assert.deepEqual(r.problems, [{ path: 'nodes[0].parameters.note', kind: 'unknown-workflow', ref: '{{n8c:workflow:ghost}}' }]);
});

test('resolveRefs: an array body gets indexed paths', () => {
  const r = resolveRefs([{ text: 'DefOrders0000001' }], STAGING);
  assert.deepEqual(r.body, [{ text: 'StgOrders0000001' }]);
  assert.deepEqual(r.uses.map((u) => u.path), ['[0].text']);
});

// ---- toTokens ----

const reverse = (ids: Record<string, string>) => {
  const byId = new Map(Object.entries(ids).map(([localId, id]) => [id, localId]));
  return (n8nId: string) => byId.get(n8nId);
};
const FROM_DEFAULT = reverse(DEFAULT_IDS);
const FROM_STAGING = reverse(STAGING_IDS);

// A locator as toTokens leaves it once converted: no cached fields.
function withoutCache(body: any): any {
  const out = structuredClone(body);
  for (const n of out.nodes ?? []) {
    const id = n.parameters?.workflowId;
    if (id && typeof id === 'object') { delete id.cachedResultName; delete id.cachedResultUrl; }
  }
  return out;
}

test('toTokens: ID fields in both shapes become tokens, and a converted locator loses its cached fields', () => {
  const body = wf([
    exec('A', 'DefOrders0000001'),
    exec('B', locator('DefBilling000002')),
    node('Tool', TOOL, { workflowId: locator('Unknown000000099') }),
    node('Retriever', RETRIEVER, { workflowId: '12' }),
    exec('Already', '{{n8c:workflow:alerts}}'),
  ], { errorWorkflow: 'DefAlerts0000003', callerIds: 'DefOrders0000001,  12 ,Unknown000000099' });
  const t = toTokens(body, FROM_DEFAULT);
  assert.deepEqual(t.nodes.map((n: any) => n.parameters.workflowId), [
    '{{n8c:workflow:orders}}',
    { __rl: true, mode: 'list', value: '{{n8c:workflow:billing}}' },
    locator('Unknown000000099'),
    '{{n8c:workflow:legacy}}',
    '{{n8c:workflow:alerts}}',
  ]);
  assert.deepEqual(t.settings, { errorWorkflow: '{{n8c:workflow:alerts}}', callerIds: '{{n8c:workflow:orders}},  {{n8c:workflow:legacy}} ,Unknown000000099' });
  assert.equal(toTokens(wf([], { errorWorkflow: 'DEFAULT' }), FROM_DEFAULT).settings.errorWorkflow, 'DEFAULT');
});

test('toTokens: raw IDs in ordinary text become tokens as whole words of 8 characters or more', () => {
  const t = toTokens(wf([node('Route', CODE, { jsCode: ROUTING + "\nif (id === 12) return '12';" })]), FROM_DEFAULT);
  assert.equal(t.nodes[0].parameters.jsCode, ROUTING
    .replace("'DefOrders0000001'", "'{{n8c:workflow:orders}}'")
    .replace('"DefBilling000002"', '"{{n8c:workflow:billing}}"')
    .replace('`DefAlerts0000003`', '`{{n8c:workflow:alerts}}`')
    .replace('/workflow/DefOrders0000001?', '/workflow/{{n8c:workflow:orders}}?') + "\nif (id === 12) return '12';");
});

test('toTokens: a constant ID written as an expression becomes a token after its =', () => {
  const t = toTokens(wf([exec('Raw', '=DefOrders0000001'), exec('Short', '=12'), exec('Unknown', '=Unknown000000099')]), FROM_DEFAULT);
  assert.deepEqual(t.nodes.map((n: any) => n.parameters.workflowId), ['={{n8c:workflow:orders}}', '={{n8c:workflow:legacy}}', '=Unknown000000099']);
});

test('toTokens: an inline agent\'s workflow IDs become tokens, in an object or in JSON text', () => {
  const agent = inlineAgent([{ type: 'workflow', workflow: 'Orders', workflowId: 'DefOrders0000001' }]);
  const t = toTokens(wf([agentNode('Object', agent), agentNode('Text', JSON.stringify(agent))]), FROM_DEFAULT);
  for (const inline of [t.nodes[0].parameters.inlineAgent, JSON.parse(t.nodes[1].parameters.inlineAgent)]) {
    assert.equal(inline.config.tools[0].workflowId, '{{n8c:workflow:orders}}');
  }
});

test('toTokens: an expression in an ID field is converted as text, and tokens or broken tokens in text stay', () => {
  const expr = "={{ $json.vip ? 'DefBilling000002' : '{{n8c:workflow:orders}}' }} {{n8c:broken";
  const t = toTokens(wf([exec('Dynamic', expr)]), FROM_DEFAULT);
  assert.equal(t.nodes[0].parameters.workflowId, "={{ $json.vip ? '{{n8c:workflow:billing}}' : '{{n8c:workflow:orders}}' }} {{n8c:broken");
});

test('toTokens: the n8n API node, identities and meta are never touched', () => {
  const body = {
    ...wf([
      node('Other n8n', 'n8n-nodes-base.n8n', { workflowId: { __rl: true, mode: 'id', value: 'DefOrders0000001' } }),
      node('Call', CODE, { jsCode: '' }, { id: 'DefOrders0000001', webhookId: 'DefBilling000002', credentials: { a: { id: 'DefAlerts0000003', name: 'x' } } }),
    ]),
    meta: { n8cLocalId: 'orders', templateId: 'DefOrders0000001' },
  };
  assert.deepEqual(toTokens(body, FROM_DEFAULT), body);
});

test('toTokens: a localId that cannot be written as a token leaves the raw ID', () => {
  const odd = (id: string) => (id === 'DefOrders0000001' ? 'my folder' : ({} as any)[id]);
  const body = wf([exec('Call', 'DefOrders0000001'), node('Code', CODE, { jsCode: "go('DefOrders0000001'); constructor;" })]);
  assert.deepEqual(toTokens(body, odd), body);
});

test('toTokens then resolveRefs: a body that is not a workflow has its IDs tokenised under meta and connections too', () => {
  const prompt = { name: 'Triage', meta: { owner: 'DefOrders0000001' }, connections: { route: 'DefAlerts0000003' }, text: 'Bill via DefBilling000002.' };
  const tokens = toTokens(prompt, FROM_DEFAULT, { notWorkflow: true });
  assert.deepEqual(tokens, {
    name: 'Triage', meta: { owner: '{{n8c:workflow:orders}}' }, connections: { route: '{{n8c:workflow:alerts}}' }, text: 'Bill via {{n8c:workflow:billing}}.',
  });
  assert.deepEqual(resolveRefs(tokens, { ...DEFAULT, notWorkflow: true }).body, prompt);
  const staging = resolveRefs(tokens, { ...STAGING, notWorkflow: true });
  assert.deepEqual(staging.body, { name: 'Triage', meta: { owner: 'StgOrders0000001' }, connections: { route: 'StgAlerts0000003' }, text: 'Bill via StgBilling000002.' });
  assert.deepEqual(staging.problems, []);
  // Without the option the body is a workflow, as before: meta keeps its IDs.
  assert.equal(toTokens(prompt, FROM_DEFAULT).meta.owner, 'DefOrders0000001');
});

test('toTokens: the input body is not changed', () => {
  const body = deepFreeze(wf([exec('Call', locator('DefOrders0000001'))], { errorWorkflow: 'DefAlerts0000003' }));
  const copy = structuredClone(body);
  toTokens(body, FROM_DEFAULT);
  assert.deepEqual(body, copy);
});

// A body as n8n returns it for an environment whose IDs are `ids`.
const pulledBody = (ids: Record<string, string>) => ({
  ...wf([
    exec('Call orders', locator(ids.orders)),
    exec('Call billing', ids.billing),
    exec('Off', ids.alerts, { disabled: true }),
    node('Tool', TOOL, { workflowId: locator(ids.legacy) }),
    node('Route', CODE, { jsCode: `const r = { a: '${ids.orders}', b: "${ids.billing}" }; // ${ids.alerts}x` }),
    node('Pick', 'n8n-nodes-base.set', { value: `={{ $json.x === '${ids.alerts}' }}` }),
    node('Unknown', EXEC, { workflowId: { __rl: true, mode: 'id', value: '={{ $json.id }}' } }),
    node(`Run ${ids.orders}`, CODE, { jsCode: `$('Run ${ids.orders}')` }, { id: 'node-run' }),
    agentNode('Ask', inlineAgent([{ type: 'workflow', workflow: 'Billing', workflowId: ids.billing }])),
  ], { errorWorkflow: ids.alerts, callerIds: `${ids.orders}, ${ids.billing}` }),
  connections: { Route: { main: [[{ node: `Run ${ids.orders}`, type: 'main', index: 0 }]] } },
  meta: { n8cLocalId: 'caller' },
});

test('toTokens then resolveRefs gives back the default environment body, apart from the cached fields', () => {
  const body = pulledBody(DEFAULT_IDS);
  const tokens = toTokens(body, FROM_DEFAULT);
  assert.ok(!JSON.stringify(tokens.nodes).includes('DefOrders0000001'), 'the files hold no raw ID');
  const r = resolveRefs(tokens, DEFAULT);
  assert.deepEqual(r.body, withoutCache(body));
  assert.deepEqual([r.pending, r.problems], [[], []]);
});

test('toTokens then resolveRefs gives back another environment\'s body, apart from the cached fields', () => {
  const body = pulledBody(STAGING_IDS);
  const r = resolveRefs(toTokens(body, FROM_STAGING), STAGING);
  assert.deepEqual(r.body, withoutCache(body));
  assert.deepEqual([r.pending, r.problems], [[], []]);
});

test('toTokens then resolveRefs keeps a numeric ID a number in the default environment', () => {
  const body = wf([exec('Numeric', 12), exec('Numeric locator', { __rl: true, mode: 'id', value: 12 })], { errorWorkflow: 12, callerIds: 12 });
  const tokens = toTokens(body, FROM_DEFAULT);
  assert.deepEqual(tokens, body);
  assert.deepEqual(resolveRefs(tokens, DEFAULT).body, body);
  // Elsewhere a listed numeric ID still maps.
  const staging = resolveRefs(tokens, STAGING).body;
  assert.deepEqual([staging.nodes[0].parameters.workflowId, staging.nodes[1].parameters.workflowId.value, staging.settings.errorWorkflow, staging.settings.callerIds],
    ['StgLegacy0000004', 'StgLegacy0000004', 'StgLegacy0000004', 'StgLegacy0000004']);
});

test('resolveRefs: in the default environment a listed ID in text whose workflow is gone stays, with no problem', () => {
  const listed = { ...LISTED, DefGone000000009: 'gone' };
  const body = wf([node('Route', CODE, { jsCode: "go('DefGone000000009')" })]);
  const r = resolveRefs(body, envOpts(DEFAULT_IDS, true, listed));
  assert.deepEqual([r.body, r.problems, r.notices], [body, [], []]);
  assert.deepEqual(r.uses.map((u) => u.localId), ['gone']);
});

test('resolveRefs: a listed ID with regular-expression characters matches only itself', () => {
  const listed = { ...LISTED, 'Def.Orders+0001': 'orders' };
  const text = 'a Def.Orders+0001 b DefXOrders+0001 c Def.Orders0001 d DefOrders+0001';
  const r = resolveRefs(wf([node('Note', CODE, { jsCode: text })]), envOpts(STAGING_IDS, false, listed));
  assert.equal(r.body.nodes[0].parameters.jsCode, 'a StgOrders0000001 b DefXOrders+0001 c Def.Orders0001 d DefOrders+0001');
});

test('resolveRefs: a "__proto__" key in user data stays an ordinary key', () => {
  const body = JSON.parse('{"name":"x","nodes":[],"pinData":{"__proto__":{"target":"DefOrders0000001"}}}');
  const r = resolveRefs(body, STAGING);
  assert.ok(Object.hasOwn(r.body.pinData, '__proto__'));
  assert.equal(JSON.stringify(r.body), '{"name":"x","nodes":[],"pinData":{"__proto__":{"target":"StgOrders0000001"}}}');
});

test('resolveRefs: "__proto__" keys anywhere in the body survive, so an existing tree comes out the same', () => {
  const text = '{"__proto__":{"a":1},"name":"x","nodes":[{"__proto__":{"b":2},"name":"Call","type":"n8n-nodes-base.executeWorkflow",'
    + '"parameters":{"__proto__":{"c":3},"workflowId":{"__proto__":{"d":4},"__rl":true,"mode":"list","value":"Old0000000000001"}}}],'
    + '"connections":{"__proto__":{"main":[]}},"settings":{"__proto__":{"e":5},"errorWorkflow":"Old0000000000002"}}';
  const r = resolveRefs(JSON.parse(text), envOpts({}, true, {}));
  assert.equal(JSON.stringify(r.body), text);
});

// ---- property: nothing listed is left unreported ----

// A fixed-seed generator (mulberry32), so a failure can be reproduced:
// rand(n) is an integer in [0, n).
function rng(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

// A random body for workflows `localIds` whose default-environment IDs are
// `ids`, with those IDs (and tokens) in every place a workflow can hold them.
function randomBody(rand: (n: number) => number, localIds: string[], ids: Record<string, string>): any {
  const pick = <T>(xs: T[]): T => xs[rand(xs.length)];
  const local = () => pick([...localIds, 'ghost']);
  const raw = () => ids[pick(localIds)];
  // How a reference is written: a raw ID, a token, a bare localId, or a broken token.
  const ref = () => pick([raw, raw, () => `{{n8c:workflow:${local()}}}`, local, () => `{{n8c:workflow:${raw()}`])();
  // Ordinary text around an ID: some contexts keep it a whole word, some do not.
  const inText = () => pick([
    () => `'${ref()}'`, () => `"x\\n${raw()}"`, () => `%2F${raw()}`, () => `x${raw()}`, () => `${raw()}9`,
    () => `https://n8n.example.com/workflow/${raw()}?a=1`, () => `$('Call ${raw()}')`, () => `{{n8c:workflow:${local()}}}`,
  ])();
  const text = () => Array.from({ length: 1 + rand(3) }, inText).join(pick([' ', '\n', ', ', '']));
  const idValue = () => pick([ref, ref, () => `=${raw()}`, () => `={{ '${raw()}' }}`, () => `=${local()}`])();
  const loc = () => ({ __rl: true, mode: pick(['list', 'id']), value: idValue(), cachedResultName: text(), cachedResultUrl: `/workflow/${raw()}` });
  const idField = () => (rand(2) ? idValue() : loc());
  const source = () => pick([{}, { source: 'database' }, { source: '' }, { source: 'parameter' }, { source: 'url' }, { source: '={{ $json.s }}' }]);
  const agent = () => ({
    config: {
      instructions: text(),
      tools: [
        { type: 'workflow', workflow: text(), workflowId: idValue() },
        { type: 'node', name: text(), node: { nodeType: TOOL, nodeTypeVersion: 2, nodeParameters: { ...source(), workflowId: idField() }, credentials: { a: { id: 'cred-1', name: 'c' } } } },
        { type: 'node', name: 'admin', node: { nodeType: 'n8n-nodes-base.n8n', nodeTypeVersion: 1, nodeParameters: { workflowId: raw(), note: text() } } },
      ],
    },
  });
  const names: string[] = [];
  const makers = [
    () => node(text(), EXEC, { ...source(), workflowId: idField() }, rand(2) ? { disabled: true } : {}),
    () => node(text(), pick([TOOL, RETRIEVER]), { ...source(), workflowId: idField() }),
    () => node(text(), CODE, { jsCode: text(), [raw()]: text() }),
    () => node(text(), 'n8n-nodes-base.set', { value: `={{ ${text()} }}`, nested: { [`k${raw()}`]: [text(), idValue()] } }),
    () => node(`Get ${raw()}`, 'n8n-nodes-base.n8n', { workflowId: loc(), filters: { note: text() } }),
    () => agentNode(text(), rand(2) ? agent() : JSON.stringify(agent(), null, rand(2) ? 2 : undefined), pick([AGENT, `${AGENT}Tool`])),
    // Never to be touched, so never searched: node identities and credentials.
    () => node(text(), CODE, { jsCode: '' }, { id: raw(), webhookId: raw(), credentials: { api: { id: raw(), name: text() } } }),
  ];
  const nodes = Array.from({ length: 1 + rand(6) }, () => {
    const n = pick(makers)();
    names.push(n.name);
    return n;
  });
  return {
    name: text(), description: text(), nodes,
    connections: Object.fromEntries(names.map((nm) => [nm, { main: [[{ node: pick([...names, `Gone ${raw()}`]), type: 'main', index: 0 }]] }])),
    settings: { errorWorkflow: idValue(), callerIds: Array.from({ length: rand(4) }, ref).join(pick([',', ', '])) },
    pinData: { [pick(names)]: [{ json: { [raw()]: text() } }] },
    staticData: { [`node:${pick(names)}`]: { last: text() }, [`node:Old ${raw()}`]: {} },
    meta: { note: text(), templateId: raw() },
  };
}

// The body without the parts that keep their IDs by design.
function withoutKeptParts(body: any): any {
  const out = structuredClone(body);
  delete out.meta;
  for (const n of out.nodes) { delete n.id; delete n.webhookId; delete n.credentials; }
  return out;
}

test('resolveRefs: for another environment, no listed ID is left in a random body unless a problem or a notice names it', () => {
  const rand = rng(7);
  const alnum = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const newId = (): string => Array.from({ length: 16 }, () => alnum[rand(alnum.length)]).join('');
  let leftovers = 0;
  let notices = 0;
  let mapped = 0;
  for (let round = 0; round < 300; round++) {
    const localIds = ['w1', 'w2', 'w3', 'w4', 'w5'];
    const defaultIds = Object.fromEntries(localIds.map((l) => [l, newId()]));
    // w1 exists here with a new ID, w2 kept its default ID (a copied
    // environment), w3 will be created, w4 and w5 are gone.
    const here: Record<string, string> = { w1: newId(), w2: defaultIds.w2 };
    const opts: RefOptions = {
      isDefaultEnv: false,
      idOf: (l) => (Object.hasOwn(here, l) ? here[l] : undefined),
      willExist: (l) => l === 'w3',
      listedIds: Object.fromEntries(localIds.map((l) => [defaultIds[l], l])),
    };
    const body = randomBody(rand, localIds, defaultIds);
    const r = resolveRefs(body, opts);
    const sent = JSON.stringify(withoutKeptParts(r.body));
    const named = [...r.problems, ...r.notices].map((x) => x.ref);
    for (const l of ['w1', 'w3', 'w4', 'w5']) {
      const id = defaultIds[l];
      if (sent.includes(id)) assert.ok(named.some((ref) => ref.includes(id)), `round ${round}: ${id} (${l}) is left in ${sent}`);
    }
    // w2's default ID is also its ID here, so it is never a leftover.
    assert.ok(!r.problems.some((p) => p.kind === 'leftover-id' && p.ref === defaultIds.w2), `round ${round}: own ID reported`);
    mapped += r.uses.length;
    leftovers += r.problems.filter((p) => p.kind === 'leftover-id').length;
    notices += r.notices.length;
  }
  // The bodies did exercise every outcome.
  assert.ok(leftovers > 1000 && notices > 500 && mapped > 2000, `${leftovers} leftovers, ${notices} notices, ${mapped} uses`);
});
