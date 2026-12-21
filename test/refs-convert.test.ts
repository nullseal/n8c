import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MemoryStore } from '../src/store/memory.ts';
import { convertRefs, literalRanges } from '../src/engine/refs-convert.ts';
import { createVars } from '../src/vars.ts';
import { workspace, node, type Workspace } from './helpers/workspace.ts';

// `n8c refs convert`: raw n8n IDs in the source text become tokens, and nothing else
// about the files changes.

const MAIN = 'DefMain000000000';
const SUB = 'DefSub0000000000';
const T = '{{n8c:workflow:sub}}';
const IDS = { [MAIN]: 'main', [SUB]: 'sub' };

// A project whose files were pulled from the default environment once and worked on by
// hand since. Only the ID list says which workflow an ID is.
async function project(t: any, files: Record<string, string>, config: Record<string, unknown> = {}): Promise<Workspace> {
  const w = await workspace(t, config);
  w.write('n8c/workflow-ids.json', JSON.stringify(IDS));
  w.write('n8c/workflows/sub/metadata.json', '{"name":"Sub"}\n');
  w.write('n8c/workflows/sub/apply.ts', "export default { name: 'Sub', nodes: [], connections: {} };\n");
  w.write('n8c/workflows/main/metadata.json', '{"name":"Main"}\n');
  for (const [file, text] of Object.entries(files)) w.write(`n8c/${file}`, text);
  return w;
}
const callOf = (value: string) => `{ id: 'c', name: 'Call', type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2, position: [0, 0], parameters: { workflowId: ${value} } }`;
const flow = (nodes: string, rest = '') => `export default { name: 'Main', nodes: [${nodes}], connections: {}${rest} };\n`;

const MAIN_SOURCE = `// Calls ${SUB} for every order.
const FALLBACK = '${SUB}';
/* ${SUB} */
const table = \`const flows = {
  orders: '${SUB}',   // by type
  again: "${SUB}",
};
return flows[$json.type] ?? \${JSON.stringify(FALLBACK)};\`;
export default {
  name:   'Main',
  nodes: [
    ${callOf(`{ __rl: true, value: '${SUB}', mode: 'list', cachedResultUrl: '/workflow/${SUB}', cachedResultName: 'Sub' }`)},
    { id: 't', name: 'Table', type: 'n8n-nodes-base.code', typeVersion: 2, position: [0, 0], parameters: { jsCode: table } },
    { id: 'a', name: 'Agent', type: 'x', typeVersion: 1, position: [0, 0], parameters: { text: 'First\\n${SUB} then {{n8c:workflow:sub}}, not x${SUB}' } },
  ],
  connections: {}, settings: { errorWorkflow: "${SUB}" },
};
`;
const MAIN_CONVERTED = MAIN_SOURCE
  .replace(`orders: '${SUB}'`, `orders: '${T}'`).replace(`again: "${SUB}"`, `again: "${T}"`)
  .replace(`value: '${SUB}'`, `value: '${T}'`).replace(`First\\n${SUB}`, `First\\n${T}`).replace(`errorWorkflow: "${SUB}"`, `errorWorkflow: "${T}"`);

test('IDs in nodes, settings and a Code node table become tokens; comments, a constant, the editor\'s cache and the formatting stay', async (t) => {
  const w = await project(t, { 'workflows/main/apply.ts': MAIN_SOURCE }, { sqlite: { file: 'x.sqlite' } });
  const calls = w.n8n.default.calls.length;
  const out = await w.cli('refs', 'convert');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), MAIN_CONVERTED);
  assert.equal(w.n8n.default.calls.length, calls, 'it never asks n8n');
  assert.match(out, /converted 1 file:\n {4}n8c\/workflows\/main\/apply\.ts: 5 IDs/);
  assert.match(out, /n8c\/workflows\/main\/apply\.ts:2: "DefSub0000000000" \(workflow "sub"\) is held in a constant/);
  assert.match(out, /workflow "main", node "Agent", parameters\.text: "DefSub0000000000"/, 'inside a longer word it cannot be replaced');
  assert.match(out, /n8c\.config\.json: workflowRefs is now "token"/);
  assert.deepEqual(JSON.parse(w.read('n8c.config.json')), { database: 'sqlite', sqlite: { file: 'x.sqlite' }, workflowRefs: 'token' });
  assert.equal(process.exitCode ?? 0, 0);
  // Again: nothing left that it would change.
  assert.match(await w.cli('refs', 'convert'), /no ID to convert/);
  assert.equal(w.read('n8c/workflows/main/apply.ts'), MAIN_CONVERTED);
});

test('both environments still send their own IDs after a conversion', async (t) => {
  const w = await project(t, { 'workflows/main/apply.ts': flow(callOf(`'${SUB}'`)) });
  for (const [env, id] of [['default', SUB], ['prod', 'ProdSub000000000']] as const) await w.workflow(env, id, { name: 'Sub', nodes: [] }, 'sub');
  for (const [env, id, sub] of [['default', MAIN, SUB], ['prod', 'ProdMain00000000', 'ProdSub000000000']] as const) {
    await w.workflow(env, id, { name: 'Main', nodes: [node('Call', { workflowId: sub }, { id: 'c', type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2 })] }, 'main');
  }
  await w.cli('refs', 'convert');
  assert.ok(w.read('n8c/workflows/main/apply.ts').includes(T));
  for (const env of [[], ['-e', 'prod']]) assert.match(await w.cli(...env, 'plan'), /Plan: 0 to create, 0 to update/);
});

test('--dry-run changes nothing, and says what would change in each file', async (t) => {
  const w = await project(t, { 'workflows/main/apply.ts': MAIN_SOURCE, 'workflows/main/metadata.json': `{"name":"Main","description":"See ${SUB}."}\n` });
  const before = w.files('.');
  const out = await w.cli('refs', 'convert', '--dry-run');
  assert.deepEqual(w.files('.'), before);
  assert.match(out, /would convert 2 files/);
  assert.match(out, /n8c\/workflows\/main\/apply\.ts: 5 IDs\n {8}line 5: DefSub0000000000 → \{\{n8c:workflow:sub\}\}\n {8}line 6: /);
  assert.match(out, /n8c\/workflows\/main\/metadata\.json: 1 ID\n {8}line 1: DefSub0000000000/);
  assert.match(out, /:2: "DefSub0000000000" \(workflow "sub"\) is held in a constant/);
  assert.doesNotMatch(out, /n8c\.config\.json: workflowRefs is now/);
});

test('an edit that changes what the file gives is put back, byte for byte, and workflowRefs stays', async (t) => {
  // The n8n API node keeps IDs as written, so a token there would reach n8n as text.
  const api = `{ id: 'n', name: 'Api', type: 'n8n-nodes-base.n8n', typeVersion: 1, position: [0, 0], parameters: { workflowId: '${SUB}' } }`;
  const bad = flow(`${callOf(`'${SUB}'`)}, ${api}`).replace(/\n/g, '\r\n');
  const w = await project(t, { 'workflows/main/apply.ts': bad, 'workflows/other/metadata.json': '{"name":"Other"}\n', 'workflows/other/apply.ts': flow(callOf(`'${SUB}'`)) });
  const config = w.read('n8c.config.json');
  const out = await w.cli('refs', 'convert');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), bad);
  assert.ok(w.read('n8c/workflows/other/apply.ts').includes(T), 'the other file is converted all the same');
  assert.match(out, /put back as it was:\n {4}n8c\/workflows\/main\/apply\.ts: with tokens it gives something else at nodes\[1\]\.parameters\.workflowId/);
  assert.match(out, /workflow "main", node "Call", parameters\.workflowId: "DefSub0000000000"/, 'its IDs are still listed');
  assert.match(out, /workflowRefs was not changed/);
  assert.equal(w.read('n8c.config.json'), config);
  assert.equal(process.exitCode, 1);
});

test('an edit that keeps the file from being evaluated is put back too', async (t) => {
  const source = `const flows: Record<string, string> = { '${'sub'}': '${SUB}' };\nif (!/^[A-Za-z0-9]+$/.test(flows.sub)) throw new Error('not an ID: ' + flows.sub.length);\n${flow(callOf('flows.sub'))}`;
  const w = await project(t, { 'workflows/main/apply.ts': source });
  const out = await w.cli('refs', 'convert');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), source);
  assert.match(out, /n8c\/workflows\/main\/apply\.ts: with tokens it cannot be evaluated \(not an ID: 20\)/);
});

test('an ID built from parts is listed with its workflow and node, not guessed', async (t) => {
  const w = await project(t, { 'workflows/main/apply.ts': flow(callOf("'DefSub' + '0000000000'")) });
  const before = w.files('n8c');
  const out = await w.cli('refs', 'convert');
  assert.deepEqual(w.files('n8c'), before);
  assert.match(out, /n8c\/workflows\/main: workflow "main", node "Call", parameters\.workflowId: "DefSub0000000000" \(workflow "sub"\)/);
});

test('every ID in an ID field that names no known workflow is listed with file, workflow and node, and left alone', async (t) => {
  const w = await project(t, { 'workflows/main/apply.ts': flow(`${callOf("'Gone000000000000'")}, ${callOf("'sub'").replace("'Call'", "'Bare'")}, ${callOf("'= $json.id'").replace("'Call'", "'Expression'")}`, ", settings: { errorWorkflow: 'Lost000000000000' }") });
  const before = w.files('n8c');
  const out = await w.cli('refs', 'convert');
  assert.deepEqual(w.files('n8c'), before);
  assert.match(out, /IDs that match no workflow here/);
  assert.match(out, /n8c\/workflows\/main\/apply\.ts:1: workflow "main", node "Call", parameters\.workflowId: "Gone000000000000"/);
  assert.match(out, /n8c\/workflows\/main\/apply\.ts:1: workflow "main", settings\.errorWorkflow: "Lost000000000000"/);
  assert.doesNotMatch(out, /Bare|Expression/, 'a localId and an expression are no such IDs');
});

test('the nodes/ layout: every file of a workflow is converted, its node prompts included', async (t) => {
  const meta = (name: string, type: string) => `${JSON.stringify({ name, type, typeVersion: 1, position: [0, 0] })}\n`;
  const files = {
    'workflows/main/metadata.json': `{\n  "name": "Main", "settings": {"errorWorkflow": "${SUB}"},\n  "connections": {}\n}\n`,
    'workflows/main/nodes/c/metadata.json': meta('Call', 'n8n-nodes-base.executeWorkflow'),
    'workflows/main/nodes/c/apply.ts': `export default () => ({ workflowId: '${SUB}' });\n`,
    'workflows/main/nodes/t/metadata.json': meta('Table', 'n8n-nodes-base.code'),
    'workflows/main/nodes/t/apply.ts': 'export default () => ({});\n',
    'workflows/main/nodes/t/code.ts': `// ${SUB}\nconst flows: Record<string, string> = { '${MAIN}': 'x', a: '${SUB}' };\nreturn flows;\n`,
    'workflows/main/nodes/t/prompt.ts': `export default { key: 'p', content: \`Ask ${SUB}\` };\n`,
  };
  const w = await project(t, files);
  const out = await w.cli('refs', 'convert');
  assert.match(out, /converted 4 files/);
  assert.equal(w.read('n8c/workflows/main/metadata.json'), files['workflows/main/metadata.json'].replace(SUB, T));
  assert.equal(w.read('n8c/workflows/main/nodes/c/apply.ts'), files['workflows/main/nodes/c/apply.ts'].replace(SUB, T));
  assert.equal(w.read('n8c/workflows/main/nodes/t/prompt.ts'), files['workflows/main/nodes/t/prompt.ts'].replace(SUB, T));
  assert.equal(w.read('n8c/workflows/main/nodes/t/code.ts'), files['workflows/main/nodes/t/code.ts'].replace(`a: '${SUB}'`, `a: '${T}'`), 'an object key stays: it is no reference');
  assert.match(out, /node "Table", parameters\.jsCode: "DefMain000000000" \(workflow "main"\)/);
});

test('prompts: the text and source.workflow become tokens', async (t) => {
  const source = `export default { content: 'Ask ${SUB}.', type: 'system', source: { workflow: '${MAIN}', nodeName: 'A', nodeType: 'x', index: 0 } };\n`;
  const w = await project(t, { 'workflows/main/apply.ts': flow(''), 'prompts/p/metadata.json': '{"name":"P"}\n', 'prompts/p/apply.ts': source });
  await w.cli('refs', 'convert');
  assert.equal(w.read('n8c/prompts/p/apply.ts'), source.replace(SUB, T).replace(MAIN, '{{n8c:workflow:main}}'));
});

test('a workflow whose files cannot be evaluated is not touched and is reported; workflowRefs stays', async (t) => {
  const source = `export default ({ vars }) => ({ name: vars.require('NAME'), nodes: [${callOf(`'${SUB}'`)}], connections: {} });\n`;
  const w = await project(t, { 'workflows/main/apply.ts': source });
  for (const dry of [[], ['--dry-run']]) {
    const out = await w.cli('refs', 'convert', ...dry);
    assert.equal(w.read('n8c/workflows/main/apply.ts'), source);
    assert.match(out, /n8c\/workflows\/main: variable NAME is not set/);
  }
  assert.equal(JSON.parse(w.read('n8c.config.json')).workflowRefs, undefined);
  w.variable('default', 'NAME', 'Main');
  await w.cli('refs', 'convert');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), source.replace(SUB, T), 'what it reads from vars does not matter otherwise');
});

test('what this environment\'s overlay excludes is left alone', async (t) => {
  const source = "throw new Error('not evaluated');\n";
  const w = await project(t, { 'workflows/main/apply.ts': flow(callOf(`'${SUB}'`)), 'workflows/hidden/metadata.json': '{"name":"Hidden"}\n', 'workflows/hidden/apply.ts': `${source}// '${SUB}'\n` });
  w.write('n8c.overlay.default.ts', "export default { exclude: ['hidden'] };\n");
  const out = await w.cli('refs', 'convert');
  assert.ok(w.read('n8c/workflows/main/apply.ts').includes(T));
  assert.doesNotMatch(out, /hidden/);
  assert.match(out, /workflowRefs is now "token"/);
});

test('a prompt whose source workflow is excluded is left alone and reported as skipped, as pull and restore leave it', async (t) => {
  const HIDDEN = 'DefHidden0000000';
  const prompt = (workflow: string) => `export default { content: 'Ask ${SUB}.', type: 'system', source: { workflow: '${workflow}', nodeName: 'A', nodeType: 'x', index: 0 } };\n`;
  const w = await project(t, {
    'workflows/main/apply.ts': flow(''), 'workflows/hidden/metadata.json': '{"name":"Hidden"}\n', 'workflows/hidden/apply.ts': flow(''),
    'prompts/raw/metadata.json': '{"name":"Raw"}\n', 'prompts/raw/apply.ts': prompt(HIDDEN),
    'prompts/token/metadata.json': '{"name":"Token"}\n', 'prompts/token/apply.ts': prompt('{{n8c:workflow:hidden}}'),
    'prompts/kept/metadata.json': '{"name":"Kept"}\n', 'prompts/kept/apply.ts': prompt(MAIN),
  });
  w.write('n8c/workflow-ids.json', JSON.stringify({ ...IDS, [HIDDEN]: 'hidden' }));
  w.write('n8c.overlay.default.ts', "export default { exclude: ['hidden'] };\n");
  for (const dry of [['--dry-run'], []]) {
    const out = await w.cli('refs', 'convert', ...dry);
    assert.equal(w.read('n8c/prompts/raw/apply.ts'), prompt(HIDDEN));
    assert.equal(w.read('n8c/prompts/token/apply.ts'), prompt('{{n8c:workflow:hidden}}'));
    assert.match(out, /skipped, because their source workflow is excluded in this environment:\n {4}n8c\/prompts\/raw: workflow "hidden", which n8c\.overlay\.default\.ts excludes\n {4}n8c\/prompts\/token: workflow "hidden", which n8c\.overlay\.default\.ts excludes\n/);
    assert.doesNotMatch(out, /prompts\/(raw|token)\/apply\.ts/);
  }
  assert.equal(w.read('n8c/prompts/kept/apply.ts'), prompt('{{n8c:workflow:main}}').replace(SUB, T));
  assert.equal(JSON.parse(w.read('n8c.config.json')).workflowRefs, 'token');
});

test('with no database yet, refs convert says to pull first, and leaves no database file behind', async (t) => {
  const w = await project(t, { 'workflows/main/apply.ts': flow(callOf(`'${SUB}'`)) });
  for (const f of readdirSync(w.dir).filter((f) => f.startsWith('default.sqlite'))) rmSync(join(w.dir, f));
  const before = w.files('.');
  for (const dry of [['--dry-run'], []]) {
    assert.match(await w.fails('refs', 'convert', ...dry), /^no database yet: refs convert reads the n8n IDs stored there — run `n8c pull` first$/);
    assert.deepEqual(w.files('.'), before, 'no file was made or changed');
  }
  // From another environment, the pull that makes its database is that environment's.
  for (const f of readdirSync(w.dir).filter((f) => f.startsWith('prod.sqlite'))) rmSync(join(w.dir, f));
  assert.match(await w.fails('-e', 'prod', 'refs', 'convert', '--dry-run'), /^no database yet: refs convert reads the n8n IDs stored there — run `n8c -e prod pull` first$/);
  // A file an earlier run left empty is no database either, and stays as it is.
  w.write('default.sqlite', '');
  assert.match(await w.fails('refs', 'convert', '--dry-run'), /^no database yet/);
  assert.equal(w.read('default.sqlite'), '');
});

test('n8c.config.json keeps its content and layout: the key is added or its value replaced', async (t) => {
  const texts: [string, string][] = [
    ['{\n    "database": "sqlite",\n\n    "n8nVersion": "3"\n}', '{\n    "workflowRefs": "token",\n    "database": "sqlite",\n\n    "n8nVersion": "3"\n}'],
    ['{"database": "sqlite", "workflowRefs" : "id", "root": "n8c"}\n', '{"database": "sqlite", "workflowRefs" : "token", "root": "n8c"}\n'],
    ['{}\n', '{"workflowRefs": "token"}\n'],
    ['{ "workflowRefs": "token" }', '{ "workflowRefs": "token" }'],
  ];
  const w = await project(t, { 'workflows/main/apply.ts': flow('') });
  for (const [before, after] of texts) {
    w.write('n8c.config.json', before);
    await w.cli('refs', 'convert');
    assert.equal(w.read('n8c.config.json'), after);
  }
  rmSync(join(w.dir, 'n8c.config.json'));
  await w.cli('refs', 'convert');
  assert.equal(w.read('n8c.config.json'), '{\n  "workflowRefs": "token"\n}\n');
});

// ---- the engine alone -------------------------------------------------------------

function engine(t: any, files: Record<string, string>, defs: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'n8c-convert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, 'n8c', file)), { recursive: true }); writeFileSync(join(dir, 'n8c', file), text); }
  const store = new MemoryStore();
  const ctx: any = { env: 'default', encrypted: false, isDefaultEnv: true, files: { env: 'default', vars: createVars({}, 'the env file') }, getDefinitions: async (k: string) => (k === 'workflows' ? defs : store.getDefinitions('default', k)) };
  return { ctx, root: join(dir, 'n8c'), read: (f: string) => readFileSync(join(dir, 'n8c', f), 'utf8') };
}

test('prompt contents are converted, from the stored definitions alone', async (t) => {
  const { ctx, root, read } = engine(t, { 'prompt-contents/c/metadata.json': '{"name":"c"}\n', 'prompt-contents/c/apply.ts': `export default { key: 'c', content: 'Ask ${SUB}' };\n` }, { sub: SUB });
  const r = await convertRefs(root, ctx, { dryRun: false });
  assert.deepEqual(r.files.map((f) => f.edits.length), [1]);
  assert.equal(read('prompt-contents/c/apply.ts'), `export default { key: 'c', content: 'Ask ${T}' };\n`);
});

test('a localId that no token or literal can hold is not written: its IDs are listed as left', async (t) => {
  const { ctx, root, read } = engine(t, { 'workflows/main/metadata.json': '{"name":"Main"}\n', 'workflows/main/apply.ts': flow(callOf(`'${SUB}'`)) }, { "it's sub": SUB });
  const r = await convertRefs(root, ctx, { dryRun: false });
  assert.deepEqual(r.files, []);
  assert.match(r.left.join('\n'), /"DefSub0000000000" \(workflow "it's sub"\)/);
  assert.ok(read('workflows/main/apply.ts').includes(SUB));
});

test('literalRanges: the text of string and template literals, not comments, regexes or code', () => {
  const src = "const a = 'x\\'y'; // 'no'\nconst r = /'no'/; const b = \"z\" + `p${ { c: `q` }.c }s`; /* `no` */\n";
  assert.deepEqual(literalRanges(src).map(([from, to]) => src.slice(from, to)), ["x\\'y", 'z', 'p', 'q', 's']);
  assert.deepEqual(literalRanges('`${{}}`').length, 2);
});
