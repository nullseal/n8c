import type { Store, Doc } from '../store/store.ts';
import type { EntityContext } from '../entities/types.ts';
import { tableDef, tableDiff, tableProblems, type TableDef } from '../entities/data-table.ts';
import { checksum } from '../checksum.ts';
import { adoptTableIds, forbiddenLines, type Tree, type TreeEntry } from './apply.ts';
import { explained, noClearAnswer, type ApplyRun } from './apply-run.ts';
import type { Resource } from './state.ts';

// Data tables in a plan and an apply. An apply makes a table, adds columns to it and
// renames it: n8n keeps every row through each of these. It never deletes a table or a
// column, with --destroy neither.

const SCOPES = 'it needs the scopes dataTable:list, dataTable:create, dataTable:update and dataTableColumn:create';

// n8n's tables, or why this n8n or this key has none to offer. Any other error is thrown.
export interface Refused { refused: string; status: number; }
// `any`: any other error too, for a project that has no tables to lose sight of.
export function tablesRefused(e: any, any = false): Refused {
  if (e?.status === 403) return { refused: `the API key may not list them (403) — ${SCOPES}`, status: 403 };
  if (e?.status === 404 || e?.status === 405) return { refused: `this n8n has no data tables in its API (${e.status}) — n8n has them from 2.7 on`, status: e.status };
  if (any) return { refused: String(e?.message ?? e), status: 0 };
  throw e;
}
export type Listed = { tables: any[]; refused?: undefined } | { tables?: undefined } & Refused;
export async function listTables(ctx: EntityContext, any = false): Promise<Listed> {
  try { return { tables: await ctx.n8n!.listDataTables() }; } catch (e) { return tablesRefused(e, any); }
}

// n8n's copy of a table of the files: the one whose ID is recorded here, else the only
// one of its name that no other folder has. An ID recorded for a localId with no folder (a
// pull gives one to a table the files do not have) holds nothing back.
function find(tables: any[], ids: Record<string, unknown>, folders: ReadonlySet<string>, localId: string, def: TableDef): { table?: any; problem?: string } {
  const recorded = tables.find((t) => String(t.id) === String(ids[localId]));
  if (recorded) return { table: recorded };
  const others = new Set(Object.entries(ids).filter(([l]) => l !== localId && folders.has(l)).map(([, id]) => String(id)));
  const same = tables.filter((t) => t.name === def.name && !others.has(String(t.id)));
  if (same.length > 1) return { problem: `n8n has ${same.length} tables of that name (${same.map((t) => t.id).join(', ')}), and n8c cannot tell which is meant — set n8nProjectId in n8c.config.json, or rename one` };
  return { table: same[0] };
}

const LEFT = 'n8c leaves it there: deleting a column deletes its values. Delete it in n8n, or add it to the files. A column renamed in the files is a new one to n8c: rename it in n8n, then in the files';

export interface TablePlan { rows: Resource[]; problems: string[]; notices: string[]; listed?: Listed; }

// A project without data tables asks n8n nothing about them. The IDs found are kept for
// this run (adoptTableIds), so that the workflows are compared with them.
export async function planTables(store: Store, ctx: EntityContext, tree: Tree): Promise<TablePlan> {
  const plan: TablePlan = { rows: [], problems: [], notices: [] };
  const entries = tree.entries.dataTables;
  const live = new Map((await store.getLive('dataTables')).map((d) => [d.localId, d]));
  const here = new Set([...entries.map((e) => e.localId), ...tree.excluded.dataTables]);
  const ids = await ctx.getDefinitions('dataTables');
  // Unless a folder of another name has the table by now.
  const gone = (found: Record<string, string | undefined>): void => {
    const has = new Set(Object.values(found));
    for (const d of live.values()) if (!here.has(d.localId) && !has.has(String(ids[d.localId]))) plan.notices.push(`data table "${d.name}" has no folder any more, and stays on n8n: n8c never deletes a data table`);
  };
  const usable = entries.filter((e) => !problemsOf(e).length);
  if (!usable.length || !ctx.n8n) { gone({}); return plan; }
  plan.problems.push(...sameNames(usable, ids));
  plan.listed = await listTables(ctx);
  if (!plan.listed.tables) {
    plan.notices.push(`the data tables in the files are not deployed: ${plan.listed.refused}`);
    adoptTableIds(ctx, {}, false);
    gone({});
    return plan;
  }
  const found: Record<string, string | undefined> = {};
  for (const e of usable) {
    const def = tableDef(e.body);
    const label = `data table "${def.name}"`;
    const { table, problem } = find(plan.listed.tables, ids, here, e.localId, def);
    if (problem) { plan.problems.push(`${label}: ${problem}`); continue; }
    found[e.localId] = table && String(table.id);
    const fields: string[] = [];
    if (table) {
      const diff = tableDiff(def, tableDef(table));
      plan.problems.push(...diff.problems.map((p) => `${label}: ${p}`));
      plan.notices.push(...diff.extra.map((c) => `${label}: column "${c}" is on n8n and not in the files. ${LEFT}`));
      if (String(ids[e.localId]) !== String(table.id)) fields.push('found on n8n by its name');
      if (diff.rename) fields.push('name');
      fields.push(...diff.add.map((c) => `column ${c.name}`));
    }
    const sum = checksum(e.body);
    plan.rows.push({
      kind: 'dataTables', localId: e.localId, name: def.name, action: !table ? 'create' : fields.length ? 'update' : 'noop',
      fromChecksum: live.get(e.localId)?.checksum ?? null, toChecksum: sum, ...(fields.length ? { fields } : {}),
    });
  }
  adoptTableIds(ctx, found, true);
  gone(found);
  return plan;
}

export const problemsOf = (e: TreeEntry): string[] => tableProblems(e.localId, e.raw, e.metadata.name).concat(e.touched ? tableProblems(e.localId, e.body, undefined) : []);

// Two folders of one name can only be told apart by recorded IDs.
function sameNames(entries: TreeEntry[], ids: Record<string, unknown>): string[] {
  const byName = new Map<string, string[]>();
  for (const e of entries) { const { name } = tableDef(e.body); byName.set(name, [...(byName.get(name) ?? []), e.localId]); }
  return [...byName].filter(([, l]) => l.length > 1 && l.some((localId) => ids[localId] === undefined))
    .map(([name, l]) => `data tables ${l.map((x) => `"${x}"`).join(' and ')} have the same name "${name}", and n8c finds a table by its name — rename one`);
}

export const forbiddenInTables = (ctx: EntityContext, tree: Tree, forbid: readonly string[]): string[] =>
  tree.entries.dataTables.flatMap((e) => forbiddenLines(`data table "${e.localId}"`, ctx.env, e.body, forbid));

// Makes one table, or brings n8n's up to the files. n8n's is read again first, so a run
// that goes on after a stop, or after a lost answer, does only what is still missing.
export async function sendTable(run: ApplyRun, row: Resource, doc: Doc, tree: Tree): Promise<void> {
  const def = tableDef(doc.body);
  const ids = run.mapping.dataTables;
  const folders = new Set([...tree.entries.dataTables.map((e) => e.localId), ...tree.excluded.dataTables]);
  try {
    const { table, problem } = find(await run.n8n.listDataTables(), ids, folders, row.localId, def);
    if (problem) throw new Error(problem);
    if (!table) {
      if (row.action !== 'create') throw new Error('n8n no longer has this data table — run `n8c plan` again');
      const made = await run.call(row, () => run.n8n.createDataTable(def))
        .catch((e) => { throw noClearAnswer(e) ? explained(e, `${e.message} — run \`n8c apply\` again: it uses the table if n8n made it`) : e; });
      await run.saveId('dataTables', row.localId, String(made.id));
      return;
    }
    // A store holds an ID once, so a localId without a folder gives it up.
    for (const [l, id] of Object.entries(ids)) if (!folders.has(l) && String(id) === String(table.id)) delete ids[l];
    if (String(ids[row.localId]) !== String(table.id)) await run.saveId('dataTables', row.localId, String(table.id));
    const diff = tableDiff(def, tableDef(table));
    if (diff.problems.length) throw new Error(diff.problems.join('; '));
    if (diff.rename) await run.call(row, () => run.n8n.renameDataTable(table.id, def.name));
    for (const c of diff.add) await run.call(row, () => run.n8n.addDataTableColumn(table.id, c)).catch((e) => { throw noColumns(e, c); });
  } catch (e: any) {
    throw e?.status === 403 ? explained(e, `n8n refuses the API key (403) — ${SCOPES}`) : e;
  }
}
const noColumns = (e: any, c: { name: string; type: string }): unknown =>
  ((e?.status === 404 && !/data table/i.test(e.message.split('-> 404')[1])) || e?.status === 405
    ? explained(e, `this n8n cannot add a column to a data table through its API (n8n can from 2.19 on) — add the column "${c.name}" (${c.type}) in n8n, then run \`n8c plan\` again`) : e);

// Before a release is written: the live documents become the definitions of the files that
// n8n holds. A table whose folder is gone leaves them, and stays on n8n.
export async function recordTables(run: ApplyRun, tree: Tree, docs: Doc[]): Promise<void> {
  const rows = new Map(run.state.resources.filter((r) => r.kind === 'dataTables').map((r) => [r.localId, r]));
  const live = await run.store.getLive('dataTables');
  if (!live.length && !rows.size) return;
  const before = new Map(live.map((d) => [d.localId, d]));
  const kept = tree.excluded.dataTables.flatMap((l) => before.get(l) ?? []);
  const next = docs.flatMap((d) => {
    const r = rows.get(d.localId);
    return r && (r.action === 'noop' || r.appliedAt) ? d : before.get(d.localId) ?? [];
  });
  await run.store.withTransaction((s) => run.store.putLive('dataTables', [...kept, ...next], s));
}
