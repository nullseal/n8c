import { flush } from "./disk.ts";
import { PermissionDeniedError } from "./errors.ts";
import { runChecked } from "./exec.ts";
import { isOwed, marker, owe, PENDING_DIR, settle } from "./pending.ts";
import { logPlace } from "./places.ts";
import type { Runner } from "./runner.ts";
import { UNIT_DIR } from "./systemd.ts";

/**
 * A restore or rollback that has begun to replace n8n's data and has not finished. While it is
 * recorded, n8n cannot start, also after a reboot or a kill in the middle: n8n on the new, empty
 * database shows its owner setup page to whoever reaches it first.
 *
 * The record is a marker in the pending folder, and a drop-in of n8n.service asserts that the
 * marker is absent. `systemctl mask` cannot do this: it refuses a unit whose file is in
 * /etc/systemd/system, as n8n's is, and `--runtime` is overruled by that file and gone after a reboot.
 * `disable` would not stop a start by hand or by `install`.
 */
export interface Unfinished {
  command: "restore" | "rollback";
  /** The backup's name. */
  backup: string;
  startedAt: string;
  /** What the run keeps of what it replaces: the database and the folders. */
  kept: string[];
  /** The shell lines that put the host back, whichever action the run ended in. */
  undo: string[];
}

export const UNFINISHED_PATH = `${PENDING_DIR}/restore`;
const HOLD_DIR = `${UNIT_DIR}/n8n.service.d`;
export const HOLD_PATH = `${HOLD_DIR}/n8c-restore.conf`;
/** The drop-in of 0.11.0 and earlier. */
const OLD_HOLD_PATH = `${HOLD_DIR}/n8nctl-restore.conf`;

const hold = (mark: string) => `# Written by n8c ctl while a restore or rollback replaces n8n's data: until it has finished,
# n8n must not start. Any n8c ctl command that changes the host says what to do.
[Unit]
AssertPathExists=!${mark}
`;

/** The drop-ins that are there, under today's name or the old one. */
export async function holdPaths(runner: Runner): Promise<string[]> {
  const there: string[] = [];
  for (const path of [HOLD_PATH, OLD_HOLD_PATH]) if (await runner.exists(path)) there.push(path);
  return there;
}

/**
 * The shell line that lets n8n start again, for an operator who put the data back by hand. A drop-in
 * under the old name holds nothing back once the record is gone.
 */
export async function releaseLine(runner: Runner): Promise<string> {
  const paths = [await marker(runner, "restore"), HOLD_PATH];
  if (await runner.exists(OLD_HOLD_PATH)) paths.push(OLD_HOLD_PATH);
  return `rm -f ${paths.join(" ")} && systemctl daemon-reload`;
}

/** That n8n does not start, for the reports. */
export const HELD = "n8n is kept from starting until the host is put back, also after a reboot";

/** Records the run and keeps n8n from starting. Call it once n8n is stopped, before any change. */
export async function holdN8n(runner: Runner, u: Unfinished): Promise<void> {
  await owe(runner, "restore", `${JSON.stringify(u, null, 2)}\n`);
  if (!(await runner.exists(HOLD_DIR))) {
    await runner.mkdir(HOLD_DIR, { mode: 0o755, owner: "root:root" });
  }
  const mark = await marker(runner, "restore");
  await runner.writeFile(HOLD_PATH, hold(mark), { mode: 0o644, owner: "root:root" });
  await flush(runner, [mark, folderOf(mark), HOLD_PATH, HOLD_DIR, UNIT_DIR]);
  await runChecked(runner, "systemctl", ["daemon-reload"]);
}

/** Lets n8n start again, when it was kept from it. The marker goes first: the drop-in alone is harmless. */
export async function releaseN8n(runner: Runner): Promise<void> {
  const holds = await holdPaths(runner);
  if (!(await isOwed(runner, "restore")) && holds.length === 0) return;
  await settle(runner, "restore");
  for (const path of holds) await runner.remove(path);
  // The folder may hold an operator's own drop-ins.
  await runner.run("rmdir", ["--ignore-fail-on-non-empty", HOLD_DIR]);
  // On disk before n8n runs: a marker that came back in a power cut would ask to undo a good restore.
  await flush(runner, [folderOf(await marker(runner, "restore"))]);
  await runChecked(runner, "systemctl", ["daemon-reload"]);
}

const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

function parse(text: string): Unfinished | null {
  let u: Partial<Unfinished> | null;
  try {
    u = JSON.parse(text);
  } catch {
    return null;
  }
  return u !== null && strings([u.command, u.backup, u.startedAt]) && strings(u.kept) &&
      strings(u.undo)
    ? u as Unfinished
    : null;
}

/** Whether a restore or rollback is recorded as unfinished; false when only root could tell. */
export async function hasUnfinished(runner: Runner): Promise<boolean> {
  try {
    return await isOwed(runner, "restore");
  } catch (e) {
    if (e instanceof PermissionDeniedError) return false;
    throw e;
  }
}

/** What to tell the operator about an unfinished restore or rollback; null when there is none. */
export async function unfinishedLines(runner: Runner): Promise<string[] | null> {
  if (!(await hasUnfinished(runner))) return null;
  const mark = await marker(runner, "restore");
  const u = parse(await runner.readFile(mark));
  if (u === null) {
    return [
      `a restore or rollback has not finished, and its record ${mark} cannot be read`,
      HELD,
      `look at the newest restore or rollback log in ${(await logPlace(runner)).dir}, and at the databases and ` +
      "folders with pre_restore or pre-restore in their name, which hold what it replaced",
      `once the data is right, run as root: ${await releaseLine(runner)}, then systemctl start n8n`,
    ];
  }
  return [
    `the ${u.command} ${u.command === "rollback" ? "to" : "of"} ${u.backup}, started at ` +
    `${u.startedAt}, has not finished; if no n8c ctl runs now, it was cut off (a reboot, a kill) ` +
    "or it failed",
    HELD,
    `what it had replaced by then is kept: ${u.kept.join(", ")}`,
    "a program that it started may still run; wait until this prints nothing: " +
    "pgrep -af '[p]g_restore|[n]pm install|[t]ar -xzpf'",
    "to put the host back as it was, run as root, in this order, and stop at a line that prints " +
    "an error:",
    ...u.undo.map((l) => `  ${l}`),
    `then run the ${u.command} again, if you still want it`,
  ];
}
