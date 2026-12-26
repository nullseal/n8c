import { type Action, ActionError, type ActionWatch, runActions } from "../core/action.ts";
import { backsUpQdrant, type Config } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { readDbPassword } from "../core/db-password.ts";
import { sha256File } from "../core/disk.ts";
import { runChecked } from "../core/exec.ts";
import { runSteps } from "../core/step.ts";
import {
  HELD,
  hasUnfinished,
  HOLD_PATH,
  holdN8n,
  releaseLine,
  releaseN8n,
  UNFINISHED_PATH,
  type Unfinished,
} from "../core/unfinished.ts";
import { compareVersions, parseVersion } from "../core/version.ts";
import {
  BACKUP_NAME,
  type BackupFile,
  backupFiles,
  listBackups,
  type Manifest,
  readManifest,
} from "../modules/backup.ts";
import { installedN8nVersion, waitForN8n } from "../modules/n8n.ts";
import { restoreN8nFilesActions } from "../modules/n8n-backup.ts";
import {
  databaseExists,
  databaseSizeBytes,
  preRestoreName,
  restoreDatabaseAction,
  rolePasswordLine,
  rolePasswordStep,
} from "../modules/postgres.ts";
import { restoreQdrantActions } from "../modules/qdrant-backup.ts";
import { qdrantRestoreProblems, qdrantTarget } from "../modules/qdrant-target.ts";
import { QDRANT_HOME, QDRANT_STORAGE } from "../templates/qdrant.ts";
import { isRoot, spaceProblems } from "./backup.ts";
import { runStatus } from "./status.ts";

const POSTGRES_DATA = "/var/lib/postgresql";
/** The folders a restore renames aside; without a qdrant in the config, n8c's of an earlier one. */
function asideFolders(cfg: Config): string[] {
  return ["/etc/n8n", "/var/lib/n8n", qdrantFolder(cfg)];
}

const qdrantFolder = (cfg: Config) => qdrantTarget(cfg)?.storage ?? QDRANT_STORAGE;

/** The run's UTC time in lowercase, for names: 20261220t023000z. */
export function restoreStamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").toLowerCase();
}

/** True when `backup` is a newer version than `installed`; false when either is unknown. */
export function newerVersion(backup: string, installed: string | null): boolean {
  const a = parseVersion(backup.trim());
  const b = installed === null ? null : parseVersion(installed.trim());
  if (a === null || b === null) return false;
  return compareVersions(a, b) > 0;
}

export interface RestorePlan {
  problems: string[];
  notes: string[];
  manifest?: Manifest;
}

/** A restore touches qdrant only when the config has one and with a backup that holds a snapshot. */
export function restoresQdrant(cfg: Config, manifest: Manifest): boolean {
  return backsUpQdrant(cfg) && manifest.files["qdrant.snapshot"] !== undefined;
}

/** What to say when the backup and the config disagree about qdrant, or null. */
function qdrantLeftNote(cfg: Config, name: string, manifest: Manifest): string | null {
  const held = manifest.files["qdrant.snapshot"] !== undefined;
  if (held === backsUpQdrant(cfg)) return null;
  return held
    ? `${name} holds a qdrant snapshot, but the config has no qdrant block; ` +
      "qdrant is left as it is"
    : `${name} holds no qdrant snapshot; qdrant is left as it is`;
}

/**
 * What must hold before a restore changes anything. Read-only; checks every file's sha256.
 * `n8nVersion` is the n8n version installed when the restore runs, if not the one installed now
 * (`rollback` installs the backup's version first). `extraNeeds` (kB per path) is disk that the
 * run needs beyond the restore, summed with it per file system; `what` names the run in the disk
 * line.
 */
export async function restorePreflight(
  ctx: InstallContext,
  name: string,
  opts: { dbOnly: boolean; n8nVersion?: string; extraNeeds?: [string, number][]; what?: string },
): Promise<RestorePlan> {
  const { runner, cfg } = ctx;
  const dir = cfg.backup.directory;
  if (!(await isRoot(runner))) {
    return { problems: ["restore must run as root (use sudo)"], notes: [] };
  }
  const complete = async () =>
    (await listBackups(runner, dir)).filter((b) => b.manifest?.status === "complete")
      .map((b) => b.name);
  if (!BACKUP_NAME.test(name) || !(await runner.stat(`${dir}/${name}`))?.isDirectory) {
    const have = await complete();
    return {
      problems: [
        `${name} is not a backup in ${dir}; complete backups: ${have.join(", ") || "none"}`,
      ],
      notes: [],
    };
  }
  const folder = `${dir}/${name}`;
  let manifest: Manifest;
  try {
    manifest = await readManifest(runner, folder);
  } catch (e) {
    return { problems: [(e as Error).message], notes: [] };
  }
  const problems: string[] = [];
  const notes: string[] = [];
  if (manifest.status !== "complete") problems.push(`${name} is incomplete`);
  if (manifest.database !== cfg.postgres.database) {
    problems.push(
      `${name} holds the database ${manifest.database}, the config says ${cfg.postgres.database}`,
    );
  }
  const qdrant = !opts.dbOnly && restoresQdrant(cfg, manifest) ? qdrantTarget(cfg) : null;
  // An incomplete backup is refused anyway; what it lacks says nothing about qdrant.
  const left = !opts.dbOnly && manifest.status === "complete"
    ? qdrantLeftNote(cfg, name, manifest)
    : null;
  if (left) notes.push(left);
  const needed: BackupFile[] = opts.dbOnly
    ? ["db.dump"]
    : backupFiles(cfg).filter((f) => f !== "qdrant.snapshot" || qdrant !== null);
  for (const f of needed) {
    const want = manifest.files[f];
    const st = await runner.stat(`${folder}/${f}`);
    if (!want || !st?.isFile) {
      problems.push(`${folder}/${f} is missing`);
    } else if (st.size !== want.size) {
      problems.push(`${folder}/${f} has ${st.size} bytes, the manifest says ${want.size}`);
    } else if ((await sha256File(runner, `${folder}/${f}`)) !== want.sha256) {
      problems.push(`${folder}/${f} does not match its sha256 in the manifest`);
    }
  }
  if (!(await ctx.state.has("n8n"))) problems.push("n8n was not installed by n8c on this host");
  const n8n = opts.n8nVersion ?? await installedN8nVersion(runner);
  if (newerVersion(manifest.n8nVersion, n8n)) {
    problems.push(
      `${name} is of n8n ${manifest.n8nVersion}, newer than the installed ${n8n}; ` +
        "n8n cannot run on a database of a newer version",
    );
  } else if (n8n !== null && n8n !== manifest.n8nVersion) {
    notes.push(
      `${name} is of n8n ${manifest.n8nVersion}; n8n ${n8n} migrates the database at its start`,
    );
  }
  if (qdrant) {
    const target = await qdrantRestoreProblems(ctx, qdrant);
    problems.push(...target.problems);
    notes.push(...target.notes);
    const installed = await qdrant.version(runner);
    if (newerVersion(manifest.qdrantVersion, installed)) {
      problems.push(
        `${name} is of qdrant ${manifest.qdrantVersion}, newer than the installed ${installed}`,
      );
    }
  }
  if ((await readDbPassword(runner)) === null) {
    problems.push("no database password in /etc/n8n/n8n.env; run `n8c ctl install` first");
  }
  try {
    preRestoreName(cfg.postgres.database, restoreStamp(ctx.now()));
  } catch (e) {
    problems.push((e as Error).message);
  }
  if ((await runner.run("pg_isready", ["-q"])).code !== 0) {
    problems.push("postgres does not accept connections");
  } else if (!(await databaseExists(runner, cfg.postgres.database))) {
    // Stopped first: install starts a stopped n8n afresh, but gives up on one that kept crashing.
    const what = opts.what ?? "the restore";
    problems.push(
      `the database ${cfg.postgres.database} is missing, and ${what} needs one to put aside; run ` +
        "`systemctl stop n8n`, then `n8c ctl install`, which creates it empty and starts n8n on " +
        `it, then run ${what} again right away`,
    );
    notes.push(...await leftovers(ctx));
  }
  if (problems.length > 0) return { problems, notes, manifest };

  // Room for the second copy of everything that is renamed aside rather than replaced.
  const dumpKb = Math.ceil(manifest.files["db.dump"]!.size / 1024);
  const liveKb = Math.ceil((await databaseSizeBytes(runner, cfg.postgres.database)) / 1024);
  const needs: [string, number][] = [[POSTGRES_DATA, Math.max(liveKb, dumpKb * 4)]];
  if (!opts.dbOnly) {
    const kb = (f: BackupFile) => Math.ceil(manifest.files[f]!.size / 1024);
    needs.push(["/var/lib/n8n", (kb("etc-n8n.tar.gz") + kb("var-lib-n8n.tar.gz")) * 3]);
    if (qdrant?.foreign) {
      // Unpacked in the storage first; the copy it is read from may be on another disk.
      needs.push([qdrant.storage, kb("qdrant.snapshot") * 2]);
      needs.push([qdrant.snapshots, kb("qdrant.snapshot")]);
    } else if (qdrant) needs.push([QDRANT_HOME, kb("qdrant.snapshot") * 2]);
  }
  needs.push(...opts.extraNeeds ?? []);
  problems.push(...await spaceProblems(runner, needs, opts.what ?? "the restore"));

  notes.push(...await leftovers(ctx));
  return { problems, notes, manifest };
}

/** What earlier restores kept aside, so the operator can see it and remove it. */
async function leftovers(ctx: InstallContext): Promise<string[]> {
  const { runner, cfg } = ctx;
  const out: string[] = [];
  const db = cfg.postgres.database;
  const res = await runner.run("psql", [
    "-X",
    "-q",
    "-A",
    "-t",
    "-d",
    "postgres",
    "-c",
    `SELECT datname FROM pg_database WHERE datname LIKE '${db}\\_pre\\_restore\\_%' ORDER BY 1`,
  ], { user: "postgres" });
  for (const n of res.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "")) {
    out.push(`an earlier restore kept the database ${n}`);
  }
  for (const path of asideFolders(cfg)) {
    const parent = path.slice(0, path.lastIndexOf("/"));
    const base = path.slice(parent.length + 1);
    for (const n of await runner.listDir(parent)) {
      if (n.startsWith(`${base}.pre-restore-`)) out.push(`an earlier restore kept ${parent}/${n}`);
    }
  }
  return out;
}

export const N8N_STOP = "n8n: stop";
export const N8N_START = "n8n: start and wait until ready";

export function stopN8nAction(ctx: InstallContext): Action {
  return {
    name: N8N_STOP,
    undo: ["systemctl start n8n"],
    run: async () => void await runChecked(ctx.runner, "systemctl", ["stop", "n8n"]),
  };
}

/**
 * Stops n8n and keeps it from starting until `startN8nAction` runs or the host is put back: for a
 * restore or rollback, whose actions between the two are `rest`.
 */
export function stopAndHoldN8nAction(
  ctx: InstallContext,
  run: {
    command: Unfinished["command"];
    backup: string;
    ts: string;
    dbOnly: boolean;
    /** The run replaces qdrant's storage (`restoresQdrant`). */
    qdrant: boolean;
  },
  rest: Action[],
): Action {
  const stop = stopN8nAction(ctx);
  // For the report of a run that failed; the record on disk has the line of `releaseLine`.
  const undo = [`rm -f ${UNFINISHED_PATH} ${HOLD_PATH} && systemctl daemon-reload`, ...stop.undo!];
  return {
    ...stop,
    undo,
    async run() {
      await stop.run();
      await holdN8n(ctx.runner, {
        command: run.command,
        backup: run.backup,
        startedAt: ctx.now().toISOString(),
        kept: [
          `the database ${preRestoreName(ctx.cfg.postgres.database, run.ts)}`,
          ...(run.dbOnly ? [] : asideFolders(ctx.cfg)
            .filter((path) => path !== qdrantFolder(ctx.cfg) || run.qdrant)
            .map((path) => `${path}.pre-restore-${run.ts}`)),
        ],
        undo: [
          ...[...rest].reverse().flatMap((a) => [...a.undo ?? [], ...a.undoIfKilled ?? []]),
          await releaseLine(ctx.runner),
          ...stop.undo!,
        ],
      });
    },
  };
}

/** Starts n8n and waits until it answers (see waitForN8n for the outcomes). */
export function startN8nAction(ctx: InstallContext, readyTimeoutMs: number): Action {
  return {
    name: N8N_START,
    // An n8n that did not get ready may still run; its data must not be replaced under it.
    undo: ["systemctl stop n8n"],
    leftChanged: true,
    async run() {
      await releaseN8n(ctx.runner);
      await runChecked(ctx.runner, "systemctl", ["start", "n8n"]);
      await waitForN8n(ctx, { readyTimeoutMs, readyIntervalMs: 5000 });
    },
  };
}

/**
 * The actions of a restore between stopping and starting n8n: the database, and without
 * `dbOnly` the n8n folders, qdrant (see `restoresQdrant`) and the role password of the restored
 * env file.
 */
export function restoreDataActions(
  ctx: InstallContext,
  folder: string,
  manifest: Manifest,
  ts: string,
  opts: { dbOnly: boolean },
): Action[] {
  const { cfg } = ctx;
  const database = restoreDatabaseAction(ctx, `${folder}/db.dump`, ts);
  const actions: Action[] = [database];
  if (!opts.dbOnly) {
    // Whether a killed run changed the password is not known; setting it to the env file's is right
    // either way.
    database.undoIfKilled = [rolePasswordLine(cfg)];
    actions.push(...restoreN8nFilesActions(ctx, folder, ts));
    if (restoresQdrant(cfg, manifest)) {
      actions.push(
        ...restoreQdrantActions(ctx, `${folder}/qdrant.snapshot`, manifest.qdrantCollections, ts),
      );
    }
    actions.push({
      name: `postgres: password of ${cfg.postgres.user} from the restored /etc/n8n/n8n.env`,
      async run() {
        const quiet = () => {};
        const log = { info: quiet, error: quiet };
        const step = rolePasswordStep(ctx);
        const apply = () => {
          // The undo lines run in reverse, and this one needs the old env file back: it goes after
          // the database's, which come after the env file's.
          database.undo = [...database.undo!, rolePasswordLine(cfg)];
          return step.apply();
        };
        await runSteps([{ ...step, apply }], { dryRun: false, log });
      },
    });
  }
  return actions;
}

/** One `kept  …` line per thing a restore of run `ts` renamed aside, with how to remove it. */
export async function keptLines(
  ctx: InstallContext,
  ts: string,
  dbOnly: boolean,
): Promise<string[]> {
  const db = preRestoreName(ctx.cfg.postgres.database, ts);
  const out = [
    `kept  the old database as ${db}: remove with: runuser -u postgres -- psql -c "DROP DATABASE ${db}"`,
  ];
  if (!dbOnly) {
    for (const path of asideFolders(ctx.cfg)) {
      const aside = `${path}.pre-restore-${ts}`;
      if (await ctx.runner.exists(aside)) out.push(`kept  ${aside}: remove with: rm -rf ${aside}`);
    }
  }
  return out;
}

/**
 * The lines after a restore or rollback stopped at an action: when only n8n was stopped, that
 * nothing changed and n8n started again; otherwise the actions in `changed`, the failed one when it
 * left its change in place, and, in reverse order, the lines that put them back.
 */
export async function reportRestoreFailure(
  ctx: InstallContext,
  what: string,
  e: ActionError,
  changed: Action[],
): Promise<void> {
  const { runner, log } = ctx;
  log.error(`${what} failed at "${e.action}": ${e.detail}`);
  const { partly } = e;
  if (changed.every((a) => a.name === N8N_STOP) && !partly && e.action !== N8N_START) {
    try {
      await releaseN8n(runner);
    } catch (e) {
      log.error(
        `nothing was changed, but n8n is still kept from starting (${(e as Error).message}): run ` +
          `${await releaseLine(runner)}, then systemctl start n8n`,
      );
      return;
    }
    const start = await runner.run("systemctl", ["start", "n8n"]);
    log.error(
      start.code === 0
        ? "nothing was changed; n8n was started again"
        : "nothing was changed, but n8n did not start again: run systemctl start n8n",
    );
    return;
  }
  log.error("changed so far:");
  for (const a of changed) log.error(`  ${a.name}`);
  if (partly) log.error(`  ${partly.name} (part of it)`);
  const undo = [...changed, ...(partly ? [partly] : [])].reverse().flatMap((a) => a.undo ?? []);
  if (await hasUnfinished(runner)) log.error(HELD);
  if (undo.length > 0) {
    log.error("to put the host back as it was, run as root, in this order:");
    for (const l of undo) log.error(`  ${l}`);
  }
}

/**
 * `n8c ctl restore BACKUP`: preflight, then stop n8n, restore the database (and without
 * `--db-only` the n8n folders, qdrant and the role password of the restored env file), start
 * n8n and wait for it, and print the status report. Nothing is deleted: what is replaced is kept
 * under a `pre_restore` name. On a failure it prints what changed and how to put it back; n8n then
 * cannot start, and no other run changes the host, until that is done (`unfinished.ts`).
 */
export async function runRestore(
  ctx: InstallContext,
  name: string,
  opts: { dbOnly: boolean; dryRun: boolean; n8nReadyTimeoutMs?: number; watch?: ActionWatch },
): Promise<number> {
  const { runner, cfg, log } = ctx;
  const plan = await restorePreflight(ctx, name, { dbOnly: opts.dbOnly });
  for (const n of plan.notes) log.info(`NOTE ${n}`);
  if (plan.problems.length > 0) {
    for (const p of plan.problems) log.error(`preflight: ${p}`);
    log.error("restore stopped before changing anything");
    return 1;
  }
  log.info("preflight passed");
  const manifest = plan.manifest!;
  const folder = `${cfg.backup.directory}/${name}`;
  const ts = restoreStamp(ctx.now());

  const data = restoreDataActions(ctx, folder, manifest, ts, opts);
  const run = {
    command: "restore",
    backup: name,
    ts,
    dbOnly: opts.dbOnly,
    qdrant: restoresQdrant(cfg, manifest),
  } as const;
  const actions: Action[] = [
    stopAndHoldN8nAction(ctx, run, data),
    ...data,
    startN8nAction(ctx, opts.n8nReadyTimeoutMs ?? 15 * 60_000),
  ];

  if (opts.dryRun) {
    log.info(`restore from ${folder}${opts.dbOnly ? " (database only)" : ""} (dry run)`);
    await runActions(actions, { dryRun: true, log });
    log.info("dry run: nothing changed");
    return 0;
  }
  log.info(`restore from ${folder}${opts.dbOnly ? " (database only)" : ""}`);
  try {
    await runActions(actions, { dryRun: false, log, watch: opts.watch });
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    await reportRestoreFailure(ctx, "restore", e, e.done);
    return 1;
  }

  log.info(`restore complete from ${name}`);
  for (const l of await keptLines(ctx, ts, opts.dbOnly)) log.info(l);
  log.info("status:");
  return await runStatus(runner, cfg, { json: false, now: ctx.now() }, (l) => log.info(l));
}
