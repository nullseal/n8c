import { chmod, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { assertEquals, assertMatch, assertThrows } from "./helpers/assert.ts";
import { IS_ROOT, unprivileged } from "./helpers/privileges.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";
import { ConsoleLogger, FileLogger, logFileName, MemoryLogger } from "../../src/ctl/core/log.ts";

test("logFileName uses a compact UTC timestamp", () => {
  assertEquals(
    logFileName("install", new Date("2026-12-13T03:15:07.123Z")),
    "20261213T031507Z-install.log",
  );
});

test("MemoryLogger keeps lines and marks errors", () => {
  const log = new MemoryLogger();
  log.info("one");
  log.error("two");
  assertEquals(log.lines, ["one", "ERROR two"]);
});

test("FileLogger writes a root-only file and echoes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const path = `${dir}/logs/run.log`;
  const echoed: string[] = [];
  const log = new FileLogger(path, (l) => echoed.push(l));
  log.info("hello");
  log.error("bad");
  log.close();
  const text = await readFile(path, "utf8");
  assertMatch(text, /^\S+ hello\n\S+ ERROR bad\n$/);
  assertEquals((await stat(path)).mode & 0o777, 0o600);
  assertEquals(echoed, ["hello", "ERROR bad"]);
  await rm(dir, { recursive: true, force: true });
});

test("FileLogger tightens an existing log folder to 0700", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const logs = `${dir}/logs`;
  await mkdir(logs, { mode: 0o755 });
  await chmod(logs, 0o755);
  const log = new FileLogger(`${logs}/run.log`, () => {});
  log.close();
  assertEquals((await stat(logs)).mode & 0o777, 0o700);
  await rm(dir, { recursive: true, force: true });
});

test("ConsoleLogger echoes lines and marks errors", () => {
  const out: string[] = [];
  const log = new ConsoleLogger((l) => out.push(l));
  log.info("one");
  log.error("two");
  assertEquals(out, ["one", "ERROR two"]);
});

test("FileLogger.detail writes to the file only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const echoed: string[] = [];
  const log = new FileLogger(`${dir}/run.log`, (l) => echoed.push(l));
  log.detail("$ apt-get update");
  log.close();
  assertMatch(await readFile(`${dir}/run.log`, "utf8"), /^\S+ \$ apt-get update\n$/);
  assertEquals(echoed, []);
  await rm(dir, { recursive: true, force: true });
});

test("a console that went away never ends a run; the file keeps every line", async () => {
  let calls = 0;
  const broken = (_: string) => {
    calls++;
    throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  };
  new ConsoleLogger(broken).info("a");
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const log = new FileLogger(`${dir}/x.log`, broken);
  log.info("one");
  log.error("two");
  log.close();
  const text = await readFile(`${dir}/x.log`, "utf8");
  assertEquals(text.split("\n").filter((l) => l).map((l) => l.split(" ").slice(1).join(" ")), [
    "one",
    "ERROR two",
  ]);
  assertEquals(calls, 2); // once per logger, then it stops trying
  await rm(dir, { recursive: true, force: true });
});

test("FileLogger reports a log it may not write as PermissionDenied", { skip: IS_ROOT && !process.seteuid }, async () => {
  // Without root's rights nothing can be made in / or /usr; as root this runs as nobody.
  await unprivileged(() => {
    assertThrows(() => new FileLogger("/n8c-ctl-no-access/x.log", () => {}), PermissionDeniedError);
    assertThrows(() => new FileLogger("/usr/n8c-ctl-no-access.log", () => {}), PermissionDeniedError);
  });
});

// Only root can give a folder to another user that the test then runs as.
test("FileLogger writes into a log folder it may not tighten, and leaves it as it is", { skip: !IS_ROOT }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await chmod(dir, 0o777);
  await unprivileged(() => {
    const log = new FileLogger(`${dir}/run.log`, () => {});
    log.info("hello");
    log.close();
  });
  assertEquals((await stat(dir)).mode & 0o777, 0o777);
  assertMatch(await readFile(`${dir}/run.log`, "utf8"), /Z hello\n$/);
  await rm(dir, { recursive: true, force: true });
});
