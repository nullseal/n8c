import type { Store, Doc } from '../store/store.ts';
import type { EntityDescriptor, EntityContext } from '../entities/types.ts';
import { checksum } from '../checksum.ts';
import { nextVersionId } from '../version.ts';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { writeEntity, entityDir, listEntityIds } from '../layout.ts';
import { isExcluded } from '../overlay.ts';
import { materializeWorkflowSource } from './materialize.ts';
import { decryptCredentialData } from '../entities/credential.ts';
import { buildDocs, readTree } from './apply.ts';
import { credIndex } from './cred-map.ts';
import { scanWorkflowSecrets } from './secret-scan.ts';
import { CREDENTIAL_DATA_EXAMPLE } from './credential-examples.ts';

// Render a credential apply.ts: name/type + a commented hint for the secret.
// The real `data` value (resolved from process.env at read time) is NEVER written
// back to a file — that would leak the secret into a committed source file.
function credentialSource(body: any): string {
  const example = CREDENTIAL_DATA_EXAMPLE[body.type] ?? '{ apiKey: process.env.MY_TOKEN }';
  const hint = [
    '  // Secret from .env — never write a real value here (n8c/ is committed).',
    `  // \`data\` keys come from the credential type (${body.type}) in n8n:`,
    `  // data: ${example},`,
  ].join('\n');
  // `import type` + the return-type annotation are erasable, so Node still runs
  // this file as-is; the editor gets the real field names from n8c.types.ts. The
  // type argument keeps `data` checked against THIS credential's type.
  return `import type { Credential } from '../../n8c.types.ts';\n\n`
    + `export default (): Credential<${JSON.stringify(body.type)}> => ({\n`
    + `  name: ${JSON.stringify(body.name)},\n  type: ${JSON.stringify(body.type)},\n${hint}\n});\n`;
}

// The changes one export makes to the files, worked out before any of them is made.
// `write` puts an entity's new files under the folder it is given, in the same place
// they have under the n8c root.
export interface ExportPlan {
  kind: string;
  writes: { localId: string; write: (root: string) => void }[];
  removes: string[];
  warnings: string[]; // hardcoded-secret findings (n8c/ is committed)
}

// Export a stored VERSION to files (used by restore / list-then-export). Looks up
// the version's docs, then renders them. Throws if the version has no docs.
export async function exportVersion(store: Store, desc: EntityDescriptor, root: string, versionId: string, ctx?: EntityContext): Promise<string[]> {
  const docs = await store.getVersion(desc.kind, versionId);
  if (!docs.length) throw new Error(`version ${versionId} not found for ${desc.kind}`);
  return exportDocs(desc, root, docs, ctx);
}

// Render a set of entity docs to files. Each entity's own folder is replaced, so a
// re-export is clean. A workflow becomes a single readable `apply.ts` +
// `metadata.json`; credentials/prompts export as a leaf apply.ts. Empty input is
// a no-op (nothing to write) — callers that require a version use exportVersion.
export async function exportDocs(desc: EntityDescriptor, root: string, docs: Doc[], ctx?: EntityContext): Promise<string[]> {
  const plan = await planExport(desc, root, docs, ctx);
  writeExport(root, [plan]);
  return plan.warnings;
}

// What exporting `docs` changes, with nothing changed yet: an error here leaves the
// files as they are. Every caller passes the FULL set for the kind (a pull, or a full
// version), so a folder that is not in it is an orphan and goes: left behind, it
// would read as a phantom "create" in every plan. What the overlay excludes is
// neither written nor removed: its folder may be the only copy of the source.
export async function planExport(desc: EntityDescriptor, root: string, docs: Doc[], ctx: EntityContext = BARE): Promise<ExportPlan> {
  const { overlay } = await readTree(root, ctx, {}, []);
  const mine = docs.filter((d) => !isExcluded(overlay, d.localId));
  const keep = new Set(docs.map((d) => d.localId));
  const credDefs = desc.kind === 'workflows' ? await ctx.getDefinitions('credentials') : {};
  const plan: ExportPlan = { kind: desc.kind, writes: [], removes: [], warnings: [] };
  for (const d of mine) {
    if (desc.kind === 'workflows') for (const f of scanWorkflowSecrets(d.body)) plan.warnings.push(`${d.name} (${d.localId}) → ${f}`);
    plan.writes.push({ localId: d.localId, write: renderEntity(desc.kind, d, ctx, credDefs) });
  }
  plan.removes = listEntityIds(root, desc.kind).filter((id) => !keep.has(id) && !isExcluded(overlay, id));
  return plan;
}

// A caller with no environment (tests, a one-off export): the default one, no IDs.
const BARE: EntityContext = { env: 'default', encrypted: false, getDefinitions: async () => ({}) };

// An entity's new files. They are rendered here, so whatever cannot be rendered
// fails before any file changes; the function returned only writes them.
function renderEntity(kind: string, d: Doc, ctx: EntityContext, credDefs: Record<string, unknown>): (root: string) => void {
  if (kind === 'workflows') return writesFiles(kind, d.localId, renderWorkflow(d, credDefs));
  if (kind === 'credentials') {
    // decrypt (keeps env: markers) so the file shows markers, not a blob.
    const body = decryptCredentialData(ctx, d.body as any);
    return writesFiles(kind, d.localId, { 'metadata.json': json({ name: d.name }), 'apply.ts': credentialSource(body) });
  }
  return (root) => writeEntity(root, kind, d.localId, { name: d.name }, d.body);
}

const json = (value: unknown): string => JSON.stringify(value, null, 2) + '\n';

const writesFiles = (kind: string, localId: string, files: Record<string, string>) => (root: string): void => {
  const dir = entityDir(root, kind, localId);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
};

function renderWorkflow(d: Doc, credDefs: Record<string, unknown>): Record<string, string> {
  // n8nCredId → credentialLocalId (UUID-preferring), so exported files reference
  // credentials by env-neutral localId — never the sticky n8n id.
  const n8nIdToLocal = Object.fromEntries(credIndex(credDefs));
  // Validate credential refs FIRST — no silent fallback to raw n8n id.
  const used: Record<string, unknown> = {};
  for (const node of (d.body as any)?.nodes ?? []) {
    for (const ref of Object.values<any>(node?.credentials ?? {})) {
      if (!ref?.id) continue;
      // relink an n8n id → localId, OR keep a ref that's ALREADY a localId
      // (idempotent — a re-export of an applied workflow shouldn't throw).
      const localId = n8nIdToLocal[String(ref.id)] ?? (Object.hasOwn(credDefs, String(ref.id)) ? String(ref.id) : undefined);
      if (!localId) throw new Error(`workflow "${d.name ?? d.localId}": credential ${ref.id}${ref.name ? ` (${ref.name})` : ''} has no localId mapping. ` +
        `A pull maps every credential referenced by a workflow node, so this usually means the credential is not reachable by your API key — ` +
        `e.g. it lives in a different n8n project (set \`n8nProjectId\` in n8c.config.json) or the key lacks access to it.`);
      used[localId] = { name: ref.name };
    }
  }
  // The description goes to metadata.json, as in the nodes/ layout: the flat reader
  // passes it through to the body, and it stays editable there. In apply.ts it would
  // win over metadata.json, so an edit made in metadata.json would silently do nothing.
  const { description, ...body } = d.body as any;
  const meta: any = { name: d.name };
  if (typeof description === 'string' && description !== '') meta.description = description;
  const files: Record<string, string> = { 'metadata.json': json(meta), 'apply.ts': materializeWorkflowSource(body, n8nIdToLocal) };
  // environment.json: the credentials this workflow uses, by env-neutral
  // localId + name — a committed record of the credentials this workflow uses.
  if (Object.keys(used).length) files['environment.json'] = json({ credentials: used });
  return files;
}

// Make every planned change, or none. The new folders are written complete in a
// working folder next to the old ones first (a full disk stops there), then swapped
// in by renames, the old ones moved aside; if one fails, every move is undone. The
// old folders are deleted last, once everything is in place.
export function writeExport(root: string, plans: ExportPlan[]): void {
  if (!plans.some((p) => p.writes.length || p.removes.length)) return;
  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, '.n8c-export-'));
  const undo: (() => void)[] = [];
  const move = (from: string, to: string): void => {
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
    undo.unshift(() => renameSync(to, from));
  };
  const swap = (kind: string, localId: string, isNew: boolean): void => {
    const dir = entityDir(root, kind, localId);
    if (existsSync(dir)) move(dir, entityDir(join(work, 'old'), kind, localId));
    if (isNew) move(entityDir(join(work, 'new'), kind, localId), dir);
  };
  try {
    for (const p of plans) for (const w of p.writes) w.write(join(work, 'new'));
    for (const p of plans) {
      for (const w of p.writes) swap(p.kind, w.localId, true);
      for (const localId of p.removes) swap(p.kind, localId, false);
    }
  } catch (e) {
    try { for (const back of undo) back(); } catch {
      throw new Error(`${messageOf(e)}; the files it had moved aside could not be put back, and are in ${join(basename(root), basename(work))}: move them back by hand`);
    }
    rmSync(work, { recursive: true, force: true });
    throw e;
  }
  rmSync(work, { recursive: true, force: true });
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function importDir(store: Store, desc: EntityDescriptor, root: string, ctx: EntityContext): Promise<{ versionId: string }> {
  const docs = await buildDocs(desc, root, ctx);
  const bundleChecksum = checksum(docs.map((d) => d.checksum).sort());
  const versionId = nextVersionId();
  await store.withTransaction((session) => store.createSnapshot(desc.kind, versionId, docs, bundleChecksum, session));
  return { versionId };
}
