import { test } from 'node:test';
import assert from 'node:assert/strict';
import { N8nClientBase, rawMessage } from '../src/n8n/base.ts';
import { N8nClientV2 } from '../src/n8n/v2.ts';
import { N8nClientV3 } from '../src/n8n/v3.ts';
import { registerSecret, maskSecrets } from '../src/mask.ts';
import { setDebug } from '../src/debug.ts';
import { inspect } from 'node:util';

class TestClient extends N8nClientBase {
  async createWorkflow(body: unknown): Promise<{ id: string }> { return this.req('POST', '/api/v1/workflows', body); }
  async createCredential(body: unknown): Promise<{ id: string }> { return this.req('POST', '/api/v1/credentials', body); }
  async activateWorkflow(id: string): Promise<any> { return this.req('POST', `/api/v1/workflows/${id}/activate`); }
  async deactivateWorkflow(id: string): Promise<any> { return this.req('POST', `/api/v1/workflows/${id}/deactivate`); }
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

// n8n's workflow list never includes `description` (live at 2.14.2, 2.48.6 and
// 3.3.0); only GET /workflows/{id} does, as null when the workflow has none.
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
  await client.transferWorkflow('1', 'DEST');
  const b = 'https://n8n.test/api/v1/workflows';
  assert.deepEqual(calls, [
    ['POST', b, { name: 'w' }],
    ['PUT', `${b}/1`, { a: 1 }],
    ['DELETE', `${b}/1`, undefined],
    ['POST', `${b}/1/activate`, undefined],
    ['POST', `${b}/1/deactivate`, undefined],
    ['POST', `${b}/1/archive`, undefined],
    ['PUT', `${b}/1/transfer`, { destinationProjectId: 'DEST' }],
  ]);
});

test('a 204 No Content reply resolves to undefined instead of failing to parse an empty body', async () => {
  // n8n answers PUT /workflows/{id}/transfer with 204 and no body. A real fetch
  // Response rejects .json() on that, so req() must not call it.
  const fetchImpl = async () => new Response(null, { status: 204 });
  const client = new TestClient('https://n8n.test', 'K', fetchImpl as any);
  assert.equal(await client.transferWorkflow('1', 'DEST'), undefined);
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

test('transferCredential PUTs destinationProjectId and resolves on 204', async () => {
  const fetchImpl = async () => new Response(null, { status: 204 });
  const calls: any[] = [];
  const client = new TestClient('https://n8n.test', 'K', (async (u: string, init: any) => { calls.push([init.method, u, JSON.parse(init.body)]); return fetchImpl(); }) as any);
  assert.equal(await client.transferCredential('9', 'DEST'), undefined);
  assert.deepEqual(calls, [['PUT', 'https://n8n.test/api/v1/credentials/9/transfer', { destinationProjectId: 'DEST' }]]);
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

for (const [label, Client] of [['v2', N8nClientV2], ['v3', N8nClientV3]] as const) {
  test(`${label}: a credential create that n8n rejects with the secret in its answer shows it neither in the error nor in --debug`, async () => {
    const secret = `base-create-${label}-s3cr3t"x`;
    const client = new Client('https://n8n.example.com', 'KEY', echoing());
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
}

test('a credential update registers its data the moment it is sent', async () => {
  const client = new N8nClientV3('https://n8n.example.com', 'KEY', echoing());
  await assert.rejects(client.updateCredential('7', { data: { password: 'base-update-pass', nested: ['base-update-list'] } }), (e: any) => {
    assert.ok(!e.message.includes('base-update'), e.message);
    return true;
  });
  assert.equal(maskSecrets('base-update-pass base-update-list'), '*** ***');
});

test('a workflow body is not registered: its names and parameters stay readable in errors', async () => {
  const client = new N8nClientV3('https://n8n.example.com', 'KEY', echoing());
  await assert.rejects(client.createWorkflow({ name: 'base-visible-workflow', nodes: [], connections: {}, settings: {} }), /base-visible-workflow/);
});

test('an error from fetch itself is masked in place, keeping its class', async () => {
  registerSecret('base-fetch-pass');
  const fetchImpl = async () => { throw new TypeError('Request cannot be constructed from a URL that includes credentials: https://u:base-fetch-pass@n8n.example.com/api/v1/workflows'); };
  const client = new N8nClientV3('https://u:base-fetch-pass@n8n.example.com', 'KEY', fetchImpl as any);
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
  const client = new N8nClientV3('https://n8n.example.com', 'KEY', fetchImpl as any);
  await assert.rejects(client.listWorkflows(), (e: any) => e instanceof Error && e.message === 'gave up on ***');
});

test('a success answer that is not JSON gets n8c\'s own message, which quotes none of it', async () => {
  registerSecret('bjs1x');
  const fetchImpl = async () => new Response('bjs1x', { status: 200 });
  const client = new N8nClientV3('https://n8n.example.com', 'KEY', fetchImpl as any);
  await assert.rejects(client.listWorkflows(), (e: any) => {
    assert.equal(e.message, 'n8n GET /api/v1/workflows answered 200 with something that isn\'t JSON');
    return true;
  });
});

test('a body that fails to arrive is not reported as "not JSON"', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => { throw new TypeError('terminated'); } });
  const client = new N8nClientV3('https://n8n.example.com', 'KEY', fetchImpl as any);
  await assert.rejects(client.listWorkflows(), (e: any) => e instanceof TypeError && e.message === 'terminated');
});

// A fetch timeout is a DOMException, whose message cannot be assigned: the error that
// comes out must still say what it was, so a caller can recognise a timeout.
test('a fetch timeout arrives as an error named TimeoutError, not as an unrelated TypeError', async () => {
  const fetchImpl = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  const client = new N8nClientV3('https://n8n.example.com', 'KEY', fetchImpl as any);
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
  const client = new N8nClientV3('https://n8n.example.com', 'KEY', fetchImpl as any);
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

// ---- publicationStatus and serverVersion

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

// A client whose n8n answers openapi.yml in these pieces; `read` counts those taken.
function spec(pieces: string[], status = 200) {
  const seen = { url: '', init: undefined as any, read: 0 };
  const body = new ReadableStream({
    pull(c) { if (seen.read < pieces.length) c.enqueue(new TextEncoder().encode(pieces[seen.read++])); else c.close(); },
  }, { highWaterMark: 0 });
  const client = new TestClient('https://n8n.test', 'KEY', (async (url: string, init: any) => { Object.assign(seen, { url, init }); return new Response(body, { status }); }) as any);
  return { client, seen };
}

test('serverVersion reads the version n8n states, and no more of the file than that takes', async () => {
  const { client, seen } = spec(['openapi: 3.0.0\ninfo:\n  title: n8n\n  x-n8n-ver', 'sion: 2.5', '0.18\n  license:\n', 'paths:\n', 'more']);
  assert.equal(await client.serverVersion(), '2.50.18');
  assert.equal(seen.url, 'https://n8n.test/api/v1/openapi.yml');
  assert.equal(seen.init.headers?.['X-N8N-API-KEY'], undefined, 'n8n serves it without a key');
  assert.equal(seen.read, 3);
  assert.equal(await spec(["info:\n  x-n8n-version: '3.3.0-rc.1'\r\n"]).client.serverVersion(), '3.3.0-rc.1');
  assert.equal(await spec(['info:\n  x-n8n-version: 3.8.0']).client.serverVersion(), '3.8.0', 'the last line of the file');
});

test('serverVersion is undefined when n8n does not state it, and when it cannot be read', async () => {
  const none = spec(['openapi: 3.0.0\ninfo:\n  title: n8n\n', 'paths:\n  x-n8n-version: 1.0.0\n', 'more']);
  assert.equal(await none.client.serverVersion(), undefined);
  assert.equal(none.seen.read, 2, 'nothing after paths: is read');
  assert.equal(await spec(['<html><body>Sign in</body></html>']).client.serverVersion(), undefined);
  assert.equal(await spec([]).client.serverVersion(), undefined);
  assert.equal(await spec(['info:\n  x-n8n-version: 3.8.0\n'], 503).client.serverVersion(), undefined);
  const drops = new TestClient('https://n8n.test', 'KEY', (async () => { throw new TypeError('fetch failed'); }) as any);
  assert.equal(await drops.serverVersion(), undefined);
  const empty = new TestClient('https://n8n.test', 'KEY', (async () => new Response(null)) as any);
  assert.equal(await empty.serverVersion(), undefined);
});
