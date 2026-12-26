import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { fsError } from "./errors.ts";
import { FOLDERS, oldFolder } from "./places.ts";

export const LOCK_PATH = "/run/n8c.lock";
/** The lock of n8c 0.11.0 and earlier. */
export const OLD_LOCK_PATH = "/run/n8nctl.lock";

export class LockError extends Error {
  /** The holder's pid as written in the lock file, or 0 when it could not be read. */
  readonly pid: number;
  constructor(pid: number) {
    super(`another n8c ctl run holds the lock (pid ${pid || "unknown"})`);
    this.pid = pid;
    this.name = "LockError";
  }
}

export interface Lock {
  release(): Promise<void>;
}

async function readHolder(path: string): Promise<number> {
  try {
    const pid = Number((await fs.readFile(path, "utf8")).trim());
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

/** Exit code `flock` gives when another open file holds the lock. */
const HELD = 75;

/**
 * Takes an exclusive flock on the open file `fd` through util-linux's `flock`. Node.js has no
 * flock of its own, but a lock belongs to the open file, which the child shares: it stays held
 * after `flock` exits, until this process closes `fd` or ends.
 */
function flock(fd: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "flock",
      ["--nonblock", "--exclusive", "--conflict-exit-code", String(HELD), "3"],
      { stdio: ["ignore", "ignore", "pipe", fd] },
    );
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e: NodeJS.ErrnoException) =>
      reject(
        e.code === "ENOENT"
          ? new Error("flock was not found; it comes with util-linux, which every Ubuntu has")
          : e,
      ));
    child.on("close", (code) => {
      if (code === 0) resolve(true);
      else if (code === HELD) resolve(false);
      else reject(new Error(`flock failed (exit ${code}): ${stderr.trim()}`));
    });
  });
}

/**
 * Take the host-wide lock: an exclusive kernel lock (flock) on the lock file.
 * Throws LockError when another open file holds it. The kernel drops the lock
 * when the holder exits, so a crashed run never leaves a stale lock behind.
 * The file is never deleted; it only records the holder's pid for messages.
 */
export async function acquireLock(path: string = LOCK_PATH, pid: number = process.pid): Promise<Lock> {
  // A refused open is PermissionDeniedError, which main reports as "must run as root".
  const file = await fs.open(path, "a+", 0o600).catch((e) => {
    throw fsError(e);
  });
  try {
    if (!(await flock(file.fd))) throw new LockError(await readHolder(path));
    await file.truncate(0);
    await file.write(String(pid), 0);
  } catch (e) {
    await file.close();
    throw e;
  }
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      // Closing the last descriptor of the open file drops the lock.
      await file.close();
    },
  };
}

/**
 * The lock of a run: `path`, and on a host with the old names (its lock file or `oldFolders`) the lock of
 * 0.11.0 too. An old binary may still run there, or start meanwhile: n8nctl's own, by its timer.
 */
export async function acquireHostLock(
  path: string = LOCK_PATH,
  oldPath: string = OLD_LOCK_PATH,
  oldFolders: string[] = FOLDERS.map(oldFolder),
): Promise<Lock> {
  const lock = await acquireLock(path);
  try {
    let isOld = false;
    for (const p of [oldPath, ...oldFolders]) isOld ||= await fs.stat(p).then(() => true, () => false);
    const old = isOld ? await acquireLock(oldPath) : null;
    return {
      release: async () => {
        await old?.release();
        await lock.release();
      },
    };
  } catch (e) {
    await lock.release();
    throw e;
  }
}
