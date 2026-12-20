import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsMod, { readdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { checksum } from '../src/checksum.ts';
import { workspace, node, agent, call, code, type EnvName, type Workspace } from './helpers/workspace.ts';

// restore with several environments: the same files are left alone as by a pull, and
// releases hold tokens, or raw n8n IDs when an older n8c made them.

const MAIN = 'DefMain000000000';
const SUB = 'DefSub0000000000';
const overlay = (w: Workspace, env: EnvName, value: unknown) => w.write(`n8c.overlay.${env}.ts`, `export default ${JSON.stringify(value)};\n`);
const list = (w: Workspace, kind: string) => readdirSync(join(w.dir, 'n8c', kind)).sort();

// A release as an n8c without tokens stored it: bodies as they came from n8n.
async function release(w: Workspace, env: EnvName, id: string, kinds: Record<string, Record<string, any>>) {
  await w.store(env, (s) => s.withTransaction(async (x) => {
    for (const [kind, bodies] of Object.entries(kinds)) {
      const docs = Object.entries(bodies).map(([localId, body]) => ({ localId, name: body.name ?? localId, body, checksum: checksum(body) }));
      await s.createSnapshot(kind, id, docs, checksum(docs.map((d) => d.checksum).sort()), x);
    }
  }));
}
const mainBody = (subId: string) => ({
  name: 'Main', active: false, connections: {}, settings: { executionOrder: 'v1', errorWorkflow: subId }, meta: { n8cLocalId: 'main' },
  nodes: [call('Call', subId, 'Sub'), agent('Agent', `Hand over to ${subId}.`), code('Table', `return { sub: '${subId}' };`)],
});
const subBody = { name: 'Sub', active: false, connections: {}, settings: {}, nodes: [node('Set')] };
const promptBody = (workflow: string, subId: string) => ({ content: `Hand over to ${subId}.`, type: 'system', source: { workflow, nodeName: 'Agent', nodeType: '@n8n/n8n-nodes-langchain.agent', index: 0 } });

async function deployed(w: Workspace, env: EnvName) {
  const p = env === 'default' ? 'Def' : 'Prod';
  const [mainId, subId] = [`${p}Main`.padEnd(16, '0'), `${p}Sub`.padEnd(16, '0')];
  await w.workflow(env, subId, subBody, 'sub');
  await w.workflow(env, mainId, mainBody(subId), 'main');
  return { mainId, subId };
}

for (const workflowRefs of ['id', 'token'] as const) {
  test(`workflowRefs "${workflowRefs}": a release from before tokens restores, and plans as no change`, async (t) => {
    const w = await workspace(t, { workflowRefs });
    await deployed(w, 'default');
    await release(w, 'default', 'old-release', { workflows: { main: mainBody(SUB), sub: subBody }, prompts: { p1: promptBody(MAIN, SUB) } });
    const out = await w.cli('restore', 'old-release');
    assert.match(out, /restored workflow → files\.[\s\S]*restored prompt → files\.[\s\S]*\(old-release\) restored\./);
    const source = w.read('n8c/workflows/main/apply.ts');
    assert.equal(source.includes(SUB), workflowRefs === 'id');
    assert.equal(source.includes('{{n8c:workflow:sub}}'), workflowRefs === 'token');
    assert.equal(w.read('n8c/prompts/p1/apply.ts').includes('"workflow": "{{n8c:workflow:main}}"'), workflowRefs === 'token');
    assert.match(await w.cli('plan'), /Plan: 1 to create, 0 to update/, 'the prompt is not in the database yet');
  });
}

test('a release that holds tokens restores them as they are, also where workflowRefs is "id"', async (t) => {
  const w = await workspace(t);
  await deployed(w, 'default');
  await release(w, 'default', 'r1', { workflows: { main: mainBody('{{n8c:workflow:sub}}'), sub: subBody } });
  await w.cli('restore', 'r1');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /return \{ sub: '\{\{n8c:workflow:sub\}\}' \};/);
  assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update/);
});

test('restore says which parts were not restored: files that read vars or that the overlay changes; --force writes them', async (t) => {
  const w = await workspace(t);
  await deployed(w, 'default');
  w.variable('default', 'NAME', 'Main');
  const reads = "export default ({ vars }) => ({ name: vars.require('NAME'), nodes: [], connections: {} });\n";
  w.write('n8c/workflows/main/metadata.json', '{"name":"Main"}\n');
  w.write('n8c/workflows/main/apply.ts', reads);
  w.write('n8c/workflows/sub/metadata.json', '{"name":"Sub"}\n');
  w.write('n8c/workflows/sub/apply.ts', "export default { name: 'Sub', nodes: [], connections: {} };\n");
  w.write('n8c/workflows/added/metadata.json', '{"name":"Added since"}\n');
  w.write('n8c/workflows/added/apply.ts', "export default ({ env }) => ({ name: 'Added since, ' + env, nodes: [], connections: {} });\n");
  overlay(w, 'default', { active: { sub: true } });
  await release(w, 'default', 'r1', { workflows: { main: mainBody(SUB), sub: subBody } });
  const before = w.files();
  const out = await w.cli('restore', 'r1');
  assert.deepEqual(w.files(), before);
  assert.match(out, /! not restored:/);
  assert.match(out, /\[main\] {2}Main: differs from the release in Call, Agent, Table, settings\.errorWorkflow; kept, because its source reads vars/);
  assert.match(out, /\[sub\] {2}Sub: differs from the release in Set, active; kept, because n8c\.overlay\.default\.ts changes it/);
  assert.match(out, /\[added\] {2}Added since: not in the release; kept, because its source reads env/);
  assert.match(out, /\(r1\) restored, except what is listed above\./);

  const forced = await w.cli('restore', 'r1', '--force');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /^import type/);
  assert.match(w.read('n8c/workflows/sub/apply.ts'), /^import type/);
  assert.match(forced, /\[added\] {2}Added since: not in the release/);
  assert.deepEqual(list(w, 'workflows'), ['added', 'main', 'sub']);
});

test('restore leaves files that already hold the release, and replaces what differs, settings the files lack included', async (t) => {
  const w = await workspace(t);
  await deployed(w, 'default');
  const byHand = "// By hand.\nexport default { name: 'Sub', nodes: [{ id: 'id-Set', name: 'Set', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters: {} }], connections: {} };\n";
  w.write('n8c/workflows/sub/metadata.json', '{"name":"Sub"}\n');
  w.write('n8c/workflows/sub/apply.ts', byHand);
  w.write('n8c/workflows/orphan/metadata.json', '{"name":"Orphan"}\n');
  w.write('n8c/workflows/orphan/apply.ts', "export default { name: 'Orphan', nodes: [], connections: {} };\n");
  await release(w, 'default', 'r1', { workflows: { sub: { ...subBody, settings: { executionOrder: 'v1', callerPolicy: 'workflowsFromSameOwner' } } } });
  await release(w, 'default', 'r2', { workflows: { sub: { ...subBody, settings: { timezone: 'Europe/Berlin' } } } });
  await w.cli('restore', 'r1');
  assert.equal(w.read('n8c/workflows/sub/apply.ts'), byHand);
  assert.deepEqual(list(w, 'workflows'), ['sub'], 'what the release does not have goes, as before');
  await w.cli('restore', 'r2');
  assert.match(w.read('n8c/workflows/sub/apply.ts'), /Europe\/Berlin/);
});

test('restore keeps the folder of every excluded workflow, credential and prompt, with --force too', async (t) => {
  const w = await workspace(t);
  await deployed(w, 'default');
  const secret = "throw new Error('excluded files are not read');\n";
  for (const kind of ['workflows', 'credentials', 'prompts']) {
    w.write(`n8c/${kind}/hidden/metadata.json`, '{"name":"Hidden"}\n');
    w.write(`n8c/${kind}/hidden/apply.ts`, secret);
  }
  overlay(w, 'default', { exclude: ['hidden'] });
  const cred = { name: 'Hidden', type: 'httpHeaderAuth' };
  await release(w, 'default', 'without', { workflows: { sub: subBody }, credentials: { other: cred }, prompts: { p1: promptBody(MAIN, SUB) } });
  await release(w, 'default', 'with', { workflows: { sub: subBody, hidden: subBody }, credentials: { other: cred, hidden: cred }, prompts: { p1: promptBody(MAIN, SUB), hidden: promptBody(MAIN, 'x') } });
  for (const ref of ['without', 'with']) {
    for (const force of [[], ['--force']]) {
      const out = await w.cli('restore', ref, ...force);
      for (const kind of ['workflows', 'credentials', 'prompts']) assert.equal(w.read(`n8c/${kind}/hidden/apply.ts`), secret, `${ref} ${force} ${kind}`);
      assert.doesNotMatch(out, /hidden|Hidden/);
    }
  }
});

test('from prod, restore writes nothing without --force and says what differs; --force writes tokens, never prod\'s IDs', async (t) => {
  const w = await workspace(t);
  await deployed(w, 'default');
  const { mainId, subId } = await deployed(w, 'prod');
  await w.cli('pull', '-y');
  const prodMain = { ...mainBody(subId), name: 'Main in prod' };
  await release(w, 'prod', 'r1', { workflows: { main: prodMain, sub: subBody }, prompts: { p1: promptBody(mainId, subId) } });
  const before = w.files();
  const out = await w.cli('-e', 'prod', 'restore', 'r1');
  assert.deepEqual(w.files(), before);
  assert.match(out, /nothing was restored: "prod" is not the default environment/);
  assert.match(out, /\[main\] {2}Main: differs from the release in name/);
  assert.doesNotMatch(out, /\[sub\]|restored workflow/);
  assert.match(await w.fails('-e', 'prod', 'restore', 'r1', '--apply'), /restore --apply deploys the files it restored.*add --force/);

  await w.cli('-e', 'prod', 'restore', 'r1', '--force');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /Main in prod/);
  assert.ok(!Object.values(w.files()).some((text) => /Prod(Main|Sub)0/.test(text)));
  assert.match(w.read('n8c/prompts/p1/apply.ts'), /"workflow": "\{\{n8c:workflow:main\}\}"/);
});

test('a kind that cannot be restored leaves the files of every kind as they were', async (t) => {
  const w = await workspace(t);
  await deployed(w, 'default');
  await w.cli('pull', '-y');
  const before = w.files();
  const unmapped = { ...subBody, name: 'Changed', nodes: [node('N', {}, { credentials: { slackApi: { id: 'RAW1', name: 'Slack' } } })] };
  await release(w, 'default', 'r1', { prompts: { p1: promptBody(MAIN, 'changed') }, workflows: { sub: unmapped } });
  assert.match(await w.fails('restore', 'r1'), /credential RAW1 \(Slack\) has no localId mapping/);
  assert.deepEqual(w.files(), before);
  await release(w, 'default', 'r2', { workflows: { sub: { ...subBody, name: 'Changed' } }, prompts: { p1: promptBody(MAIN, 'changed') } });
  // The disk fails at the last of the files, of the second kind.
  const real = fsMod.renameSync;
  const mock = t.mock.method(fsMod, 'renameSync', (from: string, to: string) => {
    if (/prompts[\\/]p1$/.test(to)) throw new Error('disk full');
    return real(from, to);
  });
  syncBuiltinESMExports();
  try { assert.match(await w.fails('restore', 'r2'), /disk full/); } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(w.files(), before);
});

test('restore --apply deploys what it restored', async (t) => {
  const w = await workspace(t, { workflowRefs: 'token' });
  await deployed(w, 'default');
  await release(w, 'default', 'r1', { workflows: { main: { ...mainBody(SUB), name: 'Main as it was' }, sub: subBody } });
  await w.cli('restore', 'r1', '--apply');
  const row = w.n8n.default.workflows.get(MAIN);
  assert.equal(row.name, 'Main as it was');
  assert.equal(row.settings.errorWorkflow, SUB);
});

test('restore names the nodes a src/ unit overrides only for the workflows it restored', async (t) => {
  const w = await workspace(t);
  await deployed(w, 'default');
  w.write('src/table/metadata.json', '{"target":"id-Table"}\n');
  w.write('src/table/code.ts', 'return [2];\n');
  await release(w, 'default', 'r1', { workflows: { main: mainBody(SUB) } });
  assert.match(await w.cli('restore', 'r1'), /Main → Table/);
  overlay(w, 'default', { exclude: ['main'] });
  assert.doesNotMatch(await w.cli('restore', 'r1'), /Main → Table/);
});

test('a prompt of a workflow that is gone: its raw ID is never turned into a token, and never leaves its environment', async (t) => {
  const w = await workspace(t, { workflowRefs: 'token' });
  await deployed(w, 'default');
  await deployed(w, 'prod');
  await release(w, 'default', 'd1', { prompts: { p1: promptBody('DefGone000000000', 'x') } });
  await release(w, 'prod', 'r1', { prompts: { p2: promptBody('ProdGone00000000', 'x') } });
  await w.cli('restore', 'd1');
  assert.match(w.read('n8c/prompts/p1/apply.ts'), /"workflow": "DefGone000000000"/);
  const out = await w.cli('-e', 'prod', 'restore', 'r1', '--force');
  assert.deepEqual(list(w, 'prompts'), ['p1']);
  assert.match(out, /prompt {2}p2: not written, because IDs of this environment's n8n would go into the shared files: "ProdGone00000000" in source\.workflow/);
});

// --apply deploys the files as they are after the restore: one it left alone would
// deploy the current version of that entity, not the release's.
test('restore --apply stops before it plans when restore left files alone, and says what to do; --force restores and applies them', async (t) => {
  const w = await workspace(t);
  await deployed(w, 'default');
  await w.cli('pull', '-y');
  w.variable('default', 'NAME', 'Main');
  w.write('n8c/workflows/main/apply.ts', "export default ({ vars }) => ({ name: vars.require('NAME'), nodes: [], connections: {} });\n");
  w.write('n8c/workflows/sub/apply.ts', "export default { name: 'Sub now', nodes: [], connections: {} };\n");
  overlay(w, 'default', { active: { sub: false } });
  await release(w, 'default', 'r1', { workflows: { main: { ...mainBody(SUB), name: 'Main as it was' }, sub: subBody }, prompts: { p1: promptBody(MAIN, SUB) } });
  const sent = () => w.n8n.default.calls.filter((c) => c.method !== 'GET');
  w.n8n.default.calls.length = 0;

  const out = await w.cli('restore', 'r1', '--apply');
  assert.equal(process.exitCode, 1);
  assert.deepEqual(sent(), [], 'nothing is sent to n8n');
  assert.doesNotMatch(out, /Plan:|Apply complete/);
  assert.match(out, /! not restored:\n {4}workflow {2}\[main\] {2}Main: [^\n]*its source reads vars\n {4}workflow {2}\[sub\] {2}Sub: [^\n]*n8c\.overlay\.default\.ts changes it/);
  assert.match(out, /restore --apply stopped before it planned or applied anything: applying now would deploy the current files of what is listed above, not the release's\.\n {2}The files restore wrote stay written\. Run `n8c restore r1 --apply --force`, or edit those files by hand, then run `n8c plan` and `n8c apply`\./);
  assert.match(w.read('n8c/prompts/p1/apply.ts'), /Hand over to/, 'what restore wrote stays written');
  assert.equal(w.n8n.default.workflows.get(MAIN).name, 'Main');

  process.exitCode = undefined;
  const forced = await w.cli('restore', 'r1', '--apply', '--force');
  assert.doesNotMatch(forced, /stopped before/);
  assert.match(forced, /Apply complete: \d+ applied, 0 failed\./, forced);
  assert.equal(process.exitCode, undefined);
  assert.equal(w.n8n.default.workflows.get(MAIN).name, 'Main as it was');
  assert.equal(w.n8n.default.workflows.get(SUB).name, 'Sub');
});

test('restore refuses a database that holds only another environment\'s IDs, before it writes a file', async (t) => {
  const w = await workspace(t);
  await deployed(w, 'default');
  await w.cli('pull', '-y');
  await release(w, 'default', 'r1', { workflows: { main: { ...mainBody(SUB), name: 'Main as it was' }, sub: subBody } });
  w.variable('prod', 'SQLITE_PATH', 'default.sqlite');
  const before = w.files();
  assert.match(await w.fails('-e', 'prod', 'restore', 'r1', '--force'), /this database holds the n8n IDs of "default" and none of "prod"/);
  assert.deepEqual(w.files(), before);
});

test('restore --apply from an environment that shares its database warns once', async (t) => {
  const w = await workspace(t);
  await deployed(w, 'default');
  const { mainId, subId } = await deployed(w, 'prod');
  w.variable('prod', 'SQLITE_PATH', 'default.sqlite');
  await w.store('default', (s) => s.withTransaction((x) => s.putDefinitions('prod', 'workflows', { main: mainId, sub: subId }, x)));
  await release(w, 'default', 'r1', { workflows: { main: { ...mainBody('{{n8c:workflow:sub}}'), name: 'Main as it was' }, sub: subBody } });
  const out = await w.cli('-e', 'prod', 'restore', 'r1', '--force', '--apply');
  assert.equal(out.match(/environment "prod" shares this database with "default"/g)?.length, 1, out);
  assert.equal(w.n8n.prod.workflows.get(mainId).name, 'Main as it was');
  assert.match(await w.cli('-e', 'prod', 'restore', 'r1'), /shares this database with "default"/, 'plain restore warns too');
});
