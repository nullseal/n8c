import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "./helpers/assert.ts";
import type { ActionWatch } from "../../src/ctl/core/action.ts";
import { DEFAULT_CONFIG_PATH } from "../../src/ctl/core/config.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import { STATE_PATH, type UpgradeRecord } from "../../src/ctl/core/state.ts";
import { HOLD_PATH, UNFINISHED_PATH, unfinishedLines } from "../../src/ctl/core/unfinished.ts";
import { runRollback } from "../../src/ctl/commands/rollback.ts";
import { npmVersionUrl } from "../../src/ctl/modules/system.ts";
import { QDRANT_STORAGE } from "../../src/ctl/templates/qdrant.ts";
import {
  ctxOn,
  DIR,
  FROM,
  KEY,
  manifestOf,
  PKG,
  PW,
  registryAnswer,
  signalDuring,
  SMTP_PW,
  TO,
  UpgradeHost,
  upToStatus,
  yamlAt,
  YAML_NO_QDRANT,
} from "./helpers/upgrade-host.ts";

const NAME = `20261212T023000Z_${FROM}`;
const F = `${DIR}/${NAME}`;
const TS = "20261213t030000z";
const FILES = ["db.dump", "etc-n8n.tar.gz", "var-lib-n8n.tar.gz", "qdrant.snapshot"];
const NPM = `n8n: npm install -g n8n@${FROM}`;
const CONFIG = `config: n8n.version ${FROM} in ${DEFAULT_CONFIG_PATH}`;
const TAKEN = `NOTE ${NAME} was taken at 2026-12-12T02:30:00Z: what n8n and qdrant stored after ` +
  "that is lost";
const RECORD: UpgradeRecord = {
  from: FROM,
  to: TO,
  backup: NAME,
  startedAt: "2026-12-12T02:30:00Z",
  finishedAt: "2026-12-12T02:40:00Z",
  result: "complete",
};
const DATA_RUNS = [
  `run   postgres: keep n8n as n8n_pre_restore_${TS}, restore db.dump into a new n8n`,
  `run   n8n files: keep /etc/n8n as /etc/n8n.pre-restore-${TS}, unpack etc-n8n.tar.gz`,
  `run   n8n files: keep /var/lib/n8n as /var/lib/n8n.pre-restore-${TS}, unpack var-lib-n8n.tar.gz`,
  "run   qdrant: stop",
  `run   qdrant: keep ${QDRANT_STORAGE} as ${QDRANT_STORAGE}.pre-restore-${TS}, start from an empty one`,
  "run   qdrant: load qdrant.snapshot",
  "run   qdrant: start",
  "run   postgres: password of n8n_user from the restored /etc/n8n/n8n.env",
];

/** A host after an upgrade from FROM to TO, with the upgrade's backup and its record. */
async function upgraded(opts: { record?: boolean } = {}): Promise<UpgradeHost> {
  const r = await new UpgradeHost(TO).withVerifier();
  r.files.set(`${F}/manifest.json`, manifestOf(FROM));
  for (const f of FILES) r.files.set(`${F}/${f}`, f); // size = name length, as in the manifest
  if (opts.record ?? true) r.setLastUpgrade(RECORD);
  return r;
}

async function rollback(
  r: UpgradeHost,
  opts: { name?: string | null; dryRun?: boolean; watch?: ActionWatch } = {},
) {
  const log = new MemoryLogger();
  const code = await runRollback(ctxOn(r, log), opts.name ?? null, {
    dryRun: opts.dryRun ?? false,
    n8nReadyTimeoutMs: 50,
    npm: { attempts: 2, retryDelayMs: 1 },
    watch: opts.watch,
  });
  return { code, lines: log.lines };
}

test("rollback takes the last upgrade's backup, reinstalls its n8n and restores its data", async () => {
  const r = await upgraded();
  const res = await rollback(r);
  assertEquals(upToStatus(res.lines), [
    `rollback to n8n ${FROM} from ${NAME}`,
    TAKEN,
    "preflight passed",
    `rollback from ${F}`,
    "backup holds: made 2026-12-12T02:30:00Z with n8n 2.49.9: db.dump 1 MB, etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 1 MB, qdrant.snapshot 1 MB",
    "run   n8n: stop",
    `run   ${NPM}`,
    `run   ${CONFIG}`,
    ...DATA_RUNS,
    "run   n8n: start and wait until ready",
    `rollback complete: n8n ${FROM} from ${NAME}`,
    `kept  the old database as n8n_pre_restore_${TS}: remove with: runuser -u postgres -- psql -c "DROP DATABASE n8n_pre_restore_${TS}"`,
    `kept  /etc/n8n.pre-restore-${TS}: remove with: rm -rf /etc/n8n.pre-restore-${TS}`,
    `kept  /var/lib/n8n.pre-restore-${TS}: remove with: rm -rf /var/lib/n8n.pre-restore-${TS}`,
    `kept  ${QDRANT_STORAGE}.pre-restore-${TS}: remove with: rm -rf ${QDRANT_STORAGE}.pre-restore-${TS}`,
  ]);
  assertEquals(r.installed(), FROM);
  assert(res.lines.some((l) => /^OK +n8n version +2\.49\.9/.test(l)), res.lines.join("\n"));
  assertEquals(r.files.get(DEFAULT_CONFIG_PATH), yamlAt(FROM));
  assertEquals(r.fileOptions.get(DEFAULT_CONFIG_PATH), { mode: 0o640, owner: "root:adm" });
  assertEquals(r.lastUpgrade(), { ...RECORD, rolledBackAt: "2026-12-13T03:00:00.000Z" });
  // The package goes in before any data is touched.
  const at = (re: RegExp) => r.calls.findIndex((c) => re.test(c.line));
  assert(at(/^sh .* n8n@2\.49\.9$/) < at(/^pg_restore /));
  for (const secret of [PW, KEY, SMTP_PW]) {
    assert(r.calls.every((c) => !c.line.includes(secret)));
    assert(res.lines.every((l) => !l.includes(secret)));
  }
});

test("a rollback needs neither backup.schedule nor backup.keep", async () => {
  const r = (await upgraded()).byHand();
  const res = await rollback(r);
  assert(
    res.lines.includes(`rollback complete: n8n ${FROM} from ${NAME}`),
    res.lines.join("\n"),
  );
  assertEquals(r.installed(), FROM);
  assertEquals(ctxOn(r).cfg.backup, { directory: DIR });
  assert(!r.calls.some((c) => c.line.includes("n8nctl-backup")));
});

test("rollback BACKUP of the installed version only restores the data", async () => {
  const r = await new UpgradeHost(FROM).withVerifier();
  r.files.set(`${F}/manifest.json`, manifestOf(FROM));
  for (const f of FILES) r.files.set(`${F}/${f}`, f);
  const res = await rollback(r, { name: NAME });
  const runs = upToStatus(res.lines).filter((l) => l.startsWith("run"));
  assertEquals(runs, ["run   n8n: stop", ...DATA_RUNS, "run   n8n: start and wait until ready"]);
  // engines.node came from the installed package, so the registry was not asked.
  assert(!r.fetchLog.some((f) => f.url.startsWith("https://registry.npmjs.org/")));
  assertEquals(r.lastUpgrade(), undefined);
});

test("a rollback dry run checks everything and changes nothing", async () => {
  const r = await upgraded();
  const before = new Map(r.files);
  // No timeout given: the plan has the default wait of 30 minutes, which a dry run never starts.
  const log = new MemoryLogger();
  const res = { code: await runRollback(ctxOn(r, log), null, { dryRun: true }), lines: log.lines };
  assertEquals(res.code, 0, res.lines.join("\n"));
  assertEquals(res.lines.slice(0, 8), [
    `rollback to n8n ${FROM} from ${NAME}`,
    TAKEN,
    "preflight passed",
    `rollback from ${F} (dry run)`,
    "backup holds: made 2026-12-12T02:30:00Z with n8n 2.49.9: db.dump 1 MB, etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 1 MB, qdrant.snapshot 1 MB",
    "would n8n: stop",
    `would ${NPM}`,
    `would ${CONFIG}`,
  ]);
  assertEquals(res.lines.at(-1), "dry run: nothing changed");
  assertEquals(r.files, before);
  assertEquals(r.changes(), []);
});

async function refused(r: UpgradeHost, name: string | null = null): Promise<string[]> {
  const before = new Map(r.files);
  const res = await rollback(r, { name });
  assertEquals(res.code, 1, res.lines.join("\n"));
  assertEquals(res.lines.at(-1), "ERROR rollback stopped before changing anything");
  assertEquals(r.files, before);
  assertEquals(r.changes(), []);
  return res.lines.filter((l) => l.startsWith("ERROR preflight: "))
    .map((l) => l.slice("ERROR preflight: ".length));
}

test("rollback without BACKUP needs a recorded upgrade whose backup is still there", async () => {
  const none = await upgraded({ record: false });
  assertEquals(await refused(none), [
    "no upgrade is recorded on this host; name the backup to go back to (sudo n8c " +
    `ctl rollback BACKUP); complete backups: ${NAME}`,
  ]);
  const gone = await upgraded();
  gone.setLastUpgrade({ ...RECORD, backup: "20261201T023000Z_2.48.0" });
  assertEquals(await refused(gone), [
    `20261201T023000Z_2.48.0, the backup of the last upgrade (${FROM} -> ${TO}), is not in ` +
    `${DIR}; name the backup to go back to (sudo n8c ctl rollback BACKUP); complete backups: ` +
    NAME,
  ]);
  const notRoot = (await upgraded()).on("id -u", { stdout: "1000\n" });
  assertEquals(await refused(notRoot), ["rollback must run as root (use sudo)"]);
  const nothing = await upgraded({ record: false });
  nothing.files.set(`${F}/manifest.json`, manifestOf(FROM, { status: "incomplete" }));
  assertEquals(await refused(nothing), [
    "no upgrade is recorded on this host; name the backup to go back to (sudo n8c " +
    "ctl rollback BACKUP); complete backups: none",
  ]);
});

test("rollback without BACKUP reports a state file it cannot read", async () => {
  const damaged = await upgraded();
  damaged.files.set(STATE_PATH, "{");
  assertEquals(await refused(damaged), [`state file ${STATE_PATH} is not valid JSON`]);
  // A failure that is not an Error is shown as it is.
  const odd = await upgraded();
  const read = odd.readFile.bind(odd);
  odd.readFile = (p) => p === STATE_PATH ? Promise.reject("EIO") : read(p);
  assertEquals(await refused(odd), ["EIO"]);
});

test("rollback refuses a backup whose manifest is gone, before it asks npm", async () => {
  const r = await upgraded();
  r.files.delete(`${F}/manifest.json`);
  assertEquals(await refused(r), [`${F}/manifest.json is missing`]);
  assert(!r.fetchLog.some((f) => f.url.startsWith("https://registry.npmjs.org/")));
});

test("rollback refuses what restore refuses, checked against the version it installs", async () => {
  const r = await upgraded();
  r.on(/^sha256sum .*db\.dump$/, { stdout: `${"b".repeat(64)}  f\n` });
  assertEquals(await refused(r), [`${F}/db.dump does not match its sha256 in the manifest`]);
  assertEquals(await refused(await upgraded(), "not-a-backup"), [
    `not-a-backup is not a backup in ${DIR}; complete backups: ${NAME}`,
  ]);
});

test("rollback refuses a missing live database in its own words", async () => {
  const r = await upgraded();
  r.on(/^psql .*SELECT 1 FROM pg_database WHERE datname = /, { stdout: "\n" });
  assertEquals(await refused(r), [
    "the database n8n is missing, and the rollback needs one to put aside; run " +
    "`systemctl stop n8n`, then `n8c ctl install`, which creates it empty and starts n8n on it, " +
    "then run the rollback again right away",
  ]);
});

test("rollback refuses a backup of a newer n8n and points to upgrade", async () => {
  const r = await new UpgradeHost(FROM).withVerifier();
  const newer = `20261214T023000Z_${TO}`;
  r.files.set(`${DIR}/${newer}/manifest.json`, manifestOf(TO));
  for (const f of FILES) r.files.set(`${DIR}/${newer}/${f}`, f);
  assertEquals(await refused(r, newer), [
    `${newer} is of n8n ${TO}, newer than the installed ${FROM}; to move to a newer n8n, run ` +
    `\`n8c ctl upgrade ${TO}\``,
  ]);
});

test("rollback refuses when the installed Node.js does not suit the old n8n", async () => {
  const r = await upgraded();
  r.responses.set(npmVersionUrl(FROM), registryAnswer(FROM, ">=22.0.0 <23"));
  assertEquals(await refused(r), [
    `n8n ${FROM} needs Node.js 22 (>=22.0.0 <23), but Node.js v24.1.0 is installed; a ` +
    "rollback leaves Node.js as it is",
  ]);
});

test("rollback refuses when the registry cannot give the old version", async () => {
  const r = await upgraded();
  r.responses.set(npmVersionUrl(FROM), { status: 404, body: "{}" });
  assertEquals(await refused(r), [`n8n ${FROM} is not in the npm registry`]);
});

test("rollback refuses a config it cannot edit, and short disk for npm and the restore", async () => {
  const yaml = yamlAt(TO).replace(`version: ${TO}`, `version: &v ${TO}`);
  const r = await new UpgradeHost(TO, yaml).withVerifier();
  r.files.set(`${F}/manifest.json`, manifestOf(FROM));
  for (const f of FILES) r.files.set(`${F}/${f}`, f);
  r.setLastUpgrade(RECORD);
  const p = await refused(r);
  assertEquals(p.length, 1);
  assertStringIncludes(p[0], `cannot write n8n.version into ${DEFAULT_CONFIG_PATH}: `);

  const disk = await upgraded();
  disk.on(/^df -Pk /, {
    stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n" +
      "/dev/vda1 25000000 1 1000000 9% /\n",
  });
  const d = await refused(disk);
  assertEquals(d.length, 1);
  assertStringIncludes(d[0], "not enough free disk on / for the rollback");
  assertStringIncludes(d[0], "/usr/lib/node_modules");
});

test("a failed npm that left the package as it was changes nothing", async () => {
  const r = await upgraded();
  r.npmInstalls = null;
  const res = await rollback(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.at(-1), "ERROR nothing was changed; n8n was started again");
  assertEquals(r.installed(), TO);
  assertEquals(r.files.get(DEFAULT_CONFIG_PATH), yamlAt(TO));
  assert(!r.calls.some((c) => c.cmd === "pg_restore"));
  assertEquals(r.lastUpgrade(), RECORD);
});

test("an npm that changed the package lists it and how to put it back", async () => {
  const r = await upgraded();
  r.npmInstalls = "2.49.8";
  const res = await rollback(r);
  assertEquals(res.code, 1);
  const at = res.lines.indexOf("ERROR changed so far:");
  assertEquals(res.lines.slice(at), [
    "ERROR changed so far:",
    "ERROR   n8n: stop",
    `ERROR   ${NPM}`,
    "ERROR n8n is kept from starting until the host is put back, also after a reboot",
    "ERROR to put the host back as it was, run as root, in this order:",
    `ERROR   sh -c 'umask 022 && npm install -g n8n@${TO}'`,
    `ERROR   rm -f ${UNFINISHED_PATH} ${HOLD_PATH} && systemctl daemon-reload`,
    "ERROR   systemctl start n8n",
  ]);
});

test("a rollback whose n8n does not start lists every change with its undo line", async () => {
  const r = await upgraded();
  r.ready = false;
  r.n8nState = "failed";
  const res = await rollback(r);
  assertEquals(res.code, 1);
  assert(res.lines.includes(
    'ERROR rollback failed at "n8n: start and wait until ready": n8n.service failed; see ' +
      "`journalctl -u n8n`",
  ));
  const undo = res.lines.slice(
    res.lines.indexOf(
      "ERROR to put the host back as it was, run as root, in this order:",
    ) + 1,
  );
  assertEquals(undo.slice(-4), [
    `ERROR   # in ${DEFAULT_CONFIG_PATH}, set n8n.version back to ${TO}`,
    `ERROR   sh -c 'umask 022 && npm install -g n8n@${TO}'`,
    `ERROR   rm -f ${UNFINISHED_PATH} ${HOLD_PATH} && systemctl daemon-reload`,
    "ERROR   systemctl start n8n",
  ]);
  assertEquals(r.lastUpgrade(), RECORD);
});

test("a signal during the package stops before the data and lists the change", async () => {
  const r = await upgraded();
  const res = await rollback(r, { watch: signalDuring(NPM, "SIGINT") });
  assertEquals(res.code, 1);
  assert(res.lines.includes(
    `ERROR rollback failed at "${CONFIG}": stopped by SIGINT before ` +
      "this action",
  ));
  assert(!r.calls.some((c) => c.cmd === "pg_restore"));
  assertEquals(res.lines.slice(-3), [
    `ERROR   sh -c 'umask 022 && npm install -g n8n@${TO}'`,
    `ERROR   rm -f ${UNFINISHED_PATH} ${HOLD_PATH} && systemctl daemon-reload`,
    "ERROR   systemctl start n8n",
  ]);
});

test("rollback puts back the n8n of a backup when the installed package cannot be read", async () => {
  const r = await upgraded();
  r.files.delete(PKG);
  const res = await rollback(r);
  assertEquals(upToStatus(res.lines).filter((l) => l.startsWith("run")), [
    "run   n8n: stop",
    `run   ${NPM}`,
    `run   ${CONFIG}`,
    ...DATA_RUNS,
    "run   n8n: start and wait until ready",
  ]);
  assert(res.lines.includes(`rollback complete: n8n ${FROM} from ${NAME}`), res.lines.join("\n"));
  assertEquals(r.installed(), FROM);
  assertEquals(r.files.get(DEFAULT_CONFIG_PATH), yamlAt(FROM));
  assertEquals(r.lastUpgrade(), { ...RECORD, rolledBackAt: "2026-12-13T03:00:00.000Z" });
});

test("rollback to the installed version reads engines.node from the installed package", async () => {
  const bare = await new UpgradeHost(FROM).withVerifier();
  bare.files.set(`${F}/manifest.json`, manifestOf(FROM));
  for (const f of FILES) bare.files.set(`${F}/${f}`, f);
  bare.files.set(PKG, JSON.stringify({ version: FROM }));
  assertEquals(await refused(bare, NAME), [`cannot read engines.node from ${PKG}: it is missing`]);

  // The package read once for its version, then not again (npm replacing it meanwhile).
  const gone = await new UpgradeHost(FROM).withVerifier();
  gone.files.set(`${F}/manifest.json`, manifestOf(FROM));
  for (const f of FILES) gone.files.set(`${F}/${f}`, f);
  const read = gone.readFile.bind(gone);
  let reads = 0;
  gone.readFile = (p) =>
    p === PKG && ++reads > 1 ? Promise.reject(new Error("input/output error")) : read(p);
  assertEquals(await refused(gone, NAME), [
    `cannot read engines.node from ${PKG}: input/output error`,
  ]);
});

test("rollback refuses when it cannot check the disk for npm, or Node.js is missing", async () => {
  const du = await upgraded();
  du.on(/^du -sk /, { code: 1, stderr: "du: cannot read directory" });
  const p = await refused(du);
  assertEquals(p.length, 1);
  assertStringIncludes(p[0], "cannot check the free disk: du -sk /usr/lib/node_modules/n8n");
  assertStringIncludes(p[0], "du: cannot read directory");

  const noNode = await upgraded();
  noNode.node = null;
  assertEquals(await refused(noNode), ["Node.js is not installed; run `n8c ctl install` first"]);
});

test("rollback refuses a config file it cannot read", async () => {
  const r = await upgraded();
  r.denied.add(DEFAULT_CONFIG_PATH);
  assertEquals(await refused(r), [
    `cannot write n8n.version into ${DEFAULT_CONFIG_PATH}: permission denied`,
  ]);
});

test("an error from outside the actions propagates and is not reported as a failed rollback", async () => {
  const r = await upgraded();
  const watch: ActionWatch = {
    starting(name) {
      if (name === "n8n: stop") throw new Error("the watch broke");
    },
    stopRequested: () => null,
  };
  const log = new MemoryLogger();
  await assertRejects(
    () => runRollback(ctxOn(r, log), null, { dryRun: false, n8nReadyTimeoutMs: 50, watch }),
    Error,
    "the watch broke",
  );
  assert(!log.lines.some((l) => l.startsWith("ERROR rollback failed")), log.lines.join("\n"));
  assertEquals(r.changes(), []);
});

test("a rollback that cannot record itself in the state file says so and exits 1", async () => {
  const r = await upgraded();
  const write = r.writeFile.bind(r);
  r.writeFile = (p, content, opts) =>
    p === STATE_PATH ? Promise.reject(new Error("read-only file system")) : write(p, content, opts);
  const res = await rollback(r);
  assertEquals(res.code, 1);
  const lines = upToStatus(res.lines);
  assertEquals(lines.slice(lines.indexOf("run   n8n: start and wait until ready") + 1, -4), [
    "ERROR could not record the rollback in the state file: read-only file system",
    `rollback complete: n8n ${FROM} from ${NAME}`,
  ]);
  assertEquals(r.installed(), FROM);
  assertEquals(r.lastUpgrade(), RECORD);
  assert(res.lines.includes("status:"));
});

test("a rollback killed while npm runs is known, with the version and the config to put back", async () => {
  const r = await upgraded();
  const run = r.run.bind(r);
  // The kill: npm never returns and nothing runs after it, which a watch cannot see either.
  const killed = new Promise<void>((resolve) => {
    r.run = (cmd, args, opts) => {
      if (cmd !== "sh") return run(cmd, args, opts);
      resolve();
      return new Promise(() => {});
    };
  });
  void rollback(r);
  await killed;
  assert(r.files.has(HOLD_PATH));
  const lines = (await unfinishedLines(r))!;
  assertStringIncludes(lines[0], `the rollback to ${NAME}, started at 2026-12-13T03:00:00.000Z, has not`);
  assertEquals(lines.slice(-5), [
    `  # in ${DEFAULT_CONFIG_PATH}, set n8n.version back to ${TO}`,
    `  sh -c 'umask 022 && npm install -g n8n@${TO}'`,
    `  rm -f ${UNFINISHED_PATH} ${HOLD_PATH} && systemctl daemon-reload`,
    "  systemctl start n8n",
    "then run the rollback again, if you still want it",
  ]);
});

test("rollback without the qdrant block leaves qdrant as it is and says so", async () => {
  const r = await new UpgradeHost(TO, yamlAt(TO, YAML_NO_QDRANT)).withVerifier();
  r.files.set(`${F}/manifest.json`, manifestOf(FROM));
  for (const f of FILES) r.files.set(`${F}/${f}`, f);
  r.setLastUpgrade(RECORD);
  const res = await rollback(r);
  assert(res.lines.includes(`rollback complete: n8n ${FROM} from ${NAME}`), res.lines.join("\n"));
  assertEquals(res.lines.slice(0, 4), [
    `rollback to n8n ${FROM} from ${NAME}`,
    `NOTE ${NAME} was taken at 2026-12-12T02:30:00Z: what n8n stored after that is lost`,
    `NOTE ${NAME} holds a qdrant snapshot, but the config has no qdrant block; qdrant is left as it is`,
    "preflight passed",
  ]);
  assert(!upToStatus(res.lines).some((l) => /^(run|kept) .*qdrant/.test(l)));
  assert(!r.calls.some((c) => /qdrant(?!\.snapshot)|systemd-run/.test(c.line)));
  assert(!r.fetchLog.some((f) => f.url.includes(":6333")));
  assertEquals(r.installed(), FROM);
  // The status report too.
  assert(!res.lines.slice(res.lines.indexOf("status:")).some((l) => l.includes("qdrant")));
});

test("rollback to a backup without a qdrant snapshot leaves qdrant as it is and says so", async () => {
  const r = await upgraded();
  const three = FILES.filter((f) => f !== "qdrant.snapshot");
  r.files.delete(`${F}/qdrant.snapshot`);
  r.files.set(
    `${F}/manifest.json`,
    manifestOf(FROM, {
      qdrantVersion: "none",
      qdrantCollections: [],
      files: Object.fromEntries(three.map((f) => [f, { size: f.length, sha256: "a".repeat(64) }])),
    }),
  );
  const res = await rollback(r, { dryRun: true });
  assertEquals(res.code, 0, res.lines.join("\n"));
  assertEquals(res.lines.slice(0, 4), [
    `rollback to n8n ${FROM} from ${NAME}`,
    `NOTE ${NAME} was taken at 2026-12-12T02:30:00Z: what n8n stored after that is lost`,
    `NOTE ${NAME} holds no qdrant snapshot; qdrant is left as it is`,
    "preflight passed",
  ]);
  assert(!res.lines.some((l) => l.startsWith("would qdrant")), res.lines.join("\n"));
});
