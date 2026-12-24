import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { codeOnly } from './build/code-only.ts';
import { WRITABLE_SETTINGS } from './layout.ts';
import type { Vars, FileContext } from './vars.ts';

// The per-environment overlay: n8c.overlay.<env>.ts next to n8c.config.json holds
// everything that differs in one environment, so the shared files stay the same
// for every environment. Its default export is evaluated with { env, vars } like
// any other file, then applied to each body after its src/<unit> code is put in.

export interface EnvOverlay {
  exclude?: string[];
  active?: Record<string, boolean>;
  settings?: Record<string, unknown>;
  replace?: Record<string, string>;
  forbid?: string[];
  credentials?: Record<string, { name?: string; data?: Record<string, unknown> }>;
  // workflow localId → node name → patch. A patch's credentials map a credential
  // type to a credential localId, or to null to remove the node's binding for that type.
  nodes?: Record<string, Record<string, { parameters?: Record<string, unknown>; credentials?: Record<string, string | null> }>>;
  // workflow localId → trigger node name → who may call it. With the key, every
  // enabled webhook, form, chat or MCP trigger this environment deploys is listed:
  // see checkTriggers.
  triggers?: Record<string, Record<string, TriggerRule>>;
}
export type TriggerRule = 'signIn' | 'inactive' | 'open';

const KEYS = ['exclude', 'active', 'settings', 'replace', 'forbid', 'credentials', 'nodes', 'triggers'];
const RULES: readonly TriggerRule[] = ['signIn', 'inactive', 'open'];
const CREDENTIAL_KEYS = ['name', 'data'];
const NODE_KEYS = ['parameters', 'credentials'];

function fileName(env: string): string {
  if (/[/\\]|\.\./.test(env)) {
    throw new Error(`environment name ${JSON.stringify(env)} holds "/", "\\" or "..", which could put its overlay file outside the project — use a plain name such as prod`);
  }
  return `n8c.overlay.${env}.ts`;
}

export function overlayPath(cwd: string, env: string): string {
  return join(cwd, fileName(env));
}

let importSeq = 0;
// A file URL, not a path: import() rejects a bare Windows path ("C:\…"), and a
// query on one would not parse. The query busts the module cache, so a long-lived
// n8c (the MCP server) sees an edited overlay; the counter keeps two reads in the
// same millisecond apart. `windows` exists for the test; callers leave it out.
export function importUrl(file: string, opts?: { windows?: boolean }): string {
  return `${pathToFileURL(file, opts).href}?t=${Date.now()}-${++importSeq}`;
}

// Extensions a misnamed overlay may have; n8c reads only .ts.
const EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.tsx', '.jsx', '.json'];

// Whether the environment has an overlay file. Decided by the folder's listing,
// not by opening the name: macOS would open N8C.overlay.prod.ts for
// n8c.overlay.prod.ts, Linux would not. A file that is almost the overlay — another
// extension, other case — or a broken link would be ignored, and the shared files'
// values, another environment's, deployed instead: each is an error.
function present(cwd: string, env: string): boolean {
  const name = fileName(env);
  let entries: string[];
  try {
    entries = readdirSync(cwd);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
  if (entries.includes(name)) {
    if (!existsSync(join(cwd, name))) throw new Error(`${name}: is a link to a file that does not exist, so the overlay would be ignored — fix the link, or remove it`);
    return true;
  }
  const stem = `n8c.overlay.${env}`.toLowerCase();
  const near = entries.filter((e) => EXTENSIONS.some((ext) => e.toLowerCase() === stem + ext)).sort()[0];
  if (near) throw new Error(`${near}: n8c reads the overlay for ${env} only from ${name}, so this file would be ignored — rename it`);
  return false;
}

const require = createRequire(import.meta.url);

// The file's module, imported afresh, and whether it has a default export. Node
// loads a file with no import or export as CommonJS, whose default reads as its
// module.exports ({}): text that only looks like an export (a key named export,
// a comment Node does not end) would pass a look at the text. Node's require
// cache holds such a file, and only such a file; the entry is dropped, so an
// edited file is read again.
async function importFresh(file: string): Promise<{ ns: Record<string, unknown>; exportsDefault: boolean }> {
  const real = realpathSync(file);
  try {
    const ns = await import(importUrl(file));
    const commonjs = require.cache[real];
    return { ns, exportsDefault: Object.hasOwn(ns, 'default') && !(commonjs && commonjs.exports === ns.default) };
  } finally {
    delete require.cache[real];
  }
}

// Each loaded overlay's file name, for messages, its text, and the values its
// variables gave: a key or a localId can be made from one
// (`replace: { [vars.require('OLD_KEY')]: … }`), and no message may print it.
interface Origin { file: string; values: string[]; source: string; }
const origins = new WeakMap<object, Origin>();
function origin(overlay: object): Origin {
  return origins.get(overlay) ?? { file: 'overlay', values: [], source: '' };
}
// Overlays whose shape has been checked, so applyOverlay and checkOverlay check each once.
const checked = new WeakSet<object>();

// The overlay for ctx.env, or undefined when that environment has no overlay file.
// Like apply.ts, the default export may be a value, a function or an async function.
export async function loadOverlay(cwd: string, ctx: FileContext): Promise<EnvOverlay | undefined> {
  const file = overlayPath(cwd, ctx.env);
  if (!present(cwd, ctx.env)) return undefined;
  const name = basename(file);
  let mod: Awaited<ReturnType<typeof importFresh>>;
  try {
    mod = await importFresh(file);
  } catch (e) {
    throw evaluationError(name, file, e, []);
  }
  const source = readFileSync(file, 'utf8');
  if (!mod.exportsDefault) {
    // An empty or comment-only file is an overlay that changes nothing yet.
    if (!codeOnly(source).trim()) return {};
    throw new Error(`${name}: has no \`export default\`, so it would change nothing — export the overlay object, or a function that returns one`);
  }
  const seen: Read[] = [];
  const NONE = Symbol('none');
  let varsError: unknown = NONE; // the error Vars itself threw: it names a variable, it holds no value
  const read = <T>(name: string, get: () => T): T => {
    let v: T;
    try { v = get(); } catch (e) { varsError = e; throw e; }
    if (typeof v === 'string' && v !== '') seen.push({ name, value: v });
    return v;
  };
  const vars: Vars = { require: (n) => read(n, () => ctx.vars.require(n)), optional: (n) => read(n, () => ctx.vars.optional(n)) };
  let value: unknown;
  try {
    const def = mod.ns.default;
    value = await (typeof def === 'function' ? def({ env: ctx.env, vars }) : def);
  } catch (e) {
    throw evaluationError(name, file, e, e === varsError ? [] : seen);
  }
  const values = seen.map((r) => r.value);
  const overlay = checkShape(value, name, hider(values, source));
  origins.set(overlay, { file: name, values, source });
  checked.add(overlay);
  return overlay;
}

// A variable the file read, and the value it gave.
interface Read { name: string; value: string; }

// The line of the overlay file an error points at: the first place in its stack
// that is in the file, which is also how Node gives a syntax error (path:line).
// Node names the file by its real path, which a link or macOS's /private/var changes.
function lineOf(e: unknown, file: string): number | undefined {
  const real = realpathSync(file);
  const places = [file, real, pathToFileURL(file).href, pathToFileURL(real).href];
  const stack = e instanceof Error ? String(e.stack) : '';
  for (const line of stack.split('\n')) {
    for (const place of places) {
      const i = line.indexOf(place);
      const m = i < 0 ? null : /^(?:\?[^:\s)]*)?:(\d+)/.exec(line.slice(i + place.length));
      if (m) return Number(m[1]);
    }
  }
  return undefined;
}

function list(names: string[], conjunction = 'and'): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} ${conjunction} ${names.at(-1)}` : names[0];
}

// What the file threw, named by the file and the line. Its message is left out
// when it holds part of a variable's value (JSON.parse(vars.require('SA')) quotes
// the text it could not parse), and the original error, which would carry it, is
// never attached. A short or common value (1, true, prod) hides an error that has
// nothing to do with it, so the type, the line and the variable are still given.
function evaluationError(name: string, file: string, e: unknown, seen: readonly Read[]): Error {
  const line = lineOf(e, file);
  const where = line === undefined ? name : `${name}:${line}`;
  const message = e instanceof Error ? e.message : String(e);
  const held = [...new Set(seen.filter((r) => leaks(message, [r.value])).map((r) => r.name))];
  if (!held.length) return new Error(`${where}: ${message}`);
  const kind = e instanceof Error ? e.name : typeof e;
  return new Error(`${where}: evaluating it failed (${kind}); the message is not shown, because it holds the value of ${list(held)}`);
}

// ---- shape -------------------------------------------------------------------

type Seg = string | number;

const UNDEFINED = 'is undefined — usually a variable that is not set; give it a value, or null to remove a key';

function isPlainObject(v: unknown): v is Record<string, any> {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

// What an object that is not plain is: its class, when it has one other than Object.
function instance(v: object): string {
  const name: unknown = (v as any).constructor?.name;
  return name && name !== 'Object' ? `an instance of ${name}` : 'an object that is not plain';
}

// What a value is, for an error message. Never the value itself: it may come
// from a variable, and variables hold secrets.
function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'an array';
  if (isPlainObject(v)) return 'an object';
  return typeof v === 'object' ? instance(v) : typeof v;
}

// A readable path: settings.callerPolicy, nodes["wf-1"]["Call API"].parameters.url, exclude[1].
// A key `hide` picks shows as [<key>].
function at(path: Seg[], hide: (key: string) => boolean): string {
  return path.map((s, i) => typeof s === 'number' ? `[${s}]`
    : hide(s) ? '[<key>]'
    : /^[A-Za-z_$][\w$]*$/.test(s) ? (i ? '.' : '') + s
    : `[${JSON.stringify(s)}]`).join('');
}

// Picks the keys, localIds and types that may be made from a variable's value:
// holding part of one, as leaks() reads it, and not standing in the overlay
// file's own text. One that stands there the owner typed, so it is shown even
// when it shares a few characters with a value (https://, mongodb://, prod).
const MIN_SECRET = 6;
function hider(values: readonly string[], source: string): (key: string) => boolean {
  return (key) => leaks(key, values) && !source.includes(key);
}

// Whether text holds part of a variable's value: any MIN_SECRET characters of it
// in a row, or all of a shorter one. An error may quote only a window of its input.
function leaks(text: string, values: readonly string[]): boolean {
  return values.some((v) => {
    const n = Math.min(MIN_SECRET, v.length);
    for (let i = 0; i + n <= v.length; i++) if (text.includes(v.slice(i, i + n))) return true;
    return false;
  });
}

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

function nearest(name: string, candidates: readonly string[]): string | undefined {
  let best = candidates[0];
  for (const c of candidates) if (distance(name, c) < distance(name, best)) best = c;
  return best;
}

// The first value JSON cannot carry, by path: JSON would drop it, change it or
// throw, so what is sent would not be what was written. That is undefined (a
// sparse array's hole too) and a key "undefined", both what a variable that is
// not set makes (`{ [vars.optional('X')]: … }`); a function; a promise, from a
// forgotten await; a symbol, a bigint, NaN or Infinity; and an object that is not
// plain, such as a URL, a Date or a Map.
function findBad(v: unknown, path: Seg[]): { path: Seg[]; problem: string } | undefined {
  const bad = (problem: string) => ({ path, problem });
  if (v === undefined) return bad(UNDEFINED);
  if (typeof v === 'function') return bad('is a function, which JSON cannot carry — call it, or give its value');
  if (typeof v === 'symbol') return bad('is a symbol, which JSON cannot carry — give a string');
  if (typeof v === 'bigint') return bad('is a bigint, which JSON cannot carry — give a number or a string');
  if (typeof v === 'number' && !Number.isFinite(v)) return bad('is NaN or Infinity, which JSON sends as null — give a finite number, or null to remove the key');
  if (v === null || typeof v !== 'object') return undefined;
  if (typeof (v as any).then === 'function') return bad('is a promise — an `await` is probably missing');
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const found = findBad(v[i], [...path, i]);
      if (found) return found;
    }
    return undefined;
  }
  if (!isPlainObject(v)) {
    return bad(`is ${instance(v)}, which JSON would not send as it is — give a string or a plain object (String(value) for a URL, value.toISOString() for a Date)`);
  }
  if (Object.hasOwn(v, 'undefined')) return bad('has a key "undefined" — usually a variable that is not set; give it a value');
  for (const [k, x] of Object.entries(v)) {
    const found = findBad(x, [...path, k]);
    if (found) return found;
  }
  return undefined;
}

// Check the default export against EnvOverlay. A typo here would otherwise do
// nothing, and the shared files' value — another environment's — would be sent.
function checkShape(value: unknown, file: string, hide: (key: string) => boolean): EnvOverlay {
  const fail = (msg: string): never => { throw new Error(`${file}: ${msg}`); };
  const where = (path: Seg[]): string => at(path, hide);
  const q = (s: string): string => hide(s) ? '<hidden>' : `"${s}"`;
  const object = (v: unknown, path: Seg[]): Record<string, any> =>
    isPlainObject(v) ? v : fail(`${where(path)} must be an object, got ${typeOf(v)}`);
  const string = (v: unknown, path: Seg[], what = 'a string'): void => {
    if (typeof v !== 'string') fail(`${where(path)} must be ${what}, got ${typeOf(v)}`);
  };
  const known = (o: Record<string, any>, path: Seg[], keys: readonly string[]): void => {
    for (const k of Object.keys(o)) {
      if (!keys.includes(k)) fail(`${path.length ? where(path) + ': ' : ''}unknown key ${q(k)} — did you mean "${nearest(k, keys)}"?`);
    }
  };
  const strings = (v: unknown, path: Seg[], what: string, empty: string | null): void => {
    if (!Array.isArray(v)) fail(`${where(path)} must be ${what}, got ${typeOf(v)}`);
    (v as unknown[]).forEach((s, i) => {
      string(s, [...path, i]);
      if (empty && s === '') fail(`${where([...path, i])} is empty — ${empty}`);
    });
  };

  if (!isPlainObject(value)) fail(`the default export must be an object (or a function returning one), got ${typeOf(value)}`);
  const o = value as Record<string, any>;
  // Before the shape: `settings: vars.optional('X')` should read as the missing
  // variable it is, not as "settings must be an object".
  const found = findBad(o, []);
  if (found) fail(`${found.path.length ? where(found.path) : 'the overlay'} ${found.problem}`);
  known(o, [], KEYS);

  if ('exclude' in o) strings(o.exclude, ['exclude'], 'an array of localIds', null);
  if ('forbid' in o) strings(o.forbid, ['forbid'], 'an array of strings', 'it would match everything');
  if ('active' in o) {
    for (const [id, v] of Object.entries(object(o.active, ['active']))) {
      if (typeof v !== 'boolean') fail(`${where(['active', id])} must be true or false, got ${typeOf(v)}`);
    }
  }
  // n8c sends only the settings n8n accepts, so any other name would be dropped.
  if ('settings' in o) known(object(o.settings, ['settings']), ['settings'], WRITABLE_SETTINGS);
  if ('replace' in o) {
    for (const [from, to] of Object.entries(object(o.replace, ['replace']))) {
      if (from === '') fail('replace has an empty key — it would match between every two characters');
      string(to, ['replace', from]);
    }
  }
  if ('credentials' in o) {
    for (const [id, c] of Object.entries(object(o.credentials, ['credentials']))) {
      const path = ['credentials', id];
      known(object(c, path), path, CREDENTIAL_KEYS);
      if ('name' in c) string(c.name, [...path, 'name']);
      if ('data' in c) object(c.data, [...path, 'data']);
    }
  }
  if ('nodes' in o) {
    for (const [wf, byName] of Object.entries(object(o.nodes, ['nodes']))) {
      for (const [node, patch] of Object.entries(object(byName, ['nodes', wf]))) {
        const path = ['nodes', wf, node];
        known(object(patch, path), path, NODE_KEYS);
        if ('parameters' in patch) object(patch.parameters, [...path, 'parameters']);
        if ('credentials' in patch) {
          for (const [type, id] of Object.entries(object(patch.credentials, [...path, 'credentials']))) {
            if (id !== null) string(id, [...path, 'credentials', type], 'a credential localId (a string), or null to remove the binding');
          }
        }
      }
    }
  }
  if ('triggers' in o) {
    for (const [wf, byName] of Object.entries(object(o.triggers, ['triggers']))) {
      for (const [node, rule] of Object.entries(object(byName, ['triggers', wf]))) {
        if (RULES.includes(rule)) continue;
        const after = typeof rule !== 'string' ? `, got ${typeOf(rule)}` : hide(rule) ? '' : ` — did you mean "${nearest(rule, RULES)}"?`;
        fail(`${where(['triggers', wf, node])} must be "signIn", "inactive" or "open"${after}`);
      }
    }
  }
  return o as EnvOverlay;
}

// ---- apply ---------------------------------------------------------------------

// An overlay that did not come from loadOverlay gets the same check, once.
function valid(overlay: EnvOverlay): EnvOverlay {
  if (!checked.has(overlay)) {
    checkShape(overlay, 'overlay', hider([], ''));
    checked.add(overlay);
  }
  return overlay;
}

export function isExcluded(overlay: EnvOverlay | undefined, localId: string): boolean {
  return overlay?.exclude?.includes(localId) ?? false;
}

// An own property only: a localId such as "constructor" must not find Object's.
function own(o: unknown, key: string): any {
  return isPlainObject(o) && Object.hasOwn(o, key) ? o[key] : undefined;
}

// Set as data: plain assignment to "__proto__" (a key JSON.parse can make) would
// change the object's prototype instead.
function put(o: Record<string, any>, key: string, v: unknown): void {
  Object.defineProperty(o, key, { value: v, writable: true, enumerable: true, configurable: true });
}

// What JSON.stringify sends for a value: the result of its toJSON method, called
// once with the value's key, when it has one; a URL becomes its href, a Date its ISO text.
function sent(v: unknown, key: string): unknown {
  return v !== null && typeof v === 'object' && typeof (v as any).toJSON === 'function' ? (v as any).toJSON(key) : v;
}

// A deep copy. With `json`, each value is first turned into what would be sent,
// so replace and findForbidden see a URL's text and not an object.
function clone<T>(v: T, json = false, key = ''): T {
  const x: any = json ? sent(v, key) : v;
  if (Array.isArray(x)) return x.map((y, i) => clone(y, json, String(i))) as T;
  if (!isPlainObject(x)) return x;
  const out = Object.create(Object.getPrototypeOf(x));
  for (const [k, y] of Object.entries(x)) put(out, k, clone(y, json, k));
  return out;
}

// What a merge reports to: where a patch cannot go, and the keys it adds (null
// where added keys are not listed, or the key above them is already listed).
interface Merge { fail(path: Seg[], msg: string): never; added: Seg[][] | null; }

function a(v: unknown): string {
  const t = Array.isArray(v) ? 'array' : typeof v;
  return /^[aeiou]/.test(t) ? `an ${t}` : `a ${t}`;
}

// JSON Merge Patch (RFC 7396): objects merge deeply, anything else replaces, null
// removes. `target` is already a copy, so it is changed in place. No value is
// undefined: the overlay's shape has been checked. An object over anything but an
// object (or nothing) would drop what the shared file holds there, so it is an
// error: { value } over a workflow reference given as a string loses the string.
function mergePatch(target: unknown, patch: Record<string, unknown>, path: Seg[], m: Merge): Record<string, any> {
  if (target !== undefined && target !== null && !isPlainObject(target)) {
    m.fail(path, `an object would replace ${a(target)} here and lose it — give ${a(target)}, or change the shared file`);
  }
  const out = isPlainObject(target) ? target : {};
  for (const [k, v] of Object.entries(patch)) {
    // A key the shared file lacks is listed, a null for one too: it removes
    // nothing, so it may be a typo.
    const had = Object.hasOwn(out, k);
    if (!had) m.added?.push([...path, k]);
    if (v === null) delete out[k];
    else put(out, k, isPlainObject(v) ? mergePatch(own(out, k), v, [...path, k], had ? m : { ...m, added: null }) : clone(v));
  }
  return out;
}

type NodePatch = { parameters?: Record<string, unknown>; credentials?: Record<string, string | null> };

function patchNodes(wf: Record<string, any>, localId: string, patches: Record<string, NodePatch> | undefined, m: Merge): void {
  if (!patches) return;
  const nodes: unknown[] = Array.isArray(wf.nodes) ? wf.nodes : [];
  for (const [name, patch] of Object.entries(patches)) {
    const hits = nodes.filter((n) => isPlainObject(n) && n.name === name) as Record<string, any>[];
    // A name that is missing or not unique patches nothing: checkOverlay reports
    // it, and a guessed node would get this environment's values in the wrong place.
    if (hits.length !== 1) continue;
    const [node] = hits;
    if (patch.parameters) {
      const path = ['nodes', localId, name, 'parameters'];
      const had = Object.hasOwn(node, 'parameters');
      if (!had) m.added?.push(path);
      put(node, 'parameters', mergePatch(node.parameters, patch.parameters, path, had ? m : { ...m, added: null }));
    }
    if (patch.credentials) {
      // null removes a binding: a node switched to another sign-in must not keep the
      // old one, which may point at another environment's credential.
      const creds = isPlainObject(node.credentials) ? node.credentials : {};
      const shared = Object.keys(creds);
      for (const [type, id] of Object.entries(patch.credentials)) {
        if (id === null) delete creds[type];
        else put(creds, type, { id });
      }
      // A binding for a new type beside a shared one the overlay left alone: the
      // node may go on using the shared one, another environment's credential.
      const kept = shared.some((t) => Object.hasOwn(creds, t) && !Object.hasOwn(patch.credentials!, t));
      for (const [type, id] of Object.entries(patch.credentials)) {
        if (kept && id !== null && !shared.includes(type)) m.added?.push(['nodes', localId, name, 'credentials', type]);
      }
      if (Object.keys(creds).length) put(node, 'credentials', creds);
      else delete node.credentials;
    }
  }
}

// Where replace walks: each role says what its keys hold, null for what replace
// leaves alone, '*' for any other key and for array items. Keys are never
// changed. Left alone: meta; a data table's columns, which nodes name too; ids and types, which n8n reads as names; a prompt's
// key and source; pinData, which is never sent; and a node's name, which is also
// a key in connections, so changing one without the other would cut the
// workflow's wires. Expressions that name a node ($('…')) are text and do change,
// so checkOverlay reports a replace key found in a node that text names.
const ROLES: Record<string, Record<string, string | null>> = {
  root: { meta: null, '*': 'value' },
  credential: { meta: null, type: null, '*': 'value' },
  prompt: { meta: null, key: null, source: null, '*': 'value' },
  table: { columns: null, '*': 'value' },
  workflow: { meta: null, connections: null, pinData: null, nodes: 'nodes', nodeGroups: 'groups', '*': 'value' },
  nodes: { '*': 'node' },
  node: { id: null, name: null, type: null, credentials: 'bindings', '*': 'value' },
  bindings: { '*': 'binding' },
  binding: { id: null, '*': 'value' },
  groups: { '*': 'group' },
  group: { nodeIds: null, '*': 'value' },
  value: { '*': 'value' },
};
const ROOT_ROLES: Record<string, string> = { workflows: 'workflow', credentials: 'credential', prompts: 'prompt', promptContents: 'prompt', dataTables: 'table' };

function child(role: string, key: string): string | null {
  const keys = ROLES[role];
  return Object.hasOwn(keys, key) ? keys[key] : keys['*'];
}

// Calls fn on each string replace reaches in a body of this kind, and puts back
// what it returns where that differs, so a body that is only read is never written.
function eachText(body: unknown, kind: string, fn: (s: string) => string): unknown {
  const walk = (v: unknown, role: string): unknown => {
    if (typeof v === 'string') return fn(v);
    if (Array.isArray(v)) {
      v.forEach((x, i) => {
        const y = walk(x, ROLES[role]['*']!);
        if (y !== x) v[i] = y;
      });
    } else if (isPlainObject(v)) {
      for (const [k, x] of Object.entries(v)) {
        const next = child(role, k);
        const y = next === null ? x : walk(x, next);
        if (y !== x) put(v, k, y);
      }
    }
    return v;
  };
  return walk(body, own(ROOT_ROLES, kind) ?? 'root');
}

// Longer keys first, and text one key put in is never searched by another: the
// string is kept as pieces, and only the pieces no key has replaced are searched.
function replaceText(s: string, keys: string[], replace: Record<string, string>, matched: Set<string>): string {
  let parts = [{ text: s, done: false }];
  for (const key of keys) {
    parts = parts.flatMap((p) => {
      if (p.done || !p.text.includes(key)) return [p];
      matched.add(key);
      return p.text.split(key).flatMap((t, i) => [
        ...(i ? [{ text: replace[key], done: true }] : []),
        ...(t ? [{ text: t, done: false }] : []),
      ]);
    });
  }
  return parts.map((p) => p.text).join('');
}

function replaceAll(body: unknown, kind: string, replace: Record<string, string>, matched: Set<string>): unknown {
  const keys = Object.keys(replace).sort((a, b) => b.length - a.length);
  return eachText(body, kind, (s) => replaceText(s, keys, replace, matched));
}

export interface Applied {
  body: unknown;
  replaced: string[]; // replace keys that matched in this body, in the overlay's order
  touched: boolean;   // the body that comes back differs from the one given
  added: string[];    // overlay paths the plan should show: see applyOverlay
}

// The body this environment gets: node patches, then settings, then active, then
// credentials, then replace, so replace also reaches what the others put in. The
// input is never changed. Listed in `added` for the plan, not refused: a node
// parameter the shared file lacks, which may be a typo or a default n8n leaves
// out; a null for one, which removes nothing; and a binding for a new type beside
// a shared binding the overlay left alone, which the node may go on using.
// A node patch whose name is missing or not unique is skipped here: run
// checkOverlay over the whole tree and stop on its problems.
export function applyOverlay(kind: string, localId: string, body: unknown, overlay: EnvOverlay | undefined): Applied {
  if (!overlay) return { body, replaced: [], touched: false, added: [] };
  valid(overlay);
  const { file, values, source } = origin(overlay);
  const hide = hider(values, source);
  const added: Seg[][] = [];
  const fail = (path: Seg[], msg: string): never => { throw new Error(`${file}: ${at(path, hide)}: ${msg}`); };
  // The body as JSON would send it, so a value with toJSON (a URL, a Date) is text
  // that replace can change; only with an overlay, so without one nothing changes.
  const before = clone(body, true);
  let out: any = clone(before);
  if (kind === 'workflows' && isPlainObject(out)) {
    patchNodes(out, localId, own(overlay.nodes, localId), { fail, added });
    if (overlay.settings) put(out, 'settings', mergePatch(own(out, 'settings'), overlay.settings, ['settings'], { fail, added: null }));
    const active = own(overlay.active, localId);
    if (active !== undefined) put(out, 'active', active);
  }
  if (kind === 'credentials' && isPlainObject(out)) {
    const c = own(overlay.credentials, localId);
    if (c?.name !== undefined) put(out, 'name', c.name);
    if (c?.data !== undefined) put(out, 'data', clone(c.data));
  }
  const matched = new Set<string>();
  if (overlay.replace) out = replaceAll(out, kind, overlay.replace, matched);
  const replaced = Object.keys(overlay.replace ?? {}).filter((k) => matched.has(k));
  return { body: out, replaced, touched: !isDeepStrictEqual(before, out), added: added.map((p) => at(p, hide)) };
}

// ---- check ---------------------------------------------------------------------

// referenced: some text replace reaches in the workflow (an expression, code) names the node.
export interface OverlayNode { name: string; credentialTypes: string[]; referenced: boolean; }
// What checkOverlay compares the overlay with. Build it from the shared files
// before the overlay is applied, excluded entities included.
export interface OverlayTree {
  env: string;                            // names the overlay file in every message
  ids: Record<string, string[]>;          // kind (workflows, credentials, prompts, promptContents, dataTables) → localIds
  nodes: Record<string, OverlayNode[]>;   // workflow localId → its nodes (nodesOf its body)
  credentialType: Record<string, string>; // credential localId → its type (the body's `type`)
  replaced: string[];                     // replace keys that matched in any body this environment deploys
}

export function nodesOf(body: unknown): OverlayNode[] {
  const nodes: unknown[] = isPlainObject(body) && Array.isArray(body.nodes) ? body.nodes : [];
  const texts: string[] = [];
  eachText(body, 'workflows', (s) => { texts.push(s); return s; });
  return nodes.filter((n): n is Record<string, any> => isPlainObject(n) && typeof n.name === 'string')
    .map((n) => ({
      name: n.name,
      credentialTypes: isPlainObject(n.credentials) ? Object.keys(n.credentials) : [],
      referenced: texts.some((t) => names(t, n.name)),
    }));
}

// Whether text names a node: the name between quotes ($('Name'), $node["Name"],
// `Name`) or after $node. Text that merely holds it, such as new Set() for a node
// named Set, does not.
function names(text: string, name: string): boolean {
  return [`'${name}'`, `"${name}"`, `\`${name}\``, `$node.${name}`].some((form) => text.includes(form));
}

// " — did you mean …?" when a candidate is close, else the next step.
function nearHint(name: string, candidates: readonly string[], otherwise: string): string {
  const best = nearest(name, candidates);
  return best !== undefined && distance(name, best) <= Math.max(2, Math.floor(name.length / 3))
    ? ` — did you mean "${best}"?` : ` — ${otherwise}`;
}

// Every problem at once, each naming the overlay file. Patches that point at
// nothing do nothing, so the shared files' values — another environment's —
// would be sent instead: the caller must stop on any problem.
export function checkOverlay(overlay: EnvOverlay, tree: OverlayTree): string[] {
  valid(overlay);
  const file = fileName(tree.env);
  const problems: string[] = [];
  const { values, source } = origin(overlay);
  const hide = hider(values, source);
  const say = (path: Seg[], msg: string): void => { problems.push(`${file}: ${at(path, hide)}: ${msg}`); };
  const q = (s: string): string => hide(s) ? '<hidden>' : `"${s}"`;
  const bare = (s: string): string => hide(s) ? '<hidden>' : s;
  // No "did you mean" for a hidden name: it would tell how close the value is.
  const hint = (name: string, candidates: readonly string[], otherwise: string): string =>
    hide(name) ? ` — ${otherwise}` : nearHint(name, candidates, otherwise);
  const workflows = tree.ids.workflows ?? [];
  const credentials = tree.ids.credentials ?? [];
  const all = Object.values(tree.ids).flat();
  const excluded = new Set(overlay.exclude ?? []);

  const workflow = (path: Seg[], id: string): boolean => {
    if (!workflows.includes(id)) say(path, `there is no workflow ${q(id)}${hint(id, workflows, "use a workflow's folder name")}`);
    else if (excluded.has(id)) say(path, `workflow ${q(id)} is excluded, so it is not deployed — remove one of the two`);
    else return true;
    return false;
  };
  const credential = (path: Seg[], id: string, whenExcluded: string): boolean => {
    if (!credentials.includes(id)) say(path, `there is no credential ${q(id)}${hint(id, credentials, "check the credential's folder name")}`);
    else if (excluded.has(id)) say(path, `credential ${q(id)} is excluded, ${whenExcluded}`);
    else return true;
    return false;
  };

  for (const id of overlay.exclude ?? []) {
    const kinds = Object.keys(tree.ids).filter((kind) => tree.ids[kind].includes(id));
    if (!kinds.length) say(['exclude'], `no workflow, credential, prompt or data table has the localId ${q(id)}${hint(id, all, 'check the folder name')}`);
    // exclude goes by localId alone, so it would take both out. Renaming a
    // workflow's or credential's folder changes its localId, and n8c would create
    // it on n8n a second time; a prompt's folder can be renamed.
    if (kinds.length > 1) {
      const prompts = kinds.filter((kind) => kind === 'prompts' || kind === 'promptContents');
      say(['exclude'], `the localId ${q(id)} is in ${list(kinds)}, and exclude removes it from each — ${prompts.length
        ? `rename its folder in ${list(prompts, 'or')}`
        : 'renaming a folder changes its localId, so n8c would create that one on n8n again, as a new one'}`);
    }
  }
  for (const id of Object.keys(overlay.active ?? {})) workflow(['active', id], id);
  for (const key of Object.keys(overlay.replace ?? {})) {
    if (!tree.replaced.includes(key)) say(['replace', key], 'matched nothing in what this environment deploys — fix the text, or remove the key');
    for (const [wf, nodes] of Object.entries(tree.nodes)) {
      if (excluded.has(wf)) continue;
      for (const n of nodes) {
        // Names from the shared files are shown, but this one holds the key.
        if (n.referenced && n.name.includes(key)) {
          say(['replace', key], `node ${hide(key) ? '<hidden>' : `"${n.name}"`} in workflow "${wf}" holds this text, and an expression or code there names the node; replace would change that text but not the name — replace a longer text the name does not hold, such as the whole address rather than the host name, or rename the node`);
        }
      }
    }
  }
  for (const id of Object.keys(overlay.credentials ?? {})) credential(['credentials', id], id, 'so it is not deployed — remove one of the two');
  for (const [wf, byName] of Object.entries(overlay.nodes ?? {})) {
    if (!workflow(['nodes', wf], wf)) continue;
    const nodes: OverlayNode[] = own(tree.nodes, wf) ?? [];
    for (const [name, patch] of Object.entries(byName)) {
      const path = ['nodes', wf, name];
      const hits = nodes.filter((n) => n.name === name);
      if (hits.length === 0) say(path, `workflow ${q(wf)} has no node ${q(name)}${hint(name, nodes.map((n) => n.name), 'use the name n8n shows on the node')}`);
      if (hits.length > 1) say(path, `workflow ${q(wf)} has ${hits.length} nodes named ${q(name)} — rename one, so the patch has a single target`);
      const node = hits.length === 1 ? hits[0] : undefined;
      for (const [type, id] of Object.entries(patch.credentials ?? {})) {
        const where = [...path, 'credentials', type];
        if (id === null) {
          // A misspelt type would remove nothing and leave the old binding in use.
          const types = node?.credentialTypes;
          if (types && !types.includes(type)) {
            say(where, `node ${q(name)} has no ${bare(type)} credential to remove${hint(type, types, types.length ? `it has ${types.join(', ')}` : 'it has none')}`);
          }
          continue;
        }
        if (!credential(where, id, 'so the node would point at nothing — bind a credential this environment deploys')) continue;
        // The key is how n8n finds the binding: a misspelt type, or a credential of
        // another type, would leave the node without the sign-in it needs.
        const actual: unknown = own(tree.credentialType, id);
        if (typeof actual === 'string' && actual !== type) {
          say(where, `credential ${q(id)} has type ${actual}, not ${bare(type)} — the key must be the credential's type`);
        }
      }
    }
  }
  return problems;
}

// ---- triggers ------------------------------------------------------------------

// The triggers that answer calls from outside n8n, and the sign-in each accepts at
// n8n 2.49.0 (n8n-nodes-base and @n8n/n8n-nodes-langchain), by typeVersion: an
// `authentication` value → the credential type it needs, or null for one that signs
// in with an n8n account and needs none. 'none', the default, signs nobody in, and
// n8n runs any value it does not know as no sign-in at all: a value missing here is
// an error, never a pass.
interface TriggerKind {
  label: string;
  versions: Array<{ versions: number[]; auth: Record<string, string | null> }>;
  // The chat trigger answers outside the editor only when public is true (false is
  // its default); then, and only then, its authentication applies.
  public?: true;
}
const TRIGGERS: Record<string, TriggerKind> = {
  'n8n-nodes-base.webhook': { label: 'webhook', versions: [
    { versions: [1, 1.1, 2, 2.1, 2.2], auth: { basicAuth: 'httpBasicAuth', headerAuth: 'httpHeaderAuth', jwtAuth: 'jwtAuth', n8nOAuth2: null } },
  ] },
  'n8n-nodes-base.formTrigger': { label: 'form trigger', versions: [
    { versions: [1], auth: {} }, // no authentication parameter: anyone with the address
    { versions: [2, 2.1, 2.2, 2.3, 2.4, 2.5], auth: { basicAuth: 'httpBasicAuth' } },
    { versions: [2.6], auth: { basicAuth: 'httpBasicAuth', n8nUserAuth: null } },
  ] },
  '@n8n/n8n-nodes-langchain.chatTrigger': { label: 'chat trigger', public: true, versions: [
    { versions: [1, 1.1, 1.2, 1.3, 1.4, 1.5], auth: { basicAuth: 'httpBasicAuth', n8nUserAuth: null } },
  ] },
  '@n8n/n8n-nodes-langchain.mcpTrigger': { label: 'MCP trigger', versions: [
    // n8nOAuth2 is hidden below 2: n8n drops it from the node, which is then open.
    { versions: [1, 1.1], auth: { bearerAuth: 'httpBearerAuth', headerAuth: 'httpHeaderAuth' } },
    { versions: [2, 2.1], auth: { bearerAuth: 'httpBearerAuth', headerAuth: 'httpHeaderAuth', n8nOAuth2: null } },
  ] },
};

function nodeList(body: unknown): Record<string, any>[] {
  const nodes: unknown[] = isPlainObject(body) && Array.isArray(body.nodes) ? body.nodes : [];
  return nodes.filter((n): n is Record<string, any> => isPlainObject(n) && typeof n.name === 'string');
}

// Why a node listed as signIn may not sign its callers in, or undefined when it does.
function signInProblem(kind: TriggerKind, node: Record<string, any>, wf: string, hide: (key: string) => boolean): string | undefined {
  const q = (s: string): string => hide(s) ? '<hidden>' : `"${s}"`;
  const name = `${kind.label} ${q(node.name)}`;
  const next = 'or list it as inactive or open';
  const tv = node.typeVersion;
  const at_ = kind.versions.findIndex((v) => v.versions.includes(tv));
  if (at_ < 0) return `${name} is typeVersion ${tv}, and n8c knows the sign-in of typeVersion ${list(kind.versions.flatMap((v) => v.versions).map(String))} only — ${next}`;
  const { auth: ways } = kind.versions[at_];
  const options = list(Object.keys(ways), 'or');
  if (!options) return `${name} is typeVersion ${tv}, which has no sign-in — move it to typeVersion ${kind.versions[at_ + 1].versions[0]} or later in n8n, ${next}`;
  const params = isPlainObject(node.parameters) ? node.parameters : {};
  let notPublic = '';
  if (kind.public) {
    const pub = own(params, 'public');
    // Not public: only the editor's test chat, which needs an n8n sign-in, reaches it.
    if (pub === undefined || pub === false) return undefined;
    if (pub !== true) return `${name} has public of type ${typeof pub}, so n8c cannot tell who reaches it — set public to true or false, ${next}`;
    notPublic = ', or make it not public';
  }
  const given = own(params, 'authentication');
  const auth = given ?? 'none';
  if (typeof auth !== 'string') return `${name} has authentication of type ${typeof auth}, which n8c does not know — use ${options}, ${next}`;
  if (auth.startsWith('=')) return `${name} has authentication set by an expression, so n8c cannot tell whether it signs in — give a fixed value, ${next}`;
  if (auth === 'none') {
    return `${name} has no sign-in: authentication is "none"${given === undefined ? ', the default' : ''} — set it to ${options} in ${at(['nodes', wf, node.name, 'parameters'], hide)}${notPublic}, ${next}`;
  }
  if (!Object.hasOwn(ways, auth)) return `${name} has authentication ${q(auth)}, which n8c does not know for typeVersion ${tv} — use ${options}, ${next}`;
  const type = ways[auth];
  if (type === null) return undefined;
  const bound = own(node.credentials, type);
  if (isPlainObject(bound) && typeof bound.id === 'string' && bound.id !== '') return undefined;
  return `${name} signs in with ${auth}, which needs ${/^(http|[aeiou])/i.test(type) ? 'an' : 'a'} ${type} credential, and the node has none — bind one in ${at(['nodes', wf, node.name, 'credentials', type], hide)}`;
}

// With `triggers` in the overlay, who may call each webhook, form, chat and MCP
// trigger: signIn (n8n asks for a sign-in), inactive (its workflow is not active, so
// it answers nothing) or open (anyone with the address). Every enabled trigger of
// a deployed workflow must be listed, so a new one is not left open by default.
// `workflows`: each workflow this environment deploys (excluded ones left out),
// localId → its body after the whole overlay, so a patch that adds a sign-in or
// turns a workflow off counts. Every problem at once; the caller must stop on any.
export function checkTriggers(overlay: EnvOverlay, tree: OverlayTree, workflows: Record<string, unknown>): string[] {
  valid(overlay);
  const rules = overlay.triggers;
  if (!rules) return [];
  const file = fileName(tree.env);
  const problems: string[] = [];
  const { values, source } = origin(overlay);
  const hide = hider(values, source);
  const say = (path: Seg[], msg: string): void => { problems.push(`${file}: ${at(path, hide)}: ${msg}`); };
  const q = (s: string): string => hide(s) ? '<hidden>' : `"${s}"`;
  const hint = (name: string, candidates: readonly string[], otherwise: string): string =>
    hide(name) ? ` — ${otherwise}` : nearHint(name, candidates, otherwise);
  const ids = tree.ids.workflows ?? [];
  const excluded = new Set(overlay.exclude ?? []);

  const unlisted = (wf: string): void => {
    for (const node of nodeList(own(workflows, wf))) {
      const kind: TriggerKind | undefined = own(TRIGGERS, node.type);
      if (!kind || node.disabled === true || own(own(rules, wf), node.name) !== undefined) continue;
      say(['triggers', wf, node.name], `${kind.label} ${q(node.name)} in workflow ${q(wf)} is not listed — list it as signIn, inactive or open`);
    }
  };
  for (const [wf, byName] of Object.entries(rules)) {
    if (!ids.includes(wf)) { say(['triggers', wf], `there is no workflow ${q(wf)}${hint(wf, ids, "use a workflow's folder name")}`); continue; }
    if (excluded.has(wf)) { say(['triggers', wf], `workflow ${q(wf)} is excluded, so it is not deployed — remove one of the two`); continue; }
    const body = own(workflows, wf);
    const nodes = nodeList(body);
    for (const [name, rule] of Object.entries(byName)) {
      const path = ['triggers', wf, name];
      const hits = nodes.filter((n) => n.name === name);
      if (!hits.length) { say(path, `workflow ${q(wf)} has no node ${q(name)}${hint(name, nodes.map((n) => n.name), 'use the name n8n shows on the node')}`); continue; }
      if (hits.length > 1) { say(path, `workflow ${q(wf)} has ${hits.length} nodes named ${q(name)} — rename one, so the rule has a single target`); continue; }
      const [node] = hits;
      const kind: TriggerKind | undefined = own(TRIGGERS, node.type);
      if (!kind) { say(path, `node ${q(name)} is a ${String(node.type)}, not a webhook, form, chat or MCP trigger — remove it from triggers`); continue; }
      if (node.disabled === true) continue; // answers nothing while disabled
      if (rule === 'inactive' && own(body, 'active')) {
        say(path, `workflow ${q(wf)} is active, and ${q(name)} is listed as inactive — set active: { ${q(wf)}: false } in the overlay, or list the trigger as signIn or open`);
      }
      const problem = rule === 'signIn' ? signInProblem(kind, node, wf, hide) : undefined;
      if (problem) say(path, problem);
    }
    unlisted(wf);
  }
  for (const wf of Object.keys(workflows)) if (!Object.hasOwn(rules, wf)) unlisted(wf);
  return problems;
}

// ---- forbid --------------------------------------------------------------------

export interface ForbiddenHit { text: string; path: string; node?: string; }

const SIMPLE_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };
const ESCAPE = /\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g;

// s with one level of backslash escapes undone, as JSON, a JavaScript string or a
// regular expression reads it: http:\/\/ is http://, old\.example is old.example.
function unescaped(s: string): string {
  return s.replace(ESCAPE, (all: string, brace?: string, u?: string, x?: string, c?: string) => {
    if (c !== undefined) return SIMPLE_ESCAPES[c] ?? c;
    const n = parseInt(brace ?? u ?? x!, 16);
    return n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });
}

// What a string can be read as, in lower case: itself, and with up to three levels
// of escapes undone (a string in code that is itself in a JSON string is two).
function readings(s: string): string[] {
  const out = [s.toLowerCase()];
  for (let i = 0; i < 3 && s.includes('\\'); i++) {
    s = unescaped(s);
    out.push(s.toLowerCase());
  }
  return out;
}

// Where any forbidden text appears in a body, by path and node name, ignoring
// case and backslash escapes, so old\.example\.com in a regular expression and
// http:\/\/ in JSON count. Keys are searched too: they are sent like values. A
// hit gives the text as the overlay wrote it and never the rest of the string,
// which may hold a secret; for the same reason a key holding the text shows in a
// path as [<key>].
export function findForbidden(body: unknown, forbid: string[]): ForbiddenHit[] {
  const texts = forbid.filter((t) => t !== '');
  const holds = (s: string): string[] => {
    const read = readings(s);
    return texts.filter((t) => read.some((r) => r.includes(t.toLowerCase())));
  };
  const hits: ForbiddenHit[] = [];
  const report = (s: string, path: Seg[], node: string | undefined): void => {
    const found = holds(s);
    if (!found.length) return;
    const where = at(path, (seg) => holds(seg).length > 0) || '(body)';
    for (const text of found) hits.push(node === undefined ? { text, path: where } : { text, path: where, node });
  };
  const walk = (value: unknown, path: Seg[], node: string | undefined): void => {
    const v = sent(value, String(path.at(-1) ?? ''));
    if (typeof v === 'string') report(v, path, node);
    else if (Array.isArray(v)) {
      // Only the body's own nodes name a node, and only by a name without the text.
      const named = path.length === 1 && path[0] === 'nodes';
      const nameOf = (x: unknown): string | undefined =>
        named && isPlainObject(x) && typeof x.name === 'string' && holds(x.name).length === 0 ? x.name : node;
      v.forEach((x, i) => walk(x, [...path, i], nameOf(x)));
    } else if (isPlainObject(v)) {
      for (const [k, x] of Object.entries(v)) {
        report(k, [...path, k], node);
        walk(x, [...path, k], node);
      }
    }
  };
  walk(body, [], undefined);
  return hits;
}
