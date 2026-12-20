import type { Store, Doc } from '../store/store.ts';
import type { EntityContext } from '../entities/types.ts';
import type { N8nClient } from '../n8n/index.ts';
import { maskSecrets } from '../mask.ts';
import type { State, Resource } from './state.ts';
import { isPublished, recordFact, type TouchedKind } from './verify.ts';

export interface ApplyOptions {
  message?: string;
  // Called with the state before every call that changes n8n and after every row, so it
  // can be saved: an apply that stops goes on from there. If it throws, apply stops:
  // without a saved state, a create that n8n carried out could not be recognised.
  onProgress?: (state: State) => void | Promise<void>;
  wait?: (ms: number) => Promise<void>; // between repeated calls; tests do not wait
}

const errorText = (e: any): string => String(e?.message ?? e);
export const NOUN: Record<string, string> = { workflows: 'workflow', credentials: 'credential', prompts: 'prompt', promptContents: 'prompt content' };

// n8n may have carried the call out: the connection was lost, it timed out, or a 5xx
// came back. A failed move of a new item says itself what became of it (see v2.ts).
export const noClearAnswer = (e: any): boolean =>
  !!e?.unclear || (e?.removed === undefined && (e?.status === undefined || e.status === 408 || e.status >= 500));

// n8n 2.49 and 3.x publish and unpublish in the background, so what depends on it may
// be refused for a moment.
const PAUSES = [250, 500, 1000, 2000];

// The progress could not be saved: ends the apply, where any other error ends one row.
class ProgressError extends Error {}
// An error of one row told in other words; one that ends the apply stays as it is.
export const explained = (e: unknown, text: string): unknown => (e instanceof ProgressError ? e : new Error(text, { cause: e }));

// What every step of one apply shares: the mappings as they are right now, the state
// that is saved as it goes, and which rows failed.
export class ApplyRun {
  readonly store: Store;
  readonly state: State;
  readonly opts: ApplyOptions;
  readonly mapping: Record<TouchedKind, Record<string, any>>;
  // The environment with the IDs this run knows: files are read and references resolved
  // through it, so a workflow made a moment ago is found.
  readonly ctx: EntityContext;
  readonly applied: NonNullable<State['applied']> = { at: new Date().toISOString(), ok: [], failed: [] };
  private readonly failures = new Map<string, string>(); // "kind localId" → what failed

  static async open(store: Store, ctx: EntityContext, state: State, opts: ApplyOptions): Promise<ApplyRun> {
    return new ApplyRun(store, ctx, state, opts, {
      workflows: { ...(await ctx.getDefinitions('workflows')) }, credentials: { ...(await ctx.getDefinitions('credentials')) },
    });
  }
  private constructor(store: Store, ctx: EntityContext, state: State, opts: ApplyOptions, mapping: ApplyRun['mapping']) {
    this.store = store;
    this.state = state;
    this.opts = opts;
    this.mapping = mapping;
    this.ctx = { ...ctx, getDefinitions: async (kind) => (this.mapping as Record<string, any>)[kind] ?? ctx.getDefinitions(kind) };
  }
  // Rows that need n8n are refused without a connection, so it is there when asked for.
  get n8n(): N8nClient { return this.ctx.n8n!; }

  async save(): Promise<void> {
    try { await this.opts.onProgress?.(this.state); }
    catch (e) { throw new ProgressError(`apply stopped, because its progress could not be saved: ${errorText(e)}`, { cause: e }); }
  }

  // One row's work: an error ends the row, not the apply.
  async attempt(row: Resource, work: () => Promise<void>): Promise<void> {
    try { await work(); }
    catch (e) {
      if (e instanceof ProgressError) throw e;
      await this.fail(row, errorText(e));
    }
  }
  async fail(row: Resource, error: string): Promise<void> {
    this.applied.failed.push({ localId: row.localId, error: maskSecrets(error) });
    this.failures.set(`${row.kind} ${row.localId}`, `${NOUN[row.kind]} "${row.name}"`);
    await this.save();
  }
  hasFailed(row: Resource): boolean { return this.failures.has(`${row.kind} ${row.localId}`); }
  // `workflow "A" and credential "B" failed`, or undefined when none of them did.
  failedOf(refs: [kind: TouchedKind, localId: string][]): string | undefined {
    const names = new Set(refs.map(([kind, localId]) => this.failures.get(`${kind} ${localId}`)).filter((n) => n !== undefined));
    return names.size ? `${[...names].join(' and ')} failed` : undefined;
  }

  // A call that changes n8n. The row is marked while it is out, and stays marked when
  // the answer does not say what n8n did. One that an earlier run left marked stays so
  // until it is done.
  async call<T>(row: Resource, send: () => Promise<T>): Promise<T> {
    const earlier = row.startedAt;
    const answered = () => { if (earlier === undefined) delete row.startedAt; };
    row.startedAt = earlier ?? new Date().toISOString();
    await this.save();
    try {
      const answer = await send();
      answered();
      return answer;
    } catch (e) {
      if (!noClearAnswer(e)) answered();
      throw e;
    }
  }
  // The same for an entity n8n has: its answer is the new baseline of the drift check.
  // An error leaves none: n8n keeps what it refuses to publish as a draft.
  async change(row: Resource, kind: TouchedKind, id: string, send: () => Promise<any>): Promise<any> {
    let answer: any;
    try { answer = await this.call(row, send); }
    finally { recordFact(this.state.serverFacts, kind, id, answer); }
    return answer;
  }
  async patiently<T>(send: () => Promise<T>, notYet: (e: any) => boolean): Promise<T> {
    const wait = this.opts.wait ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
    for (const ms of PAUSES) {
      try { return await send(); }
      catch (e) { if (!notYet(e)) throw e; }
      await wait(ms);
    }
    return send();
  }

  // Into the store first: an ID that only this process knows is lost when it stops.
  async saveId(kind: TouchedKind, localId: string, value: unknown): Promise<void> {
    const { [localId]: _old, ...next } = this.mapping[kind];
    if (value !== undefined) next[localId] = value;
    await this.saveDefinitions(kind, next);
    this.mapping[kind] = next;
  }
  async saveDefinitions(kind: string, definitions: Record<string, unknown>): Promise<void> {
    await this.store.withTransaction((s) => this.store.putDefinitions(this.ctx.env, kind, definitions, s));
  }

  // Creates one workflow or credential, once. `send` hands the new item to `keep` as
  // soon as n8n returns it. When an answer was lost, now or in a run that stopped, what
  // n8n made is looked up instead of made again. True: found that way, so it may not be
  // in its project yet.
  async create(row: Resource, item: { name: string; type?: string }, send: (keep: (made: any) => Promise<void>) => Promise<unknown>): Promise<boolean> {
    const kind = row.kind as TouchedKind;
    const label = `${NOUN[kind]} "${item.name}"`;
    let kept = false;
    const keep = async (made: any): Promise<void> => {
      const id = String(made.id);
      try { await this.saveId(kind, row.localId, kind === 'workflows' ? id : { id, name: item.name, updatedAt: made.updatedAt }); }
      catch (e) { throw Object.assign(new Error(`n8n made ${label} with the ID ${id}, and the database could not save that ID: ${errorText(e)}`, { cause: e }), { unclear: true }); }
      recordFact(this.state.serverFacts, kind, id, { ...item, ...made });
      kept = true;
    };
    const earlier = row.startedAt ? await this.lookUp(kind, label, item) : undefined;
    if (earlier) { await keep(earlier); return true; }
    try {
      await this.call(row, async () => {
        const made: any = await send(keep);
        if (kept) return;
        if (!made?.id) throw Object.assign(new Error('n8n answered the create without an ID'), { unclear: true });
        await keep(made);
      });
      return false;
    } catch (e: any) {
      // Deleted again, because it could not be moved into the project.
      if (e?.removed) await this.saveId(kind, row.localId, undefined);
      if (!e?.unclear) throw e;
      let found: any;
      try { found = await this.lookUp(kind, label, item); }
      catch (e2: any) {
        // n8n could not be asked: say what the next run does. An answer it could not
        // match says itself what to check.
        const next = e2?.unmatched ? '' : ` — n8n may have made ${label} already: run \`n8c apply\` again, and it looks for it first`;
        throw new Error(`${errorText(e)} — ${errorText(e2)}${next}`);
      }
      if (!found) throw new Error(`${errorText(e)} — n8n gave no clear answer when ${label} was created, and lists no new one now. Look for it on n8n, then run \`n8c apply\` again: it uses the one n8n has by then, or creates it`);
      await keep(found);
      return true;
    }
  }
  // The one item of that name that n8n got since the plan was made and that belongs to
  // nothing yet; undefined when there is none. More than one cannot be told apart.
  private async lookUp(kind: TouchedKind, label: string, item: { name: string; type?: string }): Promise<any> {
    const all = kind === 'credentials' ? await this.n8n.listCredentials() : await this.n8n.listWorkflows(this.n8n.createsElsewhere ? { everywhere: true } : {});
    const known = new Set([...(this.state.known?.[kind] ?? []), ...Object.values(this.mapping[kind]).map((v) => String(v?.id ?? v))]);
    const found = all.filter((x) => x.name === item.name && !known.has(String(x.id))
      && (kind === 'credentials' ? x.type === item.type : !isPublished(x) && !x.isArchived));
    if (found.length > 1 || (found.length && !this.state.known)) {
      throw Object.assign(new Error(`n8n may have made ${label} already, and n8c cannot tell whether it is one of these: ${found.map((x) => x.id).join(', ')}. Look at them on n8n, delete what does not belong there, then run \`n8c apply\` again`), { unmatched: true });
    }
    return found[0];
  }

  // A row is done: the live documents say so first, then the state.
  async done(row: Resource, doc: Doc): Promise<void> {
    await this.store.withTransaction((s) => this.store.upsertLive(row.kind, [doc], s));
    await this.finish(row);
  }
  async removed(row: Resource): Promise<void> {
    if (Object.hasOwn(this.mapping, row.kind)) await this.saveId(row.kind as TouchedKind, row.localId, undefined);
    const rest = (await this.store.getLive(row.kind)).filter((d) => d.localId !== row.localId);
    await this.store.withTransaction((s) => this.store.putLive(row.kind, rest, s));
    await this.finish(row);
  }
  private async finish(row: Resource): Promise<void> {
    row.appliedAt = this.applied.at;
    delete row.startedAt;
    this.applied.ok.push(row.localId);
    this.state.release ??= {};
    if (this.opts.message !== undefined) this.state.release.message = this.opts.message;
    await this.save();
  }
}
