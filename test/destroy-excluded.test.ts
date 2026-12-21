import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workspace, node, type Workspace } from './helpers/workspace.ts';
import type { FakeN8nVersion } from './helpers/fake-n8n.ts';

// `plan --destroy` in an environment whose overlay excludes a workflow. When the
// environment's database has the excluded workflow's n8n ID, the plan already knows
// it. Without one (made on n8n by hand, or a new database), the workflow on n8n has
// no file and no ID here, and only its name says it is the excluded one.

const json = (v: unknown) => JSON.stringify(v, null, 2);
const wf = (name: string) => ({ name, active: false, nodes: [node('Work')], connections: {}, settings: { executionOrder: 'v1' } });
function workflowFile(w: Workspace, localId: string, name: string, apply = `export default ${json(wf(name))};\n`): void {
  w.write(`n8c/workflows/${localId}/metadata.json`, json({ name }) + '\n');
  w.write(`n8c/workflows/${localId}/apply.ts`, apply);
}
const overlay = (w: Workspace, value: unknown) => w.write('n8c.overlay.prod.ts', `export default ${json(value)};\n`);
// The plan's rows for workflows it deletes, by name.
const deletes = (out: string) => [...out.matchAll(/^\s*removed - workflow\s+\[[^\]]+\]\s+(.+?)\s*$/gm)].map((m) => m[1]);
const notices = (out: string, text: RegExp) => out.split('\n').filter((l) => l.includes('⚠') && text.test(l));
const destroys = (out: string) => Number(/Plan: \d+ to create, \d+ to update, (\d+) to destroy\./.exec(out)?.[1]);

// Production has Main (deployed) and Report (excluded there); on its n8n, besides
// what the files deploy, a hand-made "Report" and a workflow no file has, "Stray".
async function production(t: any, version: FakeN8nVersion, opts: { reportId?: boolean } = {}) {
  const w = await workspace(t, {}, { prod: version });
  workflowFile(w, 'main', 'Main');
  workflowFile(w, 'report', 'Report');
  overlay(w, { exclude: ['report'] });
  await w.workflow('prod', 'HandReport000001', wf('Report'), opts.reportId ? 'report' : undefined);
  await w.workflow('prod', 'Stray00000000001', wf('Stray'));
  return w;
}

for (const version of ['2.14', '3.3'] as FakeN8nVersion[]) {
  test(`n8n ${version}: an excluded workflow on n8n with no ID here is not deleted by plan --destroy or apply --force --destroy, and the plan says why once`, async (t) => {
    const w = await production(t, version);
    const out = await w.cli('-e', 'prod', 'plan', '--destroy');
    assert.equal(destroys(out), 1, out);
    assert.deepEqual(deletes(out), ['Stray'], out);
    const said = notices(out, /excluded workflow "report"/);
    assert.equal(said.length, 1, out);
    assert.match(said[0], /"Report"/);

    const applied = await w.cli('-e', 'prod', 'apply', '--force', '--destroy');
    assert.equal(notices(applied, /excluded workflow "report"/).length, 1, applied);
    const fake = w.n8n.prod;
    const report = fake.workflows.get('HandReport000001');
    assert.ok(report, 'Report is still on n8n');
    assert.equal(report.isArchived, false, 'Report is not archived');
    assert.ok(!fake.calls.some((c) => c.method !== 'GET' && c.path.includes('HandReport000001')), 'nothing was sent to Report');
    // The workflow with another name goes as before: archived from 2.15, deleted before.
    const stray = fake.workflows.get('Stray00000000001');
    if (version === '2.14') assert.equal(stray, undefined);
    else assert.equal(stray?.isArchived, true);
  });

  test(`n8n ${version}: an excluded workflow whose ID is recorded here is left alone as before, with no notice`, async (t) => {
    const w = await production(t, version, { reportId: true });
    const out = await w.cli('-e', 'prod', 'plan', '--destroy');
    assert.deepEqual(deletes(out), ['Stray'], out);
    assert.deepEqual(notices(out, /excluded workflow/), [], out);
  });

  test(`n8n ${version}: two excluded workflows with the same name: nothing of that name is deleted, and the notice names both`, async (t) => {
    const w = await production(t, version);
    workflowFile(w, 'report-copy', 'Report');
    overlay(w, { exclude: ['report', 'report-copy'] });
    await w.workflow('prod', 'HandReport000002', wf('Report'));
    const out = await w.cli('-e', 'prod', 'plan', '--destroy');
    assert.deepEqual(deletes(out), ['Stray'], out);
    const said = notices(out, /excluded workflows "report" and "report-copy"/);
    assert.equal(said.length, 1, out);
  });

  test(`n8n ${version}: an excluded workflow whose name cannot be read: no workflow without a file and an ID here is deleted, and the notice says why`, async (t) => {
    const w = await production(t, version);
    workflowFile(w, 'report', 'Report', "export default ({ vars }) => ({ name: vars.require('REPORT_NAME'), nodes: [], connections: {} });\n");
    const out = await w.cli('-e', 'prod', 'plan', '--destroy');
    assert.equal(destroys(out), 0, out);
    assert.deepEqual(deletes(out), [], out);
    const said = notices(out, /workflow "report" is excluded/);
    assert.equal(said.length, 1, out);
    assert.match(said[0], /could not be read/);
    assert.match(said[0], /REPORT_NAME/);
    // A body with no name is no name to go by either.
    workflowFile(w, 'report', 'Report', "export default { nodes: [], connections: {} };\n");
    const again = await w.cli('-e', 'prod', 'plan', '--destroy');
    assert.equal(destroys(again), 0, again);
    assert.match(notices(again, /workflow "report" is excluded/).join('\n'), /gives no name/);
  });

  test(`n8n ${version}: the notice for an excluded workflow whose name cannot be read masks a secret its error repeats`, async (t) => {
    const w = await production(t, version);
    w.variable('prod', 'REPORT_SETTINGS', 's3cr3t-example-value');
    workflowFile(w, 'report', 'Report', "export default ({ vars }) => ({ ...JSON.parse(vars.require('REPORT_SETTINGS')), nodes: [], connections: {} });\n");
    const out = await w.cli('-e', 'prod', 'plan', '--destroy');
    assert.equal(destroys(out), 0, out);
    const said = notices(out, /workflow "report" is excluded/);
    assert.equal(said.length, 1, out);
    assert.match(said[0], /not valid JSON/);
    assert.ok(!out.includes('s3cr3t-example-value'), out);
  });

  test(`n8n ${version}: with nothing excluded, or in the default environment, a workflow on n8n with no file is planned for deletion as before`, async (t) => {
    const w = await production(t, version);
    overlay(w, {});
    const out = await w.cli('-e', 'prod', 'plan', '--destroy');
    assert.deepEqual(deletes(out).sort(), ['Report', 'Stray'], out);
    assert.deepEqual(notices(out, /excluded/), [], out);
    // The default environment has no overlay at all; its n8n has the same two.
    await w.workflow('default', 'HandReport000001', wf('Report'));
    await w.workflow('default', 'Stray00000000001', wf('Stray'));
    const def = await w.cli('plan', '--destroy');
    assert.deepEqual(deletes(def).sort(), ['Report', 'Stray'], def);
    assert.deepEqual(notices(def, /excluded/), [], def);
  });
}
