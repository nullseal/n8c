import { test } from 'node:test';
import assert from 'node:assert/strict';
import { N8nClientV2 } from '../src/n8n/v2.ts';
import { N8nClientV3 } from '../src/n8n/v3.ts';
import { createN8nClient, resolveN8nVersion } from '../src/n8n/index.ts';

type Call = [string, string, any];
type Reply = { status?: number; body?: unknown; text?: string };
const B = 'https://n8n.test/api/v1/workflows';

// A fake fetch that records [method, url, parsed body] and answers with a REAL
// Response, so an empty 204 rejects .json() exactly as it does against n8n.
function make(Cls: typeof N8nClientV2, responder: (method: string, url: string, body?: any) => Reply = () => ({ body: { id: 'NEW' } }), projectId?: string) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: any) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push([init.method, url, body]);
    const r = responder(init.method, url, body);
    const status = r.status ?? 200;
    return new Response(status === 204 ? null : r.text ?? JSON.stringify(r.body ?? {}), { status });
  };
  return { calls, client: new Cls('https://n8n.test', 'KEY', fetchImpl as any, projectId, { wait: async () => {} }) };
}

// A client whose req() throws `err`: lets a test prove updateWorkflow passes on
// that SAME object (identity, not a look-alike copy).
function throwing(Cls: typeof N8nClientV2, err: unknown): N8nClientV2 {
  class Throwing extends Cls { protected async req(): Promise<any> { throw err; } }
  return new Throwing('https://n8n.test', 'KEY');
}
// Shaped like the error req() throws for a failed PUT.
const n8nError = (status: number, body: string) => Object.assign(new Error(`n8n PUT /api/v1/workflows/W1 -> ${status} ${body}`), { status });
const rejection = (p: Promise<unknown>): Promise<any> => p.then(() => assert.fail('expected a rejection'), (e) => e);
// n8n 2.0-2.15's answer to a workflow body carrying `description` (live at 2.14.2).
const REFUSED: Reply = { status: 400, text: '{"message":"request/body must NOT have additional properties"}' };
const refusesDescription = (_m: string, _u: string, body?: any): Reply => (body && 'description' in body ? REFUSED : { body: { id: 'W1' } });
const GUIDANCE = /Grant it and re-run `n8c apply` on the SAME saved plan — a fresh `n8c plan` compares against n8n's saved draft and will show no change — or, to deploy without publishing, unpublish the workflow in n8n first AND set `active: false` in its file, then run `n8c pull` to record the version n8n already saved\./;

// ---- Shared behavior: V3 inherits it from V2, so both classes run the same suite.
const classes: [string, typeof N8nClientV2][] = [['V2', N8nClientV2], ['V3', N8nClientV3]];

for (const [name, Cls] of classes) {
  test(`${name}: update 403 whose body names workflow:activate -> DRAFT error with recovery guidance`, async () => {
    const body = '{"message":"API key lacks workflow:activate"}';
    const { client } = make(Cls, () => ({ status: 403, text: body }));
    const e = await rejection(client.updateWorkflow('W1', {}));
    assert.match(e.message, /^n8n saved the new version of workflow W1 as a DRAFT and refused to publish it because the API key lacks the workflow:activate \/ workflow:publish permission\. /);
    assert.match(e.message, GUIDANCE);
    assert.ok(e.message.endsWith(`(n8n PUT /api/v1/workflows/W1 -> 403 ${body})`), 'original error text appended');
    assert.equal(e.status, 403);
    assert.equal(e.cause.message, `n8n PUT /api/v1/workflows/W1 -> 403 ${body}`);
  });

  test(`${name}: update 403 whose body names workflow:publish -> DRAFT error keeping .status, .cause = the original`, async () => {
    const original = n8nError(403, '{"message":"missing scope workflow:publish"}');
    const e = await rejection(throwing(Cls, original).updateWorkflow('W1', {}));
    assert.match(e.message, /as a DRAFT/);
    assert.match(e.message, GUIDANCE);
    assert.equal(e.status, 403);
    assert.equal(e.cause, original);
  });

  test(`${name}: a 403 that does not name the publish permission is rethrown as the same object`, async () => {
    // e.g. the key lacks workflow:update: n8n saved nothing, so there is no draft to claim.
    const original = n8nError(403, '{"message":"Forbidden"}');
    assert.equal(await rejection(throwing(Cls, original).updateWorkflow('W1', {})), original);
  });

  test(`${name}: a non-403 update error is rethrown as the same object`, async () => {
    const original = n8nError(400, 'bad');
    assert.equal(await rejection(throwing(Cls, original).updateWorkflow('W1', {})), original);
  });

  test(`${name}: update success returns the response`, async () => {
    const { client, calls } = make(Cls, () => ({ body: { id: 'W1' } }));
    assert.deepEqual(await client.updateWorkflow('W1', { a: 1 }), { id: 'W1' });
    assert.deepEqual(calls, [['PUT', `${B}/W1`, { a: 1 }]]);
  });

  test(`${name}: listWorkflows maps activeVersionId null/value/absent -> active false/true/raw`, async () => {
    const { client } = make(Cls, () => ({ body: { data: [
      { id: 'a', activeVersionId: null, active: true },
      { id: 'b', activeVersionId: 'v1', active: false },
      { id: 'c', active: true },
    ] } }));
    assert.deepEqual(await client.listWorkflows(), [
      { id: 'a', activeVersionId: null, active: false },
      { id: 'b', activeVersionId: 'v1', active: true },
      { id: 'c', active: true },
    ]);
  });

  // n8n 2.0-2.15 refuse `description` in a workflow body in any form (live at 2.14.2).
  test(`${name}: an update refused for "additional properties" is sent again without description, and later ones leave it out`, async (t) => {
    const errs: string[] = [];
    t.mock.method(console, 'error', (...a: unknown[]) => { errs.push(a.join(' ')); });
    const { client, calls } = make(Cls, refusesDescription);
    assert.deepEqual(await client.updateWorkflow('W1', { name: 'A', description: '[n8c-managed]', nodes: [] }), { id: 'W1' });
    await client.updateWorkflow('W2', { name: 'B', description: '[n8c-managed]' });
    assert.deepEqual(calls, [
      ['PUT', `${B}/W1`, { name: 'A', description: '[n8c-managed]', nodes: [] }],
      ['PUT', `${B}/W1`, { name: 'A', nodes: [] }],
      ['PUT', `${B}/W2`, { name: 'B' }],
    ]);
    assert.deepEqual(errs, [], "n8c's own marker is dropped without a warning");
  });

  test(`${name}: an update whose description is refused warns every time there is real text, and says so on the client`, async (t) => {
    const errs: string[] = [];
    t.mock.method(console, 'error', (...a: any[]) => { errs.push(a.join(' ')); });
    const { client } = make(Cls, refusesDescription);
    assert.deepEqual(client.descriptionRefused, { create: false, update: false });
    await client.updateWorkflow('W1', { name: 'Refunds', description: 'Handles refunds\n[n8c-managed]' });
    await client.updateWorkflow('W2', { name: 'Orders', description: 'Takes orders' });
    assert.equal(errs.length, 2);
    assert.equal(errs[0], '  ⚠ workflow "Refunds" was saved without its description: this n8n refuses workflow descriptions (n8n stores them from 2.16 on). The description stays in your files, and `n8c plan` does not list it as a change again until you edit it.');
    assert.match(errs[1], /^ {2}⚠ workflow "Orders" was saved without its description/);
    assert.deepEqual(client.descriptionRefused, { create: false, update: true });
  });

  test(`${name}: an "additional properties" 400 on a body without description is rethrown as is`, async () => {
    const { client, calls } = make(Cls, () => REFUSED);
    const e = await rejection(client.updateWorkflow('W1', { name: 'A' }));
    assert.equal(e.status, 400);
    assert.equal(calls.length, 1);
  });

  test(`${name}: when the retry without description fails too, its error propagates and later calls still send description`, async () => {
    const { client, calls } = make(Cls, () => REFUSED);
    const e = await rejection(client.updateWorkflow('W1', { name: 'A', description: 'x' }));
    assert.equal(e.status, 400);
    await rejection(client.updateWorkflow('W2', { name: 'B', description: 'y' }));
    assert.deepEqual(calls.map((c) => 'description' in c[2]), [true, false, true, false]);
  });

  test(`${name}: any other 400 (e.g. a null description on n8n 2.16+) is not retried`, async () => {
    const { client, calls } = make(Cls, () => ({ status: 400, text: '{"message":"request/body/description Expected string, received null"}' }));
    const e = await rejection(client.updateWorkflow('W1', { name: 'A', description: null }));
    assert.equal(e.status, 400);
    assert.equal(calls.length, 1);
  });

  test(`${name}: listWorkflows({ descriptions: true }) fills in descriptions and still maps active`, async () => {
    const { client, calls } = make(Cls, (m, u) => (u.endsWith('/workflows') ? { body: { data: [{ id: 'a', activeVersionId: 'v1' }] } } : { body: { description: 'from GET' } }));
    assert.deepEqual(await client.listWorkflows({ descriptions: true }), [{ id: 'a', activeVersionId: 'v1', description: 'from GET', active: true }]);
    assert.deepEqual(calls.map((c) => `${c[0]} ${c[1]}`), [`GET ${B}`, `GET ${B}/a`]);
  });
}

// ---- V2: every n8n 2.x release. /publish, /unpublish and projectId on create only
// arrived during 2.x, so V2 uses what 2.0 onward all serve.

// Create-then-move, shared by both kinds (workflow / credential) on V2.
const kinds = [
  { kind: 'workflow', path: '/api/v1/workflows', scope: 'workflow:move', create: (c: N8nClientV2) => c.createWorkflow({ name: 'X' }) },
  { kind: 'credential', path: '/api/v1/credentials', scope: 'credential:move', create: (c: N8nClientV2) => c.createCredential({ name: 'X' }) },
];
const API = 'https://n8n.test';

for (const { kind, path, scope, create } of kinds) {
  test(`V2: create ${kind} POSTs the body unchanged, then moves it into the project`, async () => {
    // n8n answers the transfer with 204 and no body.
    const { client, calls } = make(N8nClientV2, (m) => (m === 'PUT' ? { status: 204 } : { body: { id: 'NEW', name: 'X' } }), 'PROJ1');
    assert.deepEqual(await create(client), { id: 'NEW', name: 'X' });
    assert.deepEqual(calls, [
      ['POST', API + path, { name: 'X' }],
      ['PUT', `${API}${path}/NEW/transfer`, { destinationProjectId: 'PROJ1' }],
    ]);
  });

  test(`V2: create ${kind} without projectId makes no transfer call`, async () => {
    const { client, calls } = make(N8nClientV2);
    assert.deepEqual(await create(client), { id: 'NEW' });
    assert.deepEqual(calls, [['POST', API + path, { name: 'X' }]]);
  });

  test(`V2: create ${kind} makes no transfer call when n8n returns no id`, async () => {
    const { client, calls } = make(N8nClientV2, () => ({ body: {} }), 'PROJ1');
    assert.deepEqual(await create(client), {});
    assert.deepEqual(calls, [['POST', API + path, { name: 'X' }]]);
  });

  test(`V2: create ${kind} treats "already owning it" on the move as success and keeps the item`, async () => {
    const text = `{"message":"You can't transfer a ${kind} into the project that's already owning it."}`;
    const { client, calls } = make(N8nClientV2, (m) => (m === 'PUT' ? { status: 400, text } : { body: { id: 'NEW' } }), 'PROJ1');
    assert.deepEqual(await create(client), { id: 'NEW' });
    assert.deepEqual(calls.map((c) => c[0]), ['POST', 'PUT'], 'no DELETE');
  });

  if (kind === 'workflow') {
    // n8n 2.3+ words it differently for a single workflow (live at 2.48.6); credentials
    // and bulk moves keep "already owning it".
    test('V2: create workflow treats "same destination it already belongs to" on the move as success and keeps it', async () => {
      const text = `{"message":"You can't transfer a workflow into the same destination it already belongs to."}`;
      const { client, calls } = make(N8nClientV2, (m) => (m === 'PUT' ? { status: 400, text } : { body: { id: 'NEW' } }), 'PROJ1');
      assert.deepEqual(await create(client), { id: 'NEW' });
      assert.deepEqual(calls.map((c) => c[0]), ['POST', 'PUT'], 'no DELETE');
    });
  }

  test(`V2: create ${kind} whose move fails deletes the new item and throws naming id, project and ${scope}`, async () => {
    const { client, calls } = make(N8nClientV2, (m) => (m === 'PUT' ? { status: 403, text: 'Forbidden' } : m === 'DELETE' ? { body: {} } : { body: { id: 'NEW' } }), 'PROJ1');
    const e = await rejection(create(client));
    assert.deepEqual(calls.map((c) => [c[0], c[1]]), [['POST', API + path], ['PUT', `${API}${path}/NEW/transfer`], ['DELETE', `${API}${path}/NEW`]]);
    assert.match(e.message, new RegExp(`${kind}`));
    assert.match(e.message, /NEW/);
    assert.match(e.message, /PROJ1/);
    assert.ok(e.message.includes(scope), e.message);
    assert.equal(e.status, 403);
    assert.match(e.message, new RegExp(`The API key most likely lacks the ${scope} scope`));
    assert.match(e.cause.message, /-> 403 Forbidden/);
    assert.equal(e.cause.status, 403);
  });

  test(`V2: create ${kind} whose move AND rollback fail reports the orphaned id with both errors`, async () => {
    const { client } = make(N8nClientV2, (m) => (m === 'PUT' ? { status: 403, text: 'no scope' } : m === 'DELETE' ? { status: 500, text: 'boom' } : { body: { id: 'NEW' } }), 'PROJ1');
    const e = await rejection(create(client));
    assert.match(e.message, new RegExp(`${kind} NEW was left in the API key's personal project and must be removed by hand`));
    assert.match(e.message, /403 no scope/);
    assert.match(e.message, /500 boom/);
    assert.ok(e.message.includes(scope));
    assert.equal(e.status, 403);
    assert.equal(e.cause.status, 403);
  });

  test(`V2: create ${kind} whose move fails with a 400 other than "already owning it" still rolls back`, async () => {
    const { client, calls } = make(N8nClientV2, (m) => (m === 'PUT' ? { status: 400, text: 'bad project' } : { body: { id: 'NEW' } }), 'PROJ1');
    const e = await rejection(create(client));
    assert.equal(calls.at(-1)![0], 'DELETE');
    assert.equal(e.status, 400);
    assert.match(e.message, /Check that n8nProjectId PROJ1 exists and the API key can access it/);
    assert.ok(e.message.includes(`moving needs the ${scope} scope`), e.message);
    assert.doesNotMatch(e.message, /most likely lacks/);
  });
}

test('V2: a create refused for "additional properties" is POSTed again without description, then moved', async () => {
  const { client, calls } = make(N8nClientV2, (m, u, body) => (m === 'PUT' ? { status: 204 } : refusesDescription(m, u, body)), 'PROJ1');
  assert.deepEqual(await client.createWorkflow({ name: 'X', description: '[n8c-managed]' }), { id: 'W1' });
  await client.createWorkflow({ name: 'Y', description: '[n8c-managed]' });
  assert.deepEqual(calls.map((c) => [c[0], c[1], c[2]]), [
    ['POST', `${API}/api/v1/workflows`, { name: 'X', description: '[n8c-managed]' }],
    ['POST', `${API}/api/v1/workflows`, { name: 'X' }],
    ['PUT', `${API}/api/v1/workflows/W1/transfer`, { destinationProjectId: 'PROJ1' }],
    ['POST', `${API}/api/v1/workflows`, { name: 'Y' }],
    ['PUT', `${API}/api/v1/workflows/W1/transfer`, { destinationProjectId: 'PROJ1' }],
  ]);
});

// n8n 2.17 to about 2.41 refuse `description` when creating and take it when updating.
test('V2: a description refused on create is still sent on update', async (t) => {
  const errs: string[] = [];
  t.mock.method(console, 'error', (...a: any[]) => { errs.push(a.join(' ')); });
  const { client, calls } = make(N8nClientV2, (m, u, body) => (m === 'POST' ? refusesDescription(m, u, body) : { body: { id: 'W1' } }));
  await client.createWorkflow({ name: 'Refunds', description: 'Handles refunds' });
  await client.updateWorkflow('W1', { name: 'Refunds', description: 'Handles refunds' });
  await client.createWorkflow({ name: 'Orders', description: '[n8c-managed]' });
  assert.deepEqual(calls.map((c) => [c[0], c[2].description]), [
    ['POST', 'Handles refunds'], ['POST', undefined], ['PUT', 'Handles refunds'], ['POST', undefined],
  ]);
  assert.deepEqual(client.descriptionRefused, { create: true, update: false });
  assert.deepEqual(errs, ['  ⚠ workflow "Refunds" was created without its description: this n8n refuses one when creating a workflow. Its next update sends it (n8n before 2.16 refuses it there too).']);
});

test('V2: a description refused on update is still sent on create', async () => {
  const { client, calls } = make(N8nClientV2, (m, u, body) => (m === 'PUT' ? refusesDescription(m, u, body) : { body: { id: 'W1' } }));
  await client.updateWorkflow('W1', { name: 'A', description: '[n8c-managed]' });
  await client.createWorkflow({ name: 'B', description: '[n8c-managed]' });
  assert.equal(calls.at(-1)![2].description, '[n8c-managed]');
});

test('V2: activate -> /activate, deactivate -> /deactivate', async () => {
  const { client, calls } = make(N8nClientV2);
  await client.activateWorkflow('W1');
  await client.deactivateWorkflow('W1');
  assert.deepEqual(calls, [['POST', `${B}/W1/activate`, undefined], ['POST', `${B}/W1/deactivate`, undefined]]);
});

// ---- V3: n8n 3.x. These endpoints also exist from n8n 2.33.

test('V3: createWorkflow puts projectId in the POST body and never calls /transfer', async () => {
  const { client, calls } = make(N8nClientV3, undefined, 'PROJ1');
  assert.deepEqual(await client.createWorkflow({ name: 'W' }), { id: 'NEW' });
  assert.deepEqual(calls, [['POST', B, { name: 'W', projectId: 'PROJ1' }]]);
});

test('V3: createWorkflow without projectId sends the body unchanged', async () => {
  const { client, calls } = make(N8nClientV3);
  await client.createWorkflow({ name: 'W' });
  assert.deepEqual(calls, [['POST', B, { name: 'W' }]]);
});

test('V3: createCredential puts projectId in the POST body and never calls /transfer', async () => {
  const { client, calls } = make(N8nClientV3, undefined, 'PROJ1');
  assert.deepEqual(await client.createCredential({ name: 'C' }), { id: 'NEW' });
  assert.deepEqual(calls, [['POST', `${API}/api/v1/credentials`, { name: 'C', projectId: 'PROJ1' }]]);
});

test('V3: createCredential without projectId sends the body unchanged', async () => {
  const { client, calls } = make(N8nClientV3);
  await client.createCredential({ name: 'C' });
  assert.deepEqual(calls, [['POST', `${API}/api/v1/credentials`, { name: 'C' }]]);
});

test('V3: activate -> /publish, deactivate -> /unpublish', async () => {
  const { client, calls } = make(N8nClientV3);
  await client.activateWorkflow('W1');
  await client.deactivateWorkflow('W1');
  assert.deepEqual(calls, [['POST', `${B}/W1/publish`, undefined], ['POST', `${B}/W1/unpublish`, undefined]]);
});

test('resolveN8nVersion: defaults to 3, accepts 2/3 as string or number, rejects others', () => {
  assert.equal(resolveN8nVersion(undefined), '3');
  assert.equal(resolveN8nVersion(null), '3');
  assert.equal(resolveN8nVersion('2'), '2');
  assert.equal(resolveN8nVersion(2), '2');
  assert.equal(resolveN8nVersion('3'), '3');
  assert.equal(resolveN8nVersion(3), '3');
  for (const bad of ['1', 'x', 4]) assert.throws(() => resolveN8nVersion(bad), /n8c supports n8n 2 and 3/);
});

test('createN8nClient picks the class by version', () => {
  const two = createN8nClient('2', 'https://n8n.test', 'K');
  assert.ok(two instanceof N8nClientV2);
  assert.ok(!(two instanceof N8nClientV3));
  assert.ok(createN8nClient('3', 'https://n8n.test', 'K') instanceof N8nClientV3);
});

// ---- archiveWorkflow: n8n 2.0-2.14 has no archive route, so a 404 there is ambiguous.
const status = (s: number) => (method: string, url: string): Reply =>
  url.endsWith('/archive') ? { status: s, text: '{"message":"Not Found"}' } : { body: {} };

for (const [name, Cls] of classes) {
  test(`${name}: archiveWorkflow sends only the archive POST when it succeeds`, async () => {
    const { client, calls } = make(Cls);
    await client.archiveWorkflow('W1');
    assert.deepEqual(calls, [['POST', `${B}/W1/archive`, undefined]]);
  });

  test(`${name}: archive 404 + GET 200 (no archive endpoint) permanently deletes and warns`, async (t) => {
    const errs: string[] = [];
    t.mock.method(console, 'error', (...a: unknown[]) => { errs.push(a.join(' ')); });
    const { client, calls } = make(Cls, (m, u) => (u.endsWith('/archive') ? { status: 404, text: '{"message":"Not Found"}' } : { body: { id: 'W1' } }));
    await client.archiveWorkflow('W1');
    assert.deepEqual(calls.map((c) => [c[0], c[1]]), [['POST', `${B}/W1/archive`], ['GET', `${B}/W1`], ['DELETE', `${B}/W1`]]);
    assert.deepEqual(errs, ['  ⚠ workflow W1 was permanently deleted because this n8n has no archive endpoint (n8n 2.15+ archives instead).']);
  });

  for (const failing of [404, 500]) {
    test(`${name}: archive 404 + GET 200 + fallback DELETE ${failing} rejects, not as a 404, and prints no deleted warning`, async (t) => {
      const errs: string[] = [];
      t.mock.method(console, 'error', (...a: unknown[]) => { errs.push(a.join(' ')); });
      const { client } = make(Cls, (m, u) => (u.endsWith('/archive') ? { status: 404, text: '{"message":"Not Found"}' } : m === 'DELETE' ? { status: failing, text: '{"message":"nope"}' } : { body: { id: 'W1' } }));
      const e = await rejection(client.archiveWorkflow('W1'));
      assert.notEqual(e.status, 404);
      assert.match(e.message, /W1/);
      assert.equal(e.cause.status, failing);
      assert.deepEqual(errs, []);
    });
  }

  // What n8n 2.0-2.14 really answer (live at 2.14.2): the path matches
  // GET /workflows/{id}/{versionId}, so only the method is refused.
  const notAllowed = { status: 405, text: '{"message":"POST method not allowed"}' };

  test(`${name}: archive 405 (n8n 2.0-2.14) + GET 200 permanently deletes and warns`, async (t) => {
    const errs: string[] = [];
    t.mock.method(console, 'error', (...a: unknown[]) => { errs.push(a.join(' ')); });
    const { client, calls } = make(Cls, (m, u) => (u.endsWith('/archive') ? notAllowed : { body: { id: 'W1' } }));
    await client.archiveWorkflow('W1');
    assert.deepEqual(calls.map((c) => [c[0], c[1]]), [['POST', `${B}/W1/archive`], ['GET', `${B}/W1`], ['DELETE', `${B}/W1`]]);
    assert.deepEqual(errs, ['  ⚠ workflow W1 was permanently deleted because this n8n has no archive endpoint (n8n 2.15+ archives instead).']);
  });

  test(`${name}: archive 405 + GET 404 rejects with the GET's 404, which apply reads as already deleted`, async () => {
    const { client, calls } = make(Cls, (m, u) => (u.endsWith('/archive') ? notAllowed : { status: 404, text: '{"message":"Not Found"}' }));
    const e = await rejection(client.archiveWorkflow('W1'));
    assert.equal(e.status, 404);
    assert.match(e.message, /GET \/api\/v1\/workflows\/W1 -> 404/);
    assert.deepEqual(calls.map((c) => c[0]), ['POST', 'GET']);
  });

  test(`${name}: archive 404 + GET 404 rethrows the original archive error`, async () => {
    const { client, calls } = make(Cls, () => ({ status: 404, text: '{"message":"Not Found"}' }));
    const e = await rejection(client.archiveWorkflow('W1'));
    assert.equal(e.status, 404);
    assert.match(e.message, /POST \/api\/v1\/workflows\/W1\/archive -> 404/);
    assert.deepEqual(calls.map((c) => c[0]), ['POST', 'GET']);
  });

  test(`${name}: archive 404 + GET 404 rejects with the very error the archive threw`, async () => {
    const original = Object.assign(new Error('archive 404'), { status: 404 });
    class Fake extends Cls { protected async req(m: string): Promise<any> { throw m === 'POST' ? original : Object.assign(new Error('gone'), { status: 404 }); } }
    assert.equal(await rejection(new Fake('https://n8n.test', 'KEY').archiveWorkflow('W1')), original);
  });

  test(`${name}: archive 500 is rethrown unchanged with no GET`, async () => {
    const { client, calls } = make(Cls, status(500));
    const e = await rejection(client.archiveWorkflow('W1'));
    assert.equal(e.status, 500);
    assert.deepEqual(calls.map((c) => c[0]), ['POST']);
  });

  test(`${name}: archive 404 + GET 500 rejects with the GET's error, never the archive 404`, async () => {
    const { client } = make(Cls, (m, u) => (u.endsWith('/archive') ? { status: 404, text: 'nf' } : { status: 500, text: 'boom' }));
    const e = await rejection(client.archiveWorkflow('W1'));
    assert.equal(e.status, 500);
    assert.match(e.message, /GET \/api\/v1\/workflows\/W1 -> 500/);
  });
}

test('V3 inherits the archive fallback from V2', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { client, calls } = make(N8nClientV3, (m, u) => (u.endsWith('/archive') ? { status: 404 } : { body: {} }));
  await client.archiveWorkflow('W1');
  assert.equal(calls.at(-1)![0], 'DELETE');
});

// ---- A create whose answer does not say whether n8n made the item: `unclear`.

for (const [name, Cls] of classes) {
  for (const [what, create] of [
    ['workflow', (c: N8nClientV2) => c.createWorkflow({ name: 'X' })],
    ['credential', (c: N8nClientV2) => c.createCredential({ name: 'X' })],
  ] as const) {
    test(`${name}: create ${what}: a lost connection, a timeout, a 408, a 5xx and an answer that is not JSON are unclear; any other refusal is clear`, async (t) => {
      t.mock.method(console, 'error', () => {}); // the 429 is sent again first, with a line for each wait
      const failing = (thrown: unknown) => new Cls('https://n8n.test', 'KEY', (async () => { throw thrown; }) as any);
      assert.equal((await rejection(create(failing(new TypeError('fetch failed'))))).unclear, true);
      const timeout = await rejection(create(failing(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))));
      assert.deepEqual([timeout.name, timeout.unclear], ['TimeoutError', true]);
      for (const [reply, unclear] of [
        [{ status: 500 }, true], [{ status: 503 }, true], [{ status: 408 }, true], [{ text: '<html>' }, true],
        [{ status: 400 }, undefined], [{ status: 401 }, undefined], [{ status: 429 }, undefined],
      ] as [Reply, boolean | undefined][]) {
        assert.equal((await rejection(create(make(Cls, () => reply).client))).unclear, unclear, JSON.stringify(reply));
      }
    });
  }

  test(`${name}: an answer without an id is returned as it is`, async () => {
    const { client } = make(Cls, () => ({ body: {} }));
    assert.deepEqual(await client.createWorkflow({ name: 'X' }), {});
  });
}

for (const { kind, create } of kinds) {
  const createWith = (c: N8nClientV2, onCreated: (made: any) => Promise<void>) =>
    (kind === 'workflow' ? c.createWorkflow({ name: 'X' }, onCreated) : c.createCredential({ name: 'X' }, onCreated));

  test(`V2: create ${kind} hands over the new item before moving it, and not at all when it got no id`, async () => {
    const seen: string[] = [];
    const { client, calls } = make(N8nClientV2, (m) => (m === 'PUT' ? { status: 204 } : { body: { id: 'NEW' } }), 'PROJ1');
    await createWith(client, async (made) => { seen.push(`${made.id} after ${calls.map((c) => c[0]).join(',')}`); });
    assert.deepEqual(seen, ['NEW after POST']);
    await createWith(make(N8nClientV2, () => ({ body: {} }), 'PROJ1').client, async () => { seen.push('no id'); });
    assert.equal(seen.length, 1);
  });

  test(`V3: create ${kind} hands over the new item too`, async () => {
    const seen: string[] = [];
    const { client } = make(N8nClientV3);
    await createWith(client, async (made) => { seen.push(made.id); });
    assert.deepEqual(seen, ['NEW']);
  });

  test(`V2: create ${kind} whose move failed says whether the new item was deleted again (a clear answer) or is still there`, async () => {
    const lost = async (url: string, init: any) => {
      if (init.method === 'PUT') throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ id: 'NEW' }));
    };
    const removed = await rejection(create(new N8nClientV2('https://n8n.test', 'KEY', lost as any, 'PROJ1')));
    assert.deepEqual([removed.removed, removed.unclear, removed.status], [true, undefined, undefined]);
    const { client } = make(N8nClientV2, (m) => (m === 'PUT' ? { status: 403 } : m === 'DELETE' ? { status: 500 } : { body: { id: 'NEW' } }), 'PROJ1');
    const left = await rejection(create(client));
    assert.deepEqual([left.removed, left.unclear], [false, undefined]);
  });

  test(`V2: a ${kind} created earlier is moved into the project again; V3 and no project need nothing`, async () => {
    const move = (c: N8nClientV2) => (kind === 'workflow' ? c.placeWorkflow('W1') : c.placeCredential('W1'));
    const path = kind === 'workflow' ? 'workflows' : 'credentials';
    const { client, calls } = make(N8nClientV2, () => ({ status: 204 }), 'PROJ1');
    await move(client);
    assert.deepEqual(calls, [['PUT', `${API}/api/v1/${path}/W1/transfer`, { destinationProjectId: 'PROJ1' }]]);
    const there = make(N8nClientV2, () => ({ status: 400, text: "{\"message\":\"You can't transfer it into the project that's already owning it.\"}" }), 'PROJ1');
    await move(there.client);
    const refused = await rejection(move(make(N8nClientV2, () => ({ status: 403, text: 'no scope' }), 'PROJ1').client));
    assert.match(refused.message, new RegExp(`moving ${kind} W1 into n8nProjectId PROJ1 failed`));
    assert.equal(refused.status, 403);
    for (const c of [make(N8nClientV2), make(N8nClientV3, undefined, 'PROJ1')]) { await move(c.client); assert.deepEqual(c.calls, []); }
  });
}

test('listWorkflows({ everywhere: true }) leaves the project out, and only a V2 client with a project creates elsewhere first', async () => {
  const { client, calls } = make(N8nClientV2, () => ({ body: { data: [] } }), 'PROJ1');
  await client.listWorkflows({ everywhere: true });
  await client.listWorkflows();
  assert.deepEqual(calls.map((c) => c[1]), [B, `${B}?projectId=PROJ1`]);
  assert.equal(client.createsElsewhere, true);
  assert.equal(make(N8nClientV2).client.createsElsewhere, false);
  assert.equal(make(N8nClientV3, undefined, 'PROJ1').client.createsElsewhere, false);
});

// n8n before 2.33 refuses settings.timeSavedMode; newer ones word an unknown key in two more ways.
const UNKNOWN_SETTING = ['must NOT have additional properties', "Unrecognized key(s) in object: 'timeSavedMode'", 'Unrecognized key: "timeSavedMode"']
  .map((words) => ({ status: 400, text: JSON.stringify({ message: `request/body/settings ${words}` }) }));
const mode = (name: string, timeSavedMode: string, extra: Record<string, unknown> = {}) => ({ name, ...extra, settings: { executionOrder: 'v1', timeSavedMode } });
const refusesMode = (refusal = UNKNOWN_SETTING[0]) => (_m: string, _u: string, body?: any): Reply => (body?.settings?.timeSavedMode !== undefined ? refusal : { body: { id: 'W1' } });
const WARNING = (name: string) => `  ⚠ workflow "${name}" was saved without settings.timeSavedMode: this n8n refuses it (n8n takes it from 2.33 on). The setting stays in your files, and \`n8c plan\` does not list it as a change again.`;
const stderr = (t: any): string[] => {
  const errs: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { errs.push(a.join(' ')); });
  return errs;
};

for (const [i, refusal] of UNKNOWN_SETTING.entries()) {
  test(`V2: timeSavedMode refused (wording ${i + 1}) is left out, then and in every later call`, async (t) => {
    const errs = stderr(t);
    const { client, calls } = make(N8nClientV2, refusesMode(refusal));
    assert.equal(client.timeSavedModeRefused, false);
    await client.updateWorkflow('W1', mode('A', 'dynamic'));
    await client.updateWorkflow('W2', mode('B', 'dynamic'));
    await client.createWorkflow(mode('C', 'fixed'));
    assert.deepEqual(calls.map((c) => c[2].settings), [
      { executionOrder: 'v1', timeSavedMode: 'dynamic' }, { executionOrder: 'v1' }, { executionOrder: 'v1' }, { executionOrder: 'v1' },
    ]);
    assert.equal(client.timeSavedModeRefused, true);
    assert.deepEqual(errs, [WARNING('A'), WARNING('B')], 'dropping the default needs no word');
  });
}

test('V2: a 400 that names another settings key is not sent again', async (t) => {
  const errs = stderr(t);
  for (const words of ['Unrecognized key: "color"', "Unrecognized key(s) in object: 'color'"]) {
    const refusal = { status: 400, text: JSON.stringify({ message: `request/body/settings ${words}` }) };
    const { client, calls } = make(N8nClientV2, () => refusal);
    assert.equal((await rejection(client.updateWorkflow('W1', mode('A', 'dynamic')))).status, 400);
    assert.equal(calls.length, 1, words);
    assert.equal(client.timeSavedModeRefused, false);
  }
  assert.deepEqual(errs, []);
});

// n8n before 2.33 does not say which key it refuses.
test('V2: a 400 for another unknown settings key propagates', async (t) => {
  const errs = stderr(t);
  const { client, calls } = make(N8nClientV2, () => UNKNOWN_SETTING[0]);
  assert.equal((await rejection(client.updateWorkflow('W1', mode('A', 'dynamic')))).status, 400);
  assert.equal(calls.length, 2);
  assert.equal(client.timeSavedModeRefused, false);
  await rejection(client.updateWorkflow('W2', { name: 'B', settings: {} }));
  await rejection(client.updateWorkflow('W3', { name: 'C' }));
  assert.equal(calls.length, 4, 'nothing to leave out: not sent again');
  assert.deepEqual(errs, []);
});

test('V2: any other failure of a body with timeSavedMode is not retried', async () => {
  const { client, calls } = make(N8nClientV2, () => ({ status: 500, text: 'request/body/settings must NOT have additional properties' }));
  await rejection(client.updateWorkflow('W1', mode('A', 'dynamic')));
  assert.equal(calls.length, 1);
});

// n8n 2.14 refuses both keys and reports one of them per answer.
for (const first of ['description', 'timeSavedMode']) {
  test(`V2: description and timeSavedMode both refused, ${first} reported first: three requests, then one`, async (t) => {
    const errs = stderr(t);
    const { client, calls } = make(N8nClientV2, (m, u, body) => {
      const asked = [refusesDescription, refusesMode()];
      if (first === 'timeSavedMode') asked.reverse();
      return asked.map((ask) => ask(m, u, body)).find((r) => r.status === 400) ?? { body: { id: 'W1' } };
    });
    await client.updateWorkflow('W1', mode('A', 'dynamic', { description: 'Text' }));
    assert.equal(calls.length, 3);
    await client.updateWorkflow('W2', mode('B', 'dynamic', { description: 'Text' }));
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[3][2], { name: 'B', settings: { executionOrder: 'v1' } });
    assert.equal(errs.filter((e) => e.includes('"A" was saved without its description')).length, 1);
    assert.equal(errs.filter((e) => e === WARNING('A')).length, 1);
    assert.equal(errs.length, 4);
  });
}
