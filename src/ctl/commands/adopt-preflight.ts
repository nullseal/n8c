/**
 * What `adopt` reads and checks before it changes anything: the running n8n that somebody installed by
 * hand, its settings and secrets, its Postgres, and every place install will write to.
 *
 * Secrets: the encryption key and the database password are kept in memory (`OldSecrets`) for the two
 * files that adopt writes. No message, plan line or record holds them, nor any other value whose name
 * or form says that it may be one (`shown`).
 */
import { posix } from "node:path";
import { ALL_INTERFACES } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { DB_PASSWORD_KEY, N8N_ENV_PATH } from "../core/db-password.ts";
import { usedKb } from "../core/disk.ts";
import { lastLines } from "../core/exec.ts";
import { looksSecret, nameProblem, withoutAdvice } from "../core/extra-env.ts";
import { parseDotenv, parseEnviron, parsePs, parseSsProcesses, type Proc } from "../core/host-probe.ts";
import type { FileOptions, Runner } from "../core/runner.ts";
import { OPERATOR_SECRETS_PATH, readOperatorSecrets } from "../core/secrets.ts";
import type { Adoption, StateStore } from "../core/state.ts";
import { UNIT_DIR } from "../core/systemd.ts";
import { backupUnitsProblem } from "../modules/backup.ts";
import {
  changedBySystemd,
  installedN8nVersion,
  N8N_BIN,
  N8N_CONFIG_DIR,
  N8N_HOME,
  N8N_KEY_PATH,
  N8N_PACKAGE_DIR,
  npmReady,
  npmSpaceNeeds,
  otherVersionMessage,
} from "../modules/n8n.ts";
import { type PostgresFacts, postgresFacts, sqlIdent } from "../modules/postgres.ts";
import { installedNode, parseProperties, SWAP_FILE, swapListed } from "../modules/system.ts";
import { type EnvConfig, n8nEnv, templateSetting, webhookUrlName } from "../templates/n8n.ts";
import { n8nTooOld, OLDEST_N8N } from "../core/version.ts";
import { isRoot, spaceProblems } from "./backup.ts";
import {
  ALL,
  hasUserInfo,
  N8N_PREFIX,
  type N8nFacts,
  n8nUserFolder,
  n8nRole,
  readN8n,
  readOwnedFile,
} from "./discover.ts";
import { installSteps, preflight } from "./install.ts";

export const CTL_UNIT = "n8n.service";
export const CTL_UNIT_PATH = `${UNIT_DIR}/${CTL_UNIT}`;
/** What this version takes over, for the refusals of anything else. */
const SCOPE = "this version takes over an n8n from npm that a systemd unit runs";
const MOVE = "`n8c ctl export` moves the data to a clean host instead (docs/ctl/export.md)";
const BY_HAND = "docs/ctl/discover.md, section 4, says what can be moved by hand";

/** The commands that read an n8n of somebody else's; the messages of the shared checks name the one that runs. */
export type Reader = "adopt" | "export";

export interface OldSecrets {
  key: string;
  password: string;
}

/** What happens to each setting of the old n8n; only names, but for `changed`. */
export interface SettingsPlan {
  /** `NAME: "old" -> "new"`, secrets as `set`. */
  changed: string[];
  carried: string[];
  added: string[];
  dropped: string[];
}

export interface AdoptPlan {
  problems: string[];
  /** Set when there are no problems. */
  adoption?: Adoption;
  /** Set for a run that has yet to stop the old n8n. */
  fresh?: {
    secrets: OldSecrets;
    /** The `.env` in n8n's working folder, for the safety copy. */
    /** The settings files that the safety copy takes: their place there -> their text, with secrets. */
    settingsFiles: Map<string, string>;
    /** The files of `adoption.files`, in the same order. */
    contents: string[];
    settings: SettingsPlan;
    /** Carried settings that name a path outside n8n's own folder, which the user n8n must reach. */
    pathSettings: string[];
    /** `memory limits: old -> new`, or null when they stay. */
    memory: string | null;
    postgres: PostgresFacts;
    /** The user the old n8n runs as. */
    runsAs: string;
    filesKb: number;
    node: string | null;
  };
}

/** A state store that takes n8n and Postgres for n8c's, as they will be when install runs. */
function adoptedState(state: StateStore): StateStore {
  const has: StateStore["has"] = async (c) => {
    const recorded = await state.has(c); // also for these two: a broken state file must show
    return c === "n8n" || c === "postgres" || recorded;
  };
  return Object.assign(Object.create(state) as StateStore, { has });
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/**
 * What install would refuse once n8n and Postgres count as n8c's: its preflight, and what its steps
 * would find out only later, when the old n8n is stopped already.
 */
export async function installProblems(ctx: InstallContext): Promise<string[]> {
  const as: InstallContext = { ...ctx, state: adoptedState(ctx.state) };
  // Another n8n in ctl's place gets adopt's own message (`packageProblems`).
  const v = await installedN8nVersion(ctx.runner);
  const other = v === null ? null : otherVersionMessage(v, ctx.cfg.n8n.version);
  const problems = await preflight(as);
  for (const step of installSteps(as)) {
    // The user n8n may still have another home, which adopt changes (`userProblems`).
    if (step.name === "n8n user") continue;
    try {
      await step.check();
    } catch (e) {
      problems.push(message(e));
    }
  }
  const { runner, cfg, state } = ctx;
  const swaps = await runner.readFile("/proc/swaps").catch(() => "");
  // The swap step says this only while it runs.
  if (
    cfg.system.swapSize !== 0 && !swapListed(swaps, SWAP_FILE) && await runner.exists(SWAP_FILE) &&
    !(await state.has("swap"))
  ) {
    problems.push(
      `${SWAP_FILE} exists but was not created by n8c; remove it or set system.swapSize: 0`,
    );
  }
  const units = await backupUnitsProblem(ctx);
  if (units) problems.push(units);
  try {
    if (await installedNode(runner) !== null && !(await npmReady(runner))) {
      problems.push("npm not found, but Node.js is installed; install npm for it first");
    }
  } catch (e) {
    problems.push(message(e));
  }
  return [...new Set(problems)].filter((p) => p !== other);
}

/** The config values that the preflight compares with the old n8n. */
function checkedValues(ctx: InstallContext): Record<string, string | number> {
  const { n8n, postgres } = ctx.cfg;
  return {
    "n8n.version": n8n.version,
    "n8n.domain": n8n.domain,
    "n8n.port": n8n.port,
    "n8n.listenAddress": n8n.listenAddress,
    "postgres.database": postgres.database,
    "postgres.user": postgres.user,
  };
}

/** n8n's defaults of the two settings that decide which tables it reads. */
const TABLE_SETTINGS = { DB_POSTGRESDB_SCHEMA: "public", DB_TABLE_PREFIX: "" };

/** The extra settings of the config and the secrets file; empty when the file cannot be read. */
async function extraOf(ctx: InstallContext): Promise<{
  all: Record<string, string>;
  secret: Record<string, string>;
}> {
  // installProblems reports a file that cannot be read.
  const secret = (await readOperatorSecrets(ctx.runner).catch(() => null))?.n8nEnv ?? {};
  return { all: { ...ctx.cfg.n8n.env, ...secret }, secret };
}

const WHERE = `n8n.env of the config or n8nEnv of ${OPERATOR_SECRETS_PATH}`;

/**
 * The preflight of a run that goes on after the old n8n was stopped. The old process is gone, so what
 * it showed is not read again: its key and password are in ctl's files already, and the config must
 * still hold the values that were compared with it.
 */
async function resumePlan(ctx: InstallContext, a: Adoption): Promise<AdoptPlan> {
  const { runner } = ctx;
  const problems: string[] = [];
  const extra = await extraOf(ctx);
  const now: Record<string, string | number> = {
    ...checkedValues(ctx),
    ...tableSettings((name) => extra.all[name]),
  };
  for (const [name, was] of Object.entries(a.checked)) {
    if (now[name] === was) continue;
    problems.push(
      `${name} was ${JSON.stringify(was)} when the adopt began, and is ${JSON.stringify(now[name])} ` +
        "now; put it back, or go back with `sudo n8c ctl adopt --undo` and adopt again",
    );
  }
  if (!a.inPlace) {
    const source = await real(runner, `${a.userFolder}/.n8n`);
    problems.push(...oldFolderProblems(await pathSettings(ctx), extra.all, a.userFolder, source));
  }
  for (const path of [N8N_KEY_PATH, N8N_ENV_PATH]) {
    if (await runner.exists(path)) continue;
    problems.push(
      `${path} is missing, which the first run had written; go back with ` +
        "`sudo n8c ctl adopt --undo` and adopt again",
    );
  }
  problems.push(...await installProblems(ctx));
  return problems.length > 0 ? { problems } : { problems, adoption: a };
}

function tableSettings(get: (name: string) => string | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(TABLE_SETTINGS).map(([name, standard]) => [name, get(name) || standard]),
  );
}

export interface PathSetting {
  name: string;
  path: string;
}

/** The endpoint names may start with a slash and are no paths. */
const noPath = (name: string) => name.startsWith("N8N_ENDPOINT_") || name === "N8N_PATH";

/**
 * The absolute paths in the extra settings, links followed; a setting may hold a list of them, quoted or
 * as JSON, or options such as `--require=<path>`.
 */
export async function pathSettings(ctx: InstallContext): Promise<PathSetting[]> {
  return await pathsIn(ctx.runner, (await extraOf(ctx)).all);
}

/** The same for any settings. */
export async function pathsIn(runner: Runner, extra: Record<string, string>): Promise<PathSetting[]> {
  const out: PathSetting[] = [];
  for (const [name, value] of Object.entries(extra)) {
    if (noPath(name)) continue;
    for (const p of new Set([...value.split(/[\s;,:]+/), ...value.split(/[\s;,:="'`()[\]{}\\]+/)])) {
      if (!/^\/[^/]/.test(p)) continue;
      const path = posix.normalize(p);
      out.push({ name, path }, { name, path: await real(runner, path) });
    }
  }
  return out;
}

/** The names of the extra settings with a path that counts from n8n's working folder, `./x` or `../x`. */
export const relativeSettings = (extra: Record<string, string>) =>
  Object.keys(extra).filter((name) =>
    !noPath(name) && extra[name].split(/[\s;,:="'`()[\]{}\\]+/).some((p) => /^\.\.?\//.test(p))
  );

export const under = (path: string, folder: string) =>
  path.replace(/\/$/, "") === folder || path.startsWith(`${folder}/`);

/** The names of the settings with a path in one of `folders`. */
export const namesUnder = (paths: PathSetting[], ...folders: string[]) => [
  ...new Set(paths.filter((p) => folders.some((f) => under(p.path, f))).map((p) => p.name)),
];

/**
 * A carried setting that points into the old `.n8n` would have the new n8n write into the folder that
 * is the way back, and that the operator removes one day.
 */
function oldFolderProblems(
  paths: PathSetting[],
  settings: Record<string, string>,
  userFolder: string,
  source: string,
): string[] {
  const folders = [`${userFolder}/.n8n`, source];
  // Also in the middle of a longer value, in whatever form that has.
  const inside = Object.entries(settings).filter(([name, value]) =>
    !noPath(name) && folders.some((f) => mentions(value.replace(/\/{2,}/g, "/"), f))
  ).map(([name]) => name);
  return [...new Set([...namesUnder(paths, ...folders), ...inside])].map((name) =>
    `${name} in ${WHERE} points into n8n's old folder ${userFolder}/.n8n, which the new n8n no longer ` +
    `uses; point it at the same place under ${N8N_HOME}/.n8n, or take it out when it is n8n's default`
  );
}

/** Whether `text` holds the path `folder` or one below it, and not a longer name that only has it inside. */
const mentions = (text: string, folder: string) => movePath(text, folder, "") !== text;

/** `text` with the path `to` for every `from` that `mentions` finds. */
export function movePath(text: string, from: string, to: string): string {
  const partOfName = /[\w.~-]/;
  let out = "";
  let at = 0;
  for (let i = text.indexOf(from); i !== -1; i = text.indexOf(from, i + 1)) {
    if (partOfName.test(text[i - 1] ?? " ") || partOfName.test(text[i + from.length] ?? " ")) continue;
    out += text.slice(at, i) + to;
    at = i + from.length;
  }
  return out + text.slice(at);
}

/** What the old n8n is, as far as it could be read; the parts fill it in one after the other. */
export interface Old {
  reader: Reader;
  facts: N8nFacts;
  pid: number;
  procs: Proc[];
  /** Every variable of the process and its `.env`; the process's own win, as they do for n8n. */
  settings: Map<string, string>;
  /** A setting's value; undefined when it is not set or empty, which n8n takes for the same. */
  get: (name: string) => string | undefined;
}

/**
 * The full preflight, for a run that has yet to stop the old n8n. `mark` is the unfinished adoption
 * that an earlier run left in that state; its safety copy is kept.
 */
async function freshPlan(ctx: InstallContext, mark: Adoption | null): Promise<AdoptPlan> {
  const { runner, cfg } = ctx;
  const extra = await extraOf(ctx);
  const problems: string[] = [];
  // What an adoption left that was undone, or that this run goes on with, is adopt's own.
  const ours = mark !== null ||
    await ctx.state.adoptionUndoneAt().catch(() => null) !== null; // installProblems says why
  const found = await readOld(runner, "adopt", problems);
  if (found === null) {
    problems.push(...await installProblems(ctx));
    return { problems };
  }
  const { old, dotenv } = found;
  const { get, facts } = old;

  const unit = await unitFacts(runner, old, problems);
  settingsProblems(ctx, old, extra.all, problems);
  const password = passwordOf(old, problems);
  const postgres = await postgresFacts(
    runner,
    cfg,
    password,
    tableSettings(get).DB_POSTGRESDB_SCHEMA,
  );
  problems.push(...postgres.problems);
  const runsAs = await userOf(runner, old.pid);
  const folder = await folderFacts(runner, old, runsAs, ours, problems);
  const paths = folder === null || folder.inPlace ? [] : await pathSettings(ctx);
  if (folder && !folder.inPlace) {
    problems.push(...oldFolderProblems(paths, extra.all, folder.path, folder.source));
  }
  const key = folder === null ? null : await keyOf(runner, old, folder.source, problems);
  if (key !== null) problems.push(...await keyFileProblems(runner, key));
  const oldHome = await userProblems(runner, old, unit?.name ?? null, problems);
  problems.push(...await packageProblems(ctx, facts));
  problems.push(...await installProblems(ctx));

  // Only a host that is fine otherwise is asked for its sizes.
  if (problems.length === 0) {
    problems.push(...await diskProblems(ctx, facts, folder!, postgres));
  }
  const contents: string[] = [];
  for (const f of unit?.files ?? []) contents.push(await runner.readFile(f.path));
  const at = ctx.now();
  const copy = mark?.copy ?? `${cfg.backup.directory}/adopt-${stampOf(at)}`;
  const files = (unit?.files ?? []).map((f) => ({ ...f, kept: `${copy}/unit${f.path}` }));
  const settingsFiles = new Map<string, string>();
  const envFiles: Adoption["envFiles"] = [];
  const inCwd = dotenv === null ? null : await dotenvPath(runner, old.pid);
  for (const f of unit?.envFiles ?? []) {
    const st = await runner.stat(f.path);
    if (st?.isFile) {
      const kept = `${copy}/env${f.path}`;
      settingsFiles.set(kept, await runner.readFile(f.path));
      envFiles.push({ ...f, kept, mode: st.mode, owner: `${st.owner}:${st.group}` });
    } else if (f.optional) {
      envFiles.push({ ...f, kept: null, mode: 0o600, owner: "root:root" });
    } else {
      problems.push(
        `${f.path}, from which ${unit!.name} reads n8n's settings, is ${
          st === null ? "gone" : "not a regular file"
        }, so the old n8n could not start again and there would be no way back; put it back first`,
      );
    }
  }
  if (inCwd !== null && !envFiles.some((f) => f.path === inCwd)) {
    const st = await runner.stat(inCwd);
    settingsFiles.set(`${copy}/dotenv`, dotenv!);
    envFiles.push({
      path: inCwd,
      optional: false,
      kept: `${copy}/dotenv`,
      mode: st?.mode ?? 0o600,
      owner: st === null ? "root:root" : `${st.owner}:${st.group}`,
    });
  }
  if (mark !== null) problems.push(...await markProblems(runner, mark, unit?.name ?? "", files, contents));
  if (problems.length > 0) return { problems };

  const secrets = { key: key!, password: password! };
  const { database, user } = cfg.postgres;
  // What an earlier adoption changed and its way back left so: this one's way back names it too.
  const before = await ctx.state.adoptionLeft();
  const left = before?.database === database && before.user === user ? before : null;
  const both = (...lists: (string[] | undefined)[]) => [...new Set(lists.flatMap((l) => l ?? []))];
  const adoption: Adoption = {
    startedAt: mark?.startedAt ?? at.toISOString(),
    unit: unit!.name,
    enabled: unit!.enabled,
    files,
    version: cfg.n8n.version,
    packageDir: facts.packageDir!,
    port: facts.port,
    userFolder: folder!.path,
    inPlace: folder!.inPlace,
    stopMs: unit!.stopMs,
    startMs: unit!.startMs,
    oldHome,
    folders: mark?.folders ?? await foldersAsTheyAre(runner),
    // The safety copy is the first run's, so what it holds is what that run found.
    envFiles: mark?.envFiles ?? envFiles,
    rights: both(left?.rights, postgres.lostRights),
    oldOwner: postgres.otherOwner ?? left?.oldOwner ?? null,
    // The first run may have added it already.
    packages: both(mark?.packages, left?.packages, postgres.adds),
    loginRules: both(left?.loginRules, postgres.loginRules),
    copy,
    checked: { ...checkedValues(ctx), ...tableSettings(get) },
    stage: "prepare",
    filesCopied: false,
    undoing: false,
  };
  return {
    problems,
    adoption,
    fresh: {
      secrets,
      settingsFiles,
      contents,
      settings: await settingsPlan(runner, cfg, old, folder!.path, runsAs!.home, {
        ...secrets,
        smtpPassword: (await readOperatorSecrets(runner)).smtpPassword,
      }, extra),
      pathSettings: [...new Set([...paths.map((p) => p.name), ...relativeSettings(extra.all)])],
      memory: memoryLine(unit!, { memoryHigh: cfg.n8n.memoryHigh, memoryMax: cfg.n8n.memoryMax }),
      postgres,
      runsAs: runsAs!.name,
      filesKb: folder!.inPlace ? 0 : await usedKb(runner, folder!.source),
      node: (await installedNode(runner))?.text ?? null,
    },
  };
}

/** The preflight of `adopt`; `mark` is the unfinished adoption it goes on with, if any. */
export async function adoptPreflight(ctx: InstallContext, mark: Adoption | null): Promise<AdoptPlan> {
  if (!(await isRoot(ctx.runner))) return { problems: ["adopt must run as root (use sudo)"] };
  return mark?.stage === "switch" ? await resumePlan(ctx, mark) : await freshPlan(ctx, mark);
}

/** 20261213T030000Z, as in the names of backups. */
export function stampOf(at: Date): string {
  return at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/**
 * The unit's files must be the ones in the safety copy of the first run: the way back puts those back.
 * A new copy would not do either, since the database dump belongs to the same run.
 */
async function markProblems(
  runner: Runner,
  mark: Adoption,
  unit: string,
  files: Adoption["files"],
  contents: string[],
): Promise<string[]> {
  const same = mark.unit === unit && mark.files.length === files.length &&
    (await Promise.all(files.map(async (f, i) =>
      mark.files[i].path === f.path &&
      await runner.readFile(f.kept).catch(() => null) === contents[i]
    ))).every((x) => x);
  return same ? [] : [
    `n8n's unit has changed since the adopt that began at ${mark.startedAt} copied it to ` +
    `${mark.copy}; run \`sudo n8c ctl adopt --undo\`, then adopt again`,
  ];
}

// ------------------------------------------------------------------ the running n8n

/** Null, with the reason in `problems`, when there is no one n8n on this host to read. */
export async function readOld(
  runner: Runner,
  reader: Reader,
  problems: string[],
): Promise<{ old: Old; dotenv: string | null } | null> {
  const ps = await runner.run("ps", ["-eo", "pid=,args="]);
  const ss = await runner.run("ss", ["-Htlnp"]);
  const procs = ps.code === 0 && !ps.timedOut ? parsePs(ps.stdout) : null;
  const mains = (procs ?? []).filter((p) => n8nRole(p.args) === "main");
  if (procs === null) {
    problems.push("could not see whether n8n runs, as `ps` gave no answer; run " +
      `${reader} again`);
    return null;
  }
  if (mains.length === 0) {
    problems.push(
      `no running n8n was found; ${reader} reads n8n's settings from the running process, so start it and ` +
        `run ${reader} again`,
    );
    return null;
  }
  if (mains.length > 1) {
    problems.push(
      `${mains.length} n8n processes run here (pids ${mains.map((p) => p.pid).join(", ")}); ${
        reader === "adopt" ? "adopt takes over" : "export takes"
      } the only n8n of a host: stop and disable the others first`,
    );
    return null;
  }
  // discover's notes are about its template; what matters here is asked again below.
  const facts = await readN8n(runner, procs, parseSsProcesses(ss.stdout), []);
  const pid = mains[0].pid;
  if (facts.container) {
    problems.push(`n8n (pid ${pid}) runs in a container; ${
      reader === "adopt" ? SCOPE : "export takes an n8n from npm that runs on the host itself"
    }. ${BY_HAND}`);
    return null;
  }

  const environ = parseEnviron(await runner.readFile(`/proc/${pid}/environ`).catch(() => ""));
  if (environ.size === 0) {
    problems.push(`the environment of n8n (pid ${pid}) could not be read; run ${reader} again`);
    return null;
  }
  const dotenv = await readOwnedFile(runner, `/proc/${pid}/cwd/.env`);
  if (dotenv.kind !== "file" && dotenv.kind !== "missing") {
    problems.push(
      `${await dotenvPath(runner, pid)}, which n8n reads at start, could not be read (${
        dotenv.kind === "unreadable" ? dotenv.error : dotenv.kind
      }), so n8n's settings are not known for sure; make it a regular file of at most 1 MiB, restart ` +
        `n8n and run ${reader} again`,
    );
  }
  const text = dotenv.kind === "file" ? dotenv.text : null;
  const settings = new Map([...parseDotenv(text ?? ""), ...environ]);
  const get = (name: string) => settings.get(name) || undefined;
  return { old: { reader, facts, pid, procs, settings, get }, dotenv: text };
}

async function dotenvPath(runner: Runner, pid: number): Promise<string> {
  const cwd = (await runner.run("readlink", [`/proc/${pid}/cwd`])).stdout.trim();
  return posix.join(cwd, ".env");
}

interface UnitFacts {
  name: string;
  enabled: boolean;
  envFiles: { path: string; optional: boolean }[];
  /** As systemd prints them: bytes, or `infinity` for none. */
  memoryHigh: string;
  memoryMax: string;
  stopMs: number;
  startMs: number;
  files: { path: string; mode: number; owner: string }[];
}

/** A program that only starts n8n; one that runs others too (pm2) would take them down with it. */
const STARTER = /^(\S*\/)?((ba|da|z|k)?sh|npm|npx)(\s|$)/;

const SYSTEMD_DEFAULT = "1min 30s";
const SPAN: Record<string, number> = {
  us: 0.001,
  ms: 1,
  s: 1000,
  min: 60_000,
  h: 3600_000,
  d: 86400_000,
  w: 7 * 86400_000,
};

/** The milliseconds of a time as systemd prints it, `1min 30s`; null for `infinity` or a longer unit. */
function timespan(text: string): number | null {
  let ms = 0;
  for (const part of text.trim().split(/\s+/)) {
    const m = /^([\d.]+)([a-z]+)$/.exec(part);
    if (!m || !(m[2] in SPAN)) return null;
    ms += Number(m[1]) * SPAN[m[2]];
  }
  return ms;
}

/** The settings files a unit names, in its order: what `systemctl show` prints of `EnvironmentFiles`. */
export function environmentFiles(shown: string): { path: string; optional: boolean }[] {
  // One line per file, so `parseProperties` would keep only the last. A pattern names no one file.
  return [...shown.matchAll(/^EnvironmentFiles=(\/.*) \(ignore_errors=(yes|no)\)$/gm)]
    .map((m) => ({ path: m[1], optional: m[2] === "yes" }))
    .filter((f) => !/[*?[]/.test(f.path));
}

/** The unit's own file, then its drop-ins; `p` holds its FragmentPath and DropInPaths. */
export async function unitFiles(runner: Runner, p: Record<string, string>): Promise<UnitFacts["files"]> {
  const files: UnitFacts["files"] = [];
  for (const path of [p.FragmentPath, ...(p.DropInPaths ?? "").split(/\s+/).filter((d) => d !== "")]) {
    const st = await runner.stat(path);
    if (st?.isFile) files.push({ path, mode: st.mode, owner: `${st.owner}:${st.group}` });
  }
  return files;
}

/**
 * Why a unit could not be stopped, kept from starting, and started again as it was. `p` holds its
 * UnitFileState, FragmentPath and time limits, `program` is what it runs, and `two` says what a start
 * beside `n8c ctl`'s own unit would mean.
 */
export async function unitFileProblems(
  runner: Runner,
  name: string,
  p: Record<string, string>,
  { program, two }: { program: string; two: string },
): Promise<{ problems: string[]; stopMs: number; startMs: number }> {
  const problems: string[] = [];
  if (p.FragmentPath.startsWith("/run/")) {
    problems.push(
      `the unit file of ${name} is ${p.FragmentPath}, which systemd made itself and deletes (a unit of ` +
        "systemd-run, or one for a script in /etc/init.d), so the way back would have nothing to start. " +
        `Write a unit file in ${UNIT_DIR}, run ${program} from it, and run adopt again`,
    );
  }
  if (p.UnitFileState?.endsWith("-runtime")) {
    // Measured: a plain `disable` leaves the link under /run, and exits 0.
    problems.push(
      `${name} is ${p.UnitFileState}, only until the next reboot, and systemctl disable would leave it so; make ` +
        `it a plain enabled unit: \`sudo systemctl disable --runtime ${name}\`, ${
          p.UnitFileState === "linked-runtime" ? `put its file itself in ${UNIT_DIR}, ` : ""
        }\`sudo systemctl enable ${name}\`, and run adopt again`,
    );
  }
  const stopMs = timespan(p.TimeoutStopUSec ?? SYSTEMD_DEFAULT);
  if (stopMs === null) {
    problems.push(
      `${name} may take for ever to stop: its TimeoutStopSec= is infinity, so adopt could hang while ${program} is ` +
        "down. Set it to a time, such as TimeoutStopSec=90, run systemctl daemon-reload, and run adopt again",
    );
  }
  problems.push(...await starterProblems(runner, name, two));
  const link = await runner.run("readlink", [p.FragmentPath]);
  if (link.code === 0) {
    problems.push(
      `${p.FragmentPath} is a symbolic link to ${link.stdout.trim()}; systemctl disable would remove ` +
        "the link, and the way back with it. Put the file itself there, run systemctl daemon-reload, " +
        "and run adopt again",
    );
  }
  return {
    problems,
    stopMs: stopMs ?? 0,
    // A start without a limit fails by adopt's own, and the program then goes back to where it ran.
    startMs: timespan(p.TimeoutStartUSec ?? SYSTEMD_DEFAULT) ?? 15 * 60_000,
  };
}

/** The unit that runs n8n, with the files the way back needs. */
async function unitFacts(
  runner: Runner,
  old: Old,
  problems: string[],
): Promise<UnitFacts | null> {
  const name = old.facts.unit;
  const none = `n8n (pid ${old.pid})`;
  if (name === null) {
    problems.push(`${none} is not run by a systemd unit; ${SCOPE}. Give it one, or: ${MOVE}`);
    return null;
  }
  const cgroup = await runner.readFile(`/proc/${old.pid}/cgroup`).catch(() => "");
  if (/\/user@\d+\.service\//.test(cgroup)) {
    problems.push(
      `${none} is run by ${name} of a user's own systemd; ${SCOPE}, a unit of the system. Give it one ` +
        `in ${UNIT_DIR}, or: ${MOVE}`,
    );
    return null;
  }
  // The name goes into the undo lines as it is.
  if (!/^[A-Za-z0-9@._-]+\.service$/.test(name)) {
    problems.push(
      `n8n's unit ${JSON.stringify(name)} has a unit name with other characters than letters, digits, ` +
        "@ . _ -; rename it first",
    );
    return null;
  }
  const show = await runner.run("systemctl", [
    "show",
    name,
    "--property=LoadState,ActiveState,MainPID,UnitFileState,FragmentPath,DropInPaths," +
    "EnvironmentFiles,MemoryHigh,MemoryMax,TimeoutStopUSec,TimeoutStartUSec",
  ]);
  const p = parseProperties(show.stdout);
  if (p.LoadState !== "loaded" || !p.FragmentPath?.startsWith("/")) {
    problems.push(`${none} runs in ${name}, which is not a unit with a file on this host; ${SCOPE}`);
    return null;
  }
  const main = Number(p.MainPID);
  const starter = old.procs.find((x) => x.pid === main)?.args ?? "";
  if (main !== old.pid && !STARTER.test(starter)) {
    problems.push(
      `${name} starts another program (pid ${main}) that runs n8n (pid ${old.pid}), such as pm2, which ` +
        `may run more than n8n; ${SCOPE}. Give n8n a unit of its own first`,
    );
  }
  const shared = await unitFileProblems(runner, name, p, {
    program: "n8n",
    two: "two n8n would run on one database",
  });
  problems.push(...shared.problems);
  const { stopMs } = shared;
  const dropIns = (p.DropInPaths ?? "").split(/\s+/).filter((d) => d !== "");
  if (name === CTL_UNIT) {
    // Drop-ins of this very name would change ctl's unit too, so adopt takes them away.
    const stuck = dropIns.filter((d) => d.includes(`/${CTL_UNIT}.d/`) && !d.startsWith("/etc/systemd/"));
    if (stuck.length > 0) {
      problems.push(
        `${stuck.join(", ")} would also change n8c ctl's ${CTL_UNIT}, and adopt can only move drop-ins ` +
          "in /etc/systemd; remove it first",
      );
    }
  } else {
    const there = [
      ...(await runner.exists(CTL_UNIT_PATH) ? [CTL_UNIT_PATH] : []),
      ...(await runner.listDir(`${CTL_UNIT_PATH}.d`)).map((f) => `${CTL_UNIT_PATH}.d/${f}`),
    ];
    const other = await runner.run("systemctl", ["show", CTL_UNIT, "--property=FragmentPath"]);
    const at = parseProperties(other.stdout).FragmentPath;
    if (at && !there.includes(at)) there.push(at);
    if (there.length > 0) {
      problems.push(
        `n8n is run by ${name}, but ${there.join(", ")} is there already, where n8c ctl writes its own ` +
          "unit; remove it when nothing needs it, and run adopt again",
      );
    }
  }
  const files = await unitFiles(runner, p);
  const envFiles = environmentFiles(show.stdout);
  return {
    name,
    enabled: p.UnitFileState === "enabled",
    envFiles,
    memoryHigh: p.MemoryHigh ?? "",
    memoryMax: p.MemoryMax ?? "",
    stopMs,
    startMs: shared.startMs,
    files,
  };
}

/** The folder of symlinks behind each reason to start a unit; `disable` takes the unit out of it. */
const LINKS: Record<string, string> = { WantedBy: "wants", RequiredBy: "requires", UpheldBy: "upholds" };

/**
 * Whether the link that starts `name` with `target` is in a folder of `/etc/systemd/system`, from which
 * `disable` takes it. The folder may have another name of the target: systemd reports a unit wanted by
 * `default.target` as wanted by `graphical.target`.
 */
async function linkedIn(runner: Runner, target: string, kind: string, name: string): Promise<boolean> {
  for (const dir of await runner.listDir(UNIT_DIR)) {
    if (!dir.endsWith(`.target.${kind}`) || !(await runner.exists(`${UNIT_DIR}/${dir}/${name}`))) continue;
    const as = dir.slice(0, -kind.length - 1);
    if (as === target) return true;
    const shown = await runner.run("systemctl", ["show", as, "--property=Id"]);
    if (parseProperties(shown.stdout).Id === target) return true;
  }
  return false;
}

/**
 * What would start the old unit although it is disabled: after a reboot, two n8n would run on one
 * database. A unit that is itself named `n8n.service` becomes ctl's, so another unit's `Wants=` then
 * starts ctl's; only a timer, path or socket is in the way there, as it may start n8n at any moment,
 * also while its files are copied.
 */
async function starterProblems(runner: Runner, name: string, two: string): Promise<string[]> {
  const reasons = name === CTL_UNIT
    ? ["TriggeredBy"]
    : ["TriggeredBy", "WantedBy", "RequiredBy", "UpheldBy", "BoundBy", "OnFailureOf", "OnSuccessOf"];
  const shown = await runner.run("systemctl", ["show", name, `--property=${reasons.join(",")}`]);
  // No answer must not pass for "nothing starts it".
  if (shown.code !== 0) {
    return [
      `cannot ask systemd what would start ${name} again after adopt disabled it: ${
        lastLines(shown.stderr) || `systemctl show exited ${shown.code}`
      }; run adopt again`,
    ];
  }
  const p = parseProperties(shown.stdout);
  const found = new Set<string>();
  for (const reason of reasons) {
    for (const unit of (p[reason] ?? "").split(/\s+/).filter((u) => u !== "")) {
      if (unit.endsWith(".target") && LINKS[reason] && await linkedIn(runner, unit, LINKS[reason], name)) continue;
      found.add(unit);
    }
  }
  return found.size === 0 ? [] : [
    `${[...found].join(", ")} would start ${name} again after adopt disabled it, and ${two}; ` +
    `take ${name} out of ${found.size > 1 ? "those units" : "that unit"} (Wants=, ` +
    "Requires=, BindsTo=, Unit= and the like; disable a timer, path or socket), run systemctl " +
    "daemon-reload, and run adopt again",
  ];
}

const UNITS: Record<string, number> = { K: 2 ** 10, M: 2 ** 20, G: 2 ** 30, T: 2 ** 40 };

/** `4294967296` -> `4G`, `4G` -> `4G`, `infinity` -> `none`. */
function memory(text: string): string {
  const m = /^(\d+)([KMGT]?)$/.exec(text);
  if (!m) return "none";
  const bytes = Number(m[1]) * (UNITS[m[2]] ?? 1);
  const unit = Object.keys(UNITS).reverse().find((u) => bytes % UNITS[u] === 0 && bytes > 0);
  return unit ? `${bytes / UNITS[unit]}${unit}` : String(bytes);
}

function memoryLine(
  old: { memoryHigh: string; memoryMax: string },
  next: { memoryHigh: string; memoryMax: string },
): string | null {
  const text = (m: typeof old) => {
    const [high, max] = [memory(m.memoryHigh), memory(m.memoryMax)];
    return high === "none" && max === "none" ? "none" : `high ${high}, max ${max}`;
  };
  return text(old) === text(next) ? null : `memory limits: ${text(old)} now -> ${text(next)}`;
}

/** What `postgres.database` and `postgres.user` allow. */
const CONFIG_NAME = /^[a-z_][a-z0-9_]*$/;

/** What to do about a name that n8c ctl cannot manage: rename it, with n8n stopped. */
function renameAdvice(what: string, has: string): string {
  const next = has.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^(?=\d)/, "_");
  const [object, setting] = what === "user"
    ? ["ROLE", "DB_POSTGRESDB_USER"]
    : ["DATABASE", "DB_POSTGRESDB_DATABASE"];
  return "n8c ctl manages only names of lower-case letters, digits and _. Rename it with n8n stopped " +
    `(sudo -u postgres psql: ALTER ${object} ${sqlIdent(has)} RENAME TO ${next};` +
    (what === "user" ? ` then \\password ${next}, as Postgres drops an MD5 password with the old name` : "") +
    `), set ${setting} of n8n and postgres.${what} to ${next}, start n8n and run adopt again`;
}

// ------------------------------------------------------------------ settings

/**
 * An address as n8n and a proxy see it: without the port of its scheme, with a slash at the end. Null
 * for anything but http and https: `bob:pw@example.com` is a URL too, with the scheme `bob:`.
 */
function address(text: string): string | null {
  try {
    const u = new URL(text);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}/`;
  } catch {
    return null;
  }
}

/** A value of the old n8n in a message, unless it may be a secret. */
function shown(name: string, value: string): string {
  if (looksSecret(name)) return "set";
  return hasUserInfo(name, value) ? "an address with a user or password" : JSON.stringify(value);
}

/** Ways to run n8n that n8c does not have, or whose settings are not in n8n's environment. */
export function modeProblems(old: Old, problems: string[]): void {
  const { get, settings, reader } = old;
  const queue = [
    ...(get("EXECUTIONS_MODE") === "queue" ? ["EXECUTIONS_MODE is queue"] : []),
    ...(old.procs.some((p) => n8nRole(p.args) === "queue") ? ["worker or webhook processes run"] : []),
  ];
  if (queue.length > 0) {
    problems.push(
      `n8n runs in queue mode here (${queue.join("; ")}), and n8c ctl runs n8n as one process; let ` +
        `every queued execution finish, change n8n to the regular mode, and run ${reader} again`,
    );
  }
  if (get("N8N_CONFIG_FILES")) {
    problems.push(
      `n8n reads settings from the files of N8N_CONFIG_FILES, which ${reader} does not read; move them into ` +
        `n8n's environment, restart n8n and run ${reader} again`,
    );
  }
  const files = [...settings.keys()].filter((n) => N8N_PREFIX.test(n) && n.endsWith("_FILE")).sort();
  if (files.length > 0) {
    problems.push(
      `n8n reads ${files.join(", ")} from files, which ${reader} does not read; set the values without ` +
        `_FILE, restart n8n and run ${reader} again`,
    );
  }
}

/** Whether n8n's database is in the Postgres of this host, on port 5432. False when it is no Postgres. */
export function databasePlaceProblems(old: Old, problems: string[]): boolean {
  const { get, reader } = old;
  const db = get("DB_TYPE") ?? "sqlite";
  if (db !== "postgresdb") {
    problems.push(`n8n's database is ${db}, and n8c ctl runs n8n on Postgres only; ${BY_HAND}`);
    return false;
  }
  const host = get("DB_POSTGRESDB_HOST");
  if (host !== undefined && !["127.0.0.1", "localhost", "::1"].includes(host)) {
    problems.push(
      `n8n's Postgres is on ${JSON.stringify(host)}${
        host.startsWith("/") ? ", a socket of this host" : ""
      }; ${reader === "adopt" ? "adopt takes over" : "export takes"} one on this host only, where n8c ctl's ` +
        `${reader === "adopt" ? "n8n logs in" : "pg_dump logs in"} at 127.0.0.1 with a ` +
        `password. ${host.startsWith("/") ? "Set" : "When that is this host, set"} ` +
        "DB_POSTGRESDB_HOST to 127.0.0.1 in n8n's settings, give the role a password if it has " +
        `none, restart n8n and run ${reader} again`,
    );
  }
  const port = get("DB_POSTGRESDB_PORT");
  if (port !== undefined && port !== "5432") {
    problems.push(`n8n's Postgres listens on port ${JSON.stringify(port)}; n8c ctl uses 5432 only`);
  }
  return true;
}

/** Whether it is known which n8n runs, and that it is up: its version, or null, and its address. */
export function runningProblems(old: Old, problems: string[]): string | null {
  const { facts, reader } = old;
  const { version } = facts;
  const runs = version.state === "found" ? String(version.value) : null;
  const execStart = `${facts.unit === null ? "run it from a systemd unit with" : "give its unit"} an ` +
    "ExecStart= with the full path of n8n, run systemctl daemon-reload, restart n8n " +
    `and run ${reader} again`;
  if (runs === null && facts.packages.length > 0) {
    problems.push(
      `nothing names the script that n8n (pid ${old.pid}) runs, neither its command line nor its unit, so ` +
        `${reader} does not know which n8n it is; found here: ` +
        `${facts.packages.map((p) => `${p.version} in ${p.path}`).join(", ")}; ${execStart}`,
    );
  } else if (runs === null) {
    problems.push(
      `the version of the running n8n (pid ${old.pid}) could not be read: its command line and its unit ` +
        `lead to no package of n8n, and there is none in ${facts.candidates.join(", ")}` +
        `${reader === "adopt" ? `; ${SCOPE}` : ""}. When it is one from npm, ${execStart}`,
    );
  }
  if (runs !== null && n8nTooOld(runs)) {
    problems.push(
      `n8n ${runs} runs here, and n8c ctl supports n8n ${OLDEST_N8N} and later; upgrade this n8n to ` +
        `${OLDEST_N8N} or a later version, the way it was installed, and run ${reader} again`,
    );
  }
  if (facts.listenAddress === null) {
    problems.push(
      `${reader} could not see the address on which n8n (pid ${old.pid}) listens on port ${facts.port}; ` +
        `wait until n8n is ready and run ${reader} again`,
    );
  }
  return runs;
}

function settingsProblems(
  ctx: InstallContext,
  old: Old,
  extra: Record<string, string>,
  problems: string[],
): void {
  const { cfg } = ctx;
  const { get, facts } = old;
  modeProblems(old, problems);
  if (databasePlaceProblems(old, problems)) {
    const names = [
      ["database", get("DB_POSTGRESDB_DATABASE") ?? "n8n", cfg.postgres.database],
      ["user", get("DB_POSTGRESDB_USER") ?? "postgres", cfg.postgres.user],
    ];
    for (const [what, has, want] of names) {
      if (has === want) continue;
      problems.push(
        `n8n's database ${what === "user" ? "user " : ""}is ${has}, and postgres.${what} in the config ` +
          `is ${want}; ` + (has === "postgres"
            ? "n8c ctl never uses Postgres's own superuser: give n8n a role of its own first " +
              "(docs/ctl/adopt.md, section 2)"
            : CONFIG_NAME.test(has)
            ? `set postgres.${what} to ${has}`
            : renameAdvice(what, has)),
      );
    }
    const now = tableSettings(get);
    const next = tableSettings((name) => extra[name]);
    for (const name of Object.keys(TABLE_SETTINGS)) {
      if (now[name] === next[name]) continue;
      problems.push(
        `${name} is ${JSON.stringify(now[name])} for n8n now and would be ${JSON.stringify(next[name])}: ` +
          `n8n would start on other, empty tables; set it to the old value in ${WHERE}`,
      );
    }
  }

  const runs = runningProblems(old, problems);
  // An n8n that is too old has its own line, and its version is none for the config.
  if (runs !== null && runs !== cfg.n8n.version && !n8nTooOld(runs)) {
    problems.push(
      `n8n ${runs} runs here, and n8n.version in the config is ${cfg.n8n.version}; adopt never changes ` +
        `the version: set n8n.version to ${runs}, and move on later with \`n8c ctl upgrade\``,
    );
  }
  if (facts.port !== cfg.n8n.port) {
    problems.push(
      `n8n listens on port ${facts.port}, and n8n.port in the config is ${cfg.n8n.port}; what is in ` +
        "front of n8n uses the first, so set n8n.port to it",
    );
  }
  const listens = facts.listenAddress;
  if (listens !== null && (ALL.has(listens) ? ALL_INTERFACES : listens) !== cfg.n8n.listenAddress) {
    problems.push(
      `n8n listens on ${listens}${ALL.has(listens) ? ` (all interfaces, ${ALL_INTERFACES})` : ""}, and ` +
        `n8n.listenAddress in the config is ${cfg.n8n.listenAddress}; make the two equal: in the ` +
        "config, or in n8n with N8N_LISTEN_ADDRESS and a restart",
    );
  }
  addressProblems(cfg.n8n.domain, old, problems);
}

/**
 * What is in front of n8n must keep working, so the addresses n8n gives out must stay. N8N_HOST and
 * N8N_PROTOCOL count only through them: with WEBHOOK_URL set, n8n builds no address from the two, and
 * many a hand-made setup leaves them out. They are in the plan's list of changed settings.
 */
function addressProblems(
  domain: string,
  old: Old,
  problems: string[],
): void {
  const { get } = old;
  const want = `https://${domain}/`;
  const protocol = get("N8N_PROTOCOL") ?? "http";
  if (protocol === "https" && get("N8N_SSL_KEY") && get("N8N_SSL_CERT")) {
    problems.push(
      "n8n serves TLS itself (N8N_SSL_KEY and N8N_SSL_CERT); n8c ctl runs n8n on plain http behind a " +
        "proxy that ends TLS. Put a proxy in front first",
    );
  }
  const prefix = get("N8N_PATH") ?? "/";
  if (prefix !== "/") {
    problems.push(
      `n8n is served under the path ${JSON.stringify(prefix)} (N8N_PATH), and n8c ctl gives n8n the ` +
        `address ${want} without a path; serve n8n at the root of its domain first`,
    );
  }
  for (const { what, is, name } of addressChanges(domain, old)) {
    problems.push(
      `n8n's ${what} address is ${is} (${name}), and with n8n.domain ${domain} it would be ${want}; make ` +
        "the two equal: in the config, or in n8n's settings and a restart",
    );
  }
}

/** The addresses n8n gives out that `domain` changes: what for, what it is now, and the setting that says so. */
export function addressChanges(domain: string, old: Old): { what: string; is: string; name: string }[] {
  const { get, facts } = old;
  const want = `https://${domain}/`;
  const protocol = get("N8N_PROTOCOL") ?? "http";
  const prefix = get("N8N_PATH") ?? "/";
  // n8n before 2.30.0 reads only WEBHOOK_URL; later ones prefer the new name.
  const names = facts.version.state === "found" ? [webhookUrlName(String(facts.version.value))] : [];
  const webhookName = [...names, "WEBHOOK_URL"].find((n) => get(n) !== undefined);
  const host = get("N8N_HOST") ?? "localhost";
  const built = `${protocol}://${host}:${facts.port}${prefix.replace(/^\/?/, "/")}`;
  const webhook = webhookName ? get(webhookName)! : built;
  const editor = get("N8N_EDITOR_BASE_URL");
  const from = webhookName ?? "N8N_PROTOCOL, N8N_HOST and N8N_PORT, as WEBHOOK_URL is not set";
  const addresses: [string, string, string][] = [["webhook", webhook, from]];
  if (editor !== undefined) addresses.push(["editor", editor, "N8N_EDITOR_BASE_URL"]);
  return addresses.filter(([, value]) => address(value) !== want).map(([what, value, name]) => ({
    what,
    is: hasUserInfo(name, value)
      ? "an address with a user or password"
      : address(value) ?? "not an http:// or https:// address",
    name,
  }));
}

/** Letters and digits always arrive; the rest is decided by every place the password passes. */
const safePassword = (reader: Reader) =>
  "give the role a password of letters and digits (sudo -u postgres psql, then \\password <role>), put it " +
  `in n8n's settings, restart n8n and run ${reader} again`;

/**
 * The passwords that reach n8n, Postgres and `readDbPassword` unchanged through the unquoted line of the
 * env file: printable ASCII (`scramVerifier`), no space (trimmed at the ends), no backslash (systemd
 * drops it), no quote at the start (systemd and `readDbPassword` take a pair off), and no `'` anywhere,
 * because `rolePasswordLine` puts the password between two of them.
 */
export function passwordOf({ get, reader }: Old, problems: string[]): string | null {
  const password = get(DB_PASSWORD_KEY);
  if (password === undefined) {
    problems.push(`n8n's database password (${DB_PASSWORD_KEY}) is not set; ${safePassword(reader)}`);
    return null;
  }
  if (/^(?!")[\x21-\x7e]+$/.test(password) && !/[\\']/.test(password)) return password;
  problems.push(
    "n8n's database password has a character (a space, a quote, a backslash or one that is not ASCII) " +
      `with which it would not reach n8n unchanged through ${N8N_ENV_PATH}; ${safePassword(reader)}`,
  );
  return null;
}

/** Variables that systemd, a shell or npm give every process: no settings of n8n. */
const NO_SETTING = new RegExp(
  "^(HOME|LANG|LANGUAGE|LC_[A-Z]+|USER|LOGNAME|SHELL|PWD|OLDPWD|SHLVL|_|TERM|INVOCATION_ID|" +
    "JOURNAL_STREAM|SYSTEMD_EXEC_PID|MEMORY_PRESSURE_[A-Z]+|NOTIFY_SOCKET|MANAGERPID|" +
    "(RUNTIME|STATE|CACHE|LOGS|CONFIGURATION|CREDENTIALS)_DIRECTORY|NVM_[A-Z_]+|npm_(?!config_).*|INIT_CWD)$",
);

/** What systemd gives a unit without a PATH of its own, on every Ubuntu; snapd adds its folder. */
const SYSTEMD_PATH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin", "/snap/bin"];
/** The settings of npm that it gives every program it starts itself, whoever set them. */
const NPM_OWN = /^npm_config_(cache|global_prefix|globalconfig|init_module|local_prefix|node_gyp|noproxy|npm_version|prefix|user_agent|userconfig)$/;

/** Whether the old n8n's variable `name` came by itself, so that nobody misses it. */
function noSetting(name: string, now: Map<string, string>): boolean {
  if (name === "PATH") return now.get(name)!.split(":").every((dir) => SYSTEMD_PATH.includes(dir));
  return NO_SETTING.test(name) || (now.has("npm_execpath") && NPM_OWN.test(name));
}

/** The settings in an env file as `n8nEnv` writes it. */
export function parseEnvFile(text: string): Map<string, string> {
  const env = new Map<string, string>();
  for (const m of text.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)=(?:"((?:[^"\\]|\\[\s\S])*)"|(.*))$/gm)) {
    env.set(m[1], m[2] === undefined ? m[3] : m[2].replace(/\\([\s\S])/g, "$1"));
  }
  return env;
}

/** Compares the old n8n's settings with the env file that install will write. */
export async function settingsPlan(
  runner: Runner,
  cfg: EnvConfig,
  old: Old,
  userFolder: string,
  passwdHome: string,
  secrets: OldSecrets & { smtpPassword?: string },
  extra: { all: Record<string, string>; secret: Record<string, string> },
): Promise<SettingsPlan> {
  const { smtpPassword } = secrets;
  const next = parseEnvFile(n8nEnv(cfg, {
    dbPassword: secrets.password,
    encryptionKey: secrets.key,
    smtpPassword,
    extra: extra.secret,
  }));
  const now = new Map(old.settings);
  // n8n has these also when no variable gives them.
  now.set("N8N_PORT", String(old.facts.port));
  now.set("N8N_ENCRYPTION_KEY", secrets.key);
  now.set("N8N_USER_FOLDER", userFolder || "/");
  // The address is one setting under two names, and the preflight found it equal.
  const webhook = (n: string) => n === "WEBHOOK_URL" || n === "N8N_WEBHOOK_URL";
  const hidden = [secrets.key, secrets.password, smtpPassword, ...Object.values(extra.secret)]
    .filter((s) => s);
  const show = (name: string, value: string) =>
    Object.hasOwn(extra.secret, name) || hidden.some((s) => value.includes(s!))
      ? "set"
      : shown(name, value);
  const plan: SettingsPlan = { changed: [], carried: [], added: [], dropped: [] };
  for (const [name, value] of [...next].sort(([a], [b]) => a < b ? -1 : 1)) {
    if (webhook(name)) continue;
    const was = now.get(name);
    const own = templateSetting(name) !== null;
    if (was === value) {
      if (!own) plan.carried.push(name);
    } else if (was === undefined && !own) plan.added.push(name);
    else {
      const before = was === undefined ? "not set" : show(name, was);
      const after = show(name, value);
      plan.changed.push(`${name}: ${before} -> ${after === "set" ? "set (another value)" : after}`);
    }
  }
  plan.dropped = [...now.keys()]
    .filter((n) => !next.has(n) && !webhook(n) && !noSetting(n, now)).sort();
  plan.changed.push(...await homeChanges(runner, old, passwdHome, plan.carried, extra));
  return plan;
}

/** One line per lost setting that the config refuses under n8n.env: the advice to put one there does not fit. */
export function notKept(dropped: string[]): string[] {
  return dropped.flatMap((n) => {
    const own = templateSetting(n);
    // One that n8c ctl writes itself, from a key of the config that is not set, such as n8n.smtp.
    if (own) return [`  ${n}: ${own.set ? `to keep it, ${own.set}` : `n8c ctl writes ${own.name} itself`}`];
    const why = nameProblem(n);
    return why === null ? [] : [`  ${n} cannot be kept: the config refuses it (${withoutAdvice(why)})`];
  });
}

/**
 * What a carried value means afterwards although it stays the same, and the files of the file nodes: the
 * new n8n has another home and another working folder, and only `.n8n` is copied.
 */
async function homeChanges(
  runner: Runner,
  old: Old,
  passwdHome: string,
  carried: string[],
  { all: extra, secret }: { all: Record<string, string>; secret: Record<string, string> },
): Promise<string[]> {
  const out: string[] = [];
  const change = (from: string, to: string) => `${JSON.stringify(from)} -> ${JSON.stringify(to)}`;
  // `~` is os.homedir() for n8n, which does look into the passwd file, unlike `n8nUserFolder`.
  const home = (old.get("HOME") ?? passwdHome).replace(/(?<=.)\/+$/, "");
  if (home !== N8N_HOME) {
    for (const name of carried) {
      if (/(^|[\s;,:="'])~(\/|$|[\s;,:"'])/.test(extra[name])) out.push(`${name}: ~ in it is ${change(home, N8N_HOME)}`);
    }
  }
  const { cwd } = old.facts;
  // ctl's unit runs n8n in N8N_HOME.
  if (cwd !== null && cwd !== N8N_HOME) {
    for (const name of relativeSettings(extra).filter((n) => carried.includes(n))) {
      out.push(`${name}: its relative path counts from ${change(cwd, N8N_HOME)}`);
    }
  }
  const files = posix.join(home, ".n8n-files");
  // As n8n reads it; an empty list allows every folder. The root folder is "", for `under`.
  const allowed = (value = "~/.n8n-files", homeThen: string) =>
    value.trim().replace(/^(['"])(.*)\1$/, "$2").split(";").map((p) => p.trim()).filter((p) => p !== "")
      .map((p) => p.replace(/^~/, homeThen).replace(/\/+$/, ""));
  const could = allowed(old.settings.get("N8N_RESTRICT_FILE_ACCESS_TO"), home);
  if (could.length > 0 && !could.some((p) => under(files, p) || under(p, files))) return out;
  const may = allowed(extra.N8N_RESTRICT_FILE_ACCESS_TO, N8N_HOME);
  if (may.some((p) => under(files, p)) || (await runner.listDir(files).catch(() => [])).length === 0) return out;
  const next = Object.hasOwn(secret, "N8N_RESTRICT_FILE_ACCESS_TO")
    ? "what N8N_RESTRICT_FILE_ACCESS_TO names"
    : may.join("; ") || "any folder";
  out.push(
    `${files}, which n8n's file nodes may use: not carried -> they may use ${next}; ` +
      "copy what workflows need, for the user n8n, and change the path in them",
  );
  return out;
}

// ------------------------------------------------------------------ users, folders, key, package

export interface User {
  name: string;
  home: string;
}

/** The user a process runs as; null when its uid or that user cannot be read. */
export async function userOf(runner: Runner, pid: number): Promise<User | null> {
  const status = await runner.readFile(`/proc/${pid}/status`).catch(() => "");
  const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
  return uid === undefined ? null : await lookUp(runner, uid);
}

async function lookUp(runner: Runner, user: string): Promise<User | null> {
  const res = await runner.run("getent", ["passwd", user]);
  const [name, , , , , home] = res.stdout.trim().split(":");
  return res.code === 0 && home ? { name, home } : null;
}

interface FolderFacts {
  path: string;
  /** The `.n8n` in it, links followed. */
  source: string;
  inPlace: boolean;
}

export const real = async (runner: Runner, path: string) => {
  const res = await runner.run("readlink", ["-f", path]);
  return res.code === 0 ? res.stdout.trim() : path;
};

/** n8n's user folder, and whether ctl's places are free. */
async function folderFacts(
  runner: Runner,
  old: Old,
  user: User | null,
  ours: boolean,
  problems: string[],
): Promise<FolderFacts | null> {
  if (!ours && await runner.exists(N8N_ENV_PATH)) {
    problems.push(
      `${N8N_ENV_PATH} exists, which is where n8c ctl writes n8n's settings; move it, change ` +
        "EnvironmentFile= of n8n's unit when it names the file, run systemctl daemon-reload, restart " +
        "n8n and run adopt again",
    );
  }
  const data = await dataFolder(runner, old, user, problems);
  if (user === null || data === null) return null;
  const { path, source } = data;
  const inPlace = source === await real(runner, `${N8N_HOME}/.n8n`);
  const st = await runner.stat(N8N_HOME);
  if (st !== null && !st.isDirectory) {
    problems.push(`${N8N_HOME} exists and is not a folder; n8c ctl keeps n8n's files there: move it`);
  } else if (!inPlace && !ours && (await runner.listDir(N8N_HOME)).length > 0) {
    problems.push(
      `${N8N_HOME}, where n8c ctl keeps n8n's files, exists, is not n8n's user folder (${path || "/"}) and is ` +
        "not empty; move what is in it",
    );
  }
  if (inPlace && user.name !== "n8n") {
    // A change of the owner in place would take the files from the old n8n: no way back.
    problems.push(
      `n8n's files are in ${N8N_HOME} already, but n8n runs as the user ${user.name}, and n8c ctl's as ` +
        `the user n8n; run the old one as n8n first (User=n8n in its unit, chown -R n8n:n8n ` +
        `${N8N_HOME}), check that it works, and run adopt again`,
    );
  }
  return { path, source, inPlace };
}

/** n8n's user folder and the `.n8n` in it; null, with the reason in `problems`, when it is not known or there. */
export async function dataFolder(
  runner: Runner,
  old: Old,
  user: User | null,
  problems: string[],
): Promise<{ path: string; source: string } | null> {
  const { settings, facts, reader } = old;
  if (user === null) {
    problems.push(`the user that n8n runs as could not be read; run ${reader} again`);
    return null;
  }
  const path = n8nUserFolder((name) => settings.get(name), facts.cwd);
  const inCwd = !(settings.get("N8N_USER_FOLDER") ?? settings.get("HOME"));
  if (path === null) {
    problems.push(
      `neither N8N_USER_FOLDER nor HOME is set for n8n (pid ${old.pid}), so its files are in its working ` +
        `folder, which could not be read; run ${reader} again`,
    );
    return null;
  }
  if (path !== "" && !path.startsWith("/")) {
    problems.push(
      `n8n's user folder is ${JSON.stringify(path)}; make N8N_USER_FOLDER an absolute path, restart ` +
        `n8n and run ${reader} again`,
    );
    return null;
  }
  const source = await real(runner, `${path}/.n8n`);
  if (!(await runner.stat(source))?.isDirectory) {
    problems.push(
      `n8n's folder ${path}/.n8n does not exist on this host, so there are no files to ${reader === "adopt" ? "take over" : "export"}; ` + (inCwd
          ? "neither N8N_USER_FOLDER nor HOME is set for n8n, so it is the .n8n in its working folder: look " +
            "where n8n has its files, and why"
          : "check N8N_USER_FOLDER and HOME in n8n's environment"),
    );
    return null;
  }
  return { path, source };
}

/** The encryption key n8n uses: its environment's, else the one in its own config file. */
export async function keyOf(
  runner: Runner,
  { get }: Old,
  source: string,
  problems: string[],
): Promise<string | null> {
  const path = `${source}/config`;
  const read = await readOwnedFile(runner, path);
  let inFile: string | undefined;
  if (read.kind === "file") {
    try {
      const key: unknown = JSON.parse(read.text)?.encryptionKey;
      if (typeof key === "string" && key !== "") inFile = key;
    } catch {
      // A parse error may quote the file, so it is not shown.
      problems.push(`${path}, n8n's own config with its encryption key, could not be read as JSON`);
      return null;
    }
  } else if (read.kind !== "missing") {
    problems.push(`${path}, n8n's own config with its encryption key, could not be read (${read.kind})`);
    return null;
  }
  const inEnv = get("N8N_ENCRYPTION_KEY");
  if (inEnv !== undefined && inFile !== undefined && inEnv !== inFile) {
    problems.push(
      `N8N_ENCRYPTION_KEY and the encryptionKey in ${path} differ, and n8n does not start with two keys; ` +
        "find out which one its credentials were saved with, and remove the other",
    );
    return null;
  }
  const key = inEnv ?? inFile;
  if (key === undefined) {
    problems.push(
      `n8n's encryption key was not found: N8N_ENCRYPTION_KEY is not set, and ${path} has no ` +
        "encryptionKey",
    );
    return null;
  }
  const changed = [
    ...changedBySystemd(key),
    ...(key === key.trim() ? [] : ["a space at its start or end"]),
  ];
  if (changed.length > 0) {
    problems.push(
      `n8n's encryption key holds ${changed.join(" and ")}, which systemd would change on the way to ` +
        "n8n; it could then not read its credentials. Move the credentials to a new key first: " +
        "docs/ctl/discover.md, section 4",
    );
  }
  return key;
}

/** Whether ctl's place for the key is free, or holds this one. */
async function keyFileProblems(runner: Runner, key: string): Promise<string[]> {
  if (!(await runner.exists(N8N_KEY_PATH)) || (await runner.readFile(N8N_KEY_PATH)).trim() === key) return [];
  return [
    `${N8N_KEY_PATH} holds another key than n8n uses; move it away when no other n8n needs it, and run ` +
    "adopt again",
  ];
}

/** The home the user n8n has, when adopt must change it (null: no such user, or the right home). */
async function userProblems(
  runner: Runner,
  old: Old,
  unit: string | null,
  problems: string[],
): Promise<string | null> {
  const user = await lookUp(runner, "n8n");
  if (user === null || user.home === N8N_HOME) return null;
  const fix = `n8c ctl's n8n runs as the user n8n with the home ${N8N_HOME}, and here it is ${user.home}`;
  const local = await runner.readFile("/etc/passwd").catch(() => "");
  if (!/^n8n:/m.test(local)) {
    problems.push(
      `${fix}; the user is not in /etc/passwd (a directory service, or DynamicUser=), so adopt cannot ` +
        "change its home: do that yourself",
    );
    return null;
  }
  // usermod refuses a user with a running process, and n8n would be down by then.
  const ps = await runner.run("ps", ["-o", "pid=,args=", "-u", "n8n"]);
  const others: number[] = [];
  for (const { pid } of parsePs(ps.stdout)) {
    const cgroup = await runner.readFile(`/proc/${pid}/cgroup`).catch(() => "");
    if (unit === null || !cgroup.split("\n").some((l) => l.includes(`/${unit}`))) others.push(pid);
  }
  if (others.length > 0) {
    problems.push(
      `${fix}; adopt cannot change the home while the user has other processes than n8n (pids ${
        others.join(", ")
      }): end them (a login, a job) and run adopt again`,
    );
  }
  return user.home;
}

async function packageProblems(ctx: InstallContext, facts: N8nFacts): Promise<string[]> {
  const { runner, cfg } = ctx;
  const v = await installedN8nVersion(runner);
  // A guess may be the one that runs or not: `settingsProblems` names it.
  if (v === null || (facts.packageDir === null && facts.packages.length > 0)) return [];
  if (v !== cfg.n8n.version && facts.packageDir !== N8N_PACKAGE_DIR) {
    return [
      `n8n ${v} is installed in ${N8N_PACKAGE_DIR}, where n8c ctl keeps its own, beside the one that ` +
      `runs (${facts.packageDir ?? "elsewhere"}); remove it (npm uninstall -g n8n, with the npm whose ` +
      "prefix is /usr) and run adopt again",
    ];
  }
  return await runner.exists(N8N_BIN) ? [] : [
    `n8n is installed in ${N8N_PACKAGE_DIR}, but ${N8N_BIN} is missing, which n8c ctl's unit runs; ` +
    `install n8n there again (npm install -g n8n@${v})`,
  ];
}

async function diskProblems(
  ctx: InstallContext,
  facts: N8nFacts,
  folder: FolderFacts,
  postgres: PostgresFacts,
): Promise<string[]> {
  const { runner, cfg } = ctx;
  // The dump is compressed, so it takes less than the database does.
  const needs: [string, number][] = [[cfg.backup.directory, postgres.sizeKb]];
  if (!folder.inPlace) needs.push([N8N_HOME, await usedKb(runner, folder.source)]);
  if (facts.packageDir !== N8N_PACKAGE_DIR && await installedN8nVersion(runner) === null) {
    needs.push(...await npmSpaceNeeds(runner));
  }
  return await spaceProblems(runner, needs, "adopt");
}

/** install changes the mode and owner of these two; the way back must know what they had. */
async function foldersAsTheyAre(runner: Runner): Promise<Adoption["folders"]> {
  const out: Adoption["folders"] = [];
  for (const path of [N8N_CONFIG_DIR, N8N_HOME]) {
    const st = await runner.stat(path);
    if (st) out.push({ path, mode: st.mode, owner: `${st.owner}:${st.group}` });
  }
  return out;
}

/** Mode and owner of a file of the old n8n, for `writeFile`. */
export const optionsOf = (f: { mode: number; owner: string }): FileOptions => ({
  mode: f.mode,
  owner: f.owner,
});
