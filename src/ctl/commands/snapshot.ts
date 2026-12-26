import type { ActionWatch } from "../core/action.ts";
import { type Config, ConfigError, DEFAULT_CONFIG_PATH, loadConfig, parseConfig } from "../core/config.ts";
import { inPlace } from "../core/places.ts";
import type { InstallContext } from "../core/context.ts";
import { flush } from "../core/disk.ts";
import { type Pace, timed } from "../core/progress.ts";
import { runChecked } from "../core/exec.ts";
import type { Runner } from "../core/runner.ts";
import { OPERATOR_SECRETS_PATH } from "../core/secrets.ts";
import type { Step } from "../core/step.ts";
import { compareVersions, parseVersion } from "../core/version.ts";
import { BACKUP_NAME, MANIFEST, type Manifest, parseManifest, readManifest } from "../modules/backup.ts";
import { backupPreflight, backupSpaceNeeds, restoreNeeds, runBackup, spaceProblems } from "./backup.ts";
import { runInstall } from "./install.ts";
import { runRestore } from "./restore.ts";

/** Where `snapshot` writes its file when `--output` does not say. */
export const DEFAULT_SNAPSHOT_OUTPUT = "/var/backups/n8c-snapshot";

/** The entries of a snapshot file besides the backup's folder. */
const INFO = "snapshot.json";
const CONFIG = "config.yaml";
const SECRETS = "secrets.yaml";

const ROOT_ONLY = { mode: 0o600, owner: "root:root" };
const ROOT_FOLDER = { mode: 0o700, owner: "root:root" };
/** Packing or unpacking a large backup takes its time. */
const TAR_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/** What `snapshot.json` says. */
export interface SnapshotInfo {
  formatVersion: 1;
  createdAt: string;
  n8cVersion: string;
  /** The name of the backup's folder in the file. */
  backup: string;
}

/** The file name of the snapshot of the backup `name`. */
export function snapshotFileName(name: string): string {
  return `n8c-snapshot-${name}.tar`;
}

/** Parses `snapshot.json`; throws with the reason. */
export function parseSnapshotInfo(text: string): SnapshotInfo {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("not an object");
  const info = raw as Record<string, unknown>;
  if (info.formatVersion !== 1) throw new Error(`unknown formatVersion ${String(info.formatVersion)}`);
  for (const key of ["createdAt", "n8cVersion", "backup"]) {
    if (typeof info[key] !== "string") throw new Error(`bad ${key}`);
  }
  if (!BACKUP_NAME.test(info.backup as string)) throw new Error("bad backup");
  return raw as SnapshotInfo;
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/**
 * `n8c ctl snapshot`: a new backup, then one file with that backup, the config and the secrets file,
 * for `n8c ctl install --from` on another host. Changes nothing else on this host; n8n keeps running.
 * Exit 0 when the file is written, 1 otherwise. A dry run writes nothing.
 */
export async function runSnapshot(
  ctx: InstallContext,
  opts: { dryRun: boolean; output: string; version: string; pace?: Pace },
): Promise<number> {
  const { runner, cfg, log } = ctx;
  const stopped = () => {
    log.error("snapshot stopped before writing anything");
    return 1;
  };
  const before = await backupPreflight(ctx);
  if (before.length > 0) {
    for (const p of before) log.error(`preflight: ${p}`);
    return stopped();
  }
  const at = await runner.stat(opts.output);
  if (at && !at.isDirectory) {
    log.error(`preflight: ${opts.output} (--output) is not a folder`);
    return stopped();
  }
  // The backup, and the same again for the file that holds it.
  const needs = await backupSpaceNeeds(ctx);
  const all = needs.reduce((sum, [, kb]) => sum + kb, 0);
  const space = await spaceProblems(runner, [...needs, [opts.output, all]], "a snapshot");
  if (space.length > 0) {
    for (const p of space) log.error(`preflight: ${p}`);
    return stopped();
  }

  log.info("preflight passed: room for the backup and for the snapshot file");
  log.info(
    `snapshot step 1 of 2: a new backup of this host into ${cfg.backup.directory}` +
      (opts.dryRun ? " (dry run)" : "; n8n keeps running"),
  );
  let name = "";
  const code = await runBackup(ctx, { dryRun: opts.dryRun, version: opts.version, made: (n) => name = n });
  if (opts.dryRun) {
    if (code === 0) {
      log.info(
        `snapshot step 2 of 2: would write the backup, ${ctx.configPath} and ${OPERATOR_SECRETS_PATH} (when it ` +
          `is there) into one file in ${opts.output}`,
      );
      log.info("dry run: no snapshot written");
    }
    return code;
  }
  if (name === "") {
    log.error("snapshot: no file written, as the backup is not complete");
    return 1;
  }

  const file = `${opts.output}/${snapshotFileName(name)}`;
  const stage = `${opts.output}/.n8c-snapshot-${name}`;
  const partial = `${file}.partial`;
  // Where this host has it: under the old name until install has renamed the folder.
  const secretsPath = await inPlace(runner, OPERATOR_SECRETS_PATH);
  const secrets = await runner.exists(secretsPath);
  const backupMb = Math.ceil(
    Object.values((await readManifest(runner, `${cfg.backup.directory}/${name}`)).files)
      .reduce((sum, f) => sum + f!.size, 0) / 1048576,
  );
  log.info(
    `snapshot step 2 of 2: writing ${file}: the backup ${name} (${backupMb} MB), ${ctx.configPath}` +
      (secrets ? ` and ${OPERATOR_SECRETS_PATH}` : `; there is no ${OPERATOR_SECRETS_PATH} on this host`),
  );
  log.info("  this copies the backup once; a large one takes a few minutes");
  try {
    await runner.mkdir(opts.output, ROOT_FOLDER);
    if (await runner.exists(stage)) await runner.remove(stage);
    await runner.mkdir(stage, ROOT_FOLDER);
    const info: SnapshotInfo = {
      formatVersion: 1,
      createdAt: ctx.now().toISOString(),
      n8cVersion: opts.version,
      backup: name,
    };
    const entries = [INFO, CONFIG];
    await runner.writeFile(`${stage}/${INFO}`, `${JSON.stringify(info, null, 2)}\n`, ROOT_ONLY);
    await runner.writeFile(`${stage}/${CONFIG}`, await runner.readFile(ctx.configPath), ROOT_ONLY);
    if (secrets) {
      await runner.writeFile(`${stage}/${SECRETS}`, await runner.readFile(secretsPath), ROOT_ONLY);
      entries.push(SECRETS);
    }
    // Created empty and root-only first: tar must never write the secrets into a readable file.
    await runner.writeFile(partial, "", ROOT_ONLY);
    await timed(log, `writing ${file}`, () =>
      runChecked(
        runner,
        "tar",
        ["-cf", partial, "-C", stage, ...entries, "-C", cfg.backup.directory, name],
        { timeoutMs: TAR_TIMEOUT_MS },
      ), opts.pace);
    log.info("  written; flushing it to the disk");
    await flush(runner, [partial]);
    await runner.rename(partial, file);
    await flush(runner, [opts.output]);
  } catch (e) {
    log.error(`snapshot failed: ${message(e)}`);
    log.error(`the backup ${name} is complete and stays in ${cfg.backup.directory}; no snapshot file was written`);
    await runner.remove(partial).catch(() => {});
    await runner.remove(stage).catch(() => {});
    return 1;
  }
  await runner.remove(stage).catch(() => {});
  const size = (await runner.stat(file))?.size ?? 0;
  log.info(`snapshot complete: ${file}, ${Math.ceil(size / 1048576)} MB`);
  log.info("It holds n8n's encryption key, the database password and your secrets file: keep it root-only, and delete the copies you no longer need.");
  log.info("To set up another host from it:");
  log.info("  1. copy the file to that host and put n8c there (the same version of n8c or a later one)");
  log.info(`  2. on that host: sudo n8c ctl install --from <the file>`);
  log.info(`     It uses the config in the file. To change it first (a domain, an address), put your own config at ${DEFAULT_CONFIG_PATH} there before step 2.`);
  log.info("n8n on this host keeps running and nothing here changed. Two n8n with the same data both run the schedules and webhooks: stop the one you do not want (sudo systemctl stop n8n).");
  return code;
}

/** What `install --from` read in a snapshot file before anything changed. */
export interface SnapshotSource {
  file: string;
  info: SnapshotInfo;
  manifest: Manifest;
  /** The config of the run, and its text when it comes from the file and is not on the host yet. */
  cfg: Config;
  configText: string | null;
  /** The secrets file of the snapshot, when it has one. */
  secretsText: string | null;
}

/** An entry of the snapshot file as text. */
async function entry(runner: Runner, file: string, path: string): Promise<string> {
  return (await runChecked(runner, "tar", ["-xOf", file, path], { timeoutMs: TAR_TIMEOUT_MS })).stdout;
}

/**
 * Reads the snapshot `file` for `install --from`: what it says, its backup's manifest and the config
 * to install with. That is the config at `configPath` when one is there, so that an operator can
 * change it for the new host first; else the one in the file. Read-only. Throws a ConfigError for a
 * config that is not valid, and an Error with one line for a file that is not a snapshot.
 */
export async function readSnapshot(runner: Runner, file: string, configPath: string): Promise<SnapshotSource> {
  const st = await runner.stat(file);
  if (!st?.isFile) throw new Error(`${file} (--from) is not a file`);
  let names: string[];
  try {
    names = (await runChecked(runner, "tar", ["-tf", file], { timeoutMs: TAR_TIMEOUT_MS })).stdout.split("\n");
  } catch (e) {
    throw new Error(`${file} (--from) is not a snapshot of n8c ctl: tar cannot list it: ${message(e)}`);
  }
  if (!names.includes(INFO) || !names.includes(CONFIG)) {
    throw new Error(`${file} (--from) is not a snapshot of n8c ctl: it holds no ${INFO} or no ${CONFIG}`);
  }
  let info: SnapshotInfo;
  let manifest: Manifest;
  try {
    info = parseSnapshotInfo(await entry(runner, file, INFO));
  } catch (e) {
    throw new Error(`${file} (--from): ${INFO}: ${message(e)}`);
  }
  try {
    manifest = parseManifest(await entry(runner, file, `${info.backup}/${MANIFEST}`));
  } catch (e) {
    throw new Error(`${file} (--from): the manifest of its backup ${info.backup}: ${message(e)}`);
  }
  const secretsText = names.includes(SECRETS) ? await entry(runner, file, SECRETS) : null;
  if (await runner.exists(configPath)) {
    return { file, info, manifest, cfg: await loadConfig(runner, configPath), configText: null, secretsText };
  }
  const configText = await entry(runner, file, CONFIG);
  let cfg: Config;
  try {
    cfg = parseConfig(configText);
  } catch (e) {
    const problems = e instanceof ConfigError ? e.problems : [message(e)];
    throw new ConfigError(problems.map((p) => `${CONFIG} in ${file}: ${p}`));
  }
  return { file, info, manifest, cfg, configText, secretsText };
}

/** Why the snapshot cannot be installed with this config on this host; one line per problem. */
async function fromProblems(ctx: InstallContext, src: SnapshotSource): Promise<string[]> {
  const { runner, cfg } = ctx;
  const { info, manifest } = src;
  const problems: string[] = [];
  if (manifest.status !== "complete") problems.push(`the backup ${info.backup} in ${src.file} is not complete`);
  if (manifest.database !== cfg.postgres.database) {
    problems.push(
      `the snapshot holds the database ${manifest.database}, but postgres.database in ${ctx.configPath} is ` +
        `${cfg.postgres.database}; they must be the same`,
    );
  }
  const made = parseVersion(manifest.n8nVersion);
  const wanted = parseVersion(cfg.n8n.version);
  if (made && wanted && compareVersions(made, wanted) > 0) {
    problems.push(
      `the snapshot was made with n8n ${manifest.n8nVersion}, but n8n.version in ${ctx.configPath} is ` +
        `${cfg.n8n.version}: n8n cannot read the data of a newer n8n; set n8n.version to ${manifest.n8nVersion} or later`,
    );
  }
  const lacking = (["db.dump", "etc-n8n.tar.gz", "var-lib-n8n.tar.gz"] as const).filter((f) => !manifest.files[f]);
  if (lacking.length > 0) {
    problems.push(`the backup ${info.backup} in ${src.file} lacks ${lacking.join(", ")}`);
    return problems;
  }
  const folder = `${cfg.backup.directory}/${info.backup}`;
  if (await runner.exists(folder) && !(await unpacked(runner, folder, manifest))) {
    problems.push(
      `${folder} exists already and is not the backup of this snapshot; move it away, or restore it by its name with ` +
        "`n8c ctl restore`",
    );
  }
  try {
    const kb = Object.values(manifest.files).reduce((sum, f) => sum + Math.ceil(f!.size / 1024), 0);
    const needs = await restoreNeeds(ctx, manifest, {
      dbOnly: false,
      qdrant: manifest.files["qdrant.snapshot"] !== undefined && (cfg.qdrant !== undefined || cfg.backup.qdrant !== undefined),
    });
    problems.push(...await spaceProblems(runner, [[cfg.backup.directory, kb], ...needs], "the snapshot"));
  } catch (e) {
    problems.push(`cannot check the free disk: ${message(e)}`);
  }
  return problems;
}

/**
 * `runner` as it will be once `files` (path to text, root-only) are written: what a dry run checks
 * against, as install reads the config and the secrets file that the real run writes first.
 */
function withFiles(runner: Runner, files: Map<string, string>): Runner {
  if (files.size === 0) return runner;
  const own: Partial<Runner> = {
    readFile: (path) => files.has(path) ? Promise.resolve(files.get(path)!) : runner.readFile(path),
    readRegularFile: (path, max, opts) =>
      files.has(path)
        ? Promise.resolve({ kind: "file", text: files.get(path)! })
        : runner.readRegularFile(path, max, opts),
    exists: (path) => files.has(path) ? Promise.resolve(true) : runner.exists(path),
    stat: (path) =>
      files.has(path)
        ? Promise.resolve({
          mode: 0o600,
          owner: "root",
          group: "root",
          isFile: true,
          isDirectory: false,
          size: new TextEncoder().encode(files.get(path)!).length,
        })
        : runner.stat(path),
  };
  return new Proxy(runner, {
    get(target, prop) {
      const mine = own[prop as keyof Runner];
      if (mine) return mine;
      const value = target[prop as keyof Runner] as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Whether `folder` holds the complete backup of `manifest` already, from an earlier run. */
async function unpacked(runner: Runner, folder: string, manifest: Manifest): Promise<boolean> {
  try {
    const there = await readManifest(runner, folder);
    return there.status === "complete" && there.createdAt === manifest.createdAt;
  } catch {
    return false;
  }
}

/**
 * `n8c ctl install --from FILE`: writes the snapshot's config and secrets file when this host has
 * none, installs, unpacks the snapshot's backup into backup.directory and restores it. Each part is
 * safe to run again, so a failed run is repeated with the same command. Exit code as install and
 * restore: 0 done, 1 a check or step failed.
 */
export async function runInstallFrom(
  ctx: InstallContext,
  src: SnapshotSource,
  opts: {
    dryRun: boolean;
    /** Replaces install's steps, for tests only. */
    steps?: (ctx: InstallContext) => Step[];
    watch?: ActionWatch;
    n8nReadyTimeoutMs?: number;
    pace?: Pace;
  },
): Promise<number> {
  const { runner, cfg, log } = ctx;
  const name = src.info.backup;
  const folder = `${cfg.backup.directory}/${name}`;
  log.info(`snapshot ${src.file}: n8n ${src.manifest.n8nVersion}, backup ${name}, made by n8c ${src.info.n8cVersion}`);
  log.info(
    src.configText === null
      ? `config: ${ctx.configPath} of this host (the one in the snapshot is not used)`
      : `config: the one in the snapshot; it is written to ${ctx.configPath}`,
  );
  const problems = await fromProblems(ctx, src);
  if (problems.length > 0) {
    for (const p of problems) log.error(`preflight: ${p}`);
    log.error("install stopped before changing anything");
    return 1;
  }
  const secretsPath = await inPlace(runner, OPERATOR_SECRETS_PATH);
  const writeSecrets = src.secretsText !== null && !(await runner.exists(secretsPath));
  const backupMb = Math.ceil(Object.values(src.manifest.files).reduce((sum, f) => sum + f!.size, 0) / 1048576);
  const databaseMb = Math.ceil((src.manifest.databaseBytes ?? 0) / 1048576);
  const what = `the database${databaseMb > 0 ? ` (${databaseMb} MB)` : ""}, n8n's files` +
    (src.manifest.files["qdrant.snapshot"] ? " and qdrant" : "");
  log.info("preflight passed: the snapshot fits this config, and there is room to unpack and restore it");
  const step = (n: number, text: string) => log.info(`install --from step ${n} of 4: ${text}`);
  if (opts.dryRun) {
    step(1, "the config and the secrets file (dry run)");
    if (src.configText !== null) log.info(`would write ${ctx.configPath} from the snapshot`);
    const coming = new Map<string, string>();
    if (src.configText !== null) coming.set(ctx.configPath, src.configText);
    if (writeSecrets) {
      coming.set(secretsPath, src.secretsText!);
      log.info(`would write ${secretsPath} from the snapshot`);
    }
    step(2, `install n8n ${cfg.n8n.version} and what it needs on this host (dry run)`);
    const dry = { ...ctx, runner: withFiles(runner, coming) };
    const code = await runInstall(dry, { dryRun: true, steps: opts.steps?.(dry) });
    if (code !== 0) return code;
    step(3, `unpack the backup (dry run)`);
    log.info(`would unpack the backup ${name} (${backupMb} MB) into ${cfg.backup.directory}`);
    step(4, `restore the data (dry run)`);
    log.info(`would restore ${name}: ${what}`);
    log.info("dry run: nothing changed");
    return 0;
  }

  step(1, "the config and the secrets file");
  if (src.configText === null && !writeSecrets) log.info("nothing to write: this host has both already");

  if (src.configText !== null) {
    await runner.mkdir(ctx.configPath.replace(/\/[^/]*$/, "") || "/");
    await runner.createFile(ctx.configPath, src.configText, ROOT_ONLY);
    log.info(`wrote ${ctx.configPath}`);
  }
  if (writeSecrets) {
    await runner.mkdir(secretsPath.replace(/\/[^/]*$/, ""));
    await runner.createFile(secretsPath, src.secretsText!, ROOT_ONLY);
    log.info(`wrote ${secretsPath}`);
  }
  step(2, `install n8n ${cfg.n8n.version} and what it needs on this host; this is the long part on a new host`);
  const again = `fix what it names, then run the same command again: sudo n8c ctl install --from ${src.file}`;
  const installed = await runInstall(ctx, { dryRun: false, steps: opts.steps?.(ctx) });
  if (installed !== 0) {
    log.error(`the install did not finish, so nothing was restored; ${again}`);
    return installed;
  }

  step(3, `unpack the backup ${name} (${backupMb} MB) into ${cfg.backup.directory}`);
  if (await unpacked(runner, folder, src.manifest)) {
    log.info(`the backup ${name} is in ${cfg.backup.directory} already`);
  } else {
    try {
      // tar keeps the modes of the entries, 700 and 600; root owns what root unpacks.
      await timed(log, `unpacking the backup ${name}`, () =>
        runChecked(
          runner,
          "tar",
          ["-xf", src.file, "-C", cfg.backup.directory, "--no-same-owner", name],
          { timeoutMs: TAR_TIMEOUT_MS },
        ), opts.pace);
      await flush(runner, [folder, cfg.backup.directory]);
    } catch (e) {
      log.error(`could not unpack the backup ${name} into ${cfg.backup.directory}: ${message(e)}`);
      await runner.remove(folder).catch(() => {});
      log.error(`n8n is installed and empty, and nothing was restored; ${again}`);
      return 1;
    }
    log.info(`unpacked the backup ${name} into ${cfg.backup.directory}`);
  }
  step(4, `restore ${what}; n8n stops for it and starts again at the end`);
  const restored = await runRestore(ctx, name, {
    dbOnly: false,
    dryRun: false,
    watch: opts.watch,
    n8nReadyTimeoutMs: opts.n8nReadyTimeoutMs,
  });
  if (restored !== 0) {
    log.error(
      `n8n is installed, but the restore of ${name} did not finish; do what it says above, then run: ` +
        `sudo n8c ctl restore ${name}`,
    );
    return restored;
  }
  log.info(`install --from complete: this host runs n8n with the data of the snapshot ${src.file}`);
  log.info(
    "The host the snapshot came from was not changed. If its n8n still runs, both run the same schedules and " +
      "webhooks: stop the one you do not want (sudo systemctl stop n8n).",
  );
  log.info(`The snapshot file holds n8n's encryption key and passwords: delete ${src.file} when you no longer need it.`);
  return 0;
}
