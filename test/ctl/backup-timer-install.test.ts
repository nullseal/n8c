import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "./helpers/assert.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import type { RunOptions, RunResult } from "../../src/ctl/core/runner.ts";
import { runSteps, type Step } from "../../src/ctl/core/step.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import {
  BACKUP_SERVICE,
  BACKUP_TIMER,
  backupTimerInstallSteps,
  backupUnitsProblem,
} from "../../src/ctl/modules/backup.ts";
import { backupService, backupTimer } from "../../src/ctl/templates/backup.ts";
import { byHandConfig, ctxFor, freshHost } from "./helpers/helpers.ts";

const SERVICE_PATH = `/etc/systemd/system/${BACKUP_SERVICE}`;
const TIMER_PATH = `/etc/systemd/system/${BACKUP_TIMER}`;

/** `systemd-analyze calendar` on Ubuntu 24.04 (captured from a real run). */
const CALENDAR_OK = "  Original form: *-*-* 02:30:00\nNormalized form: *-*-* 02:30:00\n";
const CALENDAR_BAD = "Failed to parse calendar specification 'bogus 99': Invalid argument\n";

/** A FakeRunner that keeps the timer's enabled/active state across systemctl calls. */
class TimerHost extends FakeRunner {
  enabled = false;
  active = false;

  override async run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const line = [cmd, ...args].join(" ");
    if (line === `systemctl enable --now ${BACKUP_TIMER}`) {
      const res = await super.run(cmd, args, opts);
      if (res.code === 0) this.enabled = this.active = true;
      return res;
    }
    if (line === `systemctl disable --now ${BACKUP_TIMER}`) {
      const res = await super.run(cmd, args, opts);
      if (res.code === 0) this.enabled = this.active = false;
      return res;
    }
    if (line === `systemctl is-enabled ${BACKUP_TIMER}`) {
      this.calls.push({ cmd, args, opts, line });
      return this.enabled
        ? { code: 0, stdout: "enabled\n", stderr: "" }
        : { code: 1, stdout: "disabled\n", stderr: "" };
    }
    if (line === `systemctl is-active ${BACKUP_TIMER}`) {
      this.calls.push({ cmd, args, opts, line });
      return this.active
        ? { code: 0, stdout: "active\n", stderr: "" }
        : { code: 3, stdout: "inactive\n", stderr: "" };
    }
    return super.run(cmd, args, opts);
  }
}

function host(): TimerHost {
  const fresh = freshHost();
  const r = new TimerHost();
  for (const [k, v] of fresh.files) r.files.set(k, v);
  for (const [k, v] of fresh.fileOptions) r.fileOptions.set(k, v);
  return r
    .on(/^systemd-analyze calendar /, { stdout: CALENDAR_OK })
    .on("systemctl daemon-reload")
    .on(`systemctl enable --now ${BACKUP_TIMER}`)
    .on(`systemctl disable --now ${BACKUP_TIMER}`)
    .on(`systemctl restart ${BACKUP_TIMER}`);
}

function step(steps: Step[], name: string): Step {
  const s = steps.find((x) => x.name === name);
  assert(s, `no step ${name}`);
  return s;
}

const lines = (r: FakeRunner) => r.calls.map((c) => c.line);
const changes = (r: FakeRunner) =>
  lines(r).filter((l) => /^systemctl (daemon-reload|enable|disable|restart)/.test(l));

test("backup unit templates render exactly", () => {
  assertEquals(
    backupService({ configPath: "/etc/n8nctl/config.yaml" }),
    `# Managed by n8nctl.
[Unit]
Description=n8nctl backup of n8n, Postgres and qdrant

[Service]
Type=oneshot
ExecStart=/usr/local/bin/n8c ctl backup --config /etc/n8nctl/config.yaml
Nice=10
IOSchedulingClass=idle
`,
  );
  assertEquals(
    backupTimer({ schedule: "*-*-* 02:30:00" }),
    `# Managed by n8nctl.
[Unit]
Description=Scheduled n8nctl backup

[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true

[Install]
WantedBy=timers.target
`,
  );
});

test("backup timer on a fresh host: dry run lists every step and changes nothing", async () => {
  const r = host();
  const reports = await runSteps(backupTimerInstallSteps(ctxFor(r)), {
    dryRun: true,
    log: new MemoryLogger(),
  });
  assertEquals(reports.map((x) => [x.name, x.outcome, x.reason]), [
    ["backup timer units", "would-apply", `${SERVICE_PATH} is missing`],
    ["backup directory", "would-apply", "/var/backups/n8n is missing"],
    ["backup timer enabled", "would-apply", `${BACKUP_TIMER} is not enabled`],
  ]);
  assertEquals(changes(r), []);
  assertEquals(r.files.has(SERVICE_PATH), false);
  assertEquals(r.dirs.size, 0);
});

test("backup timer install writes units, folder, enables the timer, records state", async () => {
  const r = host();
  const ctx = ctxFor(r);
  const reports = await runSteps(backupTimerInstallSteps(ctx), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(reports.map((x) => x.outcome), ["applied", "applied", "applied"]);
  assertEquals(r.files.get(SERVICE_PATH), backupService({ configPath: "/etc/n8nctl/config.yaml" }));
  assertEquals(r.files.get(TIMER_PATH), backupTimer({ schedule: "*-*-* 02:30:00" }));
  assertEquals(r.fileOptions.get(TIMER_PATH), { mode: 0o644, owner: "root:root" });
  assertEquals(r.dirs.get("/var/backups/n8n"), { mode: 0o700, owner: "root:root" });
  assertEquals(
    JSON.parse(r.files.get(STATE_PATH)!).components.backupTimer.installedAt,
    "2026-12-13T03:00:00.000Z",
  );
  assertEquals(lines(r).filter((l) => /^(systemd-analyze|systemctl (daemon|enable))/.test(l)), [
    "systemd-analyze calendar *-*-* 02:30:00",
    "systemctl daemon-reload",
    "systemctl daemon-reload",
    `systemctl enable --now ${BACKUP_TIMER}`,
  ]);
  // The schedule goes to systemd-analyze as one argument.
  assertEquals(
    r.calls.find((c) => c.cmd === "systemd-analyze")!.args,
    ["calendar", "*-*-* 02:30:00"],
  );
});

test("backup timer install a second time applies nothing", async () => {
  const r = host();
  await runSteps(backupTimerInstallSteps(ctxFor(r)), { dryRun: false, log: new MemoryLogger() });
  r.calls = [];
  const reports = await runSteps(backupTimerInstallSteps(ctxFor(r)), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(reports.map((x) => x.outcome), ["skipped", "skipped", "skipped"]);
  assertEquals(changes(r), []);
});

test("a new schedule rewrites the timer and restarts the active timer", async () => {
  const r = host();
  await runSteps(backupTimerInstallSteps(ctxFor(r)), { dryRun: false, log: new MemoryLogger() });
  r.calls = [];
  const ctx = ctxFor(r);
  ctx.cfg.backup.schedule = "*-*-* 04:00:00";
  const s = step(backupTimerInstallSteps(ctx), "backup timer units");
  assertEquals(await s.check(), {
    state: "needed",
    reason: `${TIMER_PATH} differs from the config`,
  });
  await s.apply();
  assert(r.files.get(TIMER_PATH)!.includes("OnCalendar=*-*-* 04:00:00\n"));
  assertEquals(changes(r), ["systemctl daemon-reload", `systemctl restart ${BACKUP_TIMER}`]);
  assertEquals(await s.check(), { state: "done" });
});

test("a timer that was written but never loaded is loaded and restarted by the next run", async () => {
  const r = host();
  const ctx = ctxFor(r);
  const run = () => runSteps(backupTimerInstallSteps(ctx), { dryRun: false, log: new MemoryLogger() });
  await run();
  for (const unit of [BACKUP_TIMER, BACKUP_SERVICE]) {
    r.calls = [];
    const show = `systemctl show ${unit} --property=NeedDaemonReload`;
    r.on(show, { stdout: "NeedDaemonReload=yes\n" });
    assertEquals(await step(backupTimerInstallSteps(ctx), "backup timer units").check(), {
      state: "needed",
      reason: `systemd has not read the current /etc/systemd/system/${unit}`,
    });
    const reload = r.run.bind(r);
    r.run = (cmd, args, opts) => {
      if (args[0] === "daemon-reload") r.on(show, { stdout: "NeedDaemonReload=no\n" });
      return reload(cmd, args, opts);
    };
    await run();
    assertEquals(changes(r), [
      "systemctl daemon-reload",
      ...(unit === BACKUP_TIMER ? [`systemctl restart ${BACKUP_TIMER}`] : []),
    ]);
  }
});

test("an invalid schedule fails before any unit is written", async () => {
  const r = host().on(/^systemd-analyze calendar /, { code: 1, stderr: CALENDAR_BAD });
  const ctx = ctxFor(r);
  ctx.cfg.backup.schedule = "bogus 99";
  const s = step(backupTimerInstallSteps(ctx), "backup timer units");
  await assertRejects(
    () => s.apply(),
    Error,
    "backup.schedule is not a valid systemd OnCalendar value: Failed to parse calendar " +
      "specification 'bogus 99': Invalid argument",
  );
  assertEquals(r.files.has(TIMER_PATH), false);
  assertEquals(await ctx.state.has("backupTimer"), false);
});

test("units step: done only when both units match and the timer is recorded", async () => {
  const r = host();
  const ctx = ctxFor(r);
  const s = step(backupTimerInstallSteps(ctx), "backup timer units");
  r.files.set(SERVICE_PATH, backupService({ configPath: "/etc/n8nctl/config.yaml" }));
  assertEquals(await s.check(), { state: "needed", reason: `${TIMER_PATH} is missing` });
  r.files.set(TIMER_PATH, backupTimer({ schedule: "*-*-* 02:30:00" }));
  assertEquals(await s.check(), {
    state: "needed",
    reason: "the backup timer is not recorded in the state file",
  });
  await s.apply();
  // Nothing changed on disk, so no daemon-reload; only the record is added.
  assertEquals(changes(r), []);
  assertEquals(await s.check(), { state: "done" });
});

test("backup directory: a missing folder is created root:root 700 and recorded as n8c's", async () => {
  const r = host();
  const ctx = ctxFor(r);
  const s = step(backupTimerInstallSteps(ctx), "backup directory");
  await s.apply();
  assertEquals(r.dirs.get("/var/backups/n8n"), { mode: 0o700, owner: "root:root" });
  assertEquals(await ctx.state.createdFolder("/var/backups/n8n"), true);
  assertEquals(await s.check(), { state: "done" });
});

test("backup directory: an existing foreign folder that is not root:root 700 is refused, unchanged", async () => {
  const r = host();
  r.dirs.set("/var/backups/n8n", { mode: 0o755, owner: "backup:backup" });
  const ctx = ctxFor(r);
  const s = step(backupTimerInstallSteps(ctx), "backup directory");
  const message = "/var/backups/n8n exists, is backup:backup 755 and was not created by n8c; " +
    "install changes the mode and owner only of a backup folder it created. Make it " +
    "root:root 700 yourself (chown root:root /var/backups/n8n; chmod 700 /var/backups/n8n) " +
    "or set backup.directory to a folder that does not exist yet";
  await assertRejects(() => s.check(), Error, message);
  await assertRejects(() => s.apply(), Error, message);
  assertEquals(r.dirs.get("/var/backups/n8n"), { mode: 0o755, owner: "backup:backup" });
  assertEquals(await ctx.state.createdFolder("/var/backups/n8n"), false);
});

test("backup directory: an existing root:root 700 folder is accepted as it is", async () => {
  const r = host();
  r.dirs.set("/var/backups/n8n", { mode: 0o700, owner: "root:root" });
  const s = step(backupTimerInstallSteps(ctxFor(r)), "backup directory");
  assertEquals(await s.check(), { state: "done" });
});

test("backup directory: a folder n8c created gets its mode and owner back", async () => {
  const r = host();
  const ctx = ctxFor(r);
  await ctx.state.recordFolder("/var/backups/n8n", ctx.now());
  r.dirs.set("/var/backups/n8n", { mode: 0o755, owner: "backup:backup" });
  const s = step(backupTimerInstallSteps(ctx), "backup directory");
  assertEquals(await s.check(), {
    state: "needed",
    reason: "/var/backups/n8n is backup:backup 755, not root:root 700",
  });
  await s.apply();
  assertEquals(await s.check(), { state: "done" });
});

test("backup directory: a file at the path is refused", async () => {
  const r = host();
  r.files.set("/var/backups/n8n", "x");
  const s = step(backupTimerInstallSteps(ctxFor(r)), "backup directory");
  await assertRejects(() => s.check(), Error, "/var/backups/n8n exists and is not a folder");
  await assertRejects(() => s.apply(), Error, "/var/backups/n8n exists and is not a folder");
});

test("timer step: needed when enabled but not active", async () => {
  const r = host();
  r.enabled = true;
  const s = step(backupTimerInstallSteps(ctxFor(r)), "backup timer enabled");
  assertEquals(await s.check(), { state: "needed", reason: `${BACKUP_TIMER} is not active` });
  await s.apply();
  assertEquals(await s.check(), { state: "done" });
});

test("timer step reports a failed enable", async () => {
  const r = host().on(`systemctl enable --now ${BACKUP_TIMER}`, {
    code: 1,
    stderr: "Failed to enable unit: Unit file n8nctl-backup.timer does not exist.",
  });
  const s = step(backupTimerInstallSteps(ctxFor(r)), "backup timer enabled");
  await assertRejects(() => s.apply(), Error, "does not exist");
});

test("the backup service names the --config path of the install run", async () => {
  const r = host();
  const ctx = ctxFor(r);
  ctx.configPath = "/srv/n8nctl/prod.yaml";
  await runSteps(backupTimerInstallSteps(ctx), { dryRun: false, log: new MemoryLogger() });
  assertEquals(r.files.get(SERVICE_PATH), backupService({ configPath: "/srv/n8nctl/prod.yaml" }));
  assert(r.files.get(SERVICE_PATH)!.includes("backup --config /srv/n8nctl/prod.yaml\n"));
});

test("a config path a unit line cannot hold is refused before any unit is written", async () => {
  for (
    const path of ["relative.yaml", "/etc/n8n ctl/config.yaml", "/etc/x\nExecStartPre=/bin/sh"]
  ) {
    const r = host();
    const ctx = ctxFor(r);
    ctx.configPath = path;
    const units = step(backupTimerInstallSteps(ctx), "backup timer units");
    await assertRejects(() => units.apply(), Error, "cannot be named in a systemd unit");
    assertEquals(r.files.has(SERVICE_PATH), false);
  }
});

test("a schedule systemd-analyze refuses without a message names its exit code", async () => {
  const r = host().on(/^systemd-analyze calendar /, { code: 1 });
  const s = step(backupTimerInstallSteps(ctxFor(r)), "backup timer units");
  await assertRejects(
    () => s.apply(),
    Error,
    "backup.schedule is not a valid systemd OnCalendar value: systemd-analyze exited 1",
  );
  assertEquals(r.files.has(TIMER_PATH), false);
});

test("units step: a unit file it may not read is an error, not a missing unit", async () => {
  const r = host();
  r.files.set(SERVICE_PATH, backupService({ configPath: "/etc/n8nctl/config.yaml" }));
  r.denied.add(SERVICE_PATH);
  const s = step(backupTimerInstallSteps(ctxFor(r)), "backup timer units");
  await assertRejects(() => s.check(), PermissionDeniedError, "permission denied");
});

test("backup directory: apply on a folder that is already right changes nothing", async () => {
  const r = host();
  r.dirs.set("/var/backups/n8n", { mode: 0o700, owner: "root:root" });
  const mkdir = r.mkdir.bind(r);
  const made: string[] = [];
  r.mkdir = (path, opts) => {
    made.push(path);
    return mkdir(path, opts);
  };
  const ctx = ctxFor(r);
  await step(backupTimerInstallSteps(ctx), "backup directory").apply();
  assertEquals(made, []);
  assertEquals(await ctx.state.createdFolder("/var/backups/n8n"), false);
});

const byHand = (r: FakeRunner) => ctxFor(r, new MemoryLogger(), byHandConfig());
const OFF = "backup timer off";

test("without backup.schedule a host without the timer gets the folder and no unit", async () => {
  const r = host();
  const ctx = byHand(r);
  const run = () => runSteps(backupTimerInstallSteps(ctx), { dryRun: false, log: new MemoryLogger() });
  assertEquals((await run()).map((x) => [x.name, x.outcome]), [
    [OFF, "skipped"],
    ["backup directory", "applied"],
  ]);
  assertEquals([r.files.has(SERVICE_PATH), r.files.has(TIMER_PATH)], [false, false]);
  assertEquals(changes(r), []);
  assertEquals(await ctx.state.has("backupTimer"), false);
  assertEquals((await run()).map((x) => x.outcome), ["skipped", "skipped"]);
});

test("taking backup.schedule out disables the timer and removes its units; putting it back installs them", async () => {
  const r = host();
  const install = (ctx = ctxFor(r), dryRun = false) =>
    runSteps(backupTimerInstallSteps(ctx), { dryRun, log: new MemoryLogger() });
  await install();
  r.calls = [];
  const plan = await install(byHand(r), true);
  assertEquals(plan.map((x) => [x.name, x.outcome, x.reason]), [
    [OFF, "would-apply", `${TIMER_PATH} is there, but the config has no backup.schedule`],
    ["backup directory", "skipped", undefined],
  ]);
  assertEquals([changes(r), r.files.has(TIMER_PATH), r.enabled], [[], true, true]);

  await install(byHand(r));
  assertEquals(changes(r), [`systemctl disable --now ${BACKUP_TIMER}`, "systemctl daemon-reload"]);
  assertEquals([r.enabled, r.active], [false, false]);
  assertEquals([r.files.has(SERVICE_PATH), r.files.has(TIMER_PATH)], [false, false]);
  assertEquals(await byHand(r).state.has("backupTimer"), false);
  assertEquals((await install(byHand(r))).map((x) => x.outcome), ["skipped", "skipped"]);

  await install();
  assertEquals([r.enabled, r.active], [true, true]);
  assertEquals(r.files.get(TIMER_PATH), backupTimer({ schedule: "*-*-* 02:30:00" }));
  assertEquals(await ctxFor(r).state.has("backupTimer"), true);
});

test("a run that died while it took the timer away is finished by the next one", async () => {
  const r = host();
  await runSteps(backupTimerInstallSteps(ctxFor(r)), { dryRun: false, log: new MemoryLogger() });
  const s = () => step(backupTimerInstallSteps(byHand(r)), OFF);
  // The timer file is gone, the service file is not.
  r.files.delete(TIMER_PATH);
  r.calls = [];
  assertEquals(await s().check(), {
    state: "needed",
    reason: `${SERVICE_PATH} is there, but the config has no backup.schedule`,
  });
  r.on("systemctl daemon-reload", { code: 1, stderr: "Connection timed out" });
  await assertRejects(() => s().apply(), Error, "Connection timed out");
  // Both files are gone, and systemd has not read that yet: the record says so.
  assertEquals(await s().check(), {
    state: "needed",
    reason: "the state file still names the backup timer, but the config has no backup.schedule",
  });
  r.on("systemctl daemon-reload");
  await s().apply();
  assertEquals(await s().check(), { state: "done" });
  // Without its file there is no timer to disable, and systemctl would refuse.
  assertEquals(changes(r), ["systemctl daemon-reload", "systemctl daemon-reload"]);
});

test("a timer that cannot be disabled keeps its files", async () => {
  const r = host();
  await runSteps(backupTimerInstallSteps(ctxFor(r)), { dryRun: false, log: new MemoryLogger() });
  r.on(`systemctl disable --now ${BACKUP_TIMER}`, { code: 1, stderr: "Access denied" });
  await assertRejects(
    () => step(backupTimerInstallSteps(byHand(r)), OFF).apply(),
    Error,
    "Access denied",
  );
  assertEquals([r.files.has(SERVICE_PATH), r.files.has(TIMER_PATH)], [true, true]);
});

test("without backup.schedule no unit names the config path, so any path will do", async () => {
  const ctx = byHand(host());
  ctx.configPath = "/etc/n8n ctl/config.yaml";
  assertEquals(await backupUnitsProblem(ctx), null);
  assertEquals((ctx.runner as FakeRunner).calls, []);
});
