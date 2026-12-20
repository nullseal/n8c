import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCurrent } from '../src/engine/transfer.ts';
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
