import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { checksum } from '../src/checksum.ts';
import { workspace, node, type Workspace } from './helpers/workspace.ts';

// A helper module that reads process.env when it loads is loaded once per process,
// but pull and restore must see the read for every file that imports it, however
// deep: those files depend on the environment and are not rewritten or deleted.

const CRED = 'DefCred000000001';
const USES_TOKEN = (helper: string) => `import { token } from '../../lib/${helper}';\nexport default { name: 'NAME', type: 'httpHeaderAuth', data: { name: 'Authorization', value: token } };\n`;

// Two credentials whose secret comes from a helper, and a credential on n8n that a
// workflow uses, so the credentials kind changes in the pull.
function twoCredentials(w: Workspace, helper: string): Record<string, string> {
  w.variable('default', 'API_TOKEN', 'tok-example-1');
  w.write('n8c/lib/secrets.ts', 'export const token = process.env.API_TOKEN;\n');
  w.write('n8c/lib/env.ts', 'export const fromEnv = (name: string) => process.env[name];\n');
  w.write('n8c/lib/deep.ts', "import { fromEnv } from './env.ts';\nexport const token = fromEnv('API_TOKEN');\n");
  w.write('n8c/lib/deeper.ts', "export { token } from './deep.ts';\n");
  const sources: Record<string, string> = {};
  for (const [id, name] of [['first', 'First'], ['second', 'Second']]) {
    sources[id] = USES_TOKEN(helper).replace('NAME', name);
    w.write(`n8c/credentials/${id}/metadata.json`, `{ "name": "${name}" }\n`);
    w.write(`n8c/credentials/${id}/apply.ts`, sources[id]);
  }
  return sources;
}

for (const helper of ['secrets.ts', 'deeper.ts']) {
  test(`pull keeps every credential whose secret comes from a helper that reads process.env (${helper})`, async (t) => {
    const w = await workspace(t);
    const sources = twoCredentials(w, helper);
    w.n8n.default.credentials.set(CRED, { id: CRED, name: 'Api', type: 'httpHeaderAuth', updatedAt: '2026-01-01T00:00:00.000Z' });
    await w.workflow('default', 'DefMain000000000', { name: 'Main', nodes: [node('Http', {}, { credentials: { httpHeaderAuth: { id: CRED, name: 'Api' } } })] }, 'main');
    const out = await w.cli('pull', '-y');
    for (const [id, source] of Object.entries(sources)) assert.equal(w.read(`n8c/credentials/${id}/apply.ts`), source, `${id}\n${out}`);
    assert.match(out, /\[first\] {2}First: not on n8n; kept, because its source reads process\.env/);
    assert.match(out, /\[second\] {2}Second: not on n8n; kept, because its source reads process\.env/);
  });

  test(`restore keeps every credential whose secret comes from a helper that reads process.env (${helper})`, async (t) => {
    const w = await workspace(t);
    const sources = twoCredentials(w, helper);
    const first = { name: 'First (release)', type: 'httpHeaderAuth' };
    const docs = [{ localId: 'first', name: first.name, body: first, checksum: checksum(first) }];
    await w.store('default', (s) => s.withTransaction((x) => s.createSnapshot('credentials', 'r1', docs, checksum(docs.map((d) => d.checksum)), x)));
    const out = await w.cli('restore', 'r1');
    assert.deepEqual(readdirSync(join(w.dir, 'n8c', 'credentials')).sort(), ['first', 'second']);
    for (const [id, source] of Object.entries(sources)) assert.equal(w.read(`n8c/credentials/${id}/apply.ts`), source, `${id}\n${out}`);
    assert.match(out, /\[first\] {2}First: differs from the release in name; kept, because its source reads process\.env/);
    assert.match(out, /\[second\] {2}Second: not in the release; kept, because its source reads process\.env/);
  });
}

// pull and restore evaluate a file with the helpers plan and apply share, so state one
// file puts in a helper is there for the next, as it is when they are deployed.
test('pull leaves a hand-written workflow that gives what n8n has, when a helper it reads is filled by another file', async (t) => {
  const w = await workspace(t);
  w.write('n8c/lib/registry.ts', 'export const names: Record<string, string> = {};\n');
  w.write('n8c/credentials/api/metadata.json', '{ "name": "Api" }\n');
  w.write('n8c/credentials/api/apply.ts', "import { names } from '../../lib/registry.ts';\nnames.api = 'From the registry';\nexport default { name: 'Api', type: 'httpHeaderAuth', data: { name: 'a', value: 'b' } };\n");
  w.write('n8c/workflows/main/metadata.json', '{ "name": "Main" }\n');
  w.write('n8c/workflows/main/apply.ts', "import { names } from '../../lib/registry.ts';\nexport default { name: 'Main', nodes: [{ id: 'id-Set', name: 'Set', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters: { label: names.api ?? 'none' } }], connections: {} };\n");
  await w.cli('plan');
  await w.cli('apply');
  const deployed = [...w.n8n.default.workflows.values()].find((wf: any) => wf.name === 'Main') as any;
  assert.equal(deployed.nodes[0].parameters.label, 'From the registry');
  const before = w.read('n8c/workflows/main/apply.ts');
  const out = await w.cli('pull', '-y');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), before, out);
});
