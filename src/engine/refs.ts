// Workflow references across environments. A file names another workflow by the
// token {{n8c:workflow:<localId>}} (or, as pulled from the default environment,
// by that environment's raw n8n ID). Each environment has its own n8n IDs, so a
// reference is rewritten to this environment's ID right before comparing or
// pushing. The failure this module exists to prevent is one environment's
// workflow ID reaching another: whatever it cannot map, or leaves behind, is
// reported, never guessed.
//
// Pure: no files, no network, no store. The caller supplies the lookups.

// leftover-id: a listed ID still in the body where whole-word replacing cannot
// reach it (ref: the ID). duplicate-name: replacing gave a node the name of
// another node (ref: that name).
export interface RefProblem {
  path: string; node?: string; ref: string;
  kind: 'malformed-token' | 'unknown-workflow' | 'unlisted-id' | 'leftover-id' | 'duplicate-name';
}
// blocksPublish: n8n checks this reference when publishing. A workflow calling
// itself counts too (blocksPublish: true); n8n accepts that call, and
// publishOrder leaves self-calls out.
export interface RefUse { localId: string; path: string; node?: string; blocksPublish: boolean; }
// Worth telling, but never blocks a plan. n8n-api-node: a listed ID left in an
// n8n API node, which may name another n8n's workflow (ref: the ID).
// caller-dropped: a callerIds entry removed because its workflow is not in this
// environment (ref: the entry as written).
export interface RefNotice { path: string; node?: string; ref: string; kind: 'n8n-api-node' | 'caller-dropped'; }
export interface RefOptions {
  isDefaultEnv: boolean;
  idOf(localId: string): string | undefined;   // this environment's n8n ID, if the workflow exists there
  willExist(localId: string): boolean;         // in the files for this environment, so this plan creates it
  listedIds: Readonly<Record<string, string>>; // n8c/workflow-ids.json: default environment's n8n ID -> localId
  // The body is not a workflow (a prompt, or a prompt's contents): every string
  // in it is ordinary text, under meta and connections too. Without it, a workflow.
  notWorkflow?: boolean;
}

const EXECUTE_WORKFLOW = 'n8n-nodes-base.executeWorkflow';
// Nodes whose parameters.workflowId names a workflow of the same n8n.
const WORKFLOW_ID_NODES = new Set([EXECUTE_WORKFLOW, '@n8n/n8n-nodes-langchain.toolWorkflow', '@n8n/n8n-nodes-langchain.retrieverWorkflow']);
// Nodes whose parameters.dataTableId names a data table of the same n8n.
const DATA_TABLE_NODES = new Set(['n8n-nodes-base.dataTable', 'n8n-nodes-base.dataTableTool', 'n8n-nodes-base.evaluation', 'n8n-nodes-base.evaluationTrigger']);
// The n8n API node talks to whichever n8n its credential points to, so an ID in
// it may belong to another instance entirely: its IDs stay, with notices.
const N8N_API_NODE = 'n8n-nodes-base.n8n';
const OTHER_SOURCES = new Set<unknown>(['parameter', 'localFile', 'url']);
// Message an Agent (typeVersion 2 on) and its tool form can define the agent
// inline, whose tools may call workflows by ID.
const AGENT_NODES = new Set(['n8n-nodes-base.messageAnAgent', 'n8n-nodes-base.messageAnAgentTool']);
// Node keys that are identities, not references: n8n's own node id and webhook
// path, and credential bindings (another piece maps those).
const FIXED_NODE_KEYS = new Set(['id', 'webhookId', 'credentials']);
// n8n's "no error workflow" setting value.
const NO_ERROR_WORKFLOW = 'DEFAULT';

// Anything that opens like a token is checked as one, so a typo is reported
// instead of being sent to n8n as text.
const TOKEN_START = /\{\{\s*n8c:/;
const EXACT_TOKEN = /^\{\{n8c:workflow:([^\s{}]+)\}\}$/;

const tokenOf = (localId: string): string => `{{n8c:workflow:${localId}}}`;

// In ordinary text a raw ID counts only as a whole word, and only from this
// length up: old n8n installations used IDs such as 12, which would match any
// number in code. ID fields have no such limit.
const MIN_TEXT_ID = 8;
// No letter or digit on either side.
const WORD_EDGE_BEFORE = '(?<![\\p{L}\\p{N}])';
const WORD_EDGE_AFTER = '(?![\\p{L}\\p{N}])';

// Where a value sits: its path, its node's name, whether n8n checks this
// reference when publishing, and whether it is a callerIds entry.
interface Site { path: string; node?: string; blocks: boolean; caller?: boolean; }

// What to do with the two kinds of string in a body.
interface Visitor {
  // An ID field's value (a string that is not an expression, or a number).
  // dropCache: a locator holding the value loses cachedResultName and
  // cachedResultUrl. drop: a callerIds entry to leave out.
  id(value: string | number, at: Site): { value: string; dropCache: boolean; drop?: true };
  text(value: string, at: Site): string;
  // The data table a node names by its ID, or by a token in its place.
  table?(value: string, at: Site): { value: string; dropCache: boolean };
  // Every locator in an ID field loses its cached fields, whatever its value.
  dropsCaches: boolean;
}

export function resolveRefs<T>(body: T, opts: RefOptions): { body: T; uses: RefUse[]; pending: string[]; problems: RefProblem[]; notices: RefNotice[] } {
  const uses: RefUse[] = [];
  const pending = new Set<string>();
  const problems: RefProblem[] = [];
  const notices: RefNotice[] = [];
  // This environment's own IDs: never leftovers.
  const own = new Set<string>();
  const isDefault = opts.isDefaultEnv;

  const use = (localId: string, at: Site): void => {
    uses.push(at.node === undefined
      ? { localId, path: at.path, blocksPublish: at.blocks }
      : { localId, path: at.path, node: at.node, blocksPublish: at.blocks });
  };
  const problem = (kind: RefProblem['kind'], ref: string, at: Spot): void => {
    problems.push(at.node === undefined ? { path: at.path, kind, ref } : { path: at.path, node: at.node, kind, ref });
  };
  const notice = (kind: RefNotice['kind'], ref: string, at: Spot): void => {
    notices.push(at.node === undefined ? { path: at.path, kind, ref } : { path: at.path, node: at.node, kind, ref });
  };
  // A reference to a known localId, in any environment. What cannot be mapped
  // to this environment's ID is written as a token, so no foreign ID survives.
  const resolve = (localId: string, written: string, at: Site): string => {
    use(localId, at);
    const id = opts.idOf(localId);
    if (typeof id === 'string') { own.add(id); return id; }
    if (opts.willExist(localId)) pending.add(localId);
    else problem('unknown-workflow', written, at);
    return tokenOf(localId);
  };
  const listed = (raw: string): string | undefined => (Object.hasOwn(opts.listedIds, raw) ? opts.listedIds[raw] : undefined);
  const listedLocal = new Set(Object.values(opts.listedIds));
  const known = (localId: string): boolean => typeof opts.idOf(localId) === 'string' || opts.willExist(localId);
  // Longest first, so an ID that starts another listed ID cannot cut it short.
  const textIds = Object.keys(opts.listedIds).filter((id) => id.length >= MIN_TEXT_ID).sort((a, b) => b.length - a.length);
  const textRe = textPattern(textIds.length ? `${WORD_EDGE_BEFORE}(?:${textIds.map(escapeRegExp).join('|')})${WORD_EDGE_AFTER}` : undefined);

  const w = newWalk({
    dropsCaches: !isDefault,
    id(raw, at) {
      const value = String(raw);
      const dropCache = !isDefault;
      let localId: string;
      if (TOKEN_START.test(value)) {
        const m = EXACT_TOKEN.exec(value);
        if (!m) { problem('malformed-token', value, at); return { value, dropCache }; }
        localId = m[1];
      } else {
        const fromList = listed(value);
        if (fromList !== undefined) {
          // The default environment sends its raw IDs exactly as written.
          if (isDefault) { use(fromList, at); return { value, dropCache }; }
          localId = fromList;
        } else if (known(value) || (at.caller && listedLocal.has(value))) {
          localId = value;
        } else {
          if (!isDefault) problem('unlisted-id', value, at);
          return { value, dropCache };
        }
      }
      // A listed workflow that is not here and will not be created cannot call
      // anything, so its callerIds entry goes: that only narrows who may call.
      if (at.caller && listedLocal.has(localId) && !known(localId)) {
        notice('caller-dropped', value, at);
        return { value, dropCache, drop: true };
      }
      return { value: resolve(localId, value, at), dropCache };
    },
    text(value, at) {
      return scanText(value, textRe, {
        token: (localId, written) => resolve(localId, written, at),
        malformed: (written) => problem('malformed-token', written, at),
        word(raw) {
          const localId = opts.listedIds[raw];
          if (isDefault) { use(localId, at); return raw; }
          return resolve(localId, raw, at);
        },
      });
    },
  });
  const out = walkBody(body, w, opts.notWorkflow === true);
  if (!opts.notWorkflow) for (const c of clashes(out, w)) problem('duplicate-name', c.name, c.at);

  // Replacing goes by whole words, so a listed ID can stay behind: inside a
  // longer word, straight after an escape such as \n, URL-encoded, or in a key.
  // Outside the default environment every key and string the walk wrote is
  // searched for listed IDs as plain text, except this environment's own IDs.
  if (!isDefault) {
    for (const localId of listedLocal) {
      const id = opts.idOf(localId);
      if (typeof id === 'string') own.add(id);
    }
    const left = Object.keys(opts.listedIds).filter((id) => id.length >= MIN_TEXT_ID && !own.has(id));
    if (left.length) {
      const any = new RegExp(left.map(escapeRegExp).join('|'));
      const seen = new Set<string>(); // one report per ID and path
      eachString(out, '', undefined, false, w, (s, at, other) => {
        if (!any.test(s)) return;
        // A token left for a workflow not created yet names its folder, which
        // may hold a raw ID. Tokens are skipped, and the text on either side is
        // searched apart, so taking a token out cannot join it into an ID.
        const parts = s.split(ANY_TOKEN);
        for (const id of left) {
          const key = `${at.path}\n${id}`;
          if (!parts.some((part) => part.includes(id)) || seen.has(key)) continue;
          seen.add(key);
          if (other) notice('n8n-api-node', id, at);
          else problem('leftover-id', id, at);
        }
      });
    }
  }
  return { body: out, uses, pending: [...pending].sort(), problems, notices };
}

// The opposite direction, for a body pulled from n8n: every raw ID that
// localIdOf knows becomes a token, wherever resolveRefs would look for one.
// A converted locator drops its cached fields, which would show this
// environment's ID and name in the files. notWorkflow: as for resolveRefs.
export function toTokens<T>(body: T, localIdOf: (n8nId: string) => string | undefined, opts: { notWorkflow?: boolean } = {}): T {
  const tokenFor = (raw: string): string | undefined => {
    const localId = localIdOf(raw);
    // A folder name with spaces or braces cannot be read back from a token.
    return typeof localId === 'string' && TOKENABLE.test(localId) ? tokenOf(localId) : undefined;
  };
  const textRe = textPattern(ANY_TEXT_ID);
  return walkBody(body, newWalk({
    dropsCaches: false,
    id(raw) {
      const value = String(raw);
      // A number stays a number, as the default environment sends it; elsewhere
      // a listed one is still mapped.
      const token = typeof raw !== 'string' || TOKEN_START.test(value) ? undefined : tokenFor(value);
      return token === undefined ? { value, dropCache: false } : { value: token, dropCache: true };
    },
    text: (value) => scanText(value, textRe, {
      token: (_localId, written) => written,
      malformed: () => {},
      word: (raw) => tokenFor(raw) ?? raw,
    }),
  }), opts.notWorkflow === true);
}

const TOKENABLE = /^[^\s{}]+$/;

// ---- data tables ----
//
// A node names a data table in one field, so its token, {{n8c:dataTable:<localId>}}, is
// read there and nowhere else, in passes of their own.

// unknown-table: no ID here and none to come. ref: the token as written.
export interface TableProblem { path: string; node?: string; ref: string; kind: 'malformed-token' | 'unknown-table'; }
export interface TableRefs {
  uses: string[];     // the localIds of the tables the tokens name
  pending: string[];  // those with no ID yet that this plan makes
  raw: { id: string; path: string; node?: string }[]; // IDs written as they are
  problems: TableProblem[];
}
const EXACT_TABLE_TOKEN = /^\{\{n8c:dataTable:([^\s{}]+)\}\}$/;
const tableWalk = <T>(body: T, table: NonNullable<Visitor['table']>): T =>
  walkBody(body, newWalk({ dropsCaches: false, id: (raw) => ({ value: String(raw), dropCache: false }), text: (value) => value, table }), false);

export function resolveTables<T>(body: T, opts: { idOf(localId: string): string | undefined; willExist(localId: string): boolean }): TableRefs & { body: T } {
  const uses = new Set<string>();
  const pending = new Set<string>();
  const raw: TableRefs['raw'] = [];
  const problems: TableProblem[] = [];
  const out = tableWalk(body, (value, at) => {
    const place = spot(at.path, at.node);
    if (!TOKEN_START.test(value)) { raw.push({ id: value, ...place }); return { value, dropCache: false }; }
    const localId = EXACT_TABLE_TOKEN.exec(value)?.[1];
    if (localId === undefined) { problems.push({ ...place, ref: value, kind: 'malformed-token' }); return { value, dropCache: true }; }
    uses.add(localId);
    const id = opts.idOf(localId);
    if (id === undefined) {
      if (opts.willExist(localId)) pending.add(localId);
      else problems.push({ ...place, ref: value, kind: 'unknown-table' });
    }
    return { value: id ?? value, dropCache: true };
  });
  return { body: out, uses: [...uses], pending: [...pending], raw, problems };
}

// The opposite direction: every ID localIdOf knows becomes a token, without what the
// editor cached next to it.
export function tablesToTokens<T>(body: T, localIdOf: (n8nId: string) => string | undefined): T {
  return tableWalk(body, (value) => {
    const localId = localIdOf(value);
    return localId !== undefined && TOKENABLE.test(localId) ? { value: `{{n8c:dataTable:${localId}}}`, dropCache: true } : { value, dropCache: false };
  });
}
// Every whole word long enough to be a raw ID in text. n8n IDs are letters and
// digits, so a whole word is exactly a run of them.
const ANY_TEXT_ID = `${WORD_EDGE_BEFORE}[\\p{L}\\p{N}]{${MIN_TEXT_ID},}`;

// ---- text ----

interface TextHooks {
  token(localId: string, written: string): string; // a valid token: what replaces it
  malformed(written: string): void;                // text that opens like a token but is not one
  word(word: string): string;                      // a match of the words pattern: what replaces it
}

const VALID_TOKEN_AT = /\{\{n8c:workflow:([^\s{}]+)\}\}/y;
const ANY_TOKEN = /\{\{n8c:workflow:[^\s{}]+\}\}/;
// How much of a broken token to quote and skip: up to the next space or brace,
// plus a closing brace or two if they follow.
const MALFORMED_AT = /\{\{\s*n8c:[^\s{}]*(?:\s*\}{1,2})?/y;

// What scanText looks for: the opening of a token (group 1) or, if given, a
// word that may be a raw ID. Compiled once per call, not once per string.
const textPattern = (words: string | undefined): RegExp => new RegExp(`(\\{\\{\\s*n8c:)${words ? `|${words}` : ''}`, 'gu');

// One left-to-right pass, so a replacement is never scanned again and an ID
// inside a token is never read as a raw ID. Everything not matched is copied
// character for character.
function scanText(text: string, re: RegExp, hooks: TextHooks): string {
  re.lastIndex = 0;
  let out = '';
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let replacement: string;
    if (m[1] === undefined) {
      replacement = hooks.word(m[0]);
      re.lastIndex = m.index + m[0].length;
    } else {
      VALID_TOKEN_AT.lastIndex = m.index;
      const valid = VALID_TOKEN_AT.exec(text);
      if (valid) {
        replacement = hooks.token(valid[1], valid[0]);
        re.lastIndex = m.index + valid[0].length;
      } else {
        MALFORMED_AT.lastIndex = m.index;
        replacement = MALFORMED_AT.exec(text)![0];
        hooks.malformed(replacement);
        re.lastIndex = m.index + replacement.length;
      }
    }
    out += text.slice(last, m.index) + replacement;
    last = re.lastIndex;
  }
  return out + text.slice(last);
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---- the walk shared by both directions ----

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const IDENT = /^[A-Za-z_$][\w$]*$/;
const childPath = (path: string, key: string): string =>
  (IDENT.test(key) ? (path === '' ? key : `${path}.${key}`) : `${path}[${JSON.stringify(key)}]`);

// A string that may hold an ID: an expression (=…) is ordinary text, and an
// empty field references nothing. Old exports can hold numeric IDs.
const isIdValue = (v: unknown): v is string | number =>
  (typeof v === 'string' && v !== '' && !v.startsWith('=')) || (typeof v === 'number' && Number.isFinite(v));

// A place in the body, for problems and notices.
interface Spot { path: string; node?: string; }

// Parts the walk copies as they are, and JSON text it read as JSON. The search
// for leftover IDs skips "kept" parts (identities, credentials, meta), reads
// "other-n8n" parts (the n8n API node, whose IDs may belong to another n8n) for
// notices only, and reads "json" text as the value it holds.
type Region = 'kept' | 'other-n8n' | 'json';

// One walk over one body.
interface Walk {
  v: Visitor;
  regions: Map<string, Region>; // by path
  names: Map<string, string>;   // path of a node -> its name in the files
  renamed: Map<string, string>; // node names the walk changed: as written -> as sent
}
const newWalk = (v: Visitor): Walk => ({ v, regions: new Map(), names: new Map(), renamed: new Map() });

function walkBody<T>(body: T, w: Walk, notWorkflow: boolean): T {
  if (notWorkflow || !isRecord(body)) return walk(body, '', undefined, w) as T;
  // Nodes first: a node name is ordinary text, and where it changes, the
  // connections, pin data and static data that name the node change with it
  // (expressions naming it are ordinary text, so they change the same way).
  const nodes = Array.isArray(body.nodes) ? body.nodes.map((n, i) => walkNode(n, `nodes[${i}]`, w)) : undefined;
  // fromEntries, here and below, defines own keys: a "__proto__" key stays a key
  // (assigning out[k] would set the prototype instead).
  return Object.fromEntries(Object.entries(body).map(([k, x]) => {
    const p = childPath('', k);
    if (k === 'meta') return [k, kept(x, p, w)];
    if (k === 'nodes' && nodes) return [k, nodes];
    if (k === 'connections') return [k, renameConnections(x, w.renamed)];
    if (k === 'settings' && isRecord(x)) return [k, walkSettings(x, p, w)];
    if (k === 'pinData' && isRecord(x)) return [k, renameKeys(walk(x, p, undefined, w) as Record<string, unknown>, w.renamed, '')];
    // n8n keeps a node's static data under "node:<its name>".
    if (k === 'staticData' && isRecord(x)) return [k, renameKeys(walk(x, p, undefined, w) as Record<string, unknown>, w.renamed, 'node:')];
    return [k, walk(x, p, undefined, w)];
  })) as T;
}

// Ordinary values: every string is text.
function walk(value: unknown, path: string, node: string | undefined, w: Walk): unknown {
  if (typeof value === 'string') return w.v.text(value, { path, node, blocks: false });
  if (Array.isArray(value)) return value.map((x, i) => walk(x, `${path}[${i}]`, node, w));
  if (isRecord(value)) return walkRecord(value, { path, node, blocks: false }, w, {});
  return value;
}

// A record's values, as ordinary values except the keys `special` handles.
type Handler = (x: unknown, at: Site) => unknown;
function walkRecord(r: Record<string, unknown>, at: Site, w: Walk, special: Record<string, Handler>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(r).map(([k, x]) => {
    const p: Site = { ...at, path: childPath(at.path, k) };
    return [k, Object.hasOwn(special, k) ? special[k](x, p) : walk(x, p.path, at.node, w)];
  }));
}

const kept = (x: unknown, path: string, w: Walk): unknown => {
  w.regions.set(path, 'kept');
  return structuredClone(x);
};

// Uses and problems name the node as the files do, even when its name changes.
function walkNode(n: unknown, path: string, w: Walk): unknown {
  if (!isRecord(n)) return structuredClone(n);
  const name = typeof n.name === 'string' ? n.name : undefined;
  if (name !== undefined) w.names.set(path, name);
  // n8n checks, when publishing, that a sub-workflow an enabled Execute Workflow
  // node calls by fixed ID from the database is published. It counts any source
  // but a non-empty string other than "database" as the database.
  const source = isRecord(n.parameters) ? n.parameters.source : undefined;
  const blocks = n.type === EXECUTE_WORKFLOW && !n.disabled && !(typeof source === 'string' && source !== '' && source !== 'database');
  const out = Object.fromEntries(Object.entries(n).map(([k, x]) => {
    const p = childPath(path, k);
    if (FIXED_NODE_KEYS.has(k)) return [k, kept(x, p, w)];
    // The n8n API node keeps its IDs; its name is ordinary text like any other
    // node's, because what names the node elsewhere is.
    if (n.type === N8N_API_NODE && k !== 'name') {
      w.regions.set(p, 'other-n8n');
      return [k, structuredClone(x)];
    }
    if (k === 'parameters' && isRecord(x)) return [k, walkParams(n.type, x, { path: p, node: name, blocks }, w)];
    return [k, walk(x, p, name, w)];
  }));
  if (name !== undefined && out.name !== name) w.renamed.set(name, out.name as string);
  return out;
}

function walkParams(type: unknown, params: Record<string, unknown>, at: Site, w: Walk): Record<string, unknown> {
  // These nodes can also run a workflow given as JSON, a file or a URL, and
  // then ignore workflowId. Any other source, an expression included, may
  // name a workflow by ID.
  const special: Record<string, Handler> = {};
  if (WORKFLOW_ID_NODES.has(type as string) && !OTHER_SOURCES.has(params.source)) special.workflowId = (x, p) => idField(x, p, w);
  if (DATA_TABLE_NODES.has(type as string)) special.dataTableId = (x, p) => tableField(x, p, w);
  // n8n checks no inline agent when publishing.
  if (AGENT_NODES.has(type as string)) special.inlineAgent = (x, p) => inlineAgent(x, { ...p, blocks: false }, w);
  return walkRecord(params, at, w, special);
}

// parameters.inlineAgent: { config: <agent>, skills? }, as an object or as JSON
// text (n8n parses text that is not an expression). JSON text is written again
// only where something in it changed, so unchanged text keeps its layout.
function inlineAgent(x: unknown, at: Site, w: Walk): unknown {
  const parsed = typeof x === 'string' && !x.startsWith('=') ? parseJson(x) : x;
  if (!isRecord(parsed)) return walk(x, at.path, at.node, w);
  if (parsed === x) return agentPayload(parsed, at, w);
  w.regions.set(at.path, 'json');
  const out = JSON.stringify(agentPayload(parsed, at, w));
  return out === JSON.stringify(parsed) ? x : out;
}

const parseJson = (s: string): unknown => {
  try { return JSON.parse(s); } catch { return undefined; }
};

// The agent calls workflows from config.tools[]: workflow tools
// ({ type: 'workflow', workflowId }) and node tools ({ type: 'node', node:
// { nodeType, nodeParameters, credentials } }). n8n's inline agent schema is
// strict and holds nothing else that names a workflow.
function agentPayload(payload: Record<string, unknown>, at: Site, w: Walk): Record<string, unknown> {
  const other = (x: unknown, p: Site): unknown => walk(x, p.path, p.node, w);
  const record = (special: Record<string, Handler>): Handler => (x, p) => (isRecord(x) ? walkRecord(x, p, w, special) : other(x, p));
  const list = (item: Handler): Handler => (x, p) => (Array.isArray(x) ? x.map((y, i) => item(y, { ...p, path: `${p.path}[${i}]` })) : other(x, p));
  const nodeTool: Handler = (x, p) => {
    if (!isRecord(x)) return other(x, p);
    if (x.nodeType === N8N_API_NODE) {
      w.regions.set(p.path, 'other-n8n');
      return structuredClone(x);
    }
    return walkRecord(x, p, w, {
      nodeParameters: (y, q) => (isRecord(y) ? walkParams(x.nodeType, y, q, w) : other(y, q)),
      credentials: (y, q) => kept(y, q.path, w),
    });
  };
  const tool: Handler = (x, p) => {
    if (isRecord(x) && x.type === 'workflow') return walkRecord(x, p, w, { workflowId: (y, q) => idField(y, q, w) });
    if (isRecord(x) && x.type === 'node') return walkRecord(x, p, w, { node: nodeTool });
    return other(x, p);
  };
  return walkRecord(payload, at, w, { config: record({ tools: list(tool) }) });
}

// connections: { [source node name]: { [type]: [[{ node: target name, type, index }]] } }
function renameConnections(c: unknown, renamed: Map<string, string>): unknown {
  if (!isRecord(c)) return structuredClone(c);
  const targets = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(targets);
    if (!isRecord(x)) return x;
    return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, k === 'node' && typeof y === 'string' ? renamed.get(y) ?? y : targets(y)]));
  };
  return renameKeys(Object.fromEntries(Object.entries(c).map(([k, x]) => [k, targets(x)])), renamed, '');
}

// Keys that are a node's name after `prefix` follow the node.
const renameKeys = (o: Record<string, unknown>, renamed: Map<string, string>, prefix: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).map(([k, x]) => {
    const to = k.startsWith(prefix) ? renamed.get(k.slice(prefix.length)) : undefined;
    return [to === undefined ? k : prefix + to, x];
  }));

function walkSettings(s: Record<string, unknown>, path: string, w: Walk): Record<string, unknown> {
  return walkRecord(s, { path, blocks: false }, w, {
    errorWorkflow: (x, at) => (x === NO_ERROR_WORKFLOW ? x : idField(x, at, w)),
    callerIds: (x, at) => (isIdValue(x) ? keep(x, idList(x, at, w)) : walk(x, at.path, undefined, w)),
  });
}

// A string or a resource locator { __rl, mode, value, cachedResultName, cachedResultUrl }.
function idField(x: unknown, at: Site, w: Walk): unknown {
  const direct = fixedId(x, at, w);
  if (direct) return direct.value;
  if (!isRecord(x)) return walk(x, at.path, at.node, w);
  const r = fixedId(x.value, { ...at, path: childPath(at.path, 'value') }, w);
  return Object.fromEntries(Object.entries(x).flatMap(([k, y]) => {
    if (k === 'value' && r) return [[k, r.value]];
    // The cache echoes the value, and may show another environment's workflow:
    // dropped there. With a fixed ID it is no reference of its own, so it stays
    // as written; with an expression it is ordinary text.
    if (k === 'cachedResultName' || k === 'cachedResultUrl') {
      if (r ? r.dropCache : w.v.dropsCaches) return [];
      if (r) return [[k, y]];
    }
    return [[k, walk(y, childPath(at.path, k), at.node, w)]];
  }));
}

// The locator of a data table: { mode: 'list' | 'id' | 'name', value, cached… }. A name
// and an expression are ordinary text. Workflow references leave the field alone.
function tableField(x: unknown, at: Site, w: Walk): unknown {
  if (!isRecord(x) || x.mode === 'name' || typeof x.value !== 'string') return walk(x, at.path, at.node, w);
  // "=ID", an expression whose value is that ID, holds a token as "={{n8c:dataTable:…}}".
  const constant = x.value.startsWith('={{n8c:') ? x.value.slice(1) : constantId(x.value);
  if (constant === undefined && !isIdValue(x.value)) return walk(x, at.path, at.node, w);
  if (!w.v.table) return structuredClone(x);
  const r = w.v.table(constant ?? x.value, { ...at, path: childPath(at.path, 'value') });
  const { cachedResultName: _name, cachedResultUrl: _url, ...bare } = x;
  return { ...(r.dropCache ? bare : structuredClone(x)), value: `${constant === undefined ? '' : '='}${r.value}` };
}

// An ID field's value mapped, or undefined when it names no fixed workflow.
function fixedId(x: unknown, at: Site, w: Walk): { value: unknown; dropCache: boolean } | undefined {
  if (isIdValue(x)) {
    const r = w.v.id(x, at);
    return { value: keep(x, r.value), dropCache: r.dropCache };
  }
  // "=ID" is an expression whose value is that ID. n8n does not check an
  // expression when publishing.
  const id = constantId(x);
  if (id === undefined) return undefined;
  const r = w.v.id(id, { ...at, blocks: false });
  return { value: `=${r.value}`, dropCache: r.dropCache };
}

const constantId = (v: unknown): string | undefined =>
  (typeof v === 'string' && v.length > 1 && v.startsWith('=') && !v.includes('{{') ? v.slice(1) : undefined);

// callerIds: "id1, id2,id3" (or one numeric ID). Each entry is an ID field;
// the spacing around it stays.
function idList(list: string | number, at: Site, w: Walk): string {
  return String(list).split(',').flatMap((entry) => {
    const [, lead, core, trail] = /^(\s*)(.*?)(\s*)$/s.exec(entry)!;
    if (core === '') return [entry];
    const r = w.v.id(typeof list === 'number' ? list : core, { ...at, caller: true });
    return r.drop ? [] : [lead + r.value + trail];
  }).join(',');
}

// An unchanged value keeps its original type (a numeric ID stays a number).
const keep = (original: unknown, next: string): unknown => (next === String(original) ? original : next);

// After the walk: every key and string of the body as written, with where it
// sits, skipping "kept" parts. `other`: inside the n8n API node.
function eachString(x: unknown, path: string, node: string | undefined, other: boolean, w: Walk, f: (s: string, at: Spot, other: boolean) => void): void {
  const region = w.regions.get(path);
  if (region === 'kept') return;
  const inOther = other || region === 'other-n8n';
  const name = w.names.get(path) ?? node;
  // The walk wrote "json" text from parsed JSON, so it parses.
  const value = region === 'json' ? JSON.parse(x as string) : x;
  if (typeof value === 'string') f(value, spot(path, name), inOther);
  else if (Array.isArray(value)) value.forEach((y, i) => eachString(y, `${path}[${i}]`, name, inOther, w, f));
  else if (isRecord(value)) {
    for (const [k, y] of Object.entries(value)) {
      const p = childPath(path, k);
      f(k, spot(p, name), inOther);
      eachString(y, p, name, inOther, w, f);
    }
  }
}

// Nodes the walk renamed to a name another node has too: n8n would mix up
// their connections.
function clashes(out: unknown, w: Walk): { at: Spot; name: string }[] {
  if (!isRecord(out) || !Array.isArray(out.nodes)) return [];
  const names = out.nodes.map((n) => (isRecord(n) && typeof n.name === 'string' ? n.name : undefined));
  return names.flatMap((name, i) => {
    const before = w.names.get(`nodes[${i}]`);
    return name !== undefined && name !== before && names.indexOf(name) !== names.lastIndexOf(name)
      ? [{ at: spot(`nodes[${i}].name`, before), name }] : [];
  });
}

const spot = (path: string, node: string | undefined): Spot => (node === undefined ? { path } : { path, node });
