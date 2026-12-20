import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { workspace, node, agent, call, code, type Workspace } from './helpers/workspace.ts';

// What a pull from the default environment writes, and what it leaves alone: files that
// already produce what n8n has, and files whose content depends on the environment.

const MAIN = 'DefMain000000000';
const SUB = 'DefSub0000000000';
const CRED = 'DefCred000000000';
const overlay = (w: Workspace, value: unknown) => w.write('n8c.overlay.default.ts', `export default ${JSON.stringify(value)};\n`);
const credentialRow = (id: string, name = 'Api') => ({ id, name, type: 'httpHeaderAuth', updatedAt: '2026-01-01T00:00:00.000Z' });

// Two workflows on the default n8n, one calling the other from an ID field, an agent
// prompt, a Code node and the settings, and a credential.
async function twoWorkflows(w: Workspace) {
  w.n8n.default.credentials.set(CRED, credentialRow(CRED));
  await w.workflow('default', SUB, { name: 'Sub', nodes: [node('Set')] }, 'sub');
  return w.workflow('default', MAIN, {
    name: 'Main', settings: { executionOrder: 'v1', errorWorkflow: SUB }, staticData: { cursor: 1 },
    nodes: [
      call('Call', SUB, 'Sub'), agent('Agent', `Hand over to ${SUB}.`), code('Table', `return { sub: '${SUB}' };`),
      node('Http', {}, { credentials: { httpHeaderAuth: { id: CRED, name: 'Api' } } }),
    ],
    connections: { Call: { main: [[{ node: 'Table', type: 'main', index: 0 }]] } },
  }, 'main');
}

// ---- how references are written ---------------------------------------------------

for (const workflowRefs of ['id', 'token'] as const) {
  test(`workflowRefs "${workflowRefs}": pulling twice leaves every file's bytes the same, and the plan is clean`, async (t) => {
    const w = await workspace(t, { workflowRefs });
    await twoWorkflows(w);
    assert.match(await w.cli('pull', '-y'), /✓ generation/);
    const first = w.files();
    assert.match(await w.cli('pull', '-y'), /= nothing changed — no new generation/);
    assert.deepEqual(w.files(), first);
    assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update, 0 to destroy\./);
  });
}

test('without workflowRefs, files keep raw IDs and what the editor cached next to them, as before', async (t) => {
  const w = await workspace(t);
  await twoWorkflows(w);
  await w.cli('pull', '-y');
  const source = w.read('n8c/workflows/main/apply.ts');
  assert.ok(source.includes(`"value": "${SUB}"`) && source.includes('"cachedResultName": "Sub"') && source.includes(`"errorWorkflow": "${SUB}"`), source);
  assert.ok(!Object.values(w.files()).some((text) => text.includes('{{n8c:')));
  // n8n renamed the sub-workflow: what the editor cached is refreshed, as before.
  w.n8n.default.workflows.get(MAIN).nodes[0].parameters.workflowId.cachedResultName = 'Sub renamed';
  await w.cli('pull', '-y');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /"cachedResultName": "Sub renamed"/);
});

test('workflowRefs "token": every reference is written as a token, and nothing of the editor\'s cache', async (t) => {
  const w = await workspace(t, { workflowRefs: 'token' });
  await twoWorkflows(w);
  await w.cli('pull', '-y');
  const files = w.files();
  const source = files['n8c/workflows/main/apply.ts'];
  for (const text of ['"value": "{{n8c:workflow:sub}}"', '"errorWorkflow": "{{n8c:workflow:sub}}"', "return { sub: '{{n8c:workflow:sub}}' };", 'Hand over to {{n8c:workflow:sub}}.']) assert.ok(source.includes(text), text);
  assert.doesNotMatch(source, /cachedResult/);
  const prompt = Object.entries(files).find(([f]) => /prompts\/.*apply\.ts$/.test(f))![1];
  assert.match(prompt, /"content": "Hand over to \{\{n8c:workflow:sub\}\}\."/);
  assert.match(prompt, /"workflow": "\{\{n8c:workflow:main\}\}"/);
  for (const [file, text] of Object.entries(files)) assert.equal(/Def(Main|Sub)0/.test(text), file === 'n8c/workflow-ids.json', file);
});

for (const [from, to] of [['id', 'token'], ['token', 'id']]) {
  test(`changing workflowRefs from "${from}" to "${to}" alone rewrites nothing: the files still give what n8n has`, async (t) => {
    const w = await workspace(t, { workflowRefs: from });
    await twoWorkflows(w);
    await w.cli('pull', '-y');
    const before = w.files();
    w.write('n8c.config.json', JSON.stringify({ workflowRefs: to }));
    await w.cli('pull', '-y');
    assert.deepEqual(w.files(), before);
    assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update/);
  });
}

test('a workflowRefs that is neither "id" nor "token" stops the pull before anything changes', async (t) => {
  const w = await workspace(t, { workflowRefs: 'tokens' });
  await twoWorkflows(w);
  assert.equal(await w.fails('pull', '-y'), 'n8c.config.json: workflowRefs must be "token" or "id", not "tokens"');
  assert.equal((await w.store('default', (s) => s.getLive('workflows'))).length, 0);
});

// ---- files in step with n8n are left alone ----------------------------------------

// Main as someone would write it by hand: the same body, built from parts.
const MAIN_BY_HAND = `// Reviewed by hand: keep the helper.
const set = (name: string, parameters = {}, rest = {}) => ({ id: 'id-' + name, name, type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters, ...rest });
export default { name: 'Main', nodes: ['A', 'B'].map((n) => set(n, { value: n.toLowerCase() })), connections: {} };
`;
async function byHand(w: Workspace) {
  const row = await w.workflow('default', MAIN, { name: 'Main', nodes: [node('A', { value: 'a' }), node('B', { value: 'b' })], settings: {} }, 'main');
  w.write('n8c/workflows/main/metadata.json', '{ "name": "Main" }\n');
  w.write('n8c/workflows/main/apply.ts', MAIN_BY_HAND);
  return row;
}

test('hand-written code in step with n8n survives a pull, also with what n8n adds on its own', async (t) => {
  const w = await workspace(t);
  const row = await byHand(w);
  Object.assign(row, { settings: { executionOrder: 'v1', callerPolicy: 'workflowsFromSameOwner', availableInMCP: false, binaryMode: 'separate' }, staticData: { cursor: 4 } });
  row.nodes[0].webhookId = 'made-by-n8n';
  const out = await w.cli('pull', '-y');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), MAIN_BY_HAND);
  assert.doesNotMatch(out, /Main/, 'nothing to report');
});

test('a change made on n8n still replaces plain files, hand-written or not, after the same confirmation', async (t) => {
  const w = await workspace(t);
  const row = await byHand(w);
  row.nodes[1].parameters = { value: 'changed on n8n' };
  assert.match(await w.fails('pull'), /-y\/--yes/);
  assert.equal(w.read('n8c/workflows/main/apply.ts'), MAIN_BY_HAND);
  await w.cli('pull', '-y');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /"value": "changed on n8n"/);
  assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update/);
});

test('what only n8n has: pulled files take it as before, hand-written ones stay and it is reported', async (t) => {
  const w = await workspace(t);
  const row = await byHand(w);
  await w.workflow('default', SUB, { name: 'Sub', nodes: [node('Set')] }, 'sub');
  await w.cli('pull', '-y');
  for (const r of [row, w.n8n.default.workflows.get(SUB)]) {
    Object.assign(r, { settings: { ...r.settings, timezone: 'Europe/Berlin' }, description: 'From the editor', pinData: { A: [{ json: { pinned: true } }] }, nodeGroups: [{ id: 'g1', name: 'Group', nodeIds: [] }] });
  }
  const out = await w.cli('pull', '-y');
  assert.match(w.read('n8c/workflows/sub/apply.ts'), /"timezone": "Europe\/Berlin"/);
  assert.match(w.read('n8c/workflows/sub/apply.ts'), /pinned/);
  assert.match(w.read('n8c/workflows/sub/metadata.json'), /From the editor/);
  assert.equal(w.read('n8c/workflows/main/apply.ts'), MAIN_BY_HAND);
  assert.match(out, /\[main\] {2}Main: differs from n8n in settings\.timezone, description, nodeGroups, pinData; kept, because its files do not set that/);
  await w.cli('pull', '-y', '--force');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /"timezone": "Europe\/Berlin"/);
});

test('a nodes/ folder in step with n8n keeps its layout', async (t) => {
  const w = await workspace(t);
  await w.workflow('default', MAIN, { name: 'Main', nodes: [node('A', { value: 'a' }, { id: 'a', notes: 'n8c@a' })], description: '[n8c-managed]' }, 'main');
  w.write('n8c/workflows/main/metadata.json', '{ "name": "Main" }\n');
  w.write('n8c/workflows/main/nodes/a/metadata.json', '{ "name": "A", "type": "n8n-nodes-base.set", "typeVersion": 3, "position": [0, 0] }\n');
  w.write('n8c/workflows/main/nodes/a/apply.ts', "export default () => ({ value: 'a' });\n");
  const before = w.files('n8c/workflows');
  await w.cli('pull', '-y');
  assert.deepEqual(w.files('n8c/workflows'), before);
});

test('a credential in step keeps its file with the line that reads its secret, and the plan after the pull is clean', async (t) => {
  const w = await workspace(t);
  w.variable('default', 'API_TOKEN', 'made-up-token');
  const source = "export default () => ({ name: 'Api', type: 'httpHeaderAuth', data: { name: 'X-Api-Key', value: process.env.API_TOKEN } });\n";
  w.write('n8c/credentials/api/metadata.json', '{ "name": "Api" }\n');
  w.write('n8c/credentials/api/apply.ts', source);
  await w.cli('plan');
  await w.cli('apply');
  const out = await w.cli('pull', '-y');
  assert.equal(w.read('n8c/credentials/api/apply.ts'), source);
  assert.match(out, /= nothing changed — no new generation/);
  assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update/);
  // Edited in the n8n UI since: the file's secret may no longer be the one n8n has.
  const row = [...w.n8n.default.credentials.values()][0];
  row.updatedAt = '2027-12-31T00:00:00.000Z';
  await w.cli('pull', '-y');
  assert.equal(w.read('n8c/credentials/api/apply.ts'), source);
  assert.match(await w.cli('plan'), /~ credential {2}\[api\]/);
  // Another name on n8n: the file reads process.env, as one that reads env or vars,
  // so it keeps its line that reads the secret, and what differs is reported.
  row.name = 'Api renamed';
  const renamed = await w.cli('pull', '-y');
  assert.equal(w.read('n8c/credentials/api/apply.ts'), source);
  assert.match(renamed, /\[api\] {2}Api: differs from n8n in name; kept, because its source reads process\.env/);
  await w.cli('pull', '-y', '--force');
  assert.match(w.read('n8c/credentials/api/apply.ts'), /name: "Api renamed"/);
});

test('a file that reads process.env only in a comment is no file that reads it', async (t) => {
  const w = await workspace(t);
  const source = "// The secret would come from process.env.API_TOKEN.\nexport default { name: 'Api', type: 'httpHeaderAuth', data: { name: 'X-Api-Key', value: 'made-up-value' } };\n";
  w.write('n8c/credentials/api/metadata.json', '{ "name": "Api" }\n');
  w.write('n8c/credentials/api/apply.ts', source);
  await w.cli('plan');
  await w.cli('apply');
  [...w.n8n.default.credentials.values()][0].name = 'Api renamed';
  await w.cli('pull', '-y');
  assert.match(w.read('n8c/credentials/api/apply.ts'), /name: "Api renamed"/);
});

// ---- files that depend on the environment -----------------------------------------

const READS_VARS = `export default ({ vars }) => ({ name: 'Main', nodes: [{ id: 'id-A', name: 'A', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters: { url: vars.require('API_URL') } }], connections: {}, settings: {} });\n`;

test('a file whose export reads env or vars is not rewritten: what differs is reported, and --force rewrites it', async (t) => {
  const w = await workspace(t);
  w.variable('default', 'API_URL', 'https://api.example.com');
  const passesOn = "const build = (ctx) => ({ name: 'Sub ' + ctx.env, nodes: [], connections: {}, settings: {} });\nexport default (ctx) => build(ctx);\n";
  const mentions = "// This one only talks about vars and env.\nexport default { name: 'Plain', nodes: [], connections: {}, settings: {} };\n";
  for (const [id, n8nId, name, source] of [['main', MAIN, 'Main', READS_VARS], ['sub', SUB, 'Sub default', passesOn], ['plain', 'DefPlain00000000', 'Plain', mentions]]) {
    await w.workflow('default', n8nId, { name, nodes: id === 'main' ? [node('A', { url: 'https://api.example.com' })] : [], settings: {} }, id);
    w.write(`n8c/workflows/${id}/metadata.json`, `{ "name": "${name}" }\n`);
    w.write(`n8c/workflows/${id}/apply.ts`, source);
  }
  assert.doesNotMatch(await w.cli('pull', '-y'), /kept/, 'in step: nothing to say');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), READS_VARS);

  w.n8n.default.workflows.get(MAIN).nodes[0].parameters.url = 'https://other.example.com';
  for (const id of [SUB, 'DefPlain00000000']) w.n8n.default.workflows.get(id).name += ' renamed';
  const out = await w.cli('pull', '-y');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), READS_VARS);
  assert.equal(w.read('n8c/workflows/sub/apply.ts'), passesOn);
  assert.match(w.read('n8c/workflows/plain/apply.ts'), /Plain renamed/, 'its text names vars, but it reads nothing');
  assert.match(out, /\[main\] {2}Main: differs from n8n in A; kept, because its source reads vars/);
  assert.match(out, /\[sub\] {2}Sub default: differs from n8n in name; kept, because its source reads env/);

  await w.cli('pull', '-y', '--force');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /"url": "https:\/\/other\.example\.com"/);
  assert.match(w.read('n8c/workflows/sub/apply.ts'), /"name": "Sub default renamed"/);
});

test('a file that cannot be evaluated is kept and reported: it may read vars', async (t) => {
  const w = await workspace(t);
  await w.workflow('default', MAIN, { name: 'Main', nodes: [] }, 'main');
  w.write('n8c/workflows/main/metadata.json', '{ "name": "Main" }\n');
  for (const [source, error] of [[READS_VARS, 'variable API_URL is not set in .env: set it there'], ['export default 5;\n', 'its export is not an object']]) {
    w.write('n8c/workflows/main/apply.ts', source);
    const out = await w.cli('pull', '-y');
    assert.equal(w.read('n8c/workflows/main/apply.ts'), source);
    assert.ok(out.includes(`[main]  Main: kept, because its files cannot be evaluated (${error})`), out);
  }
  await w.cli('pull', '-y', '--force');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /^import type/);
});

test('an entity the overlay changes is not rewritten: its values are this environment\'s', async (t) => {
  const w = await workspace(t);
  await byHand(w);
  await w.workflow('default', SUB, { name: 'Sub', nodes: [node('Set')] }, 'sub');
  w.n8n.default.credentials.set(CRED, credentialRow(CRED, 'Api (default)'));
  await w.store('default', (s) => s.withTransaction((x) => s.putDefinitions('default', 'credentials', { api: { id: CRED, name: 'Api' } }, x)));
  w.write('n8c/credentials/api/metadata.json', '{ "name": "Api" }\n');
  w.write('n8c/credentials/api/apply.ts', "export default { name: 'Api', type: 'httpHeaderAuth' };\n");
  overlay(w, { nodes: { main: { A: { parameters: { value: 'from the overlay' } } } }, credentials: { api: { name: 'Api (default)' } } });
  w.n8n.default.workflows.get(MAIN).nodes[0].parameters.value = 'from the overlay';
  assert.doesNotMatch(await w.cli('pull', '-y'), /kept/, 'in step with the overlay applied');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), MAIN_BY_HAND);

  w.n8n.default.workflows.get(MAIN).nodes[1].parameters.value = 'changed on n8n';
  w.n8n.default.workflows.get(SUB).name = 'Sub renamed';
  w.n8n.default.credentials.get(CRED).type = 'httpBasicAuth';
  const out = await w.cli('pull', '-y');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), MAIN_BY_HAND);
  assert.match(w.read('n8c/credentials/api/apply.ts'), /name: 'Api', type: 'httpHeaderAuth'/);
  assert.match(w.read('n8c/workflows/sub/apply.ts'), /Sub renamed/, 'the overlay does not change this one');
  assert.match(out, /\[main\] {2}Main: differs from n8n in B; kept, because n8c\.overlay\.default\.ts changes it/);
  assert.match(out, /\[api\] {2}Api: differs from n8n in type; kept, because n8c\.overlay\.default\.ts changes it/);
});

test('a folder that is not on n8n is removed as before, but not when its source reads vars, the overlay changes it or it cannot be evaluated', async (t) => {
  const w = await workspace(t);
  await w.workflow('default', MAIN, { name: 'Main', nodes: [node('Set')] }, 'main');
  for (const [id, source] of [['plain', "export default { name: 'x', nodes: [], connections: {} };\n"], ['reads', "export default ({ env }) => ({ name: env, nodes: [], connections: {} });\n"],
    ['changed', "export default { name: 'x', nodes: [], connections: {} };\n"], ['broken', 'export default {\n']]) {
    w.write(`n8c/workflows/${id}/metadata.json`, `{ "name": "Workflow ${id}" }\n`);
    w.write(`n8c/workflows/${id}/apply.ts`, source);
  }
  overlay(w, { active: { changed: true } });
  for (const force of [[], ['--force']]) {
    const out = await w.cli('pull', '-y', ...force);
    assert.deepEqual(readdirSync(join(w.dir, 'n8c', 'workflows')).sort(), ['broken', 'changed', 'main', 'reads'], 'n8c never deletes these itself');
    assert.match(out, /\[reads\] {2}Workflow reads: not on n8n; kept, because its source reads env/);
    assert.match(out, /\[changed\] {2}Workflow changed: not on n8n; kept, because n8c\.overlay\.default\.ts changes it/);
    assert.match(out, /workflow {2}broken: not on n8n; kept, because its files cannot be evaluated/);
  }
});

test('code from a src/ unit is no reason to replace the workflow that uses it', async (t) => {
  const w = await workspace(t);
  const byHandCode = "const nodes = [{ id: 'c1', name: 'Shape', type: 'n8n-nodes-base.code', typeVersion: 2, position: [0, 0], parameters: { jsCode: '' } }]; // the code is in src/shape\nexport default { name: 'Main', nodes, connections: {}, settings: {} };\n";
  await w.workflow('default', MAIN, { name: 'Main', nodes: [{ ...code('Shape', 'return [1];\n'), id: 'c1' }], settings: {} }, 'main');
  w.write('n8c/workflows/main/metadata.json', '{ "name": "Main" }\n');
  w.write('n8c/workflows/main/apply.ts', byHandCode);
  w.write('src/shape/metadata.json', '{ "target": "c1" }\n');
  w.write('src/shape/code.ts', 'return [1];\n');
  assert.doesNotMatch(await w.cli('pull', '-y'), /kept/);
  w.write('src/shape/code.ts', 'return [2];\n');
  assert.match(await w.cli('pull', '-y'), /\[main\] {2}Main: differs from n8n in Shape; kept, because its files do not set that/);
  // A unit that does not build: n8c cannot tell what the files give, so it keeps them.
  w.write('src/shape/metadata.json', '{}\n');
  assert.match(await w.cli('pull', '-y'), /\[main\] {2}Main: differs from n8n in Shape; kept, because src\/ does not build \(src unit shape: metadata\.target \(nodeId\) is required\)/);
  assert.equal(w.read('n8c/workflows/main/apply.ts'), byHandCode);
  await w.cli('pull', '-y', '--force');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /return \[1\];/);
});

test('a workflow file that gives no workflow is kept and named, and the others are still written', async (t) => {
  const w = await workspace(t);
  await w.workflow('default', MAIN, { name: 'Main', nodes: [] }, 'main');
  await w.workflow('default', SUB, { name: 'Sub', nodes: [] }, 'sub');
  const source = "export default { name: 'Main', nodes: { a: 1 }, connections: {} };\n";
  w.write('n8c/workflows/main/metadata.json', '{"name":"Main"}\n');
  w.write('n8c/workflows/main/apply.ts', source);
  const out = await w.cli('pull', '-y');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), source);
  assert.ok(w.read('n8c/workflows/sub/apply.ts'));
  assert.match(out, /\[main\] {2}Main: kept, because its files cannot be evaluated \(its nodes are not a list\)/);
});
