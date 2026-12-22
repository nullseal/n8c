import { failure } from "./exec.ts";
import type { Runner, RunOptions } from "./runner.ts";

/** Seconds apt-get waits for another apt or dpkg (for example unattended-upgrades) to finish. */
export const APT_LOCK_TIMEOUT_S = 600;

/** Per apt-get run; a stuck download must not hang install forever. */
const APT_RUN_TIMEOUT_MS = 30 * 60 * 1000;

/** A Debian package name, optionally with :arch and =version. Never an option. */
const PACKAGE = /^[a-z0-9][a-z0-9+.-]+(:[a-z0-9]+)?(=[A-Za-z0-9.+~:-]+)?$/;

export interface AptOptions {
  /** Tries per apt-get command, the first included. Default 3. */
  attempts?: number;
  /** Pause between tries. Default 10000. */
  retryDelayMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function aptGet(runner: Runner, args: string[], opts: Required<AptOptions>): Promise<void> {
  const full = ["-q", "-o", `DPkg::Lock::Timeout=${APT_LOCK_TIMEOUT_S}`, ...args];
  const runOpts: RunOptions = {
    env: { DEBIAN_FRONTEND: "noninteractive" },
    timeoutMs: APT_RUN_TIMEOUT_MS,
  };
  for (let attempt = 1;; attempt++) {
    const res = await runner.run("apt-get", full, runOpts);
    if (res.code === 0 && !res.timedOut) return;
    if (attempt >= opts.attempts) {
      throw new Error(failure("apt-get", full, res, ` after ${attempt} attempts`));
    }
    await sleep(opts.retryDelayMs);
  }
}

/**
 * `apt-get update`, then `apt-get install -y` the packages, without questions
 * (DEBIAN_FRONTEND=noninteractive). Each waits up to APT_LOCK_TIMEOUT_S for the
 * dpkg lock and is retried on failure. Installing what is already installed is
 * harmless, but steps should check `packageInstalled` first to stay quiet.
 */
export async function aptInstall(
  runner: Runner,
  packages: string[],
  opts: AptOptions = {},
): Promise<void> {
  if (packages.length === 0) return;
  for (const p of packages) {
    if (!PACKAGE.test(p)) throw new Error(`not a package name: ${JSON.stringify(p)}`);
  }
  const o = { attempts: opts.attempts ?? 3, retryDelayMs: opts.retryDelayMs ?? 10_000 };
  await aptGet(runner, ["update"], o);
  await aptGet(runner, ["install", "-y", ...packages], o);
}

/** True when dpkg reports the package as installed (not merely configured or removed). */
export async function packageInstalled(runner: Runner, name: string): Promise<boolean> {
  const res = await runner.run("dpkg-query", ["-W", "-f=${Status}", name]);
  return res.code === 0 && res.stdout.trim() === "install ok installed";
}
