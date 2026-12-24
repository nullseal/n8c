import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeN8n, type FakeN8n, type FakeN8nVersion } from './helpers/fake-n8n.ts';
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

const one = (version: FakeN8nVersion = '3.3') => fakeN8n({ base: 'https://one.example.com', version, idPrefix: 'one' });
const two = (version: FakeN8nVersion = '3.3') => fakeN8n({ base: 'https://two.example.com', version, idPrefix: 'two' });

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
  for (const [method, path] of [['GET', '/api/v1/variables'], ['DELETE', '/api/v1/tags/x'], ['PATCH', `${W}/x`], ['GET', `${W}/x/y`], ['POST', `${C}/x/transfer`], ['GET', `${C}/schema/httpHeaderAuth`], ['GET', `${W}?limit=5`]]) {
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

const VERSIONS = ['2.14', '2.22', '2.49', '3.3', '3.8'] as const;
// 2.49 and 3.8 follow 3.3's rules, Cron and Interval aside (see the fake).
const newer = (v: string): boolean => v !== '2.14' && v !== '2.22';
const ADDITIONAL = 'request/body must NOT have additional properties';
// What n8n's schema marks read-only, on every version; 3.3 adds activeVersionId.
const READ_ONLY = ['id', 'active', 'createdAt', 'updatedAt', 'isArchived', 'versionId', 'triggerCount', 'meta', 'tags', 'activeVersion'];

test('a read-only key in the body is 400 naming it, on create and update, on every version', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const a = await create(n8n, wf('A'));
    const keys = newer(v) ? [...READ_ONLY, 'activeVersionId'] : READ_ONLY;
    for (const key of keys) {
      for (const [method, path] of [['POST', W], ['PUT', `${W}/${a.id}`]]) {
        const r = await call(n8n, method, path, wf('A2', { [key]: null }));
        assert.equal(r.status, 400, `${v} ${method} ${key}`);
        assert.equal(r.body.message, `request/body/${key} is read-only`);
      }
    }
    assert.equal(n8n.workflows.size, 1);
    assert.equal(n8n.workflows.get(a.id).name, 'A');
  }
});

test('an unknown top-level key is 400: "must NOT have additional properties" on 2.14 and 2.22, "Unrecognized key" on 2.49 and 3.3', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const a = await create(n8n, wf('A'));
    // activeVersionId is no key at all in 2.x's schema.
    for (const key of newer(v) ? ['color'] : ['color', 'activeVersionId']) {
      for (const [method, path] of [['POST', W], ['PUT', `${W}/${a.id}`]]) {
        const r = await call(n8n, method, path, wf('A', { [key]: {} }));
        assert.equal(r.status, 400, `${v} ${method} ${key}`);
        assert.equal(r.body.message, newer(v) ? `request/body Unrecognized key(s) in object: '${key}'` : ADDITIONAL);
      }
    }
    assert.equal(n8n.workflows.size, 1);
  }
});

test('pinData is accepted on every version, kept when left out, and null when never sent', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const pinData = { Set: [{ json: { a: 1 } }] };
    const a = await create(n8n, wf('A', { pinData }));
    assert.deepEqual(a.pinData, pinData, v);
    assert.equal((await create(n8n, wf('B'))).pinData, null, v);
    const kept = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A2'));
    assert.deepEqual(kept.body.pinData, pinData, v);
    const cleared = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A3', { pinData: null }));
    assert.equal(cleared.body.pinData, null, v);
    const listed = (await call(n8n, 'GET', W)).body.data;
    assert.ok(listed.every((w: any) => 'pinData' in w), `${v}: the list has pinData`);
  }
});

test('nodeGroups: 3.3 takes it on create and update and has it on every row, [] by default', async () => {
  const n8n = one('3.3');
  const groups = [{ id: 'g1', name: 'Group', nodeIds: ['n1'] }];
  const a = await create(n8n, wf('A', { nodeGroups: groups }));
  assert.deepEqual(a.nodeGroups, groups);
  const b = await create(n8n, wf('B'));
  assert.deepEqual(b.nodeGroups, []);
  assert.deepEqual((await call(n8n, 'GET', `${W}/${b.id}`)).body.nodeGroups, []);
  assert.ok((await call(n8n, 'GET', W)).body.data.every((w: any) => Array.isArray(w.nodeGroups)));
  assert.deepEqual((await call(n8n, 'PUT', `${W}/${a.id}`, wf('A2'))).body.nodeGroups, groups, 'left out, kept');
  assert.deepEqual((await call(n8n, 'PUT', `${W}/${b.id}`, wf('B2', { nodeGroups: groups }))).body.nodeGroups, groups);
});

test('nodeGroups: 2.14 and 2.22 refuse it and have no such field', async () => {
  for (const v of ['2.14', '2.22'] as const) {
    const n8n = one(v);
    const a = await create(n8n, wf('A'));
    assert.ok(!('nodeGroups' in a), v);
    for (const [method, path] of [['POST', W], ['PUT', `${W}/${a.id}`]]) {
      const r = await call(n8n, method, path, wf('A', { nodeGroups: [] }));
      assert.equal(r.status, 400, `${v} ${method}`);
      assert.equal(r.body.message, ADDITIONAL);
    }
  }
});

test('shared, and parentFolderId on 3.3, name projects and folders the fake does not model: 404', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const a = await create(n8n, wf('A'));
    for (const [method, path] of [['POST', W], ['PUT', `${W}/${a.id}`]]) {
      const r = await call(n8n, method, path, wf('A', { shared: [] }));
      assert.equal(r.status, 404, `${v} ${method}`);
      assert.match(r.body.message, /fake n8n has no rule for projects/);
    }
  }
  const n8n = one('3.3');
  const a = await create(n8n, wf('A'));
  for (const [method, path] of [['POST', W], ['PUT', `${W}/${a.id}`]]) {
    const r = await call(n8n, method, path, wf('A', { parentFolderId: 'folder1' }));
    assert.equal(r.status, 404, method);
    assert.match(r.body.message, /fake n8n has no rule for folders/);
  }
  const old = one('2.22');
  assert.equal((await call(old, 'POST', W, wf('A', { parentFolderId: 'folder1' }))).body.message, ADDITIONAL);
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
  assert.equal((await call(n8n, 'POST', W, wf('A', { nodes: [null] }))).status, 400, 'nodes must be objects');
  assert.equal((await call(n8n, 'POST', W, 'A')).status, 400, 'a body that is not an object');
});

test('staticData is accepted, kept, and null when never sent', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A', { staticData: { lastId: 7 } }));
  assert.deepEqual(a.staticData, { lastId: 7 });
  assert.equal((await create(n8n, wf('B'))).staticData, null);
});

// ---- What workflow settings may hold

test('each settings key must have the type n8n gives it, on create and update, on every version', async () => {
  // [key, a value n8n refuses, the 2.x message, the 3.3 message]
  const refused: [string, unknown, string, string][] = [
    ['saveExecutionProgress', 'DEFAULT', 'must be boolean', 'Expected boolean, received string'],
    ['saveManualExecutions', 'DEFAULT', 'must be boolean', 'Expected boolean, received string'],
    ['saveDataErrorExecution', 'DEFAULT', 'must be equal to one of the allowed values: all, none', "Invalid enum value. Expected 'all' | 'none', received 'DEFAULT'"],
    ['saveDataSuccessExecution', true, 'must be string', "Expected 'all' | 'none', received boolean"],
    ['executionTimeout', '3600', 'must be number', 'Expected number, received string'],
    ['errorWorkflow', 5, 'must be string', 'Expected string, received number'],
    ['timezone', null, 'must be string', 'Expected string, received null'],
    ['executionOrder', 1, 'must be string', 'Expected string, received number'],
    ['callerPolicy', 'everyone', 'must be equal to one of the allowed values: any, none, workflowsFromAList, workflowsFromSameOwner',
      "Invalid enum value. Expected 'any' | 'none' | 'workflowsFromAList' | 'workflowsFromSameOwner', received 'everyone'"],
    ['callerIds', ['a'], 'must be string', 'Expected string, received array'],
    ['timeSavedPerExecution', '5', 'must be number', 'Expected number, received string'],
    ['availableInMCP', {}, 'must be boolean', 'Expected boolean, received object'],
  ];
  for (const v of VERSIONS) {
    const n8n = one(v);
    const a = await create(n8n, wf('A'));
    for (const [key, value, old, zod] of refused) {
      for (const [method, path] of [['POST', W], ['PUT', `${W}/${a.id}`]]) {
        const r = await call(n8n, method, path, wf('A2', { settings: { [key]: value } }));
        assert.equal(r.status, 400, `${v} ${method} ${key}`);
        assert.equal(r.body.message, `request/body/settings/${key} ${newer(v) ? zod : old}`);
      }
    }
    assert.equal(n8n.workflows.size, 1, v);
    assert.deepEqual(n8n.workflows.get(a.id), a, `${v}: nothing was saved`);
  }
});

test('every settings key takes the values n8n allows, DEFAULT included for errorWorkflow and timezone', async () => {
  const settings = {
    saveExecutionProgress: true, saveManualExecutions: false, saveDataErrorExecution: 'all', saveDataSuccessExecution: 'none',
    executionTimeout: 3600, errorWorkflow: 'DEFAULT', timezone: 'DEFAULT', executionOrder: 'v1', callerPolicy: 'workflowsFromAList',
    callerIds: 'a, b', timeSavedPerExecution: 2.5, availableInMCP: true,
  };
  const only33 = { timeSavedMode: 'fixed', redactionPolicy: 'non-manual', redactCallerExecutions: false, customTelemetryTags: [] };
  for (const v of VERSIONS) {
    const n8n = one(v);
    const sent = newer(v) ? { ...settings, ...only33 } : settings;
    const a = await create(n8n, wf('A', { settings: sent }));
    assert.deepEqual(a.settings, sent, v);
    const u = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { settings: { saveDataErrorExecution: 'none' } }));
    assert.equal(u.status, 200, v);
    assert.equal(u.body.settings.saveDataErrorExecution, 'none', v);
  }
});

test('an unknown settings key is 400: "must NOT have additional properties" on 2.14 and 2.22, "Unrecognized key" on 2.49 and 3.3', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const a = await create(n8n, wf('A'));
    // 3.3 takes these and 2.x does not.
    const keys = newer(v) ? ['color'] : ['color', 'timeSavedMode', 'redactionPolicy', 'redactCallerExecutions', 'customTelemetryTags', 'binaryMode', 'engineType', 'credentialResolverId'];
    for (const key of keys) {
      for (const [method, path] of [['POST', W], ['PUT', `${W}/${a.id}`]]) {
        const r = await call(n8n, method, path, wf('A', { settings: { [key]: 'x' } }));
        assert.equal(r.status, 400, `${v} ${method} ${key}`);
        assert.equal(r.body.message, newer(v) ? `request/body/settings Unrecognized key(s) in object: '${key}'` : 'request/body/settings must NOT have additional properties');
      }
    }
    // 2.x reports the unknown key first; 3.3 a known key with the wrong type.
    const both = await call(n8n, 'POST', W, wf('A', { settings: { color: 'x', timezone: 5 } }));
    assert.equal(both.body.message, newer(v) ? 'request/body/settings/timezone Expected string, received number' : 'request/body/settings must NOT have additional properties');
  }
});

test('settings that are not an object is 400', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    for (const [value, type] of [['x', 'string'], [null, 'null'], [[], 'array']] as const) {
      const r = await call(n8n, 'POST', W, wf('A', { settings: value }));
      assert.equal(r.status, 400, `${v} ${type}`);
      assert.equal(r.body.message, newer(v) ? `request/body/settings Expected object, received ${type}` : 'request/body/settings must be object');
    }
  }
});

test('3.3 checks binaryMode, engineType and credentialResolverId, then does not store them', async () => {
  const n8n = one('3.3');
  const dropped = { binaryMode: 'separate', engineType: null, credentialResolverId: 'resolver1' };
  const a = await create(n8n, wf('A', { settings: { timezone: 'UTC', ...dropped } }));
  assert.deepEqual(a.settings, { timezone: 'UTC' });
  const u = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { settings: { executionOrder: 'v1', ...dropped, binaryMode: 'combined', engineType: 'v2' } }));
  assert.deepEqual(u.body.settings, { timezone: 'UTC', executionOrder: 'v1' });
  for (const [key, value, message] of [
    ['binaryMode', 'mixed', "Invalid enum value. Expected 'separate' | 'combined', received 'mixed'"],
    ['engineType', 5, 'Expected string, received number'],
    ['credentialResolverId', null, 'Expected string, received null'],
    ['timeSavedMode', 'always', "Invalid enum value. Expected 'fixed' | 'dynamic', received 'always'"],
    ['redactionPolicy', 'some', "Invalid enum value. Expected 'none' | 'non-manual' | 'manual-only' | 'all', received 'some'"],
    ['redactCallerExecutions', 'yes', 'Expected boolean, received string'],
    ['customTelemetryTags', {}, 'Expected array, received object'],
  ] as const) {
    const r = await call(n8n, 'POST', W, wf('B', { settings: { [key]: value } }));
    assert.equal(r.status, 400, key);
    assert.equal(r.body.message, `request/body/settings/${key} ${message}`);
  }
});

// ---- description, which n8n versions treat differently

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

test('update merges the sent settings into the saved ones, then drops those at their default, on every version', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const a = await create(n8n, wf('A', { settings: { timezone: 'Europe/Paris', saveManualExecutions: true, executionTimeout: 60 } }));
    const merged = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { settings: { executionOrder: 'v1' } }));
    assert.deepEqual(merged.body.settings, { timezone: 'Europe/Paris', saveManualExecutions: true, executionTimeout: 60, executionOrder: 'v1' }, v);
    // The API takes 'DEFAULT' only for errorWorkflow and timezone; a stored row can
    // hold it for the others, and an empty credentialResolverId, so a test seeds them.
    Object.assign(n8n.workflows.get(a.id).settings, {
      saveDataErrorExecution: 'DEFAULT', saveDataSuccessExecution: 'DEFAULT', saveManualExecutions: 'DEFAULT',
      saveExecutionProgress: 'DEFAULT', credentialResolverId: '',
    });
    const defaults = { errorWorkflow: 'DEFAULT', timezone: 'DEFAULT', executionTimeout: -1 };
    const cleared = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { settings: defaults }));
    assert.deepEqual(cleared.body.settings, { executionOrder: 'v1' }, v);
    assert.deepEqual(n8n.workflows.get(a.id).settings, { executionOrder: 'v1' }, v);
  }
});

test('redactCallerExecutions: true is a default 3.3 drops on update; false is kept', async () => {
  const n8n = one('3.3');
  const a = await create(n8n, wf('A'));
  const on = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { settings: { redactCallerExecutions: true } }));
  assert.deepEqual(on.body.settings, {});
  const off = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { settings: { redactCallerExecutions: false } }));
  assert.deepEqual(off.body.settings, { redactCallerExecutions: false });
});

test('create keeps the settings as sent, defaults included', async () => {
  const settings = { timezone: 'DEFAULT', executionTimeout: -1 };
  assert.deepEqual((await create(one(), wf('A', { settings }))).settings, settings);
});

test('versionId changes only when the sent nodes or connections differ from the saved ones, on every version', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const node = { id: 'n1', name: 'Set', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters: {} };
    const a = await create(n8n, wf('A', { nodes: [node] }));
    const same = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A2', { nodes: [node], settings: { timezone: 'UTC' }, staticData: { x: 1 }, pinData: { Set: [] } }));
    assert.equal(same.status, 200);
    assert.equal(same.body.versionId, a.versionId, `${v}: name, settings, staticData and pinData make no new version`);
    assert.notEqual(same.body.updatedAt, a.updatedAt, v);
    const moved = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A2', { nodes: [{ ...node, position: [10, 0] }] }));
    assert.notEqual(moved.body.versionId, a.versionId, `${v}: nodes`);
    const linked = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A2', { nodes: moved.body.nodes, connections: { Set: { main: [[]] } } }));
    assert.notEqual(linked.body.versionId, moved.body.versionId, `${v}: connections`);
  }
});

test('n8n compares the nodes as sent, so a node sent again without the id it was given makes a new version', async () => {
  const n8n = one();
  const bare = { name: 'Set', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters: {} };
  const a = await create(n8n, wf('A', { nodes: [bare] }));
  const again = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { nodes: [bare] }));
  assert.notEqual(again.body.versionId, a.versionId);
});

test('on 3.3 a change to nodeGroups makes a new version as well', async () => {
  const n8n = one('3.3');
  const a = await create(n8n, wf('A'));
  const groups = [{ id: 'g1', name: 'Group', nodeIds: [] }];
  const grouped = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { nodeGroups: groups }));
  assert.notEqual(grouped.body.versionId, a.versionId);
  const same = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { nodeGroups: groups }));
  assert.equal(same.body.versionId, grouped.body.versionId);
});

test('update of a workflow that does not exist is 404', async () => {
  assertNotFound(await call(one(), 'PUT', `${W}/one0000000000999`, wf('A')));
});

test('every node type with webhooks gets a webhookId from the server when saved without one, on create and update', async () => {
  const n8n = one();
  const types = [
    'n8n-nodes-base.webhook', 'n8n-nodes-base.wait', 'n8n-nodes-base.form', 'n8n-nodes-base.formTrigger',
    '@n8n/n8n-nodes-langchain.chatTrigger', '@n8n/n8n-nodes-langchain.mcpTrigger',
  ];
  const nodes = types.map((type, i) => ({ id: `n${i}`, name: `N${i}`, type, typeVersion: 1, position: [0, 0], parameters: {} }));
  const kept = { ...nodes[0], id: 'k', name: 'Kept', webhookId: 'given-id' };
  const other = { id: 'o', name: 'Set', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters: {} };
  const a = await create(n8n, wf('A', { nodes: [...nodes, kept, other] }));
  for (let i = 0; i < types.length; i++) assert.match(a.nodes[i].webhookId, /^[0-9a-f-]{36}$/, types[i]);
  assert.equal(a.nodes[types.length].webhookId, 'given-id');
  assert.ok(!('webhookId' in a.nodes[types.length + 1]));
  const u = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { nodes: [nodes[1]] }));
  assert.match(u.body.nodes[0].webhookId, /^[0-9a-f-]{36}$/);
});

test('a node saved without an id gets one from the server, on create and update, on every version', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const bare = { name: 'Set', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters: {} };
    const a = await create(n8n, wf('A', { nodes: [bare, { ...bare, id: 'given', name: 'Set2' }] }));
    assert.match(a.nodes[0].id, /^[0-9a-f-]{36}$/, v);
    assert.equal(a.nodes[1].id, 'given', v);
    const u = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { nodes: [bare] }));
    assert.match(u.body.nodes[0].id, /^[0-9a-f-]{36}$/, v);
  }
});

// ---- Publish and unpublish

const exec = (name: string, workflowId: unknown, extra: Record<string, unknown> = {}, parameters: Record<string, unknown> = {}) => ({
  id: `node-${name}`, name, type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2, position: [0, 0],
  parameters: { workflowId, ...parameters }, ...extra,
});

async function publish(n8n: FakeN8n, id: string, verb = 'activate'): Promise<{ status: number; body: any }> {
  return call(n8n, 'POST', `${W}/${id}/${verb}`);
}

// n8n publishes only a workflow with a node that can start it.
const TRIGGER = { id: 'trigger', name: 'Trigger', type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1, position: [0, 0], parameters: {} };
// A body n8n can publish: wf() with a trigger before any nodes given.
const pwf = (name: string, extra: Record<string, any> = {}) => wf(name, { ...extra, nodes: [TRIGGER, ...(extra.nodes ?? [])] });
const NO_TRIGGER = 'Workflow cannot be activated because it has no trigger node. At least one trigger, webhook, or polling node is required.';
const node = (name: string, type: string, extra: Record<string, unknown> = {}) => ({ id: `node-${name}`, name, type, typeVersion: 1, position: [0, 0], parameters: {}, ...extra });

test('/activate publishes the current version on every version, and /deactivate unpublishes it, both keeping updatedAt', async () => {
  for (const version of VERSIONS) {
    const n8n = one(version);
    const a = await create(n8n, pwf('A'));
    const on = await publish(n8n, a.id);
    assert.equal(on.status, 200, version);
    assert.equal(on.body.activeVersionId, a.versionId);
    assert.equal(on.body.versionId, a.versionId, 'publishing makes no new version');
    assert.equal(on.body.active, true);
    assert.equal(on.body.updatedAt, a.updatedAt, 'publishing keeps updatedAt');
    const off = await call(n8n, 'POST', `${W}/${a.id}/deactivate`);
    assert.equal(off.status, 200, version);
    assert.equal(off.body.activeVersionId, null);
    assert.equal(off.body.active, false);
    assert.equal(off.body.updatedAt, a.updatedAt, 'so does unpublishing');
    assert.deepEqual(n8n.workflows.get(a.id), off.body);
  }
});

test('/publish and /unpublish are 405 on 2.14 and 2.22, whether or not the workflow exists; 2.49 and 3.3 have them', async () => {
  for (const version of ['2.14', '2.22'] as const) {
    const n8n = one(version);
    const a = await create(n8n, pwf('A'));
    for (const id of [a.id, 'one0000000000999']) {
      for (const verb of ['publish', 'unpublish']) {
        const r = await publish(n8n, id, verb);
        assert.equal(r.status, 405, `${version} ${verb} ${id}`);
        assert.equal(r.body.message, 'POST method not allowed');
      }
    }
    assert.equal(n8n.workflows.get(a.id).activeVersionId, null);
  }
  const n8n = one('3.3');
  const a = await create(n8n, pwf('A'));
  assert.equal((await publish(n8n, a.id, 'publish')).body.activeVersionId, a.versionId);
  assert.equal((await publish(n8n, a.id, 'unpublish')).body.activeVersionId, null);
});

test('publish and unpublish of a workflow that does not exist are 404', async () => {
  const n8n = one();
  for (const verb of ['activate', 'deactivate', 'publish', 'unpublish']) assertNotFound(await publish(n8n, 'one0000000000999', verb));
});

test('the real clients publish and unpublish, and V2 reads published from activeVersionId', async () => {
  const v3 = one('3.3');
  const c3 = new N8nClientV3(v3.base, 'KEY', v3.fetch);
  const a = await c3.createWorkflow(pwf('A'));
  await c3.activateWorkflow(a.id);
  assert.deepEqual(v3.calls.at(-1), { method: 'POST', path: `${W}/${a.id}/publish` });
  assert.equal((await c3.listWorkflows())[0].active, true);
  await c3.deactivateWorkflow(a.id);
  assert.equal((await c3.listWorkflows())[0].active, false);

  const v14 = one('2.14');
  const c2 = new N8nClientV2(v14.base, 'KEY', v14.fetch);
  const b = await c2.createWorkflow(pwf('B'));
  await c2.activateWorkflow(b.id);
  assert.deepEqual(v14.calls.at(-1), { method: 'POST', path: `${W}/${b.id}/activate` });
  assert.equal(v14.workflows.get(b.id).activeVersionId, v14.workflows.get(b.id).versionId);
});

// ---- The trigger check n8n makes before publishing

test('publish needs an enabled node that can start the workflow, on every version', async () => {
  const refused = [
    [], [node('Set', 'n8n-nodes-base.set')], [node('Manual', 'n8n-nodes-base.manualTrigger')],
    [node('Chat', '@n8n/n8n-nodes-langchain.manualChatTrigger')], [node('Off', 'n8n-nodes-base.scheduleTrigger', { disabled: true })],
  ];
  const accepted = [
    'n8n-nodes-base.scheduleTrigger', 'n8n-nodes-base.executeWorkflowTrigger', 'n8n-nodes-base.errorTrigger',
    'n8n-nodes-base.webhook', 'n8n-nodes-base.wait', 'n8n-nodes-base.form', 'n8n-nodes-base.formTrigger',
    '@n8n/n8n-nodes-langchain.chatTrigger', '@n8n/n8n-nodes-langchain.mcpTrigger', 'n8n-nodes-base.githubTrigger',
    'n8n-nodes-base.emailReadImap',
  ];
  // Cron and Interval start runs on 2.x, 2.49 included; 3.3 no longer has them, and skips a type it does not know.
  const only2x = ['n8n-nodes-base.cron', 'n8n-nodes-base.interval'];
  for (const v of VERSIONS) {
    const n8n = one(v);
    for (const nodes of [...refused, ...(v === '3.3' || v === '3.8' ? only2x.map((type) => [node('Old', type)]) : [])]) {
      const a = await create(n8n, wf('A', { nodes }));
      for (const verb of newer(v) ? ['activate', 'publish'] : ['activate']) {
        const r = await publish(n8n, a.id, verb);
        assert.equal(r.status, 400, `${v} ${verb} ${JSON.stringify(nodes)}`);
        assert.equal(r.body.message, NO_TRIGGER);
      }
      assert.equal(n8n.workflows.get(a.id).activeVersionId, null);
    }
    for (const type of v === '3.3' || v === '3.8' ? accepted : [...accepted, ...only2x]) {
      const a = await create(n8n, wf('A', { nodes: [node('Start', type, { disabled: false })] }));
      assert.equal((await publish(n8n, a.id)).status, 200, `${v} ${type}`);
    }
  }
});

test('the trigger check comes before the sub-workflow check', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A', { nodes: [exec('Call', 'one0000000000999')] }));
  assert.equal((await publish(n8n, a.id)).body.message, NO_TRIGGER);
});

test('publishing an archived workflow is 400 on every version, before any other check', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const a = await create(n8n, wf('A'));
    // 2.14 has no archive endpoint; its UI archives, so the row is set here.
    n8n.workflows.get(a.id).isArchived = true;
    for (const verb of newer(v) ? ['activate', 'publish'] : ['activate']) {
      const r = await publish(n8n, a.id, verb);
      assert.equal(r.status, 400, `${v} ${verb}`);
      assert.equal(r.body.message, 'Cannot activate an archived workflow.');
    }
    assert.equal(n8n.workflows.get(a.id).activeVersionId, null);
  }
});

// ---- The sub-workflow check n8n makes before publishing

test('publish refuses a fixed call to a workflow that does not exist, naming the node', async () => {
  const n8n = one();
  const a = await create(n8n, pwf('A', { nodes: [exec('Call B', 'one0000000000999')] }));
  const r = await publish(n8n, a.id);
  assert.equal(r.status, 400);
  assert.match(r.body.message, /"Call B"/);
  assert.match(r.body.message, /one0000000000999/);
  assert.equal(n8n.workflows.get(a.id).activeVersionId, null, 'nothing was published');
});

test('publish refuses a call to an unpublished workflow, and allows it once that one is published', async () => {
  const n8n = one();
  const b = await create(n8n, pwf('B'));
  const a = await create(n8n, pwf('A', { nodes: [exec('Call B', b.id)] }));
  const r = await publish(n8n, a.id);
  assert.equal(r.status, 400);
  assert.match(r.body.message, /"Call B"/);
  assert.equal((await publish(n8n, b.id)).status, 200);
  assert.equal((await publish(n8n, a.id)).status, 200);
});

test('/publish on 3.3 makes the same check', async () => {
  const n8n = one('3.3');
  const a = await create(n8n, pwf('A', { nodes: [exec('Call B', 'one0000000000999')] }));
  const r = await publish(n8n, a.id, 'publish');
  assert.equal(r.status, 400);
  assert.match(r.body.message, /"Call B"/);
  await assert.rejects(new N8nClientV3(n8n.base, 'KEY', n8n.fetch).activateWorkflow(a.id), (e: any) => e.status === 400 && /Call B/.test(e.message));
  assert.equal(n8n.workflows.get(a.id).activeVersionId, null);
});

test('the check reads the workflow ID as a string or as { value }, with or without source "database"', async () => {
  const n8n = one();
  const forms = [
    exec('Plain', 'one0000000000999'),
    exec('Locator', { __rl: true, value: 'one0000000000999', mode: 'list' }),
    exec('Database', 'one0000000000999', {}, { source: 'database' }),
  ];
  for (const node of forms) {
    const a = await create(n8n, pwf(node.name, { nodes: [node] }));
    const r = await publish(n8n, a.id);
    assert.equal(r.status, 400, node.name);
    assert.match(r.body.message, new RegExp(`"${node.name}"`));
  }
});

test('the check answers n8n\'s words, naming a workflow that exists', async () => {
  const n8n = one();
  const b = await create(n8n, pwf('B'));
  const a = await create(n8n, pwf('A', { nodes: [exec('Call B', b.id), exec('Call X', 'one0000000000999')] }));
  const r = await publish(n8n, a.id);
  assert.equal(r.status, 400);
  assert.equal(r.body.message, `Cannot publish workflow: Node "Call B" references workflow ${b.id} ("B") which is not published; `
    + 'Node "Call X" references workflow one0000000000999 which is not published. Please publish all referenced sub-workflows first.');
});

test('the check skips only a source that is a non-empty string other than "database"', async () => {
  const n8n = one();
  for (const source of [null, 5, '']) {
    const a = await create(n8n, pwf('A', { nodes: [exec('Call', 'one0000000000999', {}, { source })] }));
    assert.equal((await publish(n8n, a.id)).status, 400, JSON.stringify(source));
  }
});

test('the check names every node that fails it', async () => {
  const n8n = one();
  const a = await create(n8n, pwf('A', { nodes: [exec('First', 'one0000000000998'), exec('Second', 'one0000000000999')] }));
  const r = await publish(n8n, a.id);
  assert.match(r.body.message, /"First".*"Second"/);
});

test('the check skips disabled nodes, other sources, expressions, the workflow itself, other node types and errorWorkflow', async () => {
  const n8n = one();
  const missing = 'one0000000000999';
  // Set on create: 3.3 checks errorWorkflow on update, which is not what this is about.
  const self = await create(n8n, pwf('Self', { settings: { errorWorkflow: missing } }));
  const nodes = [
    exec('Disabled', missing, { disabled: true }),
    exec('Parameter', missing, {}, { source: 'parameter' }),
    exec('Url', missing, {}, { source: 'url' }),
    exec('Expression', `={{ "${missing}" }}`),
    exec('Locator expression', { __rl: true, value: `={{ $json.id }}`, mode: 'id' }),
    exec('No ID', undefined),
    exec('Empty locator', { __rl: true, value: '', mode: 'list' }),
    exec('Itself', self.id),
    { ...exec('Tool', missing), type: '@n8n/n8n-nodes-langchain.toolWorkflow' },
  ];
  const r = await call(n8n, 'PUT', `${W}/${self.id}`, pwf('Self', { nodes }));
  assert.equal(r.status, 200);
  const on = await publish(n8n, self.id);
  assert.equal(on.status, 200, JSON.stringify(on.body));
});

test('the check looks one level deep and does not look for cycles', async () => {
  const n8n = one();
  // C <- B <- A, then C is unpublished: A still publishes, since only B is checked.
  const c = await create(n8n, pwf('C'));
  await publish(n8n, c.id);
  const b = await create(n8n, pwf('B', { nodes: [exec('Call C', c.id)] }));
  assert.equal((await publish(n8n, b.id)).status, 200);
  assert.equal((await call(n8n, 'POST', `${W}/${c.id}/deactivate`)).status, 200, 'unpublishing never checks callers');
  const a = await create(n8n, pwf('A', { nodes: [exec('Call B', b.id)] }));
  assert.equal((await publish(n8n, a.id)).status, 200);
  // B now calls A back: a cycle, and both stay published.
  const u = await call(n8n, 'PUT', `${W}/${b.id}`, pwf('B', { nodes: [exec('Call A', a.id)] }));
  assert.equal(u.status, 200);
  assert.equal(u.body.activeVersionId, u.body.versionId);
});

// ---- Update of a published workflow publishes it as well

test('update of a published workflow publishes the new version', async () => {
  const n8n = one();
  const a = await create(n8n, pwf('A'));
  await publish(n8n, a.id);
  const nodes = [{ id: 'n1', name: 'Set', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters: {} }];
  const u = await call(n8n, 'PUT', `${W}/${a.id}`, pwf('A2', { nodes }));
  assert.equal(u.status, 200);
  assert.notEqual(u.body.versionId, a.versionId);
  assert.equal(u.body.activeVersionId, u.body.versionId);
  assert.equal(u.body.active, true);
});

test('update of an unpublished workflow keeps it unpublished and makes no publish check', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A'));
  const u = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { nodes: [exec('Call', 'one0000000000999')] }));
  assert.equal(u.status, 200);
  assert.equal(u.body.activeVersionId, null);
});

test('update of a published workflow whose check fails is 400, with the new content already saved', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const a = await create(n8n, pwf('A'));
    const on = (await publish(n8n, a.id)).body;
    const r = await call(n8n, 'PUT', `${W}/${a.id}`, pwf('A2', { nodes: [exec('Call B', 'one0000000000999')] }));
    assert.equal(r.status, 400, v);
    assert.match(r.body.message, /"Call B"/);
    const row = n8n.workflows.get(a.id);
    assert.equal(row.name, 'A2');
    assert.equal(row.nodes[1].name, 'Call B');
    assert.notEqual(row.versionId, on.versionId, 'saved as a new version');
    // 2.x marks the new version published before it checks it; 3.3 checks first.
    assert.equal(row.activeVersionId, newer(v) ? on.versionId : row.versionId, v);
    assert.equal(row.active, true);
  }
});

// ---- The error workflow check 3.3 makes on update

const ERROR_TRIGGER = { id: 'error', name: 'Error Trigger', type: 'n8n-nodes-base.errorTrigger', typeVersion: 1, position: [0, 0], parameters: {} };

// A published error workflow and a workflow that may point at it.
async function errorSetup(version: FakeN8nVersion = '3.3', handler: Record<string, any> = {}) {
  const n8n = one(version);
  const e = await create(n8n, wf('Handler', { nodes: [ERROR_TRIGGER], ...handler }));
  const a = await create(n8n, wf('A'));
  return { n8n, e, a };
}
const setErrorWorkflow = (n8n: FakeN8n, id: string, errorWorkflow: unknown) =>
  call(n8n, 'PUT', `${W}/${id}`, wf('A', { settings: { errorWorkflow } }));

test('3.3: setting errorWorkflow to a published workflow with an Error Trigger that allows the call saves it', async () => {
  const { n8n, e, a } = await errorSetup();
  await publish(n8n, e.id);
  const r = await setErrorWorkflow(n8n, a.id, e.id);
  assert.equal(r.status, 200);
  assert.equal(r.body.settings.errorWorkflow, e.id);
});

test('3.3: errorWorkflow naming a workflow that does not exist, or is not published, is 400 and changes nothing', async () => {
  const { n8n, e, a } = await errorSetup();
  const before = structuredClone(n8n.workflows.get(a.id));
  const missing = await setErrorWorkflow(n8n, a.id, 'one0000000000999');
  assert.equal(missing.status, 400);
  assert.equal(missing.body.message, 'The selected error workflow does not exist or you do not have access to it.');
  const unpublished = await setErrorWorkflow(n8n, a.id, e.id);
  assert.equal(unpublished.status, 400);
  assert.equal(unpublished.body.message, 'The selected error workflow has no published version.');
  assert.deepEqual(n8n.workflows.get(a.id), before);
});

test('3.3: the published version of the error workflow must have an enabled Error Trigger', async () => {
  const n8n = one('3.3');
  const off = await create(n8n, pwf('Off', { nodes: [{ ...ERROR_TRIGGER, disabled: true }] }));
  await publish(n8n, off.id);
  // Published without one, then saved with one in a version whose publish was refused.
  const draft = await create(n8n, pwf('Draft'));
  await publish(n8n, draft.id);
  const refused = await call(n8n, 'PUT', `${W}/${draft.id}`, pwf('Draft', { nodes: [ERROR_TRIGGER, exec('Call', 'one0000000000999')] }));
  assert.equal(refused.status, 400);
  assert.equal(n8n.workflows.get(draft.id).nodes[1].type, 'n8n-nodes-base.errorTrigger', 'the draft has one');
  const a = await create(n8n, wf('A'));
  for (const target of [off.id, draft.id]) {
    const r = await setErrorWorkflow(n8n, a.id, target);
    assert.equal(r.status, 400, target);
    assert.equal(r.body.message, 'The published version of the selected error workflow has no active Error Trigger node.');
  }
});

test('3.3: the error workflow must allow this workflow to call it', async () => {
  const cases: [Record<string, unknown>, boolean][] = [
    [{}, true], [{ callerPolicy: 'workflowsFromSameOwner' }, true], [{ callerPolicy: 'any' }, true],
    [{ callerPolicy: 'none' }, false], [{ callerPolicy: 'workflowsFromAList' }, false],
    [{ callerPolicy: 'workflowsFromAList', callerIds: 'one00000000000zz' }, false],
  ];
  for (const [settings, allowed] of cases) {
    const { n8n, e, a } = await errorSetup('3.3', { settings });
    await publish(n8n, e.id);
    const r = await setErrorWorkflow(n8n, a.id, e.id);
    assert.equal(r.status, allowed ? 200 : 400, JSON.stringify(settings));
    if (!allowed) assert.equal(r.body.message, 'The selected error workflow does not allow this workflow to call it. Update its "This workflow can be called by" setting.');
  }
  const { n8n, e, a } = await errorSetup('3.3', { settings: { callerPolicy: 'workflowsFromAList', callerIds: '' } });
  n8n.workflows.get(e.id).settings.callerIds = ` one00000000000zz, ${a.id} `;
  await publish(n8n, e.id);
  assert.equal((await setErrorWorkflow(n8n, a.id, e.id)).status, 200, 'listed among callerIds');
});

test('3.3 checks only a changed reference to a fixed workflow: the stored value, DEFAULT, empty and expressions pass', async () => {
  const { n8n, e, a } = await errorSetup();
  await publish(n8n, e.id);
  assert.equal((await setErrorWorkflow(n8n, a.id, e.id)).status, 200);
  await publish(n8n, e.id, 'unpublish');
  assert.equal((await setErrorWorkflow(n8n, a.id, e.id)).status, 200, 'the value already stored');
  assert.equal((await call(n8n, 'PUT', `${W}/${a.id}`, wf('A', { settings: { timezone: 'UTC' } }))).status, 200, 'left out');
  for (const value of ['DEFAULT', '', '={{ $json.id }}']) {
    assert.equal((await setErrorWorkflow(n8n, a.id, value)).status, 200, String(value));
  }
});

test('the error workflow check is 2.49 and 3.3 only, and on update only', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const settings = { errorWorkflow: 'one0000000000999' };
    const a = await create(n8n, wf('A', { settings }));
    assert.deepEqual(a.settings, settings, `${v}: create has no check`);
    if (!newer(v)) assert.equal((await setErrorWorkflow(n8n, (await create(n8n, wf('B'))).id, 'one0000000000999')).status, 200, v);
  }
});

// ---- Archive and delete

test('archive is 405 on 2.14, whether or not the workflow exists', async () => {
  const n8n = one('2.14');
  const a = await create(n8n, wf('A'));
  for (const id of [a.id, 'one0000000000999']) {
    const r = await call(n8n, 'POST', `${W}/${id}/archive`);
    assert.equal(r.status, 405, id);
    assert.equal(r.body.message, 'POST method not allowed');
  }
  assert.equal(n8n.workflows.get(a.id).isArchived, false);
});

test('archive works from 2.22: the workflow is archived and unpublished', async () => {
  for (const version of ['2.22', '2.49', '3.3', '3.8'] as const) {
    const n8n = one(version);
    const a = await create(n8n, pwf('A'));
    const on = (await publish(n8n, a.id)).body;
    const r = await call(n8n, 'POST', `${W}/${a.id}/archive`);
    assert.equal(r.status, 200, version);
    assert.equal(r.body.isArchived, true);
    assert.equal(r.body.activeVersionId, null);
    assert.equal(r.body.active, false);
    assert.notEqual(r.body.updatedAt, on.updatedAt);
    assert.notEqual(r.body.versionId, on.versionId, 'archiving saves a new version');
    assert.deepEqual(n8n.workflows.get(a.id), r.body);
    const again = await call(n8n, 'POST', `${W}/${a.id}/archive`);
    assert.equal(again.status, 200, 'archiving again is not an error');
    assert.deepEqual(again.body, r.body, 'and changes nothing');
    assertNotFound(await call(n8n, 'POST', `${W}/one0000000000999/archive`));
  }
});

test('the list includes archived workflows, marked isArchived', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A'));
  await call(n8n, 'POST', `${W}/${a.id}/archive`);
  assert.equal((await call(n8n, 'GET', W)).body.data[0].isArchived, true);
});

test('update of an archived workflow is 400 and changes nothing', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A'));
  const archived = (await call(n8n, 'POST', `${W}/${a.id}/archive`)).body;
  const r = await call(n8n, 'PUT', `${W}/${a.id}`, wf('A2'));
  assert.equal(r.status, 400);
  assert.match(r.body.message, /archived/);
  assert.deepEqual(n8n.workflows.get(a.id), archived);
});

test('DELETE removes a workflow on every version, and is 404 when it is missing', async () => {
  for (const version of ['2.14', '2.22', '3.3'] as const) {
    const n8n = one(version);
    const a = await create(n8n, wf('A'));
    const r = await call(n8n, 'DELETE', `${W}/${a.id}`);
    assert.equal(r.status, 200, version);
    assert.equal(r.body.id, a.id);
    assert.equal(n8n.workflows.size, 0);
    assertNotFound(await call(n8n, 'GET', `${W}/${a.id}`));
    assertNotFound(await call(n8n, 'DELETE', `${W}/${a.id}`));
  }
});

test('DELETE of a published workflow is 409 on 2.49 and 3.3; 2.14 and 2.22 delete it', async () => {
  for (const v of VERSIONS) {
    const n8n = one(v);
    const a = await create(n8n, pwf('A'));
    await publish(n8n, a.id);
    const r = await call(n8n, 'DELETE', `${W}/${a.id}`);
    if (newer(v)) {
      assert.equal(r.status, 409);
      assert.equal(r.body.message, 'Cannot delete a published workflow. Unpublish it before deleting.');
      assert.ok(n8n.workflows.has(a.id));
      await publish(n8n, a.id, 'unpublish');
      assert.equal((await call(n8n, 'DELETE', `${W}/${a.id}`)).status, 200);
    } else {
      assert.equal(r.status, 200, v);
    }
    assert.equal(n8n.workflows.size, 0, v);
  }
});

test('the real V2 client archives from 2.22, and on 2.14 falls back to DELETE after the 405', async (t) => {
  t.mock.method(console, 'error', () => {}); // the client's warning about the permanent delete
  const v22 = one('2.22');
  const a = await create(v22, wf('A'));
  await new N8nClientV2(v22.base, 'KEY', v22.fetch).archiveWorkflow(a.id);
  assert.equal(v22.workflows.get(a.id).isArchived, true);

  const v14 = one('2.14');
  const b = await create(v14, wf('B'));
  await new N8nClientV2(v14.base, 'KEY', v14.fetch).archiveWorkflow(b.id);
  assert.equal(v14.workflows.has(b.id), false);
  assert.deepEqual(v14.calls.slice(1).map((c) => `${c.method} ${c.path}`), [`POST ${W}/${b.id}/archive`, `GET ${W}/${b.id}`, `DELETE ${W}/${b.id}`]);
});

test('updatedAt changes on every workflow save, even within one millisecond', async () => {
  const n8n = one();
  const seen = [(await create(n8n, wf('A'))).updatedAt];
  const id = n8n.workflows.keys().next().value;
  for (const [method, path, body] of [['PUT', `${W}/${id}`, wf('A2')], ['PUT', `${W}/${id}`, wf('A3')], ['POST', `${W}/${id}/archive`]] as const) {
    const r = await call(n8n, method, path, body);
    assert.equal(r.status, 200, `${method} ${path}`);
    seen.push(r.body.updatedAt);
  }
  assert.deepEqual([...seen].sort(), seen);
  assert.equal(new Set(seen).size, seen.length);
});

// ---- Credentials

const cred = (name: string, data: Record<string, unknown> = { name: 'X-Key', value: 'secret-1' }) => ({ name, type: 'httpHeaderAuth', data });

test('a created credential answers without data; the server keeps the data', async () => {
  const n8n = one();
  const r = await call(n8n, 'POST', C, cred('Key'));
  assert.equal(r.status, 200);
  assert.match(r.body.id, /^one[A-Za-z0-9]{13}$/);
  assert.equal(r.body.name, 'Key');
  assert.equal(r.body.type, 'httpHeaderAuth');
  assert.ok(!('data' in r.body));
  assert.ok(!Number.isNaN(Date.parse(r.body.updatedAt)));
  assert.deepEqual(n8n.credentials.get(r.body.id).data, { name: 'X-Key', value: 'secret-1' });
});

test('a credential without name, type or data, or with data that is not an object, is 400', async () => {
  const n8n = one();
  for (const key of ['name', 'type', 'data']) {
    const body: any = cred('Key');
    delete body[key];
    const r = await call(n8n, 'POST', C, body);
    assert.equal(r.status, 400, key);
    assert.equal(r.body.message, `request/body must have required property '${key}'`);
  }
  assert.equal((await call(n8n, 'POST', C, { ...cred('Key'), data: 'secret' })).status, 400);
  assert.equal((await call(n8n, 'POST', C, 'Key')).status, 400);
  assert.equal(n8n.credentials.size, 0);
});

test('the credential list has id, name, type and updatedAt, never data, in pages of 100', async () => {
  const n8n = one();
  for (let i = 0; i < 101; i++) await call(n8n, 'POST', C, cred(`K${i}`));
  const p1 = (await call(n8n, 'GET', C)).body;
  assert.equal(p1.data.length, 100);
  for (const c of p1.data) {
    assert.ok(!('data' in c));
    for (const k of ['id', 'name', 'type', 'updatedAt']) assert.ok(k in c, k);
  }
  const p2 = (await call(n8n, 'GET', `${C}?cursor=${encodeURIComponent(p1.nextCursor)}`)).body;
  assert.deepEqual(p2.data.map((c: any) => c.name), ['K100']);
  assert.equal(p2.nextCursor, null);
});

test('PATCH renames, and replaces data, merges it with isPartialData, or keeps it when left out', async () => {
  const n8n = one();
  const k = (await call(n8n, 'POST', C, cred('Key', { name: 'X-Key', value: 'v1' }))).body;
  let r = await call(n8n, 'PATCH', `${C}/${k.id}`, { name: 'Key 2', type: 'httpHeaderAuth', isPartialData: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.name, 'Key 2');
  assert.ok(!('data' in r.body));
  assert.notEqual(r.body.updatedAt, k.updatedAt);
  assert.deepEqual(n8n.credentials.get(k.id).data, { name: 'X-Key', value: 'v1' }, 'kept when left out');
  r = await call(n8n, 'PATCH', `${C}/${k.id}`, { name: 'Key 2', type: 'httpHeaderAuth', isPartialData: true, data: { value: 'v2' } });
  assert.deepEqual(n8n.credentials.get(k.id).data, { name: 'X-Key', value: 'v2' }, 'merged');
  r = await call(n8n, 'PATCH', `${C}/${k.id}`, { data: { value: 'v3' } });
  assert.deepEqual(n8n.credentials.get(k.id).data, { value: 'v3' }, 'replaced');
  assert.equal(n8n.credentials.get(k.id).name, 'Key 2');
  assert.equal((await call(n8n, 'PATCH', `${C}/${k.id}`, { data: 'v4' })).status, 400);
  assert.equal((await call(n8n, 'PATCH', `${C}/${k.id}`, 'v4')).status, 400);
});

test('PATCH and DELETE of a credential that does not exist are 404', async () => {
  const n8n = one();
  assertNotFound(await call(n8n, 'PATCH', `${C}/one0000000000999`, { name: 'x' }));
  assertNotFound(await call(n8n, 'DELETE', `${C}/one0000000000999`));
});

test('DELETE removes a credential and answers without data', async () => {
  const n8n = one();
  const k = (await call(n8n, 'POST', C, cred('Key'))).body;
  const r = await call(n8n, 'DELETE', `${C}/${k.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.id, k.id);
  assert.ok(!('data' in r.body));
  assert.equal(n8n.credentials.size, 0);
});

test('updatedAt changes on every credential write', async () => {
  const n8n = one();
  const k = (await call(n8n, 'POST', C, cred('Key'))).body;
  const a = (await call(n8n, 'PATCH', `${C}/${k.id}`, { name: 'a' })).body;
  const b = (await call(n8n, 'PATCH', `${C}/${k.id}`, { name: 'b' })).body;
  assert.ok(k.updatedAt < a.updatedAt && a.updatedAt < b.updatedAt, JSON.stringify([k.updatedAt, a.updatedAt, b.updatedAt]));
});

test('the real clients create, list, update and delete credentials', async () => {
  const n8n = one('2.22');
  const client = new N8nClientV2(n8n.base, 'KEY', n8n.fetch);
  const k = await client.createCredential(cred('Key'));
  assert.deepEqual((await client.listCredentials()).map((c) => c.id), [k.id]);
  const u = await client.updateCredential(k.id, { name: 'Key', type: 'httpHeaderAuth', isPartialData: true, data: { value: 'secret-2' } });
  assert.notEqual(u.updatedAt, k.updatedAt);
  assert.equal(n8n.credentials.get(k.id).data.value, 'secret-2');
  await client.deleteCredential(k.id);
  assert.equal(n8n.credentials.size, 0);
});

test('workflows and credentials never get the same ID, and IDs a test put in the maps are skipped', async () => {
  const n8n = one();
  n8n.workflows.set('one0000000000001', { id: 'one0000000000001' });
  const k = (await call(n8n, 'POST', C, cred('Key'))).body;
  const a = await create(n8n, wf('A'));
  assert.deepEqual([k.id, a.id], ['one0000000000002', 'one0000000000003']);
});

test('an idPrefix that runs out of room for more IDs says so', async () => {
  const n8n = fakeN8n({ base: 'https://one.example.com', version: '3.3', idPrefix: 'x'.repeat(15) });
  for (let i = 0; i < 35; i++) await create(n8n, wf(`W${i}`));
  const r = await n8n.fetch(`${n8n.base}${W}`, { method: 'POST', body: JSON.stringify(wf('one too many')) }).then(() => 'answered', (e) => e.message);
  assert.match(r, /idPrefix "x{15}" leaves no room for more IDs/);
});

// ---- Projects are not modelled, and say so

test('projectId on a 3.3 create, on any credential create, or on a list is a missing rule, not a silent pass', async () => {
  const n8n = one('3.3');
  for (const [method, path, body] of [['POST', W, wf('A', { projectId: 'p1' })], ['POST', C, { ...cred('Key'), projectId: 'p1' }], ['GET', `${W}?projectId=p1`, undefined]] as const) {
    const r = await call(n8n, method, path, body);
    assert.equal(r.status, 404, `${method} ${path}`);
    assert.match(r.body.message, /no rule.*project/);
  }
  assert.equal(n8n.workflows.size + n8n.credentials.size, 0);
  // Before 2.33 n8n's workflow schema has no projectId: an ordinary additional property.
  assert.equal((await call(one('2.22'), 'POST', W, wf('A', { projectId: 'p1' }))).body.message, ADDITIONAL);
  await assert.rejects(new N8nClientV3(n8n.base, 'KEY', n8n.fetch, 'p1').createWorkflow(wf('A')), /no rule/);
});

// ---- Injected failures

test('fail with a status answers it once for the next matching call, changes nothing, then works again', async () => {
  const n8n = one();
  n8n.fail({ method: 'POST', path: /^\/api\/v1\/workflows$/ }, { status: 503, body: { message: 'busy' } });
  const r = await call(n8n, 'POST', W, wf('A'));
  assert.deepEqual(r, { status: 503, body: { message: 'busy' } });
  assert.equal(n8n.workflows.size, 0);
  assert.equal(n8n.calls.length, 1, 'the failed call is recorded');
  await create(n8n, wf('A'));
  assert.equal(n8n.workflows.size, 1);
});

test('fail matches the method and the path with its query, and leaves other calls alone', async () => {
  const n8n = one();
  for (let i = 0; i < 101; i++) await create(n8n, wf(`W${i}`));
  n8n.fail({ method: 'GET', path: /[?&]cursor=/ }, { status: 500 });
  assert.equal((await call(n8n, 'GET', W)).status, 200, 'the first page has no cursor');
  assert.equal((await call(n8n, 'POST', W, wf('B'))).status, 200, 'another method');
  const client = new N8nClientV3(n8n.base, 'KEY', n8n.fetch);
  await assert.rejects(client.listWorkflows(), (e: any) => e.status === 500);
  assert.equal((await client.listWorkflows()).length, 102);
});

test('fail with times fails that many calls; a rule without a body answers a message naming the injection', async () => {
  const n8n = one();
  n8n.fail({ method: 'post', path: /workflows/g }, { status: 502 }, 2);
  for (let i = 0; i < 2; i++) {
    const r = await call(n8n, 'POST', W, wf('A'));
    assert.equal(r.status, 502);
    assert.match(r.body.message, /fake n8n: injected 502 for POST \/api\/v1\/workflows/);
  }
  assert.equal((await call(n8n, 'POST', W, wf('A'))).status, 200);
});

test('rules apply in the order they were given', async () => {
  const n8n = one();
  n8n.fail({ method: 'GET', path: /./ }, { status: 500 });
  n8n.fail({ method: 'GET', path: /./ }, { status: 501 });
  assert.equal((await call(n8n, 'GET', W)).status, 500);
  assert.equal((await call(n8n, 'GET', W)).status, 501);
  assert.equal((await call(n8n, 'GET', W)).status, 200);
});

test('a text body is sent as it is, and a 204 has no body', async () => {
  const n8n = one();
  n8n.fail({ method: 'PUT', path: /./ }, { status: 400, body: 'plain words' });
  n8n.fail({ method: 'DELETE', path: /./ }, { status: 204 });
  const client = new N8nClientV3(n8n.base, 'KEY', n8n.fetch);
  await assert.rejects(client.updateWorkflow('x', wf('A')), /-> 400 plain words$/);
  assert.equal(await client.deleteWorkflow('x'), undefined);
});

test("'lost-before' throws like a dropped connection, and nothing happened", async () => {
  const n8n = one();
  n8n.fail({ method: 'POST', path: /workflows$/ }, 'lost-before');
  await assert.rejects(new N8nClientV3(n8n.base, 'KEY', n8n.fetch).createWorkflow(wf('A')), (e: any) => {
    assert.ok(e instanceof TypeError);
    assert.equal(e.message, 'fetch failed');
    assert.match((e.cause as Error).message, /lost before POST \/api\/v1\/workflows/);
    return true;
  });
  assert.equal(n8n.workflows.size, 0);
});

test("'lost-after' makes the change, then throws: the answer is lost", async () => {
  const n8n = one();
  const a = await create(n8n, pwf('A'));
  n8n.fail({ method: 'POST', path: /\/activate$/ }, 'lost-after');
  await assert.rejects(new N8nClientV2(n8n.base, 'KEY', n8n.fetch).activateWorkflow(a.id), (e: any) => e instanceof TypeError && /lost after POST/.test((e.cause as Error).message));
  assert.equal(n8n.workflows.get(a.id).activeVersionId, a.versionId);
  n8n.fail({ method: 'POST', path: /workflows$/ }, 'lost-after');
  await assert.rejects(call(n8n, 'POST', W, wf('B')), /fetch failed/);
  assert.deepEqual([...n8n.workflows.values()].map((w) => w.name), ['A', 'B']);
});

test('times must be a positive whole number, or Infinity', () => {
  const n8n = one();
  for (const times of [0, -1, 1.5, NaN, -Infinity]) assert.throws(() => n8n.fail({ method: 'GET', path: /./ }, 'lost-before', times), /times/, String(times));
  n8n.fail({ method: 'GET', path: /./ }, 'lost-before', Infinity);
});

test('fail with times Infinity fails every matching call', async () => {
  const n8n = one();
  n8n.fail({ method: 'GET', path: /workflows/ }, { status: 503 }, Infinity);
  for (let i = 0; i < 250; i++) assert.equal((await call(n8n, 'GET', W)).status, 503);
  assert.equal((await call(n8n, 'POST', W, wf('A'))).status, 200, 'other calls are untouched');
});

test('a failure set on one instance never touches the other', async () => {
  const a = one();
  const b = two();
  a.fail({ method: 'POST', path: /./ }, 'lost-before', 5);
  await create(b, wf('B'));
  assert.equal(b.workflows.size, 1);
  await assert.rejects(call(a, 'POST', W, wf('A')));
});

// ---- Guarding the fake's own use

test('a Request object is refused, since its method and body would be lost', async () => {
  const n8n = one();
  await assert.rejects(n8n.fetch(new Request(`${n8n.base}${W}`, { method: 'POST', body: JSON.stringify(wf('A')) })), /URL string or URL, not a Request/);
  assert.equal(n8n.workflows.size, 0);
});

test('fail refuses a failure it cannot answer with', () => {
  const n8n = one();
  for (const how of ['lost', { status: 99 }, { status: 600 }, { status: 404.5 }, {}]) {
    assert.throws(() => n8n.fail({ method: 'GET', path: /./ }, how as any), /fail\(\)/, JSON.stringify(how));
  }
});

test('calls keep what was sent, even when a test changes the row afterwards', async () => {
  const n8n = one();
  const a = await create(n8n, wf('A', { settings: { timezone: 'UTC' } }));
  n8n.workflows.get(a.id).settings.timezone = 'Europe/Paris';
  assert.deepEqual(n8n.calls[0].body.settings, { timezone: 'UTC' });
});

test('2.49: like 2.22, except where n8n 2.49.0 has 3.3\'s rules; Cron and Interval still start runs', async () => {
  const n8n = one('2.49');
  // create takes a description (2.22 takes one on update only), and nodeGroups
  const a = await create(n8n, pwf('A', { description: 'Doc', nodeGroups: [{ id: 'g1', name: 'Group', nodeIds: ['trigger'] }] }));
  assert.equal(a.description, 'Doc');
  assert.deepEqual((await create(n8n, wf('B'))).nodeGroups, [], 'nodeGroups is [] when none was sent');
  // /publish and /unpublish, and /activate still
  assert.equal((await publish(n8n, a.id, 'publish')).body.activeVersionId, a.versionId);
  assert.equal((await publish(n8n, a.id, 'unpublish')).body.activeVersionId, null);
  assert.equal((await publish(n8n, a.id, 'activate')).status, 200);
  // a published workflow is not deleted
  assert.equal((await call(n8n, 'DELETE', `${W}/${a.id}`)).status, 409);
  // parentFolderId names a folder, which the fake does not model
  assert.match((await call(n8n, 'POST', W, wf('C', { parentFolderId: 'folder1' }))).body.message, /fake n8n has no rule for folders/);
  // the zod wording
  assert.equal((await call(n8n, 'POST', W, wf('D', { color: 1 }))).body.message, "request/body Unrecognized key(s) in object: 'color'");
  for (const type of ['n8n-nodes-base.cron', 'n8n-nodes-base.interval']) {
    const c = await create(n8n, wf('E', { nodes: [node('Old', type)] }));
    assert.equal((await publish(n8n, c.id, 'publish')).status, 200, type);
  }
});

// ---- What n8n says of its background work, and of its own version

const settled = async (n8n: FakeN8n, id: string) => (await call(n8n, 'GET', `${W}/${id}/publication-status`)).body;
const NOT_PUBLISHED = { status: 'not_published', versionId: null, liveVersionId: null, pendingVersionId: null, errorMessage: null, triggers: [] };

test('3.8 reports on a publication: in progress at first, then how it ended', async () => {
  const n8n = one('3.8');
  const a = await create(n8n, pwf('A'));
  const triggers = [{ nodeId: 'trigger', status: 'activated', errorMessage: null }];
  assert.deepEqual(await settled(n8n, a.id), NOT_PUBLISHED);
  await publish(n8n, a.id, 'publish');
  assert.deepEqual(await settled(n8n, a.id), { ...NOT_PUBLISHED, status: 'in_progress', versionId: a.versionId, pendingVersionId: a.versionId });
  const first = { status: 'published', versionId: a.versionId, liveVersionId: a.versionId, pendingVersionId: null, errorMessage: null, triggers };
  assert.deepEqual(await settled(n8n, a.id), first);

  // An update: the publication before it still shows, then nothing runs any more.
  n8n.nextPublications('A', { status: 'failed', message: 'no token', previous: 1, polls: 2 }, { status: 'partial', failed: ['Other'], message: 'no', polls: 0 }, { status: 'in_progress', polls: 0 });
  const row = pwf('A') as any;
  const other = { ...row.nodes[0], id: 'other', name: 'Other' };
  const b = (await call(n8n, 'PUT', `${W}/${a.id}`, { ...row, nodes: [...row.nodes, other] })).body;
  assert.equal(b.activeVersionId, b.versionId, 'the update answers as if all went well');
  assert.deepEqual(await settled(n8n, a.id), first);
  for (let n = 0; n < 2; n++) assert.deepEqual(await settled(n8n, a.id), { ...first, status: 'in_progress', versionId: b.versionId, pendingVersionId: b.versionId });
  const down = (nodeId: string, errorMessage: string) => ({ nodeId, status: 'failed', errorMessage });
  const failed = { status: 'failed', versionId: b.versionId, liveVersionId: null, pendingVersionId: null, errorMessage: 'no token', triggers: [down('trigger', 'no token'), down('other', 'no token')] };
  assert.deepEqual(await settled(n8n, a.id), failed);
  await publish(n8n, a.id, 'publish');
  const partial = { ...failed, status: 'partial', liveVersionId: b.versionId, errorMessage: 'Some triggers failed to activate: "Other": no', triggers: [...triggers, down('other', 'no')] };
  assert.deepEqual(await settled(n8n, a.id), partial);
  await publish(n8n, a.id, 'publish');
  for (let n = 0; n < 3; n++) assert.deepEqual(await settled(n8n, a.id), { ...partial, status: 'in_progress', pendingVersionId: b.versionId, errorMessage: null });
  await publish(n8n, a.id, 'unpublish');
  assert.deepEqual(await settled(n8n, a.id), NOT_PUBLISHED);
  assert.deepEqual(await call(n8n, 'GET', `${W}/none/publication-status`), { status: 404, body: { message: 'Workflow with ID "none" does not exist' } });
});

test('before 3.8 the publication status is 404 "Version not found", whether or not the workflow exists', async () => {
  for (const v of VERSIONS.filter((v) => v !== '3.8')) {
    const n8n = one(v);
    const a = await create(n8n, wf('A'));
    for (const id of [a.id, 'none']) assert.deepEqual(await call(n8n, 'GET', `${W}/${id}/publication-status`), { status: 404, body: { message: 'Version not found' } }, v);
  }
});

test('openapi.yml states the version from 2.49 on', async () => {
  const stated: Record<string, string | undefined> = { '2.49': '2.49.0', '3.3': '3.3.0', '3.8': '3.8.0' };
  for (const v of VERSIONS) {
    const n8n = one(v);
    const text = await (await n8n.fetch(`${n8n.base}/api/v1/openapi.yml`)).text();
    assert.match(text, /^openapi: 3\.0\.0\ninfo:\n/);
    assert.equal(/^info:\n(?: .*\n)*?  x-n8n-version: (.*)\n/m.exec(text)?.[1], stated[v], v);
  }
});

// ---- Tags

test('tags: names are unique, trimmed and 1 to 24 characters long, and any refusal reads as taken', async () => {
  const n8n = one();
  const made = await call(n8n, 'POST', '/api/v1/tags', { name: ' billing ' });
  assert.deepEqual([made.status, made.body.name], [201, 'billing']);
  for (const name of ['billing', '', 'x'.repeat(25)]) assert.deepEqual(await call(n8n, 'POST', '/api/v1/tags', { name }), { status: 409, body: { message: 'Tag already exists' } });
  assert.deepEqual((await call(n8n, 'GET', '/api/v1/tags')).body, { data: [made.body], nextCursor: null });
});

test('setting tags replaces them, shows in every answer, and changes neither updatedAt nor the version', async () => {
  const n8n = one();
  const tag = (await call(n8n, 'POST', '/api/v1/tags', { name: 'x' })).body;
  const w = (await call(n8n, 'POST', W, { name: 'A', nodes: [], connections: {}, settings: {} })).body;
  assert.deepEqual(w.tags, []);
  assert.deepEqual((await call(n8n, 'PUT', `${W}/${w.id}/tags`, [{ id: tag.id }])).body, [tag]);
  assert.deepEqual([(await call(n8n, 'GET', `${W}/${w.id}`)).body, (await call(n8n, 'GET', `${W}/${w.id}/tags`)).body], [{ ...w, tags: [tag] }, [tag]]);
  for (const ids of [[{ id: 'nope' }], [{ id: tag.id }, { id: tag.id }]]) assert.equal((await call(n8n, 'PUT', `${W}/${w.id}/tags`, ids)).status, 404);
});
