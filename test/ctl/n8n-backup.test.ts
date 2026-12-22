import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "./helpers/assert.ts";
import { putBackLines } from "../../src/ctl/core/action.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { RealRunner } from "../../src/ctl/core/real-runner.ts";
import { archiveN8nFiles, restoreN8nFilesActions } from "../../src/ctl/modules/n8n-backup.ts";
import { ctxFor } from "./helpers/helpers.ts";

const F = "/var/backups/n8n/20261220T023000Z_2.49.9";
const TS = "20261220t023000z";
const lines = (r: FakeRunner) => r.calls.map((c) => c.line);

function host(): FakeRunner {
  return new FakeRunner().on(/^tar /).on(/^chmod /).on(/^chown /);
}

test("archiveN8nFiles writes two root-only archives with relative names, then lists them", async () => {
  const r = host();
  assertEquals(await archiveN8nFiles(r, F, true), []);
  assertEquals(lines(r), [
    `tar -czf ${F}/etc-n8n.tar.gz -C / etc/n8n/.`,
    `chmod 600 ${F}/etc-n8n.tar.gz`,
    `chown root:root ${F}/etc-n8n.tar.gz`,
    `tar -tzf ${F}/etc-n8n.tar.gz`,
    `tar -czf ${F}/var-lib-n8n.tar.gz -C / var/lib/n8n/.`,
    `chmod 600 ${F}/var-lib-n8n.tar.gz`,
    `chown root:root ${F}/var-lib-n8n.tar.gz`,
    `tar -tzf ${F}/var-lib-n8n.tar.gz`,
  ]);
});

test("a file that changed while a running n8n was archived is a warning, not a failure", async () => {
  const r = host().on(`tar -czf ${F}/var-lib-n8n.tar.gz -C / var/lib/n8n/.`, {
    code: 1,
    stderr: "tar: var/lib/n8n/n8nEventLog.log: file changed as we read it",
  });
  assertEquals(await archiveN8nFiles(r, F, true), [
    "var-lib-n8n.tar.gz: tar: var/lib/n8n/n8nEventLog.log: file changed as we read it",
  ]);
});

test("tar exit 1 fails when n8n was stopped, and for /etc/n8n always; exit 2 always", async () => {
  const stopped = host().on(/^tar -czf .*var-lib/, { code: 1, stderr: "changed" });
  await assertRejects(() => archiveN8nFiles(stopped, F, false), Error, "exited 1");
  const etc = host().on(/^tar -czf .*etc-n8n/, { code: 1, stderr: "changed" });
  await assertRejects(() => archiveN8nFiles(etc, F, true), Error, "exited 1");
  const broken = host().on(/^tar -czf .*var-lib/, { code: 2, stderr: "No space left" });
  await assertRejects(() => archiveN8nFiles(broken, F, true), Error, "No space left");
});

test("restore renames each folder aside, then unpacks its archive", async () => {
  const r = host();
  r.dirs.set("/etc/n8n", {});
  r.dirs.set("/var/lib/n8n", {});
  const actions = restoreN8nFilesActions(ctxFor(r), F, TS);
  for (const a of actions) await a.run();
  assertEquals(lines(r), [
    `tar -xzpf ${F}/etc-n8n.tar.gz -C /`,
    `tar -xzpf ${F}/var-lib-n8n.tar.gz -C /`,
  ]);
  assert(r.dirs.has(`/etc/n8n.pre-restore-${TS}`));
  assert(r.dirs.has(`/var/lib/n8n.pre-restore-${TS}`));
  assertEquals(actions[0].undo, [
    `[ ! -e /etc/n8n.pre-restore-${TS} ] || rm -rf /etc/n8n`,
    `[ ! -e /etc/n8n.pre-restore-${TS} ] || mv -T /etc/n8n.pre-restore-${TS} /etc/n8n`,
  ]);
});

/** With no kept copy there is nothing a line could be guarded by, so it is a comment. */
const NO_COPY = "# /etc/n8n was not there before; delete it by hand if you do not want it";

test("a folder that is missing is not renamed; the archive is still unpacked", async () => {
  const r = host();
  const actions = restoreN8nFilesActions(ctxFor(r), F, TS);
  for (const a of actions) await a.run();
  assertEquals(lines(r).length, 2);
  assertEquals(actions[0].undo, [NO_COPY]);
});

test("a folder's undo lines, run twice in a shell, put the kept copy back and leave it there", async () => {
  const root = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const [path, aside] = [`${root}/n8n`, `${root}/n8n.pre-restore-${TS}`];
  const real = new RealRunner();
  await mkdir(path);
  await writeFile(`${path}/restored`, "");
  await mkdir(aside);
  await writeFile(`${aside}/old`, "");
  for (let round = 1; round <= 2; round++) {
    for (const line of putBackLines(path, aside)) {
      const res = await real.run("sh", ["-c", line]);
      assertEquals([res.code, res.stderr], [0, ""], line);
    }
    assertEquals(await readdir(root), ["n8n"]);
    assertEquals(await readdir(path), ["old"]);
  }
  await rm(root, { recursive: true, force: true });
});

test("a failed unpack removes what it wrote and puts the folder back", async () => {
  const r = host().on(/^tar -xzpf .*etc-n8n/, { code: 2, stderr: "unexpected EOF" });
  r.files.set("/etc/n8n/n8n.env", "current");
  const [etc] = restoreN8nFilesActions(ctxFor(r), F, TS);
  await assertRejects(() => etc.run(), Error, "/etc/n8n is as it was");
  assertEquals(r.files.get("/etc/n8n/n8n.env"), "current");
  assert(!r.dirs.has(`/etc/n8n.pre-restore-${TS}`));
});

test("the archives hold a folder's contents, also where the folder is a symlink to another disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  await mkdir(`${root}/disk`);
  await mkdir(`${root}/var/lib`, { recursive: true });
  await mkdir(`${root}/etc/n8n`, { recursive: true });
  await writeFile(`${root}/disk/config`, "{}");
  await symlink(`${root}/disk`, `${root}/var/lib/n8n`);
  const real = new RealRunner();
  const r = host();
  // The real tar, with the test's folder for /.
  r.run = (cmd, args) =>
    cmd === "tar"
      ? real.run(cmd, args.map((a) => a === "/" ? root : a))
      : Promise.resolve({ code: 0, stdout: "", stderr: "" });
  await archiveN8nFiles(r, root, false);
  await mkdir(`${root}/out`);
  await real.run("tar", ["-xzpf", `${root}/var-lib-n8n.tar.gz`, "-C", `${root}/out`]);
  assertEquals(await readFile(`${root}/out/var/lib/n8n/config`, "utf8"), "{}");
  await rm(root, { recursive: true, force: true });
});

test("what a failed unpack left, where there was no folder before, is reported when it stays", async () => {
  const r = host().on(/^tar -xzpf .*etc-n8n/, { code: 2, stderr: "unexpected EOF" });
  const run = r.run.bind(r);
  r.run = (cmd, args, opts) => {
    r.files.set("/etc/n8n/n8n.env", "half");
    return run(cmd, args, opts);
  };
  r.remove = () => Promise.reject(new Error("busy"));
  const [etc] = restoreN8nFilesActions(ctxFor(r), F, TS);
  await assertRejects(() => etc.run(), Error, "then could not remove /etc/n8n (busy)");
  assertEquals([etc.leftChanged, etc.undo], [true, [NO_COPY]]);
});
