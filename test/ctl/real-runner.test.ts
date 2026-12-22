import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "./helpers/assert.ts";
import { commandLine, RealRunner } from "../../src/ctl/core/real-runner.ts";
import { AlreadyExistsError, NotFoundError } from "../../src/ctl/core/errors.ts";

const r = new RealRunner();

test("run returns code, stdout and stderr", async () => {
  const res = await r.run("sh", ["-c", "echo out; echo err >&2; exit 3"]);
  assertEquals(res, { code: 3, stdout: "out\n", stderr: "err\n" });
});

test("run passes stdin and env", async () => {
  assertEquals((await r.run("cat", [], { stdin: "abc" })).stdout, "abc");
  assertEquals((await r.run("sh", ["-c", "echo $FOO"], { env: { FOO: "bar" } })).stdout, "bar\n");
});

test("run reports 127 for a missing program", async () => {
  const res = await r.run("definitely-not-a-command-xyz", []);
  assertEquals(res.code, 127);
});

test("writeFile is atomic and sets the mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const path = `${dir}/secret`;
  await r.writeFile(path, "v1", { mode: 0o600 });
  await r.writeFile(path, "v2", { mode: 0o600 });
  assertEquals(await r.readFile(path), "v2");
  assertEquals((await stat(path)).mode & 0o777, 0o600);
  assertEquals(await r.listDir(dir), ["secret"]);
  await rm(dir, { recursive: true, force: true });
});

test("exists, rename, remove, listDir and readFile on missing paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await r.writeFile(`${dir}/a`, "x");
  assertEquals(await r.exists(`${dir}/a`), true);
  await r.rename(`${dir}/a`, `${dir}/b`);
  assertEquals(await r.exists(`${dir}/a`), false);
  await r.remove(`${dir}/b`);
  assertEquals(await r.listDir(`${dir}/nope`), []);
  await assertRejects(() => r.readFile(`${dir}/b`), NotFoundError);
  await rm(dir, { recursive: true, force: true });
});

test("fetch returns status 0 when nothing answers", async () => {
  const res = await r.fetch("http://127.0.0.1:1/", { timeoutMs: 2000 });
  assertEquals(res.status, 0);
});

test("run does not deadlock on large stdin when the child writes output", async () => {
  const big = "x".repeat(10_000_000);
  const res = await r.run("cat", [], { stdin: big });
  assertEquals(res.code, 0);
  assertEquals(res.stdout.length, big.length);
});

test("run returns a result when the child does not read stdin", async () => {
  const res = await r.run("true", [], { stdin: "x".repeat(10_000_000) });
  assertEquals(res.code, 0);
});

test("run on timeout sends SIGTERM and marks the result", async () => {
  const t0 = Date.now();
  const res = await r.run("sleep", ["5"], { timeoutMs: 200 });
  assertEquals(res.timedOut, true);
  assert(Date.now() - t0 < 3000);
});

test("run on timeout kills a child that ignores SIGTERM", async () => {
  const quick = new RealRunner({ killGraceMs: 200 });
  const t0 = Date.now();
  const res = await quick.run("sh", ["-c", "trap '' TERM; exec sleep 5"], { timeoutMs: 200 });
  assertEquals(res.timedOut, true);
  assert(res.code !== 0);
  assert(Date.now() - t0 < 3000);
});

test("run on timeout returns even when a descendant keeps the pipes open", async () => {
  const quick = new RealRunner({ killGraceMs: 100 });
  const t0 = Date.now();
  const res = await quick.run("sh", ["-c", "trap '' TERM; sleep 3; echo late"], { timeoutMs: 100 });
  assertEquals(res.timedOut, true);
  assert(Date.now() - t0 < 2000);
});

test("run without a timeout leaves timedOut unset", async () => {
  assertEquals((await r.run("true", [])).timedOut, undefined);
});

test("commandLine wraps runuser for another user; every command runs from /", () => {
  assertEquals(commandLine("psql", ["-c", "x"], { user: "postgres" }), {
    program: "runuser",
    args: ["-u", "postgres", "--", "psql", "-c", "x"],
    cwd: "/",
  });
  assertEquals(commandLine("ls", ["-l"], {}), { program: "ls", args: ["-l"], cwd: "/" });
});

test("run uses / as the working folder, whatever the caller's is", async () => {
  assertEquals((await r.run("pwd", [])).stdout, "/\n");
});

test("stat reports mode, kind and owner names, and null when missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await r.writeFile(`${dir}/f`, "x", { mode: 0o640 });
  const f = await r.stat(`${dir}/f`);
  assertEquals(f?.mode, 0o640);
  assertEquals(f?.isFile, true);
  assertEquals(f?.isDirectory, false);
  assertEquals((await r.stat(dir))?.isDirectory, true);
  assertEquals(await r.stat(`${dir}/nope`), null);
  const passwd = await r.stat("/etc/passwd");
  assertEquals(passwd?.owner, "root");
  assert(passwd?.group === "root" || passwd?.group === "wheel");
  await rm(dir, { recursive: true, force: true });
});

test("mkdir creates parents and sets the leaf mode, also on an existing folder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await r.mkdir(`${dir}/a/b`, { mode: 0o700 });
  assertEquals((await stat(`${dir}/a/b`)).mode & 0o777, 0o700);
  await r.mkdir(`${dir}/a/b`, { mode: 0o750 });
  assertEquals((await stat(`${dir}/a/b`)).mode & 0o777, 0o750);
  await writeFile(`${dir}/file`, "x");
  await assertRejects(() => r.mkdir(`${dir}/file`));
  await rm(dir, { recursive: true, force: true });
});

// It reads the session id from /proc, which only Linux has. ctl runs only on Linux; on a
// developer's Mac the test is skipped.
test("detached starts each program in a session of its own", {
  skip: process.platform !== "linux",
}, async () => {
    // Field 6 of /proc/<pid>/stat is the session id; a session leader's is its own pid.
    const script = "echo $$ $(cut -d' ' -f6 /proc/$$/stat)";
    const [pid, sid] = (await new RealRunner({ detached: true }).run("sh", ["-c", script])).stdout
      .trim().split(" ");
    assertEquals(sid, pid);
    const [pid2, sid2] = (await r.run("sh", ["-c", script])).stdout.trim().split(" ");
    assert(sid2 !== pid2, "without detached the child stays in n8c's session");
});

test("readRegularFile reads a regular file of at most maxBytes and opens nothing else", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await writeFile(`${dir}/env`, "A=1\n");
  await writeFile(`${dir}/big`, "x".repeat(2048));
  await symlink(`${dir}/env`, `${dir}/link`);
  await mkdir(`${dir}/folder`);
  assertEquals((await r.run("mkfifo", [`${dir}/fifo`])).code, 0);
  assertEquals(await r.readRegularFile(`${dir}/env`, 1024), { kind: "file", text: "A=1\n" });
  assertEquals(await r.readRegularFile(`${dir}/big`, 2048), {
    kind: "file",
    text: "x".repeat(2048),
  });
  assertEquals(await r.readRegularFile(`${dir}/big`, 2047), { kind: "too large" });
  assertEquals(await r.readRegularFile(`${dir}/link`, 1024), { kind: "symlink" });
  assertEquals(await r.readRegularFile(`${dir}/fifo`, 1024), { kind: "fifo" });
  assertEquals(await r.readRegularFile(`${dir}/folder`, 1024), { kind: "directory" });
  assertEquals(await r.readRegularFile("/dev/null", 1024), { kind: "device" });
  assertEquals(await r.readRegularFile(`${dir}/nope`, 1024), { kind: "missing" });
  await rm(dir, { recursive: true, force: true });
});

test("createFile writes a new file with its mode and never replaces anything", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await r.createFile(`${dir}/new`, "v1", { mode: 0o644 });
  assertEquals(await r.readFile(`${dir}/new`), "v1");
  assertEquals((await stat(`${dir}/new`)).mode & 0o777, 0o644);
  await assertRejects(() => r.createFile(`${dir}/new`, "v2"), AlreadyExistsError);
  assertEquals(await r.readFile(`${dir}/new`), "v1");
  await symlink(`${dir}/target`, `${dir}/dangling`);
  await assertRejects(() => r.createFile(`${dir}/dangling`, "v3"), AlreadyExistsError);
  assertEquals(await r.exists(`${dir}/target`), false);
  await mkdir(`${dir}/folder`);
  await assertRejects(() => r.createFile(`${dir}/folder`, "v4"), AlreadyExistsError);
  assertEquals(await r.listDir(dir), ["dangling", "folder", "new"]);
  await rm(dir, { recursive: true, force: true });
});
