import { test } from "node:test";
import { assertEquals, assertRejects } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { AlreadyExistsError, NotFoundError, PermissionDeniedError } from "../../src/ctl/core/errors.ts";

test("run records the call and answers from a handler", async () => {
  const r = new FakeRunner().on("node --version", { stdout: "v24.1.0\n" });
  const res = await r.run("node", ["--version"]);
  assertEquals(res, { code: 0, stdout: "v24.1.0\n", stderr: "" });
  assertEquals(r.calls.map((c) => c.line), ["node --version"]);
});

test("run without a handler reports command not found", async () => {
  const res = await new FakeRunner().run("psql", ["--version"]);
  assertEquals(res.code, 127);
});

test("a later handler wins, and a regex handler matches", async () => {
  const r = new FakeRunner().on(/^systemctl show /, { stdout: "a" }).on("systemctl show n8n", {
    stdout: "b",
  });
  assertEquals((await r.run("systemctl", ["show", "n8n"])).stdout, "b");
  assertEquals((await r.run("systemctl", ["show", "nginx"])).stdout, "a");
});

test("files: write, read, exists, listDir, rename, remove", async () => {
  const r = new FakeRunner();
  await r.writeFile("/etc/n8n/n8n.env", "A=1", { mode: 0o640, owner: "root:n8n" });
  assertEquals(await r.readFile("/etc/n8n/n8n.env"), "A=1");
  assertEquals(r.fileOptions.get("/etc/n8n/n8n.env"), { mode: 0o640, owner: "root:n8n" });
  assertEquals(await r.exists("/etc/n8n"), true);
  assertEquals(await r.exists("/etc/nope"), false);
  r.files.set("/etc/n8n/encryption-key", "k");
  assertEquals(await r.listDir("/etc/n8n"), ["encryption-key", "n8n.env"]);
  assertEquals(await r.listDir("/missing"), []);
  await r.rename("/etc/n8n/n8n.env", "/etc/n8n/old.env");
  assertEquals(await r.exists("/etc/n8n/n8n.env"), false);
  await r.remove("/etc/n8n/old.env");
  await assertRejects(() => r.readFile("/etc/n8n/old.env"), NotFoundError);
});

test("fetch answers from responses, or status 0", async () => {
  const r = new FakeRunner();
  r.responses.set("http://127.0.0.1:5678/healthz", { status: 200, body: "ok" });
  assertEquals((await r.fetch("http://127.0.0.1:5678/healthz")).status, 200);
  assertEquals((await r.fetch("http://127.0.0.1:1/")).status, 0);
});

test("a denied path rejects readFile and listDir with PermissionDenied", async () => {
  const r = new FakeRunner();
  r.files.set("/var/backups/n8n/a/manifest.json", "{}");
  r.denied.add("/var/backups/n8n");
  await assertRejects(() => r.listDir("/var/backups/n8n"), PermissionDeniedError);
  await assertRejects(
    () => r.readFile("/var/backups/n8n/a/manifest.json"),
    PermissionDeniedError,
  );
  assertEquals(await r.listDir("/var/backups"), ["n8n"]);
});

test("stat reports files with their mode and owner, folders, and null when missing", async () => {
  const r = new FakeRunner();
  await r.writeFile("/etc/n8n/encryption-key", "k", { mode: 0o640, owner: "root:n8n" });
  r.files.set("/etc/plain", "x");
  assertEquals(await r.stat("/etc/n8n/encryption-key"), {
    mode: 0o640,
    owner: "root",
    group: "n8n",
    isFile: true,
    isDirectory: false,
    size: 1,
  });
  assertEquals(await r.stat("/etc/plain"), {
    mode: 0o644,
    owner: "root",
    group: "root",
    isFile: true,
    isDirectory: false,
    size: 1,
  });
  assertEquals(await r.stat("/etc/n8n"), {
    mode: 0o755,
    owner: "root",
    group: "root",
    isFile: false,
    isDirectory: true,
    size: 4096,
  });
  assertEquals(await r.stat("/nope"), null);
});

test("mkdir creates parents and applies mode and owner to the leaf, also when it exists", async () => {
  const r = new FakeRunner();
  await r.mkdir("/var/lib/n8n", { mode: 0o750, owner: "n8n:n8n" });
  assertEquals(await r.exists("/var/lib/n8n"), true);
  assertEquals(await r.listDir("/var/lib"), ["n8n"]);
  assertEquals(await r.stat("/var/lib/n8n"), {
    mode: 0o750,
    owner: "n8n",
    group: "n8n",
    isFile: false,
    isDirectory: true,
    size: 4096,
  });
  assertEquals((await r.stat("/var/lib"))?.mode, 0o755);
  await r.mkdir("/var/lib/n8n", { mode: 0o700 });
  assertEquals((await r.stat("/var/lib/n8n"))?.mode, 0o700);
  assertEquals((await r.stat("/var/lib/n8n"))?.owner, "n8n");
  await r.mkdir("/var/lib", { owner: "root:root" });
  assertEquals((await r.stat("/var/lib"))?.mode, 0o755);
});

test("mkdir over a file rejects", async () => {
  const r = new FakeRunner();
  r.files.set("/etc/x", "x");
  await assertRejects(() => r.mkdir("/etc/x"), AlreadyExistsError);
});

test("remove is recursive; rename keeps the file options", async () => {
  const r = new FakeRunner();
  await r.mkdir("/etc/qdrant", { mode: 0o750 });
  await r.writeFile("/etc/qdrant/api-key", "k", { mode: 0o640, owner: "root:qdrant" });
  await r.rename("/etc/qdrant/api-key", "/etc/qdrant/key2");
  assertEquals(r.fileOptions.get("/etc/qdrant/key2"), { mode: 0o640, owner: "root:qdrant" });
  await r.remove("/etc/qdrant");
  assertEquals(await r.exists("/etc/qdrant"), false);
  assertEquals(await r.exists("/etc/qdrant/key2"), false);
  assertEquals(await r.stat("/etc/qdrant"), null);
});

test("rename moves a folder with everything in it, keeping modes and owners", async () => {
  const r = new FakeRunner();
  await r.mkdir("/a/stage/dist", { mode: 0o755, owner: "root:root" });
  await r.mkdir("/a/stage/dist/assets", { mode: 0o750 });
  await r.writeFile("/a/stage/dist/index.html", "<html>", { mode: 0o644, owner: "root:root" });
  r.files.set("/a/stage/dist/assets/x.js", "js");
  await r.rename("/a/stage/dist", "/a/0.2.12");
  assertEquals(await r.exists("/a/stage/dist"), false);
  assertEquals(r.files.get("/a/0.2.12/index.html"), "<html>");
  assertEquals(r.fileOptions.get("/a/0.2.12/index.html"), { mode: 0o644, owner: "root:root" });
  assertEquals(r.files.get("/a/0.2.12/assets/x.js"), "js");
  assertEquals(r.dirs.get("/a/0.2.12"), { mode: 0o755, owner: "root:root" });
  assertEquals(r.dirs.get("/a/0.2.12/assets")?.mode, 0o750);
  await assertRejects(() => r.rename("/a/missing", "/a/x"), NotFoundError);
});

test("readRegularFile reads files up to maxBytes and reports the kinds tests seed", async () => {
  const r = new FakeRunner();
  r.files.set("/srv/.env", "A=1\n");
  r.kinds.set("/srv/link", "symlink");
  assertEquals(await r.readRegularFile("/srv/.env", 4), { kind: "file", text: "A=1\n" });
  assertEquals(await r.readRegularFile("/srv/.env", 3), { kind: "too large" });
  assertEquals(await r.readRegularFile("/srv/link", 4), { kind: "symlink" });
  assertEquals(await r.readRegularFile("/srv/nope", 4), { kind: "missing" });
  r.denied.add("/srv");
  await assertRejects(() => r.readRegularFile("/srv/.env", 4), PermissionDeniedError);
});

test("createFile writes a new file and refuses a file, folder or seeded kind there", async () => {
  const r = new FakeRunner();
  await r.createFile("/root/a.yaml", "x", { mode: 0o644 });
  assertEquals(r.files.get("/root/a.yaml"), "x");
  assertEquals(r.fileOptions.get("/root/a.yaml"), { mode: 0o644 });
  await assertRejects(() => r.createFile("/root/a.yaml", "y"), AlreadyExistsError);
  await assertRejects(() => r.createFile("/root", "y"), AlreadyExistsError);
  r.kinds.set("/root/link", "symlink");
  await assertRejects(() => r.createFile("/root/link", "y"), AlreadyExistsError);
  assertEquals(r.files.get("/root/a.yaml"), "x");
});

test("stat gives root:root without an owner, and the group root when the owner names none", async () => {
  const r = new FakeRunner();
  await r.writeFile("/etc/a", "x");
  await r.writeFile("/etc/b", "x", { owner: "n8n" });
  await r.writeFile("/etc/c", "x", { owner: "root:n8n" });
  const who = async (path: string) => {
    const s = await r.stat(path);
    return `${s?.owner}:${s?.group}`;
  };
  assertEquals([await who("/etc/a"), await who("/etc/b"), await who("/etc/c")], [
    "root:root",
    "n8n:root",
    "root:n8n",
  ]);
});

test("the root folder exists once anything does, and readRegularFile calls a folder one", async () => {
  const r = new FakeRunner();
  assertEquals(await r.exists("/"), false);
  r.files.set("/etc/n8n/n8n.env", "A=1\n");
  assertEquals(await r.exists("/"), true);
  assertEquals((await r.stat("/"))?.isDirectory, true);
  assertEquals(await r.readRegularFile("/etc/n8n", 100), { kind: "directory" });
});

test("rename of a seeded file without options gives the new path no options", async () => {
  const r = new FakeRunner();
  r.files.set("/a", "x");
  await r.rename("/a", "/b");
  assertEquals([r.files.get("/b"), r.fileOptions.get("/b")], ["x", {}]);
  assertEquals(r.files.has("/a"), false);
});
