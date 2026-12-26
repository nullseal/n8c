import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import type { RunOptions, RunResult } from "../../src/ctl/core/runner.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import { newerVersion, restoreStamp, runRestore } from "../../src/ctl/commands/restore.ts";
import { scramVerifier } from "../../src/ctl/modules/postgres.ts";
import { QDRANT_KEY_PATH, QDRANT_STORAGE } from "../../src/ctl/templates/qdrant.ts";
import { HOLD_PATH, UNFINISHED_PATH, unfinishedLines } from "../../src/ctl/core/unfinished.ts";
import { ctxFor, exampleConfig, noQdrantConfig } from "./helpers/helpers.ts";

const DIR = "/var/backups/n8n";
const NAME = "20261212T023000Z_2.49.9";
const F = `${DIR}/${NAME}`;
const SUM = "a".repeat(64);
const PW = "c0ffee".repeat(8);
const TS = "20261213t030000z";
const FILES = ["db.dump", "etc-n8n.tar.gz", "var-lib-n8n.tar.gz", "qdrant.snapshot"];
const DF = "Filesystem 1024-blocks Used Available Capacity Mounted on\n" +
  "/dev/vda1 25000000 1 20000000 9% /\n";

function manifest(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    formatVersion: 1,
    status: "complete",
    createdAt: "2026-12-12T02:30:00Z",
    n8nctlVersion: "0.3.0",
    n8nVersion: "2.49.9",
    nodeVersion: "24.1.0",
    postgresVersion: "16.4",
    qdrantVersion: "1.18.1",
    database: "n8n",
    n8nRunning: true,
    files: Object.fromEntries(FILES.map((f) => [f, { size: f.length, sha256: SUM }])),
    qdrantCollections: ["docs"],
    warnings: [],
    ...over,
  });
}

/** The question whether the live database is there. */
const EXISTS = /^psql .*SELECT 1 FROM pg_database WHERE datname = '\w+'$/;

/** Unpacking etc-n8n.tar.gz brings back the env file, as the real archive would. */
class RestoreHost extends FakeRunner {
  override run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    if (cmd === "tar" && args[0] === "-xzpf" && args[1].endsWith("/etc-n8n.tar.gz")) {
      this.files.set("/etc/n8n/n8n.env", `DB_POSTGRESDB_PASSWORD=${PW}\n`);
    }
    return super.run(cmd, args, opts);
  }
}

async function host(): Promise<FakeRunner> {
  const r = new RestoreHost();
  r.files.set(STATE_PATH, JSON.stringify({ components: { n8n: { installedAt: "x" } } }));
  r.files.set("/etc/n8n/n8n.env", `DB_POSTGRESDB_PASSWORD=${PW}\n`);
  r.files.set("/var/lib/n8n/config", "{}");
  r.files.set("/usr/lib/node_modules/n8n/package.json", JSON.stringify({ version: "2.49.9" }));
  r.files.set(QDRANT_KEY_PATH, "k");
  r.dirs.set(QDRANT_STORAGE, { mode: 0o750, owner: "qdrant:qdrant" });
  r.files.set(`${F}/manifest.json`, manifest());
  for (const f of FILES) r.files.set(`${F}/${f}`, f); // size = name length, as in the manifest
  const verifier = await scramVerifier(PW);
  r.on("id -u", { stdout: "0\n" }).on("pg_isready -q")
    .on("/usr/local/bin/qdrant --version", { stdout: "qdrant 1.18.1\n" })
    .on(/^sha256sum /, { stdout: `${SUM}  f\n` })
    .on(/^df -Pk /, { stdout: DF })
    .on(/^psql /)
    .on(/^psql .*pg_database_size/, { stdout: "8000000\n" })
    .on(EXISTS, { stdout: "1\n" })
    .on(/^psql .*FROM pg_authid/, { stdout: `1 0 ${verifier}\n` })
    .on(/^(systemctl|systemd-run|cp|chmod|chown|tar|pg_restore|sync|rmdir) /);
  r.responses.set("http://127.0.0.1:6333/readyz", { status: 200, body: "" });
  r.responses.set("http://127.0.0.1:6333/collections", {
    status: 200,
    body: JSON.stringify({ result: { collections: [{ name: "docs" }] } }),
  });
  r.responses.set("http://127.0.0.1:5678/healthz/readiness", { status: 200, body: "" });
  return r;
}

async function restore(
  r: FakeRunner,
  opts: { dbOnly?: boolean; dryRun?: boolean; name?: string; noQdrant?: boolean } = {},
) {
  const log = new MemoryLogger();
  const cfg = opts.noQdrant ? noQdrantConfig() : exampleConfig();
  const code = await runRestore(ctxFor(r, log, cfg), opts.name ?? NAME, {
    dbOnly: opts.dbOnly ?? false,
    dryRun: opts.dryRun ?? false,
    n8nReadyTimeoutMs: 50,
  });
  return { code, lines: log.lines };
}

/** The undo lines of a folder: each acts only while the kept copy is there. */
const folderBack = (path: string) => [
  `ERROR   [ ! -e ${path}.pre-restore-${TS} ] || rm -rf ${path}`,
  `ERROR   [ ! -e ${path}.pre-restore-${TS} ] || mv -T ${path}.pre-restore-${TS} ${path}`,
];
/** An undo line that runs `sql` (quotes escaped for the shell) only while the kept database is there. */
const whenKept = (sql: string, db: string) =>
  `ERROR   printf '%s\\n' "SELECT '${sql}' WHERE EXISTS (SELECT FROM pg_database WHERE ` +
  `datname = '${db}_pre_restore_${TS}') \\gexec" | runuser -u postgres -- psql -X -v ON_ERROR_STOP=1`;
const databaseBack = (db = "n8n") => [
  whenKept(`DROP DATABASE IF EXISTS \\"${db}\\"`, db),
  whenKept(`ALTER DATABASE \\"${db}_pre_restore_${TS}\\" RENAME TO \\"${db}\\"`, db),
];

/** What lets n8n start again. */
const RELEASE = `ERROR   rm -f ${UNFINISHED_PATH} ${HOLD_PATH} && systemctl daemon-reload`;
const HELD = "ERROR n8n is kept from starting until the host is put back, also after a reboot";

const upToStatus = (lines: string[]) => lines.slice(0, lines.indexOf("status:"));

test("restoreStamp and newerVersion", () => {
  assertEquals(restoreStamp(new Date("2026-12-13T03:00:00.123Z")), TS);
  assertEquals(newerVersion("2.50.0", "2.49.9"), true);
  assertEquals(newerVersion("2.49.9", "2.49.9"), false);
  assertEquals(newerVersion("2.49.8", "2.49.9"), false);
  assertEquals(newerVersion("10.0.0", "9.9.9"), true);
  // An unknown version on either side is never "newer".
  assertEquals(newerVersion("2.50.0", null), false);
  assertEquals(newerVersion("2.50.0", "unknown"), false);
  assertEquals(newerVersion("unknown", "2.49.9"), false);
});

test("a full restore runs every action in order and keeps what it replaced", async () => {
  const r = await host();
  const res = await restore(r);
  assertEquals(upToStatus(res.lines), [
    "preflight passed",
    `restore from ${F}`,
    "backup holds: made 2026-12-12T02:30:00Z with n8n 2.49.9: db.dump 1 MB, etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 1 MB, qdrant.snapshot 1 MB",
    "run   n8n: stop",
    `run   postgres: keep n8n as n8n_pre_restore_${TS}, restore db.dump into a new n8n`,
    `run   n8n files: keep /etc/n8n as /etc/n8n.pre-restore-${TS}, unpack etc-n8n.tar.gz`,
    `run   n8n files: keep /var/lib/n8n as /var/lib/n8n.pre-restore-${TS}, unpack var-lib-n8n.tar.gz`,
    "run   qdrant: stop",
    `run   qdrant: keep ${QDRANT_STORAGE} as ${QDRANT_STORAGE}.pre-restore-${TS}, start from an empty one`,
    "run   qdrant: load qdrant.snapshot",
    "run   qdrant: start",
    "run   postgres: password of n8n_user from the restored /etc/n8n/n8n.env",
    "run   n8n: start and wait until ready",
    `restore complete from ${NAME}`,
    `kept  the old database as n8n_pre_restore_${TS}: remove with: runuser -u postgres -- psql -c "DROP DATABASE n8n_pre_restore_${TS}"`,
    `kept  /etc/n8n.pre-restore-${TS}: remove with: rm -rf /etc/n8n.pre-restore-${TS}`,
    `kept  /var/lib/n8n.pre-restore-${TS}: remove with: rm -rf /var/lib/n8n.pre-restore-${TS}`,
    `kept  ${QDRANT_STORAGE}.pre-restore-${TS}: remove with: rm -rf ${QDRANT_STORAGE}.pre-restore-${TS}`,
  ]);
  assert(r.calls.every((c) => !c.line.includes(PW)));
});

test("--db-only touches neither the files nor qdrant", async () => {
  const r = await host();
  r.files.delete(`${F}/qdrant.snapshot`); // not needed for --db-only
  const res = await restore(r, { dbOnly: true });
  assertEquals(upToStatus(res.lines).filter((l) => l.startsWith("run")), [
    "run   n8n: stop",
    `run   postgres: keep n8n as n8n_pre_restore_${TS}, restore db.dump into a new n8n`,
    "run   n8n: start and wait until ready",
  ]);
  assert(!r.calls.some((c) => /^(tar |systemd-run |systemctl (stop|start) qdrant)/.test(c.line)));
});

test("a dry run checks the backup and changes nothing", async () => {
  const r = await host();
  const res = await restore(r, { dryRun: true });
  assertEquals(res.code, 0);
  assertEquals(res.lines.at(-1), "dry run: nothing changed");
  assert(!r.calls.some((c) => /^(systemctl|tar|pg_restore|systemd-run)/.test(c.line)));
  assert(r.calls.some((c) => c.line === `sha256sum ${F}/db.dump`), "the checksums are checked");
});

test("preflight refusals change nothing", async () => {
  const cases: [string, (r: FakeRunner) => void, string][] = [
    [
      "incomplete",
      (r) => r.files.set(`${F}/manifest.json`, manifest({ status: "incomplete" })),
      `${NAME} is incomplete`,
    ],
    [
      "database",
      (r) => r.files.set(`${F}/manifest.json`, manifest({ database: "other" })),
      `${NAME} holds the database other, the config says n8n`,
    ],
    [
      "size",
      (r) => r.files.set(`${F}/db.dump`, "longer"),
      `${F}/db.dump has 6 bytes, the manifest says 7`,
    ],
    [
      "sum",
      (r) => r.on(`sha256sum ${F}/etc-n8n.tar.gz`, { stdout: `${"b".repeat(64)}  f\n` }),
      `${F}/etc-n8n.tar.gz does not match its sha256 in the manifest`,
    ],
    ["missing", (r) => r.files.delete(`${F}/qdrant.snapshot`), `${F}/qdrant.snapshot is missing`],
    [
      "newer n8n",
      (r) => r.files.set(`${F}/manifest.json`, manifest({ n8nVersion: "2.50.0" })),
      `${NAME} is of n8n 2.50.0, newer than the installed 2.49.9; n8n cannot run on a database of a newer version`,
    ],
    [
      "newer qdrant",
      (r) => r.files.set(`${F}/manifest.json`, manifest({ qdrantVersion: "1.19.0" })),
      `${NAME} is of qdrant 1.19.0, newer than the installed 1.18.1`,
    ],
    [
      "unknown",
      (r) => r.files.set(`${DIR}/20261201T023000Z_2.49.9/manifest.json`, manifest()),
      `../etc is not a backup in ${DIR}; complete backups: 20261201T023000Z_2.49.9, ${NAME}`,
    ],
    [
      "unknown, nothing complete",
      (r) => r.files.set(`${F}/manifest.json`, manifest({ status: "incomplete" })),
      `../etc is not a backup in ${DIR}; complete backups: none`,
    ],
    ["no manifest", (r) => r.files.delete(`${F}/manifest.json`), `${F}/manifest.json is missing`],
    ["root", (r) => r.on("id -u", { stdout: "1000\n" }), "restore must run as root (use sudo)"],
    [
      "not n8c's n8n",
      (r) => r.files.set(STATE_PATH, JSON.stringify({ components: {} })),
      "n8n was not installed by n8c on this host",
    ],
    [
      "no password",
      (r) => r.files.delete("/etc/n8n/n8n.env"),
      "no database password in /etc/n8n/n8n.env; run `n8c ctl install` first",
    ],
    ["postgres", (r) => r.on("pg_isready -q", { code: 2 }), "postgres does not accept connections"],
  ];
  for (const [label, change, want] of cases) {
    const r = await host();
    change(r);
    const res = await restore(r, label.startsWith("unknown") ? { name: "../etc" } : {});
    assertEquals(res.code, 1, label);
    assert(res.lines.includes(`ERROR preflight: ${want}`), `${label}:\n${res.lines.join("\n")}`);
    assertEquals(res.lines.at(-1), "ERROR restore stopped before changing anything", label);
    assert(!r.calls.some((c) => /^(systemctl|tar|pg_restore)/.test(c.line)), label);
  }
});

const df = (freeKb: number) => ({
  stdout: `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 25000000 1 ${freeKb} 9% /\n`,
});

test("with the recorded size a restore needs that much room and the WAL, whatever the dump and the live database are", async () => {
  const sized = async (freeKb: number) => {
    const r = await host();
    r.files.set(`${F}/manifest.json`, manifest({ databaseBytes: 4_000_000_000 }));
    return r.on(/^df -Pk /, df(freeKb));
  };
  // 3906250 kB of database, 1 GB of WAL, 6 kB and 2 kB for the files and qdrant, 256 MB spare.
  const tight = await restore(await sized(5_000_000), { dryRun: true });
  assertEquals(tight.code, 1);
  assertEquals(tight.lines.slice(0, 2), [
    "ERROR preflight: not enough free disk on / for the restore: needs about 5095 MB " +
    "(for /var/lib/postgresql, /var/lib/n8n, /var/lib/qdrant), 4883 MB free",
    "ERROR restore stopped before changing anything",
  ]);
  assertEquals((await restore(await sized(5_300_000), { dryRun: true })).code, 0);

  // The live database is renamed, not copied: its size does not count.
  const big = (await sized(5_300_000)).on(/^psql .*pg_database_size/, { stdout: "9000000000\n" });
  assertEquals((await restore(big, { dryRun: true })).code, 0);

  // max_wal_size as the server has it.
  const wal = (await sized(5_300_000)).on(/^psql .*max_wal_size/, { stdout: "2147483648\n" });
  const refused = await restore(wal, { dryRun: true });
  assertStringIncludes(refused.lines[0], "needs about 6119 MB");

  // A database smaller than max_wal_size writes no more WAL than it is large: 400 MB twice, and the spare.
  const small = await host();
  small.files.set(`${F}/manifest.json`, manifest({ databaseBytes: 409_600_000 }));
  small.on(/^df -Pk /, df(1_000_000));
  assertStringIncludes((await restore(small, { dryRun: true })).lines[0], "needs about 1038 MB");
});

test("without the recorded size the room is an estimate, and the refusal says so", async () => {
  const r = (await host()).on(/^df -Pk /, df(200_000));
  const res = await restore(r, { dryRun: true });
  assertEquals(res.code, 1);
  assertEquals(
    res.lines[0],
    "ERROR preflight: not enough free disk on / for the restore: needs about 264 MB " +
      "(for /var/lib/postgresql, /var/lib/n8n, /var/lib/qdrant), 196 MB free; the room for the database is an " +
      `estimate from the size of db.dump, because ${NAME} does not record the size of its database: a new backup does`,
  );
  // The estimate as it was: four times the dump, or the live database when that is more.
  const live = (await host()).on(/^df -Pk /, df(5_000_000)).on(/^psql .*pg_database_size/, { stdout: "9000000000\n" });
  assertStringIncludes((await restore(live, { dryRun: true })).lines[0], "needs about 8840 MB");
});

test("an older backup is allowed with a note", async () => {
  const r = await host();
  r.files.set(`${F}/manifest.json`, manifest({ n8nVersion: "2.48.0" }));
  const res = await restore(r, { dryRun: true });
  assertEquals(res.code, 0);
  assertEquals(
    res.lines[0],
    `NOTE ${NAME} is of n8n 2.48.0; n8n 2.49.9 migrates the database at its start`,
  );
});

test("a failure after changes prints what changed and the undo lines in reverse", async () => {
  const r = await host();
  r.on(/^tar -xzpf .*var-lib/, { code: 2, stderr: "unexpected EOF" });
  const res = await restore(r);
  assertEquals(res.code, 1);
  const at = res.lines.findIndex((l) => l.startsWith("ERROR restore failed at"));
  assertEquals(res.lines.slice(at + 1), [
    "ERROR changed so far:",
    "ERROR   n8n: stop",
    `ERROR   postgres: keep n8n as n8n_pre_restore_${TS}, restore db.dump into a new n8n`,
    `ERROR   n8n files: keep /etc/n8n as /etc/n8n.pre-restore-${TS}, unpack etc-n8n.tar.gz`,
    HELD,
    "ERROR to put the host back as it was, run as root, in this order:",
    ...folderBack("/etc/n8n"),
    ...databaseBack(),
    RELEASE,
    "ERROR   systemctl start n8n",
  ]);
  assert(r.files.has("/var/lib/n8n/config"), "the failed unpack put /var/lib/n8n back");
});

test("a failed database restore changes nothing and starts n8n again", async () => {
  const r = await host();
  r.on(/^pg_restore -h/, { code: 1, stderr: "ERROR: boom" });
  const res = await restore(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.at(-1), "ERROR nothing was changed; n8n was started again");
  assertEquals(r.calls.at(-1)!.line, "systemctl start n8n");
});

test("a database name too long for its pre_restore copy is refused before any change", async () => {
  const db = `n8n_${"x".repeat(32)}`; // 36 characters; with _pre_restore_ and the stamp, 65
  const r = await host();
  r.files.set(`${F}/manifest.json`, manifest({ database: db }));
  const cfg = exampleConfig();
  cfg.postgres.database = db;
  const log = new MemoryLogger();
  const code = await runRestore(ctxFor(r, log, cfg), NAME, { dbOnly: false, dryRun: false });
  assertEquals(code, 1);
  assertEquals(log.lines, [
    `ERROR preflight: the database name ${db}_pre_restore_${TS} is longer than 63 characters`,
    "ERROR restore stopped before changing anything",
  ]);
  assert(!r.calls.some((c) => /^(systemctl|tar|pg_restore)/.test(c.line)));
});

test("a --db-only dry run names what earlier restores kept and plans the database only", async () => {
  const old = "20261201t000000z";
  const r = await host();
  r.on(/^psql .*FROM pg_database WHERE datname LIKE /, { stdout: `n8n_pre_restore_${old}\n\n` });
  r.dirs.set(`/etc/n8n.pre-restore-${old}`, {});
  r.dirs.set(`${QDRANT_STORAGE}.pre-restore-${old}`, {});
  const log = new MemoryLogger();
  // Without a timeout the plan has the default wait; a dry run waits for nothing.
  const code = await runRestore(ctxFor(r, log), NAME, { dbOnly: true, dryRun: true });
  assertEquals(code, 0);
  assertEquals(log.lines, [
    `NOTE an earlier restore kept the database n8n_pre_restore_${old}`,
    `NOTE an earlier restore kept /etc/n8n.pre-restore-${old}`,
    `NOTE an earlier restore kept ${QDRANT_STORAGE}.pre-restore-${old}`,
    "preflight passed",
    `restore from ${F} (database only) (dry run)`,
    "backup holds: made 2026-12-12T02:30:00Z with n8n 2.49.9: db.dump 1 MB, etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 1 MB, qdrant.snapshot 1 MB",
    "would n8n: stop",
    `would postgres: keep n8n as n8n_pre_restore_${TS}, restore db.dump into a new n8n`,
    "would n8n: start and wait until ready",
    "dry run: nothing changed",
  ]);
  assert(!r.calls.some((c) => /^(systemctl|tar|pg_restore)/.test(c.line)));
});

test("a missing live database is refused before any change, with what to do", async () => {
  const old = "20261201t000000z";
  for (const dryRun of [true, false]) {
    const r = await host();
    r.on(EXISTS, { stdout: "\n" })
      .on(/pg_database_size/, { code: 1, stderr: 'ERROR:  database "n8n" does not exist' })
      .on(/^psql .*FROM pg_database WHERE datname LIKE /, { stdout: `n8n_pre_restore_${old}\n` });
    const res = await restore(r, { dryRun });
    assertEquals([res.code, res.lines], [1, [
      `NOTE an earlier restore kept the database n8n_pre_restore_${old}`,
      "ERROR preflight: the database n8n is missing, and the restore needs one to put aside; run " +
      "`systemctl stop n8n`, then `n8c ctl install`, which creates it empty and starts n8n on it, " +
      "then run the restore again right away",
      "ERROR restore stopped before changing anything",
    ]]);
    assert(!r.calls.some((c) => /^(systemctl|tar|pg_restore)/.test(c.line)));
  }
});

test("a failed database restore says so when n8n does not start again", async () => {
  const r = await host();
  r.on(/^pg_restore -h/, { code: 1, stderr: "ERROR: boom" })
    .on("systemctl start n8n", { code: 1, stderr: "Job for n8n.service failed" });
  const res = await restore(r);
  assertEquals(res.code, 1);
  assertEquals(
    res.lines.at(-1),
    "ERROR nothing was changed, but n8n did not start again: run systemctl start n8n",
  );
});

test("an error from outside the actions propagates and is not reported as a failed action", async () => {
  const r = await host();
  const log = new MemoryLogger();
  const watch = {
    starting(name: string) {
      if (name === "n8n: stop") throw new Error("the watch broke");
    },
    stopRequested: () => null,
  };
  await assertRejects(
    () =>
      runRestore(ctxFor(r, log), NAME, {
        dbOnly: false,
        dryRun: false,
        n8nReadyTimeoutMs: 50,
        watch,
      }),
    Error,
    "the watch broke",
  );
  assert(!log.lines.some((l) => l.startsWith("ERROR restore failed")), log.lines.join("\n"));
  assert(!r.calls.some((c) => /^(systemctl|tar|pg_restore)/.test(c.line)));
});

/** The lines of a failed restore after its first `ERROR restore failed at` line. */
const report = (lines: string[]) =>
  lines.slice(lines.findIndex((l) => l.startsWith("ERROR restore failed at")) + 1);

test("a database that could not be put back is reported, and n8n is not started on it", async () => {
  // As when Postgres is killed while pg_restore runs and is still recovering.
  const r = await host();
  r.on(/^pg_restore -h/, { code: 1, stderr: "server closed the connection" })
    .on(/DROP DATABASE IF EXISTS "n8n"$/, { code: 2, stderr: "in recovery mode" });
  const res = await restore(r);
  assertEquals(res.code, 1);
  assertEquals(report(res.lines), [
    "ERROR changed so far:",
    "ERROR   n8n: stop",
    `ERROR   postgres: keep n8n as n8n_pre_restore_${TS}, restore db.dump into a new n8n (part of it)`,
    HELD,
    "ERROR to put the host back as it was, run as root, in this order:",
    ...databaseBack(),
    RELEASE,
    "ERROR   systemctl start n8n",
  ]);
  assert(!r.calls.some((c) => c.line === "systemctl start n8n"), "n8n stays stopped");
});

test("an n8n folder that could not be put back is in the report with its undo lines", async () => {
  const r = await host();
  r.on(/^tar -xzpf .*etc-n8n/, { code: 2, stderr: "unexpected EOF" });
  const rename = r.rename.bind(r);
  r.rename = (from, to) =>
    to === "/etc/n8n" ? Promise.reject(new Error("rename refused")) : rename(from, to);
  const res = await restore(r);
  assertEquals(res.code, 1);
  assertStringIncludes(
    res.lines.find((l) => l.startsWith("ERROR restore failed at"))!,
    `unexpected EOF; then could not put /etc/n8n back (rename refused): it is kept as ` +
      `/etc/n8n.pre-restore-${TS}`,
  );
  const lines = report(res.lines);
  assertEquals(lines.slice(lines.indexOf("ERROR to put the host back as it was, run as root, in this order:") + 1, -4), [
    ...folderBack("/etc/n8n"),
  ]);
});

test("when n8n does not start, the undo lines stop n8n and qdrant before they replace their data", async () => {
  const r = await host();
  r.responses.set("http://127.0.0.1:5678/healthz/readiness", { status: 503, body: "" });
  r.on(/^systemctl show n8n /, { stdout: "ActiveState=active\nSubState=running\nNRestarts=0\n" });
  const res = await restore(r);
  assertEquals(res.code, 1);
  const lines = report(res.lines);
  assertEquals(lines.slice(lines.indexOf("ERROR to put the host back as it was, run as root, in this order:") + 1), [
    "ERROR   systemctl stop n8n",
    "ERROR   systemctl stop qdrant",
    ...folderBack(QDRANT_STORAGE),
    "ERROR   systemctl start qdrant",
    ...folderBack("/var/lib/n8n"),
    ...folderBack("/etc/n8n"),
    ...databaseBack(),
    RELEASE,
    "ERROR   systemctl start n8n",
  ]);
});

test("a changed role password has an undo line, after the env file is back and without the password", async () => {
  // A rebuilt server: the role has the new server's password, the backup's env file the old one.
  const r = await host();
  r.on(/^psql .*FROM pg_authid/, { stdout: `1 0 ${await scramVerifier("5eed".repeat(8))}\n` });
  const run = r.run.bind(r);
  r.run = async (cmd, args, opts) => {
    if (opts?.stdin?.includes("ALTER ROLE")) {
      r.on(/^psql .*FROM pg_authid/, { stdout: `1 0 ${await scramVerifier(PW)}\n` });
    }
    return await run(cmd, args, opts);
  };
  r.on("systemctl start n8n", { code: 1, stderr: "Job for n8n.service failed" });
  const res = await restore(r);
  assertEquals(res.code, 1);
  const lines = report(res.lines);
  assertEquals(lines.slice(-6), [
    folderBack("/etc/n8n")[1],
    ...databaseBack(),
    "ERROR   sed -n \"s/^DB_POSTGRESDB_PASSWORD=\\(.*\\)/ALTER ROLE \\\"n8n_user\\\" PASSWORD '\\1';/p\" " +
      "/etc/n8n/n8n.env | runuser -u postgres -- psql",
    RELEASE,
    "ERROR   systemctl start n8n",
  ]);
  assert(lines.every((l) => !l.includes(PW)));
});

test("a failed restore quotes a database and a user named like an SQL keyword in what it prints", async () => {
  const cfg = exampleConfig();
  cfg.postgres.database = "order";
  cfg.postgres.user = "user";
  const r = await host();
  r.files.set(`${F}/manifest.json`, manifest({ database: "order" }));
  r.on(/^psql .*FROM pg_authid/, { stdout: `1 0 ${await scramVerifier("5eed".repeat(8))}\n` });
  const run = r.run.bind(r);
  r.run = async (cmd, args, opts) => {
    if (opts?.stdin?.includes("ALTER ROLE")) {
      r.on(/^psql .*FROM pg_authid/, { stdout: `1 0 ${await scramVerifier(PW)}\n` });
    }
    return await run(cmd, args, opts);
  };
  r.on("systemctl start n8n", { code: 1, stderr: "Job for n8n.service failed" });
  const log = new MemoryLogger();
  await runRestore(ctxFor(r, log, cfg), NAME, { dbOnly: false, dryRun: false });
  for (const l of databaseBack("order")) assert(log.lines.includes(l), l);
  assert(log.lines.some((l) => l.includes('ALTER ROLE \\"user\\" PASSWORD')), log.lines.join("\n"));
});

test("a complete backup of an n8n whose version was unreadable restores like any other", async () => {
  const name = "20261212T023000Z_unknown";
  const r = await host();
  for (const f of FILES) r.files.set(`${DIR}/${name}/${f}`, f);
  r.files.set(`${DIR}/${name}/manifest.json`, manifest({ n8nVersion: "unknown" }));
  const res = await restore(r, { name });
  assert(res.lines.includes(`restore complete from ${name}`), res.lines.join("\n"));
  for (const bad of [`${name}/..`, "20261212T023000Z_unknown2", "20261212T023000Z_"]) {
    const no = await restore(await host(), { name: bad });
    assertEquals([no.code, no.lines.at(-1)], [1, "ERROR restore stopped before changing anything"]);
  }
});

/** Thrown by a host at the point where the run is killed. */
class Killed extends Error {}

/** `host()` that dies (a SIGKILL, a power cut) when the run comes to the command `at`. */
async function killedAt(at: RegExp, opts: { dbOnly?: boolean } = {}): Promise<FakeRunner> {
  const r = await host();
  const run = r.run.bind(r);
  let dead = false;
  r.run = (cmd, args, o) => {
    if (dead || at.test([cmd, ...args].join(" "))) {
      dead = true;
      return Promise.reject(new Killed());
    }
    return run(cmd, args, o);
  };
  // Nothing after the kill changes the host, the clean-up of the action included.
  for (const f of ["writeFile", "remove", "rename", "mkdir"] as const) {
    const real = r[f].bind(r) as (...a: unknown[]) => Promise<void>;
    (r as unknown as Record<string, unknown>)[f] = (...a: unknown[]) =>
      dead ? Promise.reject(new Killed()) : real(...a);
  }
  await restore(r, opts);
  assert(dead, `never came to ${at}`);
  r.run = run;
  return r;
}

test("n8n cannot start while a restore replaces its data, and can again right before its start", async () => {
  const r = await host();
  const seen: [string, boolean, boolean][] = [];
  const run = r.run.bind(r);
  r.run = (cmd, args, opts) => {
    seen.push([[cmd, ...args].join(" "), r.files.has(UNFINISHED_PATH), r.files.has(HOLD_PATH)]);
    return run(cmd, args, opts);
  };
  let unit = "";
  const write = r.writeFile.bind(r);
  r.writeFile = (path, content, opts) => {
    if (path === HOLD_PATH) unit = content;
    return write(path, content, opts);
  };
  await restore(r);
  const at = (line: string | RegExp) =>
    seen.findIndex(([l]) => typeof line === "string" ? l === line : line.test(l));
  assertStringIncludes(unit, `[Unit]\nAssertPathExists=!${UNFINISHED_PATH}\n`);
  // Held once n8n is stopped, on disk and known to systemd before the data is touched.
  const stop = at("systemctl stop n8n");
  const sync = at(/^sync .*pending\/restore .*n8n\.service\.d/);
  const reload = at("systemctl daemon-reload");
  const rename = at(/ALTER DATABASE "n8n" RENAME/);
  assert(stop >= 0 && stop < sync && sync < reload && reload < rename, `${[stop, sync, reload, rename]}`);
  assertEquals(seen[stop].slice(1), [false, false]);
  const start = at("systemctl start n8n");
  assertEquals(seen.slice(reload, at(/^rmdir /)).map((x) => x.slice(1)).flat().includes(false), false);
  assertEquals(seen[start].slice(1), [false, false]);
  assertEquals(seen.slice(at(/^rmdir /), start + 1).map(([l]) => l), [
    "rmdir --ignore-fail-on-non-empty /etc/systemd/system/n8n.service.d",
    "sync /var/lib/n8nctl/pending",
    "systemctl daemon-reload",
    "systemctl start n8n",
  ]);
  assertEquals(await unfinishedLines(r), null);
});

test("a restore that was killed is known by its kept copies and the lines that put them back", async () => {
  const r = await killedAt(/^systemd-run /);
  assert(r.files.has(HOLD_PATH), "n8n cannot start");
  assertEquals(await unfinishedLines(r), [
    `the restore of ${NAME}, started at 2026-12-13T03:00:00.000Z, has not finished; if no n8c ctl ` +
    "runs now, it was cut off (a reboot, a kill) or it failed",
    HELD.slice(6),
    `what it had replaced by then is kept: the database n8n_pre_restore_${TS}, ` +
    `/etc/n8n.pre-restore-${TS}, /var/lib/n8n.pre-restore-${TS}, ${QDRANT_STORAGE}.pre-restore-${TS}`,
    "a program that it started may still run; wait until this prints nothing: " +
    "pgrep -af '[p]g_restore|[n]pm install|[t]ar -xzpf'",
    "to put the host back as it was, run as root, in this order, and stop at a line that prints an error:",
    "  systemctl stop qdrant",
    "  systemctl stop 'n8nctl-qdrant-restore*'; systemctl reset-failed 'n8nctl-qdrant-restore*'",
    `  rm -f /var/lib/qdrant/snapshots/n8nctl-restore-${TS}.snapshot`,
    ...folderBack(QDRANT_STORAGE).map((l) => l.slice(6)),
    "  systemctl start qdrant",
    ...folderBack("/var/lib/n8n").map((l) => l.slice(6)),
    ...folderBack("/etc/n8n").map((l) => l.slice(6)),
    ...databaseBack().map((l) => l.slice(6)),
    "  sed -n \"s/^DB_POSTGRESDB_PASSWORD=\\(.*\\)/ALTER ROLE \\\"n8n_user\\\" PASSWORD '\\1';/p\" " +
    "/etc/n8n/n8n.env | runuser -u postgres -- psql",
    RELEASE.slice(6),
    "  systemctl start n8n",
    "then run the restore again, if you still want it",
  ]);
  assert(!r.files.get(UNFINISHED_PATH)!.includes(PW));
  assertEquals(r.fileOptions.get(UNFINISHED_PATH), { mode: 0o600, owner: "root:root" });
});

test("a killed --db-only restore names the database only", async () => {
  const lines = (await unfinishedLines(await killedAt(/^pg_restore -h/, { dbOnly: true })))!;
  assert(lines.includes(`what it had replaced by then is kept: the database n8n_pre_restore_${TS}`));
  assertEquals(lines.slice(5, -1), [
    ...databaseBack().map((l) => l.slice(6)),
    RELEASE.slice(6),
    "  systemctl start n8n",
  ]);
});

test("a failed restore keeps n8n from starting; one that changed nothing does not", async () => {
  const failed = await host();
  failed.on(/^tar -xzpf .*var-lib/, { code: 2, stderr: "unexpected EOF" });
  await restore(failed);
  assert(failed.files.has(HOLD_PATH) && (await unfinishedLines(failed)) !== null);
  const undone = await host();
  undone.on(/^pg_restore -h/, { code: 1, stderr: "ERROR: boom" });
  await restore(undone);
  assertEquals([undone.files.has(HOLD_PATH), await unfinishedLines(undone)], [false, null]);
});

test("a restore that cannot keep n8n from starting changes nothing and starts n8n again", async () => {
  const r = await host();
  r.on(/^sync .*n8n\.service\.d/, { code: 1, stderr: "Input/output error" });
  const res = await restore(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.at(-1), "ERROR nothing was changed; n8n was started again");
  assert(!r.files.has(HOLD_PATH) && !r.files.has(UNFINISHED_PATH));
  assert(!r.calls.some((c) => /RENAME|^pg_restore/.test(c.line)));
});

test("a restore that changed nothing but cannot let n8n start again says how to", async () => {
  const r = await host();
  r.on(/^pg_restore -h/, { code: 1, stderr: "ERROR: boom" });
  const remove = r.remove.bind(r);
  r.remove = (p) => p === UNFINISHED_PATH ? Promise.reject(new Error("read-only")) : remove(p);
  const res = await restore(r);
  assertEquals(res.lines.at(-1),
    `ERROR nothing was changed, but n8n is still kept from starting (read-only): run ` +
      `${RELEASE.slice(8)}, then systemctl start n8n`);
  assert(!r.calls.some((c) => c.line === "systemctl start n8n"));
});

test("an operator's own drop-in folder of n8n.service keeps its mode", async () => {
  const dir = "/etc/systemd/system/n8n.service.d";
  const r = await host();
  r.dirs.set(dir, { mode: 0o700, owner: "root:root" });
  r.files.set(`${dir}/override.conf`, "[Service]\n");
  await restore(r);
  assertEquals(r.dirs.get(dir), { mode: 0o700, owner: "root:root" });
  assertEquals(await r.listDir(dir), ["override.conf"]);
});

/** What a restore that leaves qdrant alone may run: nothing that names it. */
function leftQdrantAlone(r: FakeRunner, lines: string[]) {
  assert(!r.calls.some((c) => /qdrant(?!\.snapshot)|systemd-run/.test(c.line)));
  assert(!r.fetchLog.some((f) => f.url.includes(":6333")));
  assertEquals(lines.filter((l) => l.startsWith("run") && l.includes("qdrant")), []);
  assertEquals(lines.filter((l) => l.startsWith("kept") && l.includes("qdrant")), []);
}

const WITHOUT_QDRANT_RUNS = [
  "run   n8n: stop",
  `run   postgres: keep n8n as n8n_pre_restore_${TS}, restore db.dump into a new n8n`,
  `run   n8n files: keep /etc/n8n as /etc/n8n.pre-restore-${TS}, unpack etc-n8n.tar.gz`,
  `run   n8n files: keep /var/lib/n8n as /var/lib/n8n.pre-restore-${TS}, unpack var-lib-n8n.tar.gz`,
  "run   postgres: password of n8n_user from the restored /etc/n8n/n8n.env",
  "run   n8n: start and wait until ready",
];

test("a backup with a qdrant snapshot and no qdrant block restores all but qdrant", async () => {
  const r = await host();
  // The snapshot is not read: a damaged one, of a newer qdrant, stands in nobody's way.
  r.files.set(`${F}/qdrant.snapshot`, "damaged, longer than the manifest says");
  r.files.set(`${F}/manifest.json`, manifest({ qdrantVersion: "1.19.0" }));
  const res = await restore(r, { noQdrant: true });
  assertEquals(upToStatus(res.lines), [
    `NOTE ${NAME} holds a qdrant snapshot, but the config has no qdrant block; qdrant is left as it is`,
    "preflight passed",
    `restore from ${F}`,
    "backup holds: made 2026-12-12T02:30:00Z with n8n 2.49.9: db.dump 1 MB, etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 1 MB, qdrant.snapshot 1 MB",
    ...WITHOUT_QDRANT_RUNS,
    `restore complete from ${NAME}`,
    `kept  the old database as n8n_pre_restore_${TS}: remove with: runuser -u postgres -- psql -c "DROP DATABASE n8n_pre_restore_${TS}"`,
    `kept  /etc/n8n.pre-restore-${TS}: remove with: rm -rf /etc/n8n.pre-restore-${TS}`,
    `kept  /var/lib/n8n.pre-restore-${TS}: remove with: rm -rf /var/lib/n8n.pre-restore-${TS}`,
  ]);
  leftQdrantAlone(r, res.lines);
});

test("a backup without a qdrant snapshot restores all but qdrant, with exit 0", async () => {
  const r = await host();
  const three = FILES.filter((f) => f !== "qdrant.snapshot");
  r.files.delete(`${F}/qdrant.snapshot`);
  r.files.set(
    `${F}/manifest.json`,
    manifest({
      qdrantVersion: "none",
      qdrantCollections: [],
      files: Object.fromEntries(three.map((f) => [f, { size: f.length, sha256: SUM }])),
    }),
  );
  // With the block the restore leaves qdrant alone; status then checks it as always.
  r.on(/^systemctl show (n8n|qdrant) /, { stdout: "LoadState=loaded\nActiveState=active\n" });
  const res = await restore(r);
  assertEquals(upToStatus(res.lines).slice(0, 11), [
    `NOTE ${NAME} holds no qdrant snapshot; qdrant is left as it is`,
    "preflight passed",
    `restore from ${F}`,
    "backup holds: made 2026-12-12T02:30:00Z with n8n 2.49.9: db.dump 1 MB, etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 1 MB",
    ...WITHOUT_QDRANT_RUNS,
    `restore complete from ${NAME}`,
  ]);
  assertEquals(res.lines.filter((l) => l.startsWith("kept") && l.includes("qdrant")), []);
  assert(!r.calls.some((c) => /^(systemctl (stop|start) qdrant|systemd-run )/.test(c.line)));
  assert(!r.calls.some((c) => c.line.includes("/var/lib/qdrant/snapshots")));

  // Without the block neither side has a qdrant, and there is nothing to say about one.
  const both = await host();
  both.files.set(`${F}/manifest.json`, r.files.get(`${F}/manifest.json`)!);
  const quiet = await restore(both, { noQdrant: true, dryRun: true });
  assertEquals(quiet.code, 0, quiet.lines.join("\n"));
  assert(!quiet.lines.some((l) => l.includes("qdrant")), quiet.lines.join("\n"));
});

test("the record of a killed restore names no qdrant folder it did not put aside", async () => {
  const r = await host();
  r.on(/^pg_restore /, { code: 1, stderr: "broken" });
  let kept: string[] = [];
  const write = r.writeFile.bind(r);
  r.writeFile = (path, content, opts) => {
    if (path === UNFINISHED_PATH) kept = JSON.parse(content).kept;
    return write(path, content, opts);
  };
  assertEquals((await restore(r, { noQdrant: true })).code, 1);
  assertEquals(kept, [
    `the database n8n_pre_restore_${TS}`,
    `/etc/n8n.pre-restore-${TS}`,
    `/var/lib/n8n.pre-restore-${TS}`,
  ]);
});
