import { debugRequest, debugResponse } from '../debug.ts';
import { registerSecret, maskSecrets } from '../mask.ts';

// The unmasked text of each error req threw, out of reach of anything that prints.
// n8c reads n8n's words in a few places to decide what to do (a retry, a success, a
// missing field): masking must never change that decision, only what is shown.
const rawText = new WeakMap<object, string>();

// The text to match on: an error from req as n8n wrote it, any other as it reads.
export function rawMessage(e: unknown): string {
  return (e !== null && typeof e === 'object' && rawText.get(e)) || String((e as any)?.message ?? e);
}

// A cause is rebuilt, not masked in place: fetch's own causes carry more than text
// (an address it cannot parse, in full, as `input`), and Node prints a cause with
// its error. Only its name, code, masked message and stack, and its own cause the
// same way, are kept. One that cannot even be read is dropped.
function maskedCause(cause: unknown, depth = 0): unknown {
  if (typeof cause === 'string') return maskSecrets(cause);
  if (cause === null || typeof cause !== 'object') return cause;
  try {
    const src = cause as any;
    const out: any = new Error(maskSecrets(String(src.message ?? '')));
    out.name = maskSecrets(String(src.name ?? 'Error'));
    out.stack = maskSecrets(String(src.stack ?? `${out.name}: ${out.message}`));
    if ('code' in src) out.code = src.code;
    if (src.cause !== undefined && depth < 5) out.cause = maskedCause(src.cause, depth + 1);
    return out;
  } catch { return undefined; }
}

function masked(e: unknown): Error {
  const text = e instanceof Error ? e.message : String(e);
  if (e instanceof Error) {
    try {
      e.message = maskSecrets(text);
      e.stack = maskSecrets(String(e.stack)); // V8 copies the message into the stack
      if (e.cause !== undefined) e.cause = maskedCause(e.cause);
      rawText.set(e, text);
      return e;
    } catch { /* a read-only message: see below */ }
  }
  // Something that is not an Error, or one whose message cannot be assigned: a
  // DOMException, which is what a fetch timeout or abort throws. A plain Error takes
  // its place with the masked text and what callers read (name, status, code), so a
  // timeout is still recognisable as one.
  const out: any = new Error(maskSecrets(text));
  if (e instanceof Error) {
    out.name = e.name;
    for (const k of ['status', 'code']) if (k in e) out[k] = (e as any)[k];
    if (e.cause !== undefined) out.cause = maskedCause(e.cause);
  }
  rawText.set(out, text);
  return out;
}

// How many GET /workflows/{id} listWorkflows({ descriptions: true }) runs at once.
const DESCRIPTION_FETCHES = 8;

// n8n 2.47+ can limit its API per key. It refuses such a request with 429 before
// doing anything, so sending it again is safe for reads and writes alike.
const RATE_LIMIT_WAITS = 5; // per request

// How long a 429 asks to wait, kept between 1 s and 2 min.
function retryDelay(headers: Headers, now: number): number {
  const after = headers.get('retry-after')?.trim() ?? '';
  const reset = Number(headers.get('x-ratelimit-reset'));
  let ms = 10_000;
  if (/^\d+(\.\d+)?$/.test(after)) ms = Number(after) * 1000;
  // An HTTP date names its month; anything else Date.parse accepts is not one.
  else if (/[a-z]{3}/i.test(after) && !Number.isNaN(Date.parse(after))) ms = Date.parse(after) - now;
  else if (reset >= 1e9) ms = reset * 1000 - now; // epoch seconds
  return Math.min(Math.max(ms, 1000), 120_000);
}

export type ClientOptions = { wait?: (ms: number) => Promise<void>; now?: () => number };

// Version-independent plumbing shared by the n8n 2.x / 3.x API clients.
// Subclasses supply only the verbs whose behavior differs between versions.
export abstract class N8nClientBase {
  protected baseUrl: string;
  protected apiKey: string;
  protected fetchImpl: typeof fetch;
  protected projectId?: string; // scope workflows/credentials to one n8n project
  private wait: (ms: number) => Promise<void>;
  private now: () => number;
  private pause?: Promise<void>; // the rate limit wait now running, shared by all requests

  constructor(baseUrl: string, apiKey: string, fetchImpl: typeof fetch = fetch, projectId?: string, opts: ClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.projectId = projectId || undefined;
    this.wait = opts.wait ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.now = opts.now ?? Date.now;
  }

  // Every error leaving here is masked (see mask.ts): n8n repeats what it was sent in
  // some error messages, fetch puts a URL's credentials in its own, and a JSON parse
  // error quotes the text. Masked in place, so callers still read class and status;
  // a cause is replaced by a masked copy (see maskedCause).
  protected async req(method: string, path: string, body?: unknown): Promise<any> {
    // A credential's secret values are registered the moment they are sent (create
    // and update alike, whichever client version sends them).
    if (path.startsWith('/api/v1/credentials')) registerSecret((body as any)?.data);
    try { return await this.send(method, path, body); }
    catch (e) { throw masked(e); }
  }

  private async send(method: string, path: string, body?: unknown): Promise<any> {
    let res: Response;
    for (let waits = 0; ; waits++) {
      while (this.pause) await this.pause;
      debugRequest(method, path, body); // secrets are redacted and masked in there, never printed
      res = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers: { 'X-N8N-API-KEY': this.apiKey, 'Content-Type': 'application/json', accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      } as any);
      if (res.ok) break;
      const text = await res.text();
      debugResponse(res.status, text);
      if (res.status === 429 && waits < RATE_LIMIT_WAITS) {
        await this.waitForRateLimit(res.headers);
        continue;
      }
      const stillLimited = res.status === 429 ? `. n8n's rate limit was still reached after ${RATE_LIMIT_WAITS} waits.` : '';
      const e: any = new Error(`n8n ${method} ${path} -> ${res.status} ${text}${stillLimited}`);
      e.status = res.status;
      throw e;
    }
    debugResponse(res.status);
    // 204 No Content has no body, and .json() rejects an empty one (n8n answers a
    // workflow transfer this way).
    if (res.status === 204) return undefined;
    try { return await res.json(); }
    catch (e) {
      // A parse error quotes the start of the text, where a secret may sit. Only that
      // is replaced: a body that failed to arrive is reported as itself.
      if (!(e instanceof SyntaxError)) throw e;
      throw new Error(`n8n ${method} ${path} answered ${res.status} with something that isn't JSON`);
    }
  }

  // Starts the wait a 429 asks for, or joins the one already running.
  private waitForRateLimit(headers: Headers): Promise<void> {
    if (!this.pause) {
      const ms = retryDelay(headers, this.now());
      console.error(`  ⚠ n8n's rate limit is reached: waiting ${Math.ceil(ms / 1000)} s`);
      this.pause = this.wait(ms).finally(() => { this.pause = undefined; });
    }
    return this.pause;
  }

  // GET every page: the n8n Public API paginates (default 100) via `nextCursor`.
  protected async reqAll(path: string): Promise<any[]> {
    const out: any[] = [];
    let cursor: string | undefined;
    do {
      const sep = path.includes('?') ? '&' : '?';
      const page = await this.req('GET', cursor ? `${path}${sep}cursor=${encodeURIComponent(cursor)}` : path);
      if (Array.isArray(page?.data)) out.push(...page.data);
      cursor = page?.nextCursor ?? undefined;
    } while (cursor);
    return out;
  }

  // The version-specific verbs. Everything else is shared.
  abstract createWorkflow(body: unknown): Promise<{ id: string }>;
  abstract createCredential(body: unknown): Promise<{ id: string; updatedAt?: string }>;
  abstract activateWorkflow(id: string): Promise<any>;
  abstract deactivateWorkflow(id: string): Promise<any>;

  // Concrete (subclasses override and call super): an abstract method cannot be
  // reached through `super`, which V2's normalizing override needs.
  //
  // n8n's workflow list never includes `description` (live at 2.14.2, 2.48.6 and
  // 3.3.0); GET /workflows/{id} does, as null when there is none. `descriptions`
  // completes every row that lacks the key from that GET, for pull and plan.
  // Callers that need only ids/updatedAt/active (the drift baseline) leave it off.
  async listWorkflows(opts: { descriptions?: boolean } = {}): Promise<any[]> {
    // scope to the configured project so pull/plan don't mix other projects.
    const rows = await this.reqAll(this.projectId ? `/api/v1/workflows?projectId=${encodeURIComponent(this.projectId)}` : '/api/v1/workflows');
    if (opts.descriptions) await this.fillDescriptions(rows);
    return rows;
  }
  async getWorkflow(id: string): Promise<any> { return this.req('GET', `/api/v1/workflows/${id}`); }

  // One GET per row, DESCRIPTION_FETCHES at a time. A 404 means the workflow was
  // deleted after the list was read: its row stays as listed. Any other error rejects.
  private async fillDescriptions(rows: any[]): Promise<void> {
    const todo = rows.filter((w) => !('description' in w));
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const w = todo[next++];
        try { w.description = (await this.getWorkflow(String(w.id))).description; }
        catch (e: any) { if (e?.status !== 404) throw e; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DESCRIPTION_FETCHES, todo.length) }, worker));
  }
  async updateWorkflow(id: string, body: unknown): Promise<any> { return this.req('PUT', `/api/v1/workflows/${id}`, body); }
  // Moves a workflow to another project. n8n answers 204 with no body.
  async transferWorkflow(id: string, destinationProjectId: string): Promise<any> { return this.req('PUT', `/api/v1/workflows/${id}/transfer`, { destinationProjectId }); }
  // Moves a credential to another project (n8n 2.0+, needs credential:move). 204, no body.
  async transferCredential(id: string, destinationProjectId: string): Promise<any> { return this.req('PUT', `/api/v1/credentials/${id}/transfer`, { destinationProjectId }); }
  async deleteWorkflow(id: string): Promise<any> { return this.req('DELETE', `/api/v1/workflows/${id}`); }
  async archiveWorkflow(id: string): Promise<any> { return this.req('POST', `/api/v1/workflows/${id}/archive`); }

  async listTags(): Promise<any[]> { return this.reqAll('/api/v1/tags'); }
  async createTag(name: string): Promise<any> { return this.req('POST', '/api/v1/tags', { name }); }
  // Replaces a workflow's tags. n8n leaves its updatedAt and its version as they are.
  async setWorkflowTags(id: string, tagIds: string[]): Promise<any> { return this.req('PUT', `/api/v1/workflows/${id}/tags`, tagIds.map((t) => ({ id: t }))); }

  // Data tables: definitions only. n8c calls no endpoint that reads or writes rows, and
  // none that deletes a table or a column. n8n 2.7 to 2.10 list the key's personal
  // project alone; no version needs telling which project is meant, as each table says it.
  async listDataTables(): Promise<any[]> {
    const all = await this.reqAll('/api/v1/data-tables?sortBy=name%3Aasc');
    return this.projectId ? all.filter((t) => t.projectId === this.projectId) : all;
  }
  async createDataTable(table: { name: string; columns: { name: string; type: string }[] }): Promise<any> {
    const made = await this.req('POST', '/api/v1/data-tables', this.projectId ? { ...table, projectId: this.projectId } : table);
    if (this.projectId && made?.id && made.projectId !== this.projectId) {
      // status: an answer that says what n8n did, so no lost one (see noClearAnswer).
      throw Object.assign(new Error(`n8n made this data table (ID ${made.id}) in the API key's personal project, not in n8nProjectId ${this.projectId}: n8n before 2.18 takes no project for one. n8c deletes no data table — move it in n8n, or delete it there`), { status: 201 });
    }
    return made;
  }
  async renameDataTable(id: string, name: string): Promise<any> { return this.req('PATCH', `/api/v1/data-tables/${id}`, { name }); }
  async addDataTableColumn(id: string, column: { name: string; type: string; index: number }): Promise<any> { return this.req('POST', `/api/v1/data-tables/${id}/columns`, column); }

  async listCredentials(): Promise<any[]> { return this.reqAll('/api/v1/credentials'); }
  // The JSON Schema for a credential type's `data` fields — the only way to learn
  // the field names, since n8n never returns credential data itself.
  async getCredentialSchema(typeName: string): Promise<any> { return this.req('GET', `/api/v1/credentials/schema/${encodeURIComponent(typeName)}`); }
  // PATCH updates in place (keeps the id). isPartialData:true merges — so omitting
  // `data` PRESERVES the existing secret instead of wiping it.
  async updateCredential(id: string, body: unknown): Promise<{ id: string; updatedAt?: string }> { return this.req('PATCH', `/api/v1/credentials/${id}`, body); }
  async deleteCredential(id: string): Promise<any> { return this.req('DELETE', `/api/v1/credentials/${id}`); }

  // How starting the triggers of a published workflow went (n8n 3.7+). Undefined when
  // this n8n does not report it: before 3.7 it takes the path for
  // GET /workflows/{id}/{versionId} and answers 404 or 405, and from 3.7 on it answers
  // 404 where it starts triggers before it answers a publish. Undefined as well when the
  // API key may not read it (403, kept in `statusRefused`). Either is asked once. A 404
  // that says the workflow does not exist comes from the endpoint itself, so it is an
  // error like any other.
  private noPublicationStatus = false;
  statusRefused?: string;
  async publicationStatus(id: string): Promise<any> {
    if (this.noPublicationStatus) return undefined;
    try { return await this.req('GET', `/api/v1/workflows/${id}/publication-status`); }
    catch (e: any) {
      const missing = e?.status === 405 || (e?.status === 404 && !/Workflow with ID .* does not exist/.test(rawMessage(e)));
      if (!missing && e?.status !== 403) throw e;
      if (!missing) this.statusRefused = String(e.message);
      this.noPublicationStatus = true;
      return undefined;
    }
  }

  // The version n8n states in its API definition (from 2.49 on), which it serves without
  // a key. Only the start of the file is read: it is over 1 MB, and the version is in
  // `info:`, before `paths:`. It only serves a notice, so any problem is "unknown".
  async serverVersion(): Promise<string | undefined> {
    const path = '/api/v1/openapi.yml';
    const stated = (text: string) => /^ +x-n8n-version: *['"]?(\d[\w.+-]*)['"]? *\r?\n/m.exec(text.split(/^paths:/m)[0])?.[1];
    try {
      debugRequest('GET', path);
      const res = await this.fetchImpl(this.baseUrl + path, { signal: AbortSignal.timeout(10_000) });
      debugResponse(res.status);
      if (!res.ok || !res.body) return undefined;
      const decoder = new TextDecoder();
      let text = '';
      for await (const chunk of res.body) {
        text += decoder.decode(chunk, { stream: true });
        const version = stated(text);
        if (version !== undefined || /^paths:/m.test(text)) return version;
      }
      return stated(`${text}\n`);
    } catch { return undefined; }
  }
}
