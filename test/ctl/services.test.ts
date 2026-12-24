import { test } from "node:test";
import { assertEquals } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { backupChecks } from "../../src/ctl/modules/backup.ts";
import {
  installedN8nVersion,
  n8nChecks,
  n8nProbeAddress,
  n8nReady,
} from "../../src/ctl/modules/n8n.ts";
import { nginxChecks } from "../../src/ctl/modules/nginx.ts";
import { postgresChecks } from "../../src/ctl/modules/postgres.ts";
import { qdrantChecks } from "../../src/ctl/modules/qdrant.ts";
import { byHandConfig, exampleConfig, noNginxConfig } from "./helpers/helpers.ts";

const cfg = exampleConfig();
const UP = "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nNRestarts=0\n";
const SHOW = "--property=LoadState,ActiveState,UnitFileState,NRestarts";
const PKG = "/usr/lib/node_modules/n8n/package.json";

test("installedN8nVersion reads package.json, null when missing or broken", async () => {
  const r = new FakeRunner();
  assertEquals(await installedN8nVersion(r), null);
  r.files.set(PKG, "not json");
  assertEquals(await installedN8nVersion(r), null);
  r.files.set(PKG, JSON.stringify({ version: "2.49.9" }));
  assertEquals(await installedN8nVersion(r), "2.49.9");
});

test("n8nReady: ready, fallback on 404, not ready, no answer", async () => {
  const r = new FakeRunner();
  assertEquals(await n8nReady(r, 5678), { ok: false, detail: "no answer" });
  r.responses.set("http://127.0.0.1:5678/healthz/readiness", { status: 503, body: "" });
  assertEquals(await n8nReady(r, 5678), { ok: false, detail: "HTTP 503" });
  r.responses.set("http://127.0.0.1:5678/healthz/readiness", { status: 404, body: "" });
  r.responses.set("http://127.0.0.1:5678/healthz", { status: 200, body: "" });
  assertEquals(await n8nReady(r, 5678), { ok: true, detail: "ready" });
  r.responses.set("http://127.0.0.1:5678/healthz/readiness", { status: 200, body: "" });
  assertEquals(await n8nReady(r, 5678), { ok: true, detail: "ready" });
});

test("n8nChecks: healthy", async () => {
  const r = new FakeRunner()
    .on("node --version", { stdout: "v24.1.0\n" })
    .on(`systemctl show n8n ${SHOW}`, { stdout: UP })
    .on("systemctl show n8n --property=LoadState,MemoryCurrent,MemoryMax", {
      stdout: "LoadState=loaded\nMemoryCurrent=524288000\nMemoryMax=2621440000\n",
    });
  r.files.set(PKG, JSON.stringify({ version: "2.49.9" }));
  r.responses.set("http://127.0.0.1:5678/healthz/readiness", { status: 200, body: "" });
  assertEquals(await n8nChecks(r, cfg), [
    { name: "n8n version", ok: true, detail: "2.49.9" },
    { name: "node version", ok: true, detail: "v24.1.0" },
    { name: "service n8n", ok: true, detail: "active, enabled, 0 restarts" },
    { name: "n8n readiness", ok: true, detail: "ready" },
    { name: "n8n memory cap", ok: true, detail: "500 MB of 2500 MB" },
  ]);
});

test("n8nChecks: wrong version and no memory cap", async () => {
  const r = new FakeRunner().on("systemctl show n8n --property=LoadState,MemoryCurrent,MemoryMax", {
    stdout: "LoadState=loaded\nMemoryCurrent=524288000\nMemoryMax=infinity\n",
  });
  r.files.set(PKG, JSON.stringify({ version: "2.22.5" }));
  const checks = await n8nChecks(r, cfg);
  assertEquals(checks[0], {
    name: "n8n version",
    ok: false,
    detail: "2.22.5 installed, config says 2.49.9",
  });
  assertEquals(checks[4], { name: "n8n memory cap", ok: false, detail: "no memory cap" });
});

test("n8nChecks: nothing installed", async () => {
  const checks = await n8nChecks(new FakeRunner(), cfg);
  assertEquals(checks.map((c) => c.ok), [false, false, false, false, false]);
  assertEquals(checks[0].detail, "not installed");
});

test("postgres, qdrant and nginx checks", async () => {
  const r = new FakeRunner()
    .on("psql --version", { stdout: "psql (PostgreSQL) 16.4\n" })
    .on("pg_isready -q")
    .on("qdrant --version", { stdout: "qdrant 1.18.1\n" })
    .on("nginx -v", { stderr: "nginx version: nginx/1.24.0\n" })
    .on(/^systemctl show (qdrant|nginx) /, { stdout: UP });
  r.responses.set("http://127.0.0.1:6333/readyz", { status: 200, body: "" });
  assertEquals((await postgresChecks(r)).map((c) => [c.name, c.ok]), [
    ["postgres version", true],
    ["postgres ready", true],
  ]);
  assertEquals((await qdrantChecks(r, cfg)).map((c) => [c.name, c.ok]), [
    ["qdrant version", true],
    ["service qdrant", true],
    ["qdrant readiness", true],
  ]);
  assertEquals((await nginxChecks(r)).map((c) => [c.name, c.ok]), [
    ["nginx version", true],
    ["service nginx", true],
  ]);
  const empty = new FakeRunner();
  assertEquals((await qdrantChecks(empty, cfg))[2], {
    name: "qdrant readiness",
    ok: false,
    detail: "no answer",
  });
});

const NOW = new Date("2026-12-13T03:00:00Z");

test("backupChecks: no backups and no timer", async () => {
  assertEquals(await backupChecks(new FakeRunner(), cfg, NOW), [
    { name: "newest backup", ok: false, detail: "no backups" },
    { name: "backup timer", ok: false, detail: "not enabled" },
  ]);
});

test("backupChecks: newest complete and recent", async () => {
  const r = new FakeRunner().on("systemctl is-enabled n8nctl-backup.timer", {
    stdout: "enabled\n",
  });
  r.files.set(
    "/var/backups/n8n/20261211T023000Z_2.49.9/manifest.json",
    JSON.stringify({ status: "complete", createdAt: "2026-12-11T02:30:00Z" }),
  );
  r.files.set(
    "/var/backups/n8n/20261213T023000Z_2.49.9/manifest.json",
    JSON.stringify({ status: "complete", createdAt: "2026-12-13T02:30:00Z" }),
  );
  assertEquals(await backupChecks(r, cfg, NOW), [
    { name: "newest backup", ok: true, detail: "20261213T023000Z_2.49.9, 0 hours old" },
    { name: "backup timer", ok: true, detail: "enabled" },
  ]);
});

test("backupChecks: incomplete, too old, unreadable manifest", async () => {
  const r = new FakeRunner();
  const path = "/var/backups/n8n/20261213T023000Z_2.49.9/manifest.json";
  r.files.set(path, JSON.stringify({ status: "incomplete", createdAt: "2026-12-13T02:30:00Z" }));
  assertEquals(
    (await backupChecks(r, cfg, NOW))[0].detail,
    "20261213T023000Z_2.49.9 is incomplete",
  );
  r.files.set(path, JSON.stringify({ status: "complete", createdAt: "2026-12-09T02:30:00Z" }));
  assertEquals((await backupChecks(r, cfg, NOW))[0], {
    name: "newest backup",
    ok: false,
    detail: "20261213T023000Z_2.49.9, 96 hours old",
  });
  r.files.set(path, "{");
  assertEquals(
    (await backupChecks(r, cfg, NOW))[0].detail,
    "20261213T023000Z_2.49.9 has no readable manifest",
  );
});

test("n8n memory cap: missing unit, unset current memory", async () => {
  const r = new FakeRunner().on("systemctl show n8n --property=LoadState,MemoryCurrent,MemoryMax", {
    stdout: "LoadState=not-found\nMemoryCurrent=[not set]\nMemoryMax=infinity\n",
  });
  assertEquals((await n8nChecks(r, cfg))[4], {
    name: "n8n memory cap",
    ok: false,
    detail: "not installed",
  });
  r.on("systemctl show n8n --property=LoadState,MemoryCurrent,MemoryMax", {
    stdout: "LoadState=loaded\nMemoryCurrent=[not set]\nMemoryMax=2621440000\n",
  });
  assertEquals((await n8nChecks(r, cfg))[4], {
    name: "n8n memory cap",
    ok: true,
    detail: "unknown of 2500 MB",
  });
});

test("postgres ready: accepting, not accepting, not installed", async () => {
  const ready = async (r: FakeRunner) => (await postgresChecks(r))[1];
  assertEquals(await ready(new FakeRunner().on("pg_isready -q")), {
    name: "postgres ready",
    ok: true,
    detail: "accepting connections",
  });
  assertEquals(await ready(new FakeRunner().on("pg_isready -q", { code: 2 })), {
    name: "postgres ready",
    ok: false,
    detail: "not accepting connections",
  });
  assertEquals(await ready(new FakeRunner()), {
    name: "postgres ready",
    ok: false,
    detail: "not installed",
  });
});

test("backupChecks: ignores entries that are not backups", async () => {
  const r = new FakeRunner().on("systemctl is-enabled n8nctl-backup.timer", {
    stdout: "enabled\n",
  });
  r.files.set(
    "/var/backups/n8n/20261213T023000Z_2.49.9/manifest.json",
    JSON.stringify({ status: "complete", createdAt: "2026-12-13T02:30:00Z" }),
  );
  r.files.set("/var/backups/n8n/lost+found/x", "");
  r.files.set("/var/backups/n8n/zz-notes.txt", "");
  r.files.set("/var/backups/n8n/20261299_partial/x", "");
  assertEquals((await backupChecks(r, cfg, NOW))[0], {
    name: "newest backup",
    ok: true,
    detail: "20261213T023000Z_2.49.9, 0 hours old",
  });
  const none = new FakeRunner();
  none.files.set("/var/backups/n8n/lost+found/x", "");
  assertEquals((await backupChecks(none, cfg, NOW))[0].detail, "no backups");
});

test("backupChecks without backup.schedule: one line, no timer check, no age limit", async () => {
  const byHand = byHandConfig();
  const r = new FakeRunner();
  assertEquals(await backupChecks(r, byHand, NOW), [
    { name: "newest backup", ok: true, detail: "no backups; backup.schedule is not set" },
  ]);
  const path = "/var/backups/n8n/20261209T023000Z_2.49.9/manifest.json";
  r.files.set(path, JSON.stringify({ status: "complete", createdAt: "2026-12-09T02:30:00Z" }));
  assertEquals(await backupChecks(r, byHand, NOW), [{
    name: "newest backup",
    ok: true,
    detail: "20261209T023000Z_2.49.9, 96 hours old; backup.schedule is not set",
  }]);
  assertEquals(r.calls, []);
  // A backup that is no use for a restore is a failure, whoever asked for it.
  r.files.set(path, JSON.stringify({ status: "incomplete" }));
  assertEquals(await backupChecks(r, byHand, NOW), [
    { name: "newest backup", ok: false, detail: "20261209T023000Z_2.49.9 is incomplete" },
  ]);
  r.denied.add("/var/backups/n8n");
  assertEquals((await backupChecks(r, byHand, NOW)).map((c) => [c.ok, c.detail]), [
    [false, "cannot check: permission denied"],
  ]);
});

test("backupChecks: a static or alias timer is not enabled", async () => {
  for (const state of ["static", "alias", "enabled-runtime"]) {
    const r = new FakeRunner().on("systemctl is-enabled n8nctl-backup.timer", {
      stdout: `${state}\n`,
    });
    assertEquals((await backupChecks(r, cfg, NOW))[1], {
      name: "backup timer",
      ok: false,
      detail: "not enabled",
    });
  }
});

test("backupChecks: an unlistable backup folder fails only the newest backup check", async () => {
  const r = new FakeRunner().on("systemctl is-enabled n8nctl-backup.timer", {
    stdout: "enabled\n",
  });
  r.files.set(
    "/var/backups/n8n/20261213T023000Z_2.49.9/manifest.json",
    JSON.stringify({ status: "complete", createdAt: "2026-12-13T02:30:00Z" }),
  );
  r.denied.add("/var/backups/n8n");
  assertEquals(await backupChecks(r, cfg, NOW), [
    { name: "newest backup", ok: false, detail: "cannot check: permission denied" },
    { name: "backup timer", ok: true, detail: "enabled" },
  ]);
});

test("n8nReady asks the given address; n8nProbeAddress maps 0.0.0.0 to 127.0.0.1", async () => {
  const r = new FakeRunner();
  r.responses.set("http://10.0.0.20:5678/healthz/readiness", { status: 200, body: "" });
  assertEquals(await n8nReady(r, 5678, "10.0.0.20"), { ok: true, detail: "ready" });
  assertEquals(await n8nReady(r, 5678), { ok: false, detail: "no answer" });
  assertEquals(n8nProbeAddress("127.0.0.1"), "127.0.0.1");
  assertEquals(n8nProbeAddress("10.0.0.20"), "10.0.0.20");
  assertEquals(n8nProbeAddress("0.0.0.0"), "127.0.0.1");
});

test("n8nChecks asks n8n for readiness on its listen address", async () => {
  const r = new FakeRunner();
  r.responses.set("http://10.0.0.20:5678/healthz/readiness", { status: 200, body: "" });
  const checks = await n8nChecks(r, noNginxConfig());
  assertEquals(checks.find((c) => c.name === "n8n readiness"), {
    name: "n8n readiness",
    ok: true,
    detail: "ready",
  });
});
