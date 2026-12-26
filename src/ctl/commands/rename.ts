import type { Config } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { flush } from "../core/disk.ts";
import { runChecked } from "../core/exec.ts";
import { LOCK_PATH, OLD_LOCK_PATH } from "../core/lock.ts";
import {
  afterRename,
  type Folder,
  FOLDERS,
  hasContent,
  hasOldFolder,
  LOG_DIR,
  oldFolder,
  renamedFolder,
} from "../core/places.ts";
import type { Runner } from "../core/runner.ts";
import { readOperatorSecrets } from "../core/secrets.ts";
import type { CheckResult, Step } from "../core/step.ts";
import { enableAndStart, UNIT_DIR } from "../core/systemd.ts";
import { holdPaths } from "../core/unfinished.ts";
import {
  BACKUP_SERVICE,
  BACKUP_TIMER,
  backupUnitsProblem,
  isActive,
  OLD_BACKUP_SERVICE,
  OLD_BACKUP_TIMER,
  timerOffStep,
} from "../modules/backup.ts";
import { backupService, backupTimer } from "../templates/backup.ts";

/**
 * Up to 0.11.0 everything that `n8c ctl` put on a host had the name n8nctl. `install` renames it, before
 * its other steps. The order, and why a run that is cut off anywhere leaves a host that works:
 *
 * 1. The backup timer, first: the old service names the old config path, which is gone after 2, while the
 *    new one names the new path, which n8c looks up in the old folder as long as only that is there.
 * 2. The config, before the state: a command of 0.11.0, when that binary is put back halfway, then finds no
 *    config at its default path and stops there, and does not take its own n8n for foreign software.
 * 3. The state with the marks below it. 4. The logs. Each folder is one rename(2), so it is at one of its
 *    two places at any time, and `place` finds it.
 * 5. The lock file, last: until here a run of the old binary is still kept out by it.
 */

const DONE: CheckResult = { state: "done" };
const needed = (reason: string): CheckResult => ({ state: "needed", reason });

const OLD_UNIT_PATHS = [OLD_BACKUP_TIMER, OLD_BACKUP_SERVICE].map((u) => `${UNIT_DIR}/${u}`);
/** When systemd last started the service for a slot (`Persistent=true`): the file's time is what counts. */
const stamp = (timer: string) => `/var/lib/systemd/timers/stamp-${timer}`;

/** What is there under an old name, apart from the lock file, which a reboot removes. */
export async function oldNames(runner: Runner): Promise<string[]> {
  const there: string[] = [];
  for (const dir of FOLDERS) if (await hasOldFolder(runner, dir)) there.push(oldFolder(dir));
  for (const path of OLD_UNIT_PATHS) if (await runner.exists(path)) there.push(path);
  return there;
}

/** Whether `install` has a rename to do or to finish. */
async function toRename(runner: Runner): Promise<boolean> {
  return (await oldNames(runner)).length > 0 || await runner.exists(OLD_LOCK_PATH) ||
    await runner.exists(stamp(OLD_BACKUP_TIMER));
}

/** The keys whose value names a path in a folder that is renamed. */
function valuesInside(value: unknown, key: string): [string, Folder][] {
  if (typeof value === "string") {
    const dir = renamedFolder(value);
    return dir ? [[key, dir]] : [];
  }
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) => valuesInside(v, key ? `${key}.${k}` : k));
}

/** Why nothing may be renamed now; empty on a host without old names. */
export async function renameProblems(ctx: { runner: Runner; cfg: Config }): Promise<string[]> {
  const { runner, cfg } = ctx;
  if (!(await toRename(runner))) return [];
  // Unfinished runs stopped install before this; a hold without its record is the end of one that was cut off.
  const holds = await holdPaths(runner);
  // preflight reports a file that cannot be read.
  const secrets = await readOperatorSecrets(runner).catch(() => ({}));
  return [
    ...(holds.length === 0 ? [] : [
      `${holds.join(" and ")} is left of a restore or rollback that was cut off at its very end; ` +
      `finish it first, as root: rm -f ${holds.join(" ")} && systemctl daemon-reload`,
    ]),
    ...[...valuesInside(cfg, ""), ...valuesInside(secrets, "")].map(([key, dir]) =>
      `${key} names a path in ${oldFolder(dir)}, which install renames to ${dir}; move that file out of ` +
      `${oldFolder(dir)} first, and change ${key} to its new path`
    ),
  ];
}

/** The steps of the rename; none on a host without old names. */
export async function renameSteps(ctx: InstallContext): Promise<Step[]> {
  if (!(await toRename(ctx.runner))) return [];
  return [timerStep(ctx), ...FOLDERS.map((dir) => folderStep(ctx, dir)), lockStep(ctx)];
}

/**
 * Swaps the timers without a slot lost or done twice. The two stamps are one file (a hard link), so the
 * new timer knows every slot that the old one started, up to the very swap. The new timer conflicts with
 * the old one, so its start stops the old one in the same transaction of systemd: also after a kill or a
 * power cut one of the two runs, and never both. The conflict goes once the old unit is gone.
 */
function timerStep(ctx: InstallContext): Step {
  const { runner, cfg } = ctx;
  const { schedule } = cfg.backup;
  const oldStamp = stamp(OLD_BACKUP_TIMER);
  const dropIns = [[OLD_BACKUP_SERVICE, BACKUP_SERVICE], [OLD_BACKUP_TIMER, BACKUP_TIMER]]
    .map(([old, now]) => [`${UNIT_DIR}/${old}.d`, `${UNIT_DIR}/${now}.d`]);
  const unitFile = { mode: 0o644, owner: "root:root" };
  const writeTimer = (text: string) => runner.writeFile(`${UNIT_DIR}/${BACKUP_TIMER}`, text, unitFile);
  const reload = () => runChecked(runner, "systemctl", ["daemon-reload"]);

  /** The new timer in place of the old one. */
  async function takeOver(schedule: string): Promise<void> {
    if (await isActive(runner, BACKUP_TIMER)) return; // a run that was cut off got this far
    for (const [old, now] of dropIns) {
      if (await runner.exists(old)) await runChecked(runner, "cp", ["-aT", old, now]);
    }
    const service = backupService({ configPath: afterRename(ctx.configPath) });
    await runner.writeFile(`${UNIT_DIR}/${BACKUP_SERVICE}`, service, unitFile);
    await writeTimer(backupTimer({ schedule }, OLD_BACKUP_TIMER));
    await reload();
    if (await runner.exists(oldStamp)) {
      if (await runner.exists(stamp(BACKUP_TIMER))) await runner.remove(stamp(BACKUP_TIMER));
      await runChecked(runner, "ln", [oldStamp, stamp(BACKUP_TIMER)]);
    }
    await flush(runner, [UNIT_DIR]);
    await enableAndStart(runner, BACKUP_TIMER);
  }

  return {
    name: "rename the backup timer",
    async check() {
      const old = [...OLD_UNIT_PATHS, ...dropIns.map(([path]) => path), oldStamp];
      let there = false;
      for (const path of old) there ||= await runner.exists(path);
      if (!there) return DONE;
      return needed(
        schedule === undefined
          ? `the config has no backup.schedule, so ${OLD_BACKUP_TIMER} goes`
          : `${OLD_BACKUP_TIMER} and ${OLD_BACKUP_SERVICE} become ${BACKUP_TIMER} and ${BACKUP_SERVICE}`,
      );
    },
    async apply() {
      const problem = await backupUnitsProblem({ ...ctx, configPath: afterRename(ctx.configPath) });
      if (problem) throw new Error(problem);
      if (schedule === undefined) await timerOffStep(ctx).apply();
      else {
        await takeOver(schedule);
        if (await runner.exists(OLD_UNIT_PATHS[0])) {
          await runChecked(runner, "systemctl", ["disable", "--now", OLD_BACKUP_TIMER]);
        }
        // The timer last: while its file is there, a boot could still find its link in timers.target.
        for (const path of [...OLD_UNIT_PATHS].reverse()) if (await runner.exists(path)) await runner.remove(path);
        await writeTimer(backupTimer({ schedule }));
        await reload();
      }
      for (const [old] of dropIns) if (await runner.exists(old)) await runner.remove(old);
      if (await runner.exists(oldStamp)) await runner.remove(oldStamp);
      await flush(runner, [UNIT_DIR]);
    },
  };
}

function folderStep(ctx: InstallContext, dir: Folder): Step {
  const { runner, log } = ctx;
  const old = oldFolder(dir);
  return {
    name: `rename ${old}`,
    async check() {
      if (!(await hasOldFolder(runner, dir))) return DONE;
      return needed(await hasContent(runner, old) ? `it becomes ${dir}` : "it is empty");
    },
    async apply() {
      if (!(await hasContent(runner, old))) {
        await runChecked(runner, "rmdir", [old]);
        return;
      }
      try {
        // The kernel replaces an empty folder at `dir`, and refuses one with anything in it.
        await runner.rename(old, dir);
      } catch (e) {
        throw new Error(
          `${old} cannot be renamed to ${dir}: ${e instanceof Error ? e.message : String(e)}; if it is a ` +
            `mount point, mount it at ${dir}, and run install again`,
        );
      }
      await flush(runner, [dir, dir.slice(0, dir.lastIndexOf("/"))]);
      if (dir === LOG_DIR) log.info(`the log of this run is in ${dir} now`);
    },
  };
}

function lockStep(ctx: InstallContext): Step {
  const { runner } = ctx;
  return {
    name: "remove the old lock file",
    async check() {
      return await runner.exists(OLD_LOCK_PATH)
        ? needed(`${OLD_LOCK_PATH}; the lock is ${LOCK_PATH} now`)
        : DONE;
    },
    // This run holds both, so no other one does.
    apply: () => runner.remove(OLD_LOCK_PATH),
  };
}
