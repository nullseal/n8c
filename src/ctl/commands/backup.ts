import { type Action, ActionError, runActions } from "../core/action.ts";
import type { InstallContext } from "../core/context.ts";
import { flush, freeKb, sha256File, usedKb } from "../core/disk.ts";
import type { Runner } from "../core/runner.ts";
import {
  type BackupFile,
  backupFiles,
  backupFolderName,
  listBackups,
  MANIFEST,
  type Manifest,
  pruneList,
} from "../modules/backup.ts";
import { installedN8nVersion, N8N_CONFIG_DIR, N8N_HOME } from "../modules/n8n.ts";
import { archiveN8nFiles } from "../modules/n8n-backup.ts";
import { databaseSizeBytes, dumpDatabase, postgresServerVersion } from "../modules/postgres.ts";
import { snapshotQdrant } from "../modules/qdrant-backup.ts";
import {
  qdrantBackupProblems,
  qdrantRestoreWarnings,
  type QdrantTarget,
  qdrantTarget,
} from "../modules/qdrant-target.ts";

/** Room left over on top of the estimate. */
export const SPARE_KB = 256 * 1024;

const MANIFEST_FILE = { mode: 0o600, owner: "root:root" };

export async function isRoot(runner: Runner): Promise<boolean> {
  const res = await runner.run("id", ["-u"]);
  return res.code === 0 && res.stdout.trim() === "0";
}

async function isActive(runner: Runner, unit: string): Promise<boolean> {
  const res = await runner.run("systemctl", ["is-active", unit]);
  return res.code === 0 && res.stdout.trim() === "active";
}

const mb = (kb: number) => Math.ceil(kb / 1024);

/** The space problems of a run that needs `needs` (kB per path), grouped per file system. */
export async function spaceProblems(
  runner: Runner,
  needs: [string, number][],
  what: string,
): Promise<string[]> {
  const perMount = new Map<string, { need: number; free: number; paths: string[] }>();
  for (const [path, kb] of needs) {
    const { mount, availableKb } = await freeKb(runner, path);
    const m = perMount.get(mount) ?? { need: SPARE_KB, free: availableKb, paths: [] };
    m.need += kb;
    m.paths.push(path);
    perMount.set(mount, m);
  }
  const out: string[] = [];
  for (const [mount, m] of perMount) {
    if (m.free < m.need) {
      out.push(
        `not enough free disk on ${mount} for ${what}: needs about ${mb(m.need)} MB ` +
          `(for ${m.paths.join(", ")}), ${mb(m.free)} MB free`,
      );
    }
  }
  return out;
}

/** What must hold before a backup starts; one line per problem. Read-only. */
export async function backupPreflight(ctx: InstallContext): Promise<string[]> {
  if (!(await isRoot(ctx.runner))) return ["backup must run as root (use sudo)"];
  const problems = await backupReadiness(ctx);
  if (problems.length > 0) return problems;
  return await spaceProblems(ctx.runner, await backupSpaceNeeds(ctx), "a backup");
}

/**
 * The checks of `backupPreflight` other than root and disk: the backup folder, n8n installed
 * by n8c, postgres and the qdrant of the config, if it has one. Read-only.
 */
export async function backupReadiness(ctx: InstallContext): Promise<string[]> {
  const { runner, cfg } = ctx;
  const problems: string[] = [];
  const dir = cfg.backup.directory;
  const st = await runner.stat(dir);
  if (!st?.isDirectory) {
    problems.push(`${dir} (backup.directory) does not exist; run \`n8c ctl install\` first`);
  } else if (st.mode !== 0o700 || st.owner !== "root" || st.group !== "root") {
    problems.push(
      `${dir} is ${st.owner}:${st.group} ${st.mode.toString(8)}; it must be root:root 700, ` +
        "because backups hold secrets",
    );
  }
  if (!(await ctx.state.has("n8n"))) problems.push("n8n was not installed by n8c on this host");
  if ((await runner.run("pg_isready", ["-q"])).code !== 0) {
    problems.push("postgres does not accept connections");
  }
  problems.push(...await qdrantBackupProblems(ctx, qdrantTarget(ctx.cfg)));
  return problems;
}

/** The disk a backup needs, in kB per path; for `spaceProblems`. */
export async function backupSpaceNeeds(ctx: InstallContext): Promise<[string, number][]> {
  const { runner, cfg } = ctx;
  const dir = cfg.backup.directory;
  const dbKb = Math.ceil((await databaseSizeBytes(runner, cfg.postgres.database)) / 1024);
  const n8nKb = (await usedKb(runner, N8N_CONFIG_DIR)) + (await usedKb(runner, N8N_HOME));
  const q = qdrantTarget(cfg);
  if (!q) return [[dir, dbKb + n8nKb]];
  const qdrantKb = await usedKb(runner, q.storage);
  const needs: [string, number][] = [[dir, dbKb + n8nKb + qdrantKb]];
  // qdrant writes the snapshot in its own folder first; on another disk it needs room there.
  if ((await freeKb(runner, q.snapshots)).mount !== (await freeKb(runner, dir)).mount) {
    needs.push([q.snapshots, qdrantKb]);
  }
  return needs;
}

/** `q`: the qdrant of the config; without one the manifest says "none" and nothing asks. */
async function versions(runner: Runner, q: QdrantTarget | null) {
  const node = await runner.run("node", ["--version"]);
  return {
    n8nVersion: (await installedN8nVersion(runner)) ?? "unknown",
    nodeVersion: node.code === 0 ? node.stdout.trim().replace(/^v/, "") : "unknown",
    postgresVersion: await postgresServerVersion(runner),
    qdrantVersion: q ? (await q.version(runner)) ?? "unknown" : "none",
  };
}

/** The actions of one backup, in order, and what they write. Reads versions; changes nothing. */
export interface BackupPlan {
  name: string;
  folder: string;
  actions: Action[];
  /** Filled in by the actions; `status` is "complete" after the last one. */
  manifest: Manifest;
}

/**
 * The first and the last action of a backup: the new folder `name` in `dir` with an incomplete
 * manifest, and the manifest with the size and sha256 of each of `files`, complete.
 */
export function backupFrame(
  runner: Runner,
  dir: string,
  name: string,
  manifest: Manifest,
  files: BackupFile[],
  now: () => Date,
): { begin: Action; finish: Action } {
  const folder = `${dir}/${name}`;
  const writeManifest = () =>
    runner.writeFile(
      `${folder}/${MANIFEST}`,
      `${JSON.stringify(manifest, null, 2)}\n`,
      MANIFEST_FILE,
    );
  return {
    begin: {
      name: `backup folder ${folder}`,
      async run() {
        if (await runner.exists(folder)) throw new Error(`${folder} exists already`);
        await runner.mkdir(folder, { mode: 0o700, owner: "root:root" });
        await writeManifest();
      },
    },
    finish: {
      name: "manifest: sizes, sha256, complete",
      async run() {
        for (const f of files) {
          const st = await runner.stat(`${folder}/${f}`);
          if (!st?.isFile) throw new Error(`${folder}/${f} is missing`);
          manifest.files[f] = { size: st.size, sha256: await sha256File(runner, `${folder}/${f}`) };
        }
        // On disk before the manifest says so, and that before retention deletes an older backup: a
        // power cut must not cost both.
        await flush(runner, [...files.map((f) => `${folder}/${f}`), folder, dir]);
        manifest.status = "complete";
        manifest.finishedAt = now().toISOString();
        await writeManifest();
        await flush(runner, [folder]);
      },
    },
  };
}

/**
 * The actions of a backup: a new folder with an incomplete manifest, the database dump, the
 * n8n archives, the qdrant snapshot (when the config has a qdrant), then the complete manifest.
 * `n8nRunning` says whether n8n runs while they do (`upgrade` stops it first). `version` is
 * n8c's own.
 */
export async function backupActions(
  ctx: InstallContext,
  opts: { version: string; n8nRunning: boolean },
): Promise<BackupPlan> {
  const { runner, cfg } = ctx;
  const q = qdrantTarget(cfg);
  const started = ctx.now();
  const v = await versions(runner, q);
  const files = backupFiles(cfg);
  const name = backupFolderName(started, v.n8nVersion);
  const folder = `${cfg.backup.directory}/${name}`;
  const manifest: Manifest = {
    formatVersion: 1,
    status: "incomplete",
    createdAt: started.toISOString(),
    n8nctlVersion: opts.version,
    ...v,
    database: cfg.postgres.database,
    n8nRunning: opts.n8nRunning,
    files: {},
    qdrantCollections: [],
    warnings: [],
  };
  const frame = backupFrame(runner, cfg.backup.directory, name, manifest, files, ctx.now);
  const snapshot = (target: QdrantTarget): Action => ({
    name: `${target.label}: qdrant.snapshot`,
    async run() {
      manifest.qdrantCollections =
        (await snapshotQdrant(runner, cfg, `${folder}/qdrant.snapshot`))
          .collections;
    },
  });

  const actions: Action[] = [
    frame.begin,
    {
      name: "postgres: db.dump",
      run: () => dumpDatabase(runner, cfg, `${folder}/db.dump`),
    },
    {
      name: "n8n files: etc-n8n.tar.gz, var-lib-n8n.tar.gz",
      async run() {
        manifest.warnings.push(...await archiveN8nFiles(runner, folder, manifest.n8nRunning));
      },
    },
    ...(q ? [snapshot(q)] : []),
    frame.finish,
  ];
  return { name, folder, actions, manifest };
}

/**
 * `n8c ctl backup`: preflight, then the actions of `backupActions`, then retention, which does
 * nothing without `backup.keep`. Exit 0 when
 * the backup is complete and pruning worked, 1 otherwise. A dry run writes nothing.
 */
export async function runBackup(
  ctx: InstallContext,
  opts: { dryRun: boolean; version: string },
): Promise<number> {
  const { runner, cfg, log } = ctx;
  const problems = await backupPreflight(ctx);
  if (problems.length > 0) {
    for (const p of problems) log.error(`preflight: ${p}`);
    log.error("backup stopped before writing anything");
    return 1;
  }
  log.info("preflight passed");
  for (const w of await qdrantRestoreWarnings(ctx)) log.info(`WARN ${w}`);

  const { name, folder, actions, manifest } = await backupActions(ctx, {
    version: opts.version,
    n8nRunning: await isActive(runner, "n8n"),
  });

  if (opts.dryRun) {
    log.info(`backup: ${folder} (dry run)`);
    await runActions(actions, { dryRun: true, log });
    log.info("dry run: nothing written");
    return 0;
  }
  log.info(`backup: ${folder}`);
  try {
    await runActions(actions, { dryRun: false, log });
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    log.error(`backup failed at "${e.action}": ${e.detail}`);
    if (e.done.length > 0) log.error(`backup incomplete: ${folder}`);
    return 1;
  }
  for (const w of manifest.warnings) log.info(`WARN ${w}`);

  let code = 0;
  const backups = await listBackups(runner, cfg.backup.directory);
  // The backup of the last upgrade stays as long as it is the rollback point.
  const rollbackPoint = (await ctx.state.lastUpgrade())?.backup;
  const protect = rollbackPoint && rollbackPoint !== name ? [rollbackPoint] : [];
  if (
    protect.length > 0 &&
    pruneList(backups, cfg.backup.keep, name).includes(protect[0]) &&
    backups.some((b) => b.name === protect[0])
  ) {
    log.info(`kept ${protect[0]} (the backup of the last upgrade; rollback uses it)`);
  }
  for (const old of pruneList(backups, cfg.backup.keep, name, protect)) {
    const b = backups.find((x) => x.name === old)!;
    const why = b.manifest?.status === "complete"
      ? `more than backup.keep ${cfg.backup.keep}`
      : "incomplete";
    try {
      await runner.remove(`${cfg.backup.directory}/${old}`);
      log.info(`pruned ${old} (${why})`);
    } catch (err) {
      log.error(`could not prune ${old}: ${(err as Error).message}`);
      code = 1;
    }
  }
  // Every file has its entry here: the last action set them all, or the run returned 1.
  const total = Object.values(manifest.files).reduce((n, f) => n + f!.size, 0);
  log.info(`backup complete: ${name}, ${Math.ceil(total / 1048576)} MB`);
  return code;
}
