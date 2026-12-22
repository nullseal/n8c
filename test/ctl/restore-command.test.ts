import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import type { RunOptions, RunResult } from "../../src/ctl/core/runner.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import { newerVersion, restoreStamp, runRestore } from "../../src/ctl/commands/restore.ts";
import { scramVerifier } from "../../src/ctl/modules/postgres.ts";
import { QDRANT_KEY_PATH, QDRANT_STORAGE } from "../../src/ctl/templates/qdrant.ts";
import { ctxFor, exampleConfig } from "./helpers/helpers.ts";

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
const EXISTS = /^psql .*SELECT 1 FROM pg_database WHERE datname = 'n8n'$/;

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
    .on(/^(systemctl|systemd-run|cp|chmod|chown|tar|pg_restore) /);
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
  opts: { dbOnly?: boolean; dryRun?: boolean; name?: string } = {},
) {
  const log = new MemoryLogger();
  const code = await runRestore(ctxFor(r, log), opts.name ?? NAME, {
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
    "ERROR to put the host back as it was, run as root, in this order:",
    ...folderBack("/etc/n8n"),
    ...databaseBack(),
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
      "ERROR preflight: the database n8n is missing, and a restore needs one to put aside; run " +
      "`systemctl stop n8n`, then `n8c ctl install`, which creates it empty and starts n8n on it, " +
      "then restore again right away",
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
    "ERROR to put the host back as it was, run as root, in this order:",
    ...databaseBack(),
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
  assertEquals(lines.slice(lines.indexOf("ERROR to put the host back as it was, run as root, in this order:") + 1, -3), [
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
  assertEquals(lines.slice(-5), [
    folderBack("/etc/n8n")[1],
    ...databaseBack(),
    "ERROR   sed -n \"s/^DB_POSTGRESDB_PASSWORD=\\(.*\\)/ALTER ROLE \\\"n8n_user\\\" PASSWORD '\\1';/p\" " +
      "/etc/n8n/n8n.env | runuser -u postgres -- psql",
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
