import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createN8nClient } from '../src/n8n/index.ts';
import { N8nClientV3 } from '../src/n8n/v3.ts';
import { noClearAnswer } from '../src/engine/apply-run.ts';
import { registerSecret } from '../src/mask.ts';
import { setDebug } from '../src/debug.ts';

// n8n 2.47+ can limit its public API per key: 429, refused before anything is done.

const BASE = 'https://n8n.example.com';
type Call = { method: string; path: string; body?: string };
type Answer = { status: number; headers?: Record<string, string>; body?: unknown };

const limited = (headers: Record<string, string> = { 'Retry-After': '60' }, body: unknown = { message: 'Too many requests' }): Answer => ({ status: 429, headers, body });
const ok: Answer = { status: 200, body: { id: 'w1' } };

function server(answer: (c: Call, n: number) => Answer) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    const call = { method: init.method, path: new URL(url).pathname, body: init.body };
    calls.push(call);
    const a = answer(call, calls.length);
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status, headers: a.headers });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

// Refuses the first `times` requests, then answers.
const refusing = (times: number, how: Answer = limited()) => server((_c, n) => (n <= times ? how : ok));

const stderr = (t: TestContext): string[] => {
  const lines: string[] = [];
  t.mock.method(console, 'error', (line: string) => { lines.push(line); });
  return lines;
};

// A wait that only records how long it was asked for.
function recorded() {
  const waits: number[] = [];
  return { waits, wait: async (ms: number) => { waits.push(ms); } };
}

// A wait that lasts until the test ends it.
function held() {
  const waits: number[] = [];
  let end = () => {};
  const wait = (ms: number) => { waits.push(ms); return new Promise<void>((r) => { end = r; }); };
  return { waits, wait, end: () => end() };
}

const settle = () => new Promise<void>((r) => setImmediate(r));

const client = (fetchImpl: typeof fetch, opts: { wait?: (ms: number) => Promise<void>; now?: () => number }) =>
  createN8nClient('3', BASE, 'KEY', fetchImpl, undefined, opts);

test('one 429: it waits as long as n8n says, then sends the same request again', async (t) => {
  const lines = stderr(t);
  const { calls, fetchImpl } = refusing(1);
  const { waits, wait } = recorded();
  const result = await client(fetchImpl, { wait }).updateWorkflow('w1', { name: 'A' });
  assert.deepEqual(result, { id: 'w1' });
  assert.deepEqual(waits, [60000]);
  assert.deepEqual(calls[0], { method: 'PUT', path: '/api/v1/workflows/w1', body: '{"name":"A"}' });
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(calls.length, 2);
  assert.deepEqual(lines, ['  ⚠ n8n\'s rate limit is reached: waiting 60 s']);
});

test('requests refused at the same time share one wait and one line', async (t) => {
  const lines = stderr(t);
  const { calls, fetchImpl } = refusing(8);
  const { waits, wait, end } = held();
  const n8n = client(fetchImpl, { wait });
  const all = Promise.all(Array.from({ length: 8 }, (_, i) => n8n.getWorkflow(`w${i}`)));
  await settle();
  assert.equal(calls.length, 8, 'none is sent again while the wait runs');
  end();
  assert.equal((await all).length, 8);
  assert.equal(calls.length, 16);
  assert.deepEqual(waits, [60000]);
  assert.equal(lines.length, 1);
});

test('a request started while a wait is running is sent only after it', async (t) => {
  stderr(t);
  const { calls, fetchImpl } = refusing(1);
  const { waits, wait, end } = held();
  const n8n = client(fetchImpl, { wait });
  const first = n8n.getWorkflow('w1');
  await settle();
  const second = n8n.getWorkflow('w2');
  await settle();
  assert.equal(calls.length, 1);
  end();
  await Promise.all([first, second]);
  assert.equal(calls.length, 3);
  assert.equal(waits.length, 1);
});

for (const version of ['2', '3'] as const) {
  test(`n8n ${version}: a 6th 429 throws, and reads as a refusal: nothing was made`, async (t) => {
    const lines = stderr(t);
    const { calls, fetchImpl } = refusing(Infinity);
    const { waits, wait } = recorded();
    const n8n = createN8nClient(version, BASE, 'KEY', fetchImpl, undefined, { wait });
    const e = await n8n.createWorkflow({ name: 'A' }).then(() => assert.fail('must throw'), (err) => err);
    assert.equal(e.message, 'n8n POST /api/v1/workflows -> 429 {"message":"Too many requests"}. n8n\'s rate limit was still reached after 5 waits.');
    assert.equal(e.status, 429);
    assert.equal(e.unclear, undefined);
    assert.equal(noClearAnswer(e), false);
    assert.equal(calls.length, 6);
    assert.equal(waits.length, 5);
    assert.equal(lines.length, 5);
  });
}

test('the 5 waits are counted for each request on its own', async (t) => {
  stderr(t);
  const { fetchImpl } = server((_c, n) => (n % 6 === 0 ? ok : limited()));
  const { waits, wait } = recorded();
  const n8n = client(fetchImpl, { wait });
  await n8n.getWorkflow('w1');
  await n8n.getWorkflow('w2');
  assert.equal(waits.length, 10);
});

const NOW = Date.parse('2026-12-23T10:00:00Z');
const epoch = (secondsAhead: number) => String(NOW / 1000 + secondsAhead);

for (const [what, headers, ms] of [
  ['no headers: 10 s', {}, 10000],
  ['never more than 120 s', { 'Retry-After': '600' }, 120000],
  ['never less than 1 s', { 'Retry-After': '0' }, 1000],
  ['Retry-After as an HTTP date', { 'Retry-After': 'Wed, 23 Dec 2026 10:00:45 GMT' }, 45000],
  ['X-RateLimit-Reset without Retry-After', { 'X-RateLimit-Reset': epoch(30) }, 30000],
  ['Retry-After before X-RateLimit-Reset', { 'Retry-After': '5', 'X-RateLimit-Reset': epoch(30) }, 5000],
  ['a reset already past: 1 s', { 'X-RateLimit-Reset': epoch(-30) }, 1000],
  ['neither header readable: 10 s', { 'Retry-After': '-1', 'X-RateLimit-Reset': '30' }, 10000],
  ['a date that is none: 10 s', { 'Retry-After': 'soon' }, 10000],
] as [string, Record<string, string>, number][]) {
  test(`how long to wait: ${what}`, async (t) => {
    const lines = stderr(t);
    const { waits, wait } = recorded();
    await client(refusing(1, limited(headers)).fetchImpl, { wait, now: () => NOW }).getWorkflow('w1');
    assert.deepEqual(waits, [ms]);
    assert.deepEqual(lines, [`  ⚠ n8n's rate limit is reached: waiting ${ms / 1000} s`]);
  });
}

test('without an injected wait, it sleeps on a timer', async (t) => {
  stderr(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls, fetchImpl } = refusing(1);
  const pending = new N8nClientV3(BASE, 'KEY', fetchImpl).getWorkflow('w1');
  await settle();
  t.mock.timers.tick(59999);
  await settle();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(await pending, { id: 'w1' });
});

test('a 429 body is masked in the error and in --debug, which shows every refused try', async (t) => {
  const lines = stderr(t);
  registerSecret('rate-limit-s3cret');
  const { fetchImpl } = refusing(Infinity, limited({}, { message: 'slow down, rate-limit-s3cret' }));
  setDebug(true);
  t.after(() => setDebug(false));
  await assert.rejects(client(fetchImpl, recorded()).getWorkflow('w1'), (e: any) => {
    assert.match(e.message, /429 .*slow down, \*\*\*/);
    assert.ok(!e.message.includes('s3cret') && !String(e.stack).includes('s3cret'), e.message);
    return true;
  });
  assert.equal(lines.filter((l) => l.includes('← 429')).length, 6);
  assert.ok(!lines.join('\n').includes('s3cret'));
});
