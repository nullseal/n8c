import { runChecked } from "./exec.ts";
import type { Runner } from "./runner.ts";
import { NotFoundError } from "./errors.ts";

export const UNIT_DIR = "/etc/systemd/system";

const UNIT_NAME = /^[A-Za-z0-9@._-]+\.(service|timer|socket|path|mount|target)$/;

/**
 * Write /etc/systemd/system/<name> (root 644, atomically) and run
 * `systemctl daemon-reload`, but only when the content differs from what is
 * there. Returns true when it changed. The caller decides whether a running
 * service needs a restart.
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
  if (current === content) return false;
  await runner.writeFile(path, content, { mode: 0o644, owner: "root:root" });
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
