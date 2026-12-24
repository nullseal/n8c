import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { State } from '../src/engine/state.ts';
import { renderPlanTags } from '../src/cli.ts';
import { tagsOf } from '../src/entities/workflow-tags.ts';
import type { FakeN8nVersion } from './helpers/fake-n8n.ts';
import { apply, call, changes, connect, deploy, environment, failOn, onN8n, plan, project, start, stopped, set, tagsOn, wf, writes, type Env } from './helpers/apply-harness.ts';
import { workspace, node, type Workspace } from './helpers/workspace.ts';

// Workflow tags: names in a workflow's metadata.json, set on n8n by apply. No `tags`
// there means n8n's are left alone; an empty list means none.

const VERSIONS: FakeN8nVersion[] = ['2.14', '2.22', '2.49', '3.3', '3.8'];
const row = (s: State, localId: string) => s.resources.find((r) => r.localId === localId)!;
const errorsOf = (s: State) => Object.fromEntries(s.applied!.failed.map((f) => [f.localId, f.error]));
const run = async (body: (p: ReturnType<typeof project>) => Promise<void>) => { const p = project(); try { await body(p); } finally { p.done(); } };
const stamps = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
function newTag(e: Env, name: string) {
  const id = `Tag${e.fake.tags.size}`.padEnd(16, '0');
  e.fake.tags.set(id, { id, name, ...stamps });
  return e.fake.tags.get(id);
}
// Tags a workflow in n8n's own editor, as a person would.
function tagOnN8n(e: Env, name: string, ...names: string[]) {
  onN8n(e, name).tags = names.map((n) => [...e.fake.tags.values()].find((t) => t.name === n) ?? newTag(e, n));
}
async function said<T>(work: () => Promise<T>): Promise<{ result: T; text: string }> {
  const error = console.error;
  const lines: string[] = [];
  console.error = (...a: any[]) => { lines.push(a.join(' ')); };
  try { return { result: await work(), text: lines.join('\n') }; } finally { console.error = error; }
}

// ---- plan and apply --------------------------------------------------------------

for (const version of VERSIONS) test(`n8n ${version}: apply creates the tags n8n lacks, sets each workflow's, and the next plan has no changes`, () => run(async (p) => {
  const e = environment(version);
  newTag(e, 'billing');
  p.workflow('a', wf('A', [start], { tags: ['orders', 'billing'] }));
  p.workflow('b', wf('B', [start], { tags: ['orders'], active: false }));
  p.workflow('c', wf('C', [start]));
  const state = await plan(p.root, e);
  assert.deepEqual(row(state, 'a').tags, { add: ['billing', 'orders'], remove: [] });
  assert.equal(row(state, 'c').tags, undefined);
  const from = e.fake.calls.length;
  const done = await apply(p.root, e, state);
  assert.deepEqual(done.applied!.failed, []);
  assert.deepEqual([tagsOn(e, 'A'), tagsOn(e, 'B'), tagsOn(e, 'C')], [['billing', 'orders'], ['orders'], []]);
  assert.deepEqual([...e.fake.tags.values()].map((t) => t.name).sort(), ['billing', 'orders'], 'the tag n8n had is used, not made again');
  assert.equal(writes(e, from).filter((w) => w.startsWith('POST tags')).length, 1);
  assert.equal(e.fake.calls.slice(from).filter((c) => c.method === 'GET' && c.path === '/api/v1/tags').length, 1, 'the tags are read once');
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('a change of tags alone is an update of tags alone: the workflow is not sent, so not published, again', () => run(async (p) => {
  const e = environment('3.8');
  p.workflow('a', wf('A', [start], { tags: ['old', 'keep'] }));
  await deploy(p.root, e);
  p.workflow('a', wf('A', [start], { tags: ['new', 'keep'] }));
  const state = await plan(p.root, e);
  assert.deepEqual([changes(state), row(state, 'a').fields, row(state, 'a').tags, row(state, 'a').split],
    [['workflows:a:update'], ['tags'], { add: ['new'], remove: ['old'] }, { baseline: true, files: ['tags'], n8n: [] }]);
  const from = e.fake.calls.length;
  await apply(p.root, e, state);
  assert.deepEqual(writes(e, from), ['POST tags new', 'PUT A/tags']);
  assert.deepEqual(tagsOn(e, 'A'), ['keep', 'new']);
  assert.deepEqual([...e.fake.tags.values()].map((t) => t.name).sort(), ['keep', 'new', 'old'], 'no tag is ever deleted from n8n');
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('tags change together with the content: the content first, then the tags', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { tags: ['one'] }));
  await deploy(p.root, e);
  p.workflow('a', wf('A', [start, set('More')], { tags: ['two'] }));
  const from = e.fake.calls.length;
  await deploy(p.root, e);
  assert.deepEqual(writes(e, from), ['PUT A', 'POST tags two', 'PUT A/tags']);
  assert.deepEqual(tagsOn(e, 'A'), ['two']);
}));

test('a workflow whose files name no tags keeps those it has on n8n, and plan lists nothing', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start]));
  await deploy(p.root, e);
  tagOnN8n(e, 'A', 'made in n8n');
  assert.deepEqual(changes(await plan(p.root, e)), []);
  p.workflow('a', wf('A', [start, set('More')]));
  await deploy(p.root, e);
  assert.deepEqual(tagsOn(e, 'A'), ['made in n8n']);
}));

test('an empty list takes every tag off the workflow, and leaves the tags on n8n', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { tags: ['x'] }));
  await deploy(p.root, e);
  p.workflow('a', wf('A', [start], { tags: [] }));
  await deploy(p.root, e);
  assert.deepEqual([tagsOn(e, 'A'), e.fake.tags.size], [[], 1]);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('tags changed on n8n show as changed on n8n, and the files win', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { tags: ['x'] }));
  await deploy(p.root, e);
  tagOnN8n(e, 'A', 'y');
  const state = await plan(p.root, e);
  assert.deepEqual(row(state, 'a').split, { baseline: true, files: [], n8n: ['tags'] });
  await apply(p.root, e, state);
  assert.deepEqual(tagsOn(e, 'A'), ['x']);
}));

test('the order and repeats of names in the files do not matter', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { tags: ['b', 'a', 'b'] }));
  await deploy(p.root, e);
  assert.deepEqual(tagsOn(e, 'A'), ['a', 'b']);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('a workflow whose triggers did not start and whose tags change is sent whole: n8n starts them again', () => run(async (p) => {
  const e = environment('3.8');
  p.workflow('a', wf('A', [start], { tags: ['x'] }));
  e.fake.nextPublications('A', { status: 'failed' });
  const first = await apply(p.root, e, await plan(p.root, e));
  assert.equal(first.applied!.failed.length, 1);
  tagOnN8n(e, 'A', 'x');
  p.workflow('a', wf('A', [start], { tags: ['x', 'y'] }));
  const state = await plan(p.root, e);
  assert.deepEqual(row(state, 'a').fields, ['tags', 'triggers not started']);
  const from = e.fake.calls.length;
  await apply(p.root, e, state);
  assert.deepEqual(writes(e, from), ['PUT A', 'POST tags y', 'PUT A/tags']);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('an archived workflow whose tags differ is reported as ignored, like any other difference', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { active: false, tags: ['x'] }));
  await deploy(p.root, e);
  onN8n(e, 'A').isArchived = true;
  p.workflow('a', wf('A', [start], { active: false, tags: ['y'] }));
  const state = await plan(p.root, e);
  assert.deepEqual([changes(state), state.ignored!.map((i) => i.localId)], [[], ['a']]);
}));

test('--destroy removes the workflow and no tag; an excluded workflow keeps its tags', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { tags: ['x'] }));
  p.workflow('b', wf('B', [start], { tags: ['x'] }));
  await deploy(p.root, e);
  p.remove('workflows', 'a');
  p.workflow('b', wf('B', [start], { tags: ['y'] }));
  p.overlay('default', "export default { exclude: ['b'] };\n");
  await deploy(p.root, e, { destroy: true });
  assert.equal(onN8n(e, 'A').isArchived, true);
  assert.deepEqual([tagsOn(e, 'B'), [...e.fake.tags.values()].map((t) => t.name)], [['x'], ['x']]);
}));

test('the overlay: replace reaches tags, and forbid finds text in them', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { tags: ['env-staging'] }));
  p.overlay('default', "export default { replace: { staging: 'prod' } };\n");
  await deploy(p.root, e);
  assert.deepEqual(tagsOn(e, 'A'), ['env-prod']);
  p.overlay('default', "export default { forbid: ['staging'] };\n");
  await assert.rejects(plan(p.root, e), /workflow "a": tags\[0\]: holds "staging", which n8c\.overlay\.default\.ts forbids/);
}));

// ---- names -----------------------------------------------------------------------

test('names n8n would refuse, or change, stop the plan and are named', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { tags: ['x'.repeat(25), ' padded', '', '😀'.repeat(24)] }));
  p.workflow('b', wf('B', [start], { tags: 'x' }));
  p.workflow('c', wf('C', [start], { tags: [{ name: 'x' }] }));
  const error: any = await plan(p.root, e).then(() => assert.fail('planned'), (err) => err);
  assert.match(error.message, /validation failed \(5\)/);
  assert.match(error.message, new RegExp(`workflow "A": tag "${'x'.repeat(25)}" has 25 characters, and n8n takes at most 24`));
  assert.match(error.message, /workflow "A": tag " padded" starts or ends with a space, which n8n removes/);
  assert.match(error.message, /workflow "A": a tag is empty/);
  for (const name of ['B', 'C']) assert.match(error.message, new RegExp(`workflow "${name}": tags in metadata\\.json must be a list of names`));
}));

test('tags returned by apply.ts are ignored, as they always were: only metadata.json declares them', () => run(async (p) => {
  const e = environment('3.3');
  p.write(join(p.root, 'workflows', 'a', 'metadata.json'), JSON.stringify({ name: 'A' }));
  p.write(join(p.root, 'workflows', 'a', 'apply.ts'), `export default ${JSON.stringify({ ...wf('A', [start]), tags: [{ id: '1', name: 'exported' }] })};\n`);
  await deploy(p.root, e);
  assert.deepEqual([tagsOn(e, 'A'), e.fake.tags.size], [[], 0]);
}));

test('the nodes/ layout declares tags in its metadata.json too', () => run(async (p) => {
  const e = environment('3.3');
  const at = (...f: string[]) => join(p.root, 'workflows', 'a', ...f);
  p.write(at('metadata.json'), JSON.stringify({ name: 'A', active: true, tags: ['x'] }));
  p.write(at('nodes', 'n1', 'metadata.json'), JSON.stringify({ name: 'Start', type: start.type, typeVersion: 1, position: [0, 0] }));
  p.write(at('nodes', 'n1', 'apply.ts'), 'export default {};\n');
  await deploy(p.root, e);
  assert.deepEqual(tagsOn(e, 'A'), ['x']);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('tagsOf: a list of names, sorted and without repeats; anything else says nothing', () => {
  assert.deepEqual(tagsOf({ tags: ['b', 'a', 'b'] }), ['a', 'b']);
  assert.deepEqual([tagsOf({ tags: [{ name: 'a' }] }), tagsOf({}), tagsOf(undefined)], [undefined, undefined, undefined]);
});

test('plan prints what is added and removed', () => {
  assert.equal(renderPlanTags({ tags: { add: ['a', 'b'], remove: ['c'] } }), '      tags: + a, + b, - c');
  assert.equal(renderPlanTags({}), '');
});

// ---- when n8n refuses ------------------------------------------------------------

test('a key without the tag scopes: only workflows with a tag change fail, after their content went out', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('main', wf('Main', [start, call('sub')]));
  p.workflow('sub', wf('Sub', [start], { tags: ['x'] }));
  p.workflow('two', wf('Two', [start], { tags: ['x'] }));
  e.fake.fail({ method: 'GET', path: /\/tags$/ }, { status: 403, body: { message: 'Forbidden' } }, Infinity);
  const from = e.fake.calls.length;
  const done = await apply(p.root, e, await plan(p.root, e));
  assert.deepEqual(done.applied!.ok, ['main']);
  for (const id of ['sub', 'two']) {
    assert.match(errorsOf(done)[id], /^this workflow is deployed, but its tags were not set: n8n refuses the API key \(403\) — it needs the scopes tag:list, tag:create and workflowTags:update\. Give it those and run `n8c apply` again/);
  }
  assert.ok(onN8n(e, 'Sub').activeVersionId && onN8n(e, 'Main').activeVersionId, 'both run');
  assert.equal(e.fake.calls.slice(from).filter((c) => c.path === '/api/v1/tags').length, 1, 'n8n is asked once');
}));

test('a key that may read tags but not set them gets the same message', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { active: false, tags: ['x'] }));
  e.fake.fail({ method: 'PUT', path: /\/workflows\/[^/]+\/tags$/ }, { status: 403, body: { message: 'Forbidden' } });
  const done = await apply(p.root, e, await plan(p.root, e));
  assert.match(errorsOf(done).a, /but its tags were not set: n8n refuses the API key \(403\)/);
  const again = await apply(p.root, e, JSON.parse(e.saved!));
  assert.deepEqual([again.applied!.ok, tagsOn(e, 'A')], [['a'], ['x']]);
}));

test('an n8n without the tag endpoints says so, and the rest deploys', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { tags: ['x'] }));
  p.workflow('b', wf('B', [start]));
  e.fake.fail({ method: 'GET', path: /\/tags$/ }, { status: 404, body: { message: 'not found' } }, Infinity);
  const done = await apply(p.root, e, await plan(p.root, e));
  assert.deepEqual(done.applied!.ok, ['b']);
  assert.match(errorsOf(done).a, /its tags were not set: this n8n does not offer tags through its API \(404\)/);
}));

test('an n8n with tags turned off: plan says that it cannot compare them, and apply deploys without them', () => run(async (p) => {
  const e = environment('3.3', { tagsDisabled: true });
  p.workflow('a', wf('A', [start], { tags: ['x'] }));
  p.workflow('b', wf('B', [start], { tags: ['x'] }));
  p.workflow('c', wf('C', [start], { tags: [] }));
  const { result, text } = await said(() => deploy(p.root, e));
  assert.deepEqual(result.applied!.failed, []);
  assert.equal(text.match(/workflow tags are turned off on this n8n/g)?.length, 1, text);
  const warnings: string[] = [];
  const { computePlan } = await import('../src/engine/state.ts');
  const again = await computePlan(e.store, p.root, e.ctx, { version: '0', onWarning: (m) => { warnings.push(m); } });
  assert.deepEqual(changes(again), []);
  assert.deepEqual(warnings.filter((w) => /tags/.test(w)), ['this n8n does not report the tags of its workflows (they may be turned off there), so the tags in the files are not compared: workflow "a", workflow "b"']);
  p.workflow('a', wf('A', [start, set('More')], { tags: ['x'] }));
  assert.deepEqual((await deploy(p.root, e)).applied!.failed, [], 'nothing is sent for the tags of a workflow n8n does not report');
}));

test('a tag that someone else makes at the same moment is used', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { active: false, tags: ['x'] }));
  const state = await plan(p.root, e);
  const send = e.fetch;
  connect(e, (async (url: any, init: any) => {
    if (init.method === 'POST' && String(url).endsWith('/tags')) await e.server(url, init); // the other one
    return send(url, init);
  }) as typeof fetch);
  const done = await apply(p.root, e, state);
  assert.deepEqual([done.applied!.failed, tagsOn(e, 'A'), e.fake.tags.size], [[], ['x'], 1]);
}));

test('a tag n8n refuses to create fails its workflow with n8n\'s words', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { active: false, tags: ['x'] }));
  failOn(e, 'POST tags x', { status: 409, body: { message: 'Tag already exists' } });
  const done = await apply(p.root, e, await plan(p.root, e));
  assert.match(errorsOf(done).a, /its tags were not set: n8n refused to create the tag "x": .*409.*Tag already exists/);
  assert.deepEqual(changes(await plan(p.root, e)), ['workflows:a:update'], 'the next plan lists the tags alone');
}));

test('a lost answer while tags are set fails the workflow, and the next run completes it', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { tags: ['x'] }));
  failOn(e, 'POST tags x', 'lost-after');
  const done = await apply(p.root, e, await plan(p.root, e));
  assert.match(errorsOf(done).a, /its tags were not set: .*fetch failed/);
  const again = await apply(p.root, e, JSON.parse(e.saved!));
  assert.deepEqual([again.applied!.failed, tagsOn(e, 'A'), e.fake.tags.size], [[], ['x'], 1]);
}));

test('an apply stopped at any call or state write of a tag change is completed by the next', () => run(async (p) => {
  const prepare = async () => {
    const e = environment('3.3');
    p.workflow('a', wf('A', [start], { tags: ['old'] }));
    p.workflow('b', wf('B', [start]));
    await deploy(p.root, e);
    p.workflow('a', wf('A', [start], { tags: ['new'] }));
    p.workflow('b', wf('B', [start, set('More')], { tags: ['new', 'other'] }));
    return e;
  };
  for (const what of ['call', 'state'] as const) for (const how of ['dies before', 'dies after'] as const) {
    for (let n = 0; ; n++) {
      const e = await prepare();
      const { reached } = await stopped(p.root, e, await plan(p.root, e), { what, how, n });
      if (!reached) break;
      const again = JSON.parse(e.saved!);
      if (again.resources.some((r: any) => r.action !== 'noop' && !r.appliedAt) || again.release) await apply(p.root, e, again);
      assert.deepEqual([tagsOn(e, 'A'), tagsOn(e, 'B'), e.fake.tags.size, changes(await plan(p.root, e))], [['new'], ['new', 'other'], 3, []], `${what} ${n} ${how}`);
    }
  }
}));

// ---- pull and restore ------------------------------------------------------------

const MAIN = 'DefMain000000000';
const T = { x: { id: 'TagX000000000000', name: 'x', ...stamps }, y: { id: 'TagY000000000000', name: 'y', ...stamps } };
const withTags = (w: Workspace, env: 'default' | 'prod' = 'default') => {
  for (const tag of Object.values(T)) w.n8n[env].tags.set(tag.id, tag);
};
const META = 'n8c/workflows/main/metadata.json';
const meta = (w: Workspace) => JSON.parse(w.read(META));
const setMeta = (w: Workspace, change: any) => writeFileSync(join(w.dir, META), JSON.stringify({ ...meta(w), ...change }, null, 2) + '\n');
const onDefault = (w: Workspace) => w.n8n.default.workflows.get(MAIN);

test('pull writes the tags as a sorted list in metadata.json, and the plan after it is clean', async (t) => {
  const w = await workspace(t);
  withTags(w);
  await w.workflow('default', MAIN, { name: 'Main', nodes: [node('Set')], tags: [T.y, T.x] }, 'main');
  await w.workflow('default', 'DefBare000000000', { name: 'Bare', nodes: [node('Set')] }, 'bare');
  await w.cli('pull', '-y');
  assert.deepEqual(meta(w), { name: 'Main', tags: ['x', 'y'] });
  assert.deepEqual(JSON.parse(w.read('n8c/workflows/bare/metadata.json')), { name: 'Bare' }, 'no tags: the key is not written');
  assert.doesNotMatch(w.read('n8c/workflows/main/apply.ts'), /tags/);
  assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update/);
  const first = w.files();
  assert.match(await w.cli('pull', '-y'), /nothing changed/);
  assert.deepEqual(w.files(), first);
});

test('pull follows tags added and removed on n8n; a file that names tags gets an empty list', async (t) => {
  const w = await workspace(t);
  withTags(w);
  await w.workflow('default', MAIN, { name: 'Main', nodes: [node('Set')] }, 'main');
  await w.cli('pull', '-y');
  assert.equal(meta(w).tags, undefined);
  onDefault(w).tags = [T.x];
  await w.cli('pull', '-y');
  assert.deepEqual(meta(w).tags, ['x']);
  onDefault(w).tags = [];
  await w.cli('pull', '-y');
  assert.deepEqual(meta(w).tags, []);
});

test('pull from an n8n that reports no tags leaves those in the files', async (t) => {
  const w = await workspace(t);
  await w.workflow('default', MAIN, { name: 'Main', nodes: [node('Set')] }, 'main');
  await w.cli('pull', '-y');
  setMeta(w, { tags: ['x'] });
  const send = w.n8n.default.fetch;
  w.n8n.default.fetch = (async (url: any, init: any) => {
    const r = await send(url, init);
    return new Response((await r.text()).replace(/,"tags":\[\]/g, ''), { status: r.status });
  }) as typeof fetch;
  onDefault(w).name = 'Main renamed';
  await w.cli('pull', '-y');
  assert.deepEqual(meta(w), { name: 'Main renamed', tags: ['x'] });
});

test('a workflow written by hand without tags is kept, and its tags on n8n are reported', async (t) => {
  const w = await workspace(t);
  withTags(w);
  await w.workflow('default', MAIN, { name: 'Main', nodes: [node('Set')], tags: [T.x] }, 'main');
  w.write(META, JSON.stringify({ name: 'Main' }));
  w.write('n8c/workflows/main/apply.ts', `// by hand\nexport default { name: 'Main', connections: {}, settings: {}, nodes: ${JSON.stringify([node('Set')])} };\n`);
  assert.match(await w.cli('pull', '-y'), /Main: differs from n8n in tags; kept, because its files do not set that/);
  assert.match(w.read('n8c/workflows/main/apply.ts'), /by hand/);
});

test('outside the default environment pull reports tags that differ, and writes none', async (t) => {
  const w = await workspace(t);
  withTags(w, 'prod');
  await w.workflow('prod', 'ProdMain00000000', { name: 'Main', nodes: [node('Set')], tags: [T.y] }, 'main');
  w.write(META, JSON.stringify({ name: 'Main', tags: ['x'] }));
  w.write('n8c/workflows/main/apply.ts', `export default { name: 'Main', connections: {}, settings: { executionOrder: 'v1' }, nodes: ${JSON.stringify([node('Set')])} };\n`);
  assert.match(await w.cli('-e', 'prod', 'pull'), /Main: differs from n8n in tags/);
  assert.deepEqual(meta(w).tags, ['x']);
});

const hashes = async (w: Workspace) => [...(await w.cli('list')).matchAll(/^[* ] ([0-9a-f]{8})/gm)].map((m) => m[1]); // newest first

test('restore --apply puts the tags back as the release had them, also when its files named none', async (t) => {
  const w = await workspace(t);
  withTags(w);
  w.write(META, JSON.stringify({ name: 'Main' }));
  w.write('n8c/workflows/main/apply.ts', `export default { name: 'Main', connections: {}, settings: {}, nodes: ${JSON.stringify([node('Set')])} };\n`);
  await w.cli('apply', '--force', '-m', 'none');
  setMeta(w, { tags: ['x'] });
  assert.match(await w.cli('apply', '--force', '-m', 'x'), /\(tags\)\n {6}tags: \+ x/);
  setMeta(w, { tags: ['x', 'y'] });
  await w.cli('apply', '--force', '-m', 'xy');
  const row = [...w.n8n.default.workflows.values()][0];
  const names = () => row.tags.map((tag: any) => tag.name).sort();
  assert.deepEqual(names(), ['x', 'y']);
  const [, x, none] = await hashes(w);
  await w.cli('restore', x, '--apply');
  assert.deepEqual([names(), meta(w).tags], [['x'], ['x']]);
  await w.cli('restore', none, '--apply');
  assert.deepEqual([names(), meta(w).tags], [[], []]);
  assert.equal(w.n8n.default.tags.size, 2, 'the tags themselves stay');
  assert.match(await w.cli('plan'), /0 to update/);
});

test('a release that says nothing about tags, as an older n8c made it, leaves them in the files and on n8n', async (t) => {
  const w = await workspace(t);
  withTags(w);
  await w.workflow('default', MAIN, { name: 'Main', nodes: [node('Set')], tags: [T.x] }, 'main');
  await w.cli('pull', '-y');
  const { checksum } = await import('../src/checksum.ts');
  // tags: what a raw n8n export pasted into apply.ts left in an old release.
  const body = { name: 'Main before', active: false, connections: {}, settings: {}, nodes: [node('Set')], tags: [{ id: '1', name: 'old export' }] };
  await w.store('default', (s) => s.withTransaction((x) => s.createSnapshot('workflows', 'old', [{ localId: 'main', name: body.name, body, checksum: checksum(body) }], 'c', x)));
  await w.cli('restore', 'old', '--apply');
  assert.deepEqual([onDefault(w).name, onDefault(w).tags, meta(w)], ['Main before', [T.x], { name: 'Main before', tags: ['x'] }]);
  assert.doesNotMatch(readFileSync(join(w.dir, 'n8c/workflows/main/apply.ts'), 'utf8'), /tags|old export/);
});

// ---- found by review -------------------------------------------------------------

const byHand = (w: Workspace, extra = '') => {
  w.write(META, JSON.stringify({ name: 'Main', settings: { executionOrder: 'v1' }, active: false }));
  w.write('n8c/workflows/main/nodes/s/metadata.json', JSON.stringify({ name: 'Set', type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0] }));
  w.write('n8c/workflows/main/nodes/s/apply.ts', `// by hand\nexport default (${extra ? '{ vars }: any' : ''}) => ({ a: ${extra || '1'} });\n`);
};
const only = (w: Workspace) => [...w.n8n.default.workflows.values()].find((x) => x.name.startsWith('Main'));

for (const reads of ['', "vars.optional('X') ?? 1"]) test(`restore of a release leaves files that never named tags as they are${reads ? ', also when they read vars' : ''}`, async (t) => {
  const w = await workspace(t);
  withTags(w);
  byHand(w, reads);
  await w.cli('apply', '--force', '-m', 'one');
  only(w).tags = [T.x];
  w.write('n8c/workflows/main/nodes/s/apply.ts', w.read('n8c/workflows/main/nodes/s/apply.ts').replace('a:', 'b:'));
  await w.cli('apply', '--force', '-m', 'two');
  const before = w.files('n8c/workflows');
  const [two] = await hashes(w);
  assert.match(await w.cli('restore', two, '--apply'), /Plan: 0 to create, 0 to update/);
  assert.deepEqual(w.files('n8c/workflows'), before);
});

test('a difference in tags alone changes metadata.json alone, on pull and on restore', async (t) => {
  const w = await workspace(t);
  withTags(w);
  byHand(w, "vars.optional('X') ?? 1");
  setMeta(w, { tags: ['x'] });
  await w.cli('apply', '--force', '-m', 'x');
  const { [META]: _m, ...source } = w.files('n8c/workflows');
  const { tags: _t, ...bare } = meta(w);
  only(w).tags = [T.y];
  await w.cli('pull', '-y');
  assert.deepEqual(meta(w), { ...bare, tags: ['y'] });
  w.write(META, JSON.stringify(bare)); // the files name none any more; the release did
  const release = (await hashes(w))[1];
  await w.cli('restore', release, '--apply');
  assert.deepEqual([meta(w), only(w).tags], [{ ...bare, tags: ['x'] }, [T.x]]);
  const { [META]: _n, ...after } = w.files('n8c/workflows');
  assert.deepEqual(after, source);
});

test('tags that the overlay changes are kept and reported by a pull', async (t) => {
  const w = await workspace(t);
  withTags(w);
  byHand(w);
  setMeta(w, { tags: ['z'] });
  w.write('n8c.overlay.default.ts', "export default { replace: { z: 'x' } };\n");
  await w.cli('apply', '--force');
  only(w).tags = [T.y];
  assert.match(await w.cli('pull', '-y'), /Main: differs from n8n in tags; kept, because n8c\.overlay\.default\.ts changes it/);
  assert.deepEqual(meta(w).tags, ['z']);
});

test('a release holds the tags every workflow had then, also of one that apply did not send', async (t) => {
  const w = await workspace(t);
  withTags(w);
  byHand(w);
  await w.cli('apply', '--force', '-m', 'one');
  // As an older n8c left it: the database says nothing about tags.
  await w.store('default', async (s) => {
    const docs = (await s.getLive('workflows')).map((d: any) => { const { tags: _t, tagsOnN8n: _o, ...body } = d.body; return { ...d, body }; });
    await s.withTransaction((x) => s.putLive('workflows', docs, x));
  });
  w.write('n8c/workflows/other/metadata.json', JSON.stringify({ name: 'Other' }));
  w.write('n8c/workflows/other/apply.ts', `export default { name: 'Other', connections: {}, settings: {}, nodes: ${JSON.stringify([node('Set')])} };\n`);
  await w.cli('apply', '--force', '-m', 'two');
  only(w).tags = [T.y];
  w.write('n8c/prompts/p/metadata.json', JSON.stringify({ name: 'P' }));
  w.write('n8c/prompts/p/apply.ts', "export default { key: 'p', content: 'x' };\n");
  await w.cli('apply', '--force', '-m', 'three');
  setMeta(w, { tags: ['x'] });
  await w.cli('apply', '--force', '-m', 'four');
  const [, three, two] = await hashes(w);
  const names = () => only(w).tags.map((x: any) => x.name);
  await w.cli('restore', three, '--apply');
  assert.deepEqual(names(), ['y']);
  await w.cli('restore', two, '--apply');
  assert.deepEqual(names(), []);
});

test('content that went out is in the release although its tags failed, with the tags n8n has', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start]));
  await deploy(p.root, e);
  tagOnN8n(e, 'A', 'had');
  p.workflow('a', wf('A', [start, set('More')], { tags: ['x'], settings: { executionTimeout: 60 } }));
  p.workflow('c', wf('C', [start], { tags: ['x'] }));
  e.fake.fail({ method: 'GET', path: /\/tags$/ }, { status: 403 }, Infinity);
  const done = await apply(p.root, e, await plan(p.root, e));
  assert.equal(done.applied!.failed.length, 2);
  const [last] = (await e.store.listVersions('workflows')).filter((v) => v.isActive);
  const held = Object.fromEntries((await e.store.getVersion('workflows', last.versionId)).map((d: any) => [d.localId, [d.body.nodes.length, d.body.tags]]));
  assert.deepEqual(held, { a: [2, ['had']], c: [1, []] });
  p.workflow('a', wf('A', [start, set('More')]));
  assert.deepEqual(row(await plan(p.root, e), 'a').fields, ['settings.executionTimeout']);
}));

test('a key that may not create tags still sets those that exist', () => run(async (p) => {
  const e = environment('3.3');
  newTag(e, 'x');
  p.workflow('a', wf('A', [start], { tags: ['new'] }));
  p.workflow('b', wf('B', [start], { tags: ['x'] }));
  p.workflow('c', wf('C', [start], { tags: ['newer'] }));
  e.fake.fail({ method: 'POST', path: /\/tags$/ }, { status: 403 }, Infinity);
  const from = e.fake.calls.length;
  const done = await apply(p.root, e, await plan(p.root, e));
  assert.deepEqual([done.applied!.ok, tagsOn(e, 'B')], [['b'], ['x']]);
  assert.match(errorsOf(done).c, /n8n refuses the API key \(403\) — it needs the scopes tag:list/);
  assert.equal(writes(e, from).filter((c) => c.startsWith('POST tags')).length, 1);
}));

test('a release is written also when n8n does not say which tags the workflows have at the end', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('a', wf('A', [start], { active: false }));
  const state = await plan(p.root, e);
  const send = e.fetch;
  let sent = false;
  connect(e, (async (url: any, init: any) => {
    sent ||= init.method === 'PUT';
    if (sent && init.method === 'GET' && /\/workflows$/.test(String(url))) throw new TypeError('fetch failed');
    return send(url, init);
  }) as typeof fetch);
  const done = await apply(p.root, e, state);
  assert.deepEqual([done.applied!.failed, done.release, (await e.store.listVersions('workflows')).length], [[], undefined, 1]);
}));
