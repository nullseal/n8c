import { test } from 'node:test';
import assert from 'node:assert/strict';
import { N8nClient, rawMessage } from '../src/n8n/client.ts';
import { credential } from '../src/entities/credential.ts';
import { registerSecret } from '../src/mask.ts';
import { noDefinition } from './helpers/no-definition.ts';

// Masking must never change what n8c does. n8n's error text decides a retry, a
// success or an explanation in a few places; a credential value that happens to be
// one of the words they look for used to blank that word out of the text they read.
// This file has a process of its own: it registers ordinary words as secrets.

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
  return { calls, fetchImpl: noDefinition(fetchImpl) };
}

test('a credential update completes a field n8n asks for, even when the field\'s name is also a credential value', async () => {
  // n8n names the missing field in its 400. The value "allowedDomains" is registered
  // the moment the PATCH is sent, and used to blank the field name out of that 400.
  const { calls, fetchImpl } = fake((c) => {
    if (c.method === 'GET') return { status: 200, body: {} }; // the type's schema: no defaults
    return c.body.data?.allowedDomains === undefined
      ? { status: 400, text: '{"message":"request.body.data requires property \\"allowedDomains\\""}' }
      : { status: 200, body: { id: '9', updatedAt: 't2' } };
  });
  const ctx: any = {
    env: 'default', encrypted: false, n8n: new N8nClient('https://n8n.example.com', 'KEY', fetchImpl),
    getDefinitions: async () => ({ c1: { id: '9', name: 'Api' } }),
  };
  const docs = [{ localId: 'c1', name: 'Api', body: { name: 'Api', type: 'httpHeaderAuth', data: { name: 'X-Field', value: 'allowedDomains' } } }];
  await credential.pushToServer!(ctx, docs, { c1: 'changed' });
  const patches = calls.filter((c) => c.method === 'PATCH');
  assert.deepEqual(patches.at(-1)!.body.data, { name: 'X-Field', value: 'allowedDomains', allowedDomains: '*' }, 'the data was completed, not dropped');
});

test('a publish refused for a missing permission still explains the draft, even when "publish" is a secret', async () => {
  registerSecret('publish');
  const { fetchImpl } = fake(() => ({ status: 403, text: '{"message":"missing scope workflow:publish"}' }));
  const client = new N8nClient('https://n8n.example.com', 'KEY', fetchImpl);
  await assert.rejects(client.updateWorkflow('W1', { name: 'wf', nodes: [], connections: {}, settings: {} }), (e: any) => {
    assert.match(e.message, /saved the new version of workflow W1 as a DRAFT/);
    assert.match(e.message, /\(n8n PUT \/api\/v1\/workflows\/W1 -> 403 \{"message":"missing scope workflow:\*\*\*"\}\)$/, 'what is shown stays masked');
    return true;
  });
});

test('rawMessage gives the unmasked text of an error from req, and the message of any other error', async () => {
  registerSecret('raw-secret-1');
  const { fetchImpl } = fake(() => ({ status: 500, text: 'failed for raw-secret-1' }));
  const client = new N8nClient('https://n8n.example.com', 'KEY', fetchImpl);
  const e = await client.getWorkflow('W1').catch((err) => err);
  assert.equal(e.message, 'n8n GET /api/v1/workflows/W1 -> 500 failed for ***');
  assert.equal(rawMessage(e), 'n8n GET /api/v1/workflows/W1 -> 500 failed for raw-secret-1');
  assert.equal(rawMessage(new Error('plain')), 'plain');
  assert.equal(rawMessage('a string'), 'a string');
  assert.equal(rawMessage(undefined), 'undefined');
});
