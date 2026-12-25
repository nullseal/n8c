import { test } from 'node:test';
import assert from 'node:assert/strict';
import { N8nClient, rawMessage } from '../src/n8n/client.ts';
import { checkN8nVersion } from '../src/n8n/index.ts';
import { registerSecret, maskSecrets } from '../src/mask.ts';
import { setDebug } from '../src/debug.ts';
import { inspect } from 'node:util';
import { noDefinition } from './helpers/no-definition.ts';

// A client that sees no API definition, so the tests count and answer only its requests.
class TestClient extends N8nClient {
  constructor(baseUrl: string, apiKey: string, fetchImpl: any = fetch, projectId?: string) {
    super(baseUrl, apiKey, noDefinition((url, init) => fetchImpl(url, init)), projectId, { wait: async () => {} });
  }
}

type Call = [string, string, any];
function make(responder: (url: string) => any, projectId?: string, baseUrl = 'https://n8n.test') {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: any) => {
    calls.push([init.method, url, init.body === undefined ? undefined : JSON.parse(init.body)]);
    const r = responder(url);
    return { ok: r.ok ?? true, status: r.status ?? 200, text: async () => r.text ?? '', json: async () => r.body ?? {} } as any;
  };
  return { calls, client: new TestClient(baseUrl, 'KEY', fetchImpl as any, projectId) };
}

test('sends api key header and trims trailing slash of baseUrl', async () => {
  let headers: any;
  const fetchImpl = async (_u: string, init: any) => { headers = init.headers; return { ok: true, status: 200, json: async () => ({ data: [] }) } as any; };
  const c = new TestClient('https://n8n.test/', 'KEY', fetchImpl as any);
  const urls: string[] = [];
  const f2 = async (u: string) => { urls.push(u); return { ok: true, status: 200, json: async () => ({ data: [] }) } as any; };
  await c.listWorkflows();
  assert.equal(headers['X-N8N-API-KEY'], 'KEY');
  await new TestClient('https://n8n.test/', 'K', f2 as any).listWorkflows();
  assert.equal(urls[0], 'https://n8n.test/api/v1/workflows');
});

test('failed request throws with message and err.status', async () => {
  const { client } = make(() => ({ ok: false, status: 403, text: 'nope' }));
  await assert.rejects(() => client.updateWorkflow('1', {}), (e: any) => {
    assert.equal(e.message, 'n8n PUT /api/v1/workflows/1 -> 403 nope');
    assert.equal(e.status, 403);
    return true;
  });
});

test('listWorkflows paginates via nextCursor', async () => {
  const { client, calls } = make((url) => url.includes('cursor=') ? { body: { data: [{ id: '2' }] } } : { body: { data: [{ id: '1' }], nextCursor: 'C 1' } });
  const wfs = await client.listWorkflows();
  assert.deepEqual(wfs.map((w) => w.id), ['1', '2']);
  assert.equal(calls[1][1], 'https://n8n.test/api/v1/workflows?cursor=C%201');
});

test('pagination uses & when projectId query present; non-array data tolerated', async () => {
  const { client, calls } = make((url) => url.includes('cursor=') ? { body: {} } : { body: { data: [{ id: '1' }], nextCursor: 'C1' } }, 'P/1');
  const wfs = await client.listWorkflows();
  assert.equal(wfs.length, 1);
  assert.equal(calls[0][1], 'https://n8n.test/api/v1/workflows?projectId=P%2F1');
  assert.equal(calls[1][1], 'https://n8n.test/api/v1/workflows?projectId=P%2F1&cursor=C1');
});

// n8n's workflow list never includes `description` (live at 3.3.0); only GET /workflows/{id} does, as null when the workflow has none.
test('listWorkflows({ descriptions: true }) fills in description from GET /workflows/{id}, only for rows without it', async () => {
  const { client, calls } = make((url) => {
    if (url.endsWith('/api/v1/workflows')) return { body: { data: [{ id: 'a' }, { id: 'b', description: 'listed' }, { id: 'c' }] } };
    const id = url.split('/').pop();
    return { body: { id, description: id === 'a' ? 'from GET' : null } };
  });
  const wfs = await client.listWorkflows({ descriptions: true });
  assert.deepEqual(wfs, [{ id: 'a', description: 'from GET' }, { id: 'b', description: 'listed' }, { id: 'c', description: null }]);
  assert.deepEqual(calls.slice(1).map((c) => `${c[0]} ${c[1]}`).sort(), ['GET https://n8n.test/api/v1/workflows/a', 'GET https://n8n.test/api/v1/workflows/c']);
});

test('listWorkflows() without the option makes no per-workflow GET', async () => {
  const { client, calls } = make(() => ({ body: { data: [{ id: 'a' }, { id: 'b' }] } }));
  assert.deepEqual(await client.listWorkflows(), [{ id: 'a' }, { id: 'b' }]);
  assert.equal(calls.length, 1);
});

test('listWorkflows({ descriptions: true }) keeps a row as listed when its GET 404s (deleted since the list)', async () => {
  const { client } = make((url) => (url.endsWith('/workflows') ? { body: { data: [{ id: 'a' }, { id: 'gone' }] } }
    : url.endsWith('/gone') ? { ok: false, status: 404, text: 'Not Found' } : { body: { description: 'x' } }));
  assert.deepEqual(await client.listWorkflows({ descriptions: true }), [{ id: 'a', description: 'x' }, { id: 'gone' }]);
});

test('listWorkflows({ descriptions: true }) rejects when a GET fails with anything but 404', async () => {
  const { client } = make((url) => (url.endsWith('/workflows') ? { body: { data: [{ id: 'a' }] } } : { ok: false, status: 500, text: 'boom' }));
  await assert.rejects(() => client.listWorkflows({ descriptions: true }), (e: any) => e.status === 500 && /GET \/api\/v1\/workflows\/a -> 500 boom/.test(e.message));
});

test('listWorkflows({ descriptions: true }) runs at most 8 GETs at once and fetches every row', async () => {
  let inFlight = 0; let peak = 0; const fetched: string[] = [];
  const fetchImpl = async (url: string) => {
    if (url.endsWith('/workflows')) return { ok: true, status: 200, json: async () => ({ data: Array.from({ length: 20 }, (_, i) => ({ id: String(i) })) }) } as any;
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--; fetched.push(url.split('/').pop()!);
    return { ok: true, status: 200, json: async () => ({ description: null }) } as any;
  };
  const wfs = await new TestClient('https://n8n.test', 'K', fetchImpl as any).listWorkflows({ descriptions: true });
  assert.equal(wfs.length, 20);
  assert.equal(fetched.length, 20);
  assert.equal(peak, 8);
});

test('empty projectId is treated as unset', async () => {
  const { client, calls } = make(() => ({ body: { data: [] } }), '');
  await client.listWorkflows();
  assert.equal(calls[0][1], 'https://n8n.test/api/v1/workflows');
});

test('reqAll tolerates a null page', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => null }) as any;
  assert.deepEqual(await new TestClient('https://n8n.test', 'K', fetchImpl as any).listWorkflows(), []);
});

test('workflow verbs and paths', async () => {
  const { client, calls } = make(() => ({ body: { id: 'X' } }));
  await client.createWorkflow({ name: 'w' });
  await client.updateWorkflow('1', { a: 1 });
  await client.deleteWorkflow('1');
  await client.activateWorkflow('1');
  await client.deactivateWorkflow('1');
  await client.archiveWorkflow('1');
  const b = 'https://n8n.test/api/v1/workflows';
  assert.deepEqual(calls, [
    ['POST', b, { name: 'w' }],
    ['PUT', `${b}/1`, { a: 1 }],
    ['DELETE', `${b}/1`, undefined],
    ['POST', `${b}/1/publish`, undefined],
    ['POST', `${b}/1/unpublish`, undefined],
    ['POST', `${b}/1/archive`, undefined],
  ]);
});

test('a 204 No Content reply resolves to undefined instead of failing to parse an empty body', async () => {
  // A real fetch Response rejects .json() on that, so req() must not call it.
  const fetchImpl = async () => new Response(null, { status: 204 });
  const client = new TestClient('https://n8n.test', 'K', fetchImpl as any);
  assert.equal(await client.deleteWorkflow('1'), undefined);
});

test('credential verbs and paths', async () => {
  const { client, calls } = make(() => ({ body: { data: [] } }));
  await client.createCredential({ name: 'C' });
  await client.listCredentials();
  await client.getCredentialSchema('a/b');
  await client.updateCredential('9', { name: 'D' });
  await client.deleteCredential('9');
  const b = 'https://n8n.test/api/v1/credentials';
  assert.deepEqual(calls, [
    ['POST', b, { name: 'C' }],
    ['GET', b, undefined],
    ['GET', `${b}/schema/a%2Fb`, undefined],
    ['PATCH', `${b}/9`, { name: 'D' }],
    ['DELETE', `${b}/9`, undefined],
  ]);
});

// --- secrets in n8n's answers ------------------------------------------------------
// n8n repeats what it was sent in some error messages. Each test uses values of its own:
// the secret registry is process-wide.

// A fake n8n that rejects every call with a 400 repeating the request body.
function echoing() {
  const fetchImpl = async (_u: string, init: any) => ({
    ok: false, status: 400, text: async () => JSON.stringify({ message: `request/body is invalid: ${init.body}` }),
  }) as any;
  return fetchImpl as any;
}

function captureDebug(): { lines: string[]; stop: () => void } {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
  setDebug(true);
  return { lines, stop: () => { console.error = orig; setDebug(false); } };
}

test('a credential create that n8n rejects with the secret in its answer shows it neither in the error nor in --debug', async () => {
  const secret = 'base-create-s3cr3t"x';
  const client = new TestClient('https://n8n.example.com', 'KEY', echoing());
  const dbg = captureDebug();
  let message = '';
  try {
    await client.createCredential({ name: 'Qdrant', type: 'httpHeaderAuth', data: { name: 'Authorization', value: secret } })
      .catch((e: any) => { message = e.message; e.status === 400 || assert.fail('status kept'); });
  } finally { dbg.stop(); }
  assert.match(message, /n8n POST \/api\/v1\/credentials -> 400/);
  assert.match(message, /\*\*\*/, 'the echoed value is masked');
  assert.ok(!message.includes('s3cr3t'), message);
  assert.ok(dbg.lines.length > 0, 'debug printed something');
  for (const l of dbg.lines) assert.ok(!l.includes('s3cr3t'), l);
});

test('a credential update registers its data the moment it is sent', async () => {
  const client = new TestClient('https://n8n.example.com', 'KEY', echoing());
  await assert.rejects(client.updateCredential('7', { data: { password: 'base-update-pass', nested: ['base-update-list'] } }), (e: any) => {
    assert.ok(!e.message.includes('base-update'), e.message);
    return true;
  });
  assert.equal(maskSecrets('base-update-pass base-update-list'), '*** ***');
});

test('a workflow body is not registered: its names and parameters stay readable in errors', async () => {
  const client = new TestClient('https://n8n.example.com', 'KEY', echoing());
  await assert.rejects(client.createWorkflow({ name: 'base-visible-workflow', nodes: [], connections: {}, settings: {} }), /base-visible-workflow/);
});

test('an error from fetch itself is masked in place, keeping its class', async () => {
  registerSecret('base-fetch-pass');
  const fetchImpl = async () => { throw new TypeError('Request cannot be constructed from a URL that includes credentials: https://u:base-fetch-pass@n8n.example.com/api/v1/workflows'); };
  const client = new TestClient('https://u:base-fetch-pass@n8n.example.com', 'KEY', fetchImpl as any);
  await assert.rejects(client.listWorkflows(), (e: any) => {
    assert.ok(e instanceof TypeError);
    assert.equal(e.message, 'Request cannot be constructed from a URL that includes credentials: https://u:***@n8n.example.com/api/v1/workflows');
    assert.ok(!String(e.stack).includes('base-fetch-pass'), 'the stack repeats the message');
    return true;
  });
});

test('something thrown that is not an Error becomes a masked Error', async () => {
  registerSecret('base-thrown-string');
  const fetchImpl = async () => { throw 'gave up on base-thrown-string'; }; // eslint-disable-line no-throw-literal
  const client = new TestClient('https://n8n.example.com', 'KEY', fetchImpl as any);
  await assert.rejects(client.listWorkflows(), (e: any) => e instanceof Error && e.message === 'gave up on ***');
});

test('a success answer that is not JSON gets n8c\'s own message, which quotes none of it', async () => {
  registerSecret('bjs1x');
  const fetchImpl = async () => new Response('bjs1x', { status: 200 });
  const client = new TestClient('https://n8n.example.com', 'KEY', fetchImpl as any);
  await assert.rejects(client.listWorkflows(), (e: any) => {
    assert.equal(e.message, 'n8n GET /api/v1/workflows answered 200 with something that isn\'t JSON');
    return true;
  });
});

test('a body that fails to arrive is not reported as "not JSON"', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => { throw new TypeError('terminated'); } });
  const client = new TestClient('https://n8n.example.com', 'KEY', fetchImpl as any);
  await assert.rejects(client.listWorkflows(), (e: any) => e instanceof TypeError && e.message === 'terminated');
});

// A fetch timeout is a DOMException, whose message cannot be assigned: the error that
// comes out must still say what it was, so a caller can recognise a timeout.
test('a fetch timeout arrives as an error named TimeoutError, not as an unrelated TypeError', async () => {
  const fetchImpl = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  const client = new TestClient('https://n8n.example.com', 'KEY', fetchImpl as any);
  await assert.rejects(client.listWorkflows(), (e: any) => {
    assert.equal(e.name, 'TimeoutError');
    assert.equal(e.message, 'The operation was aborted due to timeout');
    assert.equal(e.code, 23, 'the DOMException code is kept');
    return true;
  });
});

test('an error with a read-only message keeps its name and status, and its text is masked', async () => {
  registerSecret('base-readonly-secret');
  class ReadOnly extends Error {
    status = 504;
    constructor() { super(); this.name = 'GatewayError'; }
    get message() { return 'gateway gave up on base-readonly-secret'; }
  }
  const fetchImpl = async () => { throw new ReadOnly(); };
  const client = new TestClient('https://n8n.example.com', 'KEY', fetchImpl as any);
  const e = await client.listWorkflows().catch((err) => err);
  assert.equal(e.name, 'GatewayError');
  assert.equal(e.status, 504);
  assert.equal(e.message, 'gateway gave up on ***');
  assert.equal(rawMessage(e), 'gateway gave up on base-readonly-secret');
});

// fetch keeps the address it could not parse in its cause's `input`, out of reach of
// the masking of message and stack, and Node prints a cause with the error.
test('an N8N_BASE that fetch cannot parse appears nowhere in the error, its cause included', async () => {
  const base = 'https://admin:base-cause-pw7@n8n example.com';
  registerSecret(base);
  registerSecret('base-cause-pw7');
  const client = new TestClient(base, 'KEY'); // the real fetch: it fails on parsing, before any connection
  await assert.rejects(client.createWorkflow({}), (e: any) => {
    const shown = inspect(e, { depth: 10 });
    assert.ok(!shown.includes('base-cause-pw7') && !shown.includes('n8n example'), shown);
    assert.equal(e.cause.code, 'ERR_INVALID_URL', 'what went wrong is kept');
    assert.equal(e.cause.input, undefined);
    return true;
  });
});

test('a cause is masked at every level, keeping its name and code and nothing else', async () => {
  registerSecret('base-cause-secret-3');
  const inner = Object.assign(new Error('getaddrinfo ENOTFOUND for base-cause-secret-3'), { code: 'ENOTFOUND', hostname: 'base-cause-secret-3' });
  const outer = Object.assign(new TypeError('connect failed', { cause: inner }), { code: 'UND_ERR_CONNECT', address: 'base-cause-secret-3' });
  const fetchImpl = async () => { throw new TypeError('fetch failed', { cause: outer }); };
  const client = new TestClient('https://n8n.example.com', 'KEY', fetchImpl as any);
  const e = await client.createWorkflow({}).catch((err) => err);
  assert.ok(!inspect(e, { depth: 10 }).includes('base-cause-secret-3'));
  assert.equal(e.cause.name, 'TypeError');
  assert.equal(e.cause.code, 'UND_ERR_CONNECT');
  assert.equal(e.cause.cause.code, 'ENOTFOUND');
  assert.equal(e.cause.cause.message, 'getaddrinfo ENOTFOUND for ***');
  assert.equal(e.cause.cause.hostname, undefined);
});

test('a cause that is not an error is masked as text', async () => {
  registerSecret('base-cause-text-4');
  const fetchImpl = async () => { throw new Error('fetch failed', { cause: 'no route to base-cause-text-4' }); };
  const client = new TestClient('https://n8n.example.com', 'KEY', fetchImpl as any);
  const e = await client.createWorkflow({}).catch((err) => err);
  assert.equal(e.cause, 'no route to ***');
});

test('an error with a read-only message keeps a masked cause too', async () => {
  registerSecret('base-cause-ro-5');
  class ReadOnly extends Error {
    constructor() { super('', { cause: Object.assign(new Error('to base-cause-ro-5'), { input: 'base-cause-ro-5' }) }); }
    get message() { return 'gave up'; }
  }
  const fetchImpl = async () => { throw new ReadOnly(); };
  const e = await new TestClient('https://n8n.example.com', 'KEY', fetchImpl as any).createWorkflow({}).catch((err) => err);
  assert.equal(e.cause.message, 'to ***');
  assert.ok(!inspect(e, { depth: 10 }).includes('base-cause-ro-5'));
});

test('a cause that throws when read is dropped, not passed on', async () => {
  const cause = { get message(): string { throw new Error('unreadable'); } };
  const fetchImpl = async () => { throw new Error('fetch failed', { cause }); };
  const e = await new TestClient('https://n8n.example.com', 'KEY', fetchImpl as any).createWorkflow({}).catch((err) => err);
  assert.equal(e.message, 'fetch failed');
  assert.equal(e.cause, undefined);
});

test('a cause that is a plain object or number is passed on without anything but its code', async () => {
  for (const [cause, check] of [
    [{ code: 'EPLAIN', input: 'base-plain-6' }, (c: any) => { assert.equal(c.code, 'EPLAIN'); assert.equal(c.name, 'Error'); assert.equal(c.input, undefined); }],
    [42, (c: any) => assert.equal(c, 42)],
  ] as const) {
    const fetchImpl = async () => { throw new Error('fetch failed', { cause }); };
    const e = await new TestClient('https://n8n.example.com', 'KEY', fetchImpl as any).createWorkflow({}).catch((err) => err);
    check(e.cause);
  }
});

// ---- publicationStatus

test('publicationStatus: an n8n without the endpoint is asked once, and a missing workflow is an error of its own', async () => {
  for (const answer of [{ status: 404, text: '{"message":"Version not found"}' }, { status: 405, text: '{"message":"GET method not allowed"}' }]) {
    const { client, calls } = make(() => ({ ok: false, ...answer }));
    assert.equal(await client.publicationStatus('1'), undefined);
    assert.equal(await client.publicationStatus('2'), undefined);
    assert.deepEqual(calls, [['GET', 'https://n8n.test/api/v1/workflows/1/publication-status', undefined]]);
  }
  let answer: any = { ok: false, status: 404, text: '{"message":"Workflow with ID \\"1\\" does not exist"}' };
  const { client } = make(() => answer);
  await assert.rejects(client.publicationStatus('1'), (e: any) => e.status === 404 && /does not exist/.test(e.message));
  answer = { ok: false, status: 500, text: 'boom' };
  await assert.rejects(client.publicationStatus('1'), (e: any) => e.status === 500);
  answer = { body: { status: 'published' } };
  assert.deepEqual(await client.publicationStatus('1'), { status: 'published' });
});

// ---- what the client does with n8n's answers

type Reply = { status?: number; body?: unknown; text?: string };
const API = 'https://n8n.test';
const B = `${API}/api/v1/workflows`;

// A fake fetch that records [method, url, parsed body] and answers with a REAL Response.
function answering(responder: (method: string, url: string, body?: any) => Reply = () => ({ body: { id: 'NEW' } }), projectId?: string) {
  const calls: Call[] = [];
  const client = new TestClient(API, 'KEY', async (url: string, init: any) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push([init.method, url, body]);
    const r = responder(init.method, url, body);
    return new Response(r.text ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }, projectId);
  return { calls, client };
}

// A client whose req() throws `err`: lets a test prove updateWorkflow passes on
// that SAME object (identity, not a look-alike copy).
function throwing(err: unknown): N8nClient {
  class Throwing extends N8nClient { protected async req(): Promise<any> { throw err; } }
  return new Throwing('https://n8n.test', 'KEY');
}
// Shaped like the error req() throws for a failed PUT.
const n8nError = (status: number, body: string) => Object.assign(new Error(`n8n PUT /api/v1/workflows/W1 -> ${status} ${body}`), { status });
const rejection = (p: Promise<unknown>): Promise<any> => p.then(() => assert.fail('expected a rejection'), (e) => e);
const GUIDANCE = /Grant it and re-run `n8c apply` on the SAME saved plan — a fresh `n8c plan` compares against n8n's saved draft and will show no change — or, to deploy without publishing, unpublish the workflow in n8n first AND set `active: false` in its file, then run `n8c pull` to record the version n8n already saved\./;

test(`update 403 whose body names workflow:activate -> DRAFT error with recovery guidance`, async () => {
  const body = '{"message":"API key lacks workflow:activate"}';
  const { client } = answering(() => ({ status: 403, text: body }));
  const e = await rejection(client.updateWorkflow('W1', {}));
  assert.match(e.message, /^n8n saved the new version of workflow W1 as a DRAFT and refused to publish it because the API key lacks the workflow:activate \/ workflow:publish permission\. /);
  assert.match(e.message, GUIDANCE);
  assert.ok(e.message.endsWith(`(n8n PUT /api/v1/workflows/W1 -> 403 ${body})`), 'original error text appended');
  assert.equal(e.status, 403);
  assert.equal(e.cause.message, `n8n PUT /api/v1/workflows/W1 -> 403 ${body}`);
});

test(`update 403 whose body names workflow:publish -> DRAFT error keeping .status, .cause = the original`, async () => {
  const original = n8nError(403, '{"message":"missing scope workflow:publish"}');
  const e = await rejection(throwing(original).updateWorkflow('W1', {}));
  assert.match(e.message, /as a DRAFT/);
  assert.match(e.message, GUIDANCE);
  assert.equal(e.status, 403);
  assert.equal(e.cause, original);
});

test(`a 403 that does not name the publish permission is rethrown as the same object`, async () => {
  // e.g. the key lacks workflow:update: n8n saved nothing, so there is no draft to claim.
  const original = n8nError(403, '{"message":"Forbidden"}');
  assert.equal(await rejection(throwing(original).updateWorkflow('W1', {})), original);
});

test(`a non-403 update error is rethrown as the same object`, async () => {
  const original = n8nError(400, 'bad');
  assert.equal(await rejection(throwing(original).updateWorkflow('W1', {})), original);
});

test(`update success returns the response`, async () => {
  const { client, calls } = answering(() => ({ body: { id: 'W1' } }));
  assert.deepEqual(await client.updateWorkflow('W1', { a: 1 }), { id: 'W1' });
  assert.deepEqual(calls, [['PUT', `${B}/W1`, { a: 1 }]]);
});

test(`listWorkflows maps activeVersionId null/value/absent -> active false/true/raw`, async () => {
  const { client } = answering(() => ({ body: { data: [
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

test(`listWorkflows({ descriptions: true }) fills in descriptions and still maps active`, async () => {
  const { client, calls } = answering((m, u) => (u.endsWith('/workflows') ? { body: { data: [{ id: 'a', activeVersionId: 'v1' }] } } : { body: { description: 'from GET' } }));
  assert.deepEqual(await client.listWorkflows({ descriptions: true }), [{ id: 'a', activeVersionId: 'v1', description: 'from GET', active: true }]);
  assert.deepEqual(calls.map((c) => `${c[0]} ${c[1]}`), [`GET ${B}`, `GET ${B}/a`]);
});

const kinds = [
  { kind: 'workflow', path: '/api/v1/workflows', create: (c: N8nClient, made?: any) => c.createWorkflow({ name: 'X' }, made) },
  { kind: 'credential', path: '/api/v1/credentials', create: (c: N8nClient, made?: any) => c.createCredential({ name: 'X' }, made) },
];

for (const { kind, path, create } of kinds) {
  test(`create ${kind} puts projectId in the body, and sends the body unchanged without one`, async () => {
    const inProject = answering(undefined, 'PROJ1');
    assert.deepEqual(await create(inProject.client), { id: 'NEW' });
    assert.deepEqual(inProject.calls, [['POST', API + path, { name: 'X', projectId: 'PROJ1' }]]);
    const without = answering();
    await create(without.client);
    assert.deepEqual(without.calls, [['POST', API + path, { name: 'X' }]]);
  });

  test(`create ${kind} hands over the new item, and not at all when it got no id`, async () => {
    const seen: string[] = [];
    const keep = async (made: any) => { seen.push(made.id); };
    await create(answering().client, keep);
    assert.deepEqual(await create(answering(() => ({ body: {} })).client, keep), {}, 'returned as it is');
    assert.deepEqual(seen, ['NEW']);
  });

  // A create whose answer does not say whether n8n made the item: `unclear`.
  test(`create ${kind}: a lost connection, a timeout, a 408, a 5xx and an answer that is not JSON are unclear; any other refusal is clear`, async (t) => {
    t.mock.method(console, 'error', () => {}); // the 429 is sent again first, with a line for each wait
    const failing = (thrown: unknown) => new TestClient(API, 'KEY', async () => { throw thrown; });
    assert.equal((await rejection(create(failing(new TypeError('fetch failed'))))).unclear, true);
    const timeout = await rejection(create(failing(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))));
    assert.deepEqual([timeout.name, timeout.unclear], ['TimeoutError', true]);
    for (const [reply, unclear] of [
      [{ status: 500 }, true], [{ status: 503 }, true], [{ status: 408 }, true], [{ text: '<html>' }, true],
      [{ status: 400 }, undefined], [{ status: 401 }, undefined], [{ status: 429 }, undefined],
    ] as [Reply, boolean | undefined][]) {
      assert.equal((await rejection(create(answering(() => reply).client))).unclear, unclear, JSON.stringify(reply));
    }
  });
}

test('archiveWorkflow sends one POST, and passes on what n8n refuses', async () => {
  const { client, calls } = answering();
  await client.archiveWorkflow('W1');
  assert.deepEqual(calls, [['POST', `${B}/W1/archive`, undefined]]);
  for (const status of [404, 405, 409, 500]) {
    const refused = answering(() => ({ status }));
    assert.equal((await rejection(refused.client.archiveWorkflow('W1'))).status, status);
    assert.equal(refused.calls.length, 1, 'nothing is deleted instead');
  }
});

test('n8nVersion: "2" and "3", as text or number, and none are taken; anything else is an error that says they mean the same', () => {
  for (const v of [undefined, null, '2', 2, '3', 3]) checkN8nVersion(v);
  for (const bad of ['1', 'x', 4, '2.49']) assert.throws(() => checkN8nVersion(bad), { message: `unsupported n8nVersion "${bad}" — write "2" or "3", which mean the same: n8c supports n8n 2.49 and later, and 3.x` });
});
