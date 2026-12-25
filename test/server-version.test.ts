import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { N8nClient } from '../src/n8n/client.ts';
import { workspace, node, type Workspace } from './helpers/workspace.ts';

// n8c supports n8n 2.49 and later. It reads the version n8n states in its API definition
// once, before its first request, and refuses an older n8n.

const REFUSED = 'n8n at def.example.com is older than 2.49 (it states no version in its API definition, which n8n does from 2.49.0 on): n8c supports n8n 2.49 and later. Upgrade n8n, or use n8c 0.10.0, the last version for older n8n.';
const HTML = '<!DOCTYPE html>\n<html lang="en"><head><title>n8n.io</title></head><body></body></html>\n';
const definition = (version?: string) => `openapi: 3.0.0\ninfo:\n  title: n8n Public API\n  version: 1.1.1\n${version ? `  x-n8n-version: ${version}\n` : ''}servers:\n  - url: /api/v1\npaths:\n  /audit: {}\n`;

// ---- the client ----------------------------------------------------------------------

type Answer = () => Response | Promise<Response>;
// A client whose n8n answers the definition with `answer` and everything else with a list.
function asked(answer: Answer, base = 'https://n8n.example.com') {
  const seen: { url: string; init: any }[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    seen.push({ url, init });
    return url.endsWith('/openapi.yml') ? answer() : new Response('{"data":[]}');
  }) as typeof fetch;
  const paths = () => seen.map((c) => new URL(c.url).pathname);
  return { seen, paths, fetchImpl, client: new N8nClient(base, 'KEY', fetchImpl) };
}
const error = (p: Promise<unknown>): Promise<string> => p.then(() => assert.fail('must throw'), (e) => e.message);
const SPEC = '/api/v1/openapi.yml';
const LIST = '/api/v1/workflows';

test('the version is read before the first request, without the key, and once for all requests', async () => {
  const { client, paths, seen } = asked(() => new Response(definition('2.49.0')));
  await Promise.all([client.listWorkflows(), client.listWorkflows()]);
  await client.listWorkflows();
  assert.deepEqual(paths(), [SPEC, LIST, LIST, LIST]);
  assert.equal(seen[0].init.headers?.['X-N8N-API-KEY'], undefined, 'n8n serves it without a key');
  assert.equal(await client.serverVersion(), '2.49.0');
  assert.equal(seen.length, 4, 'the remembered answer');
});

test('one read for each n8n: clients of the same address share it, another address has its own', async () => {
  const { fetchImpl, paths } = asked(() => new Response(definition('3.8.2')));
  for (const base of ['https://a.example.com', 'https://a.example.com/', 'https://b.example.com']) await new N8nClient(base, 'KEY', fetchImpl).listWorkflows();
  assert.equal(paths().filter((p) => p === SPEC).length, 2);
});

test('a definition that states no version, or one before 2.49, is refused, and nothing else is sent', async () => {
  for (const [version, why] of [[undefined, 'it states no version in its API definition, which n8n does from 2.49.0 on'], ['2.48.8', 'it states version 2.48.8'], ['1.123.4', 'it states version 1.123.4']]) {
    const { client, paths } = asked(() => new Response(definition(version)));
    const expected = `n8n at n8n.example.com is older than 2.49 (${why}): n8c supports n8n 2.49 and later. Upgrade n8n, or use n8c 0.10.0, the last version for older n8n.`;
    assert.equal(await error(client.listWorkflows()), expected);
    assert.equal(await error(client.createWorkflow({ name: 'A' })), expected);
    assert.deepEqual(paths(), [SPEC]);
  }
});

test('2.49 and every later version is accepted', async () => {
  for (const version of ['2.49.0', '2.50.20', '2.100.1', '3.0.0', "'3.3.0-rc.1'", '10.0.0']) {
    assert.deepEqual(await asked(() => new Response(definition(version))).client.listWorkflows(), [], version);
  }
});

test('a version that could not be read refuses nothing and says nothing: the request itself decides', async (t) => {
  const said = t.mock.method(console, 'error', () => {});
  const answers: [string, Answer][] = [
    ['the page n8n serves while it starts', () => new Response(HTML)],
    ['a page that holds the words', () => new Response(`${HTML}openapi: 3.0.0\npaths:\n`)],
    ['not 200', () => new Response(definition(), { status: 503 })],
    ['202', () => new Response(definition(), { status: 202 })],
    ['no body', () => new Response(null)],
    ['an empty body', () => new Response('')],
    ['a definition that was cut off', () => new Response('openapi: 3.0.0\ninfo:\n  title: n8n\n')],
    ['a lost connection', () => { throw new TypeError('fetch failed'); }],
    ['a timeout', () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }],
  ];
  for (const [what, answer] of answers) {
    const { client, paths } = asked(answer);
    assert.deepEqual(await client.listWorkflows(), [], what);
    await client.listWorkflows();
    assert.deepEqual(paths(), [SPEC, LIST, LIST], `${what}: not asked again`);
    assert.equal(await client.serverVersion(), undefined, what);
  }
  assert.equal(said.mock.callCount(), 0);
});

// The definition is over 1 MB: its version is at the start.
test('no more of the definition is read than it takes', async () => {
  const read = async (pieces: string[]) => {
    let taken = 0;
    const body = new ReadableStream({
      pull(c) { if (taken < pieces.length) c.enqueue(new TextEncoder().encode(pieces[taken++])); else c.close(); },
    }, { highWaterMark: 0 });
    const version = await asked(() => new Response(body)).client.serverVersion();
    return [version, taken];
  };
  assert.deepEqual(await read(['ope', 'napi: 3.0.0\ninfo:\n  title: n8n\n  x-n8n-ver', 'sion: 2.5', '0.18\r\n  license:\n', 'paths:\n', 'more']), ['2.50.18', 4]);
  assert.deepEqual(await read(['openapi: 3.0.0\ninfo:\n  title: n8n\n', 'paths:\n  x-n8n-version: 9.0.0\n', 'more']), [undefined, 2]);
  assert.deepEqual(await read([HTML, 'more', 'more']), [undefined, 1]);
});

// ---- every command -------------------------------------------------------------------

// A project with a workflow, a credential, a prompt and a data table, deployed to an n8n
// that then turns out to be too old, as after a restore of its server.
async function old(t: TestContext): Promise<{ w: Workspace; release: string }> {
  const w = await workspace(t, {}, { default: '2.48' });
  w.write('n8c/workflows/main/metadata.json', '{ "name": "Main" }\n');
  w.write('n8c/workflows/main/apply.ts', `export default ${JSON.stringify({ name: 'Main', nodes: [node('Set')], connections: {} })};\n`);
  w.write('n8c/credentials/api/metadata.json', '{ "name": "Api" }\n');
  w.write('n8c/credentials/api/apply.ts', "export default { name: 'Api', type: 'httpHeaderAuth', data: { name: 'X', value: 'value-of-the-api' } };\n");
  w.write('n8c/prompts/hello/metadata.json', '{ "name": "hello" }\n');
  w.write('n8c/prompts/hello/apply.ts', "export default { key: 'hello', content: 'Hi' };\n");
  w.write('n8c/data-tables/orders/metadata.json', '{ "name": "Orders" }\n');
  w.write('n8c/data-tables/orders/apply.ts', "export default { name: 'Orders', columns: [{ name: 'sku', type: 'string' }] };\n");
  const fake = w.n8n.default;
  fake.fail({ method: 'GET', path: /openapi\.yml$/ }, { status: 200, body: definition('2.49.0') });
  await w.cli('apply', '--force', '-m', 'first');
  const [release] = await w.store('default', (s) => s.listVersions('workflows'));
  w.write('n8c/prompts/hello/apply.ts', "export default { key: 'hello', content: 'Hello' };\n");
  await w.cli('plan');
  // The commands below run as in a process of their own: a new fetch has read no version.
  t.mock.method(globalThis, 'fetch', (url: string | URL, init?: RequestInit) => (String(url).startsWith(fake.base) ? fake : w.n8n.prod).fetch(url, init));
  fake.calls.length = 0;
  return { w, release: release.versionId };
}

for (const args of [
  ['plan'], ['plan', '--destroy'], ['apply'], ['apply', '--no-verify'], ['apply', '--force'], ['apply', '--force', '--destroy'],
  ['pull', '--yes'], ['pull', '--no-export'], ['types'], ['restore', 'RELEASE', '--apply'],
]) {
  test(`n8c ${args.join(' ')}: an n8n that is too old is refused with one error, and nothing is sent or changed`, async (t) => {
    const { w, release } = await old(t);
    const before = w.files('.');
    const reads = w.n8n.default.definitionReads();
    assert.equal(await w.fails(...args.map((a) => (a === 'RELEASE' ? release : a))), REFUSED);
    assert.deepEqual(w.n8n.default.calls, []);
    assert.equal(w.n8n.default.definitionReads(), reads + 1);
    const live = await w.store('default', (s) => s.getLive('prompts'));
    assert.equal((live[0].body as any).content, 'Hi');
    const changed = Object.entries(w.files('.')).filter(([f, text]) => before[f] !== text && !f.includes('.sqlite')).map(([f]) => f);
    assert.deepEqual(changed, []);
  });
}

test('a project with no data tables, no files and an empty database: pull and types are refused as well', async (t) => {
  const w = await workspace(t, {}, { default: '2.48' });
  for (const command of [['pull', '--yes'], ['types']]) assert.equal(await w.fails(...command), REFUSED);
  assert.deepEqual(w.n8n.default.calls, []);
});

test('the refusal comes before what else is wrong with the plan: n8n is not asked for its credentials first', async (t) => {
  const w = await workspace(t, {}, { default: '2.48' });
  w.write('n8c/credentials/api/metadata.json', '{ "name": "Api" }\n');
  w.write('n8c/credentials/api/apply.ts', "export default { name: 'Api', type: 'httpHeaderAuth' };\n"); // no data: it cannot be created
  assert.equal(await w.fails('plan'), REFUSED);
});

test('a command that never talks to n8n does not ask for its version', async (t) => {
  const { w, release } = await old(t);
  const reads = w.n8n.default.definitionReads();
  await w.cli('list');
  await w.cli('restore', release);
  await w.cli('refs', 'convert', '--dry-run');
  assert.equal(w.n8n.default.definitionReads(), reads);
});

test('two environments: each n8n is asked for its own version, and only the old one is refused', async (t) => {
  const { w } = await old(t);
  await w.cli('-e', 'prod', 'plan');
  assert.equal(await w.fails('plan'), REFUSED);
  assert.equal(w.n8n.prod.definitionReads(), 1);
});
