import type { Store } from '../store/store.ts';
import type { EntityContext } from '../entities/types.ts';
import { listEntityIds } from '../layout.ts';
import { checkOverlay, checkTriggers, nodesOf, type OverlayTree } from '../overlay.ts';
import { readTree, activeKinds, KINDS, type Tree } from './apply.ts';
import { problemsOf } from './data-tables.ts';
import { tagProblems } from '../entities/workflow-tags.ts';

// Collect every `.node` reference inside a connections subtree.
function collectTargets(conn: unknown, out: string[]): void {
  if (Array.isArray(conn)) { for (const c of conn) collectTargets(c, out); return; }
  if (conn && typeof conn === 'object') {
    const o = conn as Record<string, unknown>;
    if (typeof o.node === 'string') out.push(o.node);
    for (const v of Object.values(o)) collectTargets(v, out);
  }
}

// The overlay's own problems: patches that point at nothing, and the triggers
// rules. Checked after the overlay has been applied to every body, so `replaced`
// is complete and a rule sees the body n8n would get.
function overlayProblems(root: string, ctx: EntityContext, tree: Tree): string[] {
  const overlay = tree.overlay;
  if (!overlay) return [];
  const deployed = Object.values(tree.entries).flat();
  const ids: Record<string, string[]> = {};
  for (const kind of KINDS) ids[kind] = listEntityIds(root, kind);
  const workflows = tree.entries.workflows ?? [];
  const check: OverlayTree = {
    env: ctx.env,
    ids,
    nodes: Object.fromEntries(workflows.map((e) => [e.localId, nodesOf(e.raw)])),
    credentialType: Object.fromEntries((tree.entries.credentials ?? []).map((e) => [e.localId, (e.raw as any)?.type])),
    replaced: [...new Set([...deployed, ...deployed.flatMap((e) => e.prompts)].flatMap((e) => e.replaced))],
  };
  return [
    ...checkOverlay(overlay, check),
    ...checkTriggers(overlay, check, Object.fromEntries(workflows.map((e) => [e.localId, e.body]))),
  ];
}

// validateAll returns a list of human-readable problems (empty = OK). `tree`:
// the files as already read for this run (every active kind), so they are not
// evaluated again.
export async function validateAll(root: string, ctx: EntityContext, _store: Store, tree?: Tree): Promise<string[]> {
  const t = tree ?? await readTree(root, ctx, {}, activeKinds(ctx));
  const problems: string[] = [];
  const credDefs = await ctx.getDefinitions('credentials');
  // A node credential ref is OK if it is EITHER already deployed (in credDefs)
  // OR a local credential entity exists — the global apply deploys credentials
  // first, so a local entity will have a mapping by the time workflows push. An
  // excluded one is not deployed here, so it does not count.
  const localCreds = new Set((t.entries.credentials ?? []).map((e) => e.localId));
  const promptKeys = new Set<string>();

  // (2a) top-level prompts contribute keys
  for (const { localId: id, body, metadata } of t.entries.prompts ?? []) {
    const key = (body as any)?.key ?? metadata.key ?? id;
    if (promptKeys.has(key)) problems.push(`duplicate prompt key ${key}`);
    else promptKeys.add(key);
  }

  for (const { localId: wid, raw, body, prompts, metadata } of t.entries.workflows ?? []) {
    const nodes: any[] = (body as any).nodes ?? [];
    const wfName = metadata.name ?? wid;

    // (0) the workflow name lives in TWO places for a flat workflow (apply.ts +
    // metadata.json): metadata drives every display, the body is what gets PUSHED.
    // Renaming one and not the other is silent and backwards — `plan` prints the new
    // name (read from metadata) while n8n keeps the old one (from the body). Refuse
    // the plan instead. Exploded workflows build the body FROM metadata, so their two
    // names cannot disagree and this never fires.
    // The files' own name, before the overlay: a replace may change the name sent.
    const bodyName = (raw as any)?.name;
    if (bodyName !== undefined && metadata.name !== undefined && bodyName !== metadata.name) {
      problems.push(`workflow ${wid}: name mismatch — metadata.json says "${metadata.name}" but apply.ts returns "${bodyName}". ` +
        `n8n is given the apply.ts name; rename in both files so the plan and the deploy agree.`);
    }

    problems.push(...tagProblems(`workflow "${wfName}"`, body));

    // (1) credential mappings present — grouped by credential id, listing the
    // node names that use it (readable, deduplicated).
    const missingCreds = new Map<string, string[]>();
    for (const node of nodes) {
      if (!node.credentials) continue;
      for (const type of Object.keys(node.credentials)) {
        const cid = node.credentials[type]?.id;
        if (cid && !(cid in credDefs) && !localCreds.has(cid)) {
          if (!missingCreds.has(cid)) missingCreds.set(cid, []);
          missingCreds.get(cid)!.push(node.name ?? node.id);
        }
      }
    }
    for (const [cid, usedBy] of missingCreds) {
      const nodes5 = usedBy.slice(0, 5).join(', ') + (usedBy.length > 5 ? `, +${usedBy.length - 5} more` : '');
      problems.push(`workflow "${wfName}": missing credential ${cid} (used by: ${nodes5})`);
    }

    // (2b) node prompt keys unique across everything
    for (const p of prompts) {
      if (promptKeys.has(p.localId)) problems.push(`duplicate prompt key ${p.localId}`);
      else promptKeys.add(p.localId);
    }

    // (3) connection nodeIds exist (metadata.connections is keyed by nodeId)
    const nodeIds = new Set<string>(nodes.map((n) => n.id));
    for (const [srcId, conn] of Object.entries(metadata.connections ?? {})) {
      if (!nodeIds.has(srcId)) problems.push(`workflow ${wid}: connection source ${srcId} is not a known node`);
      const targets: string[] = [];
      collectTargets(conn, targets);
      for (const t of targets) if (!nodeIds.has(t)) problems.push(`workflow ${wid}: connection target ${t} is not a known node`);
    }
  }

  for (const e of t.entries.dataTables ?? []) problems.push(...problemsOf(e));

  // (4) credential data sanity: an `undefined` value means the referenced env var
  // isn't set (e.g. `data: { token: process.env.MY_TOKEN }` with MY_TOKEN missing).
  // JSON drops it, so the secret would silently become `{}` — and pushing that can
  // WIPE the real secret in n8n. Fail loudly instead.
  let needsKey = false;
  for (const { localId: cid, body, metadata } of t.entries.credentials ?? []) {
    const data = (body as any)?.data;
    if (data === undefined) continue;
    needsKey = true;
    if (data && typeof data === 'object') {
      const missing = Object.keys(data).filter((k) => (data as any)[k] === undefined);
      if (missing.length) {
        problems.push(`credential "${metadata.name ?? cid}": ${missing.map((m) => `data.${m}`).join(', ')} is undefined — ` +
          `is the referenced environment variable set? (n8c reads .env / .env.<env> from the project root)`);
      }
    }
  }
  // encryption key required when any credential carries data and encryption is on
  if (ctx.encrypted && !ctx.encryptionKey && needsKey) {
    problems.push('N8C_CREDENTIAL_ENCRYPTION_KEY required to encrypt credential data');
  }

  problems.push(...overlayProblems(root, ctx, t));
  return problems;
}
