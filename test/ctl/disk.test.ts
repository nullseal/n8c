import { test } from "node:test";
import { assertEquals, assertRejects } from "./helpers/assert.ts";
import { freeKb, sha256File, usedKb } from "../../src/ctl/core/disk.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";

const DF = "Filesystem 1024-blocks Used Available Capacity Mounted on\n" +
  "/dev/vda1 25000000 2200000 22800000 9% /\n";

test("freeKb reads df -Pk of the nearest existing folder", async () => {
  const r = new FakeRunner().on("df -Pk /var/backups", { stdout: DF });
  r.dirs.set("/var/backups", {});
  assertEquals(await freeKb(r, "/var/backups/n8n/20261213T023000Z_2.49.9"), {
    mount: "/",
    availableKb: 22800000,
  });
});

test("freeKb fails with the df error", async () => {
  const r = new FakeRunner().on("df -Pk /", { code: 1, stderr: "df: boom" });
  await assertRejects(() => freeKb(r, "/x"), Error, "df -Pk / exited 1: df: boom");
});

test("usedKb is du -sk, 0 for a missing path", async () => {
  const r = new FakeRunner().on("du -sk /var/lib/n8n", { stdout: "1234\t/var/lib/n8n\n" });
  r.dirs.set("/var/lib/n8n", {});
  assertEquals(await usedKb(r, "/var/lib/n8n"), 1234);
  assertEquals(await usedKb(r, "/nowhere"), 0);
});

test("sha256File reads sha256sum", async () => {
  const sum = "a".repeat(64);
  const r = new FakeRunner().on("sha256sum /b/db.dump", { stdout: `${sum}  /b/db.dump\n` });
  assertEquals(await sha256File(r, "/b/db.dump"), sum);
  r.on("sha256sum /b/db.dump", { stdout: "garbage\n" });
  await assertRejects(() => sha256File(r, "/b/db.dump"), Error, "no sha256");
});
