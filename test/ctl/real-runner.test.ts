import { execFile } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { promisify } from "node:util";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "./helpers/assert.ts";
import { IS_ROOT, withFsHook } from "./helpers/privileges.ts";
import { commandLine, RealRunner } from "../../src/ctl/core/real-runner.ts";
import {
  AlreadyExistsError,
  NotADirectoryError,
  NotFoundError,
  PermissionDeniedError,
} from "../../src/ctl/core/errors.ts";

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

/** Node.js only: the hooks of `withFsHook` reach no module on Deno. */
const hooks = { skip: "Deno" in globalThis };

test("run feeds stdin to a program that reads it in pieces", async () => {
  const res = await r.run("sh", ["-c", "read a; read b; echo \"$b $a\""], { stdin: "one\ntwo\n" });
  assertEquals(res, { code: 0, stdout: "two one\n", stderr: "" });
});

test("run reports a program that cannot be started as the file system error it is", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await writeFile(`${dir}/not-a-program`, "x", { mode: 0o644 });
  await assertRejects(() => r.run(`${dir}/not-a-program`, []), PermissionDeniedError);
  const missing = await r.run(`${dir}/nope`, []);
  assertEquals(missing, { code: 127, stdout: "", stderr: `${dir}/nope: command not found` });
  await rm(dir, { recursive: true, force: true });
});

test("run gives 128 plus the signal for a program a signal ends", async () => {
  assertEquals((await r.run("sh", ["-c", "kill -TERM $$"])).code, 128 + 15);
  assertEquals((await r.run("sh", ["-c", "kill -KILL $$"])).code, 128 + 9);
});

test("run on timeout: SIGTERM first, SIGKILL only after the grace time", async () => {
  // The program says which signal reached it; SIGKILL cannot be caught, so it says nothing.
  const polite = await new RealRunner({ killGraceMs: 5000 }).run(
    "sh",
    ["-c", "trap 'echo TERM; exit 7' TERM; while :; do sleep 0.05; done"],
    { timeoutMs: 200 },
  );
  assertEquals(polite, { code: 7, stdout: "TERM\n", stderr: "", timedOut: true });
  const stubborn = await new RealRunner({ killGraceMs: 300 }).run(
    "sh",
    ["-c", "trap 'echo TERM' TERM; while :; do sleep 0.05; done"],
    { timeoutMs: 200 },
  );
  assertEquals(stubborn.code, 128 + 9);
  assertEquals(stubborn.stdout, "TERM\n");
  assertEquals(stubborn.timedOut, true);
});

test("readFile, exists, stat, listDir and mkdir pass on errors other than a missing path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await writeFile(`${dir}/file`, "x");
  const under = `${dir}/file/x`;
  await assertRejects(() => r.readFile(under), NotADirectoryError);
  await assertRejects(() => r.exists(under), NotADirectoryError);
  await assertRejects(() => r.stat(under), NotADirectoryError);
  await assertRejects(() => r.listDir(`${dir}/file`), NotADirectoryError);
  await assertRejects(() => r.mkdir(under), NotADirectoryError);
  await assertRejects(() => r.readRegularFile(under, 10), NotADirectoryError);
  await assertRejects(() => r.remove(`${dir}/nope`), NotFoundError);
  await assertRejects(() => r.rename(`${dir}/nope`, `${dir}/other`), NotFoundError);
  await rm(dir, { recursive: true, force: true });
});

test("writeFile leaves no temp file behind when the rename fails, and keeps what was there", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await mkdir(`${dir}/folder`);
  await writeFile(`${dir}/folder/inside`, "x");
  await assertRejects(() => r.writeFile(`${dir}/folder`, "v1"));
  assertEquals(await readdir(dir), ["folder"]);
  assertEquals(await readdir(`${dir}/folder`), ["inside"]);
  await assertRejects(() => r.writeFile(`${dir}/no-folder/file`, "v1"), NotFoundError);
  await rm(dir, { recursive: true, force: true });
});

test("writeFile, createFile and mkdir set the owner, and leave nothing when chown fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const me = `${process.getuid!()}:${process.getgid!()}`;
  await r.writeFile(`${dir}/w`, "x", { owner: me });
  await r.createFile(`${dir}/c`, "x", { owner: me });
  await r.mkdir(`${dir}/d`, { owner: me });
  assertEquals((await stat(`${dir}/d`)).isDirectory(), true);
  const err = await assertRejects(() => r.writeFile(`${dir}/x`, "x", { owner: "n8c-no-such-user" }));
  assertStringIncludes(err.message, "chown n8c-no-such-user failed: ");
  await assertRejects(() => r.createFile(`${dir}/y`, "x", { owner: "n8c-no-such-user" }));
  const dirErr = await assertRejects(() => r.mkdir(`${dir}/z`, { owner: "n8c-no-such-user" }));
  assertStringIncludes(dirErr.message, "chown n8c-no-such-user failed: ");
  // The folder stays: mkdir made it before the chown.
  assertEquals(await readdir(dir), ["c", "d", "w", "z"]);
  await rm(dir, { recursive: true, force: true });
});

test("mkdir refuses a path that something else turned into a file in the meantime", hooks, async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const path = `${dir}/d`;
  await withFsHook("mkdir", (mkdirFs) => (async (...args: Parameters<typeof mkdirFs>) => {
    const made = await mkdirFs(...args);
    await rm(path, { recursive: true });
    await writeFile(path, "x");
    return made;
  }) as typeof mkdirFs, async () => {
    const err = await assertRejects(() => r.mkdir(path), AlreadyExistsError);
    assertEquals(err.message, `${path} exists and is not a folder`);
  });
  await rm(dir, { recursive: true, force: true });
});

test("readRegularFile reports a socket as one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(`${dir}/sock`, resolve));
  assertEquals(await r.readRegularFile(`${dir}/sock`, 10), { kind: "socket" });
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

test("readRegularFile reads within its time limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await writeFile(`${dir}/env`, "A=1\n");
  assertEquals(await r.readRegularFile(`${dir}/env`, 10, { timeoutMs: 5000 }), {
    kind: "file",
    text: "A=1\n",
  });
  assertEquals(await r.readRegularFile(`${dir}/env`, 2, { timeoutMs: 5000 }), { kind: "too large" });
  await rm(dir, { recursive: true, force: true });
});

/**
 * Reads `path` with readRegularFile while `swap` changes it between the lstat and the open, as
 * another process could.
 */
async function readSwapped(path: string, swap: () => Promise<void>, timeoutMs?: number) {
  return await withFsHook("lstat", (lstat) => (async (...args: Parameters<typeof lstat>) => {
    const info = await lstat(...args);
    await swap();
    return info;
  }) as typeof lstat, () => r.readRegularFile(path, 100, { timeoutMs }));
}

test("readRegularFile neither follows nor waits on what replaced the file after its lstat", hooks, async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const path = `${dir}/env`;
  const fresh = async () => {
    await rm(path, { force: true });
    await writeFile(path, "A=1\n");
  };
  await writeFile(`${dir}/target`, "secret");
  await fresh();
  // A symlink: O_NOFOLLOW refuses to open it.
  assertEquals(await readSwapped(path, () => rm(path).then(() => symlink(`${dir}/target`, path))), {
    kind: "changed",
  });
  // A FIFO: O_NONBLOCK opens it without waiting for a writer, and it is no file.
  await fresh();
  assertEquals(
    await readSwapped(path, async () => {
      await rm(path);
      await promisify(execFile)("mkfifo", [path]);
    }, 5000),
    { kind: "changed" },
  );
  // Another file in its place.
  await fresh();
  assertEquals(
    await readSwapped(path, async () => {
      await writeFile(`${dir}/other`, "B=2\n");
      await rename(`${dir}/other`, path);
    }),
    { kind: "changed" },
  );
  // Grown past maxBytes: the read, not the lstat, has the last word.
  await fresh();
  assertEquals(await readSwapped(path, () => appendFile(path, "x".repeat(200))), { kind: "too large" });
  // Gone: the open's own error.
  await fresh();
  await assertRejects(() => readSwapped(path, () => unlink(path)), NotFoundError);
  await rm(dir, { recursive: true, force: true });
});

test("readRegularFile gives up on a read that takes longer than its time limit", hooks, async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await writeFile(`${dir}/env`, "A=1\n");
  let finished!: () => void;
  const late = new Promise<void>((resolve) => (finished = resolve));
  const res = await withFsHook("open", (open) => (async (...args: Parameters<typeof open>) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    try {
      return await open(...args);
    } finally {
      finished();
    }
  }) as typeof open, async () => {
    const read = await r.readRegularFile(`${dir}/env`, 10, { timeoutMs: 50 });
    await late; // the late open is closed again, not left behind
    return read;
  });
  assertEquals(res, { kind: "timed out" });
  await rm(dir, { recursive: true, force: true });
});

test("stat names an owner it cannot look up by its number", { skip: !IS_ROOT }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await writeFile(`${dir}/f`, "x");
  // An id that no /etc/passwd or /etc/group of a test machine has.
  assertEquals((await r.run("chown", ["54321:54322", `${dir}/f`])).code, 0);
  const info = await r.stat(`${dir}/f`);
  assertEquals([info?.owner, info?.group], ["54321", "54322"]);
  await rm(dir, { recursive: true, force: true });
});

test("stat reads names from /etc/passwd, and gives the number where /etc/group cannot be read", {
  // A mount namespace of its own, where a folder of the test's hides /etc: root and Linux only.
  skip: !IS_ROOT || process.platform !== "linux",
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await mkdir(`${dir}/etc`);
  // Comments, short lines and an empty id are passed over; there is no group file.
  await writeFile(
    `${dir}/etc/passwd`,
    "# root:x:0:0 in a comment\nshort:x\nnoid:x::0::/:/bin/sh\nadmin:x:0:0::/:/bin/sh\n",
  );
  const module = new URL("../../src/ctl/core/real-runner.ts", import.meta.url).href;
  await writeFile(
    `${dir}/stat.ts`,
    `import { RealRunner } from ${JSON.stringify(module)};
const info = await new RealRunner().stat(${JSON.stringify(`${dir}/stat.ts`)});
console.log(JSON.stringify([info.owner, info.group]));
`,
  );
  const script = `mount --bind ${dir}/etc /etc && exec "$@"`;
  const runtime = "Deno" in globalThis ? ["run", "-A", "--no-check"] : [];
  const { stdout } = await promisify(execFile)("unshare", [
    "--mount",
    "--propagation",
    "private",
    "sh",
    "-c",
    script,
    "sh",
    process.execPath,
    ...runtime,
    `${dir}/stat.ts`,
  ]);
  assertEquals(stdout, '["admin","0"]\n');
  await rm(dir, { recursive: true, force: true });
});

test("fetch returns the status and body of a local server, with method and headers", async () => {
  const server = createHttpServer((req, res) => {
    res.writeHead(req.headers["x-probe"] === "1" ? 201 : 400);
    res.end(`${req.method} ${req.url}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    assertEquals(
      await r.fetch(`http://127.0.0.1:${port}/healthz`, { method: "POST", headers: { "x-probe": "1" } }),
      { status: 201, body: "POST /healthz" },
    );
    assertEquals(await r.fetch(`http://127.0.0.1:${port}/x`), { status: 400, body: "GET /x" });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("fetch gives up after its time limit with status 0", async () => {
  const server = createHttpServer(() => {}); // never answers
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    const res = await r.fetch(`http://127.0.0.1:${port}/`, { timeoutMs: 100 });
    assertEquals(res.status, 0);
    assert(res.body !== "");
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("mkdir with noFollow leaves the target of a link alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await mkdir(`${dir}/target`);
  await chmod(`${dir}/target`, 0o711);
  await symlink(`${dir}/target`, `${dir}/link`);
  const err = await assertRejects(
    () => r.mkdir(`${dir}/link`, { mode: 0o750, noFollow: true }),
    AlreadyExistsError,
  );
  assertEquals(
    err.message,
    `${dir}/link is a symbolic link, so its mode and owner were left alone; set them on its ` +
      "target yourself or replace the link with a folder",
  );
  assertEquals((await stat(`${dir}/target`)).mode & 0o777, 0o711);
  await r.mkdir(`${dir}/new`, { mode: 0o750, noFollow: true });
  assertEquals((await stat(`${dir}/new`)).mode & 0o777, 0o750);
  // Without it a link is followed, as for /var/lib/n8n on another disk.
  await r.mkdir(`${dir}/link`, { mode: 0o700 });
  assertEquals((await stat(`${dir}/target`)).mode & 0o777, 0o700);
  await rm(dir, { recursive: true, force: true });
});

/** A `chown` that notes its arguments, first in PATH while `fn` runs. */
async function chownCalls(dir: string, fn: () => Promise<void>): Promise<string[]> {
  await mkdir(`${dir}/bin`);
  await writeFile(`${dir}/bin/chown`, `#!/bin/sh\necho "$1 $2" >>${dir}/calls\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${dir}/bin:${path}`;
  try {
    await fn();
  } finally {
    process.env.PATH = path;
  }
  return (await readFile(`${dir}/calls`, "utf8")).trim().split("\n");
}

test("writeFile and mkdir with noFollow give an owner to the path itself, not to a link's target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const calls = await chownCalls(dir, async () => {
    await r.writeFile(`${dir}/f`, "x", { owner: "a:b" });
    await r.mkdir(`${dir}/d`, { owner: "a:b", noFollow: true });
    await r.mkdir(`${dir}/e`, { owner: "a:b" });
  });
  assertEquals(calls, ["-h a:b", "-h a:b", `a:b ${dir}/e`]);
  await rm(dir, { recursive: true, force: true });
});

test("writeFile sets the mode of its own file, not of a link put in its place", hooks, async () => {
  // The folder may belong to another user, such as Postgres's config folder.
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await writeFile(`${dir}/victim`, "x", { mode: 0o600 });
  await withFsHook("open", (open) => (async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    await unlink(String(args[0]));
    await symlink(`${dir}/victim`, String(args[0]));
    return file;
  }) as typeof open, () => r.writeFile(`${dir}/conf`, "y", { mode: 0o644 }));
  assertEquals((await stat(`${dir}/victim`)).mode & 0o777, 0o600);
  await rm(dir, { recursive: true, force: true });
});

test("stat gives numbers where /etc/passwd and /etc/group cannot be read", hooks, async () => {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const st = await stat(dir);
  const info = await withFsHook(
    "readFile",
    () => (() => Promise.reject(new Error("EACCES"))) as unknown as typeof readFile,
    () => r.stat(dir),
  );
  assertEquals([info?.owner, info?.group], [String(st.uid), String(st.gid)]);
  await rm(dir, { recursive: true, force: true });
});
