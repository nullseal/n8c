import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { workspace, node } from './helpers/workspace.ts';

// Known limits of how pull and restore tell that a file depends on the environment.
// Each test fails today and is marked todo: the behaviour is documented, not fixed.

const CRED = 'DefCred000000001';

test('pull keeps every credential whose secret comes from a package in node_modules that reads process.env when it loads', { todo: 'known limit: a package in node_modules is loaded once per process, so only the first file to import it counts as reading process.env' }, async (t) => {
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
