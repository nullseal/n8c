import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { computePlan, type State } from '../src/engine/state.ts';
import type { FakeN8n, FakeN8nVersion } from './helpers/fake-n8n.ts';
import { apply, changes, connect, deploy, endState, environment, failOn, onN8n, plan, project, start, set, stopped, wf, writes, type Env } from './helpers/apply-harness.ts';
import { workspace, node, type EnvName, type Workspace } from './helpers/workspace.ts';

// Data tables: the definition (name and columns) is kept in data-tables/<localId>/, made
// and extended by apply, and never used to delete anything. Rows are n8n's alone.

const VERSIONS: FakeN8nVersion[] = ['2.14', '2.22', '2.49', '3.3', '3.8'];
const NEWER = VERSIONS.slice(1); // n8n changes the columns of a table through its API from 2.19 on
const columns = (spec: string) => spec.split(' ').filter(Boolean).map((c) => { const [name, type = 'string'] = c.split(':'); return { name, type }; });
const table = (name: string, spec: string) => ({ name, columns: columns(spec) });
const token = (localId: string) => `{{n8c:dataTable:${localId}}}`;
const uses = (value: string, extra: any = {}, name = 'Rows') => ({ ...set(name, { resource: 'row', dataTableId: { __rl: true, mode: 'list', value, ...extra } }), type: 'n8n-nodes-base.dataTable' });
const run = async (body: (p: ReturnType<typeof project>) => Promise<void>) => { const p = project(); try { await body(p); } finally { p.done(); } };
const errorsOf = (s: State) => Object.fromEntries(s.applied!.failed.map((f) => [f.localId, f.error]));
const row = (s: State, localId: string) => s.resources.find((r) => r.localId === localId)!;
const tableOn = (fake: FakeN8n, name: string): any => {
  const all = [...fake.dataTables.values()].filter((t) => t.name === name);
  assert.equal(all.length, 1, `n8n has ${all.length} data tables named "${name}"`);
  return all[0];
};
const shape = (t: any): string => [...t.columns].sort((a, b) => a.index - b.index).map((c: any) => `${c.name}:${c.type}`).join(' ');
const ROWS = [{ id: 1, sku: 'one', qty: 1 }, { id: 2, sku: 'two', qty: 2 }];
let seq = 0;
// A table made on n8n by hand.
function made(fake: FakeN8n, name: string, spec: string, extra: any = {}): any {
  const id = extra.id ?? `Hand${++seq}`.padEnd(16, '0');
  fake.dataTables.set(id, { id, name, projectId: 'personal', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', rows: [], columns: columns(spec).map((c, index) => ({ id: `${id}c${index}`, ...c, index })), ...extra });
  return fake.dataTables.get(id);
}
async function planned(p: ReturnType<typeof project>, e: Env): Promise<{ state: State; warnings: string[] }> {
  const warnings: string[] = [];
  return { state: await computePlan(e.store, p.root, e.ctx, { version: '0', onWarning: (m) => { warnings.push(m); } }), warnings };
}
const refusal = (p: ReturnType<typeof project>, e: Env): Promise<string> => plan(p.root, e).then(() => assert.fail('planned'), (err) => err.message);
// No request n8c makes may name rows, whatever a test does.
const noRows = (fake: FakeN8n) => assert.ok(!fake.calls.some((c) => /\/rows/.test(c.path) || c.method === 'DELETE' && /data-tables/.test(c.path)), 'no request reads, writes or deletes rows, or deletes anything of a data table');

// ---- create and extend -----------------------------------------------------------

for (const version of VERSIONS) test(`n8n ${version}: apply creates a table with its columns in order, and the next plan has no changes`, () => run(async (p) => {
  const e = environment(version);
  p.table('orders', table('Orders', 'sku qty:number when:date ok:boolean'));
  const state = await plan(p.root, e);
  assert.deepEqual(changes(state), ['dataTables:orders:create']);
  await apply(p.root, e, state);
  assert.equal(shape(tableOn(e.fake, 'Orders')), 'sku:string qty:number when:date ok:boolean');
  assert.deepEqual(await e.store.getDefinitions('default', 'dataTables'), { orders: tableOn(e.fake, 'Orders').id });
  assert.deepEqual((await e.store.listVersions('dataTables')).length, 1, 'the release holds the definition');
  assert.deepEqual(changes(await plan(p.root, e)), []);
  noRows(e.fake);
}));

for (const version of NEWER) test(`n8n ${version}: a new column is added where the files have it, and the rows stay`, () => run(async (p) => {
  const e = environment(version);
  p.table('orders', table('Orders', 'sku qty:number'));
  await deploy(p.root, e);
  tableOn(e.fake, 'Orders').rows = structuredClone(ROWS);
  p.table('orders', table('Orders', 'first:date sku note qty:number last'));
  const state = await plan(p.root, e);
  assert.deepEqual(row(state, 'orders').fields, ['column first', 'column note', 'column last']);
  const from = e.fake.calls.length;
  await apply(p.root, e, state);
  assert.deepEqual(writes(e, from), ['POST Orders/columns first', 'POST Orders/columns note', 'POST Orders/columns last']);
  assert.equal(shape(tableOn(e.fake, 'Orders')), 'first:date sku:string note:string qty:number last:string');
  assert.deepEqual(tableOn(e.fake, 'Orders').rows, ROWS.map((r) => ({ ...r, first: null, note: null, last: null })));
  assert.deepEqual(changes(await plan(p.root, e)), []);
  noRows(e.fake);
}));

test('n8n before 2.19 cannot add a column through its API: the row says to add it in n8n, and the plan is clean once it is there', () => run(async (p) => {
  const e = environment('2.14');
  p.table('orders', table('Orders', 'sku'));
  await deploy(p.root, e);
  p.table('orders', table('Orders', 'sku note'));
  const done = await apply(p.root, e, await plan(p.root, e));
  assert.match(errorsOf(done).orders, /this n8n cannot add a column to a data table through its API \(n8n can from 2\.19 on\) — add the column "note" \(string\) in n8n, then run `n8c plan` again/);
  made(e.fake, 'Orders', 'sku note', { id: tableOn(e.fake, 'Orders').id });
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('a new name in the files renames the table: it is known by its ID here, and keeps its rows', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku'));
  await deploy(p.root, e);
  const { id } = tableOn(e.fake, 'Orders');
  p.table('orders', table('Sales', 'sku'));
  const state = await plan(p.root, e);
  assert.deepEqual(row(state, 'orders').fields, ['name']);
  const from = e.fake.calls.length;
  await apply(p.root, e, state);
  assert.deepEqual([writes(e, from), tableOn(e.fake, 'Sales').id], [['PATCH Sales'], id]);
}));

test('the order of columns is no difference', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku qty:number'));
  await deploy(p.root, e);
  p.table('orders', table('Orders', 'qty:number sku'));
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

// ---- what could lose values ------------------------------------------------------

test('a column the files do not name stays, and the plan says so: also one that was renamed in the files', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku qty:number'));
  await deploy(p.root, e);
  tableOn(e.fake, 'Orders').rows = structuredClone(ROWS);
  p.table('orders', table('Orders', 'sku'));
  const { state, warnings } = await planned(p, e);
  assert.deepEqual(changes(state), []);
  assert.deepEqual(warnings, ['data table "Orders": column "qty" is on n8n and not in the files. n8c leaves it there: deleting a column deletes its values. Delete it in n8n, or add it to the files. A column renamed in the files is a new one to n8c: rename it in n8n, then in the files']);
  p.table('orders', table('Orders', 'sku amount:number'));
  await deploy(p.root, e);
  assert.equal(shape(tableOn(e.fake, 'Orders')), 'sku:string amount:number qty:number');
  assert.deepEqual(tableOn(e.fake, 'Orders').rows.map((r: any) => r.qty), [1, 2]);
  noRows(e.fake);
}));

test('another type for a column stops the plan: n8n can only change it by deleting the column', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku qty:number'));
  await deploy(p.root, e);
  p.table('orders', table('Orders', 'sku qty'));
  assert.match(await refusal(p, e), /data table "Orders": column "qty" is number on n8n and string in the files\. n8n cannot change the type of a column, and n8c does not delete one, because its values would be lost — set it back to number, or give the new column another name/);
  p.table('orders', table('Orders', 'sku QTY:number'));
  assert.match(await refusal(p, e), /data table "Orders": column "QTY" differs from n8n's "qty" only in case, and n8n takes one of them — write "qty"/);
}));

test('a table without a folder stays on n8n, also with --destroy, and the next release no longer holds it', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku'));
  p.table('stock', table('Stock', 'sku'));
  await deploy(p.root, e);
  made(e.fake, 'By hand', 'x');
  p.remove('data-tables', 'orders');
  const { state, warnings } = await planned(p, e);
  assert.deepEqual([changes(state), state.orphans, warnings], [[], [], ['data table "Orders" has no folder any more, and stays on n8n: n8c never deletes a data table']]);
  assert.deepEqual(changes(await plan(p.root, e, { destroy: true })), []);
  p.workflow('w', wf('W', [start]));
  await deploy(p.root, e, { destroy: true });
  assert.deepEqual([...e.fake.dataTables.values()].map((t) => t.name).sort(), ['By hand', 'Orders', 'Stock']);
  const [last] = (await e.store.listVersions('dataTables')).filter((v) => v.isActive);
  assert.deepEqual((await e.store.getVersion('dataTables', last.versionId)).map((d) => d.localId), ['stock']);
  assert.deepEqual((await planned(p, e)).warnings, []);
  noRows(e.fake);
}));

test('an excluded table is not compared, made or forgotten', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku'));
  p.table('stock', table('Stock', 'sku'));
  await deploy(p.root, e);
  p.overlay('default', "export default { exclude: ['orders'] };\n");
  p.table('orders', table('Orders', 'sku more'));
  p.table('stock', table('Stock', 'sku more'));
  const state = await plan(p.root, e, { destroy: true });
  assert.deepEqual(changes(state), ['dataTables:stock:update']);
  await apply(p.root, e, state);
  assert.deepEqual((await e.store.getLive('dataTables')).map((d) => d.localId).sort(), ['orders', 'stock']);
  assert.equal(shape(tableOn(e.fake, 'Orders')), 'sku:string');
}));

test('the overlay: replace reaches the name and never a column; forbid finds text in both', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('staging_orders', 'staging_id'));
  p.overlay('default', "export default { replace: { staging: 'prod' } };\n");
  await deploy(p.root, e);
  assert.equal(shape(tableOn(e.fake, 'prod_orders')), 'staging_id:string');
  p.overlay('default', "export default { forbid: ['staging'] };\n");
  const message = await refusal(p, e);
  assert.match(message, /data table "orders": name: holds "staging"/);
  assert.match(message, /data table "orders": columns\[0\]\.name: holds "staging"/);
}));

// ---- finding a table -------------------------------------------------------------

test('a table n8n has under the name is used, its ID recorded, and what it lacks added', () => run(async (p) => {
  const e = environment('3.3');
  const orders = made(e.fake, 'Orders', 'sku', { rows: structuredClone(ROWS) });
  made(e.fake, 'Stock', 'sku');
  p.table('orders', table('Orders', 'sku note'));
  p.table('stock', table('Stock', 'sku'));
  const state = await plan(p.root, e);
  assert.deepEqual([changes(state), row(state, 'orders').fields, row(state, 'stock').fields],
    [['dataTables:orders:update', 'dataTables:stock:update'], ['found on n8n by its name', 'column note'], ['found on n8n by its name']]);
  await apply(p.root, e, state);
  assert.equal((await e.store.getDefinitions('default', 'dataTables')).orders, orders.id);
  assert.equal(e.fake.dataTables.size, 2);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('two tables of one name, in two projects, stop the plan unless the ID is recorded or n8nProjectId tells', () => run(async (p) => {
  const e = environment('3.3');
  const [a, b] = [made(e.fake, 'Orders', 'sku'), made(e.fake, 'Orders', 'sku', { projectId: 'team' })];
  p.table('orders', table('Orders', 'sku'));
  assert.match(await refusal(p, e), new RegExp(`data table "Orders": n8n has 2 tables of that name \\(${a.id}, ${b.id}\\), and n8c cannot tell which is meant — set n8nProjectId in n8c\\.config\\.json, or rename one`));
  const t = environment('3.3', { projectId: 'team' });
  t.fake.dataTables.set(a.id, a); t.fake.dataTables.set(b.id, b);
  await deploy(p.root, t);
  assert.equal((await t.store.getDefinitions('default', 'dataTables')).orders, b.id);
}));

test('a table deleted on n8n is created again, empty, and what uses it gets the new ID in the same apply', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku'));
  p.workflow('w', wf('W', [start, uses(token('orders'))]));
  await deploy(p.root, e);
  const old = tableOn(e.fake, 'Orders').id;
  e.fake.dataTables.clear();
  const state = await plan(p.root, e);
  assert.deepEqual(changes(state), ['dataTables:orders:create', 'workflows:w:update']);
  await apply(p.root, e, state);
  const { id } = tableOn(e.fake, 'Orders');
  assert.notEqual(id, old);
  assert.equal(onN8n(e, 'W').nodes[1].parameters.dataTableId.value, id);
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

// ---- n8nProjectId ----------------------------------------------------------------

test('with n8nProjectId a table is made in that project', () => run(async (p) => {
  const e = environment('3.3', { projectId: 'team' });
  p.table('orders', table('Orders', 'sku'));
  await deploy(p.root, e);
  assert.equal(tableOn(e.fake, 'Orders').projectId, 'team');
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('an n8n that ignores the project says so after the create, and nothing is deleted', () => run(async (p) => {
  const e = environment('2.14', { projectId: 'team' });
  p.table('orders', table('Orders', 'sku'));
  const done = await apply(p.root, e, await plan(p.root, e));
  const { id } = tableOn(e.fake, 'Orders');
  assert.match(errorsOf(done).orders, new RegExp(`n8n made this data table \\(ID ${id}\\) in the API key's personal project, not in n8nProjectId team: n8n before 2\\.18 takes no project for one\\. n8c deletes no data table — move it in n8n, or delete it there`));
  assert.deepEqual(await e.store.getDefinitions('default', 'dataTables'), {});
  // It is not in the project's list, and n8n refuses a second one of that name.
  const again = await apply(p.root, e, await plan(p.root, e));
  assert.match(errorsOf(again).orders, /already exists in this project/);
}));

// ---- names and types -------------------------------------------------------------

test('a definition n8n would refuse stops the plan, with every problem', () => run(async (p) => {
  const e = environment('3.3');
  p.table('a', { name: 'A', columns: [{ name: '1x', type: 'string' }, { name: 'b', type: 'json' }, { name: 'createdAt', type: 'date' }, { name: 'Dup', type: 'string' }, { name: 'dup', type: 'string' }, 'c', { name: 'x'.repeat(64), type: 'string' }] });
  p.table('b', { name: ' ', columns: [] });
  p.table('c', { name: 'C' });
  p.write(join(p.root, 'data-tables', 'd', 'metadata.json'), JSON.stringify({ name: 'One name' }));
  p.write(join(p.root, 'data-tables', 'd', 'apply.ts'), "export default { name: 'Another', columns: [] };\n");
  p.table('e', table('Same', ''));
  p.table('f', table('Same', ''));
  const message = await refusal(p, e);
  for (const re of [
    /data table "a": column "1x" is not a name n8n takes: letters, digits and _, a letter first, at most 63/,
    /data table "a": column "b" has type "json", and n8n knows string, number, boolean and date/,
    /data table "a": column "createdAt" is one n8n makes itself/,
    /data table "a": column "dup" is there twice \(n8n does not tell upper and lower case apart\)/,
    /data table "a": columns\[5\] must be \{ name, type \}/,
    /data table "a": column "x{64}" is not a name n8n takes/,
    /data table "b": its name must have 1 to 128 characters, and no space at either end/,
    /data table "c": columns must be a list of \{ name, type \}/,
    /data table "d": metadata\.json says "One name" and apply\.ts returns "Another" — rename it in both/,
    /data tables "e" and "f" have the same name "Same", and n8c finds a table by its name — rename one/,
  ]) assert.match(message, re);
  assert.equal(e.fake.calls.filter((c) => c.method !== 'GET').length, 0);
}));

// ---- when n8n refuses ------------------------------------------------------------

test('a project without data tables asks n8n nothing about them', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('w', wf('W', [start]));
  await deploy(p.root, e);
  await plan(p.root, e, { destroy: true });
  assert.ok(!e.fake.calls.some((c) => c.path.includes('data-tables')));
}));

for (const [status, why] of [[403, /the API key may not list them \(403\) — it needs the scopes dataTable:list, dataTable:create, dataTable:update and dataTableColumn:create/], [404, /this n8n has no data tables in its API \(404\) — n8n has them from 2\.7 on/]] as const) {
  test(`an n8n that answers ${status}: tables are left out with a message, and the rest deploys`, () => run(async (p) => {
    const e = environment('3.3');
    p.table('orders', table('Orders', 'sku'));
    p.workflow('w', wf('W', [start]));
    e.fake.fail({ method: 'GET', path: /\/data-tables/ }, { status, body: { message: 'no' } }, Infinity);
    const { state, warnings } = await planned(p, e);
    assert.deepEqual(changes(state), ['workflows:w:create']);
    assert.match(warnings.join('\n'), /the data tables in the files are not deployed: /);
    assert.match(warnings.join('\n'), why);
    assert.deepEqual((await apply(p.root, e, state)).applied!.failed, []);
    p.workflow('w', wf('W', [start, uses(token('orders'))]));
    assert.match(await refusal(p, e), /workflow "w": node "Rows": parameters\.dataTableId\.value: \{\{n8c:dataTable:orders\}\} names a data table that has no ID in this environment, and it cannot be made here/);
  }));
}

test('any other error stops the plan', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku'));
  e.fake.fail({ method: 'GET', path: /\/data-tables/ }, { status: 500 });
  assert.match(await refusal(p, e), /500/);
}));

test('a key that may list but not write fails the table and what uses it, naming the scopes; the rest deploys', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku'));
  p.workflow('w', wf('W', [start, uses(token('orders'))]));
  p.workflow('v', wf('V', [start]));
  failOn(e, 'POST data-tables Orders', { status: 403, body: { message: 'Forbidden' } });
  const done = await apply(p.root, e, await plan(p.root, e));
  assert.deepEqual(done.applied!.ok, ['v']);
  assert.match(errorsOf(done).orders, /n8n refuses the API key \(403\) — it needs the scopes dataTable:list, dataTable:create/);
  assert.equal(errorsOf(done).w, 'not sent, because data table "Orders" failed');
  await apply(p.root, e, JSON.parse(e.saved!));
  assert.deepEqual(changes(await plan(p.root, e)), []);
}));

test('an apply without an n8n connection names data tables', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku'));
  const state = await plan(p.root, e);
  e.ctx.n8n = undefined;
  await assert.rejects(apply(p.root, e, state), /apply needs an n8n connection.*: 1 change\(s\) to data tables must be deployed/);
}));

test('a create whose answer is lost is found by its name on the next run', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku'));
  failOn(e, 'POST data-tables Orders', 'lost-after');
  const done = await apply(p.root, e, await plan(p.root, e));
  assert.match(errorsOf(done).orders, /fetch failed — run `n8c apply` again: it uses the table if n8n made it/);
  const again = await apply(p.root, e, JSON.parse(e.saved!));
  assert.deepEqual([again.applied!.failed, e.fake.dataTables.size], [[], 1]);
}));

test('an apply stopped at any call or state write ends the same after another run', () => run(async (p) => {
  const prepare = async () => {
    const e = environment('3.3');
    p.table('orders', table('Orders', 'sku'));
    p.workflow('w', wf('W', [start]));
    await deploy(p.root, e);
    tableOn(e.fake, 'Orders').rows = structuredClone(ROWS);
    p.table('orders', table('Sales', 'sku note'));
    p.table('stock', table('Stock', 'sku'));
    p.workflow('w', wf('W', [start, uses(token('stock')), uses(token('orders'), {}, 'More')]));
    return e;
  };
  const whole = await prepare();
  await deploy(p.root, whole);
  const { store: { dataTables: { active: _a, ...wantStore } }, tables, workflows } = await endState(whole);
  for (const what of ['call', 'state'] as const) for (const how of ['dies before', 'dies after'] as const) for (let n = 0; ; n++) {
    const e = await prepare();
    const { reached } = await stopped(p.root, e, await plan(p.root, e), { what, how, n });
    if (!reached) break;
    const again = JSON.parse(e.saved!);
    if (again.release || again.resources.some((r: any) => r.action !== 'noop' && !r.appliedAt)) await apply(p.root, e, again);
    const got = await endState(e);
    const { active: _b, ...store } = got.store.dataTables;
    assert.deepEqual({ store, tables: got.tables, workflows: got.workflows }, { store: wantStore, tables, workflows }, `${what} ${n} ${how}`);
  }
}));

// ---- workflows that use a table --------------------------------------------------

for (const type of ['n8n-nodes-base.dataTable', 'n8n-nodes-base.dataTableTool', 'n8n-nodes-base.evaluation', 'n8n-nodes-base.evaluationTrigger']) {
  test(`${type}: a token becomes this environment's ID, of a table made in the same apply too`, () => run(async (p) => {
    p.table('orders', table('Orders', 'sku'));
    p.workflow('w', wf('W', [start, { ...uses(token('orders')), type }]));
    const ids: string[] = [];
    for (const name of ['default', 'prod']) {
      const e = environment('3.3', { name, idPrefix: name === 'prod' ? 'Prod' : 'Def' });
      await deploy(p.root, e);
      const { id } = tableOn(e.fake, 'Orders');
      assert.deepEqual(onN8n(e, 'W').nodes[1].parameters.dataTableId, { __rl: true, mode: 'list', value: id });
      assert.deepEqual(changes(await plan(p.root, e)), []);
      ids.push(id);
    }
    assert.notEqual(ids[0], ids[1]);
  }));
}

test('a token that names no table, or is misspelt, stops the plan', () => run(async (p) => {
  const e = environment('3.3');
  p.workflow('w', wf('W', [start, uses(token('nope')), uses('{{n8c:dataTable: x}}', {}, 'Bad'), uses('{{n8c:workflow:w}}', {}, 'Wrong')]));
  const message = await refusal(p, e);
  assert.match(message, /node "Rows": parameters\.dataTableId\.value: \{\{n8c:dataTable:nope\}\} names data table "nope", which has no folder under data-tables\//);
  for (const [name, text] of [['Bad', '{{n8c:dataTable: x}}'], ['Wrong', '{{n8c:workflow:w}}']]) assert.ok(message.includes(`node "${name}": parameters.dataTableId.value: ${text} is not a reference n8c can read — write {{n8c:dataTable:<localId>}}`), message);
}));

test('a token for an excluded table goes to the one recorded here, and is refused when there is none', () => run(async (p) => {
  p.table('orders', table('Orders', 'sku'));
  const e = environment('3.3');
  await deploy(p.root, e);
  p.overlay('default', "export default { exclude: ['orders'] };\n");
  p.workflow('w', wf('W', [start, uses(token('orders'))]));
  await deploy(p.root, e);
  assert.equal(onN8n(e, 'W').nodes[1].parameters.dataTableId.value, tableOn(e.fake, 'Orders').id);
  assert.match(await refusal(p, environment('3.3')), /names data table "orders", which n8c\.overlay\.default\.ts excludes, so this environment does not have it/);
}));

test('a table by name, by an expression, or with no value is left as it is', () => run(async (p) => {
  const e = environment('3.3');
  const nodes = [uses('Orders', { mode: 'name' }, 'By name'), uses('={{ $json.t }}', { mode: 'id' }, 'Expression'), uses('', {}, 'Empty'), { ...uses('x', {}, 'No table'), parameters: { dataTableId: 7 } }];
  p.workflow('w', wf('W', [start, ...nodes]));
  const { warnings } = await planned(p, e);
  await deploy(p.root, e);
  assert.deepEqual(onN8n(e, 'W').nodes.slice(1).map((n: any) => n.parameters), nodes.map((n) => n.parameters));
  assert.deepEqual(warnings, []);
}));

test('a raw ID is sent as written, and the plan warns when this n8n has no such table or does not say', () => run(async (p) => {
  const e = environment('3.3', { name: 'prod' });
  const here = made(e.fake, 'Here', 'x');
  p.workflow('w', wf('W', [start, uses(here.id), uses('StagingTable0000', {}, 'Other'), uses('=StagingTable0001', { mode: 'id' }, 'Constant')]));
  const { warnings } = await planned(p, e);
  assert.deepEqual(warnings, ['Rows', 'Other', 'Constant'].slice(1).map((n, i) => `workflow "w": node "${n}": parameters.dataTableId.value: this n8n has no data table with the ID "StagingTable000${i}" that the API key can see, so the ID may be another environment's — write {{n8c:dataTable:<localId>}}, or give this environment's ID in the overlay`));
  e.fake.fail({ method: 'GET', path: /\/data-tables/ }, { status: 403 }, Infinity);
  assert.match((await planned(p, e)).warnings.join('\n'), /node "Rows": .*n8c cannot tell whether the data table ID ".*" is one of this n8n: the API key may not list them \(403\)/);
  const d = environment('3.3');
  d.fake.fail({ method: 'GET', path: /\/data-tables/ }, { status: 403 }, Infinity);
  assert.deepEqual((await planned(p, d)).warnings, [], 'the default environment wrote the ID itself');
}));

// ---- pull and restore ------------------------------------------------------------

const T1 = 'DefTable00000000';
const folders = (w: Workspace, kind = 'data-tables') => { const d = join(w.dir, 'n8c', kind); return existsSync(d) ? readdirSync(d).sort() : []; };
const dtNode = (value: string, cached = true) => node('Rows', { dataTableId: { __rl: true, mode: 'list', value, ...(cached ? { cachedResultName: 'Orders', cachedResultUrl: `/projects/p/datatables/${value}` } : {}) } }, { type: 'n8n-nodes-base.dataTable' });
const write = (w: Workspace, id: string, def: any) => { w.write(`n8c/data-tables/${id}/metadata.json`, JSON.stringify({ name: def.name })); w.write(`n8c/data-tables/${id}/apply.ts`, `export default ${JSON.stringify(def)};\n`); };
const hashes = async (w: Workspace) => [...(await w.cli('list')).matchAll(/^[* ] ([0-9a-f]{8})/gm)].map((m) => m[1]); // newest first
const recorded = (w: Workspace, env: EnvName) => w.store(env, (s) => s.getDefinitions(env, 'dataTables'));

test('pull writes each table\'s name and columns, no row and no ID, and workflows name it by its folder', async (t) => {
  const w = await workspace(t, { workflowRefs: 'token' });
  made(w.n8n.default, 'Orders', 'sku qty:number', { id: T1, rows: [{ id: 1, sku: 'secret row', qty: 1 }] });
  await w.workflow('default', 'DefMain000000000', { name: 'Main', nodes: [dtNode(T1)] }, 'main');
  assert.match(await w.cli('pull', '-y'), /pulled data-table 1 — /);
  const [id] = folders(w);
  assert.deepEqual(JSON.parse(w.read(`n8c/data-tables/${id}/metadata.json`)), { name: 'Orders' });
  const { default: get } = await import(join(w.dir, 'n8c/data-tables', id, 'apply.ts'));
  assert.deepEqual(get(), { name: 'Orders', columns: [{ name: 'sku', type: 'string' }, { name: 'qty', type: 'number' }] });
  const main = w.read('n8c/workflows/main/apply.ts');
  assert.ok(main.includes(`"value": "{{n8c:dataTable:${id}}}"`) && !main.includes('cachedResult'), main);
  assert.ok(!Object.values(w.files()).some((text) => text.includes(T1) || text.includes('secret row')));
  assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update/);
  const before = w.files();
  assert.match(await w.cli('pull', '-y'), /nothing changed/);
  assert.deepEqual(w.files(), before);
  noRows(w.n8n.default);
});

test('workflowRefs "id": pull writes tokens for tables all the same, and leaves a raw ID in a file that is in step', async (t) => {
  const w = await workspace(t);
  made(w.n8n.default, 'Orders', 'sku', { id: T1 });
  await w.workflow('default', 'DefMain000000000', { name: 'Main', nodes: [dtNode(T1)] }, 'main');
  await w.cli('pull', '-y');
  const main = w.read('n8c/workflows/main/apply.ts');
  assert.ok(/"value": "\{\{n8c:dataTable:[0-9a-f-]{36}\}\}"/.test(main) && !main.includes('cachedResult'), main);
  await w.cli('pull', '-y');
  assert.equal(w.read('n8c/workflows/main/apply.ts'), main);
  assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update/);
  w.n8n.default.workflows.get('DefMain000000000').nodes.push(node('More'));
  await w.cli('pull', '-y');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /"value": "\{\{n8c:dataTable:[\s\S]*"More"/);
  w.write('n8c/workflows/main/apply.ts', w.read('n8c/workflows/main/apply.ts').replace(/\{\{n8c:dataTable:[^}]*\}\}/, T1));
  const raw = w.files('n8c/workflows');
  await w.cli('pull', '-y');
  assert.ok(raw['n8c/workflows/main/apply.ts'].includes(T1));
});

test('a project and an n8n without data tables: pull prints nothing of them', async (t) => {
  const w = await workspace(t);
  await w.workflow('default', 'DefMain000000000', { name: 'Main', nodes: [node('Set')] }, 'main');
  assert.doesNotMatch(await w.cli('pull', '-y'), /data-table/);
  w.n8n.default.fail({ method: 'GET', path: /data-tables/ }, { status: 404, body: { message: 'not found' } });
  assert.doesNotMatch(await w.cli('pull', '-y'), /data.table/);
  w.n8n.default.fail({ method: 'GET', path: /data-tables/ }, { status: 403, body: { message: 'Forbidden' } });
  assert.match(await w.cli('pull', '-y'), /data tables were not pulled: the API key may not list them \(403\)/);
});

test('an n8n that stops listing tables loses neither the files nor the recorded IDs', async (t) => {
  const w = await workspace(t);
  made(w.n8n.default, 'Orders', 'sku', { id: T1 });
  await w.cli('pull', '-y');
  const [files, ids] = [w.files(), await recorded(w, 'default')];
  w.n8n.default.fail({ method: 'GET', path: /data-tables/ }, { status: 404, body: { message: 'not found' } });
  assert.match(await w.cli('pull', '-y'), /data tables were not pulled: this n8n has no data tables in its API \(404\)[\s\S]*nothing changed/);
  assert.deepEqual([w.files(), await recorded(w, 'default')], [files, ids]);
});

test('pull follows a new column, a new name and a table that is gone; the order of columns alone rewrites nothing', async (t) => {
  const w = await workspace(t);
  const orders = made(w.n8n.default, 'Orders', 'sku qty:number', { id: T1 });
  made(w.n8n.default, 'Stock', 'sku');
  await w.cli('pull', '-y');
  const before = w.files();
  [orders.columns[0].index, orders.columns[1].index] = [1, 0];
  await w.cli('pull', '-y');
  assert.deepEqual(w.files(), before);
  orders.name = 'Sales';
  orders.columns.push({ id: 'x', name: 'note', type: 'string', index: 2 });
  for (const [id, x] of w.n8n.default.dataTables) if (x.name === 'Stock') w.n8n.default.dataTables.delete(id);
  await w.cli('pull', '-y');
  const [id, ...rest] = folders(w);
  assert.deepEqual([rest, JSON.parse(w.read(`n8c/data-tables/${id}/metadata.json`)).name], [[], 'Sales']);
  assert.match(w.read(`n8c/data-tables/${id}/apply.ts`), /"note"/);
});

test('another environment finds its table by the name in the files, records its ID, and writes no file', async (t) => {
  const w = await workspace(t, { workflowRefs: 'token' });
  write(w, 'orders', table('Orders', 'sku'));
  made(w.n8n.prod, 'Orders', 'sku extra', { id: 'ProdTable0000000' });
  made(w.n8n.prod, 'Only here', 'x', { id: 'ProdTable0000001' });
  const files = w.files();
  const out = await w.cli('-e', 'prod', 'pull');
  assert.match(out, /data-table {2}\[orders\] {2}Orders: differs from n8n in columns/);
  assert.match(out, /Only here: on n8n, with no files/);
  assert.deepEqual([w.files(), (await recorded(w, 'prod')).orders], [files, 'ProdTable0000000']);
  assert.match(await w.cli('-e', 'prod', 'plan'), /Plan: 0 to create, 0 to update/);
});

test('pull --force from another environment writes tokens, and no ID of that n8n', async (t) => {
  const w = await workspace(t);
  made(w.n8n.prod, 'Orders', 'sku', { id: 'ProdTable0000000' });
  await w.workflow('prod', 'ProdMain00000000', { name: 'Main', nodes: [dtNode('ProdTable0000000')] }, 'main');
  await w.workflow('prod', 'ProdGone00000000', { name: 'Gone', nodes: [dtNode('ProdTable0000009')] }, 'gone');
  const out = await w.cli('-e', 'prod', 'pull', '--force', '-y');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /"\{\{n8c:dataTable:[0-9a-f-]{36}\}\}"/);
  assert.match(out, /Gone: not written, because IDs of this environment's n8n would go into the shared files: "ProdTable0000009" in node "Rows"/);
  assert.ok(!Object.values(w.files()).some((text) => text.includes('ProdTable')));
});

test('restore --apply: columns added since stay, a table deleted since is made again without rows, one added since stays on n8n', async (t) => {
  const w = await workspace(t, { workflowRefs: 'token' });
  const fake = w.n8n.default;
  write(w, 'orders', table('Orders', 'sku'));
  write(w, 'stock', table('Stock', 'sku'));
  await w.cli('apply', '--force', '-m', 'one');
  tableOn(fake, 'Orders').rows = [{ id: 1, sku: 'kept' }];
  tableOn(fake, 'Stock').rows = [{ id: 1, sku: 'lost' }];
  write(w, 'orders', table('Orders', 'sku note'));
  write(w, 'later', table('Later', 'x'));
  await w.cli('apply', '--force', '-m', 'two');
  fake.dataTables.delete(tableOn(fake, 'Stock').id);
  const [, one] = await hashes(w);
  const out = await w.cli('restore', one, '--apply');
  assert.match(out, /restored data-table → files\./);
  assert.match(out, /column "note" is on n8n and not in the files/);
  assert.deepEqual(folders(w), ['orders', 'stock']);
  assert.equal(shape(tableOn(fake, 'Orders')), 'sku:string note:string');
  assert.deepEqual([tableOn(fake, 'Orders').rows, tableOn(fake, 'Stock').rows, tableOn(fake, 'Later').rows], [[{ id: 1, sku: 'kept', note: null }], [], []]);
  noRows(fake);
});

// ---- found by review -------------------------------------------------------------

for (const env of ['prod', 'default'] as const) test(`${env}: a table pulled before the files had it goes to the folder of its name, by apply and by pull`, async (t) => {
  const w = await workspace(t, { workflowRefs: 'token' });
  const at = env === 'prod' ? ['-e', 'prod'] : [];
  const { id } = made(w.n8n[env], 'Orders', 'sku', { projectId: 'team', rows: structuredClone(ROWS) });
  await w.cli(...at, 'pull', '-y', '--no-export');
  write(w, 'orders', table('Orders', 'sku'));
  await w.cli(...at, 'pull', '-y', '--no-export');
  assert.deepEqual(await recorded(w, env), { orders: id });
  await w.store(env, (s) => s.withTransaction((x) => s.putDefinitions(env, 'dataTables', { '11111111-1111-4111-8111-111111111111': id }, x)));
  const out = await w.cli(...at, 'plan');
  assert.match(out, /~ data-table {2}\[orders\] {2}Orders {2}\(found on n8n by its name\)/);
  await w.cli(...at, 'apply');
  assert.deepEqual([await recorded(w, env), w.n8n[env].dataTables.size], [{ orders: id }, 1]);
  assert.doesNotMatch(await w.cli(...at, 'plan'), /no folder any more/);
});

test('a table that could not be made again holds back what uses it, and the same plan completes both', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku'));
  p.workflow('w', wf('W', [uses(token('orders'))], { active: false }));
  await deploy(p.root, e);
  e.fake.dataTables.clear();
  failOn(e, 'POST data-tables Orders', { status: 500 });
  const done = await apply(p.root, e, await plan(p.root, e));
  assert.equal(errorsOf(done).w, 'not sent, because data table "Orders" failed');
  await apply(p.root, e, JSON.parse(e.saved!));
  assert.equal(onN8n(e, 'W').nodes[0].parameters.dataTableId.value, tableOn(e.fake, 'Orders').id);
}));

test('an ID written as a constant expression is pulled as a token that plans clean', async (t) => {
  const w = await workspace(t, { workflowRefs: 'token' });
  made(w.n8n.default, 'Orders', 'sku', { id: T1 });
  const n = dtNode(`=${T1}`, false);
  n.parameters.dataTableId.mode = 'id';
  await w.workflow('default', 'DefMain000000000', { name: 'Main', nodes: [n] }, 'main');
  await w.cli('pull', '-y');
  assert.match(w.read('n8c/workflows/main/apply.ts'), /"value": "=\{\{n8c:dataTable:[0-9a-f-]{36}\}\}"/);
  assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update/);
});

test('pull gives an excluded table no second folder', async (t) => {
  const w = await workspace(t);
  write(w, 'orders', table('Orders', 'sku'));
  w.write('n8c.overlay.default.ts', "export default { exclude: ['orders'] };\n");
  made(w.n8n.default, 'Orders', 'sku');
  await w.cli('pull', '-y');
  assert.deepEqual(folders(w), ['orders']);
});

test('an n8n whose table list fails stops neither the plan nor the pull of a project without data tables', async (t) => {
  const w = await workspace(t);
  await w.workflow('default', 'DefMain000000000', { name: 'Main', nodes: [dtNode(T1)] }, 'main');
  w.n8n.default.fail({ method: 'GET', path: /data-tables/ }, { status: 500, body: { message: 'broken' } }, Infinity);
  assert.match(await w.cli('pull', '-y'), /data tables were not pulled: .*500.*broken[\s\S]*exported workflow/);
  assert.match(await w.cli('plan'), /Plan: 0 to create, 0 to update/);
  write(w, 'orders', table('Orders', 'sku'));
  assert.match(await w.fails('pull', '-y'), /500/);
});

test('restore replaces a file whose definition is broken', async (t) => {
  const w = await workspace(t);
  write(w, 'orders', table('Orders', 'sku'));
  await w.cli('apply', '--force', '-m', 'one');
  w.write('n8c/data-tables/orders/apply.ts', "export default { name: 'Orders', columns: [null] };\n");
  const [one] = await hashes(w);
  await w.cli('restore', one);
  assert.match(w.read('n8c/data-tables/orders/apply.ts'), /"sku"/);
});

test('a table that is gone since the plan is not made again by an update of it', () => run(async (p) => {
  const e = environment('3.3');
  p.table('orders', table('Orders', 'sku'));
  await deploy(p.root, e);
  p.table('orders', table('Orders', 'sku note'));
  const state = await plan(p.root, e);
  e.fake.dataTables.clear();
  assert.match(errorsOf(await apply(p.root, e, state)).orders, /n8n no longer has this data table — run `n8c plan` again/);
  assert.equal(e.fake.dataTables.size, 0);
}));

test('a name that one table gives up and a new one takes: the rename goes first', () => run(async (p) => {
  const e = environment('3.3');
  p.table('z-old', table('Orders', 'sku'));
  await deploy(p.root, e);
  p.table('z-old', table('Orders old', 'sku'));
  p.table('a-new', table('Orders', 'sku'));
  await deploy(p.root, e);
  assert.deepEqual([...e.fake.dataTables.values()].map((t) => t.name).sort(), ['Orders', 'Orders old']);
}));
