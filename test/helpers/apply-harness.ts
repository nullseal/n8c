import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computePlan, planMisfit, type State } from '../../src/engine/state.ts';
import { applyFromState, type ApplyOptions } from '../../src/engine/apply-state.ts';
import { verifyBeforeApply } from '../../src/engine/verify.ts';
import { MemoryStore } from '../../src/store/memory.ts';
import { createN8nClient, type N8nVersion } from '../../src/n8n/index.ts';
import { createVars } from '../../src/vars.ts';
import { fakeN8n, type FakeFailure, type FakeN8n, type FakeN8nVersion } from './fake-n8n.ts';

// A project on disk, environments with a fake n8n and a database of their own, and an
// apply that can be stopped at any call or any state write and gone on with, as the
// CLI does it. Importing this does nothing: `node --test` runs files under test/ too.

// ---- nodes -----------------------------------------------------------------------

const at = { typeVersion: 1, position: [0, 0] };
export const ref = (localId: string): string => `{{n8c:workflow:${localId}}}`;
export const start = { id: 'id-Start', name: 'Start', type: 'n8n-nodes-base.executeWorkflowTrigger', ...at, parameters: {} };
export const onError = { id: 'id-OnError', name: 'On Error', type: 'n8n-nodes-base.errorTrigger', ...at, parameters: {} };
export const set = (name: string, parameters: any = {}, extra: any = {}) => ({ id: `id-${name}`, name, type: 'n8n-nodes-base.set', ...at, parameters, ...extra });
export const call = (localId: string, extra: any = {}) => ({ id: `id-Call ${localId}`, name: `Call ${localId}`, type: 'n8n-nodes-base.executeWorkflow', ...at, parameters: { workflowId: ref(localId) }, ...extra });
export const wf = (name: string, nodes: any[], extra: any = {}) => ({ name, active: true, nodes, connections: {}, ...extra });

// ---- the project -----------------------------------------------------------------

export function project() {
  const dir = mkdtempSync(join(tmpdir(), 'n8c-run-'));
  const root = join(dir, 'n8c');
  mkdirSync(root, { recursive: true });
  const write = (file: string, text: string) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text); };
  const entity = (kind: string) => (id: string, body: any) => {
    const { tags, ...rest } = body; // a workflow's tags live in its metadata.json
    write(join(root, kind, id, 'metadata.json'), JSON.stringify({ name: body.name ?? body.key, tags }));
    write(join(root, kind, id, 'apply.ts'), `export default ${JSON.stringify(rest)};\n`);
  };
  return {
    dir, root, write,
    workflow: entity('workflows'), credential: entity('credentials'), prompt: entity('prompts'), content: entity('prompt-contents'), table: entity('data-tables'),
    remove: (kind: string, id: string) => rmSync(join(root, kind, id), { recursive: true }),
    overlay: (env: string, text: string) => write(join(dir, `n8c.overlay.${env}.ts`), text),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// ---- an environment --------------------------------------------------------------

// The client a project's n8nVersion gives for each n8n.
export const CLIENT: Record<FakeN8nVersion, N8nVersion> = { '2.14': '2', '2.22': '2', '2.49': '2', '3.3': '3', '3.8': '3' };

// server: what answers the client, the fake or the fake with projects. home: the project
// of each item; one that is not in here belongs to the API key's own project.
export interface Env {
  name: string; fake: FakeN8n; server: typeof fetch; fetch: typeof fetch; store: MemoryStore; ctx: any; saved: string | undefined;
  projectId?: string; home: Map<string, string>;
}

export function environment(version: FakeN8nVersion = '3.3', opts: { name?: string; client?: N8nVersion; idPrefix?: string; projectId?: string; tagsDisabled?: boolean } = {}): Env {
  const name = opts.name ?? 'default';
  const fake = fakeN8n({ base: `https://${name}.example.com`, version, idPrefix: opts.idPrefix ?? 'Def', tagsDisabled: opts.tagsDisabled });
  const store = new MemoryStore();
  const e: Env = { name, fake, server: fake.fetch, fetch: fake.fetch, store, saved: undefined, ctx: undefined, projectId: opts.projectId, home: new Map() };
  if (opts.projectId) e.server = projects(e);
  connect(e, e.server, opts.client ?? CLIENT[version]);
  return e;
}

// What the fake does not model: a project's own list of workflows, and moving an item
// into a project.
function projects(e: Env): typeof fetch {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  return (async (url: any, init: any) => {
    const at = new URL(String(url));
    const move = /\/(workflows|credentials)\/([^/]+)\/transfer$/.exec(at.pathname);
    if (move) {
      e.fake.calls.push({ method: init.method, path: at.pathname, body: JSON.parse(init.body) });
      const [, kind, id] = move;
      const to = JSON.parse(init.body).destinationProjectId;
      if (!e.fake[kind as 'workflows'].has(id)) return json(404, { message: 'Not Found' });
      if (e.home.get(id) === to) return json(400, { message: "You can't transfer it into a project that's already owning it." });
      e.home.set(id, to);
      return new Response(null, { status: 204 });
    }
    const only = at.searchParams.get('projectId');
    if (!only) return e.fake.fetch(url, init);
    at.searchParams.delete('projectId');
    const page: any = await (await e.fake.fetch(at, init)).json();
    return json(200, { ...page, data: page.data.filter((w: any) => e.home.get(w.id) === only) });
  }) as typeof fetch;
}

// A new process: a client of its own, as each run of the CLI makes one.
export function connect(e: Env, fetchImpl: typeof fetch, client?: N8nVersion): void {
  const version = client ?? e.ctx.client;
  e.fetch = fetchImpl;
  e.ctx = {
    env: e.name, encrypted: false, isDefaultEnv: e.name === 'default', client: version,
    n8n: createN8nClient(version, e.fake.base, 'test-key', fetchImpl, e.projectId),
    n8nHost: new URL(e.fake.base).host, databaseId: `db-${e.name}`,
    files: { env: e.name, vars: createVars({}, 'the env file') },
    getDefinitions: (k: string) => e.store.getDefinitions(e.name, k),
  };
}

// The same n8n and database again, so that one prepared start serves many runs.
export function copy(e: Env, version: FakeN8nVersion): Env {
  const c = environment(version, { name: e.name, client: e.ctx.client, projectId: e.projectId });
  for (const [id, home] of e.home) c.home.set(id, home);
  for (const kind of ['workflows', 'credentials', 'tags', 'dataTables'] as const) for (const [id, row] of structuredClone(e.fake[kind] as Map<string, any>)) (c.fake[kind] as Map<string, any>).set(id, row);
  Object.assign(c.store, structuredClone({ ...e.store }));
  return c;
}

// ---- plan and apply --------------------------------------------------------------

export async function plan(root: string, e: Env, opts: { destroy?: boolean } = {}): Promise<State> {
  return computePlan(e.store, root, e.ctx, { destroy: !!opts.destroy, version: '0', onWarning: () => {} });
}
export const changes = (state: State): string[] => state.resources.filter((r) => r.action !== 'noop').map((r) => `${r.kind}:${r.localId}:${r.action}`);

// One run of `n8c apply` on a state as it is on disk: the same checks, then the apply,
// with every state write kept in e.saved.
export async function apply(root: string, e: Env, state: State, opts: Omit<ApplyOptions, 'onProgress'> = {}): Promise<State> {
  e.saved = JSON.stringify(state);
  const read: State = JSON.parse(e.saved);
  assert.equal(planMisfit(read, e.ctx), undefined);
  const gate = await verifyBeforeApply(e.ctx, read);
  assert.deepEqual([gate.decision, gate.drift, gate.error], ['proceed', [], undefined]);
  return applyFromState(e.store, root, e.ctx, read, { wait: async () => {}, ...opts, onProgress: (s) => { e.saved = JSON.stringify(s); } });
}
export const savedState = (e: Env): State => JSON.parse(e.saved!);

// Plan and apply once; everything must go through.
export async function deploy(root: string, e: Env, opts: { destroy?: boolean } = {}): Promise<State> {
  const done = await apply(root, e, await plan(root, e, opts));
  assert.deepEqual(done.applied!.failed, []);
  return done;
}

// A call with names for IDs, and one word for what each n8n calls publishing:
// "POST workflows Main", "PUT Main", "POST Main/publish".
function named(e: Env, c: { method: string; path: string; body?: any }): string {
  const [, kind, id, action] = c.path.replace('/api/v1', '').split('/');
  const word = action === 'activate' ? 'publish' : action === 'deactivate' ? 'unpublish' : action;
  const name = id ? (e.fake.workflows.get(id) ?? e.fake.credentials.get(id) ?? e.fake.dataTables.get(id))?.name ?? id : `${kind} ${c.body?.name}`;
  return `${c.method} ${name}${word ? `/${word}` : ''}${word === 'columns' ? ` ${c.body.name}` : ''}`;
}
// The writes n8n got, in order.
export const writes = (e: Env, from = 0): string[] => e.fake.calls.slice(from).filter((c) => c.method !== 'GET').map((c) => named(e, c));

// The next `times` calls of that name fail.
export function failOn(e: Env, what: string, how: FakeFailure, times = 1): void {
  const send = e.fetch;
  let left = times;
  connect(e, (async (url: any, init: any) => {
    const path = String(url).slice(e.fake.base.length);
    const call = { method: init.method, path, body: init.body && JSON.parse(init.body) };
    if (left > 0 && named(e, call) === what) {
      left--;
      e.fake.fail({ method: call.method, path: new RegExp(`^${path}$`) }, how);
    }
    return send(url, init);
  }) as typeof fetch);
}
export const onN8n = (e: Env, name: string): any => {
  const rows = [...e.fake.workflows.values()].filter((w) => w.name === name);
  assert.equal(rows.length, 1, `n8n has ${rows.length} workflows named "${name}"`);
  return rows[0];
};
// The names of a workflow's tags on n8n, sorted.
export const tagsOn = (e: Env, name: string): string[] => (onN8n(e, name).tags ?? []).map((t: any) => t.name).sort();
export const idOf = async (e: Env, localId: string): Promise<string> => String((await e.store.getDefinitions(e.name, 'workflows'))[localId]);

// ---- the end state ---------------------------------------------------------------

// Everything that must be the same however often apply was stopped, with each ID
// replaced by what it belongs to: what n8n has, and what the store has.
export async function endState(e: Env): Promise<any> {
  const ids = new Map<string, string>();
  for (const [id, w] of e.fake.workflows) ids.set(id, `<workflow ${w.name}>`);
  for (const [id, c] of e.fake.credentials) ids.set(id, `<credential ${c.name}>`);
  const named = (v: unknown) => JSON.parse([...ids].reduce((text, [id, name]) => text.split(id).join(name), JSON.stringify(v ?? null)));
  const byName = (rows: any[]) => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const store: any = {};
  for (const [id, t] of e.fake.dataTables) ids.set(id, `<table ${t.name}>`);
  for (const kind of ['credentials', 'dataTables', 'prompts', 'promptContents', 'workflows']) {
    const active = (await e.store.listVersions(kind)).filter((v) => v.isActive);
    const definitions = await e.store.getDefinitions(e.name, kind);
    store[kind] = {
      live: byName(await e.store.getLive(kind)),
      active: await Promise.all(active.map(async (v) => [v.message, byName(await e.store.getVersion(kind, v.versionId))])),
      // updatedAt of a mapping is n8n's clock; that it matches n8n shows in the next plan.
      ids: Object.entries(definitions).map(([localId, v]: any) => [localId, v?.id ?? v]).sort(),
    };
  }
  return named({
    outside: e.projectId && [...e.fake.workflows.keys(), ...e.fake.credentials.keys()].filter((id) => e.home.get(id) !== e.projectId),
    workflows: byName([...e.fake.workflows.values()].map(({ name, active, activeVersionId, versionId, isArchived, nodes, connections, settings, description, staticData, tags }) =>
      ({ name, active, published: activeVersionId != null, current: activeVersionId === null || activeVersionId === versionId, isArchived, nodes, connections, settings, description, staticData, tags: (tags ?? []).map((t: any) => t.name).sort() }))),
    tags: [...e.fake.tags.values()].map((t) => t.name).sort(),
    tables: byName([...e.fake.dataTables.values()].map(({ name, columns, rows }) => ({ name, columns: columns.map((c: any) => [c.index, c.name, c.type]).sort(), rows }))),
    credentials: byName([...e.fake.credentials.values()].map(({ name, type, data }) => ({ name, type, data }))),
    store,
  });
}

// ---- stopping a run --------------------------------------------------------------

// dies: the process is gone at that point. lost: one answer is lost and it goes on.
// before: the call (or the state write) never happened. after: it did.
export type Stop = { what: 'call' | 'state'; how: 'dies before' | 'dies after' | 'lost before' | 'lost after'; n: number };

// Runs apply on a copy and stops it at the nth call or state write (from 0). `reached`:
// false when the run ended before that. `seen`: how many calls or writes it made.
export async function stopped(root: string, e: Env, state: State, stop: Stop): Promise<{ reached: boolean; seen: number }> {
  let seen = 0;
  let reached = false;
  let die = () => {};
  const dead = new Promise<void>((r) => { die = r; });
  const never = new Promise<never>(() => {});
  const client = e.ctx.client;
  const hit = () => { const now = seen++ === stop.n; reached ||= now; return now; };
  if (stop.what === 'call') {
    connect(e, (async (url: any, init: any) => {
      if (!hit()) return e.server(url, init);
      if (stop.how.endsWith('after')) await e.server(url, init);
      if (stop.how.startsWith('lost')) throw new TypeError('fetch failed');
      die();
      return never;
    }) as typeof fetch, client);
  }
  e.saved = JSON.stringify(state);
  const run = applyFromState(e.store, root, e.ctx, JSON.parse(e.saved), {
    message: 'release', wait: async () => {},
    onProgress: (s) => {
      const now = stop.what === 'state' && hit();
      if (!now || stop.how.endsWith('after')) e.saved = JSON.stringify(s);
      if (!now) return undefined;
      die();
      return never;
    },
  });
  // A call lost before the first write ends the run with an error, as it should.
  await Promise.race([run.catch((err) => { if (!reached) throw err; }), dead]);
  connect(e, e.server, client);
  return { reached, seen };
}
