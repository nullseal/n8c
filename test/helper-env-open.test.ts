import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { workspace, node } from './helpers/workspace.ts';

// Open findings of the review of the fix that loads project helpers afresh for each
// readCurrent. Each test fails today and is marked todo until the owner decides how
// it is to be closed.

const CRED = 'DefCred000000001';

test('pull keeps every credential whose secret comes from a package in node_modules that reads process.env when it loads', { todo: 'open: a module in node_modules is loaded once per process, so only the first file to import it counts as reading process.env' }, async (t) => {
  const w = await workspace(t);
  w.variable('default', 'API_TOKEN', 'tok-example-1');
  w.write('node_modules/n8c-example-secrets/package.json', '{ "name": "n8c-example-secrets", "type": "module", "main": "index.js" }\n');
  w.write('node_modules/n8c-example-secrets/index.js', 'export const token = process.env.API_TOKEN;\n');
  for (const [id, name] of [['first', 'First'], ['second', 'Second']]) {
    w.write(`n8c/credentials/${id}/metadata.json`, `{ "name": "${name}" }\n`);
    w.write(`n8c/credentials/${id}/apply.ts`, `import { token } from 'n8c-example-secrets';\nexport default { name: '${name}', type: 'httpHeaderAuth', data: { name: 'Authorization', value: token } };\n`);
  }
  w.n8n.default.credentials.set(CRED, { id: CRED, name: 'Api', type: 'httpHeaderAuth', updatedAt: '2026-01-01T00:00:00.000Z' });
  await w.workflow('default', 'DefMain000000000', { name: 'Main', nodes: [node('Http', {}, { credentials: { httpHeaderAuth: { id: CRED, name: 'Api' } } })] }, 'main');
  const out = await w.cli('pull', '-y');
  assert.deepEqual(readdirSync(join(w.dir, 'n8c', 'credentials')).filter((id) => id !== 'api').sort(), ['first', 'second'], out);
});

test('pull leaves a hand-written workflow that gives what n8n has, when a helper it reads is filled by another file', { todo: 'open: during pull each file gets its own instance of a helper, so state another file puts in it is missing, unlike in plan and apply' }, async (t) => {
  const w = await workspace(t);
  w.write('n8c/lib/registry.ts', 'export const names: Record<string, string> = {};\n');
  w.write('n8c/credentials/api/metadata.json', '{ "name": "Api" }\n');
  w.write('n8c/credentials/api/apply.ts', "import { names } from '../../lib/registry.ts';\nnames.api = 'From the registry';\nexport default { name: 'Api', type: 'httpHeaderAuth', data: { name: 'a', value: 'b' } };\n");
  w.write('n8c/workflows/main/metadata.json', '{ "name": "Main" }\n');
  w.write('n8c/workflows/main/apply.ts', "import { names } from '../../lib/registry.ts';\nexport default { name: 'Main', nodes: [{ id: 'id-Set', name: 'Set', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters: { label: names.api ?? 'none' } }], connections: {} };\n");
  await w.cli('apply');
  const before = w.read('n8c/workflows/main/apply.ts');
  const out = await w.cli('pull', '-y');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), before, out);
});
