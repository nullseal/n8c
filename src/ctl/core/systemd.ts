import { runChecked } from "./exec.ts";
import type { Runner } from "./runner.ts";
import { NotFoundError } from "./errors.ts";

export const UNIT_DIR = "/etc/systemd/system";

const UNIT_NAME = /^[A-Za-z0-9@._-]+\.(service|timer|socket|path|mount|target)$/;

/**
 * Whether systemd has yet to read the unit's current file: a run died, or its daemon-reload failed,
 * after the file was written. The file then looks current while the old settings still hold. False
 * for a unit systemd does not know and on a host without systemctl.
 */
export async function needsReload(runner: Runner, name: string): Promise<boolean> {
  const res = await runner.run("systemctl", ["show", name, "--property=NeedDaemonReload"]);
  return res.stdout.trim() === "NeedDaemonReload=yes";
}

/** The reason a step gives when `needsReload`. */
export function notLoaded(name: string): string {
  return `systemd has not read the current ${UNIT_DIR}/${name}`;
}

/**
 * Write /etc/systemd/system/<name> (root 644, atomically) and run
 * `systemctl daemon-reload`, but only when the content differs from what is
 * there or systemd has not read it yet. Returns true when it reloaded. The caller
 * decides whether a running service needs a restart.
 */
export async function writeUnit(runner: Runner, name: string, content: string): Promise<boolean> {
  if (!UNIT_NAME.test(name) || name.startsWith(".")) {
    throw new Error(`not a unit name: ${JSON.stringify(name)}`);
  }
  const path = `${UNIT_DIR}/${name}`;
  let current: string | null;
  try {
    current = await runner.readFile(path);
  } catch (e) {
    if (!(e instanceof NotFoundError)) throw e;
    current = null;
  }
  if (current !== content) {
    await runner.writeFile(path, content, { mode: 0o644, owner: "root:root" });
  } else if (!(await needsReload(runner, name))) {
    return false;
  }
  await runChecked(runner, "systemctl", ["daemon-reload"]);
  return true;
}

/** `systemctl enable --now`; a running unit is left running, not restarted. */
export async function enableAndStart(runner: Runner, unit: string): Promise<void> {
  await runChecked(runner, "systemctl", ["enable", "--now", unit]);
}

export async function restart(runner: Runner, unit: string): Promise<void> {
  await runChecked(runner, "systemctl", ["restart", unit]);
}

/**
 * Call `probe` every `intervalMs` until it returns true or `timeoutMs` has passed.
 * A probe that throws counts as not ready. Returns whether it became ready.
 */
export async function waitReady(
  probe: () => Promise<boolean>,
  opts: { timeoutMs: number; intervalMs: number },
): Promise<boolean> {
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    try {
      if (await probe()) return true;
    } catch {
      // Not ready yet.
    }
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(opts.intervalMs, left)));
  }
}
