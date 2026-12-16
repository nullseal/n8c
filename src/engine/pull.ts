import type { Store, Doc, Session } from '../store/store.ts';
import type { EntityDescriptor, EntityContext } from '../entities/types.ts';
import { checksum } from '../checksum.ts';
import { isExcluded, type EnvOverlay } from '../overlay.ts';
import { readTree } from './apply.ts';

// count: what n8n (or, for a kind only the DB holds, the DB) has. docs: that, and the
// documents kept for what the overlay excludes.
export interface PullResult { kind: string; count: number; checksum: string; docs: Doc[]; }

// Live docs and n8n IDs are saved as a whole set per kind, and n8n may not list what
// this environment's overlay excludes (it is in another project, say). Dropping its
// document or ID would not be leaving it alone: a reference to it would be refused
// from then on, and including it again would create a second one.
export async function withExcluded(store: Store, kind: string, docs: Doc[], overlay: EnvOverlay | undefined): Promise<Doc[]> {
  const pulled = new Set(docs.map((d) => d.localId));
  return [...docs, ...(await store.getLive(kind)).filter((d) => isExcluded(overlay, d.localId) && !pulled.has(d.localId))];
}
const n8nIdOf = (value: any): string => String(value?.id ?? value);

// Fetch one kind's current reality — from the n8n server for server-backed kinds,
// else from the DB live docs. Records the per-env localId→n8nId mapping (ids stay
// stable across envs/re-pulls) but writes NO version: versioning is generation-wide
// and committed once by commitPullGeneration, so every kind of a pull shares one id.
export async function pullEntity(
  store: Store, desc: EntityDescriptor, root: string, ctx: EntityContext,
): Promise<PullResult> {
  const { overlay } = await readTree(root, ctx, {}, []);
  let docs: Doc[];
  const defMapping: Record<string, unknown> = {};
  if (desc.hasServer && ctx.n8n && desc.pullFromServer) {
    const pulled = await desc.pullFromServer(ctx);
    docs = pulled.map((p) => ({ localId: p.localId, name: p.name, body: p.body, checksum: checksum(p.body) }));
    for (const p of pulled) {
      const v = p.defValue ?? p.serverId;
      if (v !== undefined) defMapping[p.localId] = v;
    }
  } else {
    docs = await store.getLive(desc.kind);
  }
  const count = docs.length;
  docs = await withExcluded(store, desc.kind, docs, overlay);
  if (Object.keys(defMapping).length) {
    const taken = new Set(Object.values(defMapping).map(n8nIdOf));
    for (const [localId, value] of Object.entries(await ctx.getDefinitions(desc.kind))) {
      if (isExcluded(overlay, localId) && !Object.hasOwn(defMapping, localId) && !taken.has(n8nIdOf(value))) defMapping[localId] = value;
    }
    await store.withTransaction((session: Session) => store.putDefinitions(ctx.env, desc.kind, defMapping, session));
  }
  // Adopt the pulled state as the live baseline for this kind. Two reasons:
  //
  //  - credentials: a secret can never be read back, so this is the ONLY thing
  //    `plan` can diff a credential file against. Without it every credential looks
  //    changed after a pull and apply pushes `data` on all of them.
  //  - every kind: `apply` snapshots a generation from the LIVE docs and skips kinds
  //    with none. A kind that was pulled but never applied would be missing from the
  //    release — leaving its active pointer on an older generation (two `*` in
  //    `n8c list`) and making `restore <generation>` silently skip it.
  //
  // Workflow planning diffs against the n8n server, not live, so this never affects
  // the workflow plan.
  await store.withTransaction((session: Session) => store.putLive(desc.kind, docs, session));
  return { kind: desc.kind, count, checksum: checksum(docs.map((d) => d.checksum).sort()), docs };
}

// Did this pull change `result.kind`, relative to its member in the active
// generation? A kind that is empty and has no member (a project with no credentials,
// say) is unchanged — commitPullGeneration never snapshots an empty kind, so it can
// never have a member, and comparing against `undefined` would report a change on
// every pull. A kind that became empty (member exists, no docs now) IS changed.
export function isKindChanged(member: { checksum: string } | undefined, result: PullResult): boolean {
  return member ? member.checksum !== result.checksum : result.docs.length > 0;
}

// Commit one pull as a single RELEASE: every non-empty kind is snapshotted under
// the SAME generation versionId and marked active — mirroring `apply`, so a pull
// produces one coherent generation instead of a per-kind version each.
export async function commitPullGeneration(
  store: Store, versionId: string, results: PullResult[], message?: string,
): Promise<void> {
  for (const r of results) {
    // An empty kind is never snapshotted: exportVersion throws "version not found" for
    // a version with no docs, so `restore` would fail on an empty member, and `apply`
    // skips empty kinds the same way. Consequence: when a kind BECOMES empty the new
    // generation lacks it and its active pointer stays on the older generation; the
    // next pull then sees no member and no docs, so isKindChanged is false and no
    // further generation is created.
    if (!r.docs.length) continue;
    await store.withTransaction(async (session: Session) => {
      await store.createSnapshot(r.kind, versionId, r.docs, r.checksum, session, message);
      await store.markActive(r.kind, versionId, session);
    });
  }
}
