import { test } from "node:test";
import { assert, assertEquals } from "./helpers/assert.ts";
import { installSteps, preflight, runInstall, versionProblems } from "../../src/ctl/commands/install.ts";
import { DEFAULT_CONFIG_PATH } from "../../src/ctl/core/config.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import type { Config } from "../../src/ctl/core/config.ts";
import { N8N_ENV_PATH } from "../../src/ctl/core/db-password.ts";
import { OPERATOR_SECRETS_PATH } from "../../src/ctl/core/secrets.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import type { Step } from "../../src/ctl/core/step.ts";
import { N8N_KEY_PATH } from "../../src/ctl/modules/n8n.ts";
import { npmVersionUrl } from "../../src/ctl/modules/system.ts";
import {
  byHandConfig,
  addHandQdrant,
  ctxFor,
  freshHost,
  handQdrantConfig,
  healthyRunner,
  N8N_REGISTRY_ANSWER,
  noNginxConfig,
  UBUNTU_24,
  noQdrantConfig,
  exampleConfig,
} from "./helpers/helpers.ts";

test("preflight passes on a fresh Ubuntu 22.04 or 24.04 host as root", async () => {
  for (const os of [UBUNTU_24, "ID=ubuntu\nVERSION_ID=22.04\n"]) {
    const r = freshHost();
    r.files.set("/etc/os-release", os);
    assertEquals(await preflight(ctxFor(r)), []);
  }
});

test("preflight refuses other systems and versions", async () => {
  const cases: [string, string][] = [
    ['ID=ubuntu\nVERSION_ID="20.04"\nPRETTY_NAME="Ubuntu 20.04.6 LTS"\n', "Ubuntu 20.04.6 LTS"],
    ['ID=debian\nVERSION_ID="12"\n', "debian 12"],
  ];
  for (const [os, name] of cases) {
    const r = freshHost();
    r.files.set("/etc/os-release", os);
    assertEquals(await preflight(ctxFor(r)), [
      `unsupported system: ${name}; n8c supports Ubuntu 22.04 and 24.04`,
    ]);
  }
  const r = freshHost();
  r.files.delete("/etc/os-release");
  assertEquals(await preflight(ctxFor(r)), [
    "unsupported system: cannot read /etc/os-release; n8c supports Ubuntu 22.04 and 24.04",
  ]);
});

test("preflight as a normal user stops at that one problem", async () => {
  const r = freshHost().on("id -u", { stdout: "1000\n" });
  assertEquals(await preflight(ctxFor(r)), ["install must run as root (use sudo)"]);
  assertEquals(r.calls.map((c) => c.line), ["id -u"]);
});

test("preflight needs both certificate files", async () => {
  const r = freshHost();
  r.files.delete("/etc/ssl/certs/example.cert");
  r.files.delete("/etc/ssl/private/example.key");
  assertEquals(await preflight(ctxFor(r)), [
    "nginx.certificate not found: /etc/ssl/certs/example.cert",
    "nginx.certificateKey not found: /etc/ssl/private/example.key",
  ]);
});

test("preflight needs the SMTP password when smtp is set, and says how to add it", async () => {
  const r = freshHost();
  r.files.delete(OPERATOR_SECRETS_PATH);
  const problems = await preflight(ctxFor(r));
  assertEquals(problems.length, 1);
  assert(
    problems[0].startsWith(`n8n.smtp is set but ${OPERATOR_SECRETS_PATH} has no smtpPassword`),
  );
  assert(problems[0].includes("smtpPassword:"));

  const noSmtp = ctxFor(r);
  delete noSmtp.cfg.n8n.smtp;
  assertEquals(await preflight(noSmtp), []);
});

/** The keys systemd hands on changed (seen on systemd 249 and 255), and what is said about each. */
const CHANGED_KEYS: [string, string][] = [
  ["ab\\cd", "a backslash"],
  ["'abcd'", "a quote at its start"],
  ['"abcd', "a quote at its start"],
  ["ab\ncd", "a line break"],
  ["ab\rcd", "a line break"],
  ["'ab\\cd\nef", "a backslash, a quote at its start and a line break"],
];

test("preflight refuses an encryption key that systemd would change, before n8n is installed", async () => {
  for (const [key, what] of CHANGED_KEYS) {
    const r = freshHost();
    r.files.set(N8N_KEY_PATH, `${key}\n`);
    // An env file with the database password only, or with another key, is not one n8n runs with.
    if (key === "ab\\cd") r.files.set(N8N_ENV_PATH, "DB_POSTGRESDB_PASSWORD=x\n");
    if (key === "ab\ncd") r.files.set(N8N_ENV_PATH, "N8N_ENCRYPTION_KEY=ab\nDB_TYPE=postgresdb\n");
    const problems = await preflight(ctxFor(r));
    assertEquals(problems, [
      `${N8N_KEY_PATH} holds ${what}, which systemd would change on the way to n8n: n8n would run ` +
      "with another key and could not read the credentials saved with this one. Delete the file, so " +
      "that install makes a new key, and move the credentials with n8n's own export and import " +
      "(docs/ctl/discover.md, section 4)",
    ]);
    assert(!problems[0].includes(key.slice(0, 4)));
  }
});

test("preflight takes a hex or base64 key, quotes and other characters inside a key", async () => {
  for (const key of ["0f".repeat(32), "aB3+/x9=", "ab'c\"d#$`; e\"", "#ab"]) {
    const r = freshHost();
    r.files.set(N8N_KEY_PATH, `${key}\n`);
    assertEquals(await preflight(ctxFor(r)), [], key);
  }
});

test("install warns about such a key that n8n already runs with, and leaves it", async () => {
  const r = freshHost();
  r.files.set(N8N_KEY_PATH, "ab\\cd\n");
  r.files.set(N8N_ENV_PATH, "NODE_ENV=production\nN8N_ENCRYPTION_KEY=ab\\cd\n\nDB_TYPE=postgresdb\n");
  const log = new MemoryLogger();
  assertEquals(await runInstall(ctxFor(r, log), { dryRun: true, steps: [] }), 0);
  assertEquals(log.lines.slice(0, 2), [
    "preflight passed",
    `WARN ${N8N_KEY_PATH} holds a backslash, which systemd changes on the way to n8n: n8n runs with ` +
    "another key than the file holds and cannot read credentials saved with the file's. Install " +
    "leaves both as they are, because n8n does not start with another key than its first; the key it " +
    "uses is encryptionKey in /var/lib/n8n/.n8n/config",
  ]);
});

test("preflight refuses a readable or broken secrets file without showing it", async () => {
  const r = freshHost();
  r.fileOptions.set(OPERATOR_SECRETS_PATH, { mode: 0o644, owner: "root:root" });
  assertEquals(await preflight(ctxFor(r)), [
    `${OPERATOR_SECRETS_PATH} must be owned by root with mode 600 (chown root:root ${OPERATOR_SECRETS_PATH}; chmod 600 ${OPERATOR_SECRETS_PATH})`,
  ]);
  r.fileOptions.set(OPERATOR_SECRETS_PATH, { mode: 0o600, owner: "root:root" });
  r.files.set(OPERATOR_SECRETS_PATH, "smtpPassword: hunter2\nother: x\n");
  const problems = await preflight(ctxFor(r));
  assertEquals(problems, [`${OPERATOR_SECRETS_PATH}: unknown key other`]);
});

test("preflight refuses ports in use and software it did not install", async () => {
  const r = freshHost()
    .on("ss -Htln", {
      stdout: [
        "LISTEN 0 128 127.0.0.1:5432 0.0.0.0:*",
        "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*",
        "LISTEN 0 511 [::]:80 [::]:*",
        "LISTEN 0 511 127.0.0.1:5678 0.0.0.0:*",
      ].join("\n"),
    })
    .on("systemctl show nginx --property=LoadState,ActiveState,UnitFileState,NRestarts", {
      stdout: "LoadState=loaded\n",
    });
  r.files.set("/usr/lib/postgresql/16/bin/postgres", "");
  r.files.set("/usr/local/bin/qdrant", "");
  assertEquals(await preflight(ctxFor(r)), [
    "port 5678 (n8n) is in use, but n8c did not install n8n",
    "port 5432 (postgres) is in use, but n8c did not install postgres",
    "port 80 (nginx) is in use, but n8c did not install nginx",
    "postgres is already on this host (/usr/lib/postgresql/16/bin/postgres), but n8c did not install it",
    "qdrant is already on this host (/usr/local/bin/qdrant), but n8c did not install it",
    "nginx is already on this host (nginx.service), but n8c did not install it",
  ]);
});

test("preflight accepts ports and software of components n8c installed", async () => {
  const r = freshHost()
    .on("ss -Htln", { stdout: "LISTEN 0 128 127.0.0.1:5432 0.0.0.0:*\n" })
    .on(/^systemctl show postgresql /, { stdout: "LoadState=loaded\n" })
    .on(/^systemctl show n8n /, { stdout: "LoadState=loaded\n" });
  r.files.set("/usr/lib/node_modules/n8n/package.json", '{"version":"2.49.9"}');
  const ctx = ctxFor(r);
  await ctx.state.record("postgres", ctx.now());
  await ctx.state.record("n8n", ctx.now());
  assertEquals(await preflight(ctx), []);
});

test("preflight refuses an n8n it did not install and points to upgrade for another version", async () => {
  const r = freshHost();
  r.files.set("/usr/lib/node_modules/n8n/package.json", '{"version":"1.123.4"}');
  assertEquals(await preflight(ctxFor(r)), [
    "n8n 1.123.4 is already on this host (/usr/lib/node_modules/n8n/package.json), but n8c " +
    "did not install it; install never replaces or changes the version of an existing n8n " +
    "(that is `n8c ctl upgrade`, for an n8n that n8c installed)",
  ]);
});

test("preflight refuses another n8n version than the config, also of its own n8n", async () => {
  const r = freshHost().on(/^systemctl show n8n /, { stdout: "LoadState=loaded\n" });
  r.files.set("/usr/lib/node_modules/n8n/package.json", '{"version":"2.48.0"}');
  const ctx = ctxFor(r);
  await ctx.state.record("n8n", ctx.now());
  assertEquals(await preflight(ctx), [
    "n8n 2.48.0 is installed but the config says 2.49.9; install never changes the n8n " +
    "version: use `n8c ctl upgrade`",
  ]);
});

test("preflight refuses another qdrant version than the config, also of its own qdrant", async () => {
  const r = freshHost().on("/usr/local/bin/qdrant --version", { stdout: "qdrant 1.17.0\n" });
  r.files.set("/usr/local/bin/qdrant", "binary");
  const ctx = ctxFor(r);
  await ctx.state.record("qdrant", ctx.now());
  assertEquals(await preflight(ctx), [
    "qdrant 1.17.0 is installed but the config says 1.18.1; qdrant upgrades are not " +
    "supported by this version of n8c",
  ]);
  r.on("/usr/local/bin/qdrant --version", { stdout: "qdrant 1.18.1\n" });
  assertEquals(await preflight(ctx), []);
});

test("preflight refuses a Node.js of another major than the pinned n8n needs", async () => {
  const r = freshHost().on("node --version", { stdout: "v20.19.2\n" });
  assertEquals(await preflight(ctxFor(r)), [
    "Node.js v20.19.2 is installed, but n8n 2.49.9 needs Node.js 24 (>=24.0.0); " +
    "install does not replace an existing Node.js",
  ]);
  // The major n8n needs is fine, whoever installed it.
  r.on("node --version", { stdout: "v24.11.1\n" });
  assertEquals(await preflight(ctxFor(r)), []);
});

test("preflight refuses a sites-enabled/n8n that is not n8c's link, also for its own nginx", async () => {
  const r = freshHost().on("readlink /etc/nginx/sites-enabled/n8n", {
    stdout: "/etc/nginx/sites-available/someone-else\n",
  });
  const ctx = ctxFor(r);
  await ctx.state.record("nginx", ctx.now());
  assertEquals(await preflight(ctx), [
    "/etc/nginx/sites-enabled/n8n exists and is not n8c's link to " +
    "/etc/nginx/sites-available/n8n; n8c will not replace it",
  ]);
});

test("preflight refuses a backup folder n8c did not create unless it is root:root 700", async () => {
  const r = freshHost();
  r.dirs.set("/var/backups/n8n", { mode: 0o755, owner: "ubuntu:ubuntu" });
  const problems = await preflight(ctxFor(r));
  assertEquals(problems.length, 1);
  assert(problems[0].startsWith("/var/backups/n8n exists, is ubuntu:ubuntu 755 and was not"));
  r.dirs.set("/var/backups/n8n", { mode: 0o700, owner: "root:root" });
  assertEquals(await preflight(ctxFor(r)), []);
});

test("preflight reports a port check that cannot run and a damaged state file", async () => {
  const r = freshHost().on("ss -Htln", { code: 127, stderr: "ss: command not found" });
  assertEquals(await preflight(ctxFor(r)), [
    "cannot check ports in use: ss -Htln exited 127: ss: command not found",
  ]);
  const r2 = freshHost();
  r2.files.set(STATE_PATH, "{");
  assertEquals(await preflight(ctxFor(r2)), [
    `cannot check what n8c installed: state file ${STATE_PATH} is not valid JSON`,
  ]);
});

/** Every install step, in spec order, for the example config. */
const STEP_NAMES = [
  "swap file /swapfile (4G)",
  "Node.js from NodeSource",
  "postgres: packages",
  "postgres: running",
  "postgres: role n8n_user",
  "postgres: database n8n",
  "postgres: schema public",
  "postgres: pg_hba",
  "postgres: login test as n8n_user",
  "n8n user",
  "n8n folders",
  "n8n package",
  "n8n encryption key",
  "n8n env file",
  "n8n unit",
  "n8n service",
  "n8n readiness",
  "qdrant binary 1.18.1",
  "qdrant user",
  "qdrant folders",
  "qdrant API key",
  "qdrant env file",
  "qdrant config",
  "qdrant unit",
  "qdrant service",
  "qdrant readiness",
  "install nginx",
  "nginx default site off",
  "nginx vhost n8n",
  "nginx running",
  "backup timer units",
  "backup directory",
  "backup timer enabled",
];

test("installSteps collects the module steps in spec order", () => {
  assertEquals(installSteps(ctxFor(freshHost())).map((s) => s.name), STEP_NAMES);
});

test("installSteps has no swap step when swapSize is 0", () => {
  const ctx = ctxFor(freshHost());
  ctx.cfg.system.swapSize = 0;
  assertEquals(installSteps(ctx).map((s) => s.name), STEP_NAMES.slice(1));
});

test("installSteps without backup.schedule has one step that takes n8c's timer away", () => {
  const names = installSteps(ctxFor(freshHost(), undefined, byHandConfig())).map((s) => s.name);
  assertEquals(names, [...STEP_NAMES.slice(0, -3), "backup timer off", "backup directory"]);
});

function step(name: string, apply: () => Promise<void>): Step {
  let done = false;
  return {
    name,
    check: () => Promise.resolve(done ? { state: "done" } : { state: "needed", reason: "missing" }),
    apply: async () => {
      await apply();
      done = true;
    },
  };
}

test("install refuses an n8n.version older than 2.49.0, before it changes anything", async () => {
  const old = (version: string) => ({ ...exampleConfig(), n8n: { ...exampleConfig().n8n, version } });
  const log = new MemoryLogger();
  const r = freshHost();
  assertEquals(await runInstall(ctxFor(r, log, old("2.48.8")), { dryRun: false, steps: [] }), 1);
  assertEquals(log.lines.slice(-2), [
    `ERROR preflight: n8n.version in ${DEFAULT_CONFIG_PATH} is 2.48.8, and n8c ctl supports n8n 2.49.0 and later; ` +
    "set it to 2.49.0 or a later version",
    "ERROR install stopped before changing anything",
  ]);
  assertEquals(await versionProblems(ctxFor(freshHost(), log, old("2.49.0"))), []);
  assertEquals(await versionProblems(ctxFor(freshHost(), log, old("3.0.0"))), []);
});

test("install tells an n8n of its own that is older than 2.49.0 to upgrade", async () => {
  const r = freshHost();
  r.files.set("/usr/lib/node_modules/n8n/package.json", '{"version":"2.40.3"}');
  const cfg = { ...exampleConfig(), n8n: { ...exampleConfig().n8n, version: "2.40.3" } };
  const ctx = ctxFor(r, new MemoryLogger(), cfg);
  await ctx.state.record("n8n", ctx.now());
  assertEquals(await versionProblems(ctx), [
    "n8n 2.40.3 is installed, and n8c ctl supports n8n 2.49.0 and later; move it on with " +
    "`n8c ctl upgrade <version>`, to 2.49.0 or a later version",
  ]);
});

test("runInstall names the failed step and exits 1 without a status report", async () => {
  const log = new MemoryLogger();
  const applied: string[] = [];
  const steps = [
    step("swap file", () => Promise.resolve(void applied.push("swap"))),
    step("postgres package", () => Promise.reject(new Error("apt-get install exited 100: E: x"))),
    step("n8n package", () => Promise.resolve(void applied.push("n8n"))),
  ];
  assertEquals(await runInstall(ctxFor(freshHost(), log), { dryRun: false, steps }), 1);
  assertEquals(applied, ["swap"]);
  assertEquals(log.lines.slice(-1), [
    'ERROR install failed at step "postgres package": apt-get install exited 100: E: x',
  ]);
  assert(!log.lines.includes("status:"));
});

test("runInstall --dry-run applies nothing and counts the plan", async () => {
  const log = new MemoryLogger();
  const steps = [step("swap file", () => Promise.reject(new Error("must not run")))];
  assertEquals(await runInstall(ctxFor(freshHost(), log), { dryRun: true, steps }), 0);
  assertEquals(log.lines, [
    "preflight passed",
    "would swap file: missing",
    "dry run: 1 steps would run, 0 already done",
  ]);
});

test("runInstall stops on preflight problems with exit 1 and changes nothing", async () => {
  const r = freshHost();
  r.files.delete("/etc/ssl/certs/example.cert");
  const log = new MemoryLogger();
  const files = new Map(r.files);
  assertEquals(await runInstall(ctxFor(r, log), { dryRun: false }), 1);
  assertEquals(log.lines, [
    "ERROR preflight: nginx.certificate not found: /etc/ssl/certs/example.cert",
    "ERROR install stopped before changing anything",
  ]);
  assertEquals(r.files, files);
});

/** Programs that change the host; none may run in a dry run. */
const MUTATING =
  /^(apt-get|fallocate|mkswap|swapon|chmod|chown|groupadd|useradd|sh |npm install|ln |rm |install |curl |tar |systemctl (enable|start|restart|reload|stop|daemon-reload))/;

test("runInstall --dry-run plans the real steps on a fresh host, runs no status, changes nothing", async () => {
  const r = freshHost();
  const files = new Map(r.files);
  const log = new MemoryLogger();
  assertEquals(await runInstall(ctxFor(r, log), { dryRun: true }), 0);
  assertEquals(log.lines[0], "preflight passed");
  // Every step but "nginx default site off" (no distro default site yet) would run.
  for (const name of STEP_NAMES.filter((n) => n !== "nginx default site off")) {
    assert(log.lines.some((l) => l.startsWith(`would ${name}: `)), name);
  }
  assertEquals(log.lines.at(-1), "dry run: 32 steps would run, 1 already done");
  assertEquals(r.files, files);
  assertEquals(r.dirs.size, 0);
  assertEquals(r.calls.filter((c) => MUTATING.test(c.line)).map((c) => c.line), []);
  assert(!r.calls.some((c) => c.line.startsWith("df ")));
});

test("runInstall runs the steps and ends with the status report", async () => {
  const r = freshHost();
  const log = new MemoryLogger();
  const applied: string[] = [];
  const steps = [step("swap file", () => Promise.resolve(void applied.push("swap")))];
  const code = await runInstall(ctxFor(r, log), { dryRun: false, steps });
  // The step installs nothing real, so status fails.
  assertEquals(code, 1);
  assertEquals(applied, ["swap"]);
  assertEquals(log.lines.slice(0, 4), [
    "preflight passed",
    "apply swap file: missing",
    "install: 1 steps applied, 0 already done",
    "status:",
  ]);
  assert(log.lines.some((l) => l.startsWith("FAIL n8n version")));
  assertEquals(log.lines.at(-1), "ERROR install finished, but the status report has failures");
});

test("runInstall on a host that is complete but has no backup yet exits 0 with a warning", async () => {
  const r = healthyRunner();
  for (const [k, v] of freshHost().files) r.files.set(k, v);
  r.fileOptions.set(OPERATOR_SECRETS_PATH, { mode: 0o600, owner: "root:root" });
  r.files.delete("/var/backups/n8n/20261213T023000Z_2.49.9/manifest.json");
  r.dirs.set("/var/backups/n8n", { mode: 0o700 });
  r.on("id -u", { stdout: "0\n" });
  r.on(/^readlink /, { code: 1 });
  r.responses.set(npmVersionUrl("2.49.9"), { status: 200, body: N8N_REGISTRY_ANSWER });
  const log = new MemoryLogger();
  const ctx = ctxFor(r, log);
  for (const c of ["postgres", "n8n", "qdrant", "nginx"] as const) {
    await ctx.state.record(c, ctx.now());
  }
  assertEquals(await runInstall(ctx, { dryRun: false, steps: [] }), 0, log.lines.join("\n"));
  assert(log.lines.some((l) => l.startsWith("WARN newest backup")));
  assertEquals(log.lines.at(-1), "all checks passed, 1 warning");
});

/** A host with somebody else's nginx: ports 80 and 443, the unit, the binary and a vhost link. */
function hostWithOwnNginx() {
  const r = freshHost()
    .on("ss -Htln", {
      stdout: "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 511 [::]:443 [::]:*\n",
    })
    .on("systemctl show nginx --property=LoadState,ActiveState,UnitFileState,NRestarts", {
      stdout: "LoadState=loaded\n",
    })
    .on("readlink /etc/nginx/sites-enabled/n8n", { stdout: "/etc/nginx/sites-available/other\n" });
  r.files.set("/usr/sbin/nginx", "");
  r.files.delete("/etc/ssl/certs/example.cert");
  r.files.delete("/etc/ssl/private/example.key");
  return r;
}

test("preflight without the nginx block ignores certificates, ports 80/443 and any nginx", async () => {
  assertEquals(
    await preflight(ctxFor(hostWithOwnNginx(), new MemoryLogger(), noNginxConfig())),
    [],
  );
  // The same host with the nginx block is refused, as in 0.2.0.
  assertEquals(await preflight(ctxFor(hostWithOwnNginx())), [
    "nginx.certificate not found: /etc/ssl/certs/example.cert",
    "nginx.certificateKey not found: /etc/ssl/private/example.key",
    "port 80 (nginx) is in use, but n8c did not install nginx",
    "port 443 (nginx) is in use, but n8c did not install nginx",
    "nginx is already on this host (nginx.service), but n8c did not install it",
    "/etc/nginx/sites-enabled/n8n exists and is not n8c's link to /etc/nginx/sites-available/n8n; n8c will not replace it",
  ]);
});

test("preflight without the nginx block still refuses a foreign listener on n8n's port", async () => {
  const r = freshHost().on("ss -Htln", { stdout: "LISTEN 0 511 10.0.0.20:5678 0.0.0.0:*\n" });
  assertEquals(await preflight(ctxFor(r, new MemoryLogger(), noNginxConfig())), [
    "port 5678 (n8n) is in use, but n8c did not install n8n",
  ]);
});

test("installSteps without the nginx block has no nginx step", () => {
  const ctx = ctxFor(freshHost(), new MemoryLogger(), noNginxConfig());
  assertEquals(
    installSteps(ctx).map((s) => s.name),
    STEP_NAMES.filter((n) => !n.includes("nginx")),
  );
});

test("runInstall --dry-run without the nginx block plans no nginx step", async () => {
  const r = freshHost();
  const log = new MemoryLogger();
  assertEquals(await runInstall(ctxFor(r, log, noNginxConfig()), { dryRun: true }), 0);
  assert(!log.lines.some((l) => l.includes("nginx")), log.lines.join("\n"));
  assertEquals(log.lines.at(-1), "dry run: 29 steps would run, 0 already done");
});

const ALL_INTERFACES_WARNING =
  "WARN n8n listens on all interfaces (n8n.listenAddress is 0.0.0.0): anyone who can reach " +
  "port 5678 talks to n8n without TLS; restrict that port with the host firewall";

test("runInstall warns when n8n listens on all interfaces, also in a dry run", async () => {
  const log = new MemoryLogger();
  const ctx = ctxFor(freshHost(), log, noNginxConfig("0.0.0.0"));
  assertEquals(await runInstall(ctx, { dryRun: true, steps: [] }), 0);
  assertEquals(log.lines.slice(0, 2), ["preflight passed", ALL_INTERFACES_WARNING]);

  const quiet = new MemoryLogger();
  await runInstall(ctxFor(freshHost(), quiet, noNginxConfig()), { dryRun: true, steps: [] });
  assert(!quiet.lines.some((l) => l.startsWith("WARN")), quiet.lines.join("\n"));
});

test("runInstall leaves an nginx it installed when the nginx block is gone, and says so", async () => {
  const r = freshHost();
  const log = new MemoryLogger();
  const ctx = ctxFor(r, log, noNginxConfig());
  await ctx.state.record("nginx", ctx.now());
  const files = new Map(r.files);
  assertEquals(await runInstall(ctx, { dryRun: true }), 0);
  assertEquals(log.lines.slice(0, 2), [
    "preflight passed",
    "note: n8c installed nginx on this host earlier, but the config has no nginx block; " +
    "install leaves nginx and its n8n vhost as they are (it never removes them) and status " +
    "no longer checks them",
  ]);
  assert(!log.lines.some((l) => l.startsWith("would ") && l.includes("nginx")));
  assertEquals(r.files, files);
});

test("installSteps with qdrant.webUi adds the web ui files before the qdrant config and the served check after readiness", () => {
  const ctx = ctxFor(freshHost());
  ctx.cfg.qdrant!.webUi = {
    version: "0.2.12",
    sha256: "b2a898ce3a4b59e8e074415369e3c37fa8b245d43bb0757154909bdc150bd839",
  };
  const want = [...STEP_NAMES];
  want.splice(want.indexOf("qdrant config"), 0, "qdrant web ui 0.2.12");
  want.splice(want.indexOf("qdrant readiness") + 1, 0, "qdrant web ui served");
  assertEquals(installSteps(ctx).map((s) => s.name), want);
});

test("runInstall --dry-run with qdrant.webUi on a fresh host plans 34 steps and changes nothing", async () => {
  const r = freshHost();
  const files = new Map(r.files);
  const log = new MemoryLogger();
  const ctx = ctxFor(r, log);
  ctx.cfg.qdrant!.webUi = {
    version: "0.2.12",
    sha256: "b2a898ce3a4b59e8e074415369e3c37fa8b245d43bb0757154909bdc150bd839",
  };
  assertEquals(await runInstall(ctx, { dryRun: true }), 0);
  assert(log.lines.includes(
    "would qdrant web ui 0.2.12: /usr/local/share/qdrant-web-ui/0.2.12 is missing",
  ));
  assert(log.lines.includes(
    "would qdrant web ui served: http://127.0.0.1:6333/dashboard/ answers nothing",
  ));
  assertEquals(log.lines.at(-1), "dry run: 34 steps would run, 1 already done");
  assertEquals(r.files, files);
  assertEquals(r.dirs.size, 0);
  assertEquals(r.calls.filter((c) => MUTATING.test(c.line) || c.line.startsWith("unzip")), []);
});

test("preflight names a system without PRETTY_NAME by its ID and version, or unknown", async () => {
  const cases: [string, string][] = [
    ["ID=debian\n", "debian"],
    ["VERSION_ID=12\n", "unknown 12"],
    ["", "unknown"],
  ];
  for (const [os, name] of cases) {
    const r = freshHost();
    r.files.set("/etc/os-release", os);
    assertEquals(await preflight(ctxFor(r)), [
      `unsupported system: ${name}; n8c supports Ubuntu 22.04 and 24.04`,
    ], name);
  }
});

test("preflight refuses an n8n it did not install whose version it cannot read", async () => {
  const r = freshHost();
  r.files.set("/usr/local/bin/n8n", "");
  assertEquals(await preflight(ctxFor(r)), [
    "n8n is already on this host (/usr/local/bin/n8n), but n8c did not install it; install " +
    "never replaces or changes the version of an existing n8n (that is `n8c ctl upgrade`, " +
    "for an n8n that n8c installed)",
  ]);
});

test("preflight reports a Node.js requirement it cannot read", async () => {
  const r = freshHost().on("node --version", { stdout: "v24.11.1\n" });
  r.responses.set(npmVersionUrl("2.49.9"), { status: 0, body: "connection refused" });
  assertEquals(await preflight(ctxFor(r)), [
    "cannot read engines.node of n8n 2.49.9 from " +
    `${npmVersionUrl("2.49.9")}: connection refused`,
  ]);
});

test("preflight refuses a backup.directory that is a file", async () => {
  const r = freshHost();
  r.files.set("/var/backups/n8n", "");
  assertEquals(await preflight(ctxFor(r)), [
    "/var/backups/n8n exists and is not a folder",
  ]);
});

test("preflight reports a failure that is not an Error by its value", async () => {
  // Each read below fails with a plain string, as a broken runner might.
  const fail = (r: ReturnType<typeof freshHost>, path: string) => {
    const read = r.readFile.bind(r);
    r.readFile = (p) => p === path ? Promise.reject(`cannot read ${p}`) : read(p);
    const stat = r.stat.bind(r);
    r.stat = (p) =>
      p === path && path.startsWith("/var") ? Promise.reject(`cannot stat ${p}`) : stat(p);
  };
  const r1 = freshHost();
  fail(r1, OPERATOR_SECRETS_PATH);
  assertEquals(await preflight(ctxFor(r1)), [`cannot read ${OPERATOR_SECRETS_PATH}`]);

  const r2 = freshHost();
  fail(r2, STATE_PATH);
  assertEquals(await preflight(ctxFor(r2)), [
    `cannot check what n8c installed: cannot read ${STATE_PATH}`,
  ]);

  const r3 = freshHost().on("node --version", { stdout: "v24.11.1\n" });
  const fetch = r3.fetch.bind(r3);
  r3.fetch = (url, opts) => url.includes("registry") ? Promise.reject("offline") : fetch(url, opts);
  assertEquals(await preflight(ctxFor(r3)), ["offline"]);

  const r4 = freshHost();
  fail(r4, "/var/backups/n8n");
  assertEquals(await preflight(ctxFor(r4)), ["cannot stat /var/backups/n8n"]);
});

test("runInstall lets an error that is not a step failure through", async () => {
  const log = new MemoryLogger();
  const boom = new Error("logger broke");
  const info = log.info.bind(log);
  log.info = (line: string) => {
    if (line.startsWith("would ")) throw boom;
    info(line);
  };
  const steps = [step("swap file", () => Promise.resolve())];
  let caught: unknown;
  try {
    await runInstall(ctxFor(freshHost(), log), { dryRun: true, steps });
  } catch (e) {
    caught = e;
  }
  assertEquals(caught, boom);
});

test("preflight checks n8nEnv of the secrets file, with or without smtp", async () => {
  const r = freshHost();
  const ctx = ctxFor(r);
  delete ctx.cfg.n8n.smtp;
  ctx.cfg.n8n.env = { TZ: "UTC" };
  r.files.set(OPERATOR_SECRETS_PATH, "n8nEnv:\n  A_KEY: MARKER\n");
  assertEquals(await preflight(ctx), []);

  r.fileOptions.set(OPERATOR_SECRETS_PATH, { mode: 0o644, owner: "root:root" });
  assertEquals(await preflight(ctx), [
    `${OPERATOR_SECRETS_PATH} must be owned by root with mode 600 (chown root:root ${OPERATOR_SECRETS_PATH}; chmod 600 ${OPERATOR_SECRETS_PATH})`,
  ]);
  r.fileOptions.set(OPERATOR_SECRETS_PATH, { mode: 0o600, owner: "root:root" });

  r.files.set(OPERATOR_SECRETS_PATH, "n8nEnv:\n  TZ: MARKER\n");
  assertEquals(await preflight(ctx), [
    `set in both n8n.env of the config and n8nEnv of ${OPERATOR_SECRETS_PATH}: TZ; ` +
    "keep each in one of the two",
  ]);
  r.files.set(OPERATOR_SECRETS_PATH, "n8nEnv:\n  N8N_PORT: MARKER\n");
  assertEquals(await preflight(ctx), [
    `${OPERATOR_SECRETS_PATH}: n8nEnv.N8N_PORT: n8c ctl writes N8N_PORT itself; set n8n.port`,
  ]);
});

/** A host with somebody else's qdrant: its ports, its unit and its binary. */
function hostWithOwnQdrant() {
  const r = freshHost()
    .on("ss -Htln", {
      stdout: "LISTEN 0 128 0.0.0.0:6333 0.0.0.0:*\nLISTEN 0 128 0.0.0.0:6334 0.0.0.0:*\n",
    })
    .on("systemctl show qdrant --property=LoadState,ActiveState,UnitFileState,NRestarts", {
      stdout: "LoadState=loaded\n",
    });
  r.files.set("/usr/local/bin/qdrant", "");
  return r;
}

test("preflight without the qdrant block ignores qdrant's ports and any qdrant", async () => {
  const r = hostWithOwnQdrant();
  assertEquals(await preflight(ctxFor(r, new MemoryLogger(), noQdrantConfig())), []);
  assert(!r.calls.some((c) => c.line.includes("qdrant")));
  assertEquals(await preflight(ctxFor(hostWithOwnQdrant())), [
    "port 6333 (qdrant) is in use, but n8c did not install qdrant",
    "port 6334 (qdrant) is in use, but n8c did not install qdrant",
    "qdrant is already on this host (qdrant.service), but n8c did not install it",
  ]);
});

test("installSteps without the qdrant block has no qdrant step, also none for the web ui", () => {
  const ctx = ctxFor(freshHost(), new MemoryLogger(), noQdrantConfig());
  assertEquals(
    installSteps(ctx).map((s) => s.name),
    STEP_NAMES.filter((n) => !n.includes("qdrant")),
  );
});

test("runInstall leaves a qdrant it installed when the qdrant block is gone, and says so", async () => {
  const r = hostWithOwnQdrant();
  // Another version than any config would say: without the block that is no refusal.
  r.on("/usr/local/bin/qdrant --version", { stdout: "qdrant 1.17.0\n" });
  const log = new MemoryLogger();
  const ctx = ctxFor(r, log, noQdrantConfig());
  await ctx.state.record("qdrant", ctx.now());
  const files = new Map(r.files);
  assertEquals(await runInstall(ctx, { dryRun: true }), 0, log.lines.join("\n"));
  assertEquals(log.lines.slice(0, 2), [
    "preflight passed",
    "note: n8c installed qdrant on this host earlier, but the config has no qdrant block; " +
    "install leaves qdrant, its data and its unit as they are (it never removes them) and " +
    "status and backup no longer cover it",
  ]);
  assert(!log.lines.some((l) => l.startsWith("would ") && l.includes("qdrant")));
  assert(!r.calls.some((c) => c.line.includes("qdrant")));
  assertEquals(r.files, files);
});

test("runInstall says nothing of qdrant when the block is gone and n8c never installed it", async () => {
  const log = new MemoryLogger();
  const ctx = ctxFor(freshHost(), log, noQdrantConfig());
  assertEquals(await runInstall(ctx, { dryRun: true }), 0);
  assert(!log.lines.some((l) => l.includes("qdrant")), log.lines.join("\n"));
});

test("preflight refuses a readable secrets file that holds a qdrantApiKey", async () => {
  const r = freshHost();
  const cfg = handQdrantConfig();
  delete cfg.n8n.smtp;
  r.files.set(OPERATOR_SECRETS_PATH, "qdrantApiKey: 'MARKER'\n");
  assertEquals(await preflight(ctxFor(r, undefined, cfg)), []);
  r.fileOptions.set(OPERATOR_SECRETS_PATH, { mode: 0o644, owner: "root:root" });
  const [line, ...more] = await preflight(ctxFor(r, undefined, cfg));
  assertEquals(more, []);
  assert(line.includes("must be owned by root with mode 600"), line);
  assert(!line.includes("MARKER"));
});

test("install does nothing to the qdrant of backup.qdrant", async () => {
  const r = freshHost();
  addHandQdrant(r);
  const names = (cfg: Config) => installSteps(ctxFor(r, undefined, cfg)).map((s) => s.name);
  assertEquals(names(handQdrantConfig()), names(noQdrantConfig()));
  assertEquals(await preflight(ctxFor(r, undefined, handQdrantConfig())), []);
  assert(!r.calls.some((c) => c.line.includes("vector-db")));
});
