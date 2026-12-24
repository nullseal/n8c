import { failure, runChecked } from "./exec.ts";
import type { Runner } from "./runner.ts";

/** Long-running file work (dump, tar, copy) may take hours on a big host, never forever. */
export const LONG_TIMEOUT_MS = 6 * 3600_000;

/** The nearest folder at or above `path` that exists. */
async function existingParent(runner: Runner, path: string): Promise<string> {
  let p = path;
  while (p !== "/" && !(await runner.exists(p))) p = p.slice(0, p.lastIndexOf("/")) || "/";
  return p;
}

/** Free space for root on the file system that holds `path` (or would hold it). */
export async function freeKb(
  runner: Runner,
  path: string,
): Promise<{ mount: string; availableKb: number }> {
  const at = await existingParent(runner, path);
  const res = await runChecked(runner, "df", ["-Pk", at]);
  // split always gives at least one element, so there is a last line.
  const cols = res.stdout.trim().split("\n").at(-1)!.trim().split(/\s+/);
  const available = Number(cols[3]);
  if (cols.length < 6 || !Number.isFinite(available)) {
    throw new Error(`df -Pk ${at} gave no free space`);
  }
  return { mount: cols.slice(5).join(" "), availableKb: available };
}

/**
 * Disk space used by `path` and everything below it; 0 when it is missing. `live`: a program writes there
 * meanwhile, so du's exit 1 for a file that has just gone is no failure when it gives a size all the same.
 */
export async function usedKb(runner: Runner, path: string, live = false): Promise<number> {
  if (!(await runner.exists(path))) return 0;
  const args = ["-sk", path];
  const res = await runner.run("du", args, { timeoutMs: LONG_TIMEOUT_MS });
  const enough = res.code === 0 || (live && res.code === 1 && /^\d+\s/.test(res.stdout.trim()));
  if (!enough || res.timedOut) throw new Error(failure("du", args, res));
  const kb = Number(res.stdout.trim().split(/\s+/)[0]);
  if (!Number.isFinite(kb)) throw new Error(`du -sk ${path} gave no size`);
  return kb;
}

/** The sha256 of a file, as lowercase hex. */
export async function sha256File(runner: Runner, path: string): Promise<string> {
  const res = await runChecked(runner, "sha256sum", [path], { timeoutMs: LONG_TIMEOUT_MS });
  const sum = res.stdout.trim().split(/\s+/)[0];
  if (!/^[0-9a-f]{64}$/.test(sum)) throw new Error(`sha256sum ${path} gave no sha256`);
  return sum;
}

/**
 * Flushes the files and folders (their entries, not what is below them) to disk, so that a power cut
 * cannot lose them.
 */
export async function flush(runner: Runner, paths: string[]): Promise<void> {
  await runChecked(runner, "sync", paths, { timeoutMs: LONG_TIMEOUT_MS });
}
