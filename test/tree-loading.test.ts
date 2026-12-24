import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDocs, readTree } from '../src/engine/apply.ts';
import { validateAll } from '../src/engine/validate.ts';
import { desiredBundleChecksum } from '../src/engine/state.ts';
import { workflow } from '../src/entities/workflow.ts';
import { credential } from '../src/entities/credential.ts';
import { entityByKind } from '../src/entities/index.ts';
import { MemoryStore } from '../src/store/memory.ts';
import { createVars } from '../src/vars.ts';
import { maskSecrets } from '../src/mask.ts';
import { checksum } from '../src/checksum.ts';

// A project folder: n8c.overlay.<env>.ts sits next to the n8c/ tree, as next to n8c.config.json.
function project(): { dir: string; root: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'n8c-tree-'));
  const root = join(dir, 'n8c');
  mkdirSync(root, { recursive: true });
  return { dir, root, done: () => rmSync(dir, { recursive: true, force: true }) };
}
function write(file: string, text: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
}
function flatWorkflow(root: string, id: string, body: unknown): void {
  write(join(root, 'workflows', id, 'metadata.json'), JSON.stringify({ name: (body as any).name ?? id }));
  write(join(root, 'workflows', id, 'apply.ts'), `export default ${JSON.stringify(body)};\n`);
}
function ctxFor(env: string, values: Record<string, string> = {}, store = new MemoryStore()): any {
  return {
    env, encrypted: false, isDefaultEnv: env === 'default',
    files: { env, vars: createVars(values, env === 'default' ? '.env' : `.env.${env}`) },
    getDefinitions: (k: string) => store.getDefinitions(env, k),
  };
}

test('every tree file is evaluated with { env, vars } from ctx.files', async () => {
  const p = project();
  try {
    const wf = join(p.root, 'workflows', 'w1');
    write(join(wf, 'metadata.json'), JSON.stringify({ name: 'Flow', connections: {} }));
    write(join(wf, 'apply.ts'), 'export default {};\n');
    const node = join(wf, 'nodes', 'n1');
    write(join(node, 'metadata.json'), JSON.stringify({ name: 'Call', type: 'n8n-nodes-base.code', typeVersion: 2, position: [0, 0] }));
    write(join(node, 'apply.ts'), 'export default ({ env, vars }) => ({ url: vars.require("API_URL"), env });\n');
    write(join(node, 'code.ts'), 'export default ({ env }) => `return "${env}"`;\n');
    write(join(node, 'credentials.ts'), 'export default ({ vars }) => ({ httpHeaderAuth: vars.require("CRED") });\n');
    write(join(node, 'prompt.ts'), 'export default ({ env }) => ({ key: "k-" + env, content: "hi" });\n');
    write(join(node, 'connection.ts'), 'export default async ({ env }) => ({ main: [[{ node: "n1", type: "main", index: env.length }]] });\n');
    write(join(p.root, 'credentials', 'c1', 'metadata.json'), JSON.stringify({ name: 'C1' }));
    write(join(p.root, 'credentials', 'c1', 'apply.ts'), 'export default ({ vars }) => ({ name: "C1", type: "httpHeaderAuth", data: { value: vars.require("TOKEN") } });\n');
    write(join(p.root, 'prompts', 'p1', 'metadata.json'), JSON.stringify({ name: 'p1' }));
    write(join(p.root, 'prompts', 'p1', 'apply.ts'), 'export default ({ env }) => ({ key: "p1", content: env });\n');
    const ctx = ctxFor('staging', { API_URL: 'https://api.example.com', CRED: 'c1', TOKEN: 'tok-0123456789' });

    const [w] = await buildDocs(workflow, p.root, ctx);
    const n = (w.body as any).nodes[0];
    assert.deepEqual(n.parameters, { url: 'https://api.example.com', env: 'staging', jsCode: 'return "staging"' });
    assert.deepEqual(n.credentials, { httpHeaderAuth: { id: 'c1' } });
    assert.deepEqual((w.body as any).connections, { Call: { main: [[{ node: 'Call', type: 'main', index: 7 }]] } });
    const [c] = await buildDocs(credential, p.root, ctx);
    assert.deepEqual((c.body as any).data, { value: 'tok-0123456789' });
    const [pr] = await buildDocs(entityByKind.prompts, p.root, ctx);
    assert.deepEqual(pr.body, { key: 'p1', content: 'staging' });
    const tree = await readTree(p.root, ctx);
    assert.deepEqual(tree.entries.workflows[0].prompts.map((x) => x.body), [{ key: 'k-staging', content: 'hi' }]);
  } finally { p.done(); }
});

test('a missing variable fails naming the entity, the variable and where to set it', async () => {
  const p = project();
  try {
    flatWorkflow(p.root, 'w1', { name: 'W' });
    write(join(p.root, 'credentials', 'c1', 'metadata.json'), JSON.stringify({ name: 'C1' }));
    write(join(p.root, 'credentials', 'c1', 'apply.ts'), 'export default ({ vars }) => ({ name: "C1", type: "x", data: { v: vars.require("TOKEN") } });\n');
    await assert.rejects(buildDocs(credential, p.root, ctxFor('staging')),
      /^Error: credentials\/c1: variable TOKEN is not set in \.env\.staging: set it there$/);
    await assert.rejects(validateAll(p.root, ctxFor('staging'), new MemoryStore()), /credentials\/c1: variable TOKEN is not set/);
  } finally { p.done(); }
});

test('a context with no files still evaluates functions, with no variables set', async () => {
  const p = project();
  try {
    write(join(p.root, 'prompts', 'p1', 'metadata.json'), JSON.stringify({ name: 'p1' }));
    write(join(p.root, 'prompts', 'p1', 'apply.ts'), 'export default ({ env, vars }) => ({ key: "p1", content: env + ":" + (vars.optional("X") ?? "none") });\n');
    const ctx = { env: 'default', encrypted: false, getDefinitions: async () => ({}) } as any;
    const [d] = await buildDocs(entityByKind.prompts, p.root, ctx);
    assert.deepEqual(d.body, { key: 'p1', content: 'default:none' });
  } finally { p.done(); }
});

test('an excluded entity is left out, and its files are never evaluated', async () => {
  const p = project();
  try {
    flatWorkflow(p.root, 'main', { name: 'Main', nodes: [], connections: {} });
    write(join(p.root, 'workflows', 'dev-tools', 'metadata.json'), JSON.stringify({ name: 'Dev' }));
    write(join(p.root, 'workflows', 'dev-tools', 'apply.ts'), 'throw new Error("evaluated");\n');
    write(join(p.root, 'credentials', 'dev-cred', 'metadata.json'), JSON.stringify({ name: 'Dev' }));
    write(join(p.root, 'credentials', 'dev-cred', 'apply.ts'), 'throw new Error("evaluated");\n');
    write(join(p.dir, 'n8c.overlay.prod.ts'), "export default { exclude: ['dev-tools', 'dev-cred'] };\n");
    const ctx = ctxFor('prod');
    assert.deepEqual((await buildDocs(workflow, p.root, ctx)).map((d) => d.localId), ['main']);
    assert.deepEqual(await buildDocs(credential, p.root, ctx), []);
    assert.deepEqual(await validateAll(p.root, ctx, new MemoryStore()), []);
    await desiredBundleChecksum(p.root, ctx);
    const tree = await readTree(p.root, ctx);
    assert.deepEqual(tree.excluded, { credentials: ['dev-cred'], dataTables: [], prompts: [], promptContents: [], workflows: ['dev-tools'] });
    // Without the overlay (another environment) both are read, and fail.
    await assert.rejects(buildDocs(workflow, p.root, ctxFor('staging')), /workflows\/dev-tools: evaluated/);
  } finally { p.done(); }
});

test('the overlay is applied to every kind before the checksum is taken', async () => {
  const p = project();
  try {
    flatWorkflow(p.root, 'w1', { name: 'W', nodes: [{ name: 'Call', type: 'n8n-nodes-base.httpRequest', parameters: { url: 'http://old.example.com/x' } }], connections: {}, settings: {} });
    write(join(p.root, 'credentials', 'c1', 'metadata.json'), JSON.stringify({ name: 'C1' }));
    write(join(p.root, 'credentials', 'c1', 'apply.ts'), 'export default { name: "C1", type: "httpHeaderAuth" };\n');
    write(join(p.root, 'prompts', 'p1', 'metadata.json'), JSON.stringify({ name: 'p1' }));
    write(join(p.root, 'prompts', 'p1', 'apply.ts'), 'export default { key: "p1", content: "see http://old.example.com" };\n');
    write(join(p.dir, 'n8c.overlay.prod.ts'), `export default ({ vars }) => ({
  settings: { timezone: 'Europe/Paris' },
  replace: { 'http://old.example.com': 'https://new.example.com' },
  credentials: { c1: { name: 'C1 prod', data: { name: 'X-Key', value: vars.require('KEY') } } },
});
`);
    const ctx = ctxFor('prod', { KEY: 'key-value-123456' });
    const [w] = await buildDocs(workflow, p.root, ctx);
    assert.equal((w.body as any).nodes[0].parameters.url, 'https://new.example.com/x');
    assert.deepEqual((w.body as any).settings, { timezone: 'Europe/Paris' });
    assert.equal(w.checksum, checksum(w.body));
    const [c] = await buildDocs(credential, p.root, ctx);
    assert.deepEqual(c.body, { name: 'C1 prod', type: 'httpHeaderAuth', data: { name: 'X-Key', value: 'key-value-123456' } });
    const [pr] = await buildDocs(entityByKind.prompts, p.root, ctx);
    assert.deepEqual(pr.body, { key: 'p1', content: 'see https://new.example.com' });
    // Without an overlay nothing changes: the body is the file's, its checksum as before.
    const [plain] = await buildDocs(workflow, p.root, ctxFor('staging'));
    assert.equal((plain.body as any).nodes[0].parameters.url, 'http://old.example.com/x');
    assert.equal(plain.checksum, checksum({ name: 'W', nodes: [{ name: 'Call', type: 'n8n-nodes-base.httpRequest', parameters: { url: 'http://old.example.com/x' } }], connections: {}, settings: {} }));
  } finally { p.done(); }
});

test('a top-level undefined field is dropped: a credential whose data is undefined is one without data', async () => {
  const p = project();
  try {
    write(join(p.root, 'credentials', 'c1', 'metadata.json'), JSON.stringify({ name: 'C1' }));
    write(join(p.root, 'credentials', 'c1', 'apply.ts'), 'export default ({ vars }) => ({ name: "C1", type: "httpHeaderAuth", data: vars.optional("NOPE") });\n');
    const [c] = await buildDocs(credential, p.root, ctxFor('staging'));
    assert.deepEqual(c.body, { name: 'C1', type: 'httpHeaderAuth' });
    assert.ok(!Object.hasOwn(c.body as object, 'data'));
    assert.equal(c.checksum, checksum({ name: 'C1', type: 'httpHeaderAuth' }));
    // With an overlay too: applying it keeps the key, and dropping it comes after.
    write(join(p.dir, 'n8c.overlay.prod.ts'), "export default { replace: { zzz: 'y' } };\n");
    const [o] = await buildDocs(credential, p.root, ctxFor('prod'));
    assert.deepEqual(o.body, { name: 'C1', type: 'httpHeaderAuth' });
    assert.equal(o.checksum, c.checksum);
  } finally { p.done(); }
});

test('data with an undefined value inside is still a validation error, after the overlay too', async () => {
  const p = project();
  try {
    write(join(p.root, 'credentials', 'c1', 'metadata.json'), JSON.stringify({ name: 'C1' }));
    write(join(p.root, 'credentials', 'c1', 'apply.ts'), 'export default ({ vars }) => ({ name: "C1", type: "httpHeaderAuth", data: { name: "X", value: vars.optional("NOPE") } });\n');
    const re = /credential "C1": data\.value is undefined/;
    assert.match((await validateAll(p.root, ctxFor('staging'), new MemoryStore())).join('\n'), re);
    write(join(p.dir, 'n8c.overlay.prod.ts'), "export default { replace: { X: 'Y' } };\n");
    assert.match((await validateAll(p.root, ctxFor('prod'), new MemoryStore())).join('\n'), re);
    // The overlay's own data replaces the file's as a whole.
    write(join(p.dir, 'n8c.overlay.eu.ts'), "export default { credentials: { c1: { data: { name: 'X', value: 'v-eu-0123456' } } } };\n");
    assert.deepEqual(await validateAll(p.root, ctxFor('eu'), new MemoryStore()), []);
  } finally { p.done(); }
});

test('a credential\'s data is registered as a secret as soon as it is evaluated', async () => {
  const p = project();
  try {
    write(join(p.root, 'credentials', 'c1', 'metadata.json'), JSON.stringify({ name: 'C1' }));
    write(join(p.root, 'credentials', 'c1', 'apply.ts'), 'export default { name: "C1", type: "httpHeaderAuth", data: { value: "literal-secret-0193" } };\n');
    write(join(p.dir, 'n8c.overlay.prod.ts'), "export default { credentials: { c1: { data: { value: 'overlay-secret-8841' } } } };\n");
    assert.equal(maskSecrets('a literal-secret-0193 b'), 'a literal-secret-0193 b');
    await buildDocs(credential, p.root, ctxFor('staging'));
    assert.equal(maskSecrets('a literal-secret-0193 b'), 'a *** b');
    await buildDocs(credential, p.root, ctxFor('prod'));
    assert.equal(maskSecrets('a overlay-secret-8841 b'), 'a *** b');
  } finally { p.done(); }
});

test('validation reports the overlay\'s problems and the triggers rules, all at once, through the same loader', async () => {
  const p = project();
  try {
    flatWorkflow(p.root, 'hooks', { name: 'Hooks', active: true, nodes: [{ name: 'Hook', type: 'n8n-nodes-base.webhook', typeVersion: 2, parameters: {} }], connections: {} });
    write(join(p.dir, 'n8c.overlay.prod.ts'), `export default {
  nodes: { hooks: { Hok: { parameters: { path: 'x' } } } },
  replace: { 'never-there': 'x' },
  triggers: {},
};
`);
    const problems = await validateAll(p.root, ctxFor('prod'), new MemoryStore());
    assert.deepEqual(problems, [
      'n8c.overlay.prod.ts: replace["never-there"]: matched nothing in what this environment deploys — fix the text, or remove the key',
      'n8c.overlay.prod.ts: nodes.hooks.Hok: workflow "hooks" has no node "Hok" — did you mean "Hook"?',
      'n8c.overlay.prod.ts: triggers.hooks.Hook: webhook "Hook" in workflow "hooks" is not listed — list it as signIn, inactive or open',
    ]);
    // A rule is checked on the body after the whole overlay: here the overlay turns the workflow off.
    write(join(p.dir, 'n8c.overlay.eu.ts'), "export default { active: { hooks: false }, triggers: { hooks: { Hook: 'inactive' } } };\n");
    assert.deepEqual(await validateAll(p.root, ctxFor('eu'), new MemoryStore()), []);
  } finally { p.done(); }
});

test('replace counts as matched when it matches only a prompt carried by a node', async () => {
  const p = project();
  try {
    const wf = join(p.root, 'workflows', 'w1');
    write(join(wf, 'metadata.json'), JSON.stringify({ name: 'Flow', connections: {} }));
    write(join(wf, 'apply.ts'), 'export default {};\n');
    write(join(wf, 'nodes', 'n1', 'metadata.json'), JSON.stringify({ name: 'Agent', type: 'n8n-nodes-base.set', typeVersion: 1, position: [0, 0] }));
    write(join(wf, 'nodes', 'n1', 'apply.ts'), 'export default {};\n');
    write(join(wf, 'nodes', 'n1', 'prompt.ts'), 'export default { key: "k1", content: "ask old.example.com" };\n');
    write(join(p.dir, 'n8c.overlay.prod.ts'), "export default { replace: { 'old.example.com': 'new.example.com' } };\n");
    const ctx = ctxFor('prod');
    assert.deepEqual(await validateAll(p.root, ctx, new MemoryStore()), []);
    const extras = await workflow.collectExtra!(p.root, ctx);
    assert.deepEqual(extras[0].docs.map((d) => d.body), [{ key: 'k1', content: 'ask new.example.com' }]);
  } finally { p.done(); }
});

test('collectExtra leaves out the prompts of an excluded workflow, without evaluating it', async () => {
  const p = project();
  try {
    for (const id of ['w1', 'w2']) {
      const wf = join(p.root, 'workflows', id);
      write(join(wf, 'metadata.json'), JSON.stringify({ name: id, connections: {} }));
      write(join(wf, 'apply.ts'), 'export default {};\n');
      write(join(wf, 'nodes', 'n1', 'metadata.json'), JSON.stringify({ name: 'A', type: 'n8n-nodes-base.set', typeVersion: 1, position: [0, 0] }));
      write(join(wf, 'nodes', 'n1', 'apply.ts'), id === 'w2' ? 'throw new Error("evaluated");\n' : 'export default {};\n');
      write(join(wf, 'nodes', 'n1', 'prompt.ts'), `export default { key: "k-${id}", content: "x" };\n`);
    }
    write(join(p.dir, 'n8c.overlay.prod.ts'), "export default { exclude: ['w2'] };\n");
    const extras = await workflow.collectExtra!(p.root, ctxFor('prod'));
    assert.deepEqual(extras[0].docs.map((d) => d.localId), ['k-w1']);
  } finally { p.done(); }
});

test('the bundle checksum follows the overlay', async () => {
  const p = project();
  try {
    flatWorkflow(p.root, 'w1', { name: 'W', nodes: [], connections: {}, settings: {} });
    const before = await desiredBundleChecksum(p.root, ctxFor('prod'));
    write(join(p.dir, 'n8c.overlay.prod.ts'), "export default { settings: { timezone: 'UTC' } };\n");
    assert.notEqual(await desiredBundleChecksum(p.root, ctxFor('prod')), before);
    write(join(p.dir, 'n8c.overlay.prod.ts'), "export default { exclude: ['w1'] };\n");
    assert.notEqual(await desiredBundleChecksum(p.root, ctxFor('prod')), before);
  } finally { p.done(); }
});
