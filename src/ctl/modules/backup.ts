import { type CheckItem, item } from "../core/check.ts";
import { backsUpQdrant, type Config } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { lastLines, runChecked } from "../core/exec.ts";
import { afterRename, newWords } from "../core/places.ts";
import type { Runner } from "../core/runner.ts";
import type { CheckResult, Step } from "../core/step.ts";
import {
  enableAndStart,
  needsReload,
  notLoaded,
  restart,
  UNIT_DIR,
  writeUnit,
} from "../core/systemd.ts";
import { backupService, backupTimer } from "../templates/backup.ts";
import { NotFoundError } from "../core/errors.ts";

export const BACKUP_TIMER = "n8c-backup.timer";
export const BACKUP_SERVICE = "n8c-backup.service";
/** The units of 0.11.0 and earlier, until `install` renames them. */
export const OLD_BACKUP_TIMER = "n8nctl-backup.timer";
export const OLD_BACKUP_SERVICE = "n8nctl-backup.service";

/** The names of the backup units on this host: the old ones while only an old timer is there. */
export async function backupUnits(runner: Runner): Promise<{ timer: string; service: string }> {
  const old = !(await runner.exists(`${UNIT_DIR}/${BACKUP_TIMER}`)) &&
    await runner.exists(`${UNIT_DIR}/${OLD_BACKUP_TIMER}`);
  return old
    ? { timer: OLD_BACKUP_TIMER, service: OLD_BACKUP_SERVICE }
    : { timer: BACKUP_TIMER, service: BACKUP_SERVICE };
}

/**
 * A backup folder name as `backup` writes it: <UTC timestamp>_<n8n version>, where `unknown` stands
 * for the version of an n8n whose package.json could not be read. Restore takes nothing else, and
 * retention and status ignore anything else, such as an operator's copy with a suffix.
 */
export const BACKUP_NAME = /^\d{8}T\d{6}Z_(\d+\.\d+\.\d+|unknown)$/;

/** The data files of a backup, besides manifest.json; see `backupFiles`. */
export const BACKUP_FILES = [
  "db.dump",
  "etc-n8n.tar.gz",
  "var-lib-n8n.tar.gz",
  "qdrant.snapshot",
] as const;
export type BackupFile = (typeof BACKUP_FILES)[number];
export const MANIFEST = "manifest.json";

/** The data files a backup of this config holds: qdrant.snapshot only when it has a qdrant. */
export function backupFiles(cfg: Config): BackupFile[] {
  return BACKUP_FILES.filter((f) => f !== "qdrant.snapshot" || backsUpQdrant(cfg));
}

/**
 * The text of a manifest. 0.11.0 and earlier know the version as `n8nctlVersion`, take a manifest without it
 * for broken, and delete such a backup when `backup.keep` is set. So it stays there under that name too, for
 * a host that goes back to them.
 */
export const manifestText = (m: Manifest): string =>
  `${JSON.stringify({ ...m, n8nctlVersion: m.n8cVersion }, null, 2)}\n`;

/** What a backup holds. Written first as incomplete, rewritten as complete at the very end. */
export interface Manifest {
  formatVersion: 1;
  status: "complete" | "incomplete";
  /** Start of the run (ISO); status reads it for the age of the newest backup. */
  createdAt: string;
  finishedAt?: string;
  n8cVersion: string;
  n8nVersion: string;
  nodeVersion: string;
  postgresVersion: string;
  qdrantVersion: string;
  /** postgres.database at the time of the backup. */
  database: string;
  /**
   * The size of that database just before it was dumped (pg_database_size). Backups of n8c 0.11.0
   * and earlier lack it; restore then estimates the room from the dump.
   */
  databaseBytes?: number;
  n8nRunning: boolean;
  files: Partial<Record<BackupFile, { size: number; sha256: string }>>;
  qdrantCollections: string[];
  warnings: string[];
}

/** 20261213T023005Z_2.49.9 for a backup started at that time of n8n 2.49.9. */
export function backupFolderName(now: Date, n8nVersion: string): string {
  const ts = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${ts}_${n8nVersion}`;
}

const isString = (v: unknown) => typeof v === "string";

/** A manifest from its text; throws a one-line reason for anything else. */
export function parseManifest(text: string): Manifest {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(text);
  } catch {
    throw new Error("not valid JSON");
  }
  if (typeof m !== "object" || m === null || Array.isArray(m)) throw new Error("not an object");
  if (m.formatVersion !== 1) throw new Error(`unknown formatVersion ${String(m.formatVersion)}`);
  if (m.status !== "complete" && m.status !== "incomplete") throw new Error("bad status");
  for (
    const k of [
      "createdAt",
      "n8nVersion",
      "nodeVersion",
      "postgresVersion",
      "qdrantVersion",
      "database",
    ]
  ) {
    if (!isString(m[k])) throw new Error(`bad ${k}`);
  }
  // Backups of 0.11.0 and earlier have the version under the old name.
  const { n8nctlVersion, ...rest } = m;
  const n8cVersion = m.n8cVersion ?? n8nctlVersion;
  if (!isString(n8cVersion)) throw new Error("bad n8cVersion");
  if (typeof m.n8nRunning !== "boolean") throw new Error("bad n8nRunning");
  if (m.databaseBytes !== undefined && !(Number.isSafeInteger(m.databaseBytes) && (m.databaseBytes as number) > 0)) {
    throw new Error("bad databaseBytes");
  }
  const files = m.files as Record<string, unknown>;
  if (typeof files !== "object" || files === null || Array.isArray(files)) {
    throw new Error("bad files");
  }
  for (const [name, f] of Object.entries(files)) {
    const e = f as { size?: unknown; sha256?: unknown };
    if (
      !(BACKUP_FILES as readonly string[]).includes(name) || typeof e !== "object" ||
      e === null || typeof e.size !== "number" || !/^[0-9a-f]{64}$/.test(String(e.sha256))
    ) throw new Error(`bad files entry ${name}`);
  }
  for (const k of ["qdrantCollections", "warnings"]) {
    if (!Array.isArray(m[k]) || !(m[k] as unknown[]).every(isString)) {
      throw new Error(`bad ${k}`);
    }
  }
  return { ...rest, n8cVersion } as unknown as Manifest;
}

/**
 * What a backup holds, in one line for a run's output: when it was made, with which n8n, and the size
 * of each file; for the database also how large it was on the server.
 */
export function backupSummary(manifest: Manifest): string {
  const mb = (bytes: number) => `${Math.ceil(bytes / 1048576)} MB`;
  const files = BACKUP_FILES.filter((f) => manifest.files[f]).map((f) =>
    `${f} ${mb(manifest.files[f]!.size)}` +
    (f === "db.dump" && manifest.databaseBytes ? ` (the database was ${mb(manifest.databaseBytes)})` : "")
  );
  return `made ${manifest.createdAt} with n8n ${manifest.n8nVersion}: ${files.join(", ")}`;
}

/** The manifest of a backup folder; throws a one-line reason naming the file. */
export async function readManifest(runner: Runner, folder: string): Promise<Manifest> {
  const path = `${folder}/${MANIFEST}`;
  let text: string;
  try {
    text = await runner.readFile(path);
  } catch (e) {
    if (e instanceof NotFoundError) throw new Error(`${path} is missing`);
    throw e;
  }
  try {
    return parseManifest(text);
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
}

export interface BackupEntry {
  name: string;
  /** Null when the manifest is missing or unreadable. */
  manifest: Manifest | null;
}

/** The backup folders in `dir` (names that match BACKUP_NAME, folders only), oldest first. */
export async function listBackups(runner: Runner, dir: string): Promise<BackupEntry[]> {
  const out: BackupEntry[] = [];
  for (const name of (await runner.listDir(dir)).filter((n) => BACKUP_NAME.test(n)).sort()) {
    if (!(await runner.stat(`${dir}/${name}`))?.isDirectory) continue;
    let manifest: Manifest | null = null;
    try {
      manifest = await readManifest(runner, `${dir}/${name}`);
    } catch {
      // Treated as incomplete.
    }
    out.push({ name, manifest });
  }
  return out;
}

/**
 * The backups to delete after a complete one: every complete backup beyond the newest `keep`,
 * and every incomplete or unreadable one. Never `justWritten`, which counts as one of the kept,
 * and never a name in `protect` (the backup of the last upgrade), which does not. Without `keep`
 * none at all: n8c deletes a backup only when the config says how many to keep.
 */
export function pruneList(
  backups: BackupEntry[],
  keep: number | undefined,
  justWritten: string,
  protect: string[] = [],
): string[] {
  if (keep === undefined) return [];
  const complete = backups.filter((b) =>
    b.manifest?.status === "complete" && b.name !== justWritten
  )
    .map((b) => b.name).sort().reverse();
  const kept = new Set([justWritten, ...complete.slice(0, Math.max(0, keep - 1)), ...protect]);
  return backups.map((b) => b.name).filter((n) => !kept.has(n)).sort();
}

/** A path that is one plain word on a unit's ExecStart line. */
const UNIT_SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;

/** A scheduled backup runs daily; older than this means it is not running. */
const MAX_AGE_HOURS = 48;

/** Without a schedule no backup is ever late: the line says why it passes. */
const NO_SCHEDULE = "; backup.schedule is not set";

async function newestBackupCheck(runner: Runner, cfg: Config, now: Date): Promise<CheckItem> {
  const name = "newest backup";
  const byHand = cfg.backup.schedule === undefined;
  let names: string[];
  try {
    names = await runner.listDir(cfg.backup.directory);
  } catch (e) {
    // For example not root: the backup folder is root-only. The other checks still run.
    return item(name, false, `cannot check: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Folders only, as retention sees them: a file with a backup-like name is not a backup.
  const folders: string[] = [];
  for (const n of names.filter((n) => BACKUP_NAME.test(n)).sort()) {
    if ((await runner.stat(`${cfg.backup.directory}/${n}`))?.isDirectory) folders.push(n);
  }
  const newest = folders.at(-1);
  if (newest === undefined) return item(name, byHand, `no backups${byHand ? NO_SCHEDULE : ""}`);
  let manifest: { status?: unknown; createdAt?: unknown };
  try {
    manifest = JSON.parse(
      await runner.readFile(`${cfg.backup.directory}/${newest}/manifest.json`),
    );
  } catch {
    return item(name, false, `${newest} has no readable manifest`);
  }
  if (manifest.status !== "complete") return item(name, false, `${newest} is incomplete`);
  const created = Date.parse(String(manifest.createdAt));
  if (Number.isNaN(created)) return item(name, false, `${newest} has no readable manifest`);
  const hours = Math.floor((now.getTime() - created) / 3_600_000);
  const age = `${newest}, ${hours} hours old`;
  return byHand ? item(name, true, age + NO_SCHEDULE) : item(name, hours < MAX_AGE_HOURS, age);
}

/** The newest backup, and with `backup.schedule` the timer that takes them. */
export async function backupChecks(runner: Runner, cfg: Config, now: Date): Promise<CheckItem[]> {
  if (cfg.backup.schedule === undefined) return [await newestBackupCheck(runner, cfg, now)];
  let enabled = await isEnabled(runner, BACKUP_TIMER);
  // A rename that was cut off can leave both files, with the old timer still the one that runs.
  if (!enabled && await runner.exists(`${UNIT_DIR}/${OLD_BACKUP_TIMER}`)) {
    enabled = await isEnabled(runner, OLD_BACKUP_TIMER);
  }
  return [
    await newestBackupCheck(runner, cfg, now),
    item("backup timer", enabled, enabled ? "enabled" : "not enabled"),
  ];
}

/**
 * Install steps for the backups. Without `backup.schedule`: the step that takes away the timer of an
 * earlier config (see `timerOffStep`), then the backup folder (2). With it, in order:
 *
 * 1. `n8c-backup.service` (oneshot, runs `/usr/local/bin/n8c ctl backup
 *    --config /etc/n8c/config.yaml`) and `n8c-backup.timer` (`OnCalendar=`
 *    from `backup.schedule`, `Persistent=true`) via `writeUnit`, rendered from
 *    `src/templates/backup.ts`. The schedule is checked with
 *    `systemd-analyze calendar` first. Records `backupTimer` right after. A
 *    changed timer of an active timer unit is restarted so the new schedule counts.
 * 2. The backup folder `backup.directory`, root:root 700. A missing folder is created and
 *    recorded in the state file as n8c's; an existing one is accepted only when it is
 *    already root:root 700 or recorded as n8c's (then its mode and owner are put back).
 *    Any other existing folder is refused and left as it is: install never takes over a
 *    folder it did not create.
 * 3. The timer enabled and started.
 *
 * The `backup` command itself arrives in phase 3. The timer is installed now so
 * `status` passes; until then each scheduled run fails and shows up in the journal
 * and as "no backups" in `status`.
 *
 * The service names the `--config` path of this install run (`ctx.configPath`), so
 * a scheduled backup reads the same config. A path with spaces or other characters
 * a unit line cannot hold as one argument is refused.
 */
export function backupTimerInstallSteps(ctx: InstallContext): Step[] {
  const { runner, cfg } = ctx;
  const { directory: dir, schedule } = cfg.backup;
  const folder: Step = {
    name: "backup directory",
    async check() {
      return await backupDirectoryCheck(ctx);
    },
    async apply() {
      if ((await backupDirectoryCheck(ctx)).state === "done") return;
      if ((await runner.stat(dir)) === null) {
        // Recorded first, so a run that dies right after the mkdir still knows it is ours.
        await ctx.state.recordFolder(dir, ctx.now());
      }
      // Only a folder n8c creates now or created before gets here (see the check).
      await runner.mkdir(dir, { mode: 0o700, owner: "root:root" });
    },
  };
  if (schedule === undefined) return [timerOffStep(ctx), folder];
  // Under the old name, which `install` has renamed before it gets here, the old config path stays.
  const units = async (): Promise<[string, string][]> => {
    const { timer, service } = await backupUnits(runner);
    const configPath = timer === BACKUP_TIMER ? afterRename(ctx.configPath) : ctx.configPath;
    return [[service, backupService({ configPath })], [timer, backupTimer({ schedule })]];
  };

  return [
    {
      name: "backup timer units",
      async check() {
        for (const [name, content] of await units()) {
          const current = await readOrNull(runner, `${UNIT_DIR}/${name}`);
          if (current === null) return needed(`${UNIT_DIR}/${name} is missing`);
          // A unit of 0.11.0 that only has the old names in it waits for the rename.
          const same = name.startsWith("n8nctl") ? newWords(current) === newWords(content) : current === content;
          if (!same) return needed(`${UNIT_DIR}/${name} differs from the config`);
          if (await needsReload(runner, name)) return needed(notLoaded(name));
        }
        if (!(await ctx.state.has("backupTimer"))) {
          return needed("the backup timer is not recorded in the state file");
        }
        return DONE;
      },
      async apply() {
        const problem = await backupUnitsProblem(ctx);
        if (problem) throw new Error(problem);
        const { timer } = await backupUnits(runner);
        let timerChanged = false;
        for (const [name, content] of await units()) {
          const changed = await writeUnit(runner, name, content);
          if (name === timer) timerChanged = changed;
        }
        await ctx.state.record("backupTimer", ctx.now());
        if (timerChanged && (await isActive(runner, timer))) {
          await restart(runner, timer);
        }
      },
    },
    folder,
    {
      name: "backup timer enabled",
      async check() {
        const { timer } = await backupUnits(runner);
        if (!(await isEnabled(runner, timer))) return needed(`${timer} is not enabled`);
        if (!(await isActive(runner, timer))) return needed(`${timer} is not active`);
        return DONE;
      },
      async apply() {
        await enableAndStart(runner, (await backupUnits(runner)).timer);
      },
    },
  ];
}

/**
 * Without `backup.schedule`: disables the timer that an earlier config asked for and removes its
 * units. The service goes with the timer, which alone starts it. The record goes last, so a run that
 * dies in between, even before systemd has read the change, is finished by the next one.
 */
export function timerOffStep(ctx: InstallContext): Step {
  const { runner, state } = ctx;
  const timers = [BACKUP_TIMER, OLD_BACKUP_TIMER];
  const paths = [...timers, BACKUP_SERVICE, OLD_BACKUP_SERVICE].map((u) => `${UNIT_DIR}/${u}`);
  const why = "but the config has no backup.schedule";
  return {
    name: "backup timer off",
    async check() {
      for (const path of paths) {
        if (await runner.exists(path)) return needed(`${path} is there, ${why}`);
      }
      return await state.has("backupTimer")
        ? needed(`the state file still names the backup timer, ${why}`)
        : DONE;
    },
    async apply() {
      for (const timer of timers) {
        if (!(await runner.exists(`${UNIT_DIR}/${timer}`))) continue;
        // systemctl finds a unit by its file, so this comes before the file goes.
        await runChecked(runner, "systemctl", ["disable", "--now", timer]);
        await runner.remove(`${UNIT_DIR}/${timer}`);
      }
      for (const path of paths) if (await runner.exists(path)) await runner.remove(path);
      await runChecked(runner, "systemctl", ["daemon-reload"]);
      await state.forget("backupTimer");
    },
  };
}

/**
 * Why the units of the backup timer cannot be written, or null, also when the config asks for none.
 * adopt asks before it starts.
 */
export async function backupUnitsProblem(ctx: InstallContext): Promise<string | null> {
  const { schedule } = ctx.cfg.backup;
  if (schedule === undefined) return null;
  if (!UNIT_SAFE_PATH.test(ctx.configPath)) {
    return `the config path ${JSON.stringify(ctx.configPath)} cannot be named in a systemd ` +
      `unit; use an absolute path of letters, digits, . _ - /`;
  }
  const cal = await ctx.runner.run("systemd-analyze", ["calendar", schedule]);
  if (cal.code === 0 && !cal.timedOut) return null;
  return `backup.schedule is not a valid systemd OnCalendar value: ${
    lastLines(cal.stderr) || `systemd-analyze exited ${cal.code}`
  }`;
}

/**
 * Done when the backup folder is root:root 700; needed when it is missing or n8c
 * created it and its mode or owner drifted. Throws for a path that is not a folder or a
 * folder n8c did not create with another mode or owner, which install never changes.
 */
export async function backupDirectoryCheck(ctx: InstallContext): Promise<CheckResult> {
  const dir = ctx.cfg.backup.directory;
  const s = await ctx.runner.stat(dir);
  if (s === null) return needed(`${dir} is missing`);
  if (!s.isDirectory) throw new Error(`${dir} exists and is not a folder`);
  if (s.mode === 0o700 && s.owner === "root" && s.group === "root") return DONE;
  const is = `${s.owner}:${s.group} ${s.mode.toString(8)}`;
  if (await ctx.state.createdFolder(dir)) return needed(`${dir} is ${is}, not root:root 700`);
  throw new Error(
    `${dir} exists, is ${is} and was not created by n8c; install changes the mode and ` +
      `owner only of a backup folder it created. Make it root:root 700 yourself (chown ` +
      `root:root ${dir}; chmod 700 ${dir}) or set backup.directory to a folder that does ` +
      `not exist yet`,
  );
}

async function isEnabled(runner: Runner, unit: string): Promise<boolean> {
  const res = await runner.run("systemctl", ["is-enabled", unit]);
  // is-enabled exits 0 for static and alias too, which never start on a schedule.
  return res.code === 0 && res.stdout.trim() === "enabled";
}

export async function isActive(runner: Runner, unit: string): Promise<boolean> {
  const res = await runner.run("systemctl", ["is-active", unit]);
  return res.code === 0 && res.stdout.trim() === "active";
}

async function readOrNull(runner: Runner, path: string): Promise<string | null> {
  try {
    return await runner.readFile(path);
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
}

const DONE: CheckResult = { state: "done" };
const needed = (reason: string): CheckResult => ({ state: "needed", reason });
