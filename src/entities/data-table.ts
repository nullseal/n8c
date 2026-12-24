import { randomUUID } from 'node:crypto';
import type { EntityDescriptor, EntityContext } from './types.ts';

// An n8n data table: its name and its columns. Never a row: n8c calls no endpoint that
// reads or writes them. Nor one that deletes a table or a column, which would delete values.
//
// The files know a table by its name; its n8n ID is per environment, in the definitions.

export interface Column { name: string; type: string; }
export interface TableDef { name: string; columns: Column[]; }

const TYPES = ['string', 'number', 'boolean', 'date'];
const MADE_BY_N8N = ['id', 'createdat', 'updatedat', 'dryrunstate'];
const isRecord = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

// A definition from what a file gives or n8n answers, which lists columns in any order.
export function tableDef(body: any): TableDef {
  const at = (c: any): number => c.index ?? 0;
  return { name: body.name, columns: [...body.columns].sort((a, b) => at(a) - at(b)).map(({ name, type }) => ({ name, type })) };
}

// What n8n would refuse, some of it with nothing but "Internal server error".
export function tableProblems(localId: string, body: any, metadataName: unknown): string[] {
  const label = `data table "${localId}"`;
  const out: string[] = [];
  const name = body?.name;
  if (typeof name !== 'string' || name !== name.trim() || name === '' || name.length > 128) out.push(`${label}: its name must have 1 to 128 characters, and no space at either end`);
  else if (metadataName !== undefined && metadataName !== name) out.push(`${label}: metadata.json says "${metadataName}" and apply.ts returns "${name}" — rename it in both`);
  if (!Array.isArray(body?.columns)) return [...out, `${label}: columns must be a list of { name, type }`];
  const seen = new Set<string>();
  body.columns.forEach((c: unknown, i: number) => {
    if (!isRecord(c) || typeof c.name !== 'string') { out.push(`${label}: columns[${i}] must be { name, type }`); return; }
    const column = `${label}: column "${c.name}"`;
    const lower = c.name.toLowerCase();
    if (!/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(c.name)) out.push(`${column} is not a name n8n takes: letters, digits and _, a letter first, at most 63`);
    else if (MADE_BY_N8N.includes(lower)) out.push(`${column} is one n8n makes itself`);
    else if (seen.has(lower)) out.push(`${column} is there twice (n8n does not tell upper and lower case apart)`);
    seen.add(lower);
    if (!TYPES.includes(c.type)) out.push(`${column} has type ${JSON.stringify(c.type)}, and n8n knows string, number, boolean and date`);
  });
  return out;
}

export interface TableDiff {
  rename: boolean;
  add: (Column & { index: number })[]; // in this order
  extra: string[];                     // on n8n and not in the files: left there
  problems: string[];                  // what only deleting a column could bring about
}
// What an apply does to n8n's table. The order of columns is no difference: a new one goes
// after the column before it in the files.
export function tableDiff(want: TableDef, have: TableDef): TableDiff {
  const out: TableDiff = { rename: want.name !== have.name, add: [], extra: [], problems: [] };
  const order = have.columns.map((c) => c.name);
  let before = -1;
  for (const c of want.columns) {
    const same = have.columns.find((h) => h.name.toLowerCase() === c.name.toLowerCase());
    if (!same) {
      const index = before + 1;
      order.splice(index, 0, c.name);
      out.add.push({ ...c, index });
      before = index;
      continue;
    }
    if (same.name !== c.name) out.problems.push(`column "${c.name}" differs from n8n's "${same.name}" only in case, and n8n takes one of them — write "${same.name}"`);
    else if (same.type !== c.type) out.problems.push(`column "${c.name}" is ${same.type} on n8n and ${c.type} in the files. n8n cannot change the type of a column, and n8c does not delete one, because its values would be lost — set it back to ${same.type}, or give the new column another name`);
    before = order.indexOf(same.name);
  }
  const named = new Set(want.columns.map((c) => c.name.toLowerCase()));
  out.extra = have.columns.map((c) => c.name).filter((n) => !named.has(n.toLowerCase()));
  return out;
}

// The parts in which two definitions differ, the order of columns aside.
export function tableParts(a: TableDef, b: TableDef): string[] {
  const list = (t: TableDef) => JSON.stringify(tableDef(t).columns.map((c) => `${c.name}:${c.type}`).sort());
  return [...(a.name === b.name ? [] : ['name']), ...(list(a) === list(b) ? [] : ['columns'])];
}

export const dataTable: EntityDescriptor = {
  kind: 'dataTables',
  hasServer: true,
  // localId: the one recorded for the table's ID here, if it has a folder; else that of the
  // files' table of this name, else the recorded one, else a new one.
  async pullFromServer(ctx: EntityContext, files) {
    const { folders, named } = files!;
    const tables = await ctx.n8n!.listDataTables();
    const byId = new Map(Object.entries(await ctx.getDefinitions('dataTables')).map(([localId, id]) => [String(id), localId]));
    const taken = new Set(tables.map((t) => byId.get(String(t.id))));
    return tables.map((t) => {
      const recorded = byId.get(String(t.id));
      const wanted = named.get(t.name);
      const localId = recorded !== undefined && folders.has(recorded) ? recorded
        : wanted !== undefined && !taken.has(wanted) ? wanted : recorded ?? randomUUID();
      taken.add(localId);
      return { localId, name: t.name, body: tableDef(t), serverId: String(t.id) };
    });
  },
};
