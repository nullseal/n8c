import { randomUUID } from 'node:crypto';

// An in-memory n8n that answers through a `fetch` function, so tests run the real
// clients (src/n8n/v2.ts, v3.ts) against it, and can run two instances with
// different IDs side by side. It only defines things: importing it does nothing,
// which matters because `node --test` also runs files under test/.
//
// It models the Public API endpoints n8c uses and nothing else: a request it has
// no rule for answers 404 naming the method and path, so a missing rule shows up
// as a failing test instead of a silent pass.

export type FakeN8nVersion = '2.14' | '2.22' | '3.3';
export type FakeFailure = { status: number; body?: unknown } | 'lost-before' | 'lost-after';

export interface FakeN8n {
  base: string;                       // e.g. https://one.example.com
  fetch: typeof fetch;
  workflows: Map<string, any>;        // full server-side rows
  credentials: Map<string, any>;      // including data, so tests can check what was sent
  calls: { method: string; path: string; body?: any }[];
  // The next `times` matching calls (default 1) fail. 'lost-before': throws, nothing happened.
  // 'lost-after': the change is made, then the answer is lost (throws).
  fail(match: { method: string; path: RegExp }, how: FakeFailure, times?: number): void;
}

const VERSIONS: FakeN8nVersion[] = ['2.14', '2.22', '3.3'];
const API = '/api/v1';
const PAGE = 100; // n8n's default page size for the Public API lists
const ID_LENGTH = 16; // n8n's IDs are 16-character nanoids
// n8n's workflow schema (additionalProperties: false). `description` depends on the
// version, see descriptionAllowed; `id` and `active` are read-only.
const WORKFLOW_KEYS = ['name', 'nodes', 'connections', 'settings', 'staticData'];
const WORKFLOW_REQUIRED = ['name', 'nodes', 'connections', 'settings'];
const READ_ONLY = ['id', 'active'];
const WEBHOOK = 'n8n-nodes-base.webhook';

type Reply = { status: number; body?: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });
const badRequest = (message: string): Reply => ({ status: 400, body: { message } });
const notFound = (): Reply => ({ status: 404, body: { message: 'Not Found' } });
const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function fakeN8n(opts: { base: string; version: FakeN8nVersion; idPrefix: string }): FakeN8n {
  if (!VERSIONS.includes(opts.version)) throw new Error(`fake n8n: version "${opts.version}" is not one of ${VERSIONS.join(', ')}`);
  if (!/^[A-Za-z0-9]+$/.test(opts.idPrefix) || opts.idPrefix.length >= ID_LENGTH) {
    throw new Error(`fake n8n: idPrefix "${opts.idPrefix}" must be 1 to ${ID_LENGTH - 1} letters and digits`);
  }
  const base = opts.base.replace(/\/$/, '');
  const workflows = new Map<string, any>();
  const credentials = new Map<string, any>();
  const calls: FakeN8n['calls'] = [];

  // Sequential, so a test run is repeatable; skips IDs a test put in the maps itself.
  let seq = 0;
  const newId = (): string => {
    const room = ID_LENGTH - opts.idPrefix.length;
    for (;;) {
      const n = (++seq).toString(36);
      if (n.length > room) throw new Error(`fake n8n: idPrefix "${opts.idPrefix}" leaves no room for more IDs; use a shorter one`);
      const id = opts.idPrefix + n.padStart(room, '0');
      if (!workflows.has(id) && !credentials.has(id)) return id;
    }
  };
  // Strictly increasing, so every write changes updatedAt even within one millisecond.
  let clock = 0;
  const now = (): string => new Date((clock = Math.max(Date.now(), clock + 1))).toISOString();

  const rank = VERSIONS.indexOf(opts.version);
  // 2.14 has no workflow descriptions at all; 2.22 takes one on update only; 3.3 on both.
  const descriptionAllowed = (creating: boolean) => rank >= (creating ? 2 : 1);

  // The same checks n8n's request validator makes, in its order, before any handler runs.
  function checkWorkflowBody(body: unknown, creating: boolean): Reply | undefined {
    if (!isObject(body)) return badRequest('request/body must be object');
    for (const k of READ_ONLY) if (k in body) return badRequest(`request/body/${k} is read-only`);
    for (const k of Object.keys(body)) {
      if (!WORKFLOW_KEYS.includes(k) && !(k === 'description' && descriptionAllowed(creating))) return badRequest('request/body must NOT have additional properties');
    }
    for (const k of WORKFLOW_REQUIRED) if (!(k in body)) return badRequest(`request/body must have required property '${k}'`);
    if (!Array.isArray(body.nodes)) return badRequest('request/body/nodes must be array');
    if ('description' in body && typeof body.description !== 'string') {
      return badRequest(`request/body/description Expected string, received ${body.description === null ? 'null' : typeof body.description}`);
    }
    return undefined;
  }
  const withWebhookIds = (nodes: any[]) => nodes.map((n) => (n?.type === WEBHOOK && !n.webhookId ? { ...n, webhookId: randomUUID() } : n));

  const listed = (row: any) => { const { description: _omitted, ...rest } = row; return rest; };

  function page(rows: unknown[], query: URLSearchParams): Reply {
    let start = 0;
    const cursor = query.get('cursor');
    if (cursor !== null) {
      try { start = JSON.parse(Buffer.from(cursor, 'base64url').toString()).offset; } catch { start = NaN; }
      if (!Number.isInteger(start) || start < 0) return badRequest('An invalid cursor was provided');
    }
    const end = start + PAGE;
    return ok({ data: rows.slice(start, end), nextCursor: end < rows.length ? Buffer.from(JSON.stringify({ offset: end })).toString('base64url') : null });
  }

  function createWorkflow(body: any): Reply {
    const refused = checkWorkflowBody(body, true);
    if (refused) return refused;
    const t = now();
    // A new workflow is never published, whatever the body says.
    const row = {
      id: newId(), name: body.name, active: false, activeVersionId: null, isArchived: false,
      nodes: withWebhookIds(body.nodes), connections: body.connections, settings: body.settings,
      staticData: body.staticData ?? null, description: body.description ?? null,
      createdAt: t, updatedAt: t, versionId: randomUUID(),
    };
    workflows.set(row.id, row);
    return ok(row);
  }

  function updateWorkflow(row: any, body: any): Reply {
    const refused = checkWorkflowBody(body, false);
    if (refused) return refused;
    if (!row) return notFound();
    Object.assign(row, {
      name: body.name, nodes: withWebhookIds(body.nodes), connections: body.connections, settings: body.settings,
      versionId: randomUUID(), updatedAt: now(),
    });
    // Left out means unchanged, as in n8n.
    if ('description' in body) row.description = body.description;
    if ('staticData' in body) row.staticData = body.staticData;
    return ok(row);
  }

  function route(method: string, path: string, body: any): Reply {
    const noRule: Reply = { status: 404, body: { message: `fake n8n has no rule for ${method} ${path}` } };
    const url = new URL(path, 'http://fake');
    const m = url.pathname.match(/^\/api\/v1\/(workflows|credentials)(?:\/([^/]+))?(?:\/([^/]+))?$/);
    if (!m) return noRule;
    const [, kind, id, action] = m;
    const isList = method === 'GET' && !id;
    if ([...url.searchParams.keys()].some((k) => !(isList && k === 'cursor'))) return noRule;
    if (kind === 'workflows') {
      if (!id) {
        if (method === 'GET') return page([...workflows.values()].map(listed), url.searchParams);
        if (method === 'POST') return createWorkflow(body);
        return noRule;
      }
      const row = workflows.get(id);
      if (!action && method === 'GET') return row ? ok(row) : notFound();
      if (!action && method === 'PUT') return updateWorkflow(row, body);
    }
    return noRule;
  }

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!href.startsWith(base + '/')) throw new TypeError(`fake n8n at ${base} was sent a request for ${href}: check which fetch the client was given`);
    const path = href.slice(base.length);
    const method = (init?.method ?? 'GET').toUpperCase();
    const raw = init?.body;
    const body = typeof raw === 'string' && raw !== '' ? JSON.parse(raw) : undefined;
    calls.push(body === undefined ? { method, path } : { method, path, body });
    const reply = route(method, path, body);
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
  };

  return {
    base, fetch: fakeFetch as typeof fetch, workflows, credentials, calls,
    fail() { throw new Error('not yet'); },
  };
}
