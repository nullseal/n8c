import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsMod, { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/store/memory.ts';
import { exportDocs, exportVersion } from '../src/engine/transfer.ts';
import { entityByKind } from '../src/entities/index.ts';
import { checksum } from '../src/checksum.ts';
import { createVars } from '../src/vars.ts';
import { node } from './helpers/workspace.ts';

// How pull and restore change files on disk: what they may never touch, and that a
// failure leaves everything as it was. The engine alone, with the in-memory store,
// which unlike SQLite also holds prompt contents.

const KINDS = ['workflows', 'credentials', 'prompts', 'promptContents'];
const dirOf = (kind: string) => (kind === 'promptContents' ? 'prompt-contents' : kind);
const bodyOf = (kind: string, id: string): any => ({
  workflows: { name: id, nodes: [node('Set')], connections: {} },
  credentials: { name: id, type: 'httpHeaderAuth' },
  prompts: { content: `text of ${id}`, type: 'system' },
  promptContents: { key: id, content: `text of ${id}` },
} as Record<string, any>)[kind];
const docOf = (kind: string, id: string) => ({ localId: id, name: id, body: bodyOf(kind, id), checksum: checksum(bodyOf(kind, id)) });

function engine(t: any, overlay?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'n8c-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'n8c');
  const write = (file: string, text: string) => { mkdirSync(join(dir, file, '..'), { recursive: true }); writeFileSync(join(dir, file), text); };
  mkdirSync(root);
  if (overlay) write('n8c.overlay.default.ts', overlay);
  const store = new MemoryStore();
  const ctx: any = {
    env: 'default', encrypted: false, isDefaultEnv: true, projectDir: dir,
    files: { env: 'default', vars: createVars({}, 'the env file') },
    getDefinitions: (k: string) => store.getDefinitions('default', k),
  };
  return { dir, root, write, store, ctx };
}
const folders = (root: string, kind: string) => readdirSync(join(root, dirOf(kind))).sort();
const snapshot = (root: string): Record<string, string> => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name), fsMod.readFileSync(join(e.parentPath, e.name), 'utf8')]));

// A folder that must survive as it is: evaluating it fails, so nothing uses its content.
const ONLY_HERE = "throw new Error('excluded files are not evaluated');\n";

for (const kind of KINDS) {
  test(`${kind}: what the overlay excludes keeps its folder when the kind is exported or restored`, async (t) => {
    const { root, write, store, ctx } = engine(t, "export default { exclude: ['prod-only'] };\n");
    const d = dirOf(kind);
    write(`n8c/${d}/prod-only/metadata.json`, '{"name":"Only in production"}\n');
    write(`n8c/${d}/prod-only/apply.ts`, ONLY_HERE);
    write(`n8c/${d}/gone/metadata.json`, '{"name":"gone"}\n');
    const check = (what: string) => {
      assert.deepEqual(folders(root, kind), ['kept', 'prod-only'], `${what}: the orphan goes, the excluded folder stays`);
      assert.equal(fsMod.readFileSync(join(root, d, 'prod-only', 'apply.ts'), 'utf8'), ONLY_HERE, what);
    };
    await exportDocs(entityByKind[kind], root, [docOf(kind, 'kept')], ctx);
    check('not on n8n');
    await exportDocs(entityByKind[kind], root, [docOf(kind, 'kept'), docOf(kind, 'prod-only')], ctx);
    check('on n8n too');
    await store.withTransaction((s) => store.createSnapshot(kind, 'v1', [docOf(kind, 'kept'), docOf(kind, 'prod-only')], 'x', s));
    await exportVersion(store, entityByKind[kind], root, 'v1', ctx);
    check('restored');
  });
}

test('a workflow that cannot be exported leaves every folder of the kind as it was', async (t) => {
  const { root, write, ctx } = engine(t);
  for (const id of ['first', 'orphan']) {
    write(`n8c/workflows/${id}/metadata.json`, `{"name":"${id}"}\n`);
    write(`n8c/workflows/${id}/apply.ts`, `export default { name: '${id}', nodes: [], connections: {} }; // by hand\n`);
  }
  const before = snapshot(root);
  const unmapped = { ...docOf('workflows', 'second'), body: { name: 'second', nodes: [node('Call', {}, { credentials: { slackApi: { id: 'RAW1', name: 'Slack' } } })], connections: {} } };
  await assert.rejects(exportDocs(entityByKind.workflows, root, [docOf('workflows', 'first'), unmapped], ctx), /credential RAW1 \(Slack\) has no localId mapping/);
  assert.deepEqual(snapshot(root), before);
});

function failingFs(t: any, method: 'writeFileSync' | 'renameSync', fails: (path: string, n: number) => boolean) {
  const real: any = fsMod[method];
  let n = 0;
  const mock = t.mock.method(fsMod, method, (...a: any[]) => {
    if (fails(String(a[0]), ++n)) throw new Error(`disk full (${n})`);
    return real(...a);
  });
  syncBuiltinESMExports();
  return () => { mock.mock.restore(); syncBuiltinESMExports(); };
}
function threeWorkflows(write: (file: string, text: string) => void) {
  for (const id of ['first', 'second', 'orphan']) {
    write(`n8c/workflows/${id}/metadata.json`, `{"name":"${id}"}\n`);
    write(`n8c/workflows/${id}/apply.ts`, `export default { name: 'old ${id}', nodes: [], connections: {} }; // by hand\n`);
  }
}

// Every rename of the swap in turn, so no moment of it can lose a folder.
const faults: [string, 'writeFileSync' | 'renameSync', (p: string, n: number) => boolean][] = [
  ['writing the second workflow', 'writeFileSync', (p) => /second.*apply\.ts$/.test(p)],
  ...[1, 2, 3, 4, 5].map((at): [string, 'renameSync', (p: string, n: number) => boolean] => [`moving folders (move ${at})`, 'renameSync', (_p, n) => n === at]),
];
for (const [what, method, fails] of faults) {
  test(`a disk error while ${what} puts every folder back and leaves nothing behind`, async (t) => {
    const { root, write, ctx } = engine(t);
    threeWorkflows(write);
    const before = snapshot(root);
    const stop = failingFs(t, method, fails);
    try {
      await assert.rejects(exportDocs(entityByKind.workflows, root, [docOf('workflows', 'first'), docOf('workflows', 'second')], ctx), /disk full/);
    } finally { stop(); }
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(readdirSync(root), ['workflows'], 'no working folder stays behind');
  });
}

test('when the folders cannot be put back either, the error says where they are, and they are there', async (t) => {
  const { root, write, ctx } = engine(t);
  threeWorkflows(write);
  const old = snapshot(root);
  const stop = failingFs(t, 'renameSync', (_p, n) => n >= 2);
  let message = '';
  try {
    await assert.rejects(exportDocs(entityByKind.workflows, root, [docOf('workflows', 'first'), docOf('workflows', 'second')], ctx), (e: any) => { message = e.message; return true; });
  } finally { stop(); }
  const [, kept] = /^disk full \(2\).* (\S+): move them back by hand$/s.exec(message) ?? [];
  assert.ok(kept, message);
  const all = Object.values({ ...snapshot(root), ...snapshot(join(root, '..', kept)) });
  for (const text of Object.values(old)) assert.ok(all.includes(text), 'no file is lost');
});
