import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checksum } from '../src/checksum.ts';
import { workspace, node, agent, type EnvName, type Workspace } from './helpers/workspace.ts';

// pull and restore with several environments, through the CLI: each environment has its
// own n8n and its own database, and they share the files.

const flag = (env: EnvName) => (env === 'default' ? [] : ['-e', env]);
const overlay = (w: Workspace, env: EnvName, value: unknown) => w.write(`n8c.overlay.${env}.ts`, `export default ${JSON.stringify(value)};\n`);

// ---- what the overlay excludes ----------------------------------------------------

for (const env of ['default', 'prod'] as const) {
  test(`${env}: pull keeps the recorded IDs and documents of what the overlay excludes, also when n8n does not list it`, async (t) => {
    const w = await workspace(t);
    const id = (what: string) => `${env === 'default' ? 'Def' : 'Prod'}${what}`.padEnd(16, '0');
    await w.workflow(env, id('Main'), { name: 'Main', nodes: [agent('Agent', 'You help.')] }, 'main');
    w.n8n[env].credentials.set(id('Cred'), { id: id('Cred'), name: 'Api', type: 'httpHeaderAuth', updatedAt: '2026-01-01T00:00:00.000Z' });
    const prompt = { key: 'hidden', content: 'text' };
    await w.store(env, (s) => s.withTransaction(async (x) => {
      await s.putDefinitions(env, 'workflows', { main: id('Main'), hidden: id('Hidden'), gone: id('Gone') }, x);
      await s.putDefinitions(env, 'credentials', { api: { id: id('Cred'), name: 'Api' }, hidden: { id: id('HiddenCred'), name: 'Hidden', updatedAt: 'then' }, gone: { id: id('GoneCred'), name: 'Gone' } }, x);
      for (const localId of ['hidden', 'gone']) {
        await s.upsertLive('prompts', [{ localId, name: localId, body: prompt, checksum: checksum(prompt) }], x);
        await s.upsertLive('workflows', [{ localId, name: localId, body: { name: localId }, checksum: 'x' }], x);
      }
    }));
    overlay(w, env, { exclude: ['hidden'] });
    for (const extra of [[], ['--no-export']]) {
      await w.cli(...flag(env), 'pull', '-y', ...extra);
      await w.store(env, async (s) => {
        assert.deepEqual(await s.getDefinitions(env, 'workflows'), { main: id('Main'), hidden: id('Hidden') }, 'what is gone and not excluded still goes');
        assert.deepEqual(await s.getDefinitions(env, 'credentials'), {
          api: { id: id('Cred'), name: 'Api', updatedAt: '2026-01-01T00:00:00.000Z' }, hidden: { id: id('HiddenCred'), name: 'Hidden', updatedAt: 'then' },
        });
        assert.deepEqual((await s.getLive('workflows')).map((d) => d.localId).sort(), ['hidden', 'main']);
        const prompts = await s.getLive('prompts');
        assert.deepEqual(prompts.filter((d) => ['hidden', 'gone'].includes(d.localId)).map((d) => [d.localId, d.body]), [['hidden', prompt]]);
        assert.equal(prompts.length, 2, 'and the one pulled from Main');
      });
    }
  });
}

test('pull: an excluded workflow gives up its recorded ID when n8n says another workflow has it', async (t) => {
  const w = await workspace(t);
  await w.workflow('default', 'DefMain000000000', { name: 'Main', nodes: [node('Set')], meta: { n8cLocalId: 'main' } }, 'hidden');
  overlay(w, 'default', { exclude: ['hidden'] });
  await w.cli('pull', '-y');
  assert.deepEqual(await w.store('default', (s) => s.getDefinitions('default', 'workflows')), { main: 'DefMain000000000' });
});

test('pull: a kind n8n has nothing of keeps its folders, also when the database keeps an excluded document', async (t) => {
  const w = await workspace(t);
  await w.workflow('default', 'DefMain000000000', { name: 'Main', nodes: [node('Set')] }, 'main');
  await w.store('default', (s) => s.withTransaction((x) => s.upsertLive('credentials', [{ localId: 'hidden', name: 'hidden', body: { name: 'hidden', type: 'httpHeaderAuth' }, checksum: 'x' }], x)));
  w.write('n8c/credentials/mine/metadata.json', '{"name":"mine"}\n');
  overlay(w, 'default', { exclude: ['hidden'] });
  const out = await w.cli('pull', '-y');
  assert.match(out, /pulled credential 0 /);
  assert.equal(w.read('n8c/credentials/mine/metadata.json'), '{"name":"mine"}\n');
});
