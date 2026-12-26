import { test } from "node:test";
import { assertMatch, assert, assertEquals, assertRejects, assertStringIncludes } from "./helpers/assert.ts";
import { DEFAULT_CONFIG_PATH } from "../../src/ctl/core/config.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import type { ActionWatch } from "../../src/ctl/core/action.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import type { Step } from "../../src/ctl/core/step.ts";
import { hostProblems, runUpgrade, upgradePreflight } from "../../src/ctl/commands/upgrade.ts";
import { backupTimerInstallSteps } from "../../src/ctl/modules/backup.ts";
import { npmVersionUrl } from "../../src/ctl/modules/system.ts";
import { addHandQdrant, HAND_QDRANT, handUnit } from "./helpers/helpers.ts";
import {
  BIN,
  ctxOn,
  DF,
  DIR,
  FROM,
  KEY,
  PKG,
  PW,
  READY,
  registryAnswer,
  signalDuring,
  SMTP_PW,
  TO,
  UpgradeHost,
  upToStatus,
  yamlAt,
  YAML_NO_QDRANT,
} from "./helpers/upgrade-host.ts";

const NAME = `20261213T030000Z_${FROM}`;
const F = `${DIR}/${NAME}`;
const STATE_ACTION = `state: upgrade ${FROM} -> ${TO}, backup ${NAME}`;
const NPM = `n8n: npm install -g n8n@${TO}`;
const CONFIG = `config: n8n.version ${TO} in ${DEFAULT_CONFIG_PATH}`;
const ROLLBACK =
  `ERROR to go back to n8n ${FROM} with the data of ${NAME}, run: sudo n8c ctl rollback`;

async function upgrade(
  r: UpgradeHost,
  opts: {
    target?: string;
    allowMajor?: boolean;
    dryRun?: boolean;
    watch?: ActionWatch;
    steps?: Step[];
    /** Leave n8nReadyTimeoutMs out, so the run waits its default 30 minutes. */
    defaultTimeout?: boolean;
  } = {},
) {
  const log = new MemoryLogger();
  const code = await runUpgrade(ctxOn(r, log), opts.target ?? TO, {
    allowMajor: opts.allowMajor ?? false,
    dryRun: opts.dryRun ?? false,
    version: "0.4.0",
    n8nReadyTimeoutMs: opts.defaultTimeout ? undefined : 50,
    npm: { attempts: 3, retryDelayMs: 1 },
    watch: opts.watch,
    steps: opts.steps ?? [],
  });
  return { code, lines: log.lines };
}

const BACKUP_RUNS = [
  `run   backup folder ${F}`,
  "run   postgres: db.dump",
  "run   n8n files: etc-n8n.tar.gz, var-lib-n8n.tar.gz",
  "run   qdrant: qdrant.snapshot",
  "run   manifest: sizes, sha256, complete",
];

function noSecrets(r: UpgradeHost, lines: string[]) {
  for (const secret of [PW, KEY, SMTP_PW]) {
    assert(r.calls.every((c) => !c.line.includes(secret)), "a secret in a command line");
    assert(lines.every((l) => !l.includes(secret)), "a secret in the output");
  }
}

test("an upgrade stops n8n, backs up, records, installs, writes the config, starts", async () => {
  const r = new UpgradeHost();
  const res = await upgrade(r);
  assertEquals(upToStatus(res.lines), [
    `upgrade n8n ${FROM} -> ${TO}`,
    "preflight passed",
    "run   n8n: stop",
    ...BACKUP_RUNS,
    `run   ${STATE_ACTION}`,
    `run   ${NPM}`,
    `run   ${CONFIG}`,
    "run   n8n: start and wait until ready",
    "backup holds: made 2026-12-13T03:00:00.000Z with n8n 2.49.9: db.dump 1 MB (the database was 8 MB), etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 1 MB, qdrant.snapshot 1 MB",
    `upgrade complete: n8n ${TO} (was ${FROM}); backup ${NAME}`,
  ]);
  assertEquals(r.installed(), TO);
  // The status report checks the installed version against the config as it is now.
  assert(res.lines.some((l) => /^OK +n8n version +2\.50\.16/.test(l)), res.lines.join("\n"));
  // Only the digits of the n8n line change; comments, the qdrant version, owner and mode stay.
  assertEquals(r.files.get(DEFAULT_CONFIG_PATH), yamlAt(TO));
  assertStringIncludes(r.files.get(DEFAULT_CONFIG_PATH)!, '# exact version, 2.49.0 or later; "latest" is rejected');
  assertStringIncludes(r.files.get(DEFAULT_CONFIG_PATH)!, "version: 1.18.1");
  assertEquals(r.fileOptions.get(DEFAULT_CONFIG_PATH), { mode: 0o640, owner: "root:adm" });
  assertEquals(r.lastUpgrade(), {
    from: FROM,
    to: TO,
    backup: NAME,
    startedAt: "2026-12-13T03:00:00.000Z",
    finishedAt: "2026-12-13T03:00:00.000Z",
    result: "complete",
  });
  const m = JSON.parse(r.files.get(`${F}/manifest.json`)!);
  assertEquals([m.status, m.n8nVersion, m.n8nRunning], ["complete", FROM, false]);
  // n8n is stopped before the dump, and the package goes in after the backup.
  const at = (re: RegExp) => r.calls.findIndex((c) => re.test(c.line));
  assert(at(/^systemctl stop n8n$/) < at(/^pg_dump .* -Fc /));
  assert(at(/^pg_restore -l /) < at(/^sh .* n8n@2\.50\.16$/));
  assert(at(/^sh .* n8n@2\.50\.16$/) < at(/^systemctl start n8n$/));
  // The preflight's schema dump runs as the role, writing nowhere.
  assert(r.calls.some((c) => /^pg_dump .* --schema-only -f \/dev\/null$/.test(c.line)));
  noSecrets(r, res.lines);
});

test("an upgrade needs neither backup.schedule nor backup.keep, and prunes nothing", async () => {
  const r = new UpgradeHost().byHand();
  const old = `${DIR}/20261101T023000Z_${FROM}/manifest.json`;
  r.files.set(old, "{");
  const ctx = ctxOn(r);
  assertEquals(ctx.cfg.backup, { directory: DIR });
  const res = await upgrade(r, { steps: backupTimerInstallSteps(ctx) });
  assertStringIncludes(
    upToStatus(res.lines).at(-1)!,
    `upgrade complete: n8n ${TO} (was ${FROM}); backup ${NAME}`,
  );
  assertEquals(r.lastUpgrade()!.backup, NAME);
  assertEquals(ctxOn(r).cfg.backup, { directory: DIR });
  assert(r.files.has(old));
  assert(!r.calls.some((c) => c.line.includes("n8c-backup")));
});

test("an upgrade brings Node.js to the newest release of its major when n8n needs it", async () => {
  const r = new UpgradeHost();
  r.responses.set(npmVersionUrl(TO), registryAnswer(TO, ">=24.5.0"));
  const res = await upgrade(r);
  const lines = upToStatus(res.lines);
  assert(
    lines.includes(
      "NOTE Node.js v24.1.0 does not satisfy >=24.5.0: the upgrade brings it " +
        "to the newest 24.x first",
    ),
    lines.join("\n"),
  );
  const runs = lines.filter((l) => l.startsWith("run"));
  assertEquals(runs.slice(-4), [
    "run   Node.js: newest 24.x (n8n needs >=24.5.0)",
    `run   ${NPM}`,
    `run   ${CONFIG}`,
    "run   n8n: start and wait until ready",
  ]);
  assertEquals(r.node, "v24.11.1");
});

test("a dry run checks everything, prints the plan and changes nothing", async () => {
  const r = new UpgradeHost();
  const before = new Map(r.files);
  // The plan has the default wait of 30 minutes, which a dry run never starts.
  const res = await upgrade(r, { dryRun: true, defaultTimeout: true });
  assertEquals(res.code, 0, res.lines.join("\n"));
  assertEquals(res.lines, [
    `upgrade n8n ${FROM} -> ${TO}`,
    "preflight passed",
    `upgrade plan, backup ${F} (dry run)`,
    "would n8n: stop",
    `would backup folder ${F}`,
    "would postgres: db.dump",
    "would n8n files: etc-n8n.tar.gz, var-lib-n8n.tar.gz",
    "would qdrant: qdrant.snapshot",
    "would manifest: sizes, sha256, complete",
    `would ${STATE_ACTION}`,
    `would ${NPM}`,
    `would ${CONFIG}`,
    "would n8n: start and wait until ready",
    "dry run: nothing changed",
  ]);
  assertEquals(r.files, before);
  assertEquals(r.changes(), []);
  assert(r.fetchLog.some((f) => f.url === npmVersionUrl(TO)), "the registry is asked");
});

test("an upgrade warns when its rollback would not have room afterwards, and goes on", async () => {
  // Room for the backup and npm (2371109 kB), not also for the restore that a rollback is.
  const tight = () => new UpgradeHost().on(/^df -Pk /, { stdout: DF(2_380_000) });
  const dry = await upgrade(tight(), { dryRun: true });
  assertEquals(dry.code, 0, dry.lines.join("\n"));
  const warn = dry.lines.filter((l) => l.startsWith("WARN "));
  assertEquals(warn.length, 1, dry.lines.join("\n"));
  assertMatch(
    warn[0],
    /^WARN the upgrade can run, but a rollback afterwards would not fit: not enough free disk on \/ for the rollback: needs about \d+ MB \(for .*\/var\/lib\/postgresql.*\), 2325 MB free$/,
  );
  assertEquals(dry.lines.indexOf(warn[0]), dry.lines.indexOf("preflight passed") + 1);
  // The run itself goes on past the warning.
  const real = await upgrade(tight());
  assertEquals(real.lines.filter((l) => l.startsWith("WARN ")), warn);
  assert(real.lines.includes(`run   ${NPM}`), real.lines.join("\n"));
  assertEquals((await upgrade(new UpgradeHost(), { dryRun: true })).lines.filter((l) => l.startsWith("WARN ")), []);
});

test("an upgrade goes on when the room for its rollback cannot be told", async () => {
  const blind = new UpgradeHost().on("df -Pk /var/lib/postgresql", { code: 1, stderr: "df: input/output error" });
  blind.dirs.set("/var/lib/postgresql", {});
  const dry = await upgrade(blind, { dryRun: true });
  assertEquals(dry.code, 0, dry.lines.join("\n"));
  assertEquals(dry.lines.filter((l) => l.startsWith("WARN ")), []);
});

test("an upgrade warns of a backup.qdrant that restore would refuse, and goes on", async () => {
  const yaml = yamlAt(FROM, YAML_NO_QDRANT).replace(
    /^backup:\n/m,
    "backup:\n  qdrant:\n    unit: vector-db.service\n    httpPort: 6333\n" +
      `    storagePath: ${HAND_QDRANT.storagePath}\n    snapshotsPath: ${HAND_QDRANT.snapshotsPath}\n`,
  );
  const r = new UpgradeHost(FROM, yaml);
  // As on a host of n8c's, but with no qdrant of n8c's.
  const state = JSON.parse(r.files.get(STATE_PATH)!);
  delete state.components.qdrant;
  r.files.set(STATE_PATH, JSON.stringify(state));
  addHandQdrant(r);
  r.on(/^systemctl show vector-db\.service /, { stdout: handUnit({ DynamicUser: "yes" }) });
  const res = await upgrade(r, { dryRun: true });
  assertEquals(res.code, 0, res.lines.join("\n"));
  assert(res.lines.includes("would qdrant (vector-db.service): qdrant.snapshot"), res.lines.join("\n"));
  assert(
    res.lines.some((l) =>
      l.startsWith("WARN the backup can be taken, but restore would refuse this qdrant: ") &&
      l.includes("DynamicUser=")
    ),
    res.lines.join("\n"),
  );
});

/** Runs an upgrade that the preflight must refuse; returns the ERROR preflight lines. */
async function refused(
  r: UpgradeHost,
  opts: Parameters<typeof upgrade>[1] = {},
): Promise<string[]> {
  const before = new Map(r.files);
  const res = await upgrade(r, opts);
  assertEquals(res.code, 1, res.lines.join("\n"));
  assertEquals(res.lines.at(-1), "ERROR upgrade stopped before changing anything");
  assertEquals(r.files, before);
  assertEquals(r.changes(), []);
  return res.lines.filter((l) => l.startsWith("ERROR preflight: "))
    .map((l) => l.slice("ERROR preflight: ".length));
}

test("upgrade refuses without root, without n8n of n8c's, or an unreadable package", async () => {
  const notRoot = new UpgradeHost().on("id -u", { stdout: "1000\n" });
  assertEquals(await refused(notRoot), ["upgrade must run as root (use sudo)"]);

  const foreign = new UpgradeHost();
  foreign.files.set(STATE_PATH, JSON.stringify({ components: {} }));
  assertEquals(await refused(foreign), ["n8n was not installed by n8c on this host"]);

  const broken = new UpgradeHost();
  broken.files.delete(PKG);
  const p = await refused(broken);
  assertEquals(p.length, 1);
  assertStringIncludes(p[0], `cannot read the installed n8n version from ${PKG}`);
  assertStringIncludes(p[0], "n8c ctl rollback");

  const damaged = new UpgradeHost();
  damaged.files.set(STATE_PATH, "{");
  assertEquals(await refused(damaged), [`state file ${STATE_PATH} is not valid JSON`]);

  // A failure that is not an Error is shown as it is.
  const odd = new UpgradeHost();
  const read = odd.readFile.bind(odd);
  odd.readFile = (p) => p === STATE_PATH ? Promise.reject("EIO") : read(p);
  assertEquals(await refused(odd), ["EIO"]);
});

test("upgrade refuses a config whose n8n.version is not the installed one", async () => {
  const r = new UpgradeHost(FROM, yamlAt(TO));
  assertEquals(await refused(r), [
    `n8n.version in ${DEFAULT_CONFIG_PATH} is ${TO}, but n8n ${FROM} is installed; set it ` +
    `back to ${FROM} (upgrade writes the new version there itself)`,
  ]);
});

test("upgrade refuses the installed version, an older one, and a major without the flag", async () => {
  assertEquals(await refused(new UpgradeHost(), { target: FROM }), [
    `n8n ${FROM} is installed already`,
  ]);
  const older = await refused(new UpgradeHost(), { target: "2.48.0" });
  assertEquals(older.length, 1);
  assertStringIncludes(older[0], "n8n 2.48.0 is older than the installed 2.49.9");
  assertStringIncludes(older[0], "`n8c ctl rollback`");
  const major = await refused(new UpgradeHost(), { target: "3.0.1" });
  assertEquals(major, [
    "n8n 3.0.1 is a new major version (2.49.9 is installed); read n8n's release notes for " +
    "3.0, then run again with --allow-major",
  ]);
  // Ten is newer than nine: numbers, not text.
  const r = new UpgradeHost();
  r.responses.set(npmVersionUrl("2.100.0"), registryAnswer("2.100.0"));
  const res = await upgrade(r, { target: "2.100.0", dryRun: true });
  assertEquals(res.code, 0, res.lines.join("\n"));
});

test("upgrade refuses a target older than 2.49.0", async () => {
  const problems = await refused(new UpgradeHost("2.40.3"), { target: "2.48.8" });
  assertEquals(problems[0], "n8n 2.48.8 is older than 2.49.0, the oldest n8n that n8c ctl supports");
  const lines = (await upgrade(new UpgradeHost("2.40.3"), { target: "2.49.0", dryRun: true })).lines;
  assert(!lines.some((l) => l.includes("the oldest n8n")), lines.join("\n"));
});

test("upgrade refuses a target that is not an exact version", async () => {
  assertEquals(await refused(new UpgradeHost(), { target: "2.50" }), [
    "2.50 is not an exact version like 2.50.16",
    `cannot write n8n.version into ${DEFAULT_CONFIG_PATH}: 2.50 is not an exact version like ` +
    "2.50.16",
  ]);
});

test("upgradePreflight cannot compare an installed version that is not exact", async () => {
  // Only a config built in code gets here: a config file takes exact versions only.
  const odd = "2.50.0-exp.1";
  const r = new UpgradeHost();
  r.files.set(PKG, JSON.stringify({ version: odd, engines: { node: ">=24.0.0" } }));
  r.responses.set(npmVersionUrl(odd), registryAnswer(odd));
  const ctx = ctxOn(r);
  ctx.cfg.n8n.version = odd;
  const plan = await upgradePreflight(ctx, TO, { allowMajor: false, steps: [] });
  assertEquals(plan.problems, [`cannot read the installed n8n version "${odd}"`]);
  assertEquals(plan.from, odd);
});

test("--allow-major lets a new major through", async () => {
  const r = new UpgradeHost();
  r.responses.set(npmVersionUrl("3.0.1"), registryAnswer("3.0.1"));
  const res = await upgrade(r, { target: "3.0.1", allowMajor: true, dryRun: true });
  assertEquals(res.code, 0, res.lines.join("\n"));
});

test("upgrade refuses a version the registry does not have or cannot tell", async () => {
  const missing = new UpgradeHost();
  missing.responses.set(npmVersionUrl(TO), { status: 404, body: "{}" });
  assertEquals(await refused(missing), [`n8n ${TO} is not in the npm registry`]);

  const offline = new UpgradeHost();
  offline.responses.set(npmVersionUrl(TO), { status: 0, body: "connection refused" });
  const p = await refused(offline);
  assertEquals(p.length, 1);
  assertStringIncludes(p[0], "connection refused");
});

test("upgrade refuses a host without Node.js", async () => {
  const r = new UpgradeHost();
  r.node = null;
  assertEquals(await refused(r), ["Node.js is not installed; run `n8c ctl install` first"]);
});

test("upgrade refuses a version that needs another Node.js major", async () => {
  const r = new UpgradeHost();
  r.responses.set(npmVersionUrl(TO), registryAnswer(TO, ">=22.0.0 <23"));
  assertEquals(await refused(r), [
    `n8n ${TO} needs Node.js 22 (>=22.0.0 <23), but Node.js v24.1.0 is installed; switching ` +
    "Node.js majors is not supported by this n8c",
  ]);
});

test("upgrade refuses a host that does not match the config and lists the steps", async () => {
  const done: Step = {
    name: "fine",
    check: () => Promise.resolve({ state: "done" }),
    apply: () => Promise.reject(new Error("never")),
  };
  const needed: Step = {
    name: "n8n unit",
    check: () => Promise.resolve({ state: "needed", reason: "the unit differs" }),
    apply: () => Promise.reject(new Error("never")),
  };
  const broken: Step = {
    name: "Node.js from NodeSource",
    check: () => Promise.reject(new Error("cannot read the output of node --version")),
    apply: () => Promise.reject(new Error("never")),
  };
  assertEquals(await refused(new UpgradeHost(), { steps: [done, needed, broken] }), [
    'install step "n8n unit" is not done: the unit differs',
    'install step "Node.js from NodeSource": cannot read the output of node --version',
    "the host does not match the config; run `n8c ctl install` first (`n8c ctl install " +
    "--dry-run` shows what it would change)",
  ]);
});

test("upgrade passes install's preflight refusals through", async () => {
  const r = new UpgradeHost();
  r.on("/usr/local/bin/qdrant --version", { stdout: "qdrant 1.17.0\n" });
  const p = await refused(r);
  assertEquals(p.length, 1, p.join("\n"));
  assertStringIncludes(p[0], "qdrant 1.17.0 is installed but the config says 1.18.1");
});

test("hostProblems runs the real install steps' checks", async () => {
  // A fresh-looking host: nothing of the install is done, so the steps are listed.
  const r = new UpgradeHost();
  const p = await hostProblems(ctxOn(r));
  assert(p.length > 1, p.join("\n"));
  assertEquals(
    p.at(-1),
    "the host does not match the config; run `n8c ctl install` first (`n8c ctl install " +
      "--dry-run` shows what it would change)",
  );
  assertEquals(r.changes(), []);
});

test("upgrade refuses when a backup could not run, the role cannot dump, or disk is short", async () => {
  const qdrant = new UpgradeHost();
  qdrant.responses.set("GET http://127.0.0.1:6333/readyz", { status: 503, body: "" });
  assertEquals(await refused(qdrant), ["qdrant is not ready"]);

  const dump = new UpgradeHost();
  dump.on(/^pg_dump .*--schema-only/, { code: 1, stderr: "permission denied for table x" });
  const p = await refused(dump);
  assertEquals(p.length, 1);
  assertStringIncludes(p[0], "pg_dump --schema-only as n8n_user fails");
  assertStringIncludes(p[0], "permission denied for table x");

  const disk = new UpgradeHost();
  disk.on(/^df -Pk /, { stdout: DF(1_000_000) });
  const d = await refused(disk);
  assertEquals(d.length, 1);
  assertStringIncludes(d[0], "not enough free disk on / for the upgrade");
  assertStringIncludes(d[0], "/usr/lib/node_modules");
  assertStringIncludes(d[0], "/var/tmp");
});

test("upgrade refuses when it cannot measure the disk, or cannot read the config", async () => {
  const du = new UpgradeHost();
  du.on(/^du -sk /, { code: 1, stderr: "du: cannot read directory" });
  const p = await refused(du);
  assertEquals(p.length, 1);
  assertStringIncludes(p[0], "cannot check the free disk: du -sk ");
  assertStringIncludes(p[0], "du: cannot read directory");

  const config = new UpgradeHost();
  config.denied.add(DEFAULT_CONFIG_PATH);
  assertEquals(await refused(config), [
    `cannot write n8n.version into ${DEFAULT_CONFIG_PATH}: permission denied`,
  ]);
});

test("upgrade refuses a config whose version line it cannot edit", async () => {
  const yaml = yamlAt(FROM).replace(`version: ${FROM}`, `version: &v ${FROM}`);
  const p = await refused(new UpgradeHost(FROM, yaml));
  assertEquals(p.length, 1);
  assertStringIncludes(p[0], `cannot write n8n.version into ${DEFAULT_CONFIG_PATH}: `);
});

test("a failure at the stop or in the backup changes nothing and starts n8n again", async () => {
  const stop = new UpgradeHost().on("systemctl stop n8n", { code: 1, stderr: "denied" });
  let res = await upgrade(stop);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-2), [
    'ERROR upgrade failed at "n8n: stop": systemctl stop n8n exited 1: denied',
    "ERROR nothing was changed; n8n was started again",
  ]);
  assertEquals(stop.lastUpgrade(), undefined);

  const down = new UpgradeHost()
    .on("systemctl stop n8n", { code: 1, stderr: "denied" })
    .on("systemctl start n8n", { code: 1, stderr: "denied" });
  res = await upgrade(down);
  assertEquals(res.code, 1);
  assertEquals(
    res.lines.at(-1),
    "ERROR nothing was changed, but n8n did not start again: run systemctl start n8n",
  );

  const dump = new UpgradeHost().on(/^pg_dump .* -Fc /, { code: 1, stderr: "disk full" });
  res = await upgrade(dump);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-2), [
    "ERROR nothing was changed; n8n was started again",
    `ERROR backup incomplete: ${F}`,
  ]);
  assert(dump.calls.some((c) => c.line === "systemctl start n8n"));
  assertEquals(dump.lastUpgrade(), undefined);
  assertEquals(dump.installed(), FROM);
  assertEquals(dump.files.get(DEFAULT_CONFIG_PATH), yamlAt(FROM));
});

test("a failed npm that left the old package starts the old n8n again", async () => {
  const r = new UpgradeHost();
  r.npmInstalls = null;
  const res = await upgrade(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-2), [
    `ERROR upgrade failed at "${NPM}": sh -c umask 022 && exec "$@" sh npm install -g ` +
    `n8n@${TO} exited 1 (attempt 3): npm ERR! network`,
    `ERROR n8n ${FROM} is unchanged; what changed: the backup ${NAME}; n8n was started again`,
  ]);
  assertEquals(res.lines.filter((l) => l.startsWith("npm install failed")).length, 2);
  assertEquals(r.installed(), FROM);
  assertEquals(r.files.get(DEFAULT_CONFIG_PATH), yamlAt(FROM));
  assertEquals(r.lastUpgrade()?.result, "failed");
  assert(r.calls.at(-1)?.line === "systemctl start n8n");
});

test("a failed Node.js update says that Node.js may have changed", async () => {
  const r = new UpgradeHost();
  r.responses.set(npmVersionUrl(TO), registryAnswer(TO, ">=24.5.0"));
  r.aptNode = "v24.4.0"; // apt brings a release that is still too old
  const res = await upgrade(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-2), [
    'ERROR upgrade failed at "Node.js: newest 24.x (n8n needs >=24.5.0)": Node.js v24.4.0 is ' +
    "installed now, which does not satisfy >=24.5.0",
    `ERROR n8n ${FROM} is unchanged; what changed: the backup ${NAME} and perhaps Node.js (see ` +
    "node --version); n8n was started again",
  ]);
  assertEquals(r.lastUpgrade()?.result, "failed");
});

test("an npm that changed the package points to rollback", async () => {
  const r = new UpgradeHost();
  r.npmInstalls = "2.50.15";
  const res = await upgrade(r);
  assertEquals(res.code, 1);
  assert(res.lines.includes(
    `ERROR upgrade failed at "${NPM}": npm installed n8n 2.50.15, ` +
      `expected ${TO}`,
  ));
  const at = res.lines.indexOf("ERROR changed so far:");
  assertEquals(res.lines.slice(at), [
    "ERROR changed so far:",
    "ERROR   n8n: stop",
    ...BACKUP_RUNS.map((l) => `ERROR   ${l.slice(6)}`),
    `ERROR   ${STATE_ACTION}`,
    `ERROR   ${NPM} (part of it)`,
    ROLLBACK,
  ]);
  assert(!r.calls.some((c) => c.line === "systemctl start n8n"), "n8n is left stopped");
  assertEquals(r.lastUpgrade()?.result, "failed");
});

test("an n8n that fails to start after the upgrade points to rollback", async () => {
  const r = new UpgradeHost();
  r.ready = false;
  r.n8nState = "failed";
  const res = await upgrade(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-4), [
    `ERROR   ${STATE_ACTION}`,
    `ERROR   ${NPM}`,
    `ERROR   ${CONFIG}`,
    ROLLBACK,
  ]);
  assert(res.lines.includes(
    'ERROR upgrade failed at "n8n: start and wait until ready": n8n.service failed; see ' +
      "`journalctl -u n8n`",
  ));
  assertEquals(r.installed(), TO);
  assertEquals(r.files.get(DEFAULT_CONFIG_PATH), yamlAt(TO));
  assertEquals(r.lastUpgrade()?.result, "failed");
});

test("an n8n still migrating at the deadline is not called a failure", async () => {
  const r = new UpgradeHost();
  r.ready = false; // active, no restarts, not answering yet
  const res = await upgrade(r);
  assertEquals(res.code, 1);
  assertEquals(
    res.lines.at(-1),
    `ERROR n8n ${TO} is installed and still migrating the ` +
      "database: not ready after 0 s, and the unit still runs. Follow it with `journalctl -u n8n " +
      "-f`, run `n8c ctl status` once it is ready, and roll back (sudo n8c ctl rollback) only if it " +
      "does not become ready",
  );
  assertEquals(r.lastUpgrade()?.result, "running");
});

test("a signal during the backup stops before the next action and changes nothing", async () => {
  const r = new UpgradeHost();
  const res = await upgrade(r, { watch: signalDuring("postgres: db.dump", "SIGINT") });
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-3), [
    'ERROR upgrade failed at "n8n files: etc-n8n.tar.gz, var-lib-n8n.tar.gz": stopped by ' +
    "SIGINT before this action",
    "ERROR nothing was changed; n8n was started again",
    `ERROR backup incomplete: ${F}`,
  ]);
  assertEquals(r.lastUpgrade(), undefined);
});

test("a signal during npm stops before the config and points to rollback", async () => {
  const r = new UpgradeHost();
  const res = await upgrade(r, { watch: signalDuring(NPM) });
  assertEquals(res.code, 1);
  assert(res.lines.includes(
    `ERROR upgrade failed at "${CONFIG}": stopped by SIGTERM before ` +
      "this action",
  ));
  assertEquals(res.lines.slice(-2), [`ERROR   ${NPM}`, ROLLBACK]);
  assertEquals(r.installed(), TO);
  assertEquals(r.files.get(DEFAULT_CONFIG_PATH), yamlAt(FROM));
});

test("a signal during the state record leaves the old n8n, not a stopped one", async () => {
  const r = new UpgradeHost();
  const res = await upgrade(r, { watch: signalDuring(STATE_ACTION) });
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-2), [
    `ERROR upgrade failed at "${NPM}": stopped by SIGTERM before this action`,
    `ERROR n8n ${FROM} is unchanged; what changed: the backup ${NAME}; n8n was started again`,
  ]);
  assertEquals(r.lastUpgrade()?.result, "failed");
  assert(r.files.has(BIN));
});

test("an n8n still migrating after the default 30 minutes is not called a failure", async () => {
  const r = new UpgradeHost();
  r.ready = false; // active, no restarts, not answering yet
  // Each readiness probe moves the clock on by 31 minutes: the default deadline passes at once.
  const realNow = Date.now;
  let offset = 0;
  const fetch = r.fetch.bind(r);
  r.fetch = (url, opts) => {
    if (url === READY) offset += 31 * 60_000;
    return fetch(url, opts);
  };
  Date.now = () => realNow() + offset;
  let res;
  try {
    res = await upgrade(r, { defaultTimeout: true });
  } finally {
    Date.now = realNow;
  }
  assertEquals(res.code, 1);
  assertStringIncludes(
    res.lines.at(-1)!,
    `ERROR n8n ${TO} is installed and still migrating the database: not ready after 30 minutes, `,
  );
  assertEquals(r.lastUpgrade()?.result, "running");
});

test("an upgrade whose result cannot be recorded still completes and says so", async () => {
  const r = new UpgradeHost();
  let full = false;
  const write = r.writeFile.bind(r);
  r.writeFile = (p, content, opts) =>
    full && p === STATE_PATH
      ? Promise.reject(new Error("No space left on device"))
      : write(p, content, opts);
  const watch: ActionWatch = {
    starting(name) {
      if (name === "n8n: start and wait until ready") full = true;
    },
    stopRequested: () => null,
  };
  const res = await upgrade(r, { watch });
  assertEquals(upToStatus(res.lines).slice(-4), [
    "run   n8n: start and wait until ready",
    "ERROR could not record the upgrade's result in the state file: No space left on device",
    "backup holds: made 2026-12-13T03:00:00.000Z with n8n 2.49.9: db.dump 1 MB (the database was 8 MB), etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 1 MB, qdrant.snapshot 1 MB",
    `upgrade complete: n8n ${TO} (was ${FROM}); backup ${NAME}`,
  ]);
  assertEquals(r.installed(), TO);
  assertEquals(r.lastUpgrade()?.result, "running");
});

test("an error from outside the actions propagates and is not reported as a failed upgrade", async () => {
  const r = new UpgradeHost();
  const watch: ActionWatch = {
    starting(name) {
      if (name === "n8n: stop") throw new Error("the watch broke");
    },
    stopRequested: () => null,
  };
  const log = new MemoryLogger();
  await assertRejects(
    () =>
      runUpgrade(ctxOn(r, log), TO, {
        allowMajor: false,
        dryRun: false,
        version: "0.4.0",
        n8nReadyTimeoutMs: 50,
        watch,
        steps: [],
      }),
    Error,
    "the watch broke",
  );
  assert(!log.lines.some((l) => l.startsWith("ERROR upgrade failed")), log.lines.join("\n"));
  assertEquals(r.changes(), []);
  assertEquals(r.lastUpgrade(), undefined);
});

test("an upgrade without the qdrant block backs up and checks without qdrant", async () => {
  const r = new UpgradeHost(FROM, yamlAt(FROM, YAML_NO_QDRANT));
  r.responses.delete("GET http://127.0.0.1:6333/readyz");
  const res = await upgrade(r);
  assert(res.lines.includes(`upgrade complete: n8n ${TO} (was ${FROM}); backup ${NAME}`));
  assertEquals(
    upToStatus(res.lines).filter((l) => l.startsWith("run")).slice(1, 5),
    BACKUP_RUNS.filter((l) => !l.includes("qdrant")),
  );
  assert(!res.lines.some((l) => l.includes("qdrant")), res.lines.join("\n"));
  assert(!r.calls.some((c) => c.line.includes("qdrant")));
  assert(!r.fetchLog.some((f) => f.url.includes(":6333")));
});

test("a file that only has the old name in its comments does not stop an upgrade", async () => {
  const step = (r: Awaited<ReturnType<Step["check"]>>): Step => ({
    name: "n8n env file",
    check: () => Promise.resolve(r),
    apply: () => Promise.reject(new Error("not here")),
  });
  const steps = [step({ state: "needed", reason: "only the name", nameOnly: true })];
  assertEquals(await hostProblems(ctxOn(new UpgradeHost()), steps), []);
  steps.push(step({ state: "needed", reason: "another port" }));
  assertStringIncludes((await hostProblems(ctxOn(new UpgradeHost()), steps))[0], "another port");
});
