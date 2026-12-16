import { randomUUID } from 'node:crypto';
import type { Store, Doc } from '../store/store.ts';
import type { EntityContext } from '../entities/types.ts';
import { checksum } from '../checksum.ts';
import { listEntityIds } from '../layout.ts';
import { withExcluded, type PullResult } from './pull.ts';
import { readTree, refOptionsFor } from './apply.ts';
import { resolvePromptDocs } from './state.ts';
import { readCurrent, refForm, samePrompt, sourceWorkflow, tokenOf, type Current, type RefForm } from './transfer.ts';
import { toTokens } from './refs.ts';
import { extractWorkflowPrompts } from './extract-prompts.ts';

// A prompt's provenance key (workflow + node + type + index) — stable identity
// used to reuse the same localId across re-pulls.
function provKey(s: { workflow: string; nodeName: string; index: number }, type: string): string {
  return `${s.workflow}::${s.nodeName}::${type}::${s.index}`;
}

// prompt pull --from-nodes: scan every n8n workflow's LLM nodes and extract the
// system/user prompts. localId is a UUID (stable across re-pulls via provenance
// reverse-lookup); provenance + type are stored in the doc body.
//
// prompts are DB-only (hasServer:false) and, unlike workflows/credentials, `plan`
// diffs the files against the DB LIVE docs — not against n8n. The extracted set IS
// the current reality, so pull adopts it as the live baseline. Without this, live
// stays empty and `pull` then `plan` reports every extracted prompt as "new" (the
// exact confusion: 32 files "to create" right after a pull). Writes ONLY
// n8c_prompts — never the runtime prompt-content registry (n8c_prompt_contents),
// which the load_prompts node reads. Like pullEntity it writes NO version: the
// generation is committed once, for all kinds, by commitPullGeneration.
export async function pullPromptsFromNodes(
  store: Store, root: string, ctx: EntityContext, form: RefForm = refForm(ctx, undefined),
): Promise<PullResult> {
  if (!ctx.n8n) throw new Error('prompt pull --from-nodes needs an n8n connection (set N8N_BASE)');
  const { overlay } = await readTree(root, ctx, {}, []);
  const lookups = await refOptionsFor(ctx);
  const wfs = await ctx.n8n.listWorkflows();

  // provenance -> existing localId, so a re-pull reuses ids instead of minting new
  // ones (new ids would orphan the on-disk dirs). Seeded from every prior snapshot,
  // then the current live docs — live wins, and it keeps ids stable even before a
  // generation has been committed (pull writes live first, versions only later) —
  // then the files, where the live id has no folder: another environment's database
  // has never seen these prompts. The workflow counts by its localId, so a prompt is
  // the same one whether it was stored with a token, the localId or an n8n ID.
  const provToLocal = new Map<string, string>();
  const keyOf = (b: any): string | undefined =>
    (b?.source ? provKey({ ...b.source, workflow: sourceWorkflow(b.source.workflow, lookups) }, b.type) : undefined);
  const seed = (docs: Doc[]) => {
    for (const d of docs) {
      const key = keyOf(d.body);
      if (key !== undefined) provToLocal.set(key, d.localId);
    }
  };
  for (const v of await store.listVersions('prompts')) seed(await store.getVersion('prompts', v.versionId));
  seed(await store.getLive('prompts'));
  const folders = new Map<string, Current | undefined>(listEntityIds(root, 'prompts').map((id) => [id, undefined]));
  for (const localId of folders.keys()) {
    const current = await readCurrent(root, 'prompts', localId, ctx, overlay);
    folders.set(localId, current);
    const key = keyOf(current.body);
    if (key !== undefined && !folders.has(provToLocal.get(key))) provToLocal.set(key, localId);
  }

  const pulled: Doc[] = [];
  for (const w of wfs as any[]) {
    if (w.isArchived) continue; // never scan archived workflows
    const id = String(w.id);
    const marker: string | undefined = w.meta?.n8cLocalId ?? undefined;
    const from = marker ?? lookups.localIdOf(id);
    const workflow = (form === 'token' && from !== undefined ? tokenOf(from) : undefined) ?? marker ?? id;
    for (const e of extractWorkflowPrompts(w)) {
      const source = { workflow, nodeName: e.nodeName, nodeType: e.nodeType, index: e.index };
      const localId = provToLocal.get(provKey({ ...source, workflow: from ?? id }, e.type)) ?? randomUUID();
      const content = form === 'token' ? toTokens(e.content, lookups.localIdOf, { notWorkflow: true }) : e.content;
      let body: unknown = { content, type: e.type, source };
      // `plan` compares the files with this document, so where they hold the same
      // prompt written another way, it is kept as they have it.
      const file = folders.get(localId)?.body;
      if (file && await samePrompt(ctx, file, body, lookups)) body = file;
      pulled.push({ localId, name: `${e.nodeName} [${e.type}]`, body, checksum: checksum(body) });
    }
  }

  // adopt reality as the live baseline → `plan` right after a pull stays clean
  const resolved = await resolvePromptDocs(ctx, 'prompts', pulled);
  const docs = await withExcluded(store, 'prompts', resolved.docs, overlay);
  await store.withTransaction((session) => store.putLive('prompts', docs, session));
  return { kind: 'prompts', count: pulled.length, checksum: checksum(docs.map((d) => d.checksum).sort()), docs };
}
