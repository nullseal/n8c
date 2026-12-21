import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodeModule, { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readCurrent } from '../src/engine/transfer.ts';
import { readEntity } from '../src/layout.ts';
import type { EntityContext } from '../src/entities/types.ts';

// readCurrent records which of env, process.env and vars a source reads, by
// recording the reads: a file that names process.env only in a comment reads nothing.

const ctx: EntityContext = { env: 'default', encrypted: false, getDefinitions: async () => ({}) };
const SOURCES: Record<string, string> = {
  dot: "export default { name: 'Dot', type: 'httpHeaderAuth', data: { value: process.env.N8C_TEST_TOKEN } };\n",
  in: "export default () => ({ name: 'In', type: 'httpHeaderAuth', data: { set: 'N8C_TEST_TOKEN' in process.env } });\n",
  spread: "export default () => ({ name: 'Spread', type: 'httpHeaderAuth', data: { n: Object.keys({ ...process.env }).length > 0 } });\n",
  both: "export default ({ vars }) => ({ name: 'Both', type: 'httpHeaderAuth', data: { value: process.env.N8C_TEST_TOKEN, url: vars.N8C_TEST_URL } });\n",
  comment: "// The secret could come from process.env.N8C_TEST_TOKEN.\nexport default { name: 'Comment', type: 'httpHeaderAuth' };\n",
  broken: "export default { name: process.env.N8C_TEST_TOKEN.trim(), type: 'httpHeaderAuth' };\n",
};

test('readCurrent records a read of process.env, at the same time for several files, and puts process.env back as it was', async () => {
  const root = mkdtempSync(join(tmpdir(), 'n8c-read-current-'));
  try {
    for (const [id, source] of Object.entries(SOURCES)) {
      mkdirSync(join(root, 'credentials', id), { recursive: true });
      writeFileSync(join(root, 'credentials', id, 'metadata.json'), `{ "name": "${id}" }\n`);
      writeFileSync(join(root, 'credentials', id, 'apply.ts'), source);
    }
    const before = Object.getOwnPropertyDescriptor(process, 'env');
    const read = await Promise.all(Object.keys(SOURCES).map((id) => readCurrent(root, 'credentials', id, ctx, undefined)));
    assert.deepEqual(Object.fromEntries(read.map((c) => [c.localId, c.reads])), {
      dot: ['process.env'], in: ['process.env'], spread: ['process.env'], both: ['process.env', 'vars'], comment: [], broken: ['process.env'],
    });
    assert.match(read.find((c) => c.localId === 'broken')!.error!, /trim/);
    assert.deepEqual(Object.getOwnPropertyDescriptor(process, 'env'), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('readCurrent records a read that asks only whether process.env has a variable, and a source may still set one that is already set', async () => {
  const root = mkdtempSync(join(tmpdir(), 'n8c-read-current-'));
  const saved = process.env.N8C_TEST_SET;
  process.env.N8C_TEST_SET = 'before';
  try {
    const sources: Record<string, string> = {
      own: "export default { name: 'Own', type: 'httpHeaderAuth', data: { set: Object.prototype.hasOwnProperty.call(process.env, 'N8C_TEST_TOKEN') } };\n",
      hasOwn: "export default { name: 'HasOwn', type: 'httpHeaderAuth', data: { set: Object.hasOwn(process.env, 'N8C_TEST_TOKEN') } };\n",
      sets: "process.env.N8C_TEST_SET = 'after';\nexport default { name: 'Sets', type: 'httpHeaderAuth' };\n",
    };
    for (const [id, source] of Object.entries(sources)) {
      mkdirSync(join(root, 'credentials', id), { recursive: true });
      writeFileSync(join(root, 'credentials', id, 'metadata.json'), `{ "name": "${id}" }\n`);
      writeFileSync(join(root, 'credentials', id, 'apply.ts'), source);
    }
    const read = [];
    for (const id of Object.keys(sources)) read.push(await readCurrent(root, 'credentials', id, ctx, undefined));
    assert.deepEqual(Object.fromEntries(read.map((c) => [c.localId, [c.reads, c.error]])), {
      own: [['process.env'], undefined], hasOwn: [['process.env'], undefined], sets: [[], undefined],
    });
    assert.equal(process.env.N8C_TEST_SET, 'after', 'the source set it, as it would outside a read');
  } finally {
    if (saved === undefined) delete process.env.N8C_TEST_SET; else process.env.N8C_TEST_SET = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

// A helper is loaded once per process, so a read it makes when it loads would be seen
// for the first file that imports it only. readCurrent loads the project's own modules
// afresh for each file, and a module it cannot load afresh counts as reading process.env.
const HELPERS: Record<string, string> = {
  'reads.ts': 'export const token = process.env.N8C_TEST_TOKEN;\n',
  'reads.js': 'export const token = process.env.N8C_TEST_TOKEN;\n',
  'reads.mjs': 'export const token = process.env.N8C_TEST_TOKEN;\n',
  'via.ts': "export { token } from './reads.ts';\n",
  'pure.ts': "(globalThis as any).n8cTestLoads = ((globalThis as any).n8cTestLoads ?? 0) + 1;\nexport const name = 'Pure';\n",
  'left.ts': "export { name } from './pure.ts';\n",
  'right.ts': "export { name } from './pure.ts';\n",
  'plain.cjs': "module.exports = { name: 'Plain' };\n",
};
const USING: Record<string, [string, string[]]> = {
  ts: ["import { token } from '../../lib/reads.ts';\nexport default { name: 'Ts', type: 'httpHeaderAuth', data: { token } };\n", ['process.env']],
  js: ["import { token } from '../../lib/reads.js';\nexport default { name: 'Js', type: 'httpHeaderAuth', data: { token } };\n", ['process.env']],
  mjs: ["import { token } from '../../lib/reads.mjs';\nexport default { name: 'Mjs', type: 'httpHeaderAuth', data: { token } };\n", ['process.env']],
  deep: ["import { token } from '../../lib/via.ts';\nexport default { name: 'Deep', type: 'httpHeaderAuth', data: { token } };\n", ['process.env']],
  later: ["export default async () => ({ name: 'Later', type: 'httpHeaderAuth', data: { token: (await import('../../lib/reads.ts')).token } });\n", ['process.env']],
  pure: ["import { name } from '../../lib/pure.ts';\nexport default { name, type: 'httpHeaderAuth' };\n", []],
  diamond: ["import { name } from '../../lib/left.ts';\nimport { name as same } from '../../lib/right.ts';\nexport default { name: name + same + (globalThis as any).n8cTestLoads, type: 'httpHeaderAuth' };\n", []],
  cjs: ["import plain from '../../lib/plain.cjs';\nexport default { name: plain.name, type: 'httpHeaderAuth' };\n", ['process.env']],
  required: ["import { createRequire } from 'node:module';\nconst plain = createRequire(import.meta.url)('../../lib/plain.cjs');\nexport default { name: plain.name, type: 'httpHeaderAuth' };\n", ['process.env']],
};

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'n8c-read-current-'));
  mkdirSync(join(root, 'lib'));
  for (const [file, source] of Object.entries(HELPERS)) writeFileSync(join(root, 'lib', file), source);
  for (const [id, [source]] of Object.entries(USING)) {
    mkdirSync(join(root, 'credentials', id), { recursive: true });
    writeFileSync(join(root, 'credentials', id, 'metadata.json'), `{ "name": "${id}" }\n`);
    writeFileSync(join(root, 'credentials', id, 'apply.ts'), source);
  }
  return root;
}
const expected = Object.fromEntries(Object.entries(USING).map(([id, [, reads]]) => [id, reads]));

test('readCurrent records a read that a helper makes when it loads, for every file that imports it, however deep', async () => {
  const root = project();
  delete (globalThis as any).n8cTestLoads;
  try {
    for (const round of ['one after another', 'again']) {
      const read = [];
      for (const id of Object.keys(USING)) read.push(await readCurrent(root, 'credentials', id, ctx, undefined));
      assert.deepEqual(Object.fromEntries(read.map((c) => [c.localId, c.error ?? c.reads])), expected, round);
    }
    const together = await Promise.all(Object.keys(USING).map((id) => readCurrent(root, 'credentials', id, ctx, undefined)));
    assert.deepEqual(Object.fromEntries(together.map((c) => [c.localId, c.error ?? c.reads])), expected, 'at the same time');
    // A helper two modules of one file import is one module for that file, and the
    // body comes from the shared one, loaded by now.
    const loads = (globalThis as any).n8cTestLoads;
    const diamond = await readCurrent(root, 'credentials', 'diamond', ctx, undefined);
    assert.equal((globalThis as any).n8cTestLoads, loads + 1, 'its own pure.ts, once for both modules that import it');
    assert.equal(diamond.body.name, 'PurePure' + loads);
  } finally { rmSync(root, { recursive: true, force: true }); delete (globalThis as any).n8cTestLoads; }
});

test('readCurrent evaluates a file with the helpers plan and apply share, then with its own to record their reads', async () => {
  const root = project();
  delete (globalThis as any).n8cTestLoads;
  const loads = () => (globalThis as any).n8cTestLoads;
  try {
    await readCurrent(root, 'credentials', 'pure', ctx, undefined);
    assert.equal(loads(), 2, 'the shared one, loaded on first use, and its own');
    for (let i = 0; i < 2; i++) await readEntity(root, 'credentials', 'pure');
    assert.equal(loads(), 2, 'plan and apply use the shared one');
    await readCurrent(root, 'credentials', 'pure', ctx, undefined);
    assert.equal(loads(), 3, 'only its own loads again');
  } finally { rmSync(root, { recursive: true, force: true }); delete (globalThis as any).n8cTestLoads; }
});

test('readCurrent gives the body plan and apply compute, with state another file put in a shared helper', async () => {
  const root = mkdtempSync(join(tmpdir(), 'n8c-read-current-'));
  try {
    mkdirSync(join(root, 'lib'));
    writeFileSync(join(root, 'lib', 'registry.ts'), 'export const names: Record<string, string> = {};\n');
    const sources: Record<string, string> = {
      fills: "import { names } from '../../lib/registry.ts';\nnames.api = 'example';\nexport default { name: 'Fills', type: 'httpHeaderAuth' };\n",
      soft: "import { names } from '../../lib/registry.ts';\nexport default { name: names.api ?? 'none', type: 'httpHeaderAuth' };\n",
      // Evaluated with a helper of its own, it throws: what it reads then is not known.
      hard: "import { names } from '../../lib/registry.ts';\nexport default { name: names.api.toUpperCase(), type: 'httpHeaderAuth' };\n",
    };
    for (const [id, source] of Object.entries(sources)) {
      mkdirSync(join(root, 'credentials', id), { recursive: true });
      writeFileSync(join(root, 'credentials', id, 'metadata.json'), `{ "name": "${id}" }\n`);
      writeFileSync(join(root, 'credentials', id, 'apply.ts'), source);
    }
    const read = [];
    for (const id of Object.keys(sources)) read.push(await readCurrent(root, 'credentials', id, ctx, undefined));
    assert.deepEqual(Object.fromEntries(read.map((c) => [c.localId, [c.body?.name, c.reads, c.error]])), {
      fills: ['Fills', [], undefined], soft: ['example', [], undefined], hard: ['EXAMPLE', ['process.env'], undefined],
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a module kept from an earlier readCurrent that imports a helper later loads it afresh for the read it runs in', async () => {
  const root = mkdtempSync(join(tmpdir(), 'n8c-read-current-'));
  try {
    mkdirSync(join(root, 'lib'));
    writeFileSync(join(root, 'lib', 'lazy.ts'), 'export const token = process.env.N8C_TEST_TOKEN;\n');
    writeFileSync(join(root, 'lib', 'keep.ts'), "(globalThis as any).n8cTestLater = () => import('./lazy.ts');\nexport const name = 'Keeps';\n");
    const sources: Record<string, string> = {
      keeps: "import { name } from '../../lib/keep.ts';\nexport default { name, type: 'httpHeaderAuth' };\n",
      calls: "export default async () => ({ name: 'Calls', type: 'httpHeaderAuth', data: { token: (await (globalThis as any).n8cTestLater()).token } });\n",
    };
    for (const [id, source] of Object.entries(sources)) {
      mkdirSync(join(root, 'credentials', id), { recursive: true });
      writeFileSync(join(root, 'credentials', id, 'metadata.json'), `{ "name": "${id}" }\n`);
      writeFileSync(join(root, 'credentials', id, 'apply.ts'), source);
    }
    await import(pathToFileURL(join(root, 'lib', 'lazy.ts')).href); // loaded already, as by a plan
    const read = [];
    for (const id of Object.keys(sources)) read.push(await readCurrent(root, 'credentials', id, ctx, undefined));
    assert.deepEqual(Object.fromEntries(read.map((c) => [c.localId, c.error ?? c.reads])), { keeps: [], calls: ['process.env'] });
  } finally { rmSync(root, { recursive: true, force: true }); delete (globalThis as any).n8cTestLater; }
});

test('without module hooks, readCurrent cannot tell what a helper reads, and counts every file as reading process.env', async (t) => {
  const root = project();
  const saved = nodeModule.registerHooks;
  t.after(() => { nodeModule.registerHooks = saved; syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); });
  (nodeModule as any).registerHooks = undefined;
  syncBuiltinESMExports();
  const read = await readCurrent(root, 'credentials', 'pure', ctx, undefined);
  assert.deepEqual([read.reads, read.error], [['process.env'], undefined]);
});
