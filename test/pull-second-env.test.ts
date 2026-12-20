import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsMod, { rmSync, readdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { workspace, node, agent, call, code, type EnvName, type Workspace } from './helpers/workspace.ts';

// The same project in two environments: what a pull from each writes to the files they
// share, how a prompt keeps its folder between them, and the list of n8n IDs.

const overlay = (w: Workspace, env: EnvName, value: unknown) => w.write(`n8c.overlay.${env}.ts`, `export default ${JSON.stringify(value)};\n`);
const list = (w: Workspace, kind: string) => readdirSync(join(w.dir, 'n8c', kind)).sort();

// Main calls Sub, in `env`, with that environment's IDs.
async function mainAndSub(w: Workspace, env: EnvName, main: any = {}) {
  const [mainId, subId] = env === 'default' ? ['DefMain000000000', 'DefSub0000000000'] : ['ProdMain00000000', 'ProdSub000000000'];
  await w.workflow(env, subId, { name: 'Sub', nodes: [node('Set')] }, 'sub');
  return w.workflow(env, mainId, {
    name: 'Main', settings: { executionOrder: 'v1', errorWorkflow: subId },
    nodes: [call('Call', subId, 'Sub'), agent('Agent', `Hand over to ${subId}.`), code('Table', `return { sub: '${subId}' };`)], ...main,
  }, 'main');
}

// ---- the list of n8n IDs ----------------------------------------------------------

test('a pull from the default environment writes n8c/workflow-ids.json, sorted, and only when it changed', async (t) => {
  const w = await workspace(t);
  await w.workflow('default', 'ZLast00000000000', { name: 'Last', nodes: [] }, 'a-folder');
  await w.workflow('default', 'AFirst0000000000', { name: 'First', nodes: [] }, 'z-folder');
  await w.cli('pull', '-y', '--no-export');
  assert.throws(() => w.read('n8c/workflow-ids.json'), /ENOENT/, 'not with --no-export');
  await w.cli('pull', '-y');
  assert.equal(w.read('n8c/workflow-ids.json'), '{\n  "AFirst0000000000": "z-folder",\n  "ZLast00000000000": "a-folder"\n}\n');
  // Every file is put in place by a rename.
  const renames = t.mock.method(fsMod, 'renameSync');
  syncBuiltinESMExports();
  try { await w.cli('pull', '-y'); } finally { renames.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(renames.mock.callCount(), 0, 'nothing is written when it says the same');
  w.n8n.default.workflows.delete('AFirst0000000000');
  await w.cli('pull', '-y');
  assert.equal(w.read('n8c/workflow-ids.json'), '{\n  "ZLast00000000000": "a-folder"\n}\n');
});

test('workflow-ids.json keeps an excluded workflow, so references to it can still be read', async (t) => {
  const w = await workspace(t);
  await mainAndSub(w, 'default');
  overlay(w, 'default', { exclude: ['sub'] });
  w.n8n.default.workflows.delete('DefSub0000000000');
  await w.cli('pull', '-y');
  assert.deepEqual(JSON.parse(w.read('n8c/workflow-ids.json')), { DefMain000000000: 'main', DefSub0000000000: 'sub' });
});

// ---- a pull from another environment ----------------------------------------------

for (const workflowRefs of ['id', 'token'] as const) {
  test(`workflowRefs "${workflowRefs}": a pull from prod updates its IDs and database, changes no file and reports only what differs`, async (t) => {
    const w = await workspace(t, { workflowRefs });
    await mainAndSub(w, 'default');
    const row = await mainAndSub(w, 'prod');
    await w.cli('pull', '-y');
    const before = w.files('.');
    const inStep = await w.cli('-e', 'prod', 'pull');
    assert.match(inStep, /no file was changed: "prod" is not the default environment/);
    assert.doesNotMatch(inStep, /differ:/, 'prod has the same workflows with its own IDs');
    const changed = () => Object.entries(w.files('.')).filter(([f, text]) => !f.endsWith('.sqlite') && before[f] !== text).map(([f]) => f);
    assert.deepEqual(changed(), []);
    await w.store('prod', async (s) => {
      assert.deepEqual(await s.getDefinitions('prod', 'workflows'), { main: 'ProdMain00000000', sub: 'ProdSub000000000' });
      assert.deepEqual((await s.getLive('workflows')).map((d) => d.localId).sort(), ['main', 'sub']);
      assert.ok(!JSON.stringify((await s.getLive('workflows')).map((d) => d.body)).includes('ProdSub'), 'documents hold tokens, not prod\'s IDs');
    });

    row.nodes[2].parameters.jsCode = 'return {};';
    row.settings.timezone = 'Europe/Berlin';
    await w.workflow('prod', 'ProdOnly00000000', { name: 'Only in prod', nodes: [node('Set')] }, 'only-prod');
    w.n8n.prod.workflows.delete('ProdSub000000000');
    const out = await w.cli('-e', 'prod', 'pull');
    assert.deepEqual(changed(), []);
    assert.match(out, /the files and "prod" differ:/);
    assert.match(out, /\[main\] {2}Main: differs from n8n in .*Table.*settings\.timezone/);
    assert.match(out, /\[only-prod\] {2}Only in prod: on n8n, with no files/);
    assert.match(out, /\[sub\] {2}Sub: not on n8n/);
    assert.deepEqual(list(w, 'workflows'), ['main', 'sub']);
  });
}

test('pull --force from prod writes the shared files with tokens, whatever workflowRefs says, and deletes none', async (t) => {
  const w = await workspace(t);
  await mainAndSub(w, 'default');
  await w.cli('pull', '-y');
  const row = await mainAndSub(w, 'prod', { name: 'Main of prod' });
  row.nodes.push(node('List', { workflowIds: ['ProdSub000000000'] }));
  await w.workflow('prod', 'ProdOnly00000000', { name: 'Only in prod', nodes: [agent('Other', 'See ProdMain00000000.')] }, 'only-prod');
  w.write('n8c/workflows/default-only/metadata.json', '{"name":"Default only"}\n');
  w.write('n8c/workflows/default-only/apply.ts', "export default { name: 'Default only', nodes: [], connections: {} };\n");
  assert.match(await w.fails('-e', 'prod', 'pull', '--force'), /-y\/--yes/, 'it overwrites files, so it asks');
  const out = await w.cli('-e', 'prod', 'pull', '--force', '-y');
  assert.deepEqual(list(w, 'workflows'), ['default-only', 'main', 'only-prod', 'sub']);
  assert.match(out, /\[default-only\] {2}Default only: not on n8n/);
  assert.match(w.read('n8c/workflows/main/apply.ts'), /Main of prod/);
  assert.match(w.read('n8c/workflows/main/apply.ts'), /"workflowIds": \[\s+"\{\{n8c:workflow:sub\}\}"/);
  assert.ok(!Object.values(w.files()).some((text) => /Prod(Main|Sub|Only)0/.test(text)), 'no ID of prod in any shared file');
  assert.equal(JSON.parse(w.read('n8c/workflow-ids.json')).ProdMain00000000, undefined, 'the list is the default environment\'s');
  assert.match(await w.cli('-e', 'prod', 'plan'), /Plan: 1 to create, 0 to update/);
});

test('pull --force from prod leaves a workflow alone when one of prod\'s IDs would stay in it', async (t) => {
  const w = await workspace(t);
  await mainAndSub(w, 'default');
  await w.cli('pull', '-y');
  const before = w.files('n8c/workflows');
  await mainAndSub(w, 'prod', { nodes: [call('Call', 'ProdGone00000000', 'Deleted since'), node('Api', { workflowId: 'ProdSub000000000' }, { type: 'n8n-nodes-base.n8n' })] });
  const out = await w.cli('-e', 'prod', 'pull', '--force', '-y');
  assert.deepEqual(w.files('n8c/workflows'), before);
  assert.match(out, /\[main\] {2}Main: not written, because IDs of this environment's n8n would go into the shared files: "ProdGone00000000" in node "Call" \(nodes\[0\]\.parameters\.workflowId\.value\); "ProdSub000000000" in node "Api"/);
});

test('a pull from prod without --force writes no types file and no tsconfig either', async (t) => {
  const w = await workspace(t);
  await mainAndSub(w, 'prod');
  await w.cli('-e', 'prod', 'pull');
  assert.deepEqual(readdirSync(w.dir).filter((f) => f === 'tsconfig.json' || f === 'n8c'), []);
});

test('a pull refuses a database that holds only another environment\'s IDs, before it changes anything', async (t) => {
  const w = await workspace(t);
  await mainAndSub(w, 'default');
  await w.cli('pull', '-y');
  await mainAndSub(w, 'prod');
  w.variable('prod', 'SQLITE_PATH', 'default.sqlite');
  assert.match(await w.fails('-e', 'prod', 'pull'), /this database holds the n8n IDs of "default" and none of "prod"/);
  assert.deepEqual(await w.store('default', (s) => s.getDefinitions('prod', 'workflows')), {});
});

test('an overlay that cannot be read stops a pull before it changes anything', async (t) => {
  const w = await workspace(t);
  await mainAndSub(w, 'default');
  w.write('n8c.overlay.default.ts', 'export default { exclud: [] };\n');
  assert.match(await w.fails('pull', '-y'), /n8c\.overlay\.default\.ts/);
  assert.deepEqual(await w.store('default', (s) => s.getLive('workflows')), []);
});

test('without n8c/workflow-ids.json, a pull from prod refuses files that hold raw IDs before it changes anything; with tokens only it pulls', async (t) => {
  for (const workflowRefs of ['id', 'token'] as const) {
    await t.test(workflowRefs, async (st) => {
      const w = await workspace(st as any, { workflowRefs });
      await mainAndSub(w, 'default');
      await mainAndSub(w, 'prod');
      await w.cli('pull', '-y');
      rmSync(join(w.dir, 'n8c', 'workflow-ids.json')); // a project from before 0.6.0
      const before = w.files('n8c');
      if (workflowRefs === 'token') {
        await w.cli('-e', 'prod', 'pull', '--force', '-y');
        assert.equal(list(w, 'prompts').length, 1, 'the prompt keeps its one folder');
        return;
      }
      for (const force of [[], ['--force']]) {
        const out = await w.fails('-e', 'prod', 'pull', '-y', ...force);
        assert.match(out, /n8c\/workflow-ids\.json is missing, and the files name workflows by the default environment's n8n IDs/);
        assert.match(out, /prompts\/[^:]+: source\.workflow "DefMain000000000"/);
        assert.match(out, /workflows\/main: .*"DefSub0000000000"/);
        assert.match(out, /— run `n8c pull` in the default environment first, which writes it\. Nothing was changed\. Where the files hold them:\n/);
        assert.deepEqual(w.files('n8c'), before);
        assert.deepEqual(await w.store('prod', async (s) => [await s.getLive('workflows'), await s.getLive('prompts')]), [[], []], 'nothing was written to the database');
      }
    });
  }
});

// ---- prompts keep their folder ----------------------------------------------------

const promptFolder = (w: Workspace) => { const ids = list(w, 'prompts'); assert.equal(ids.length, 1, ids.join()); return ids[0]; };

for (const workflowRefs of ['id', 'token'] as const) {
  test(`workflowRefs "${workflowRefs}": a prompt keeps its folder in both environments, with a fresh database, and after workflowRefs changes`, async (t) => {
    const w = await workspace(t, { workflowRefs });
    await mainAndSub(w, 'default');
    await mainAndSub(w, 'prod');
    await w.cli('pull', '-y');
    const id = promptFolder(w);
    const source = workflowRefs === 'token' ? '{{n8c:workflow:main}}' : 'DefMain000000000';
    assert.ok(w.read(`n8c/prompts/${id}/apply.ts`).includes(`"workflow": "${source}"`));

    await w.cli('-e', 'prod', 'pull');
    const inProd = await w.store('prod', (s) => s.getLive('prompts'));
    assert.deepEqual(inProd.map((d) => d.localId), [id], 'prod\'s database had never seen it: the files say which it is');
    assert.equal((inProd[0].resolved as any).content, 'Hand over to ProdSub000000000.', 'its live copy holds prod\'s ID');
    assert.doesNotMatch(await w.cli('-e', 'prod', 'plan'), /~ prompt/);

    await w.cli('-e', 'prod', 'pull', '--force', '-y');
    assert.equal(promptFolder(w), id);

    // The database is gone; only the files remember.
    rmSync(join(w.dir, 'default.sqlite'));
    await w.cli('init', '--db-only');
    await mainAndSub(w, 'default');
    await w.cli('pull', '-y');
    assert.equal(promptFolder(w), id);

    w.write('n8c.config.json', JSON.stringify({ workflowRefs: workflowRefs === 'token' ? 'id' : 'token' }));
    w.n8n.default.workflows.get('DefMain000000000').nodes[1].parameters.options.systemMessage = 'A new text for DefSub0000000000.';
    await w.cli('pull', '-y');
    assert.equal(promptFolder(w), id);
    const text = w.read(`n8c/prompts/${id}/apply.ts`);
    assert.ok(text.includes(workflowRefs === 'token' ? 'A new text for DefSub0000000000.' : 'A new text for {{n8c:workflow:sub}}.'), text);
    assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update/);
  });
}

test('a prompt written by hand with a bare localId or a token keeps its folder and its text', async (t) => {
  for (const workflow of ['main', '{{n8c:workflow:main}}', 'DefMain000000000']) {
    await t.test(workflow, async (st) => {
      const w = await workspace(st as any);
      await mainAndSub(w, 'default');
      const source = `const sub = '{{n8c:workflow:sub}}'; // by hand\nexport default { content: 'Hand over to ' + sub + '.', type: 'system', source: { workflow: '${workflow}', nodeName: 'Agent', nodeType: '@n8n/n8n-nodes-langchain.agent', index: 0 } };\n`;
      w.write('n8c/prompts/my-prompt/metadata.json', '{"name":"Mine"}\n');
      w.write('n8c/prompts/my-prompt/apply.ts', source);
      await w.cli('pull', '-y');
      assert.equal(promptFolder(w), 'my-prompt');
      assert.equal(w.read('n8c/prompts/my-prompt/apply.ts'), source);
      assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update/);
    });
  }
});

test('prompts of an excluded workflow keep their folders, whichever environment pulls', async (t) => {
  const w = await workspace(t, { workflowRefs: 'token' });
  await mainAndSub(w, 'default');
  await w.workflow('prod', 'ProdOnly00000000', { name: 'Only in prod', nodes: [agent('Other', 'Prod text')] }, 'only-prod');
  await w.cli('pull', '-y');
  await w.cli('-e', 'prod', 'pull', '--force', '-y');
  const ids = list(w, 'prompts');
  assert.equal(ids.length, 2);
  overlay(w, 'default', { exclude: ['only-prod'] });
  const before = w.files();
  for (const force of [[], ['--force']]) {
    const out = await w.cli('pull', '-y', ...force);
    assert.deepEqual(w.files(), before);
    assert.doesNotMatch(out, /Other|Only in prod/, 'and nothing is said about them');
  }
});

test('a pull from prod reports a file that cannot be evaluated there, and nothing about what prod excludes', async (t) => {
  const w = await workspace(t);
  await mainAndSub(w, 'default');
  await mainAndSub(w, 'prod');
  await w.cli('pull', '-y');
  w.write('n8c/workflows/main/apply.ts', "export default ({ vars }) => ({ name: vars.require('NAME'), nodes: [], connections: {} });\n");
  overlay(w, 'prod', { exclude: ['sub'] });
  w.n8n.prod.workflows.get('ProdSub000000000').name = 'Sub changed';
  const out = await w.cli('-e', 'prod', 'pull');
  assert.match(out, /\[main\] {2}Main: kept, because its files cannot be evaluated/);
  assert.doesNotMatch(out, /\[sub\]/);
});
