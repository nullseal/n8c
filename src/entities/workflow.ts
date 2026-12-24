import { randomUUID } from 'node:crypto';
import type { EntityDescriptor, EntityContext } from './types.ts';
import type { Doc } from '../store/store.ts';
import { checksum } from '../checksum.ts';
import { WRITABLE, WRITABLE_SETTINGS, WRITABLE_NODE, stripManagedMarker } from '../layout.ts';
import { readTree, refOptionsFor, refLines, tableLines, placeOf, forbiddenLines, hostLines } from '../engine/apply.ts';
import { resolveRefs, resolveTables, type RefUse } from '../engine/refs.ts';
import { serverTags, tagsOf } from './workflow-tags.ts';

// The n8c localId is carried inside the n8n workflow's `meta` on PULL so a pull
// can recover the SAME env-neutral id. It is NOT sent back on push — n8n's
// Public API marks `meta` (and id/active/tags/…) read-only. localId stability on
// push comes from the committed folder name + the per-env workflow mapping.
const META_KEY = 'n8cLocalId';
// The fields n8n's public API accepts live in layout.ts, which imports neither this
// module nor the overlay, so the overlay's shape check can use them without a cycle.
export { WRITABLE, WRITABLE_SETTINGS } from '../layout.ts';

const isRecord = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

// Only the keys n8n's public API accepts, at each level: a key its GET returns but
// its PUT rejects would make the request 400.
function writableOnly(b: any): any {
  // Send ONLY writable fields — n8n rejects read-only ones (meta/id/tags/…).
  const out: any = {};
  for (const k of WRITABLE) if (b[k] !== undefined) out[k] = b[k];
  // name/nodes/connections/settings are REQUIRED by the schema — default the
  // structural ones so a from-scratch workflow (no settings yet) doesn't 400.
  if (out.connections === undefined) out.connections = {};
  if (out.settings === undefined) out.settings = {};
  // strip each node to the API-accepted keys (drops readOnly createdAt/updatedAt
  // and any UI-only field n8n's GET returns but its schema rejects).
  if (Array.isArray(out.nodes)) {
    out.nodes = out.nodes.map((n: any) => {
      const o: any = {};
      for (const k of WRITABLE_NODE) if (n[k] !== undefined) o[k] = n[k];
      return o;
    });
  }
  // …and only the writable KEYS inside settings.
  if (out.settings && typeof out.settings === 'object') {
    const s: any = {};
    for (const k of WRITABLE_SETTINGS) if (out.settings[k] !== undefined) s[k] = out.settings[k];
    out.settings = s;
  }
  return out;
}

// n8n merges the settings an update sends into those it has, and keeps a field the
// update leaves out, so taking a setting or a field out of the files changes nothing
// on n8n by itself. These settings can be cleared by sending the value that means
// n8n's default; anything else stays until the files name a new value.
export const UNSET_SETTINGS: Readonly<Record<string, unknown>> = { errorWorkflow: 'DEFAULT', timezone: 'DEFAULT', executionTimeout: -1, timeSavedMode: 'fixed' };

const has = (o: unknown, k: string): boolean => isRecord(o) && Object.hasOwn(o, k) && o[k] !== undefined;
const hasDescription = (o: unknown): boolean => isRecord(o) && stripManagedMarker(o.description) !== '';
const hasGroups = (o: unknown): boolean => isRecord(o) && Array.isArray(o.nodeGroups) && o.nodeGroups.length > 0;

// What the last version applied here had, the files no longer have, and n8n still
// has. `unset`: the settings a push clears (UNSET_SETTINGS). `kept`: the paths n8n
// keeps on update. `sent`: the body a push sends, before any unset value is put in.
export function removedFromFiles(previous: unknown, sent: unknown, server: unknown): { unset: string[]; kept: string[] } {
  const unset: string[] = [];
  const kept: string[] = [];
  if (!isRecord(previous) || !isRecord(server)) return { unset, kept };
  const s = isRecord(sent) ? sent : {};
  for (const k of WRITABLE_SETTINGS) {
    if (!has(previous.settings, k) || has(s.settings, k) || !has(server.settings, k)) continue;
    if (Object.hasOwn(UNSET_SETTINGS, k)) unset.push(k); else kept.push(`settings.${k}`);
  }
  if (hasDescription(previous) && s.description === undefined && hasDescription(server)) kept.push('description');
  if (hasGroups(previous) && !hasGroups(s) && hasGroups(server)) kept.push('nodeGroups');
  return { unset, kept };
}

export interface Prepared {
  body: any;          // exactly what a push sends
  tags?: string[];    // the workflow's tags, sent on their own; undefined: n8n's are left alone
  uses: RefUse[];     // the workflows it references, by localId
  pending: string[];  // referenced workflows this plan creates, so with no ID yet
  tables: string[];   // the data tables it uses, by localId
  newTables: string[]; // those with no ID yet that this plan makes
  tableIds: { id: string; where: string }[]; // data tables named by a raw ID
  problems: string[]; // the body must not be sent while any remains
  notices: string[];  // worth telling; never block
}

// n8n before 2.16 stores no workflow description, and nothing in its answers tells that
// from a description someone removed. So a push that had to leave one out records which
// one, per environment under this kind, and the plan does not list that same
// description as a change again.
export const REFUSED_DESCRIPTIONS = 'refusedDescriptions';
// Never the same for two workflows: a store keeps each recorded value once.
export function descriptionMark(localId: string, description: unknown): string {
  return checksum([localId, stripManagedMarker(description)]);
}

// The same for settings.timeSavedMode, which n8n before 2.33 refuses.
export const REFUSED_SETTINGS = 'refusedSettings';
export function settingMark(localId: string, value: unknown): string {
  return checksum([localId, 'settings.timeSavedMode', value]);
}

// Workflows that n8n lists as published and whose start apply could not confirm:
// "failed" when n8n reported that triggers did not start, "unclear" when it did not say
// how it went. Plan lists such a workflow until an apply confirms it, and sending it
// again makes n8n start its triggers again. "unclear" also means that the version
// before may still be the one that runs.
export const UNSTARTED = 'unstartedWorkflows';

// What a push sends for one workflow, and whether it may be sent: credential
// bindings mapped to this environment's credentials, only the writable keys,
// workflow references replaced with this environment's IDs, then forbidden text
// looked for in that body (pinData is never sent, so never searched) and in the
// n8n address. The plan compares this very body with n8n. With `plan`, a binding
// to a credential the plan creates keeps its localId instead of failing. With
// `previous` (the body last applied here) and `server` (n8n's), a setting the files
// no longer name is cleared where n8n lets it be (UNSET_SETTINGS).
export async function prepareWorkflow(ctx: EntityContext, localId: string, body: unknown, credDefs: Record<string, unknown>, opts: { plan?: boolean; previous?: unknown; server?: unknown } = {}): Promise<Prepared> {
  const b = JSON.parse(JSON.stringify(body)) as any;
  for (const node of b.nodes ?? []) {
    if (!node.credentials) continue;
    for (const type of Object.keys(node.credentials)) {
      const ref = node.credentials[type]?.id;
      const mapped = (Object.hasOwn(credDefs, ref) ? credDefs[ref] : undefined) as any;
      // Older databases map a credential to its bare n8n ID (see credIdMap).
      if (mapped) node.credentials[type] = { id: mapped.id ?? mapped, name: mapped.name };
      else if (!opts.plan) throw new Error(`missing credential mapping for ${ref}`);
    }
  }
  const lookups = await refOptionsFor(ctx);
  const r = resolveRefs(writableOnly(b), lookups);
  const t = resolveTables(r.body, lookups.tables);
  const out = t.body;
  // 2.14 and 2.22 refuse nodeGroups, even empty; n8n returns [] when there are none.
  if (Array.isArray(out.nodeGroups) && !out.nodeGroups.length) delete out.nodeGroups;
  // n8n reads callerIds as a comma-separated string: no entry is the empty string.
  if (isRecord(out.settings) && Object.hasOwn(out.settings, 'callerIds')) {
    const ids = out.settings.callerIds;
    if (ids === null || (typeof ids === 'string' && ids.trim() === '')) out.settings.callerIds = '';
  }
  if (isRecord(out.settings)) for (const k of removedFromFiles(opts.previous, out, opts.server).unset) out.settings[k] = UNSET_SETTINGS[k];
  if (opts.plan && opts.server !== undefined && hasDescription(out) && !hasDescription(opts.server)) {
    if ((await ctx.getDefinitions(REFUSED_DESCRIPTIONS))[localId] === descriptionMark(localId, out.description)) delete out.description;
  }
  // A refused setting cannot be changed on this n8n, whatever it stores: no change.
  if (opts.plan && opts.server !== undefined && has(out.settings, 'timeSavedMode')) {
    if ((await ctx.getDefinitions(REFUSED_SETTINGS))[localId] === settingMark(localId, out.settings.timeSavedMode)) {
      const theirs = (opts.server as any).settings?.timeSavedMode;
      if (theirs === undefined) delete out.settings.timeSavedMode; else out.settings.timeSavedMode = theirs;
    }
  }
  const label = `workflow "${localId}"`;
  const tags = tagsOf(b);
  const lines = refLines(label, ctx.env, r, lookups);
  return {
    body: out, tags, uses: r.uses, pending: r.pending,
    tables: t.uses, newTables: t.pending, tableIds: t.raw.map((x) => ({ id: x.id, where: placeOf(label, x.path, x.node) })),
    problems: [...lines.problems, ...tableLines(label, ctx.env, t, lookups), ...forbiddenLines(label, ctx.env, { ...out, tags: tags ?? [] }, lookups.forbid), ...hostLines(ctx, lookups.forbid)],
    notices: lines.notices,
  };
}

// What a push sends, or an error listing every reason it may not be sent.
export async function preparePush(ctx: EntityContext, localId: string, body: unknown, defs: Record<string, unknown>, opts: { previous?: unknown; server?: unknown } = {}): Promise<Prepared> {
  const p = await prepareWorkflow(ctx, localId, body, defs, opts);
  if (p.problems.length) throw new Error(`workflow "${localId}" cannot be sent (${p.problems.length}):\n` + p.problems.map((x) => `  • ${x}`).join('\n'));
  if (p.pending.length) throw new Error(`workflow "${localId}" calls ${p.pending.join(', ')}, which has no n8n ID in this environment yet — push ${p.pending.length > 1 ? 'them' : 'it'} first`);
  if (p.newTables.length) throw new Error(`workflow "${localId}" uses data table ${p.newTables.join(', ')}, which has no n8n ID in this environment yet`);
  return p;
}

export const workflow: EntityDescriptor = {
  kind: 'workflows',
  hasServer: true,
  async collectExtra(root: string, ctx: EntityContext): Promise<{ kind: string; docs: Doc[] }[]> {
    // The same reader as every other: this environment's files, overlay and exclusions.
    const tree = await readTree(root, ctx, {}, ['workflows']);
    const docs: Doc[] = [];
    const seen = new Set<string>();
    for (const { prompts } of tree.entries.workflows) {
      for (const p of prompts) {
        if (seen.has(p.localId)) throw new Error(`duplicate prompt key ${p.localId}`);
        seen.add(p.localId);
        docs.push({ localId: p.localId, name: p.name, body: p.body, checksum: checksum(p.body) });
      }
    }
    return docs.length ? [{ kind: 'prompts', docs }] : [];
  },
  async beforePush(ctx: EntityContext, body: unknown, defs: Record<string, unknown>): Promise<unknown> {
    return (await preparePush(ctx, String((body as any)?.name ?? 'workflow'), body, defs)).body;
  },
  async pushToServer(ctx, docs, status): Promise<Record<string, unknown>> {
    const defs = await ctx.getDefinitions('credentials');
    const wfDefs = await ctx.getDefinitions('workflows');
    const mapping: Record<string, unknown> = {}; // FULL set for the applied docs (replace-safe)
    for (const d of docs) {
      const existingId = wfDefs[d.localId] as string | undefined;
      // unchanged & already deployed → keep the id, skip the re-PUT (which republishes).
      if (existingId && status?.[d.localId] === 'identical') { mapping[d.localId] = existingId; continue; }
      const remapped = (await preparePush(ctx, d.localId, d.body, defs)).body;
      // staticData is n8n's live runtime state (polling cursors, dedupe keys). n8n's
      // update persists it when sent (WorkflowService.update lists 'staticData' in
      // fieldsToUpdate), so re-sending the last-pulled copy would rewind it. Send it on
      // create only: a from-scratch deploy or restore stays seeded with the pulled state.
      if (existingId) { delete remapped.staticData; await ctx.n8n!.updateWorkflow(existingId, remapped); mapping[d.localId] = existingId; }
      else { const created = await ctx.n8n!.createWorkflow(remapped); mapping[d.localId] = String(created.id); } // deploy from scratch
    }
    return mapping;
  },
  async pullFromServer(ctx) {
    // n8n's list omits `description`; this asks the client to fetch it per workflow.
    const wfs = await ctx.n8n!.listWorkflows({ descriptions: true });
    const defs = await ctx.getDefinitions('workflows'); // localId -> n8nId
    const byN8nId = new Map(Object.entries(defs).map(([lid, nid]) => [String(nid), lid]));
    return wfs.map((w: any) => {
      // localId: meta marker > reverse-lookup this env's mapping > a fresh UUID.
      const localId = (w.meta && w.meta[META_KEY]) ?? byN8nId.get(String(w.id)) ?? randomUUID();
      const body: any = {
        name: w.name, active: !!w.active, nodes: w.nodes, connections: w.connections,
        settings: w.settings ?? {},
        meta: { ...(w.meta ?? {}), [META_KEY]: localId },
      };
      // n8n reports "no description" as null, and 2.16+ reject a null one on a push
      // (400 "Expected string, received null"): keep only real text.
      if (typeof w.description === 'string' && w.description !== '') body.description = w.description;
      const tags = serverTags(w);
      if (tags) body.tags = tags;
      if (w.nodeGroups) body.nodeGroups = w.nodeGroups;
      if (w.staticData) body.staticData = w.staticData;
      if (w.pinData) body.pinData = w.pinData;
      return { localId, name: w.name, body, serverId: String(w.id), archived: !!w.isArchived };
    });
  },
};
