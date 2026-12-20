import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import type { EntityContext } from '../entities/types.ts';
import { codeOnly } from '../build/code-only.ts';
import { canonicalize } from '../checksum.ts';
import { entityDir, listEntityIds, readEntity } from '../layout.ts';
import { applyOverlay, isExcluded, overlayPath, type EnvOverlay } from '../overlay.ts';
import { filesOf, readTree, refOptionsFor } from './apply.ts';
import { resolveRefs, type RefOptions, type RefProblem } from './refs.ts';
import { sourceWorkflow, tokenOf, withoutCaches } from './transfer.ts';

// `n8c refs convert`: the raw n8n workflow IDs in the files become
// {{n8c:workflow:<localId>}}. It edits the source text, so comments, formatting and
// hand-written code survive, and then evaluates the file again: an edit stays only if
// the file still gives the same body in this environment. What it cannot be sure of
// it reports and leaves. It asks no n8n: the IDs come from this environment's stored
// definitions and n8c/workflow-ids.json.

export interface Edit { line: number; from: string; to: string; }
export interface Converted {
  files: { file: string; edits: Edit[] }[];   // converted, or with dryRun what would be
  putBack: string[];                          // "file: why"
  unread: string[];                           // "folder: why": its files cannot be evaluated
  skipped: string[];                          // "folder: why": a prompt of a workflow the overlay excludes
  left: string[];                             // known IDs that are still raw
  unknown: string[];                          // IDs in ID fields that match no workflow
}

const KINDS = ['workflows', 'prompts', 'promptContents'];
const SINGULAR: Record<string, string> = { workflows: 'workflow', prompts: 'prompt', promptContents: 'prompt content' };
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split('\n')[0];
const lineAt = (text: string, at: number): number => text.slice(0, at).split('\n').length;

export async function convertRefs(root: string, ctx: EntityContext, opts: { dryRun: boolean }): Promise<Converted> {
  const { overlay } = await readTree(root, ctx, {}, []);
  const lookups = await refOptionsFor(ctx);
  // The default environment's IDs, and this one's own.
  const own = Object.entries(await ctx.getDefinitions('workflows')).map(([localId, id]) => [String(id), localId]);
  const ids: Record<string, string> = { ...lookups.listedIds, ...Object.fromEntries(own) };
  // In the default environment a listed ID is sent as it is, so its token must give
  // the same ID back, also where the database does not hold it.
  const listedId = new Map(Object.entries(lookups.listedIds).map(([id, localId]) => [localId, id]));
  const here: RefOptions = { ...lookups, idOf: (localId) => lookups.idOf(localId) ?? (lookups.isDefaultEnv ? listedId.get(localId) : undefined) };

  const out: Converted = { files: [], putBack: [], unread: [], skipped: [], left: [], unknown: [] };
  const show = (file: string): string => relative(ctx.projectDir ?? dirname(root), file);
  for (const kind of KINDS) {
    for (const localId of listEntityIds(root, kind).filter((id) => !isExcluded(overlay, id))) {
      const dir = entityDir(root, kind, localId);
      let before: Given;
      try { before = await given(root, kind, localId, ctx, overlay, here); } catch (e) {
        out.unread.push(`${show(dir)}: ${messageOf(e)}`);
        continue;
      }
      // A prompt pulled from an excluded workflow is excluded with it: pull and restore
      // leave its folder alone too.
      const source = kind === 'prompts' ? (before.bodies[0].body as any)?.source : undefined;
      const from = source && typeof source === 'object' ? sourceWorkflow(source.workflow, lookups) : undefined;
      if (from !== undefined && isExcluded(overlay, from)) {
        out.skipped.push(`${show(dir)}: workflow "${from}", which ${basename(overlayPath('', ctx.env))} excludes`);
        continue;
      }
      const seen = new Set<string>(); // the IDs an edit or a constant accounts for
      const sources = sourceFiles(dir).map((file) => ({ file, text: readFileSync(file, 'utf8') }));
      for (const source of sources) {
        const found = findIds(source.text, ids);
        for (const c of found.constants) {
          out.left.push(`${show(source.file)}:${c.line}: "${c.id}" (workflow "${ids[c.id]}") is held in a constant`);
          seen.add(c.id);
        }
        if (!found.edits.length) continue;
        if (!opts.dryRun) {
          const why = await tryEdit(source.file, found.text, async () => firstDifference(before.resolved, (await given(root, kind, localId, ctx, overlay, here)).resolved));
          if (why) { out.putBack.push(`${show(source.file)}: with tokens it ${why}`); continue; }
        }
        for (const e of found.edits) seen.add(e.from);
        out.files.push({ file: show(source.file), edits: found.edits });
      }

      // What is still raw, seen in the body as another environment would read it. With
      // dryRun the edits are not in it, so an ID that has one is not listed again.
      const now = opts.dryRun ? before : await given(root, kind, localId, ctx, overlay, here);
      const known = new Set([...Object.values(ids), ...listEntityIds(root, 'workflows')]);
      const spots = (willExist: boolean) => now.bodies.flatMap((b) => resolveRefs(b.body, {
        isDefaultEnv: false, notWorkflow: b.notWorkflow, listedIds: ids, idOf: () => undefined, willExist: (id) => willExist && known.has(id),
      }).problems);
      const place = (p: RefProblem): string => {
        const at = sources.find((s) => s.text.includes(p.ref));
        const where = at ? `${show(at.file)}:${lineAt(at.text, at.text.indexOf(p.ref))}` : show(dir);
        const path = p.path.replace(/^nodes\[\d+\]\.?/, '');
        return `${where}: ${SINGULAR[kind]} "${localId}", ${p.node === undefined ? '' : `node "${p.node}", `}${path}: "${p.ref}"`;
      };
      const raw = spots(false).filter((p) => Object.hasOwn(ids, p.ref) && !(opts.dryRun && seen.has(p.ref)));
      out.left.push(...new Set(raw.map((p) => `${place(p)} (workflow "${ids[p.ref]}")`)));
      // n8n's IDs are letters and digits; anything else in the field is no ID.
      out.unknown.push(...spots(true).filter((p) => p.kind === 'unlisted-id' && /^[A-Za-z0-9]+$/.test(p.ref)).map(place));
    }
  }
  return out;
}

// ---- what a folder gives ---------------------------------------------------------

interface Given {
  bodies: { body: unknown; notWorkflow: boolean }[]; // as the files give them
  resolved: unknown;                                 // as this environment gets them
}

// The bodies of one folder: its own and, for a workflow, its node prompts. Without
// what the editor cached: tokens have no use for it.
async function given(root: string, kind: string, localId: string, ctx: EntityContext, overlay: EnvOverlay | undefined, here: RefOptions): Promise<Given> {
  const { metadata, body, prompts } = await readEntity(root, kind, localId, {}, filesOf(ctx));
  const all = [{ kind, localId, body }, ...prompts.map((p) => ({ kind: 'prompts', localId: p.localId, body: p.body }))];
  const resolved = all.map((b) => {
    const { body: applied } = applyOverlay(b.kind, b.localId, b.body, overlay);
    return withoutCaches(resolveRefs(applied, { ...here, notWorkflow: b.kind !== 'workflows' }).body);
  });
  return {
    bodies: all.map((b) => ({ body: b.body, notWorkflow: b.kind !== 'workflows' })),
    // The name of a folder's metadata.json is only shown, so nothing would resolve a token in it.
    resolved: JSON.parse(JSON.stringify([metadata.name ?? null, ...resolved])),
  };
}

// Where two bodies part, or undefined: "gives something else at nodes[1].name".
function firstDifference(a: unknown, b: unknown): string | undefined {
  const find = (x: any, y: any, path: string): string | undefined => {
    if (canonicalize(x) === canonicalize(y)) return undefined;
    const keys = x && y && typeof x === 'object' && typeof y === 'object' ? [...new Set([...Object.keys(x), ...Object.keys(y)])] : [];
    const inner = keys.map((k) => find(x[k], y[k], Array.isArray(x) ? `${path}[${k}]` : path ? `${path}.${k}` : k));
    return inner.find((at) => at !== undefined) ?? path;
  };
  const [x, y] = [a as unknown[], b as unknown[]];
  const i = x.findIndex((v, n) => canonicalize(v) !== canonicalize(y[n]));
  return i < 0 ? undefined : `gives something else at ${find(x[i], y[i], i === 0 ? 'name' : '')}`;
}

// Writes the new text, and puts the old bytes back unless `check` finds nothing wrong.
// Returns why they were put back.
async function tryEdit(file: string, text: string, check: () => Promise<string | undefined>): Promise<string | undefined> {
  const original = readFileSync(file);
  let why: string | undefined;
  writeFileSync(file, text);
  try { why = await check(); } catch (e) { why = `cannot be evaluated (${messageOf(e)})`; }
  if (why) writeFileSync(file, original);
  return why;
}

// ---- the source text -------------------------------------------------------------

// The files of one folder that may name a workflow. Helper modules outside it are
// shared code: what they bring in shows in the bodies, and is reported there.
function sourceFiles(dir: string): string[] {
  const nodes = join(dir, 'nodes');
  const nodeDirs = existsSync(nodes) ? readdirSync(nodes).map((name) => join(nodes, name)) : [];
  return [
    ...['metadata.json', 'apply.ts'].map((f) => join(dir, f)),
    ...nodeDirs.flatMap((d) => ['metadata.json', 'apply.ts', 'code.ts', 'prompt.ts', 'connection.ts'].map((f) => join(d, f))),
  ].filter((f) => existsSync(f));
}

// Where the text of each string and template literal sits: [from, to). Comments and
// regular expressions are none. codeOnly blanks all of them but keeps the quotes.
export function literalRanges(src: string): [number, number][] {
  const view = codeOnly(src);
  const ranges: [number, number][] = [];
  const open: number[] = []; // one entry per enclosing `${…}`: its `{`s not yet closed
  let i = 0;
  // From inside a template: its text up to the closing backtick or the next `${`.
  const template = (): void => {
    const from = i;
    while (i < view.length && view[i] !== '`' && view[i] !== '$') i++;
    ranges.push([from, i]);
    if (view[i] === '$') { open.push(0); i++; } // the `{` after it
    i++;
  };
  while (i < view.length) {
    const c = view[i++];
    if (c === '`') template();
    else if (c === '"' || c === "'") {
      const from = i;
      while (i < view.length && view[i] !== c) i++;
      ranges.push([from, i++]);
    } else if (c === '{' && open.length) open[open.length - 1]++;
    else if (c === '}' && open.length && open[open.length - 1]-- === 0) { open.pop(); template(); }
  }
  return ranges;
}

// A raw ID counts in text from this length up, as when references are resolved.
const MIN_ID = 8;
// A token is kept inside a literal as it is written, so a localId that would end the
// literal, or not be read back, is never written.
const WRITABLE = /^[^\s{}'"`\\]+$/;
const CACHED_VALUE = /["']?cachedResult(?:Name|Url)["']?\s*:\s*$/;
// `NAME = `, with or without a type: what a literal that is all of a constant follows.
const CONSTANT = /(?:^|[^.\w$])[A-Za-z_$][\w$]*\s*(?::[^=;{}()]*)?=\s*\(*\s*$/;

// Every known ID in the literals of one file, each as a whole word, and the text with
// tokens in their place. Not an object's key, which is no reference, nor what the
// editor cached. An ID that is all of a constant is listed instead: what else its
// name is used for is not seen here.
function findIds(src: string, ids: Record<string, string>): { text: string; edits: Edit[]; constants: { id: string; line: number }[] } {
  const usable = Object.keys(ids).filter((id) => id.length >= MIN_ID && /^[\p{L}\p{N}]+$/u.test(id) && WRITABLE.test(ids[id]));
  const edits: Edit[] = [];
  const constants: { id: string; line: number }[] = [];
  if (!usable.some((id) => src.includes(id))) return { text: src, edits, constants };
  // In the source a line break before an ID is the two characters \n: its n is no
  // letter of a longer word.
  const word = `(?:(?<![\\p{L}\\p{N}])|(?<=(?<!\\\\)(?:\\\\\\\\)*\\\\[bfnrtv0]))(?:${usable.join('|')})(?![\\p{L}\\p{N}])`;
  const re = new RegExp(`\\{\\{n8c:workflow:[^\\s{}]+\\}\\}|(${word})`, 'gu'); // an ID inside a token is a folder's name
  const view = codeOnly(src);
  let text = '';
  let last = 0;
  for (const [from, to] of literalRanges(src)) {
    const literal = src.slice(from, to);
    const before = view.slice(0, from - 1).trimEnd();
    const isKey = /[{,]$/.test(before) && /^\s*:/.test(view.slice(to + 1));
    if (isKey || CACHED_VALUE.test(src.slice(0, from - 1))) continue;
    const isConstant = CONSTANT.test(before.slice(-200));
    for (const m of literal.matchAll(re)) {
      if (m[1] === undefined) continue;
      const at = from + m.index;
      if (isConstant && m[1] === literal) { constants.push({ id: m[1], line: lineAt(src, at) }); continue; }
      const token = tokenOf(ids[m[1]])!;
      edits.push({ line: lineAt(src, at), from: m[1], to: token });
      text += src.slice(last, at) + token;
      last = at + m[1].length;
    }
  }
  return { text: text + src.slice(last), edits, constants };
}

// ---- the setting -----------------------------------------------------------------

// n8c.config.json with workflowRefs "token" and everything else as it was, layout
// included. `text`: undefined when there is no file.
export function withTokenRefs(text: string | undefined): string {
  if (text === undefined) return '{\n  "workflowRefs": "token"\n}\n';
  const set = /("workflowRefs"\s*:\s*)(?:"[^"]*"|null)/;
  if (set.test(text)) return text.replace(set, '$1"token"');
  return text.replace(/\{(\s*)(\}?)/, (_m, space, end) => (end ? '{"workflowRefs": "token"}' : `{${space}"workflowRefs": "token",${space || ' '}`));
}
