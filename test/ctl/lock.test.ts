import { execFile, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { promisify } from "node:util";
import { assert, assertEquals, assertRejects } from "./helpers/assert.ts";
import { IS_ROOT, unprivileged, withFsHook } from "./helpers/privileges.ts";
import { acquireHostLock, acquireLock, LockError } from "../../src/ctl/core/lock.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";

const LOCK_MODULE = new URL("../../src/ctl/core/lock.ts", import.meta.url).href;

/** Runs `acquireLock(path, pid)` in a separate process; returns what it printed. */
async function tryInOtherProcess(path: string, pid: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const script = `${dir}/take.ts`;
  await writeFile(
    script,
    `import { readFileSync } from "node:fs";
import { acquireLock, LockError } from ${JSON.stringify(LOCK_MODULE)};
try {
  const lock = await acquireLock(${JSON.stringify(path)}, ${pid});
  console.log("taken " + readFileSync(${JSON.stringify(path)}, "utf8"));
  await lock.release();
} catch (e) {
  console.log(e instanceof LockError ? "refused " + e.pid : "error " + e);
}
`,
  );
  const out = await promisify(execFile)(process.execPath, [script]);
  await rm(dir, { recursive: true, force: true });
  return out.stdout.trim();
}

test("takes the lock, writes the pid with mode 0600, and keeps the file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const path = `${dir}/lock`;
  const lock = await acquireLock(path, 4242);
  assertEquals(await readFile(path, "utf8"), "4242");
  assertEquals((await stat(path)).mode & 0o777, 0o600);
  await lock.release();
  assert((await stat(path)).isFile());
  await rm(dir, { recursive: true, force: true });
});

test("a second holder in this process is refused with the first holder's pid", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const path = `${dir}/lock`;
  const lock = await acquireLock(path, 4242);
  const err = await assertRejects(() => acquireLock(path, 5000), LockError);
  assertEquals(err.pid, 4242);
  await lock.release();
  const again = await acquireLock(path, 5000);
  assertEquals(await readFile(path, "utf8"), "5000");
  await again.release();
  await rm(dir, { recursive: true, force: true });
});

test("another process is refused while the lock is held, and takes it after", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const path = `${dir}/lock`;
  const lock = await acquireLock(path, 4242);
  assertEquals(await tryInOtherProcess(path, 5000), "refused 4242");
  await lock.release();
  assertEquals(await tryInOtherProcess(path, 5000), "taken 5000");
  await rm(dir, { recursive: true, force: true });
});

test("a file left behind with a pid but no lock holder is taken over", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const path = `${dir}/lock`;
  await writeFile(path, "4242424");
  const lock = await acquireLock(path, 5000);
  assertEquals(await readFile(path, "utf8"), "5000");
  await lock.release();
  await rm(dir, { recursive: true, force: true });
});

test("an empty lock file held by someone reports pid 0", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const path = `${dir}/lock`;
  const holder = openSync(path, "a+");
  const locked = spawnSync("flock", ["--nonblock", "--exclusive", "3"], {
    stdio: ["ignore", "ignore", "ignore", holder],
  });
  assertEquals(locked.status, 0);
  const err = await assertRejects(() => acquireLock(path, 5000), LockError);
  assertEquals(err.pid, 0);
  closeSync(holder);
  await rm(dir, { recursive: true, force: true });
});

/** Runs `fn` with PATH set to `path` alone, so `flock` is whatever that folder holds. */
async function withPath<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = path;
  try {
    return await fn();
  } finally {
    process.env.PATH = saved;
  }
}

test("a host without flock, or with a broken one, is told so and the lock file is closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await mkdir(`${dir}/none`);
  const none = await withPath(`${dir}/none`, () => assertRejects(() => acquireLock(`${dir}/lock`, 1)));
  assertEquals(none.message, "flock was not found; it comes with util-linux, which every Ubuntu has");
  await mkdir(`${dir}/failing`);
  await writeFile(`${dir}/failing/flock`, "#!/bin/sh\necho 'flock: bad fd' >&2\nexit 3\n", { mode: 0o755 });
  const failing = await withPath(`${dir}/failing`, () => assertRejects(() => acquireLock(`${dir}/lock`, 1)));
  assertEquals(failing.message, "flock failed (exit 3): flock: bad fd");
  // Every failed try closed its file: the lock is free.
  const lock = await acquireLock(`${dir}/lock`, 2);
  await lock.release();
  await rm(dir, { recursive: true, force: true });
});

// Deno looks only for a flock it can run, and so reports this one as not found.
test("a flock that cannot be run is the runtime's own error", { skip: "Deno" in globalThis }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await writeFile(`${dir}/flock`, "x", { mode: 0o644 });
  const refused = await withPath(dir, () => assertRejects(() => acquireLock(`${dir}/lock`, 1)));
  assertEquals((refused as NodeJS.ErrnoException).code, "EACCES");
  await rm(dir, { recursive: true, force: true });
});

test("a lock file the caller may not open is PermissionDenied", { skip: IS_ROOT && !process.seteuid }, async () => {
  // Without root's rights nothing can be made in /; as root this runs as nobody.
  await unprivileged(() => assertRejects(() => acquireLock("/n8c-ctl-no-access.lock", 1), PermissionDeniedError));
});

test("release can be called twice", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const lock = await acquireLock(`${dir}/lock`, 1);
  await lock.release();
  await lock.release();
  await rm(dir, { recursive: true, force: true });
});

test("a holder's pid that is no positive whole number reports pid 0", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const path = `${dir}/lock`;
  const lock = await acquireLock(path, 4242);
  for (const text of ["abc", "-5", "1.5"]) {
    await writeFile(path, text);
    assertEquals((await assertRejects(() => acquireLock(path, 5000), LockError)).pid, 0);
  }
  await lock.release();
  await rm(dir, { recursive: true, force: true });
});

test("a lock file removed while it is held reports pid 0", { skip: "Deno" in globalThis }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const path = `${dir}/lock`;
  const lock = await acquireLock(path, 4242);
  // Someone removes the file between the open and the read of the holder's pid.
  const err = await withFsHook("open", (open) => (async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    await unlink(path);
    return file;
  }) as typeof open, () => assertRejects(() => acquireLock(path, 5000), LockError));
  assertEquals(err.pid, 0);
  assertEquals(err.message, "another n8c ctl run holds the lock (pid unknown)");
  await lock.release();
  await rm(dir, { recursive: true, force: true });
});

test("the host's lock is also the one of 0.11.0, while its file is there", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const [now, old] = [`${dir}/n8c.lock`, `${dir}/n8nctl.lock`];
  const alone = await acquireHostLock(now, old, []);
  await assertRejects(() => stat(old), Error, "ENOENT");
  await alone.release();
  // A run of 0.11.0 goes on: refused, and the new lock is free again.
  const running = await acquireLock(old, 4242);
  assertEquals((await assertRejects(() => acquireHostLock(now, old), LockError)).pid, 4242);
  await (await acquireLock(now)).release();
  await running.release();
  // On a host with an old folder the old lock is taken although its file is gone, as after a reboot.
  await rm(old);
  const rebooted = await acquireHostLock(now, old, [`${dir}/none`, dir]);
  await assertRejects(() => acquireLock(old), LockError);
  await rebooted.release();
  // While n8c runs, 0.11.0 is refused too.
  const both = await acquireHostLock(now, old);
  await assertRejects(() => acquireLock(old), LockError);
  await both.release();
  await (await acquireLock(old)).release();
  await rm(dir, { recursive: true, force: true });
});
