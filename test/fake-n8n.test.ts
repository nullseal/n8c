import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeN8n, type FakeN8n } from './helpers/fake-n8n.ts';
import { N8nClientV2 } from '../src/n8n/v2.ts';
import { N8nClientV3 } from '../src/n8n/v3.ts';

const W = '/api/v1/workflows';
const C = '/api/v1/credentials';

// One raw request: the status and the parsed answer, as n8n would send them.
async function call(n8n: FakeN8n, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await n8n.fetch(n8n.base + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

const one = (version: '2.14' | '2.22' | '3.3' = '3.3') => fakeN8n({ base: 'https://one.example.com', version, idPrefix: 'one' });
const two = (version: '2.14' | '2.22' | '3.3' = '3.3') => fakeN8n({ base: 'https://two.example.com', version, idPrefix: 'two' });

// The smallest body n8n's workflow schema accepts.
const wf = (name: string, extra: Record<string, unknown> = {}) => ({ name, nodes: [], connections: {}, settings: {}, ...extra });

// n8n's own 404 for a missing item, not the fake's "no rule" 404.
function assertNotFound(r: { status: number; body: any }): void {
  assert.equal(r.status, 404);
  assert.equal(r.body.message, 'Not Found');
}

async function create(n8n: FakeN8n, body: unknown): Promise<any> {
  const r = await call(n8n, 'POST', W, body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

// ---- IDs and row shapes

test('IDs are 16 letters and digits starting with the idPrefix', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A'));
  const b = await create(n8n, wf('B'));
  for (const id of [a.id, b.id]) assert.match(id, /^one[A-Za-z0-9]{13}$/);
  assert.notEqual(a.id, b.id);
});

test('an idPrefix that leaves no room for an ID, or is not letters and digits, is refused', () => {
  assert.throws(() => fakeN8n({ base: 'https://one.example.com', version: '3.3', idPrefix: 'x'.repeat(16) }), /idPrefix/);
  assert.throws(() => fakeN8n({ base: 'https://one.example.com', version: '3.3', idPrefix: 'a-b' }), /idPrefix/);
  assert.throws(() => fakeN8n({ base: 'https://one.example.com', version: '3.3', idPrefix: '' }), /idPrefix/);
});

test('an unknown version is refused', () => {
  assert.throws(() => fakeN8n({ base: 'https://one.example.com', version: '2.0' as any, idPrefix: 'one' }), /version "2\.0"/);
});

test('a created workflow answers with the full row, unpublished, description null', async () => {
  const n8n = one();
  const row = await create(n8n, wf('A', { settings: { executionOrder: 'v1' } }));
  assert.equal(row.name, 'A');
  assert.equal(row.active, false);
  assert.equal(row.activeVersionId, null);
  assert.equal(row.isArchived, false);
  assert.deepEqual(row.nodes, []);
  assert.deepEqual(row.connections, {});
  assert.deepEqual(row.settings, { executionOrder: 'v1' });
  assert.equal(row.description, null);
  assert.match(row.versionId, /^[0-9a-f-]{36}$/);
  assert.ok(!Number.isNaN(Date.parse(row.updatedAt)));
  assert.deepEqual(n8n.workflows.get(row.id), row, 'the server-side row is what was answered');
});

test('GET one has description (null when unset); the list never has it', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A', { description: 'about A' }));
  const b = await create(n8n, wf('B'));
  assert.equal((await call(n8n, 'GET', `${W}/${a.id}`)).body.description, 'about A');
  assert.equal((await call(n8n, 'GET', `${W}/${b.id}`)).body.description, null);
  const list = await call(n8n, 'GET', W);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.data.map((w: any) => w.id), [a.id, b.id]);
  for (const w of list.body.data) {
    assert.ok(!('description' in w));
    for (const k of ['id', 'name', 'active', 'activeVersionId', 'isArchived', 'nodes', 'connections', 'settings', 'updatedAt', 'versionId']) assert.ok(k in w, k);
  }
  assert.equal(list.body.nextCursor, null);
});

test('GET of a workflow that does not exist is 404', async () => {
  assertNotFound(await call(one(), 'GET', `${W}/one0000000000999`));
});

test('the list comes in pages of 100 linked by nextCursor', async () => {
  const n8n = one();
  for (let i = 0; i < 205; i++) await create(n8n, wf(`W${i}`));
  const p1 = (await call(n8n, 'GET', W)).body;
  assert.equal(p1.data.length, 100);
  assert.equal(typeof p1.nextCursor, 'string');
  const p2 = (await call(n8n, 'GET', `${W}?cursor=${encodeURIComponent(p1.nextCursor)}`)).body;
  assert.equal(p2.data.length, 100);
  const p3 = (await call(n8n, 'GET', `${W}?cursor=${encodeURIComponent(p2.nextCursor)}`)).body;
  assert.equal(p3.data.length, 5);
  assert.equal(p3.nextCursor, null);
  assert.deepEqual([...p1.data, ...p2.data, ...p3.data].map((w: any) => w.name), Array.from({ length: 205 }, (_, i) => `W${i}`));
});

test('a cursor n8n did not give is 400', async () => {
  const r = await call(one(), 'GET', `${W}?cursor=nonsense`);
  assert.equal(r.status, 400);
});

test('the real client reads every page, and fills descriptions from GET one', async () => {
  const n8n = one();
  for (let i = 0; i < 150; i++) await create(n8n, wf(`W${i}`, i === 120 ? { description: 'the 121st' } : {}));
  const rows = await new N8nClientV3(n8n.base, 'KEY', n8n.fetch).listWorkflows({ descriptions: true });
  assert.equal(rows.length, 150);
  assert.equal(rows[120].description, 'the 121st');
  assert.equal(rows[0].description, null);
  assert.equal(n8n.calls.filter((c) => c.method === 'GET' && c.path.startsWith(`${W}/`)).length, 150);
});

test('calls records method, path with query, and the parsed body', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A'));
  await call(n8n, 'GET', `${W}?cursor=${encodeURIComponent('x')}`);
  await call(n8n, 'GET', `${W}/${a.id}`);
  assert.deepEqual(n8n.calls, [
    { method: 'POST', path: W, body: wf('A') },
    { method: 'GET', path: `${W}?cursor=x` },
    { method: 'GET', path: `${W}/${a.id}` },
  ]);
});

// ---- Requests the fake has no rule for

test('a route the fake has no rule for is 404 naming the method and path', async () => {
  const n8n = one();
  for (const [method, path] of [['GET', '/api/v1/tags'], ['PATCH', `${W}/x`], ['GET', `${W}/x/y`], ['POST', `${C}/x/transfer`], ['GET', `${C}/schema/httpHeaderAuth`], ['GET', `${W}?limit=5`]]) {
    const r = await call(n8n, method, path);
    assert.equal(r.status, 404, `${method} ${path}`);
    assert.ok(r.body.message.includes(`${method} ${path}`), r.body.message);
  }
});

test('a request for another base is a wiring mistake and throws', async () => {
  const n8n = one();
  await assert.rejects(n8n.fetch('https://two.example.com/api/v1/workflows', { method: 'GET' }), /one\.example\.com.*two\.example\.com/);
});

// ---- Two instances side by side

test('two instances share no state', async () => {
  const a = one();
  const b = two();
  const wa = await create(a, wf('A'));
  assert.match(wa.id, /^one/);
  assert.equal(b.workflows.size, 0);
  assert.equal((await call(b, 'GET', `${W}/${wa.id}`)).status, 404);
  assert.deepEqual((await call(b, 'GET', W)).body.data, []);
  const wb = await create(b, wf('A'));
  assert.match(wb.id, /^two/);
  assert.equal(a.workflows.size, 1);
  assert.equal(a.calls.length, 1);
  assert.equal(b.calls.length, 3);
});

// ---- What a workflow body may hold

test('create with id or active in the body is 400', async () => {
  const n8n = one();
  for (const extra of [{ id: 'one0000000000abc' }, { active: false }]) {
    const r = await call(n8n, 'POST', W, wf('A', extra));
    assert.equal(r.status, 400, JSON.stringify(extra));
    assert.match(r.body.message, new RegExp(`request/body/${Object.keys(extra)[0]} is read-only`));
  }
  assert.equal(n8n.workflows.size, 0);
});

test('update with id or active in the body is 400 too, and changes nothing', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A'));
  for (const extra of [{ id: a.id }, { active: true }]) {
    assert.equal((await call(n8n, 'PUT', `${W}/${a.id}`, wf('A2', extra))).status, 400);
  }
  assert.equal(n8n.workflows.get(a.id).name, 'A');
});

test('an unknown top-level key is 400 "must NOT have additional properties", on create and update', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A'));
  for (const key of ['tags', 'meta', 'pinData', 'shared', 'versionId']) {
    for (const [method, path] of [['POST', W], ['PUT', `${W}/${a.id}`]]) {
      const r = await call(n8n, method, path, wf('A', { [key]: {} }));
      assert.equal(r.status, 400, `${method} ${key}`);
      assert.equal(r.body.message, 'request/body must NOT have additional properties');
    }
  }
  assert.equal(n8n.workflows.size, 1);
});

test('a body without name, nodes, connections or settings is 400', async () => {
  const n8n = one();
  for (const key of ['name', 'nodes', 'connections', 'settings']) {
    const body: any = wf('A');
    delete body[key];
    const r = await call(n8n, 'POST', W, body);
    assert.equal(r.status, 400, key);
    assert.equal(r.body.message, `request/body must have required property '${key}'`);
  }
  assert.equal((await call(n8n, 'POST', W, wf('A', { nodes: {} }))).status, 400, 'nodes must be a list');
  assert.equal((await call(n8n, 'POST', W, 'A')).status, 400, 'a body that is not an object');
});

test('staticData is accepted, kept, and null when never sent', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A', { staticData: { lastId: 7 } }));
  assert.deepEqual(a.staticData, { lastId: 7 });
  assert.equal((await create(n8n, wf('B'))).staticData, null);
});

// ---- description, which n8n versions treat differently

const ADDITIONAL = 'request/body must NOT have additional properties';

test('2.14 refuses description on create and update', async () => {
  const n8n = one('2.14');
  let r = await call(n8n, 'POST', W, wf('A', { description: 'd' }));
  assert.equal(r.status, 400);
  assert.equal(r.body.message, ADDITIONAL);
  const a = await create(n8n, wf('A'));
  r = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { description: 'd' }));
  assert.equal(r.status, 400);
  assert.equal(r.body.message, ADDITIONAL);
  assert.equal(n8n.workflows.get(a.id).description, null);
});

test('2.22 refuses description on create and accepts it on update', async () => {
  const n8n = one('2.22');
  const r = await call(n8n, 'POST', W, wf('A', { description: 'd' }));
  assert.equal(r.status, 400);
  assert.equal(r.body.message, ADDITIONAL);
  const a = await create(n8n, wf('A'));
  const u = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { description: 'd' }));
  assert.equal(u.status, 200);
  assert.equal(u.body.description, 'd');
});

test('3.3 accepts description on create and update', async () => {
  const n8n = one('3.3');
  const a = await create(n8n, wf('A', { description: 'd1' }));
  assert.equal(a.description, 'd1');
  const u = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { description: 'd2' }));
  assert.equal(u.body.description, 'd2');
});

test('where description is accepted, null is 400 "Expected string, received null"', async () => {
  const cases: [FakeN8n, string, string][] = [];
  const v22 = one('2.22');
  const v33 = one('3.3');
  cases.push([v22, 'PUT', `${W}/${(await create(v22, wf('A'))).id}`], [v33, 'PUT', `${W}/${(await create(v33, wf('A'))).id}`], [v33, 'POST', W]);
  for (const [n8n, method, path] of cases) {
    const r = await call(n8n, method, path, wf('A', { description: null }));
    assert.equal(r.status, 400, `${method} ${path}`);
    assert.match(r.body.message, /Expected string, received null/);
  }
  assert.equal(v33.workflows.size, 1);
});

test('an update that leaves description out keeps the one saved', async () => {
  const n8n = one('3.3');
  const a = await create(n8n, wf('A', { description: 'keep me' }));
  assert.equal((await call(n8n, 'PUT', `${W}/${a.id}`, wf('A2'))).body.description, 'keep me');
});

test('the real V2 client on 2.14 and 2.22 saves the workflow without the description n8n refuses', async (t) => {
  t.mock.method(console, 'error', () => {}); // the client's warning about the dropped description
  const v14 = one('2.14');
  const c14 = new N8nClientV2(v14.base, 'KEY', v14.fetch);
  const a = await c14.createWorkflow(wf('A', { description: 'd' }));
  await c14.updateWorkflow(a.id, wf('A', { description: 'd' }));
  assert.equal(v14.workflows.get(a.id).description, null);

  const v22 = one('2.22');
  const c22 = new N8nClientV2(v22.base, 'KEY', v22.fetch);
  const b = await c22.createWorkflow(wf('B', { description: 'd' }));
  assert.equal(v22.workflows.get(b.id).description, null);
});

// ---- Update

test('update replaces the content with a new versionId and updatedAt', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A'));
  const nodes = [{ id: 'n1', name: 'Set', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters: {} }];
  const r = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A2', { nodes, settings: { timezone: 'UTC' } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.name, 'A2');
  assert.deepEqual(r.body.nodes, nodes);
  assert.deepEqual(r.body.settings, { timezone: 'UTC' });
  assert.notEqual(r.body.versionId, a.versionId);
  assert.notEqual(r.body.updatedAt, a.updatedAt);
  assert.deepEqual(n8n.workflows.get(a.id), r.body);
});

test('update of a workflow that does not exist is 404', async () => {
  assertNotFound(await call(one(), 'PUT', `${W}/one0000000000999`, wf('A')));
});

test('a webhook node saved without webhookId gets one from the server, on create and update', async () => {
  const n8n = one();
  const hook = { id: 'n1', name: 'Hook', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], parameters: { path: 'x' } };
  const kept = { ...hook, id: 'n2', name: 'Kept', webhookId: 'given-id' };
  const other = { id: 'n3', name: 'Set', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters: {} };
  const a = await create(n8n, wf('A', { nodes: [hook, kept, other] }));
  assert.match(a.nodes[0].webhookId, /^[0-9a-f-]{36}$/);
  assert.equal(a.nodes[1].webhookId, 'given-id');
  assert.ok(!('webhookId' in a.nodes[2]));
  const u = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { nodes: [hook] }));
  assert.match(u.body.nodes[0].webhookId, /^[0-9a-f-]{36}$/);
});
