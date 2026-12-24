import { test } from "node:test";
import { assert, assertEquals } from "./helpers/assert.ts";
import { collectStatus, runStatus } from "../../src/ctl/commands/status.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";
import { UNFINISHED_PATH } from "../../src/ctl/core/unfinished.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import {
  byHandConfig,
  addHandQdrant,
  exampleConfig,
  handQdrantConfig,
  handUnit,
  healthyRunner,
  healthyRunnerNoNginx,
  noNginxConfig,
  noQdrantConfig,
} from "./helpers/helpers.ts";

const cfg = exampleConfig();
const NOW = new Date("2026-12-13T03:00:00Z");

test("a healthy host exits 0 and every line is OK", async () => {
  const lines: string[] = [];
  const code = await runStatus(
    healthyRunner(),
    cfg,
    { json: false, now: NOW },
    (l) => lines.push(l),
  );
  assertEquals(code, 0, lines.join("\n"));
  assertEquals(lines.at(-1), "all checks passed");
  assert(lines.slice(0, -1).every((l) => l.startsWith("OK  ")));
  assertEquals(lines.length, 25);
});

test("an empty host exits 1 and reports the failures", async () => {
  const lines: string[] = [];
  const code = await runStatus(
    new FakeRunner(),
    cfg,
    { json: false, now: NOW },
    (l) => lines.push(l),
  );
  assertEquals(code, 1);
  assert(lines.some((l) => l.startsWith("FAIL n8n version")));
  assert(/^\d+ of \d+ checks failed$/.test(lines.at(-1)!));
});

test("one exposed port fails the run", async () => {
  const r = healthyRunner();
  r.on("ss -Htln", {
    stdout: [
      "LISTEN 0 511 0.0.0.0:5678 0.0.0.0:*",
      "LISTEN 0 128 127.0.0.1:6333 0.0.0.0:*",
      "LISTEN 0 128 127.0.0.1:6334 0.0.0.0:*",
      "LISTEN 0 244 127.0.0.1:5432 0.0.0.0:*",
      "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*",
      "LISTEN 0 511 0.0.0.0:443 0.0.0.0:*",
    ].join("\n"),
  });
  const lines: string[] = [];
  const code = await runStatus(r, cfg, { json: false, now: NOW }, (l) => lines.push(l));
  assertEquals(code, 1);
  assertEquals(lines.at(-1), "1 of 24 checks failed");
});

test("--json prints one JSON document", async () => {
  const lines: string[] = [];
  const code = await runStatus(
    healthyRunner(),
    cfg,
    { json: true, now: NOW },
    (l) => lines.push(l),
  );
  assertEquals(code, 0);
  assertEquals(lines.length, 1);
  const doc = JSON.parse(lines[0]);
  assertEquals(doc.ok, true);
  assertEquals(doc.checks.length, 24);
  assertEquals(doc.checks[0], { name: "n8n version", ok: true, detail: "2.49.9" });
});

test("status only reads: no file is written", async () => {
  const r = healthyRunner();
  const before = new Map(r.files);
  await runStatus(r, cfg, { json: false, now: NOW }, () => {});
  assertEquals(r.files, before);
  assertEquals(r.fileOptions.size, 0);
});

test("a check group that throws becomes one FAIL line; the rest still run", async () => {
  const r = healthyRunner();
  const run = r.run.bind(r);
  r.run = (cmd, args, opts) =>
    cmd === "ss" ? Promise.reject(new Error("spawn failed")) : run(cmd, args, opts);
  const lines: string[] = [];
  const code = await runStatus(r, cfg, { json: true, now: NOW }, (l) => lines.push(l));
  assertEquals(code, 1);
  const doc = JSON.parse(lines[0]);
  assertEquals(doc.checks.length, 19);
  assertEquals(doc.checks.find((c: { name: string }) => c.name === "ports"), {
    name: "ports",
    ok: false,
    detail: "cannot check: spawn failed",
  });
  assertEquals(doc.checks.filter((c: { ok: boolean }) => !c.ok).length, 1);
});

test("not root: an unreadable backup folder fails only newest backup; 24 checks", async () => {
  const r = healthyRunner();
  r.denied.add("/var/backups/n8n");
  const lines: string[] = [];
  const code = await runStatus(r, cfg, { json: true, now: NOW }, (l) => lines.push(l));
  assertEquals(code, 1);
  const doc = JSON.parse(lines[0]);
  assertEquals(doc.checks.length, 24);
  assertEquals(doc.checks.filter((c: { ok: boolean }) => !c.ok), [
    { name: "newest backup", ok: false, detail: "cannot check: permission denied" },
  ]);
  assertEquals(doc.checks.at(-1), { name: "backup timer", ok: true, detail: "enabled" });
});

test("without backup.schedule a host without a backup passes, right after install and later", async () => {
  const r = healthyRunner();
  r.files.delete("/var/backups/n8n/20261213T023000Z_2.49.9/manifest.json");
  r.dirs.set("/var/backups/n8n", { mode: 0o700 });
  for (const afterInstall of [true, false]) {
    const lines: string[] = [];
    const opts = { json: false, now: NOW, afterInstall };
    assertEquals(await runStatus(r, byHandConfig(), opts, (l) => lines.push(l)), 0, lines.join("\n"));
    assert(lines.includes("OK   newest backup              no backups; backup.schedule is not set"));
    assert(!lines.some((l) => l.includes("timer")), lines.join("\n"));
    assertEquals(lines.at(-1), "all checks passed");
  }
});

test("right after install, no backup yet is a warning, not a failure", async () => {
  const r = healthyRunner();
  r.files.delete("/var/backups/n8n/20261213T023000Z_2.49.9/manifest.json");
  r.dirs.set("/var/backups/n8n", { mode: 0o700 });
  const lines: string[] = [];
  const code = await runStatus(
    r,
    cfg,
    { json: false, now: NOW, afterInstall: true },
    (l) => lines.push(l),
  );
  assertEquals(code, 0, lines.join("\n"));
  assert(lines.includes(
    "WARN newest backup              no backups yet; the backup timer has not run",
  ));
  assertEquals(lines.at(-1), "all checks passed, 1 warning");

  // The status command itself still fails: a host without a backup is not healthy.
  const plain: string[] = [];
  assertEquals(await runStatus(r, cfg, { json: false, now: NOW }, (l) => plain.push(l)), 1);
  assert(plain.includes("FAIL newest backup              no backups"));

  // Any other backup problem fails right after install too.
  r.files.set(
    "/var/backups/n8n/20261213T023000Z_2.49.9/manifest.json",
    JSON.stringify({ status: "running", createdAt: "2026-12-13T02:30:00Z" }),
  );
  assertEquals(await runStatus(r, cfg, { json: false, now: NOW, afterInstall: true }, () => {}), 1);
});

test("without nginx: 20 checks, no nginx, port 80 or port 443 line, all OK", async () => {
  const lines: string[] = [];
  const code = await runStatus(
    healthyRunnerNoNginx(),
    noNginxConfig(),
    { json: false, now: NOW },
    (l) => lines.push(l),
  );
  assertEquals(code, 0, lines.join("\n"));
  assertEquals(lines.length, 21);
  assertEquals(lines.at(-1), "all checks passed");
  assert(lines.slice(0, -1).every((l) => l.startsWith("OK  ")));
  assert(!lines.some((l) => /nginx|port 80 |port 443 /.test(l)), lines.join("\n"));
  assert(lines.includes("OK   port 5678 (n8n)            listening on 10.0.0.20"));

  const json: string[] = [];
  await runStatus(
    healthyRunnerNoNginx(),
    noNginxConfig(),
    { json: true, now: NOW },
    (l) => json.push(l),
  );
  assertEquals(JSON.parse(json[0]).checks.length, 20);
});

test("n8n listening beyond its configured address fails, naming both", async () => {
  const r = healthyRunnerNoNginx();
  r.on("ss -Htln", {
    stdout: [
      "LISTEN 0 511 10.0.0.20:5678 0.0.0.0:*",
      "LISTEN 0 511 127.0.0.1:5678 0.0.0.0:*",
      "LISTEN 0 128 127.0.0.1:6333 0.0.0.0:*",
      "LISTEN 0 128 127.0.0.1:6334 0.0.0.0:*",
      "LISTEN 0 244 127.0.0.1:5432 0.0.0.0:*",
    ].join("\n"),
  });
  const lines: string[] = [];
  const code = await runStatus(r, noNginxConfig(), { json: false, now: NOW }, (l) => lines.push(l));
  assertEquals(code, 1);
  assert(
    lines.includes("FAIL port 5678 (n8n)            open on 127.0.0.1, config says 10.0.0.20"),
  );
  assertEquals(lines.at(-1), "1 of 20 checks failed");
});

test("qdrant and Postgres stay loopback-only when n8n listens on another address", async () => {
  const r = healthyRunnerNoNginx();
  r.on("ss -Htln", {
    stdout: [
      "LISTEN 0 511 10.0.0.20:5678 0.0.0.0:*",
      "LISTEN 0 128 10.0.0.20:6333 0.0.0.0:*",
      "LISTEN 0 128 127.0.0.1:6334 0.0.0.0:*",
      "LISTEN 0 244 0.0.0.0:5432 0.0.0.0:*",
    ].join("\n"),
  });
  const lines: string[] = [];
  assertEquals(
    await runStatus(r, noNginxConfig(), { json: false, now: NOW }, (l) => lines.push(l)),
    1,
  );
  assert(lines.includes("FAIL port 6333 (qdrant http)    open to the network on 10.0.0.20"));
  assert(lines.includes("FAIL port 5432 (postgres)       open to the network on 0.0.0.0"));
  assertEquals(lines.at(-1), "2 of 20 checks failed");
});

const ALL_INTERFACES =
  "WARN n8n listen address         n8n listens on all interfaces (n8n.listenAddress is 0.0.0.0)";

test("n8n on 0.0.0.0 passes with a warning line, in text and JSON", async () => {
  const lines: string[] = [];
  const cfg0 = noNginxConfig("0.0.0.0");
  const code = await runStatus(
    healthyRunnerNoNginx("0.0.0.0"),
    cfg0,
    { json: false, now: NOW },
    (l) => lines.push(l),
  );
  assertEquals(code, 0, lines.join("\n"));
  assert(lines.includes(ALL_INTERFACES), lines.join("\n"));
  assert(lines.includes("OK   port 5678 (n8n)            listening on 0.0.0.0"));
  assertEquals(lines.at(-1), "all checks passed, 1 warning");
  assertEquals(lines.length, 22);

  const json: string[] = [];
  await runStatus(
    healthyRunnerNoNginx("0.0.0.0"),
    cfg0,
    { json: true, now: NOW },
    (l) => json.push(l),
  );
  const doc = JSON.parse(json[0]);
  assertEquals(doc.ok, true);
  assertEquals(doc.checks.length, 20);
  assertEquals(doc.warnings, ["n8n listens on all interfaces (n8n.listenAddress is 0.0.0.0)"]);

  // A failure still fails; the warning is counted beside it.
  const r = healthyRunnerNoNginx("0.0.0.0");
  r.files.delete("/var/backups/n8n/20261213T023000Z_2.49.9/manifest.json");
  r.dirs.set("/var/backups/n8n", { mode: 0o700 });
  const after: string[] = [];
  assertEquals(
    await runStatus(r, cfg0, { json: false, now: NOW, afterInstall: true }, (l) => after.push(l)),
    0,
  );
  assertEquals(after.at(-1), "all checks passed, 2 warnings");
  assertEquals(await runStatus(r, cfg0, { json: false, now: NOW }, () => {}), 1);
});

test("the default listen address gives no warning; JSON has an empty warnings list", async () => {
  const lines: string[] = [];
  await runStatus(healthyRunner(), cfg, { json: true, now: NOW }, (l) => lines.push(l));
  assertEquals(JSON.parse(lines[0]).warnings, []);
});

test("with qdrant.webUi, status has one more check, qdrant web ui: 25 and 21 checks", async () => {
  const webUi = {
    version: "0.2.12",
    sha256: "b2a898ce3a4b59e8e074415369e3c37fa8b245d43bb0757154909bdc150bd839",
  };
  for (
    const [runner, config, want] of [
      [healthyRunner(), exampleConfig(), 25],
      [healthyRunnerNoNginx(), noNginxConfig(), 21],
    ] as const
  ) {
    config.qdrant!.webUi = webUi;
    runner.responses.set("http://127.0.0.1:6333/dashboard/", { status: 200, body: "<html>" });
    const lines: string[] = [];
    const code = await runStatus(runner, config, { json: true, now: NOW }, (l) => lines.push(l));
    const doc = JSON.parse(lines[0]);
    assertEquals(code, 0, lines[0]);
    assertEquals(doc.checks.length, want);
    const i = doc.checks.findIndex((c: { name: string }) => c.name === "qdrant web ui");
    assertEquals(doc.checks[i - 1].name, "qdrant readiness");
    assertEquals(doc.checks[i], {
      name: "qdrant web ui",
      ok: true,
      detail: "qdrant-web-ui 0.2.12 served at /dashboard/",
    });
    runner.responses.set("http://127.0.0.1:6333/dashboard/", { status: 401, body: "" });
    const again: string[] = [];
    assertEquals(
      await runStatus(runner, config, { json: false, now: NOW }, (l) => again.push(l)),
      1,
    );
    assert(again.includes("FAIL qdrant web ui              /dashboard/ answers HTTP 401"));
  }
});

test("without qdrant.webUi, status asks nothing of /dashboard/: 24 and 20 checks", async () => {
  for (
    const [runner, config, want] of [
      [healthyRunner(), exampleConfig(), 24],
      [healthyRunnerNoNginx(), noNginxConfig(), 20],
    ] as const
  ) {
    const fetched: string[] = [];
    const orig = runner.fetch.bind(runner);
    runner.fetch = (url, opts) => {
      fetched.push(url);
      return orig(url, opts);
    };
    const lines: string[] = [];
    assertEquals(
      await runStatus(runner, config, { json: true, now: NOW }, (l) => lines.push(l)),
      0,
    );
    assertEquals(JSON.parse(lines[0]).checks.length, want);
    assert(!fetched.some((u) => u.includes("dashboard")));
  }
});

test("newest backup ignores a file with a backup-like name", async () => {
  const r = healthyRunner();
  r.files.set("/var/backups/n8n/20991231T000000Z_note.txt", "not a backup");
  const checks = await collectStatus(r, exampleConfig(), new Date("2026-12-13T12:00:00Z"));
  const newest = checks.find((c) => c.name === "newest backup")!;
  assertEquals(newest, {
    name: "newest backup",
    ok: true,
    detail: "20261213T023000Z_2.49.9, 9 hours old",
  });
});

test("a check group that throws something other than an Error names that value", async () => {
  const r = healthyRunner();
  const run = r.run.bind(r);
  r.run = (cmd, args, opts) => cmd === "ss" ? Promise.reject("spawn failed") : run(cmd, args, opts);
  const lines: string[] = [];
  assertEquals(await runStatus(r, cfg, { json: true, now: NOW }, (l) => lines.push(l)), 1);
  assertEquals(
    JSON.parse(lines[0]).checks.find((c: { name: string }) => c.name === "ports").detail,
    "cannot check: spawn failed",
  );
});

test("status fails on an unfinished restore, and says nothing of one without root", async () => {
  const run = async (r: FakeRunner) => {
    const lines: string[] = [];
    const now = new Date("2026-12-13T08:30:00Z");
    const code = await runStatus(r, exampleConfig(), { json: false, now }, (l) => lines.push(l));
    return { code, lines };
  };
  const r = healthyRunner();
  r.files.set(UNFINISHED_PATH, "{}");
  const res = await run(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines[0],
    "FAIL unfinished restore         n8n is kept from starting; `sudo n8c ctl install --dry-run` says what to do");
  const plain = healthyRunner();
  const exists = plain.exists.bind(plain);
  plain.exists = (p) => p === UNFINISHED_PATH ? Promise.reject(new PermissionDeniedError("denied")) : exists(p);
  assertEquals((await run(plain)).code, 0);
});

test("without qdrant: no qdrant check and no check of its ports, whatever runs there", async () => {
  const r = healthyRunner();
  // A qdrant of someone else's: down, and open to the network. None of it is status's business.
  r.responses.delete("http://127.0.0.1:6333/readyz");
  r.on("ss -Htln", {
    stdout: [
      "LISTEN 0 511 127.0.0.1:5678 0.0.0.0:*",
      "LISTEN 0 128 0.0.0.0:6333 0.0.0.0:*",
      "LISTEN 0 244 127.0.0.1:5432 0.0.0.0:*",
      "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*",
      "LISTEN 0 511 0.0.0.0:443 0.0.0.0:*",
    ].join("\n"),
  });
  const lines: string[] = [];
  const now = new Date("2026-12-13T03:00:00Z");
  const code = await runStatus(r, noQdrantConfig(), { json: false, now }, (l) => lines.push(l));
  assertEquals(code, 0, lines.join("\n"));
  assert(!lines.some((l) => /qdrant|6333|6334/.test(l)), lines.join("\n"));
  assert(!r.calls.some((c) => c.line.includes("qdrant")));
  assert(!r.fetchLog.some((f) => f.url.includes(":6333")));
});

/** A healthy host with the operator's qdrant; df says on which mount its storage is. */
function handHost(): FakeRunner {
  const r = healthyRunner().on("df -Pk /opt/vector-db/storage", {
    stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 9 1 8 9% /\n",
  });
  addHandQdrant(r);
  return r;
}

test("backup.qdrant: status says whether its unit is active, qdrant ready and restorable", async () => {
  const about = async (r: FakeRunner) =>
    (await collectStatus(r, handQdrantConfig(), NOW)).filter((c) => /qdrant|vector|633/.test(c.name));
  const r = handHost();
  assertEquals(await about(r), [
    { name: "service vector-db.service", ok: true, detail: "active" },
    { name: "qdrant readiness", ok: true, detail: "ready" },
    { name: "qdrant restore", ok: true, detail: "the unit and folders allow it" },
  ]);
  assert(!r.calls.some((c) => c.line === "qdrant --version"));
  r.on(/^systemctl show vector-db\.service /, { stdout: handUnit({ ActiveState: "failed" }) });
  r.responses.delete("GET http://127.0.0.1:6333/readyz");
  r.responses.delete("http://127.0.0.1:6333/readyz");
  assertEquals(await about(r), [
    { name: "service vector-db.service", ok: false, detail: "not active" },
    { name: "qdrant readiness", ok: false, detail: "no answer" },
    { name: "qdrant restore", ok: true, detail: "the unit and folders allow it" },
  ]);
  r.on(/^systemctl show vector-db\.service /, { stdout: "LoadState=not-found\n" });
  assertEquals((await about(r))[0].detail, "not installed");
});

test("backup.qdrant: a unit that restore would refuse is a warning of status, not a failure", async () => {
  const run = async (r: FakeRunner, json = false) => {
    const lines: string[] = [];
    const code = await runStatus(r, handQdrantConfig(), { json, now: NOW }, (l) => lines.push(l));
    return { code, lines };
  };
  const healthy = await run(handHost());
  const r = handHost();
  r.on(/^systemctl show vector-db\.service /, { stdout: handUnit({ DynamicUser: "yes" }) });
  r.dirs.delete("/opt/vector-db/snapshots");
  const why = "vector-db.service cannot be restored: it has DynamicUser=, so its data belongs to a " +
    "user that only it has; /opt/vector-db/snapshots (backup.qdrant.snapshotsPath) is not a folder";
  const res = await run(r);
  assertEquals([healthy.code, res.code], [0, 0], res.lines.join("\n"));
  assert(res.lines.includes(`WARN ${"qdrant restore".padEnd(26)} ${why}`), res.lines.join("\n"));
  assertEquals(res.lines.filter((l) => l.startsWith("FAIL")), healthy.lines.filter((l) => l.startsWith("FAIL")));
  assert(res.lines.at(-1)!.includes("1 warning"), res.lines.at(-1));
  const json = JSON.parse((await run(r, true)).lines[0]);
  assertEquals(json.ok, true);
  assertEquals(json.checks.find((c: { name: string }) => c.name === "qdrant restore"), {
    name: "qdrant restore",
    ok: false,
    detail: why,
    warning: true,
  });
});

test("backup.qdrant: status without the rights to look says so, and keeps the other lines", async () => {
  const r = handHost();
  const stat = r.stat.bind(r);
  r.stat = (p) =>
    p.startsWith("/opt/vector-db/") ? Promise.reject(new PermissionDeniedError("denied")) : stat(p);
  const about = (await collectStatus(r, handQdrantConfig(), NOW)).filter((c) => /qdrant|vector/.test(c.name));
  assertEquals(about.map((c) => c.name), [
    "service vector-db.service",
    "qdrant readiness",
    "qdrant restore",
  ]);
  assertEquals(about[2], { name: "qdrant restore", ok: false, detail: "cannot check: denied", warning: true });
});
