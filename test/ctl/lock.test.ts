import { execFile, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { promisify } from "node:util";
import { assert, assertEquals, assertRejects } from "./helpers/assert.ts";
import { acquireLock, LockError } from "../../src/ctl/core/lock.ts";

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
