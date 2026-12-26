import { test } from "node:test";
import { stringify } from "yaml";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "./helpers/assert.ts";
import { N8N_ENV_PATH } from "../../src/ctl/core/db-password.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import { LoggingRunner } from "../../src/ctl/core/logging-runner.ts";
import type { FetchOptions, FetchResult, RunOptions, RunResult } from "../../src/ctl/core/runner.ts";
import { OPERATOR_SECRETS_PATH } from "../../src/ctl/core/secrets.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import { runSteps, StepError } from "../../src/ctl/core/step.ts";
import {
  N8N_BIN,
  N8N_KEY_PATH,
  N8N_PACKAGE_JSON,
  n8nInstallSteps,
  N8nNotReady,
  n8nPackageAction,
  waitForN8n,
} from "../../src/ctl/modules/n8n.ts";
import { envQuote, n8nEnv, n8nUnit } from "../../src/ctl/templates/n8n.ts";
import { ctxFor, exampleConfig, freshHost, noNginxConfig } from "./helpers/helpers.ts";

const DB_PW = "d".repeat(64);
const SMTP_PW = 'sm"tp $ecret';
const PKG = "/usr/lib/node_modules/n8n/package.json";
const BIN = "/usr/bin/n8n";
const UNIT_PATH = "/etc/systemd/system/n8n.service";
const READY = "http://127.0.0.1:5678/healthz/readiness";
const FAST = { readyTimeoutMs: 30, readyIntervalMs: 1, npmRetryDelayMs: 0 };
const NPM_CACHE = "/var/tmp/n8c-npm.Xy12Ab";

/**
 * A fresh host after the earlier install steps: Node.js with npm (prefix /usr),
 * the database password from the postgres step, the SMTP secret. It plays the
 * effect of the commands n8n's steps run (users, npm, systemctl).
 */
class Host extends FakeRunner {
  group = false;
  user: string | null = null;
  npm = true;
  activeState = "inactive";
  subState = "dead";
  enabled = false;
  nRestarts = 0;
  /** What `npm install` installs; null makes it fail. */
  npmInstalls: string | null = "2.49.9";
  /** Whether n8n answers ready once started. */
  becomesReady = true;
  /** What a `systemctl daemon-reload` exits with. */
  reloadCode = 0;
  /** The unit file systemd has read; another one on disk needs a daemon-reload. */
  loadedUnit: string | undefined = undefined;
  /** After the start, n8n answers 503 this many times before it is ready. */
  warmingUp = 0;

  override fetch(url: string, opts?: FetchOptions): Promise<FetchResult> {
    if (url === READY && this.warmingUp > 0) {
      if (--this.warmingUp === 0) this.responses.set(READY, { status: 200, body: "{}" });
      return Promise.resolve({ status: 503, body: "" });
    }
    return super.fetch(url, opts);
  }

  constructor() {
    super();
    const base = freshHost();
    for (const [k, v] of base.files) this.files.set(k, v);
    for (const [k, v] of base.fileOptions) this.fileOptions.set(k, v);
    this.files.set(OPERATOR_SECRETS_PATH, `smtpPassword: '${SMTP_PW}'\n`);
    this.dirs.set("/etc/n8n", { mode: 0o750, owner: "root:root" });
    this.files.set(N8N_ENV_PATH, `DB_POSTGRESDB_PASSWORD=${DB_PW}\n`);
    this.fileOptions.set(N8N_ENV_PATH, { mode: 0o600, owner: "root:root" });
    this.on(/^mktemp -d \/var\/tmp\/n8c-npm\.XXXXXX$/, { stdout: `${NPM_CACHE}\n` });
  }

  override run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const ok = (stdout = ""): Promise<RunResult> => {
      super.run(cmd, args, opts); // records the call
      return Promise.resolve({ code: 0, stdout, stderr: "" });
    };
    const line = [cmd, ...args].join(" ");
    if (line === "getent group n8n") {
      if (this.group) return ok("n8n:x:998:\n");
      super.run(cmd, args, opts);
      return Promise.resolve({ code: 2, stdout: "", stderr: "" });
    }
    if (line === "getent passwd n8n") {
      if (this.user !== null) return ok(`${this.user}\n`);
      super.run(cmd, args, opts);
      return Promise.resolve({ code: 2, stdout: "", stderr: "" });
    }
    if (cmd === "groupadd") {
      this.group = true;
      return ok();
    }
    if (cmd === "useradd") {
      this.user = "n8n:x:998:998::/var/lib/n8n:/usr/sbin/nologin";
      return ok();
    }
    if (cmd === "npm" && !this.npm) return super.run("npm-missing", [], opts);
    if (line === "npm prefix -g") return ok("/usr\n");
    if (cmd === "sh" && args.includes("install")) {
      this.files.set(`${NPM_CACHE}/_cacache/index`, "cache");
      if (this.npmInstalls === null) {
        super.run(cmd, args, opts);
        return Promise.resolve({ code: 1, stdout: "", stderr: "npm ERR! network" });
      }
      this.files.set(PKG, JSON.stringify({ name: "n8n", version: this.npmInstalls }));
      this.files.set("/usr/lib/node_modules/n8n/bin/n8n", "#!/usr/bin/env node\n");
      this.files.set(BIN, "link");
      return ok();
    }
    if (line === "systemctl enable --now n8n.service") {
      this.enabled = true;
      this.activeState = "active";
      this.subState = "running";
      if (this.becomesReady) this.warmingUp = 2;
      return ok();
    }
    if (line.startsWith("systemctl show n8n ")) {
      return ok(
        `LoadState=${this.files.has(UNIT_PATH) ? "loaded" : "not-found"}\n` +
          `ActiveState=${this.activeState}\nSubState=${this.subState}\n` +
          `UnitFileState=${this.enabled ? "enabled" : ""}\nNRestarts=${this.nRestarts}\n`,
      );
    }
    if (line === "systemctl show n8n.service --property=NeedDaemonReload") {
      const stale = this.files.get(UNIT_PATH) !== this.loadedUnit;
      return ok(`NeedDaemonReload=${stale ? "yes" : "no"}\n`);
    }
    if (line === "systemctl daemon-reload") {
      if (this.reloadCode === 0) this.loadedUnit = this.files.get(UNIT_PATH);
      super.run(cmd, args, opts);
      return Promise.resolve({ code: this.reloadCode, stdout: "", stderr: "" });
    }
    if (line === "systemctl restart n8n.service") return ok();
    if (cmd === "chown" || cmd === "chmod") {
      const [value, path] = args;
      const before = this.fileOptions.get(path) ?? {};
      this.fileOptions.set(
        path,
        cmd === "chown" ? { ...before, owner: value } : { ...before, mode: parseInt(value, 8) },
      );
      return ok();
    }
    return super.run(cmd, args, opts);
  }

  /** A host where everything has been installed already. */
  static installed(): Promise<Host> {
    const h = new Host();
    return runSteps(n8nInstallSteps(ctxFor(h), FAST), { dryRun: false, log: new MemoryLogger() })
      .then(() => {
        h.calls = [];
        return h;
      });
  }
}

const STEP_NAMES = [
  "n8n user",
  "n8n folders",
  "n8n package",
  "n8n encryption key",
  "n8n env file",
  "n8n unit",
  "n8n service",
  "n8n readiness",
];

const MUTATING = /^(groupadd|useradd|sh |chown|chmod|systemctl (enable|restart|daemon-reload))/;

test("fresh host: all steps apply in order, with the expected commands", async () => {
  const h = new Host();
  const ctx = ctxFor(h);
  const reports = await runSteps(n8nInstallSteps(ctx, FAST), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(reports.map((r) => r.name), STEP_NAMES);
  assert(reports.every((r) => r.outcome === "applied"));
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), [
    "groupadd --system n8n",
    "useradd --system --gid n8n --home-dir /var/lib/n8n --no-create-home --shell /usr/sbin/nologin n8n",
    'sh -c umask 022 && exec "$@" sh npm install -g n8n@2.49.9',
    "systemctl daemon-reload",
    "systemctl enable --now n8n.service",
  ]);
  const npm = h.calls.find((c) => c.cmd === "sh")!;
  assertEquals(npm.opts.env?.HOME, "/root");
  assert(npm.opts.timeoutMs! >= 10 * 60_000);

  assertEquals(h.dirs.get("/etc/n8n"), { mode: 0o750, owner: "root:n8n" });
  assertEquals(h.dirs.get("/var/lib/n8n"), { mode: 0o750, owner: "n8n:n8n" });
  // Root-only: systemd reads the env file as root; n8n gets the values from its environment.
  assertEquals(h.fileOptions.get(N8N_KEY_PATH), { mode: 0o600, owner: "root:root" });
  assertEquals(h.fileOptions.get(N8N_ENV_PATH), { mode: 0o600, owner: "root:root" });
  const key = h.files.get(N8N_KEY_PATH)!.trim();
  assert(/^[0-9a-f]{64}$/.test(key));
  assertEquals(
    h.files.get(N8N_ENV_PATH),
    n8nEnv(ctx.cfg, { dbPassword: DB_PW, encryptionKey: key, smtpPassword: SMTP_PW }),
  );
  assertEquals(h.files.get(UNIT_PATH), n8nUnit(ctx.cfg, BIN));
  assertEquals(JSON.parse(h.files.get(STATE_PATH)!).components.n8n, {
    installedAt: "2026-12-13T03:00:00.000Z",
  });
});

test("second run: every step is done and nothing changes", async () => {
  const h = await Host.installed();
  const before = new Map(h.files);
  const reports = await runSteps(n8nInstallSteps(ctxFor(h), FAST), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assert(reports.every((r) => r.outcome === "skipped"));
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), []);
  assertEquals(h.files, before);
});

test("dry run on a host without node or the DB password changes nothing and does not fail", async () => {
  const h = new Host();
  h.npm = false;
  h.files.delete(N8N_ENV_PATH);
  const before = new Map(h.files);
  const log = new MemoryLogger();
  const reports = await runSteps(n8nInstallSteps(ctxFor(h), FAST), { dryRun: true, log });
  assert(reports.every((r) => r.outcome === "would-apply"));
  assertEquals(h.files, before);
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), []);
  assertStringIncludes(log.lines.join("\n"), "npm not found yet");
  assertStringIncludes(log.lines.join("\n"), "the postgres step makes it");
});

test("package step fails clearly when npm is missing", async () => {
  const h = new Host();
  h.npm = false;
  const step = n8nInstallSteps(ctxFor(h), FAST)[2];
  await assertRejects(() => step.apply(), Error, "npm not found");
});

test("an npm global prefix other than /usr is refused: status and preflight look under /usr", async () => {
  const h = new Host();
  const run = h.run.bind(h);
  h.run = (cmd, args, o) =>
    cmd === "npm" && args.join(" ") === "prefix -g"
      ? Promise.resolve({ code: 0, stdout: "/usr/local\n", stderr: "" })
      : run(cmd, args, o);
  const steps = n8nInstallSteps(ctxFor(h), FAST);
  for (const i of [2, 5]) {
    await assertRejects(
      () => steps[i].check(),
      Error,
      "npm's global prefix is /usr/local, but n8c expects /usr",
    );
  }
  await assertRejects(() => steps[2].apply(), Error, "npm's global prefix is /usr/local");
  assertEquals(h.calls.filter((c) => c.cmd === "sh"), []);
});

test("the package path status and preflight read is the one npm installs to", () => {
  assertEquals(N8N_PACKAGE_JSON, PKG);
  assertEquals(N8N_BIN, BIN);
});

test("a different installed n8n version is refused and points to upgrade", async () => {
  const h = await Host.installed();
  h.files.set(PKG, JSON.stringify({ version: "2.40.0" }));
  const err = await assertRejects(
    () => runSteps(n8nInstallSteps(ctxFor(h), FAST), { dryRun: true, log: new MemoryLogger() }),
    StepError,
  );
  assertStringIncludes(err.message, "n8n package");
  assertStringIncludes(err.message, "2.40.0 is installed");
  assertStringIncludes(err.message, "n8c ctl upgrade");
  const step = n8nInstallSteps(ctxFor(h), FAST)[2];
  await assertRejects(() => step.apply(), Error, "n8c ctl upgrade");
  assertEquals(h.calls.filter((c) => c.cmd === "sh"), []);
});

test("package at the pinned version but not recorded: records without reinstalling", async () => {
  const h = await Host.installed();
  h.files.delete(STATE_PATH);
  const step = n8nInstallSteps(ctxFor(h), FAST)[2];
  assertEquals((await step.check()).state, "needed");
  await step.apply();
  assertEquals(h.calls.filter((c) => c.cmd === "sh"), []);
  assertEquals((await step.check()).state, "done");
});

test("npm install uses a temporary cache that is removed afterwards, also on failure", async () => {
  for (const installs of ["2.49.9", null]) {
    const h = new Host();
    h.npmInstalls = installs;
    const step = n8nInstallSteps(ctxFor(h), { ...FAST, npmAttempts: 2 })[2];
    await step.apply().catch(() => {});
    const npm = h.calls.filter((c) => c.cmd === "sh");
    assert(npm.length > 0);
    for (const c of npm) assertEquals(c.opts.env?.npm_config_cache, NPM_CACHE);
    // n8n's download cache is over 1 GB; it must not stay in /root/.npm or anywhere else.
    assertEquals([...h.files.keys()].filter((k) => k.startsWith(NPM_CACHE)), []);
    assertEquals(h.dirs.has(NPM_CACHE), false);
  }
});

test("npm install is retried, then fails with the command and stderr", async () => {
  const h = new Host();
  h.npmInstalls = null;
  const step = n8nInstallSteps(ctxFor(h), { ...FAST, npmAttempts: 2 })[2];
  const err = await assertRejects(() => step.apply(), Error, "npm ERR! network");
  assertStringIncludes(err.message, "npm install -g n8n@2.49.9");
  assertEquals(h.calls.filter((c) => c.cmd === "sh").length, 2);
  // npm may leave a partial package behind; the next run must not take it for a foreign n8n.
  assert(await ctxFor(h).state.has("n8n"));
});

test("npm installing another version than asked is an error", async () => {
  const h = new Host();
  h.npmInstalls = "2.50.0";
  const step = n8nInstallSteps(ctxFor(h), FAST)[2];
  await assertRejects(() => step.apply(), Error, "npm installed n8n 2.50.0, expected 2.49.9");
});

test("user step: done when both exist; refuses a user n8n with another home", async () => {
  const h = new Host();
  h.group = true;
  h.user = "n8n:x:998:998::/var/lib/n8n:/usr/sbin/nologin";
  const step = n8nInstallSteps(ctxFor(h), FAST)[0];
  assertEquals(await step.check(), { state: "done" });
  h.user = "n8n:x:998:998::/home/n8n:/bin/bash";
  await assertRejects(() => step.check(), Error, "home /home/n8n");
});

test("folders step: needed when an owner or mode is wrong", async () => {
  const h = await Host.installed();
  const step = n8nInstallSteps(ctxFor(h), FAST)[1];
  assertEquals(await step.check(), { state: "done" });
  h.dirs.set("/var/lib/n8n", { mode: 0o755, owner: "n8n:n8n" });
  assertEquals((await step.check()).state, "needed");
  await step.apply();
  assertEquals(await step.check(), { state: "done" });
});

test("an existing encryption key is never rewritten; a wrong mode is fixed", async () => {
  const h = await Host.installed();
  h.files.set(N8N_KEY_PATH, "old-key\n");
  h.fileOptions.set(N8N_KEY_PATH, { mode: 0o644, owner: "root:root" });
  const step = n8nInstallSteps(ctxFor(h), FAST)[3];
  assertEquals((await step.check()).state, "needed");
  await step.apply();
  assertEquals(h.files.get(N8N_KEY_PATH), "old-key\n");
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), [
    `chown root:root ${N8N_KEY_PATH}`,
    `chmod 600 ${N8N_KEY_PATH}`,
  ]);
});

test("a unit file that was written but never loaded is loaded by the next run", async () => {
  const h = await Host.installed();
  const cfg = exampleConfig();
  cfg.n8n.memoryMax = "6G";
  const run = (log = new MemoryLogger()) =>
    runSteps(n8nInstallSteps(ctxFor(h, log, cfg), FAST), { dryRun: false, log });
  h.reloadCode = 1; // the run dies right after the write
  await assertRejects(() => run(), StepError, "daemon-reload exited 1");
  assert(h.files.get(UNIT_PATH)!.includes("MemoryMax=6G"));
  h.reloadCode = 0;
  h.calls = [];
  const log = new MemoryLogger();
  await run(log);
  assert(
    log.lines.includes(`apply n8n unit: systemd has not read the current ${UNIT_PATH}`),
    log.lines.join("\n"),
  );
  assertEquals(h.calls.map((c) => c.line).filter((l) => /^systemctl (daemon|restart)/.test(l)), [
    "systemctl daemon-reload",
    "systemctl restart n8n.service",
  ]);
  h.calls = [];
  await run();
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), []);
});

test("a lost encryption key file comes back from the env file, never as a new key", async () => {
  const h = await Host.installed();
  const key = h.files.get(N8N_KEY_PATH)!;
  const env = h.files.get(N8N_ENV_PATH);
  await h.remove(N8N_KEY_PATH);
  const steps = n8nInstallSteps(ctxFor(h), FAST);
  assertEquals(await steps[3].check(), {
    state: "needed",
    reason: `put ${N8N_KEY_PATH} back from ${N8N_ENV_PATH}`,
  });
  const log = new MemoryLogger();
  await runSteps(steps, { dryRun: false, log });
  assertEquals(h.files.get(N8N_KEY_PATH), key);
  assertEquals(h.fileOptions.get(N8N_KEY_PATH), { mode: 0o600, owner: "root:root" });
  assertEquals(h.files.get(N8N_ENV_PATH), env);
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), []);
  assert(!log.lines.join("\n").includes(key.trim()));
});

test("an env file and key left root:n8n 640 by n8nctl 0.1 become root:root 600 without a restart", async () => {
  const h = await Host.installed();
  h.fileOptions.set(N8N_KEY_PATH, { mode: 0o640, owner: "root:n8n" });
  h.fileOptions.set(N8N_ENV_PATH, { mode: 0o640, owner: "root:n8n" });
  const content = h.files.get(N8N_ENV_PATH);
  const steps = n8nInstallSteps(ctxFor(h), FAST);
  assertEquals(await steps[3].check(), {
    state: "needed",
    reason: `set ${N8N_KEY_PATH} to root:root 600`,
  });
  assertEquals(await steps[4].check(), {
    state: "needed",
    reason: `set ${N8N_ENV_PATH} to root:root 600`,
  });
  const reports = await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => x.name), [
    "n8n encryption key",
    "n8n env file",
  ]);
  assertEquals(h.fileOptions.get(N8N_ENV_PATH), { mode: 0o600, owner: "root:root" });
  assertEquals(h.files.get(N8N_ENV_PATH), content);
  assertEquals(h.calls.filter((c) => c.line.startsWith("systemctl restart")), []);
});

test("a config change rewrites the env file and restarts the running n8n", async () => {
  const h = await Host.installed();
  const ctx = ctxFor(h);
  ctx.cfg.n8n.domain = "flows.example.org";
  const steps = n8nInstallSteps(ctx, FAST);
  assertEquals(await steps[4].check(), {
    state: "needed",
    reason: `write ${N8N_ENV_PATH}`,
  });
  const reports = await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => x.name), [
    "n8n env file",
    "n8n service",
  ]);
  assertStringIncludes(h.files.get(N8N_ENV_PATH)!, "N8N_HOST=flows.example.org\n");
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), [
    "systemctl restart n8n.service",
  ]);
  assertEquals(await steps[4].check(), { state: "done" });
  assertEquals(await steps[6].check(), { state: "done" });
});

test("n8n before 2.30.0 that 0.8.0 gave N8N_WEBHOOK_URL gets WEBHOOK_URL and one restart", async () => {
  const cfg = exampleConfig();
  cfg.n8n.version = "2.22.5";
  const h = new Host();
  h.npmInstalls = "2.22.5";
  const run = () => runSteps(n8nInstallSteps(ctxFor(h, new MemoryLogger(), cfg), FAST), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  await run();
  const env = h.files.get(N8N_ENV_PATH)!;
  assertStringIncludes(env, "\nWEBHOOK_URL=https://n8n.example.com/\n");
  // What 0.8.0 wrote for every n8n, which n8n before 2.30.0 does not read.
  h.files.set(N8N_ENV_PATH, env.replace("\nWEBHOOK_URL=", "\nN8N_WEBHOOK_URL="));
  h.calls = [];
  const steps = n8nInstallSteps(ctxFor(h, new MemoryLogger(), cfg), FAST);
  assertEquals(await steps[4].check(), { state: "needed", reason: `write ${N8N_ENV_PATH}` });
  const reports = await run();
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => x.name), [
    "n8n env file",
    "n8n service",
  ]);
  assertEquals(h.files.get(N8N_ENV_PATH), env);
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), [
    "systemctl restart n8n.service",
  ]);
  h.calls = [];
  await run();
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), []);
});

test("a run that dies between an env change and the restart leaves the restart owed", async () => {
  const h = await Host.installed();
  const ctx = ctxFor(h);
  ctx.cfg.n8n.domain = "flows.example.org";
  // The first run writes the env file, then dies before the service step.
  await n8nInstallSteps(ctx, FAST)[4].apply();
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), []);

  const steps = n8nInstallSteps(ctx, FAST);
  assertEquals(await steps[4].check(), { state: "done" });
  assertEquals(await steps[6].check(), {
    state: "needed",
    reason: "restart n8n: its env file or unit changed",
  });
  await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), [
    "systemctl restart n8n.service",
  ]);
  h.calls = [];
  const again = await runSteps(n8nInstallSteps(ctx, FAST), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(again.filter((x) => x.outcome === "applied"), []);
});

test("env file: apply without the DB password fails and names the postgres step", async () => {
  const h = new Host();
  h.files.delete(N8N_ENV_PATH);
  const step = n8nInstallSteps(ctxFor(h), FAST)[4];
  await assertRejects(() => step.apply(), Error, "the postgres step makes it");
});

test("a changed unit is rewritten and a running n8n restarted", async () => {
  const h = await Host.installed();
  const ctx = ctxFor(h);
  ctx.cfg.n8n.memoryMax = "3G";
  const steps = n8nInstallSteps(ctx, FAST);
  assertEquals((await steps[5].check()).state, "needed");
  await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertStringIncludes(h.files.get(UNIT_PATH)!, "MemoryMax=3G\n");
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), [
    "systemctl daemon-reload",
    "systemctl restart n8n.service",
  ]);
});

test("a changed env file of a stopped n8n starts it, without a restart", async () => {
  const h = await Host.installed();
  h.activeState = "inactive";
  const ctx = ctxFor(h);
  ctx.cfg.n8n.domain = "flows.example.org";
  await runSteps(n8nInstallSteps(ctx, FAST), { dryRun: false, log: new MemoryLogger() });
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), [
    "systemctl enable --now n8n.service",
  ]);
});

test("service step: needed when disabled or stopped", async () => {
  const h = await Host.installed();
  const step = n8nInstallSteps(ctxFor(h), FAST)[6];
  assertEquals(await step.check(), { state: "done" });
  h.activeState = "inactive";
  assertEquals((await step.check()).state, "needed");
});

test("readiness: a timeout while the unit is active says still starting", async () => {
  const h = await Host.installed();
  h.responses.delete(READY);
  const step = n8nInstallSteps(ctxFor(h), FAST)[7];
  assertEquals((await step.check()).state, "needed");
  const err = await assertRejects(() => step.apply(), Error, "still starting");
  assertStringIncludes(err.message, "migrations");
});

test("readiness: a failed unit and a restart loop are reported as such", async () => {
  const h = await Host.installed();
  h.responses.delete(READY);
  h.activeState = "failed";
  const step = n8nInstallSteps(ctxFor(h), { ...FAST, readyTimeoutMs: 60_000 })[7];
  await assertRejects(() => step.apply(), Error, "n8n.service failed");

  h.activeState = "activating";
  h.subState = "auto-restart";
  h.nRestarts = 4;
  const loop = n8nInstallSteps(ctxFor(h), FAST)[7];
  await assertRejects(() => loop.apply(), Error, "keeps restarting (4 restarts)");
});

test("readiness: done as soon as n8n answers", async () => {
  const h = await Host.installed();
  const step = n8nInstallSteps(ctxFor(h), FAST)[7];
  assertEquals(await step.check(), { state: "done" });
  await step.apply();
});

test("no secret appears in a command line, a log file line or a step message", async () => {
  const h = new Host();
  const sink: string[] = [];
  const log = new MemoryLogger();
  const ctx = { ...ctxFor(h, log), runner: new LoggingRunner(h, (l) => sink.push(l)) };
  await runSteps(n8nInstallSteps(ctx, FAST), { dryRun: false, log });
  // Reach the failure messages too.
  h.files.set(PKG, JSON.stringify({ version: "2.40.0" }));
  await runSteps(n8nInstallSteps(ctx, FAST), { dryRun: true, log }).catch((e) =>
    log.error(String(e))
  );
  const key = h.files.get(N8N_KEY_PATH)!.trim();
  const text = [
    ...h.calls.map((c) => `${c.line} ${JSON.stringify(c.opts.env ?? {})}`),
    ...sink,
    ...log.lines,
  ].join("\n");
  for (const secret of [DB_PW, key, SMTP_PW, "tp $ecret"]) {
    assertEquals(text.includes(secret), false, "a secret leaked");
  }
  assert(sink.length > 0 && log.lines.length > 0);
});

test("env template: exact text for the example config", () => {
  const cfg = exampleConfig();
  assertEquals(
    n8nEnv(cfg, { dbPassword: "dbpw", encryptionKey: "key", smtpPassword: 'p"a\\s$s`' }),
    `# Managed by n8c ctl; changes here are overwritten by \`n8c ctl install\`.
NODE_ENV=production
N8N_USER_FOLDER=/var/lib/n8n
N8N_ENCRYPTION_KEY=key

DB_TYPE=postgresdb
DB_POSTGRESDB_HOST=127.0.0.1
DB_POSTGRESDB_PORT=5432
DB_POSTGRESDB_DATABASE=n8n
DB_POSTGRESDB_USER=n8n_user
DB_POSTGRESDB_PASSWORD=dbpw

N8N_HOST=n8n.example.com
N8N_LISTEN_ADDRESS=127.0.0.1
N8N_PORT=5678
N8N_PROTOCOL=https
N8N_EDITOR_BASE_URL=https://n8n.example.com/
N8N_WEBHOOK_URL=https://n8n.example.com/
N8N_PROXY_HOPS=1
N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true
N8N_BLOCK_ENV_ACCESS_IN_NODE=true

N8N_EMAIL_MODE=smtp
N8N_SMTP_HOST="smtp.example.com"
N8N_SMTP_PORT=587
N8N_SMTP_USER="mailer@example.com"
N8N_SMTP_PASS="p\\"a\\\\s\\$s\\\`"
N8N_SMTP_SENDER="n8n@example.com"
N8N_SMTP_SSL=false
`,
  );
  delete cfg.n8n.smtp;
  const noSmtp = n8nEnv(cfg, { dbPassword: "dbpw", encryptionKey: "key" });
  assert(noSmtp.endsWith("N8N_BLOCK_ENV_ACCESS_IN_NODE=true\n"));
  assertEquals(noSmtp.includes("SMTP"), false);
});

test("env template sets no variable n8n 2.49 reports as deprecated", () => {
  // From n8n 2.49.9's dist/deprecation/deprecation.service.js: variables whose mere presence
  // makes n8n log a deprecation at start (found by the e2e:install run).
  const deprecated = [
    "N8N_RUNNERS_ENABLED",
    "WEBHOOK_URL",
    "N8N_CONFIG_FILES",
    "EXECUTIONS_PROCESS",
  ];
  const env = n8nEnv(exampleConfig(), { dbPassword: "d", encryptionKey: "k", smtpPassword: "x" });
  const names = env.split("\n").map((l) => l.split("=")[0]);
  for (const name of deprecated) assertEquals(names.includes(name), false, name);
});

test("env template: the DB password reads back with readDbPassword's rule", () => {
  const env = n8nEnv(exampleConfig(), {
    dbPassword: "abc123",
    encryptionKey: "k",
    smtpPassword: "x",
  });
  assert(env.split("\n").includes("DB_POSTGRESDB_PASSWORD=abc123"));
});

test("envQuote escapes what systemd unescapes inside double quotes", () => {
  assertEquals(envQuote("plain"), '"plain"');
  assertEquals(envQuote('a"b\\c$d`e'), '"a\\"b\\\\c\\$d\\`e"');
});

test("unit template: exact text for the example config", () => {
  assertEquals(
    n8nUnit(exampleConfig(), "/usr/bin/n8n"),
    `[Unit]
Description=n8n workflow automation
Documentation=https://docs.n8n.io/
After=network-online.target postgresql.service
Wants=network-online.target postgresql.service

[Service]
Type=simple
User=n8n
Group=n8n
EnvironmentFile=/etc/n8n/n8n.env
WorkingDirectory=/var/lib/n8n
ExecStart=/usr/bin/n8n start
Restart=on-failure
RestartSec=5
TimeoutStopSec=60
MemoryHigh=2G
MemoryMax=2500M
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
`,
  );
});

test("env template: N8N_LISTEN_ADDRESS is n8n.listenAddress; the URLs stay https on the domain", () => {
  const env = n8nEnv(noNginxConfig(), { dbPassword: "d", encryptionKey: "k", smtpPassword: "x" });
  assertStringIncludes(env, "\nN8N_LISTEN_ADDRESS=10.0.0.20\n");
  assertStringIncludes(env, "\nN8N_PROTOCOL=https\n");
  assertStringIncludes(env, "\nN8N_HOST=n8n.example.com\n");
  assertStringIncludes(env, "\nN8N_EDITOR_BASE_URL=https://n8n.example.com/\n");
  assertStringIncludes(env, "\nN8N_WEBHOOK_URL=https://n8n.example.com/\n");
  assertStringIncludes(env, "\nN8N_PROXY_HOPS=1\n");
  assertEquals(env.match(/N8N_LISTEN_ADDRESS=/g)?.length, 1);
});

test("a changed listenAddress rewrites the env file, restarts n8n and waits for it there", async () => {
  const h = await Host.installed();
  const ctx = ctxFor(h, new MemoryLogger(), noNginxConfig());
  h.responses.set("http://10.0.0.20:5678/healthz/readiness", { status: 200, body: "{}" });
  const steps = n8nInstallSteps(ctx, FAST);
  assertEquals(await steps[4].check(), { state: "needed", reason: `write ${N8N_ENV_PATH}` });
  const reports = await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => x.name), [
    "n8n env file",
    "n8n service",
  ]);
  assertStringIncludes(h.files.get(N8N_ENV_PATH)!, "N8N_LISTEN_ADDRESS=10.0.0.20\n");
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), [
    "systemctl restart n8n.service",
  ]);
  // Readiness asks n8n where it listens now, not on 127.0.0.1.
  h.responses.delete(READY);
  assertEquals(await steps[7].check(), { state: "done" });
  h.responses.delete("http://10.0.0.20:5678/healthz/readiness");
  assertEquals(await steps[7].check(), {
    state: "needed",
    reason: "wait for n8n on 10.0.0.20:5678 (no answer)",
  });
});

test("waitForN8n names each way it ends without a ready n8n", async () => {
  const h = await Host.installed();
  h.responses.delete(READY);
  const wait = (maxRestarts?: number, readyTimeoutMs = 30) =>
    assertRejects(
      () => waitForN8n(ctxFor(h), { readyTimeoutMs, readyIntervalMs: 1, maxRestarts }),
      N8nNotReady,
    );

  h.activeState = "failed";
  assertEquals((await wait()).kind, "failed");
  h.activeState = "inactive";
  assertEquals((await wait()).kind, "stopped");

  // Three restarts end the wait long before the timeout.
  h.activeState = "activating";
  h.subState = "auto-restart";
  h.nRestarts = 3;
  const started = Date.now();
  const restarting = await wait(undefined, 60_000);
  assertEquals(restarting.kind, "restarting");
  assertStringIncludes(restarting.message, "keeps restarting (3 restarts) without becoming ready");
  assert(Date.now() - started < 5000);

  h.activeState = "active";
  h.subState = "running";
  h.nRestarts = 0;
  const slow = await wait();
  assertEquals(slow.kind, "timeout");
  assertStringIncludes(slow.message, "n8n is still starting");
});

test("n8nPackageAction installs the version and names how to put the old one back", async () => {
  const h = await Host.installed();
  h.npmInstalls = "2.50.16";
  const action = n8nPackageAction(ctxFor(h), "2.50.16", "2.49.9", { attempts: 1, retryDelayMs: 0 });
  assertEquals(action.name, "n8n: npm install -g n8n@2.50.16");
  assertEquals(action.undo, ["sh -c 'umask 022 && npm install -g n8n@2.49.9'"]);
  await action.run();
  assertEquals(JSON.parse(h.files.get(PKG)!).version, "2.50.16");
  assert(h.calls.some((c) => c.line.endsWith("npm install -g n8n@2.50.16")));
  assertEquals(n8nPackageAction(ctxFor(h), "2.50.16", null).undo, []);

  h.npmInstalls = "2.49.9"; // npm "succeeded" but left another version
  await assertRejects(
    () => n8nPackageAction(ctxFor(h), "2.50.16", "2.49.9", { attempts: 1, retryDelayMs: 0 }).run(),
    Error,
    "npm installed n8n 2.49.9, expected 2.50.16",
  );
});

test("an unreadable or broken package.json stops the package step instead of reinstalling", async () => {
  const h = await Host.installed();
  const step = n8nInstallSteps(ctxFor(h), FAST)[2];
  for (const text of ["{", JSON.stringify({ name: "n8n", version: 3 })]) {
    h.files.set(PKG, text);
    await assertRejects(() => step.check(), Error, `${PKG} has no version`);
    await assertRejects(() => step.apply(), Error, `${PKG} has no version`);
  }
  h.files.set(PKG, JSON.stringify({ version: "2.49.9" }));
  h.denied.add(PKG);
  await assertRejects(() => step.check(), PermissionDeniedError, "permission denied");
  assertEquals(h.calls.filter((c) => c.cmd === "sh"), []);
});

test("a failing npm prefix -g is reported with npm's message", async () => {
  const h = new Host();
  const run = h.run.bind(h);
  h.run = (cmd, args, o) =>
    cmd === "npm"
      ? Promise.resolve({ code: 1, stdout: "", stderr: "npm ERR! config broken" })
      : run(cmd, args, o);
  const step = n8nInstallSteps(ctxFor(h), FAST)[2];
  await assertRejects(() => step.check(), Error, "npm prefix -g exited 1: npm ERR! config broken");
});

test("user step: a user n8n without its group gets only the group", async () => {
  const h = new Host();
  h.user = "n8n:x:998:998::/var/lib/n8n:/usr/sbin/nologin";
  const step = n8nInstallSteps(ctxFor(h), FAST)[0];
  assertEquals(await step.check(), { state: "needed", reason: "create system group n8n" });
  await step.apply();
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), [
    "groupadd --system n8n",
  ]);
  assertEquals(await step.check(), { state: "done" });
});

test("npm install refuses an odd mktemp path for its cache and runs nothing", async () => {
  const h = new Host();
  h.on(/^mktemp -d /, { stdout: "/tmp/elsewhere\n" });
  const step = n8nInstallSteps(ctxFor(h), FAST)[2];
  await assertRejects(() => step.apply(), Error, "mktemp gave an odd path: /tmp/elsewhere");
  assertEquals(h.calls.filter((c) => c.cmd === "sh"), []);
});

test("npm install that leaves no package or no n8n binary is an error", async () => {
  const h = new Host();
  const run = h.run.bind(h);
  h.run = async (cmd, args, o) => {
    const res = await run(cmd, args, o);
    if (cmd === "sh") h.files.delete(PKG);
    return res;
  };
  const step = n8nInstallSteps(ctxFor(h), FAST)[2];
  await assertRejects(() => step.apply(), Error, "npm installed n8n nothing, expected 2.49.9");

  const noBin = new Host();
  const runNoBin = noBin.run.bind(noBin);
  noBin.run = async (cmd, args, o) => {
    const res = await runNoBin(cmd, args, o);
    if (cmd === "sh") noBin.files.delete(BIN);
    return res;
  };
  await assertRejects(
    () => n8nInstallSteps(ctxFor(noBin), FAST)[2].apply(),
    Error,
    `n8n installed but ${BIN} is missing`,
  );
  // The npm cache goes either way.
  assertEquals([...noBin.files.keys()].filter((k) => k.startsWith(NPM_CACHE)), []);
});

test("env file: n8n.smtp without an smtpPassword in the operator secrets is needed, and refused", async () => {
  const h = await Host.installed();
  h.files.delete(OPERATOR_SECRETS_PATH);
  const step = n8nInstallSteps(ctxFor(h), FAST)[4];
  const why = `n8n.smtp is set but ${OPERATOR_SECRETS_PATH} has no smtpPassword`;
  assertEquals(await step.check(), { state: "needed", reason: `write ${N8N_ENV_PATH} (${why})` });
  const before = h.files.get(N8N_ENV_PATH);
  await assertRejects(() => step.apply(), Error, why);
  assertEquals(h.files.get(N8N_ENV_PATH), before);
});

test("unit step: apply refuses to write a unit whose n8n binary is missing", async () => {
  const h = new Host();
  const step = n8nInstallSteps(ctxFor(h), FAST)[5];
  await assertRejects(() => step.apply(), Error, `${BIN} is missing`);
  assertEquals(h.files.has(UNIT_PATH), false);
});

test("waitForN8n: a unit that restarted, but fewer times than allowed, times out as restarting", async () => {
  const h = await Host.installed();
  h.responses.delete(READY);
  const wait = () =>
    assertRejects(
      () => waitForN8n(ctxFor(h), { readyTimeoutMs: 20, readyIntervalMs: 1 }),
      N8nNotReady,
    );
  h.activeState = "activating";
  h.subState = "auto-restart";
  h.nRestarts = 1;
  const once = await wait();
  assertEquals(once.kind, "restarting");
  assertEquals(
    once.message,
    "n8n is not ready after 0 s and keeps restarting (1 restarts); see `journalctl -u n8n`",
  );
  // Restarted before, running again now: still a restart loop, not a slow first start.
  h.activeState = "active";
  h.subState = "running";
  h.nRestarts = 2;
  assertEquals((await wait()).kind, "restarting");
});

test("waitForN8n: a unit systemctl cannot show, or shows without NRestarts, is named as unknown", async () => {
  const h = await Host.installed();
  h.responses.delete(READY);
  const run = h.run.bind(h);
  let show: RunResult = { code: 1, stdout: "", stderr: "Failed to connect to bus" };
  h.run = (cmd, args, o) =>
    cmd === "systemctl" && args[0] === "show" ? Promise.resolve(show) : run(cmd, args, o);
  const opts = { readyTimeoutMs: 20, readyIntervalMs: 1 };
  const unknown = await assertRejects(() => waitForN8n(ctxFor(h), opts), N8nNotReady);
  assertEquals(unknown.kind, "timeout");
  assertStringIncludes(unknown.message, "the unit is unknown.");
  // The service step reads the same properties: nothing known means start it.
  assertEquals((await n8nInstallSteps(ctxFor(h), FAST)[6].check()).state, "needed");

  show = { code: 0, stdout: "ActiveState=activating\nSubState=auto-restart\n", stderr: "" };
  const loop = await assertRejects(() => waitForN8n(ctxFor(h), opts), N8nNotReady);
  assertEquals(loop.kind, "restarting");
  assertStringIncludes(loop.message, "keeps restarting (? restarts)");
});

test("user step: a failing getent is an error, not a missing user", async () => {
  const h = new Host();
  const run = h.run.bind(h);
  h.run = (cmd, args, o) =>
    [cmd, ...args].join(" ") === "getent passwd n8n"
      ? Promise.resolve({ code: 1, stdout: "", stderr: "getent: broken nsswitch" })
      : run(cmd, args, o);
  const step = n8nInstallSteps(ctxFor(h), FAST)[0];
  await assertRejects(() => step.check(), Error, "getent passwd n8n exited 1: getent: broken nsswitch");
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), []);
});

test("env file: needed while the encryption key is missing", async () => {
  const h = new Host();
  const step = n8nInstallSteps(ctxFor(h), FAST)[4];
  assertEquals(await step.check(), {
    state: "needed",
    reason: `write ${N8N_ENV_PATH} (${N8N_KEY_PATH} is missing)`,
  });
  await assertRejects(() => step.apply(), Error, `${N8N_KEY_PATH} is missing`);
});

test("the checks of a dry run ask npm for its prefix without npm writing a log file", async () => {
  // npm writes ~/.npm/_logs/<time>-debug-0.log on every run, `npm prefix -g` included.
  const r = new Host();
  const step = n8nInstallSteps(ctxFor(r), FAST).find((s) => s.name === "n8n package")!;
  await step.check();
  const prefix = r.calls.filter((c) => c.line === "npm prefix -g");
  assertEquals(prefix.map((c) => c.opts.env?.npm_config_logs_max), ["0"]);
});

const EXTRA_SECRET = 'MARKER-redis "pw" $x';
const EXTRA_HEADING = "# Extra settings: n8n.env of the config and n8nEnv of " +
  OPERATOR_SECRETS_PATH + ".";

const withSecrets = (h: Host, n8nEnv: Record<string, string>) =>
  h.files.set(OPERATOR_SECRETS_PATH, stringify({ smtpPassword: SMTP_PW, n8nEnv }));

test("env template: extra settings of config and secrets come last, sorted, all quoted", () => {
  const probe = { dbPassword: "d", encryptionKey: "k", smtpPassword: "s" };
  const plain = n8nEnv(exampleConfig(), probe);
  // Nothing extra: the file as before.
  const none = exampleConfig();
  none.n8n.env = {};
  assertEquals(n8nEnv(none, { ...probe, extra: {} }), plain);

  const cfg = exampleConfig();
  cfg.n8n.env = { TZ: "UTC", GENERIC_TIMEZONE: 'a "b" \\ `c` $d' };
  assertEquals(
    n8nEnv(cfg, probe),
    `${plain}\n${EXTRA_HEADING}\nGENERIC_TIMEZONE="a \\"b\\" \\\\ \\\`c\\\` \\$d"\nTZ="UTC"\n`,
  );
  assertEquals(
    n8nEnv(exampleConfig(), { ...probe, extra: { B_KEY: "x" } }),
    `${plain}\n${EXTRA_HEADING}\nB_KEY="x"\n`,
  );
  assertEquals(
    n8nEnv(cfg, { ...probe, extra: { N8N_A_KEY: "x" } }),
    `${plain}\n${EXTRA_HEADING}\nGENERIC_TIMEZONE="a \\"b\\" \\\\ \\\`c\\\` \\$d"\n` +
      `N8N_A_KEY="x"\nTZ="UTC"\n`,
  );
});

test("env step: a changed extra setting alone rewrites the file and owes the restart", async () => {
  const h = await Host.installed();
  const ctx = ctxFor(h);
  const content = h.files.get(N8N_ENV_PATH)!;
  ctx.cfg.n8n.env = { GENERIC_TIMEZONE: "Europe/Berlin" };
  await n8nInstallSteps(ctx, FAST)[4].apply();
  assertEquals(
    h.files.get(N8N_ENV_PATH),
    `${content}\n${EXTRA_HEADING}\nGENERIC_TIMEZONE="Europe/Berlin"\n`,
  );
  const steps = n8nInstallSteps(ctx, FAST);
  assertEquals(await steps[6].check(), {
    state: "needed",
    reason: "restart n8n: its env file or unit changed",
  });
  await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), [
    "systemctl restart n8n.service",
  ]);

  // A secret one changed alone does the same.
  withSecrets(h, { QUEUE_BULL_REDIS_PASSWORD: "one" });
  h.calls = [];
  await runSteps(n8nInstallSteps(ctx, FAST), { dryRun: false, log: new MemoryLogger() });
  assertStringIncludes(h.files.get(N8N_ENV_PATH)!, '\nQUEUE_BULL_REDIS_PASSWORD="one"\n');
  assertEquals(h.calls.map((c) => c.line).filter((l) => MUTATING.test(l)), [
    "systemctl restart n8n.service",
  ]);
});

test("env step: extra secrets reach the env file and no command, log or dry run", async () => {
  const h = new Host();
  withSecrets(h, { QUEUE_BULL_REDIS_PASSWORD: EXTRA_SECRET });
  const sink: string[] = [];
  const log = new MemoryLogger();
  const ctx = { ...ctxFor(h, log), runner: new LoggingRunner(h, (l) => sink.push(l)) };
  await runSteps(n8nInstallSteps(ctx, FAST), { dryRun: true, log });
  await runSteps(n8nInstallSteps(ctx, FAST), { dryRun: false, log });
  assertStringIncludes(
    h.files.get(N8N_ENV_PATH)!,
    `\nQUEUE_BULL_REDIS_PASSWORD=${envQuote(EXTRA_SECRET)}\n`,
  );
  withSecrets(h, { QUEUE_BULL_REDIS_PASSWORD: `${EXTRA_SECRET}2` });
  await runSteps(n8nInstallSteps(ctx, FAST), { dryRun: true, log });
  ctx.cfg.n8n.env = { QUEUE_BULL_REDIS_PASSWORD: "x" };
  await runSteps(n8nInstallSteps(ctx, FAST), { dryRun: true, log });
  const reasons = (await n8nInstallSteps(ctx, FAST)[4].check()) as { reason: string };
  await assertRejects(() => n8nInstallSteps(ctx, FAST)[4].apply(), Error, "set in both");
  const text = [...h.calls.map((c) => c.line), ...sink, ...log.lines, reasons.reason].join("\n");
  assert(!text.includes("MARKER"), "a secret leaked");
});

test("env step: a name in both n8n.env and n8nEnv is refused", async () => {
  const h = await Host.installed();
  withSecrets(h, { GENERIC_TIMEZONE: "UTC" });
  const ctx = ctxFor(h);
  ctx.cfg.n8n.env = { GENERIC_TIMEZONE: "UTC" };
  const step = n8nInstallSteps(ctx, FAST)[4];
  const why = `set in both n8n.env of the config and n8nEnv of ${OPERATOR_SECRETS_PATH}: ` +
    "GENERIC_TIMEZONE; keep each in one of the two";
  const before = h.files.get(N8N_ENV_PATH);
  assertEquals(await step.check(), { state: "needed", reason: `write ${N8N_ENV_PATH} (${why})` });
  await assertRejects(() => step.apply(), Error, why);
  assertEquals(h.files.get(N8N_ENV_PATH), before);
});

/** The text as 0.11.0 wrote it: n8c's name in the comments was n8nctl. */
const oldWords = (text: string) => text.replaceAll("/etc/n8c/", "/etc/n8nctl/").replaceAll(/^(#.*)n8c ctl(.*)$/gm, (l) => l.replaceAll("n8c ctl", "n8nctl"));

test("an env file of 0.11.0 gets the new name in its comments without a restart", async () => {
  const h = await Host.installed();
  const want = h.files.get(N8N_ENV_PATH)!;
  const old = oldWords(want);
  assertStringIncludes(old, "# Managed by n8nctl; changes here are overwritten by `n8nctl install`.\n");
  h.files.set(N8N_ENV_PATH, old);
  const steps = n8nInstallSteps(ctxFor(h), FAST);
  assertEquals(await steps[4].check(), {
    state: "needed",
    reason: `write ${N8N_ENV_PATH}: only n8c's name in its comments changes, so n8n is not restarted`,
    nameOnly: true,
  });
  const reports = await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => x.name), ["n8n env file"]);
  assertEquals(h.files.get(N8N_ENV_PATH), want);
  assert(!h.calls.some((c) => c.line.startsWith("systemctl restart")));
  // With another change in it the restart stays.
  h.files.set(N8N_ENV_PATH, old.replace("N8N_PORT=5678", "N8N_PORT=5679"));
  await runSteps(n8nInstallSteps(ctxFor(h), FAST), { dryRun: false, log: new MemoryLogger() });
  assert(h.calls.some((c) => c.line === "systemctl restart n8n.service"));
});
