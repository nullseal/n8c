import { test } from "node:test";
import { assertEquals, assertRejects } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { enableAndStart, needsReload, restart, waitReady, writeUnit } from "../../src/ctl/core/systemd.ts";

const UNIT = "[Unit]\nDescription=n8n\n";

test("writeUnit writes the unit and reloads systemd only when it changed", async () => {
  const r = new FakeRunner().on("systemctl daemon-reload");
  assertEquals(await writeUnit(r, "n8n.service", UNIT), true);
  assertEquals(r.files.get("/etc/systemd/system/n8n.service"), UNIT);
  assertEquals(r.fileOptions.get("/etc/systemd/system/n8n.service"), {
    mode: 0o644,
    owner: "root:root",
  });
  const reloads = () => r.calls.filter((c) => c.line === "systemctl daemon-reload").length;
  assertEquals(reloads(), 1);
  assertEquals(await writeUnit(r, "n8n.service", UNIT), false);
  assertEquals(reloads(), 1);
  assertEquals(await writeUnit(r, "n8n.service", `${UNIT}# changed\n`), true);
  assertEquals(reloads(), 2);
});

test("writeUnit reloads for a current file that systemd has not read yet", async () => {
  const show = "systemctl show n8n.service --property=NeedDaemonReload";
  const r = new FakeRunner().on("systemctl daemon-reload")
    .on(show, { stdout: "NeedDaemonReload=yes\n" });
  r.files.set("/etc/systemd/system/n8n.service", UNIT);
  assertEquals(await needsReload(r, "n8n.service"), true);
  assertEquals(await writeUnit(r, "n8n.service", UNIT), true);
  assertEquals(r.calls.at(-1)!.line, "systemctl daemon-reload");
  r.on(show, { stdout: "NeedDaemonReload=no\n" });
  assertEquals(await needsReload(r, "n8n.service"), false);
  assertEquals(await writeUnit(r, "n8n.service", UNIT), false);
});

test("writeUnit fails when daemon-reload fails, and rejects odd names", async () => {
  const r = new FakeRunner().on("systemctl daemon-reload", { code: 1, stderr: "Access denied" });
  await assertRejects(
    () => writeUnit(r, "qdrant.service", UNIT),
    Error,
    "systemctl daemon-reload exited 1: Access denied",
  );
  for (const bad of ["../x.service", "n8n", "a b.service"]) {
    await assertRejects(() => writeUnit(r, bad, UNIT), Error, "not a unit name");
  }
});

test("enableAndStart and restart run systemctl and report failures", async () => {
  const r = new FakeRunner()
    .on("systemctl enable --now n8n.service")
    .on("systemctl restart nginx", { code: 1, stderr: "Job failed\nsee journalctl" });
  await enableAndStart(r, "n8n.service");
  await assertRejects(
    () => restart(r, "nginx"),
    Error,
    "systemctl restart nginx exited 1: Job failed | see journalctl",
  );
  assertEquals(r.calls.map((c) => c.line), [
    "systemctl enable --now n8n.service",
    "systemctl restart nginx",
  ]);
});

test("waitReady polls until the probe passes", async () => {
  let n = 0;
  const ok = await waitReady(() => Promise.resolve(++n >= 3), { timeoutMs: 1000, intervalMs: 1 });
  assertEquals(ok, true);
  assertEquals(n, 3);
});

test("waitReady gives up at the timeout; a throwing probe counts as not ready", async () => {
  const t0 = Date.now();
  const ok = await waitReady(() => Promise.reject(new Error("refused")), {
    timeoutMs: 50,
    intervalMs: 10,
  });
  assertEquals(ok, false);
  const took = Date.now() - t0;
  if (took < 50 || took > 1000) throw new Error(`took ${took} ms`);
});

test("writeUnit stops at a unit file it may not read and writes nothing", async () => {
  const r = new FakeRunner().on("systemctl daemon-reload");
  r.files.set("/etc/systemd/system/n8n.service", "old");
  r.denied.add("/etc/systemd/system/n8n.service");
  await assertRejects(() => writeUnit(r, "n8n.service", UNIT), Error, "permission denied");
  assertEquals(r.files.get("/etc/systemd/system/n8n.service"), "old");
  assertEquals(r.calls, []);
});
