import { test } from 'node:test';
import assert from 'node:assert/strict';
import { N8nClientV2 } from '../src/n8n/v2.ts';
import { N8nClientV3 } from '../src/n8n/v3.ts';
import { rawMessage } from '../src/n8n/base.ts';
import { credential } from '../src/entities/credential.ts';
import { registerSecret } from '../src/mask.ts';

// Masking must never change what n8c does. n8n's error text decides a retry, a
// success or an explanation in a few places; a credential value that happens to be
// one of the words they look for used to blank that word out of the text they read.
// This file has a process of its own: it registers ordinary words as secrets.
//
// The four behaviour tests are `todo` until the places that match on n8n's text
// (src/n8n/v2.ts and src/entities/credential.ts) read rawMessage(e): they show the
// bug, and stop being todo in the commit that fixes it.
const PENDING = { todo: 'fails until v2.ts and credential.ts match on rawMessage(e), not on the masked message' };

type Call = { method: string; path: string; body?: any };
function fake(answer: (c: Call) => { status: number; body?: unknown; text?: string }) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: any) => {
    const c = { method: init.method, path: new URL(url).pathname, body: init.body === undefined ? undefined : JSON.parse(init.body) };
    calls.push(c);
    const a = answer(c);
    const text = a.text ?? JSON.stringify(a.body ?? {});
    return { ok: a.status < 300, status: a.status, text: async () => text, json: async () => JSON.parse(text) } as any;
  };
  return { calls, fetchImpl: fetchImpl as any };
}

test('a workflow create that n8n refuses for its description is retried without it, even when "body" is a secret', PENDING, async () => {
  registerSecret('body');
  const { calls, fetchImpl } = fake((c) => ('description' in c.body
    ? { status: 400, text: '{"message":"request/body must NOT have additional properties"}' }
    : { status: 200, body: { id: 'W1' } }));
  const client = new N8nClientV2('https://n8n.example.com', 'KEY', fetchImpl);
  assert.deepEqual(await client.createWorkflow({ name: 'wf', description: '[n8c-managed]', nodes: [], connections: {}, settings: {} }), { id: 'W1' });
  assert.equal(calls.length, 2, 'refused once, then sent without the description');
});

test('a new credential that n8n says its project already owns is kept, even when "owning" is a credential value', PENDING, async () => {
  const { calls, fetchImpl } = fake((c) => (c.path.endsWith('/transfer')
    ? { status: 400, text: '{"message":"You can\'t transfer a credential into the project that\'s already owning it."}' }
    : { status: 200, body: { id: 'C9' } }));
  const client = new N8nClientV2('https://n8n.example.com', 'KEY', fetchImpl, 'P1');
  assert.deepEqual(await client.createCredential({ name: 'c', type: 'httpHeaderAuth', data: { name: 'X-Mode', value: 'owning' } }), { id: 'C9' });
  assert.ok(!calls.some((c) => c.method === 'DELETE'), 'not deleted again');
});

test('a credential update completes a field n8n asks for, even when the field\'s name is also a credential value', PENDING, async () => {
  // n8n names the missing field in its 400. The value "allowedDomains" is registered
  // the moment the PATCH is sent, and used to blank the field name out of that 400.
  const { calls, fetchImpl } = fake((c) => {
    if (c.method === 'GET') return { status: 200, body: {} }; // the type's schema: no defaults
    return c.body.data?.allowedDomains === undefined
      ? { status: 400, text: '{"message":"request.body.data requires property \\"allowedDomains\\""}' }
      : { status: 200, body: { id: '9', updatedAt: 't2' } };
  });
  const ctx: any = {
    env: 'default', encrypted: false, n8n: new N8nClientV3('https://n8n.example.com', 'KEY', fetchImpl),
    getDefinitions: async () => ({ c1: { id: '9', name: 'Api' } }),
  };
  const docs = [{ localId: 'c1', name: 'Api', body: { name: 'Api', type: 'httpHeaderAuth', data: { name: 'X-Field', value: 'allowedDomains' } } }];
  await credential.pushToServer!(ctx, docs, { c1: 'changed' });
  const patches = calls.filter((c) => c.method === 'PATCH');
  assert.deepEqual(patches.at(-1)!.body.data, { name: 'X-Field', value: 'allowedDomains', allowedDomains: '*' }, 'the data was completed, not dropped');
});

test('a publish refused for a missing permission still explains the draft, even when "publish" is a secret', PENDING, async () => {
  registerSecret('publish');
  const { fetchImpl } = fake(() => ({ status: 403, text: '{"message":"missing scope workflow:publish"}' }));
  const client = new N8nClientV3('https://n8n.example.com', 'KEY', fetchImpl);
  await assert.rejects(client.updateWorkflow('W1', { name: 'wf', nodes: [], connections: {}, settings: {} }), (e: any) => {
    assert.match(e.message, /saved the new version of workflow W1 as a DRAFT/);
    assert.match(e.message, /\(n8n PUT \/api\/v1\/workflows\/W1 -> 403 \{"message":"missing scope workflow:\*\*\*"\}\)$/, 'what is shown stays masked');
    return true;
  });
});

test('rawMessage gives the unmasked text of an error from req, and the message of any other error', async () => {
  registerSecret('raw-secret-1');
  const { fetchImpl } = fake(() => ({ status: 500, text: 'failed for raw-secret-1' }));
  const client = new N8nClientV3('https://n8n.example.com', 'KEY', fetchImpl);
  const e = await client.getWorkflow('W1').catch((err) => err);
  assert.equal(e.message, 'n8n GET /api/v1/workflows/W1 -> 500 failed for ***');
  assert.equal(rawMessage(e), 'n8n GET /api/v1/workflows/W1 -> 500 failed for raw-secret-1');
  assert.equal(rawMessage(new Error('plain')), 'plain');
  assert.equal(rawMessage('a string'), 'a string');
  assert.equal(rawMessage(undefined), 'undefined');
});
