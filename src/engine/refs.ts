// Workflow references across environments. A file names another workflow by the
// token {{n8c:workflow:<localId>}} (or, as pulled from the default environment,
// by that environment's raw n8n ID). Each environment has its own n8n IDs, so a
// reference is rewritten to this environment's ID right before comparing or
// pushing. The failure this module exists to prevent is one environment's
// workflow ID reaching another: whatever it cannot map is reported, never
// guessed.
//
// Pure: no files, no network, no store. The caller supplies the lookups.

export interface RefProblem { path: string; node?: string; kind: 'malformed-token' | 'unknown-workflow' | 'unlisted-id'; ref: string; }
export interface RefUse { localId: string; path: string; node?: string; blocksPublish: boolean; }
export interface RefOptions {
  isDefaultEnv: boolean;
  idOf(localId: string): string | undefined;   // this environment's n8n ID, if the workflow exists there
  willExist(localId: string): boolean;         // in the files for this environment, so this plan creates it
  listedIds: Readonly<Record<string, string>>; // n8c/workflow-ids.json: default environment's n8n ID -> localId
}

const EXECUTE_WORKFLOW = 'n8n-nodes-base.executeWorkflow';
// Nodes whose parameters.workflowId names a workflow of the same n8n.
const WORKFLOW_ID_NODES = new Set([EXECUTE_WORKFLOW, '@n8n/n8n-nodes-langchain.toolWorkflow', '@n8n/n8n-nodes-langchain.retrieverWorkflow']);
// The n8n API node (and its AI tool form) talks to whichever n8n its credential
// points to, so an ID in it may belong to another instance entirely: never
// rewrite it.
const N8N_API_NODES = new Set(['n8n-nodes-base.n8n', 'n8n-nodes-base.n8nTool']);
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

// Where a value sits: its path, its node's name, and whether n8n checks this
// reference when publishing.
interface Site { path: string; node?: string; blocks: boolean; }

// What to do with the two kinds of string in a body.
interface Visitor {
  // An ID field's value (not an expression, not empty). dropCache: a locator
  // holding the value loses cachedResultName and cachedResultUrl.
  id(value: string, at: Site): { value: string; dropCache: boolean };
  text(value: string, at: Site): string;
}

export function resolveRefs<T>(body: T, opts: RefOptions): { body: T; uses: RefUse[]; pending: string[]; problems: RefProblem[] } {
  const uses: RefUse[] = [];
  const pending = new Set<string>();
  const problems: RefProblem[] = [];
  const isDefault = opts.isDefaultEnv;

  const use = (localId: string, at: Site): void => {
    uses.push(at.node === undefined
      ? { localId, path: at.path, blocksPublish: at.blocks }
      : { localId, path: at.path, node: at.node, blocksPublish: at.blocks });
  };
  const problem = (kind: RefProblem['kind'], ref: string, at: Site): void => {
    problems.push(at.node === undefined ? { path: at.path, kind, ref } : { path: at.path, node: at.node, kind, ref });
  };
  // A reference to a known localId, in any environment. What cannot be mapped
  // to this environment's ID is written as a token, so no foreign ID survives.
  const resolve = (localId: string, written: string, at: Site): string => {
    use(localId, at);
    const id = opts.idOf(localId);
    if (typeof id === 'string') return id;
    if (opts.willExist(localId)) pending.add(localId);
    else problem('unknown-workflow', written, at);
    return tokenOf(localId);
  };
  const listed = (raw: string): string | undefined => (Object.hasOwn(opts.listedIds, raw) ? opts.listedIds[raw] : undefined);
  // Longest first, so an ID that starts another listed ID cannot cut it short.
  const textIds = Object.keys(opts.listedIds).filter((id) => id.length >= MIN_TEXT_ID).sort((a, b) => b.length - a.length);
  const textRe = textPattern(textIds.length ? `${WORD_EDGE_BEFORE}(?:${textIds.map(escapeRegExp).join('|')})${WORD_EDGE_AFTER}` : undefined);

  const visitor: Visitor = {
    id(value, at) {
      const dropCache = !isDefault;
      if (TOKEN_START.test(value)) {
        const m = EXACT_TOKEN.exec(value);
        if (!m) { problem('malformed-token', value, at); return { value, dropCache }; }
        return { value: resolve(m[1], value, at), dropCache };
      }
      const localId = listed(value);
      if (localId !== undefined) {
        // The default environment sends its raw IDs exactly as written.
        if (isDefault) { use(localId, at); return { value, dropCache }; }
        return { value: resolve(localId, value, at), dropCache };
      }
      if (typeof opts.idOf(value) === 'string' || opts.willExist(value)) return { value: resolve(value, value, at), dropCache };
      if (!isDefault) problem('unlisted-id', value, at);
      return { value, dropCache };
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
  };

  const out = walkBody(body, visitor);
  return { body: out, uses, pending: [...pending].sort(), problems };
}

// The opposite direction, for a body pulled from n8n: every raw ID that
// localIdOf knows becomes a token, wherever resolveRefs would look for one.
// A converted locator drops its cached fields, which would show this
// environment's ID and name in the files.
export function toTokens<T>(body: T, localIdOf: (n8nId: string) => string | undefined): T {
  const tokenFor = (raw: string): string | undefined => {
    const localId = localIdOf(raw);
    // A folder name with spaces or braces cannot be read back from a token.
    return typeof localId === 'string' && TOKENABLE.test(localId) ? tokenOf(localId) : undefined;
  };
  const textRe = textPattern(ANY_TEXT_ID);
  return walkBody(body, {
    id(value) {
      const token = TOKEN_START.test(value) ? undefined : tokenFor(value);
      return token === undefined ? { value, dropCache: false } : { value: token, dropCache: true };
    },
    text: (value) => scanText(value, textRe, {
      token: (_localId, written) => written,
      malformed: () => {},
      word: (raw) => tokenFor(raw) ?? raw,
    }),
  });
}

const TOKENABLE = /^[^\s{}]+$/;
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
// Never called for a top-level key: walkBody names those itself.
const childPath = (path: string, key: string): string =>
  IDENT.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;

// A string that may hold an ID: an expression (=…) is ordinary text, and an
// empty field references nothing. Old exports can hold numeric IDs.
const isIdValue = (v: unknown): v is string | number =>
  (typeof v === 'string' && v !== '' && !v.startsWith('=')) || (typeof v === 'number' && Number.isFinite(v));

function walkBody<T>(body: T, v: Visitor): T {
  if (!isRecord(body)) return walk(body, '', undefined, v) as T;
  // Nodes first: a node name is ordinary text, and where it changes, the
  // connections and pin data that name the node change with it (expressions
  // naming it are ordinary text, so they change the same way).
  const renamed = new Map<string, string>();
  const nodes = Array.isArray(body.nodes) ? body.nodes.map((n, i) => walkNode(n, `nodes[${i}]`, v, renamed)) : undefined;
  // fromEntries, here and below, defines own keys: a "__proto__" key stays a key
  // (assigning out[k] would set the prototype instead).
  return Object.fromEntries(Object.entries(body).map(([k, x]) => {
    if (k === 'meta') return [k, structuredClone(x)];
    if (k === 'nodes' && nodes) return [k, nodes];
    if (k === 'connections') return [k, renameConnections(x, renamed)];
    if (k === 'settings' && isRecord(x)) return [k, walkSettings(x, v)];
    if (k === 'pinData' && isRecord(x)) return [k, renameKeys(walk(x, k, undefined, v) as Record<string, unknown>, renamed)];
    return [k, walk(x, k, undefined, v)];
  })) as T;
}

// Ordinary values: every string is text.
function walk(value: unknown, path: string, node: string | undefined, v: Visitor): unknown {
  if (typeof value === 'string') return v.text(value, { path, node, blocks: false });
  if (Array.isArray(value)) return value.map((x, i) => walk(x, `${path}[${i}]`, node, v));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, walk(x, childPath(path, k), node, v)]));
  return value;
}

// Uses and problems name the node as the files do, even when its name changes.
function walkNode(n: unknown, path: string, v: Visitor, renamed: Map<string, string>): unknown {
  if (!isRecord(n) || N8N_API_NODES.has(n.type as string)) return structuredClone(n);
  const name = typeof n.name === 'string' ? n.name : undefined;
  const type = n.type as string;
  const params = isRecord(n.parameters) ? n.parameters : undefined;
  // Execute Workflow can also run a workflow given as JSON, a file or a URL;
  // only "database" (the default) names a workflow by ID.
  const hasIdField = params !== undefined && WORKFLOW_ID_NODES.has(type)
    && (type !== EXECUTE_WORKFLOW || params.source === undefined || params.source === 'database');
  // n8n checks, when publishing, that a sub-workflow an enabled Execute Workflow
  // node calls by fixed ID is published.
  const blocks = type === EXECUTE_WORKFLOW && n.disabled !== true;
  const out = Object.fromEntries(Object.entries(n).map(([k, x]) => {
    const p = childPath(path, k);
    if (FIXED_NODE_KEYS.has(k)) return [k, structuredClone(x)];
    if (k === 'parameters' && hasIdField) {
      return [k, Object.fromEntries(Object.entries(params!).map(([pk, px]) => {
        const pp = childPath(p, pk);
        return [pk, pk === 'workflowId' ? idField(px, { path: pp, node: name, blocks }, v) : walk(px, pp, name, v)];
      }))];
    }
    return [k, walk(x, p, name, v)];
  }));
  if (name !== undefined && out.name !== name) renamed.set(name, out.name as string);
  return out;
}

// connections: { [source node name]: { [type]: [[{ node: target name, type, index }]] } }
function renameConnections(c: unknown, renamed: Map<string, string>): unknown {
  if (!isRecord(c)) return structuredClone(c);
  const targets = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(targets);
    if (!isRecord(x)) return x;
    return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, k === 'node' && typeof y === 'string' ? renamed.get(y) ?? y : targets(y)]));
  };
  return renameKeys(Object.fromEntries(Object.entries(c).map(([k, x]) => [k, targets(x)])), renamed);
}

const renameKeys = (o: Record<string, unknown>, renamed: Map<string, string>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).map(([k, x]) => [renamed.get(k) ?? k, x]));

function walkSettings(s: Record<string, unknown>, v: Visitor): Record<string, unknown> {
  return Object.fromEntries(Object.entries(s).map(([k, x]) => {
    const at: Site = { path: childPath('settings', k), blocks: false };
    if (k === 'errorWorkflow' && x !== NO_ERROR_WORKFLOW) return [k, idField(x, at, v)];
    if (k === 'callerIds' && isIdValue(x)) return [k, keep(x, idList(String(x), at, v))];
    return [k, walk(x, at.path, undefined, v)];
  }));
}

// A string or a resource locator { __rl, mode, value, cachedResultName, cachedResultUrl }.
function idField(x: unknown, at: Site, v: Visitor): unknown {
  if (isIdValue(x)) return keep(x, v.id(String(x), at).value);
  if (isRecord(x) && isIdValue(x.value)) {
    const r = v.id(String(x.value), { ...at, path: childPath(at.path, 'value') });
    return Object.fromEntries(Object.entries(x).flatMap(([k, y]) => {
      if (k === 'value') return [[k, keep(y, r.value)]];
      // The cache only echoes the value, so it is not a reference of its own:
      // kept as written, or dropped where it would show another environment.
      if (k === 'cachedResultName' || k === 'cachedResultUrl') return r.dropCache ? [] : [[k, y]];
      return [[k, walk(y, childPath(at.path, k), at.node, v)]];
    }));
  }
  return walk(x, at.path, at.node, v);
}

// callerIds: "id1, id2,id3". Each entry is an ID field; the spacing around it stays.
function idList(list: string, at: Site, v: Visitor): string {
  return list.split(',').map((entry) => {
    const [, lead, core, trail] = /^(\s*)(.*?)(\s*)$/s.exec(entry)!;
    return core === '' ? entry : lead + v.id(core, at).value + trail;
  }).join(',');
}

// An unchanged value keeps its original type (a numeric ID stays a number).
const keep = (original: unknown, next: string): unknown => (next === String(original) ? original : next);
