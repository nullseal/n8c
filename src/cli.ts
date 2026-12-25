#!/usr/bin/env node
import { Command } from 'commander';
import { readFileSync, writeFileSync, realpathSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { buildContext, readConfig, registerConnectionSecrets } from './context.ts';
import { checksum } from './checksum.ts';
import { entityByKind } from './entities/index.ts';
import { listEntity } from './engine/list.ts';
import { pullEntity, isKindChanged, commitPullGeneration, assertIdListFor } from './engine/pull.ts';
import { exportDocs, planVersion, refForm, writeExport, type ExportPlan, type Kept, type Units } from './engine/transfer.ts';
import { hostLines, readTree } from './engine/apply.ts';
import type { State, Resource } from './engine/state.ts';
import type { EntityContext } from './entities/types.ts';
import { assertDatabaseForEnv } from './store/store.ts';
import { buildSources, unitOverrides } from './engine/build.ts';
import { createEntity } from './engine/generate.ts';
import { initProject, initDb } from './engine/init.ts';
import { verifyBeforeApply, refreshedServerFacts } from './engine/verify.ts';
import { readEnv } from './env.ts';
import { hash, status as styleStatus, active, dim, info, notice, ok, danger, setStyle } from './style.ts';
import { setDebug } from './debug.ts';
import { packageVersion } from './package-version.ts';
import { maskSecrets } from './mask.ts';

// Data tables first: a pulled workflow names them by the localIds this gives.
const GROUP_TO_KIND: Record<string, string> = { 'data-table': 'dataTables', workflow: 'workflows', prompt: 'prompts', 'prompt-content': 'promptContents', credential: 'credentials' };
const KIND_TO_SINGULAR: Record<string, string> = { workflows: 'workflow', prompts: 'prompt', promptContents: 'prompt-content', credentials: 'credential', dataTables: 'data-table' };
const MSG_MAX = 60;

// Tail of an apply line. `no changes` only when the content is identical to live
// (truly known). Otherwise the created versionId — or, on --dry, `(unknown)`:
// whether a new version is written depends on dedup against history, which a dry
// run does not compute (Terraform-style "known after apply"). The per-node lines
// still show exactly what differs.
export function renderApplyTail(status: string, versionId?: string): string {
  if (status === 'identical') return 'no changes';
  return versionId ?? '(unknown)';
}

// Print a plan/state as a Terraform-style summary (skip noops).
//   ~ workflow  MKD_ Main Chatbot   (load_prompts)
//   Plan: 0 to create, 6 to update, 0 to destroy.
const ACTION_SIGN: Record<string, string> = { create: '+', update: '~', delete: '-' };
const ACTION_STATUS: Record<string, string> = { create: 'new', update: 'changed', delete: 'removed' };
// The entity's stable handle, shown BEFORE the name so an entity is easy to find
// (the folder on disk / DB key; for a workflow or credential the env-neutral localId).
// Trailing gap included so it slots in front of the name; empty when it would just
// repeat the name (e.g. a prompt keyed by its own name).
export function renderResourceId(r: { localId?: string; name?: string }): string {
  return r.localId && r.localId !== r.name ? `[${r.localId}]  ` : '';
}

// Archived workflows whose file differs are skipped (the API rejects updates to
// an archived workflow). Say so, so a missing update never looks like a silent no-op.
export function renderPlanIgnored(ignored: { kind: string; localId: string; name: string }[]): string {
  if (!ignored?.length) return '';
  const one = ignored.length === 1;
  const lines = [notice(`\n! ${ignored.length} archived ${one ? 'workflow is' : 'workflows are'} skipped — n8n rejects updates to archived workflows:`)];
  for (const i of ignored) lines.push(dim(`    ${KIND_TO_SINGULAR[i.kind] ?? i.kind}  ${renderResourceId(i)}${i.name}`));
  lines.push(dim(`  unarchive ${one ? 'it' : 'them'} in n8n to let the change apply.`));
  return lines.join('\n');
}

// Entities that exist on n8n/in the DB but have no file. Never destroyed implicitly,
// so `plan` says they are there. A workflow already archived on n8n is labelled: a
// previous `--destroy` archived it (soft, recoverable), n8n still lists it, and the
// next `--destroy` removes it for good — without the label that looks like the first
// destroy silently failed.
export function renderPlanOrphans(orphans: { kind: string; name: string; archived?: boolean }[]): string {
  if (!orphans?.length) return '';
  const one = orphans.length === 1;
  const lines = [danger(`\n! ${orphans.length} ${one ? 'entity exists' : 'entities exist'} on n8n/in the DB but ${one ? 'no longer has a file' : 'no longer have files'}:`)];
  for (const o of orphans) lines.push(danger(`    ${KIND_TO_SINGULAR[o.kind] ?? o.kind}  ${o.name}${o.archived ? '  (already archived on n8n)' : ''}`));
  lines.push(dim(`  re-run with \`--destroy\` to plan ${one ? 'its' : 'their'} removal.`));
  if (orphans.some((o) => o.archived)) lines.push(dim('  an already-archived workflow is deleted permanently; a live one is archived first.'));
  return lines.join('\n');
}

// What is actually changing, in parentheses after the name: the workflow fields a
// push would rewrite (name, connections, settings.executionOrder, …) followed by
// the drifting node names. Without the field half, a rename showed up as a bare
// "changed" with nothing to explain it.
export function renderChangedParts(r: { fields?: string[]; nodes?: { name: string }[] }): string {
  const parts = [...(r.fields ?? []), ...(r.nodes ?? []).map((n) => n.name)];
  return parts.length ? '  (' + parts.join(', ') + ')' : '';
}

// Under a changed workflow, which side each difference comes from: the files, or
// n8n, each against the version last applied to this environment.
export function renderPlanSplit(r: { split?: { baseline: true; files: string[]; n8n: string[] } | { baseline: false; changes: string[] } }): string {
  const s = r.split;
  if (!s) return '';
  if ('changes' in s) return dim(`      no version was applied to this environment yet, so n8c cannot tell which side changed: ${s.changes.join(', ')}`);
  const lines: string[] = [];
  if (s.files.length) lines.push(dim(`      changes in your files: ${s.files.join(', ')}`));
  if (s.n8n.length) lines.push(dim(`      changed on n8n: ${s.n8n.join(', ')}`));
  return lines.join('\n');
}

// Under a workflow whose tags change, which ones: `tags: + billing, - old`.
export function renderPlanTags(r: { tags?: { add: string[]; remove: string[] } }): string {
  if (!r.tags) return '';
  return dim(`      tags: ${[...r.tags.add.map((t) => `+ ${t}`), ...r.tags.remove.map((t) => `- ${t}`)].join(', ')}`);
}

// What the files no longer name that n8n keeps: an update merges into what n8n
// has, so taking it out of the files changes nothing there. Not a change.
export function renderPlanKept(resources: { kind: string; localId?: string; name: string; kept?: string[] }[]): string {
  const rows = resources.filter((r) => r.kept?.length);
  if (!rows.length) return '';
  const lines = [notice('\n! the files no longer name these, and n8n keeps them on update:')];
  for (const r of rows) lines.push(dim(`    ${KIND_TO_SINGULAR[r.kind] ?? r.kind}  ${renderResourceId(r)}${r.name}: ${r.kept!.join(', ')}`));
  lines.push(dim('  give each a value in the files to change it on n8n.'));
  return lines.join('\n');
}

// `split`: the plan command's own view — where each difference comes from, and what
// n8n keeps.
function printPlanSummary(state: { summary: any; resources: any[]; orphans?: any[]; ignored?: any[] }, opts: { split?: boolean } = {}): void {
  for (const r of state.resources) {
    if (r.action === 'noop') continue;
    const type = KIND_TO_SINGULAR[r.kind] ?? r.kind;
    console.log(`  ${styleStatus(ACTION_STATUS[r.action])} ${ACTION_SIGN[r.action]} ${type}  ${renderResourceId(r)}${r.name}${renderChangedParts(r)}`);
    const tags = renderPlanTags(r);
    if (tags) console.log(tags);
    const split = opts.split ? renderPlanSplit(r) : '';
    if (split) console.log(split);
  }
  const s = state.summary;
  console.log(`Plan: ${s.create} to create, ${s.update} to update, ${s.delete} to destroy.`);
  const kept = opts.split ? renderPlanKept(state.resources) : '';
  if (kept) console.log(kept);
  // Deleted-locally entities are never destroyed implicitly — say so loudly rather
  // than letting `plan` look like nothing happened.
  const orphansOut = renderPlanOrphans(state.orphans ?? []);
  if (orphansOut) console.log(orphansOut);
  const ignoredOut = renderPlanIgnored(state.ignored ?? []);
  if (ignoredOut) console.log(ignoredOut);
}

// Print an apply result: one line per applied item (and per failure), then a
// summary. Items are looked up from the state's resources for kind/name/action.
// `warning`: a line for stderr, right before the summary.
function printApplied(state: { resources: any[]; applied: { ok: string[]; failed: { localId: string; error: string }[] } | null }, warning?: string): void {
  const a = state.applied; if (!a) return;
  const byId = new Map(state.resources.map((r) => [r.localId, r]));
  for (const localId of a.ok) {
    const r = byId.get(localId);
    const type = KIND_TO_SINGULAR[r?.kind] ?? r?.kind ?? '';
    const act = r?.action ?? 'applied';
    console.log(`  ${styleStatus(ACTION_STATUS[act] ?? 'changed')} ${ACTION_SIGN[act] ?? '~'} ${type}  ${r?.name ?? localId}`);
  }
  for (const f of a.failed) {
    const r = byId.get(f.localId);
    console.error(`  ${styleStatus('failed')} ✗ ${KIND_TO_SINGULAR[r?.kind] ?? ''} ${r?.name ?? f.localId} — ${maskSecrets(f.error)}`);
  }
  if (warning) console.error(warning);
  console.log(`Apply complete: ${a.ok.length} applied, ${a.failed.length} failed.`);
  if (a.failed.length) process.exitCode = 1;
}

// The end of an apply, by `apply` and `restore --apply`. The baseline is refreshed
// to "now" before it is saved — otherwise a retry after a partial failure could see
// this apply's OWN writes as drift. When n8n cannot be read, what it answered to each
// write, which the state already has, has to do. `unconfirmed`: what was published on an
// n8n that does not report whether it runs (see ApplyOptions.onUnconfirmed).
async function finishApply(ctx: EntityContext, done: State, unconfirmed: Set<Resource>): Promise<void> {
  const { writeState } = await import('./engine/state.ts');
  done.serverFacts = await refreshedServerFacts(ctx) ?? done.serverFacts;
  writeState(process.cwd(), ctx.env, done);
  printApplied(done, await unconfirmedWarning(ctx, unconfirmed));
}

// n8n up to 3.6 starts triggers after it has answered without reporting on them, unless
// that is turned off there, which n8c cannot see. n8n 3.7 and later without a report starts
// them before it answers, and refuses a publish that fails: nothing to tell. There only a
// key that may not read the report is worth a word. Nor is there anything to tell when the
// version could not be read: n8c cannot know which of the two this is.
async function unconfirmedWarning(ctx: EntityContext, unconfirmed: Set<Resource>): Promise<string | undefined> {
  if (!unconfirmed.size) return undefined;
  const version = await ctx.n8n!.serverVersion();
  if (version === undefined) return undefined;
  const [major, minor] = version.split('.').map(Number);
  const names = [...unconfirmed].map((r) => `"${r.name}"`).join(', ');
  if (major > 3 || (major === 3 && minor >= 7)) {
    const refused = ctx.n8n!.statusRefused;
    return refused && `  ⚠ n8n refused to tell this API key whether triggers started (${refused}), so n8c could not confirm that these workflows run: ${names}. Check them in n8n, or give the key the scope workflow:read.`;
  }
  return `  ⚠ n8n ${version} does not report through its API whether triggers started (n8n 3.7 and later do), and by default it starts them after it has answered. n8c could not confirm that these workflows run: ${names}. Check them in n8n.`;
}


// True if the n8c root already holds entity files that a `pull` would overwrite or
// prune (so we should confirm before clobbering local edits). Empty/absent → false.
export function dirHasEntities(root: string): boolean {
  for (const kind of ['workflows', 'prompts', 'prompt-contents', 'credentials', 'data-tables']) {
    const dir = join(root, kind);
    if (existsSync(dir) && readdirSync(dir).length > 0) return true;
  }
  return false;
}

// Loudly warn about hardcoded secrets found in exported workflow files — n8c/
// is committed, so an inline token would land in git.
function printSecretWarnings(warnings: string[]): void {
  if (!warnings.length) return;
  console.error(`  ⚠ possible hardcoded secret(s) in exported files (n8c/ is committed — scrub & rotate):`);
  for (const w of warnings) console.error(`    - ${w}`);
}

// What an export left as it is in the files although it differs, and why.
function printKept(kept: Kept[], title: string, force: boolean): void {
  if (!kept.length) return;
  console.log(notice(`! ${title}`));
  for (const k of kept) {
    const why = k.why === undefined ? '' : `kept, because ${k.why}`;
    console.log(`    ${KIND_TO_SINGULAR[k.kind]}  ${renderResourceId(k)}${k.name}: ${maskSecrets([k.what, why].filter(Boolean).join('; '))}`);
  }
  if (!force) console.log(dim('  --force replaces files that differ; it deletes none of these.'));
}

// The code src/ units put into workflow nodes. One that does not build must block
// neither a pull nor a rollback of the files: plan reports the build error.
async function builtUnits(root: string): Promise<Units> {
  try { return { codeByNode: (await buildSources(dirname(root))).codeByNode }; }
  catch (e: any) { return { codeByNode: {}, error: String(e.message).split('\n')[0] }; }
}

// After a restore: the nodes whose restored code a src/<unit> replaces (unitOverrides).
function printUnitOverrides(nodes: string[]): void {
  if (!nodes.length) return;
  const one = nodes.length === 1;
  console.log(notice(`! ${nodes.length} restored ${one ? 'node takes its' : 'nodes take their'} code from a src/ unit, which restore does not roll back — n8n gets the unit's current code:`));
  for (const n of nodes) console.log(`    ${n}`);
  console.log(`  Restore the unit's source too (e.g. with git) to roll that code back, then plan and apply.`);
}

export interface GenerationMember { kind: string; checksum: string; }
export interface Generation { versionId: string; hash: string; kinds: string[]; members: GenerationMember[]; active: boolean; message?: string; }

// Resolve a generation reference: an exact versionId, or a unique generation-hash
// prefix — git-style, so a short hash aliases the (long) versionId.
export function resolveGenerationRef(gens: Generation[], rawRef: string): string {
  // `n8c list` prints `<hash>: <message>`, so a copy-paste easily carries the colon
  // (and stray whitespace) — accept those rather than failing to resolve.
  const ref = rawRef.trim().replace(/:+$/, '');
  const exact = gens.find((g) => g.versionId === ref);
  if (exact) return exact.versionId;
  const hits = gens.filter((g) => g.hash.startsWith(ref));
  if (hits.length === 1) return hits[0].versionId;
  if (hits.length > 1) {
    throw new Error(`ambiguous generation hash "${ref}" (${hits.length} matches):\n`
      + hits.map((h) => `    ${h.hash.slice(0, 12)}  ${h.versionId}${h.message ? '  ' + h.message : ''}`).join('\n')
      + `\n  use a longer prefix or the full versionId.`);
  }
  throw new Error(`no generation matching "${ref}" (see \`n8c list\`)`);
}

// Fold the per-kind versions into generations (releases): the versionId is the
// shared key an `apply` writes across every kind, so grouping by it shows one row
// per release with the kinds it touched.
//
// Each generation gets a short `hash` — the typable id you pass to `restore` /
// `drop`. It mixes the versionId in with the member checksums so it is UNIQUE per
// release: two generations can legitimately hold identical content (a pull, then an
// apply that changed nothing), and a purely content-addressed hash would collide and
// make the reference ambiguous. Newest-first.
export function groupByGeneration(perKind: { kind: string; versions: { versionId: string; isActive: boolean; message?: string; checksum: string }[] }[]): Generation[] {
  const gens = new Map<string, Generation>();
  for (const { kind, versions } of perKind) {
    for (const v of versions) {
      const g = gens.get(v.versionId) ?? { versionId: v.versionId, hash: '', kinds: [], members: [], active: false };
      if (!g.kinds.includes(kind)) g.kinds.push(kind);
      g.members.push({ kind, checksum: v.checksum });
      if (v.isActive) g.active = true;
      if (!g.message && v.message) g.message = v.message;
      gens.set(v.versionId, g);
    }
  }
  return [...gens.values()]
    .map((g) => ({ ...g, hash: checksum([g.versionId, ...g.members.map((m) => `${m.kind}:${m.checksum}`).sort()]) }))
    .sort((a, b) => (a.versionId < b.versionId ? 1 : a.versionId > b.versionId ? -1 : 0));
}

// Render one generation as two lines — the release, then what it contains:
//
//   * 17257ffa: update abc
//       credential b5051dc0 · prompt-content e1910a56 · prompt 0fde0b6a · workflow 17257ffa
//
// The generation hash leads (git-style) — it's the short id you pass to
// `restore` / `drop`. The indented row lists each kind with ITS own checksum, so a
// release is auditable at a glance. `--full` adds the versionId and untruncates
// every hash and the message.
export function renderGeneration(g: Generation, full: boolean): string {
  const short = (s: string) => (full ? s : s.slice(0, 8));
  let msg = g.message ?? '';
  if (!full && msg.length > MSG_MAX) msg = msg.slice(0, MSG_MAX - 1) + '…';
  const head = `${g.active ? active('*') : ' '} ${hash(short(g.hash))}${msg ? ': ' + msg : ''}`
    + (full ? ` ${dim(g.versionId)}` : '');
  const members = g.members
    .slice()
    .sort((a, b) => (KIND_TO_SINGULAR[a.kind] ?? a.kind).localeCompare(KIND_TO_SINGULAR[b.kind] ?? b.kind))
    .map((m) => `${dim(KIND_TO_SINGULAR[m.kind] ?? m.kind)} ${hash(short(m.checksum))}`);
  return `${head}\n    ${members.join(dim(' · '))}`;
}

// Write n8c/n8c.types.ts from the credential types this instance actually uses
// (live docs + whatever n8n can list), so the editor knows each credential's real
// `data` fields. Returns the file path.
async function writeTypesFile(store: any, ctx: any, root: string): Promise<string> {
  await ctx.n8n?.checkVersion?.(); // n8n's refusals below only leave types out
  const { fetchCredentialTypes, renderTypesFile, renderTsconfig } = await import('./engine/types-gen.ts');
  // `init` creates no root and pull writes types before any entity file, so a fresh project has none yet
  mkdirSync(root, { recursive: true });
  const types = new Set<string>();
  for (const d of await store.getLive('credentials')) { const t = (d.body as any)?.type; if (t) types.add(String(t)); }
  try { for (const c of (await ctx.n8n?.listCredentials?.()) ?? []) if (c?.type) types.add(String(c.type)); } catch { /* not listable */ }

  const cwd = process.cwd();
  // Declaring `process` alongside @types/node fails with TS2403, so only ship the
  // ambient shim when the project has no Node types of its own.
  const hasNodeTypes = existsSync(join(cwd, 'node_modules', '@types', 'node'));
  const file = join(root, 'n8c.types.ts');
  writeFileSync(file, renderTypesFile(await fetchCredentialTypes(ctx, [...types]), { declareProcess: !hasNodeTypes }));

  // The entity files import with a `.ts` specifier, which needs
  // allowImportingTsExtensions — give the editor a tsconfig unless one exists.
  const tsconfig = join(cwd, 'tsconfig.json');
  if (!existsSync(tsconfig)) writeFileSync(tsconfig, renderTsconfig(root.slice(cwd.length + 1) || 'n8c'));
  return file;
}

// Every managed kind's version list (real kind keys), the input for generation
// grouping/resolution. prompt-content is skipped on backends that don't serve it.
async function readGenerations(store: any, ctx: any): Promise<{ kind: string; versions: any[] }[]> {
  const kinds = ['workflows', 'prompts', 'credentials', 'dataTables', ...(ctx.promptContentsEnabled === false ? [] : ['promptContents'])];
  return Promise.all(kinds.map(async (kind) => ({ kind, versions: await listEntity(store, entityByKind[kind]) })));
}

function resolveRoot(cwd: string): string {
  let config: any = {};
  try { config = JSON.parse(readFileSync(join(cwd, 'n8c.config.json'), 'utf8')); } catch {}
  return join(cwd, config.root ?? 'n8c');
}

const pkgVersion = packageVersion;

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('n8c')
    .description('Code-first CLI to version n8n workflows, prompts and credentials in a database')
    .version(pkgVersion())
    .option('-e, --env <name>', 'environment (overrides config defaultEnv); its env file must exist and agree with the shell')
    .option('--allow-shell-env', 'with -e: shell variables win over the env file, which may be missing (meant for CI)')
    .option('--pipe', 'raw output — no color/style (for piping/parsing)')
    .option('--debug', 'log every n8n API call (secrets redacted) to stderr');

  const envOf = () => program.opts().env as string | undefined;
  const envOpts = () => ({ allowShellEnv: !!program.opts().allowShellEnv });

  // Enable color per run unless --pipe (anywhere on the line), a non-TTY
  // stdout, or NO_COLOR. Scanning argv keeps --pipe position-independent.
  program.hook('preAction', () => {
    setStyle(!!process.stdout.isTTY && !process.argv.includes('--pipe') && !process.env.NO_COLOR);
    setDebug(process.argv.includes('--debug'));
  });

  // --- init ---
  program.command('init')
    .description('scaffold the project (config/.env/gitignore) and reconcile DB indexes')
    .option('--project-only', 'only scaffold files, skip the DB setup')
    .option('--db-only', 'only reconcile DB indexes / check replica set')
    .option('--agents', 'also write/refresh the n8c section in AGENTS.md so AI agents know how to work this repo')
    .action(async (opts) => {
      const cwd = process.cwd();
      if (!opts.dbOnly) {
        const touched = initProject(cwd);
        console.log(touched.length ? 'project scaffold:\n  ' + touched.join('\n  ') : 'project already scaffolded');
        if (opts.agents) {
          const { renderAgentSection, upsertAgentsMd } = await import('./engine/agent-context.ts');
          let database: string | undefined; let promptContents: boolean | undefined; let root: string | undefined;
          // No config yet renders the generic section; a config that cannot be read is
          // an error (see readConfig) rather than a section describing the wrong setup.
          const cfg = readConfig(cwd);
          if (cfg) {
            // Mirror the runtime default (see context.ts): an absent `database` means sqlite.
            database = cfg.database ?? 'sqlite'; promptContents = database !== 'sqlite'; root = cfg.root;
          }
          const file = join(cwd, 'AGENTS.md');
          const existing = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
          writeFileSync(file, upsertAgentsMd(existing, renderAgentSection({ database, promptContents, root: root ?? 'n8c' })));
          console.log(`AGENTS.md ${existing === undefined ? 'created' : 'updated'} — the n8c section is marker-delimited and safe to re-run`);
        }
      }
      if (!opts.projectOnly) {
        const config: any = readConfig(cwd) ?? {};
        const database = config.database ?? 'sqlite';
        const env = envOf() ?? config.defaultEnv ?? 'default';
        // The same rule as every other command: an explicit -e is strict (see readEnv).
        const vars = readEnv(cwd, { name: env, explicit: envOf() !== undefined, ...envOpts(), database }).values;
        registerConnectionSecrets(vars);
        if (database === 'mongodb' && !vars.MONGO_URI) { console.log('DB setup skipped (no MONGO_URI configured yet)'); return; }
        const { createStore } = await import('./store/factory.ts');
        const store = await createStore(database, vars as any, { collectionPrefix: config.collectionPrefix, collections: config.collections, sqlite: config.sqlite });
        try {
          const r = await initDb(store);
          console.log(`DB indexes reconciled: ${r.indexes.join(', ')}`);
          // Replica-set / transaction warning only applies to Mongo; a sqlite file
          // is always single-writer and transactional.
          if (database === 'mongodb') console.log(r.replicaSet ? 'replica set: OK (transactions supported)' : 'WARNING: not a replica set — apply transactions will fail');
          if (store.capabilities.promptContents === false) console.log('note: runtime prompt-content feature is disabled on this backend');
        } finally { await store.close(); }
      }
    });

  // (build runs automatically inside plan/apply — no public `build` command)

  // --- plan: diff desired files vs live n8n/Mongo → write a state file ---
  program.command('plan')
    .description('diff the files against the environment\'s live n8n and database; write .states/n8c.state.<env>.json (a plan belongs to one environment)')
    .option('--destroy', 'include deletes for what has no file (workflows on n8n, credentials, prompts); read the plan before applying it')
    .action(async (opts) => {
      const { ctx, store, root } = await buildContext(process.cwd(), 'workflows', envOf(), envOpts());
      try {
        const { computePlan, writeState } = await import('./engine/state.ts');
        // Transient only — never written to State/disk (Fix 1: the message can carry
        // the raw n8n response body). Printing it here is the one sanctioned use.
        let listError: string | undefined;
        const state = await computePlan(store, root, ctx, {
          destroy: !!opts.destroy, version: pkgVersion(),
          onCredentialsListError: (message) => { listError = message; },
        });
        printPlanSummary(state, { split: true });
        if (!state.serverListed && ctx.n8n) {
          if (listError) {
            console.log(danger('! could not list credentials on n8n — this plan compared files against the local DB only'));
            console.log(dim('  an expired API key or missing permission will do this; credential drift on n8n is NOT reflected above'));
            console.log(dim(`  n8n said: ${maskSecrets(listError)}`));
          } else {
            // Listing succeeded (so the diff above IS accurate) but the follow-up
            // baseline snapshot failed — a different, narrower degradation. Saying
            // so as "credential drift is NOT reflected" here would be false.
            console.log(danger('! no server baseline recorded for this plan — `apply` will refuse it'));
            console.log(dim('  the diff above is accurate; only the snapshot apply verifies against failed. re-run `n8c plan` to record one'));
          }
        }
        console.log(`state written → ${writeState(process.cwd(), ctx.env, state)}`);
      } finally { await store.close(); }
    });

  // --- apply: execute the saved plan (push then commit, per resource) ---
  program.command('apply')
    .description('execute the saved plan from `n8c plan` (push to n8n, then commit the DB); one that stopped is continued by running it again')
    .option('--force', 'compute a fresh plan and apply it in one step (no saved plan needed, like `terraform apply`)')
    .option('--destroy', 'with --force: include workflow deletes for server-only workflows: archived')
    .option('-m, --message <msg>', 'note recorded on the release (shown in `n8c list`)')
    .option('--no-verify', 're-check nothing on n8n before applying (not recommended)')
    .action(async (opts) => {
      const { ctx, store, root } = await buildContext(process.cwd(), 'workflows', envOf(), envOpts());
      try {
        const { computePlan, readState, desiredBundleChecksum, planMisfit, writeState } = await import('./engine/state.ts');
        const { applyFromState } = await import('./engine/apply-state.ts');
        let state;
        if (opts.force) {
          state = await computePlan(store, root, ctx, { destroy: !!opts.destroy, version: pkgVersion() });
        } else {
          state = readState(process.cwd(), ctx.env);
          const misfit = planMisfit(state, ctx);
          if (misfit) throw new Error(misfit);
          // forbid is not part of the files' checksum, so a plan made before it changed is
          // not stale. Every request carries the API key: the host is checked against the
          // overlay as it is now before n8n is asked anything, as plan does.
          const { overlay } = await readTree(root, ctx, {}, []);
          const host = hostLines(ctx, overlay?.forbid ?? []);
          if (host.length) throw new Error(`this plan cannot be applied (${host.length}), and nothing was changed — correct it and run \`n8c plan\` again:\n` + host.map((p) => `  • ${p}`).join('\n'));
          if (await desiredBundleChecksum(root, ctx) !== state.desiredChecksum) throw new Error('files changed since plan; re-run `n8c plan` (or `n8c apply --force`)');
        }
        printPlanSummary(state); // show what will be applied (with ids) — for a saved plan too, not only --force
        // A retry of a partially-applied plan: the summary above still lists the rows
        // an earlier attempt carried out, but they are stamped and will be skipped.
        const resumed = state.resources.filter((r) => r.appliedAt).length;
        if (resumed) console.log(notice(`! resuming this plan — skipping ${resumed} change(s) an earlier attempt already applied`));

        // Guard against a stale plan: the files are checked via desiredChecksum, but the
        // INSTANCE can move too (someone edits a workflow in the n8n UI, deletes a
        // credential). Re-read and compare only what this apply will write. --force
        // already computed a fresh baseline above, in the same breath, so it skips this.
        if (opts.verify !== false && ctx.n8n && !opts.force) {
          // Fail-safe, never fail-open: if we cannot verify, do not pretend we did.
          // verifyBeforeApply guards BOTH the fresh-facts read and the definitions
          // read, so a store failure on either surfaces as 'stop' here, not a crash.
          const outcome = await verifyBeforeApply(ctx, state);
          if (outcome.decision === 'stop') {
            console.error(danger(`! cannot verify n8n state: ${maskSecrets(String(outcome.error))}`));
            console.error(dim('  re-run with --no-verify to apply without checking'));
            process.exitCode = 1; return;
          }
          if (outcome.decision === 'block') {
            console.error(danger(`! n8n changed since this plan was made (${outcome.drift.length}) — applying would overwrite it`));
            for (const d of outcome.drift) {
              const what = d.change === 'disappeared' ? 'no longer exists on n8n' : 'was modified on n8n';
              const singular = d.kind.endsWith('s') ? d.kind.slice(0, -1) : d.kind;
              console.error(`    ${singular} ${d.name} (${d.id}) ${what}`);
            }
            console.error(dim('  run `n8c plan` again to see the current diff, or --no-verify to apply anyway'));
            process.exitCode = 1; return;
          }
          if (outcome.notice) {
            console.log(notice('! this plan predates state verification — applying without a drift check'));
          }
        }

        writeState(process.cwd(), ctx.env, state);
        const unconfirmed = new Set<Resource>();
        const done = await applyFromState(store, root, ctx, state, {
          message: opts.message, onProgress: (s) => { writeState(process.cwd(), ctx.env, s); },
          onUnconfirmed: (row) => { unconfirmed.add(row); },
        });
        await finishApply(ctx, done, unconfirmed);
      } finally { await store.close(); }
    });

  // --- list: the generation (release) timeline ---
  // A "version" IS a generation: apply/restore/drop always operate on the whole
  // instance, never a single resource — so there is no per-kind listing.
  program.command('list')
    .description('list generation versions (releases), newest first')
    .option('--full', 'show untruncated messages')
    .action(async (opts) => {
      const { ctx, store } = await buildContext(process.cwd(), 'workflows', envOf(), envOpts());
      try {
        for (const gen of groupByGeneration(await readGenerations(store, ctx))) console.log(renderGeneration(gen, !!opts.full));
      } finally { await store.close(); }
    });

  // --- pull: n8n + Mongo → DB, then write the pulled version to files ---
  program.command('pull')
    .description('pull all entities from the environment into the database; the default environment also writes the files (--no-export skips that), any other one writes none')
    .option('--no-export', 'pull into the DB only; do not write files')
    .option('-y, --yes', 'skip the overwrite confirmation (for non-interactive use)')
    .option('--force', 'also write files that pull leaves alone and reports: all of them from an environment that is not the default one, and those that read env or vars or that the overlay changes')
    .option('-m, --message <msg>')
    .action(async (opts) => {
      const { ctx, store, root } = await buildContext(process.cwd(), 'workflows', envOf(), envOpts());
      try {
        const form = refForm(ctx, readConfig(process.cwd()));
        await readTree(root, ctx, {}, []); // an overlay or ID list that cannot be read stops it here
        await assertIdListFor(root, ctx);
        await assertDatabaseForEnv(store, ctx.env);
        // Every environment shares the files: from another one, none is written
        // without --force, and there is nothing to confirm.
        const writes = opts.export !== false && (ctx.isDefaultEnv !== false || !!opts.force);
        // pull rewrites files under the n8c root to mirror n8n's current state —
        // it OVERWRITES and PRUNES entity dirs, so any un-pulled local edits are
        // lost. Confirm first (unless --no-export, --yes, or the root is empty).
        if (writes && !opts.yes && dirHasEntities(root)) {
          if (!process.stdin.isTTY) throw new Error('pull overwrites files under the n8c root (local edits are lost). Re-run with -y/--yes to confirm in a non-interactive shell.');
          const { createInterface } = await import('node:readline/promises');
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          let answer = '';
          console.log(danger("! This overwrites the n8c root with n8n's current state — un-pulled local edits will be lost."));
          try { answer = (await rl.question('Continue? [y/N] ')).trim().toLowerCase(); }
          finally { rl.close(); }
          if (answer !== 'y' && answer !== 'yes') { console.log('pull aborted — nothing changed.'); return; }
        }
        // Phase 1 — fetch every kind's current reality (no versions written yet).
        const groups = Object.entries(GROUP_TO_KIND).filter(([, k]) => !(k === 'promptContents' && ctx.promptContentsEnabled === false));
        const pulled: { g: string; kind: string; desc: any; result: any }[] = [];
        for (const [g, kind] of groups) {
          const desc = entityByKind[kind];
          let result;
          if (kind === 'prompts') {
            const { pullPromptsFromNodes } = await import('./engine/pull-prompts.ts');
            result = await pullPromptsFromNodes(store, root, ctx, form);
          } else {
            result = await pullEntity(store, desc, root, ctx, form);
          }
          pulled.push({ g, kind, desc, result });
        }

        // Map credentials from workflow NODES *after* every pull. The credential
        // pull writes the mapping with replace-semantics from `listCredentials`,
        // which only returns credentials this API key can see — a credential living
        // in another n8n project would be dropped. This pass merges on top, so
        // node-referenced credentials survive and workflow export can resolve them.
        {
          const { mapCredentialsFromWorkflows } = await import('./engine/environment.ts');
          const m = await mapCredentialsFromWorkflows(store, ctx);
          console.log('  ' + info(`↳ mapped ${m.mapped} credential(s) from workflows`));
        }

        // Phase 2 — commit ONE generation for the whole pull (like apply), but only
        // if something actually differs from the currently-active generation.
        const activeGen = groupByGeneration(await readGenerations(store, ctx)).find((x) => x.active);
        const changedKinds = pulled.filter((p) => isKindChanged(activeGen?.members.find((m) => m.kind === p.kind), p.result));
        for (const p of pulled) {
          const { refused, status, docs } = p.result;
          if (refused && ((status !== 404 && status !== 405) || docs.length)) console.log(notice(`! data tables were not pulled: ${maskSecrets(refused)}`));
          if (refused || (p.kind === 'dataTables' && !docs.length && !changedKinds.includes(p))) continue;
          const changed = changedKinds.includes(p);
          console.log(`pulled ${p.g} ${p.result.count} — ${hash(p.result.checksum.slice(0, 8))} — ${changed ? 'changed' : dim('no changes')}`);
        }
        if (changedKinds.length) {
          const { nextVersionId } = await import('./version.ts');
          const generation = nextVersionId();
          await commitPullGeneration(store, generation, pulled.map((p) => p.result), opts.message);
          const gen = groupByGeneration(await readGenerations(store, ctx)).find((x) => x.versionId === generation);
          console.log(ok(`✓ generation ${gen ? gen.hash.slice(0, 8) : generation} created`) + ` ${dim(generation)}`);
        } else {
          console.log(notice('= nothing changed — no new generation'));
        }

        // Phase 3 — write the just-pulled docs to files (straight from what we
        // pulled — no re-read of a stored version). A per-kind failure is reported
        // but never aborts the whole pull (other kinds still export).
        if (opts.export !== false) {
          if (writes) {
            // regenerate types first — the exported files `import type` from it
            try { await writeTypesFile(store, ctx, root); console.log('  ' + info('↳ types regenerated')); }
            catch (e: any) { console.error('  ' + `⚠ types skipped: ${maskSecrets(String(e?.message ?? e))}`); }
          } else console.log('  ' + info(`↳ no file was changed: "${ctx.env}" is not the default environment, and every environment shares the files (--force writes them)`));
          const units = await builtUnits(root);
          const kept: Kept[] = [];
          for (const p of pulled) {
            if (!p.result.count) continue; // n8n has none: the folders stay as they are
            try {
              const done = await exportDocs(p.desc, root, p.result.docs, ctx, { form, units, force: !!opts.force, idList: p.kind === 'workflows' });
              if (writes) console.log('  ' + info(`↳ exported ${p.g} to files`));
              printSecretWarnings(done.warnings);
              kept.push(...done.kept);
            } catch (e: any) {
              console.error('  ' + `⚠ export skipped for ${p.g}: ${maskSecrets(String(e?.message ?? e))}`);
            }
          }
          printKept(kept, writes ? 'left as they are in the files:' : `the files and "${ctx.env}" differ:`, !!opts.force);
        }
      } finally { await store.close(); }
    });

  // --- types: generate n8c/n8c.types.ts (editor-only types) ---
  program.command('types')
    .description('generate n8c/n8c.types.ts — credential field types (from n8n) + entity shapes')
    .action(async () => {
      const { ctx, store, root } = await buildContext(process.cwd(), 'credentials', envOf(), envOpts());
      try { console.log(`types written → ${await writeTypesFile(store, ctx, root)}`); }
      finally { await store.close(); }
    });

  // --- db: dump / restore the whole n8c DB (records + indexes) ---
  const db = program.command('db').description('back up / restore the n8c DB collections');
  db.action(() => db.help());
  db.command('export')
    .description('dump all n8c collections (records + indexes) to a backup file')
    .option('-o, --out <file>', 'output file', 'db.n8c-backup')
    .action(async (opts) => {
      const { store } = await buildContext(process.cwd(), 'workflows', envOf(), envOpts());
      try {
        const { dumpBackup } = await import('./engine/backup.ts');
        const file = await dumpBackup(store.backupDb(), pkgVersion());
        writeFileSync(opts.out, JSON.stringify(file, null, 2) + '\n');
        const docs = Object.values(file.collections).reduce((a, c) => a + c.docs.length, 0);
        console.log(`backed up ${Object.keys(file.collections).length} collections, ${docs} record(s) → ${opts.out}`);
      } finally { await store.close(); }
    });
  db.command('import [file]')
    .description('recreate collections + import records from a backup file (drops existing n8c collections)')
    .action(async (fileArg?: string) => {
      const { store } = await buildContext(process.cwd(), 'workflows', envOf(), envOpts());
      try {
        const { restoreBackup } = await import('./engine/backup.ts');
        const data = JSON.parse(readFileSync(fileArg ?? 'db.n8c-backup', 'utf8'));
        const r = await restoreBackup(store.backupDb(), data);
        console.log(`restored ${r.collections} collections, ${r.docs} record(s), ${r.indexes} index(es)`);
      } finally { await store.close(); }
    });

  // --- create ---
  program.command('create <type>')
    .description('scaffold a workflow|prompt|credential|node')
    .option('--name <name>')
    .option('--description <text>')
    .option('--type <nodeType>', 'node/credential type')
    .option('--key <key>', 'prompt key')
    .option('--workflow <workflowId>', 'target workflow (required for node)')
    .action(async (type: string, opts) => {
      if (!['workflow', 'prompt', 'credential', 'node'].includes(type)) throw new Error(`unknown create type ${type}`);
      const root = resolveRoot(process.cwd());
      const o: any = { name: opts.name, description: opts.description, nodeType: opts.type, key: opts.key, workflowId: opts.workflow };
      if (process.stdin.isTTY && type === 'node' && !o.workflowId) {
        const { createInterface } = await import('node:readline/promises');
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try { o.workflowId = (await rl.question('workflowId: ')).trim(); } finally { rl.close(); }
      }
      const g = createEntity(root, type as any, o);
      console.log(`created ${type} ${g.localId}`);
    });

  // --- restore: roll the whole instance back to a generation version ---
  program.command('restore <generation>')
    .description('roll every kind back to a generation version (rollback); then `plan`/`apply`, or --apply now; writes no file outside the default environment without --force')
    .option('--apply', 'materialize → plan → apply in one shot (incident rollback)')
    .option('--force', 'also write files that restore leaves alone and reports: all of them from an environment that is not the default one, and those that read env or vars or that the overlay changes')
    .action(async (ref: string, opts) => {
      const { ctx, store, root } = await buildContext(process.cwd(), 'workflows', envOf(), envOpts());
      try {
        await assertDatabaseForEnv(store, ctx.env);
        // An apply writes ALL kinds under one shared generation, so resolving the
        // ref (short hash or full versionId) gives one versionId to restore across
        // every kind that generation covers.
        const perKind = await readGenerations(store, ctx);
        const vid = resolveGenerationRef(groupByGeneration(perKind), ref);
        // Every environment shares the files, so from another one none is written
        // without --force; what --apply deployed then would not be the release.
        const writes = ctx.isDefaultEnv !== false || !!opts.force;
        if (opts.apply && !writes) throw new Error(`restore --apply deploys the files it restored, and from "${ctx.env}", which is not the default environment, restore writes no file without --force — add --force`);
        if (opts.apply) {
          // Before any file changes. A host the overlay forbids is asked nothing: the plan refuses it.
          const { overlay } = await readTree(root, ctx, {}, []);
          if (!hostLines(ctx, overlay?.forbid ?? []).length) await ctx.n8n?.checkVersion();
        }
        // Every kind is worked out before the first file changes, and all are written
        // in one go: a rollback that stops halfway would leave no release at all.
        const units = await builtUnits(root);
        const opt = { form: refForm(ctx, readConfig(process.cwd())), units, force: !!opts.force };
        const plans: ExportPlan[] = [];
        for (const { kind, versions } of perKind) {
          if (!versions.some((v: any) => v.versionId === vid)) continue; // not part of this generation
          plans.push(await planVersion(store, entityByKind[kind], root, vid, ctx, opt));
        }
        writeExport(root, plans);
        const kept = plans.flatMap((p) => p.kept);
        if (!writes) {
          console.log(notice(`! nothing was restored: "${ctx.env}" is not the default environment, and every environment shares the files — --force writes them`));
          printKept(kept, 'the files and the release differ:', false);
          return;
        }
        for (const p of plans) {
          printSecretWarnings(p.warnings);
          console.log(`restored ${KIND_TO_SINGULAR[p.kind]} → files.`);
          if (p.kind !== 'workflows') continue;
          const restored = (await store.getVersion(p.kind, vid)).filter((d) => p.holds.includes(d.localId));
          printUnitOverrides(unitOverrides(restored, units.codeByNode));
        }
        printKept(kept, 'not restored:', !!opts.force);
        console.log(`generation ${hash(ref)} (${vid}) restored${kept.length ? ', except what is listed above' : ''}.`);
        if (!opts.apply) { console.log('Run `n8c plan` to preview, `n8c apply` to deploy.'); return; }
        // What restore left alone still holds its current version: applying now would
        // deploy that, not the release's, under the name of a rollback.
        if (kept.length && !opts.force) {
          console.error(danger("! restore --apply stopped before it planned or applied anything: applying now would deploy the current files of what is listed above, not the release's."));
          console.error(`  The files restore wrote stay written. Run \`n8c restore ${ref} --apply --force\`, or edit those files by hand, then run \`n8c plan\` and \`n8c apply\`.`);
          process.exitCode = 1; return;
        }
        const { computePlan, writeState } = await import('./engine/state.ts');
        const { applyFromState } = await import('./engine/apply-state.ts');
        const state = await computePlan(store, root, ctx, { destroy: false, version: pkgVersion() });
        printPlanSummary(state);
        writeState(process.cwd(), ctx.env, state);
        // Saved as it goes, as by apply: a create whose answer is lost is looked up next time.
        const unconfirmed = new Set<Resource>();
        const done = await applyFromState(store, root, ctx, state, {
          message: `restore ${ref}`, onProgress: (s) => { writeState(process.cwd(), ctx.env, s); },
          onUnconfirmed: (row) => { unconfirmed.add(row); },
        });
        await finishApply(ctx, done, unconfirmed);
      } finally { await store.close(); }
    });

  // --- refs: how the files name other workflows ---
  const refs = program.command('refs').description('workflow references in the files');
  refs.action(() => refs.help());
  refs.command('convert')
    .description('replace raw n8n workflow IDs in the files with {{n8c:workflow:<localId>}}, then set workflowRefs to "token"; asks no n8n')
    .option('--dry-run', 'change nothing; print what would change in each file')
    .action(async (opts) => {
      // It reads only the stored n8n IDs, so it makes no database where there is none.
      const missingDatabase = `no database yet: refs convert reads the n8n IDs stored there — run \`n8c${envOf() === undefined ? '' : ` -e ${envOf()}`} pull\` first`;
      const { ctx, store, root } = await buildContext(process.cwd(), 'workflows', envOf(), { ...envOpts(), missingDatabase });
      try {
        const { convertRefs, withTokenRefs } = await import('./engine/refs-convert.ts');
        refForm(ctx, readConfig(process.cwd())); // a workflowRefs that is neither value is an error here too
        const r = await convertRefs(root, ctx, { dryRun: !!opts.dryRun });
        const section = (title: string, lines: string[]) => { if (lines.length) console.log([notice(`! ${title}:`), ...lines.map((l) => `    ${maskSecrets(l)}`)].join('\n')); };
        const n = r.files.length;
        console.log(n ? ok(`${opts.dryRun ? 'would convert' : 'converted'} ${n} file${n > 1 ? 's' : ''}:`) : 'no ID to convert.');
        for (const f of r.files) {
          console.log(`    ${f.file}: ${f.edits.length} ID${f.edits.length > 1 ? 's' : ''}`);
          if (opts.dryRun) for (const e of f.edits) console.log(dim(`        line ${e.line}: ${e.from} → ${e.to}`));
        }
        section('skipped, because their source workflow is excluded in this environment', r.skipped);
        section('put back as it was', r.putBack);
        section('not converted, because the files cannot be evaluated', r.unread);
        section('raw IDs that are left: write the token there by hand', r.left);
        section('IDs that match no workflow here, left as they are', r.unknown);
        if (opts.dryRun) { console.log('nothing was changed. A real run also checks that each file still gives the same, and puts back one that does not.'); return; }
        if (r.putBack.length) process.exitCode = 1;
        if (r.putBack.length || r.unread.length) {
          console.log(notice('workflowRefs was not changed: fix the files above and run this again, or set it to "token" in n8c.config.json yourself.'));
          return;
        }
        const file = join(process.cwd(), 'n8c.config.json');
        const before = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
        const after = withTokenRefs(before);
        if (after !== before) writeFileSync(file, after);
        console.log(ok('n8c.config.json: workflowRefs is now "token"'));
      } finally { await store.close(); }
    });

  // --- drop: delete one or more versions from history ---
  program.command('drop <generations...>')
    .description('delete generation versions from history (each drops across every kind); live docs untouched')
    .action(async (refs: string[]) => {
      const { ctx, store } = await buildContext(process.cwd(), 'workflows', envOf(), envOpts());
      try {
        // Resolve each ref (short hash or full versionId) to a generation, then
        // delete it across every kind it covers.
        const perKind = await readGenerations(store, ctx);
        const gens = groupByGeneration(perKind);
        const targets = refs.map((ref) => {
          const vid = resolveGenerationRef(gens, ref);
          return gens.find((g) => g.versionId === vid)!;
        });
        // Hard guard: the active generation is the deploy/rollback baseline and can
        // NEVER be dropped. Switch the baseline first (`n8c restore <other>` or a
        // fresh `n8c apply`), then drop the old one.
        const active = targets.filter((g) => g.active);
        if (active.length) {
          throw new Error(`cannot drop the active generation: ${active.map((g) => g.hash.slice(0, 8)).join(', ')}\n` +
            `the active generation is the deploy/rollback baseline — make another one active first (\`n8c restore <other>\` or a new \`n8c apply\`), then drop this one.`);
        }
        for (const g of targets) {
          for (const kind of g.kinds) await store.withTransaction((s) => store.dropVersion(kind, g.versionId, s));
          console.log(`dropped generation ${hash(g.hash.slice(0, 8))} (${g.versionId})`);
        }
        console.log(dim(`${targets.length} generation(s) dropped`));
      } finally { await store.close(); }
    });

  // --- ctl: the server n8n runs on. Its own parser reads everything after `ctl` (runCli hands
  // it over before commander parses); this entry is reached only with options before `ctl`. ---
  program.command('ctl')
    .description('install and operate the n8n server this runs on, as root (`n8c ctl --help` lists its commands)')
    .helpOption(false)
    .allowUnknownOption()
    .allowExcessArguments()
    .argument('[args...]')
    .action(() => {
      console.error('error: n8c ctl takes no n8c option before it (-e, --allow-shell-env, --pipe, --debug); run n8c ctl ...');
      process.exitCode = 2;
    });

  // --- mcp: stdio server exposing pull/plan/apply/list/restore as agent tools ---
  program.command('mcp')
    .description('start an MCP (stdio) server exposing pull/plan/apply/list/restore as agent tools')
    .action(async () => {
      const { startMcpServer } = await import('./mcp/server.ts');
      // argv[1] is this CLI entry (src/cli.ts in dev, dist/cli.js installed) —
      // spawning it per tool call keeps MCP behaviour identical to the terminal.
      startMcpServer({ version: pkgVersion(), cliPath: process.argv[1] });
    });

  // An unknown command → error + help, non-zero exit. (No-args help is handled
  // at the entry point so it doesn't clash with this handler.)
  program.showHelpAfterError();
  program.on('command:*', (operands: string[]) => {
    console.error(`error: unknown command '${operands[0]}'\n`);
    program.outputHelp();
    process.exitCode = 1;
  });

  return program;
}

function isEntryPoint(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try { return pathToFileURL(realpathSync(arg)).href === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href; }
  catch { return false; }
}

// Runs the CLI on `argv` (node, script, arguments...). The npm entry (below) and the server
// binary (src/server.ts) both start here.
export async function runCli(argv: string[]): Promise<void> {
  // `n8c ctl ...` is the server tool: it reads its own arguments, with its own exit codes, and
  // loads none of the rest of n8c.
  if (argv[2] === 'ctl') {
    const { runCtl } = await import('./ctl/main.ts');
    return await runCtl(argv.slice(3)); // ends the process with ctl's exit code
  }
  const program = buildProgram();
  // --pipe / --debug are global and position-independent: strip them before parsing
  // so they're accepted after any subcommand (the preAction hook reads process.argv).
  const args = argv.filter((a) => a !== '--pipe' && a !== '--debug');
  if (args.slice(2).length === 0) { program.outputHelp(); process.exit(0); } // no command → help
  // Last line of defence: whatever escaped, no registered secret reaches the terminal.
  await program.parseAsync(args).catch((e) => { console.error(maskSecrets(String(e?.message ?? e))); process.exit(1); });
}

if (isEntryPoint()) await runCli(process.argv);
