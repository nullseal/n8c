import { test } from "node:test";
import { assert, assertEquals, assertMatch, assertStringIncludes } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import type { RunOptions, RunResult } from "../../src/ctl/core/runner.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import { runBackup } from "../../src/ctl/commands/backup.ts";
import { QDRANT_KEY_PATH, QDRANT_SNAPSHOTS } from "../../src/ctl/templates/qdrant.ts";
import { byHandConfig, ctxFor, noQdrantConfig } from "./helpers/helpers.ts";

const DIR = "/var/backups/n8n";
const NAME = "20261213T030000Z_2.49.9";
const F = `${DIR}/${NAME}`;
const SUM = "a".repeat(64);
const PW = "c0ffee".repeat(8);
const KEY = "5ec2e7".repeat(10);
const SNAP = "full-snapshot-2026-12-13-03-00-00.snapshot";
const DF = (avail: number) =>
  `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 25000000 1 ${avail} 9% /\n`;

/** A FakeRunner whose dump, tar and mv leave the files they would write. */
class BackupHost extends FakeRunner {
  override run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const line = [cmd, ...args].join(" ");
    const out = (p: string) => this.files.set(p, `${cmd} output`);
    if (cmd === "pg_dump") out(args[args.indexOf("-f") + 1]);
    if (line.startsWith("tar -czf")) out(args[1]);
    if (cmd === "mv" && args[0].startsWith(QDRANT_SNAPSHOTS)) {
      out(args[1]);
      this.files.delete(args[0]);
    }
    return super.run(cmd, args, opts);
  }
}

function host(r: BackupHost = new BackupHost()): BackupHost {
  r.files.set(STATE_PATH, JSON.stringify({ components: { n8n: { installedAt: "x" } } }));
  r.files.set("/etc/n8n/n8n.env", `DB_POSTGRESDB_PASSWORD=${PW}\n`);
  r.files.set("/var/lib/n8n/config", "{}");
  r.files.set("/usr/lib/node_modules/n8n/package.json", JSON.stringify({ version: "2.49.9" }));
  r.files.set(QDRANT_KEY_PATH, KEY);
  r.dirs.set(DIR, { mode: 0o700, owner: "root:root" });
  r.dirs.set("/var/lib/qdrant/storage", {});
  r.on("id -u", { stdout: "0\n" }).on("pg_isready -q")
    .on(/^psql .*pg_database_size/, { stdout: "8000000\n" })
    .on(/^psql .*SHOW server_version/, { stdout: "16.4\n" })
    .on(/^du -sk /, { stdout: "1000\tx\n" }).on(/^df -Pk /, { stdout: DF(20_000_000) })
    .on("node --version", { stdout: "v24.1.0\n" })
    .on("/usr/local/bin/qdrant --version", { stdout: "qdrant 1.18.1\n" })
    .on("systemctl is-active n8n", { stdout: "active\n" })
    .on(/^(pg_dump|pg_restore|chmod|chown|tar|mv|sync) /)
    .on(/^sha256sum /, { stdout: `${SUM}  f\n` });
  const base = "http://127.0.0.1:6333";
  r.responses.set(`GET ${base}/readyz`, { status: 200, body: "" });
  r.responses.set(`GET ${base}/collections`, {
    status: 200,
    body: JSON.stringify({ result: { collections: [{ name: "docs" }] } }),
  });
  r.responses.set(`POST ${base}/snapshots?wait=true`, {
    status: 200,
    body: JSON.stringify({ result: { name: SNAP, size: 1, checksum: SUM } }),
  });
  return r;
}

function complete(name: string) {
  return JSON.stringify({
    formatVersion: 1,
    status: "complete",
    createdAt: "2026-12-01T00:00:00Z",
    n8nctlVersion: "0.3.0",
    n8nVersion: "2.49.9",
    nodeVersion: "24.1.0",
    postgresVersion: "16.4",
    qdrantVersion: "1.18.1",
    database: "n8n",
    n8nRunning: true,
    files: {},
    qdrantCollections: [],
    warnings: [name],
  });
}

async function backup(r: FakeRunner, dryRun = false) {
  const log = new MemoryLogger();
  const code = await runBackup(ctxFor(r, log), { dryRun, version: "0.3.0" });
  return { code, lines: log.lines };
}

test("a backup writes the four files and a complete manifest, in order", async () => {
  const r = host();
  const res = await backup(r);
  assertEquals(res.code, 0, res.lines.join("\n"));
  assertEquals(res.lines, [
    "preflight passed",
    `backup: ${F}`,
    `run   backup folder ${F}`,
    "run   postgres: db.dump",
    "run   n8n files: etc-n8n.tar.gz, var-lib-n8n.tar.gz",
    "run   qdrant: qdrant.snapshot",
    "run   manifest: sizes, sha256, complete",
    "backup holds: made 2026-12-13T03:00:00.000Z with n8n 2.49.9: db.dump 1 MB (the database was 8 MB), etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 1 MB, qdrant.snapshot 1 MB",
    `backup complete: ${NAME}, 1 MB`,
  ]);
  assertEquals(r.dirs.get(F), { mode: 0o700, owner: "root:root" });
  assertEquals(r.fileOptions.get(`${F}/manifest.json`), { mode: 0o600, owner: "root:root" });
  const m = JSON.parse(r.files.get(`${F}/manifest.json`)!);
  assertEquals(m.status, "complete");
  assertEquals(m.createdAt, "2026-12-13T03:00:00.000Z");
  assertEquals(
    [m.n8nVersion, m.nodeVersion, m.postgresVersion, m.qdrantVersion, m.database, m.n8nRunning],
    ["2.49.9", "24.1.0", "16.4", "1.18.1", "n8n", true],
  );
  assertEquals(Object.keys(m.files), [
    "db.dump",
    "etc-n8n.tar.gz",
    "var-lib-n8n.tar.gz",
    "qdrant.snapshot",
  ]);
  assertEquals(m.files["db.dump"], { size: "pg_dump output".length, sha256: SUM });
  assertEquals(m.qdrantCollections, ["docs"]);
  assert(r.calls.every((c) => !c.line.includes(PW) && !c.line.includes(KEY)));
});

/** The backup's files, as `sync` gets them. */
const SYNC_FILES = `sync ${F}/db.dump ${F}/etc-n8n.tar.gz ${F}/var-lib-n8n.tar.gz ` +
  `${F}/qdrant.snapshot ${F} ${DIR}`;

test("the files are on disk before the manifest says complete, the manifest before a prune", async () => {
  const r = host();
  const old = `${DIR}/20261201T023000Z_2.49.9`;
  r.files.set(`${old}/manifest.json`, "{");
  const events: string[] = [];
  const run = r.run.bind(r);
  r.run = (cmd, args, opts) => {
    if (cmd === "sync") events.push([cmd, ...args].join(" "));
    return run(cmd, args, opts);
  };
  const write = r.writeFile.bind(r);
  r.writeFile = (path, content, opts) => {
    if (path === `${F}/manifest.json`) events.push(JSON.parse(content).status);
    return write(path, content, opts);
  };
  const remove = r.remove.bind(r);
  r.remove = (path) => {
    if (path === old) events.push("prune");
    return remove(path);
  };
  assertEquals((await backup(r)).code, 0);
  assertEquals(events, ["incomplete", SYNC_FILES, "complete", `sync ${F}`, "prune"]);
});

test("a backup that cannot be flushed is not complete, and nothing is pruned", async () => {
  const old = `${DIR}/20261201T023000Z_2.49.9/manifest.json`;
  const r = host().on(SYNC_FILES, { code: 1, stderr: "Input/output error" });
  r.files.set(old, "{");
  const res = await backup(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-2), [
    `ERROR backup failed at "manifest: sizes, sha256, complete": ${SYNC_FILES} exited 1: ` +
    "Input/output error",
    `ERROR backup incomplete: ${F}`,
  ]);
  assertEquals(JSON.parse(r.files.get(`${F}/manifest.json`)!).status, "incomplete");
  assert(r.files.has(old));
});

test("a dry run checks and lists, and writes nothing", async () => {
  const r = host();
  const res = await backup(r, true);
  assertEquals(res.code, 0);
  assertEquals(res.lines.at(-1), "dry run: nothing written");
  assert(res.lines.includes("would postgres: db.dump"));
  assert(!r.dirs.has(F));
  assert(!r.calls.some((c) => /^(pg_dump|tar|mv) /.test(c.line)));
  assert(!r.fetchLog.some((f) => f.method === "POST"));
});

test("a backup records the size of the database", async () => {
  const r = host();
  assertEquals((await backup(r)).code, 0);
  assertEquals(JSON.parse(r.files.get(`${F}/manifest.json`)!).databaseBytes, 8_000_000);
});

test("a backup warns when a restore of it would not fit now, and exits 0", async () => {
  // Room for the backup (about 267 MB), not for a restore: the database and as much WAL, the files twice.
  const tight = () => host().on(/^df -Pk /, { stdout: DF(275_000) });
  const res = await backup(tight());
  assertEquals(res.code, 0, res.lines.join("\n"));
  const warn = res.lines.filter((l) => l.startsWith("WARN "));
  assertEquals(warn.length, 1, res.lines.join("\n"));
  assertMatch(
    warn[0],
    new RegExp(`^WARN a restore of ${NAME} would not fit on this host now: not enough free disk on / for a restore: ` +
      "needs about \\d+ MB \\(for /var/lib/postgresql, /var/lib/n8n, /var/lib/qdrant\\), 269 MB free$"),
  );
  assertEquals(res.lines.at(-1), `backup complete: ${NAME}, 1 MB`);

  const dry = await backup(tight(), true);
  assertEquals(dry.code, 0);
  assertEquals(dry.lines.filter((l) => l.startsWith("WARN ")).length, 1, dry.lines.join("\n"));
  assertStringIncludes(dry.lines.join("\n"), "WARN a restore of this backup would not fit on this host now: not enough free disk on / for a restore: needs about ");

  const roomy = await backup(host());
  assertEquals(roomy.lines.filter((l) => l.startsWith("WARN ")), []);
});

test("a backup is complete also when the room for a restore cannot be told", async () => {
  const blind = () => {
    const r = host().on("df -Pk /var/lib/postgresql", { code: 1, stderr: "df: input/output error" });
    r.dirs.set("/var/lib/postgresql", {});
    return r;
  };
  for (const dryRun of [false, true]) {
    const res = await backup(blind(), dryRun);
    assertEquals(res.code, 0, res.lines.join("\n"));
    assertEquals(res.lines.filter((l) => l.startsWith("WARN ")), []);
  }
});

test("a failure leaves an incomplete manifest and exits 1", async () => {
  const r = host().on(/^pg_dump /, { code: 1, stderr: "connection refused" });
  const res = await backup(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-2), [
    `ERROR backup failed at "postgres: db.dump": pg_dump -h 127.0.0.1 -p 5432 -U n8n_user -d n8n -Fc -f ${F}/db.dump exited 1: connection refused`,
    `ERROR backup incomplete: ${F}`,
  ]);
  assertEquals(JSON.parse(r.files.get(`${F}/manifest.json`)!).status, "incomplete");
});

test("retention keeps backup.keep complete backups and drops incomplete ones", async () => {
  const r = host();
  for (let d = 1; d <= 8; d++) {
    const n = `202612${String(d).padStart(2, "0")}T023000Z_2.49.9`;
    r.files.set(`${DIR}/${n}/manifest.json`, d === 4 ? "{" : complete(n));
  }
  r.dirs.set(`${DIR}/operator-notes`, {});
  const res = await backup(r);
  assertEquals(res.code, 0);
  assertEquals(res.lines.filter((l) => l.startsWith("pruned")), [
    // Seven older complete ones plus the new one: the oldest goes.
    "pruned 20261201T023000Z_2.49.9 (more than backup.keep 7)",
    "pruned 20261204T023000Z_2.49.9 (incomplete)",
  ]);
  assertEquals(
    (await r.listDir(DIR)).filter((n) => n !== "operator-notes").length,
    7,
  );
  assert(r.dirs.has(`${DIR}/operator-notes`));
});

test("without backup.keep nothing is deleted and nothing is said about it", async () => {
  const r = host();
  const names: string[] = [];
  for (let d = 1; d <= 9; d++) {
    const n = `2026120${d}T023000Z_2.49.9`;
    names.push(n);
    r.files.set(`${DIR}/${n}/manifest.json`, d === 4 ? "{" : complete(n));
  }
  const state = JSON.parse(r.files.get(STATE_PATH)!);
  state.lastUpgrade = {
    from: "2.49.8",
    to: "2.49.9",
    backup: names[0],
    startedAt: "2026-12-01T02:30:00.000Z",
    result: "complete",
  };
  r.files.set(STATE_PATH, JSON.stringify(state));
  const log = new MemoryLogger();
  const ctx = ctxFor(r, log, byHandConfig());
  assertEquals(await runBackup(ctx, { dryRun: false, version: "0.4.0" }), 0);
  assertEquals((await r.listDir(DIR)).sort(), [...names, NAME]);
  assertEquals(log.lines.filter((l) => /prun|keep|kept/.test(l)), []);
});

test("retention neither counts nor prunes a folder whose name restore refuses", async () => {
  const r = host();
  const foreign = [
    "20261221T023000Z_2.49.9-copy",
    "20261221T023000Z_",
    "20261221T023000Z_notes",
    "20261221T023000Z_2.49.9.old",
  ];
  for (let d = 1; d <= 7; d++) {
    const n = `2026120${d}T023000Z_2.49.9`;
    r.files.set(`${DIR}/${n}/manifest.json`, complete(n));
  }
  // One holds a complete manifest, as a copy does; the others have none.
  r.files.set(`${DIR}/${foreign[0]}/manifest.json`, complete(foreign[0]));
  for (const n of foreign.slice(1)) r.dirs.set(`${DIR}/${n}`, {});
  const res = await backup(r);
  assertEquals(res.code, 0);
  assertEquals(res.lines.filter((l) => l.startsWith("pruned")), [
    "pruned 20261201T023000Z_2.49.9 (more than backup.keep 7)",
  ]);
  for (const n of foreign) assert(await r.exists(`${DIR}/${n}`), n);
});

test("retention spares the backup of the last upgrade and says so", async () => {
  const r = host();
  for (let d = 1; d <= 8; d++) {
    const n = `202612${String(d).padStart(2, "0")}T023000Z_2.49.9`;
    r.files.set(`${DIR}/${n}/manifest.json`, complete(n));
  }
  const state = JSON.parse(r.files.get(STATE_PATH)!);
  state.lastUpgrade = {
    from: "2.49.8",
    to: "2.49.9",
    backup: "20261201T023000Z_2.49.9",
    startedAt: "2026-12-01T02:30:00.000Z",
    result: "complete",
  };
  r.files.set(STATE_PATH, JSON.stringify(state));
  const res = await backup(r);
  assertEquals(res.code, 0);
  assertEquals(res.lines.filter((l) => l.startsWith("pruned") || l.startsWith("kept")), [
    "kept 20261201T023000Z_2.49.9 (the backup of the last upgrade; rollback uses it)",
    "pruned 20261202T023000Z_2.49.9 (more than backup.keep 7)",
  ]);
  assert(r.files.has(`${DIR}/20261201T023000Z_2.49.9/manifest.json`));
});

test("nothing is pruned after a failed backup", async () => {
  const r = host().on(/^tar -czf .*etc-n8n/, { code: 2, stderr: "boom" });
  r.files.set(`${DIR}/20261201T023000Z_2.49.9/manifest.json`, "{");
  assertEquals((await backup(r)).code, 1);
  assert(r.files.has(`${DIR}/20261201T023000Z_2.49.9/manifest.json`));
});

test("preflight refusals: not root, folder mode, services down, no space", async () => {
  const cases: [string, (r: BackupHost) => void, string][] = [
    ["root", (r) => r.on("id -u", { stdout: "1000\n" }), "backup must run as root (use sudo)"],
    [
      "mode",
      (r) => r.dirs.set(DIR, { mode: 0o755, owner: "root:root" }),
      `${DIR} is root:root 755; it must be root:root 700, because backups hold secrets`,
    ],
    ["postgres", (r) => r.on("pg_isready -q", { code: 2 }), "postgres does not accept connections"],
    [
      "qdrant",
      (r) => r.responses.delete("GET http://127.0.0.1:6333/readyz"),
      "qdrant is not ready",
    ],
    [
      "space",
      (r) => r.on(/^df -Pk /, { stdout: DF(100_000) }),
      "not enough free disk on / for a backup: needs about 267 MB (for /var/backups/n8n), 98 MB free",
    ],
  ];
  for (const [label, change, want] of cases) {
    const r = host();
    change(r);
    const res = await backup(r);
    assertEquals(res.code, 1, label);
    assertEquals(res.lines, [
      `ERROR preflight: ${want}`,
      "ERROR backup stopped before writing anything",
    ], label);
    assert(!r.dirs.has(F), label);
  }
});

test("a file that changed while n8n ran is a warning in the manifest and the output", async () => {
  const r = host().on(/^tar -czf .*var-lib/, { code: 1, stderr: "file changed as we read it" });
  const res = await backup(r);
  assertEquals(res.code, 0);
  assert(res.lines.includes("WARN var-lib-n8n.tar.gz: file changed as we read it"));
  assertEquals(JSON.parse(r.files.get(`${F}/manifest.json`)!).warnings, [
    "var-lib-n8n.tar.gz: file changed as we read it",
  ]);
});

test("preflight refusals: no backup folder, an n8n n8c did not install", async () => {
  const r = host();
  r.dirs.delete(DIR);
  r.files.set(STATE_PATH, JSON.stringify({ components: {} }));
  const res = await backup(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines, [
    `ERROR preflight: ${DIR} (backup.directory) does not exist; run \`n8c ctl install\` first`,
    "ERROR preflight: n8n was not installed by n8c on this host",
    "ERROR backup stopped before writing anything",
  ]);
});

test("a qdrant snapshot folder on another disk needs room for the snapshot there too", async () => {
  const at = (avail: number, mount: string) =>
    `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vdb1 9 1 ${avail} 1% ${mount}\n`;
  const r = host().on(/^df -Pk \/var\/lib\/qdrant/, { stdout: at(100_000, "/var/lib/qdrant") });
  const res = await backup(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines, [
    "ERROR preflight: not enough free disk on /var/lib/qdrant for a backup: needs about 257 MB " +
    `(for ${QDRANT_SNAPSHOTS}), 98 MB free`,
    "ERROR backup stopped before writing anything",
  ]);
  r.on(/^df -Pk \/var\/lib\/qdrant/, { stdout: at(20_000_000, "/var/lib/qdrant") });
  assertEquals((await backup(r)).code, 0);
});

test("versions it cannot read are unknown in the folder name and the manifest", async () => {
  const r = host().on("node --version", { code: 127 })
    .on("/usr/local/bin/qdrant --version", { code: 127 });
  r.files.delete("/usr/lib/node_modules/n8n/package.json");
  const res = await backup(r);
  assertEquals(res.code, 0, res.lines.join("\n"));
  const m = JSON.parse(r.files.get(`${DIR}/20261213T030000Z_unknown/manifest.json`)!);
  assertEquals([m.n8nVersion, m.nodeVersion, m.qdrantVersion], ["unknown", "unknown", "unknown"]);
});

test("a backup folder that exists already stops the backup before it writes", async () => {
  const r = host();
  r.dirs.set(F, { mode: 0o700, owner: "root:root" });
  const res = await backup(r);
  assertEquals(res.code, 1);
  // Nothing was done, so there is no incomplete backup to name.
  assertEquals(res.lines.slice(-1), [
    `ERROR backup failed at "backup folder ${F}": ${F} exists already`,
  ]);
  assert(!r.files.has(`${F}/manifest.json`));
});

test("a file the actions did not leave fails the manifest action", async () => {
  class LosesDump extends BackupHost {
    override async run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
      const res = await super.run(cmd, args, opts);
      if (cmd === "pg_dump") this.files.delete(`${F}/db.dump`);
      return res;
    }
  }
  const r = host(new LosesDump());
  const res = await backup(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-2), [
    `ERROR backup failed at "manifest: sizes, sha256, complete": ${F}/db.dump is missing`,
    `ERROR backup incomplete: ${F}`,
  ]);
  assertEquals(JSON.parse(r.files.get(`${F}/manifest.json`)!).status, "incomplete");
});

test("a backup that cannot prune an old one says so and exits 1", async () => {
  const r = host();
  const old = "20261201T023000Z_2.49.9";
  r.files.set(`${DIR}/${old}/manifest.json`, "{");
  const remove = r.remove.bind(r);
  r.remove = (p) => p.endsWith(old) ? Promise.reject(new Error("device busy")) : remove(p);
  const res = await backup(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-3), [
    `ERROR could not prune ${old}: device busy`,
    "backup holds: made 2026-12-13T03:00:00.000Z with n8n 2.49.9: db.dump 1 MB (the database was 8 MB), etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 1 MB, qdrant.snapshot 1 MB",
    `backup complete: ${NAME}, 1 MB`,
  ]);
  assert(r.files.has(`${DIR}/${old}/manifest.json`));
});

test("an error that is not an action failure is not turned into exit 1", async () => {
  const log = new MemoryLogger();
  const boom = new Error("logger broke");
  const info = log.info.bind(log);
  log.info = (line: string) => {
    if (line === "run   postgres: db.dump") throw boom;
    info(line);
  };
  let caught: unknown;
  try {
    await runBackup(ctxFor(host(), log), { dryRun: false, version: "0.3.0" });
  } catch (e) {
    caught = e;
  }
  assertEquals(caught, boom);
});

test("without the qdrant block a backup holds no snapshot and is complete without it", async () => {
  const r = host();
  // Someone else's qdrant that does not answer, on a disk n8c never asks about.
  r.responses.clear();
  const log = new MemoryLogger();
  const code = await runBackup(ctxFor(r, log, noQdrantConfig()), {
    dryRun: false,
    version: "0.3.0",
  });
  assertEquals(code, 0, log.lines.join("\n"));
  assertEquals(log.lines, [
    "preflight passed",
    `backup: ${F}`,
    `run   backup folder ${F}`,
    "run   postgres: db.dump",
    "run   n8n files: etc-n8n.tar.gz, var-lib-n8n.tar.gz",
    "run   manifest: sizes, sha256, complete",
    "backup holds: made 2026-12-13T03:00:00.000Z with n8n 2.49.9: db.dump 1 MB (the database was 8 MB), etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 1 MB",
    `backup complete: ${NAME}, 1 MB`,
  ]);
  const m = JSON.parse(r.files.get(`${F}/manifest.json`)!);
  assertEquals(Object.keys(m.files), ["db.dump", "etc-n8n.tar.gz", "var-lib-n8n.tar.gz"]);
  assertEquals([m.status, m.qdrantVersion, m.qdrantCollections], ["complete", "none", []]);
  assert(!r.calls.some((c) => c.line.includes("qdrant")), r.calls.map((c) => c.line).join("\n"));
  assert(!r.fetchLog.some((f) => f.url.includes(":6333")));
});

test("without the qdrant block the disk estimate leaves qdrant's storage out", async () => {
  // Room for the database and n8n's files with the spare, not for 1 GB of qdrant storage too.
  const big = () =>
    host().on("du -sk /var/lib/qdrant/storage", { stdout: "1000000\tx\n" })
      .on(/^df -Pk /, { stdout: DF(400_000) });
  const log = new MemoryLogger();
  const ctx = ctxFor(big(), log, noQdrantConfig());
  assertEquals(await runBackup(ctx, { dryRun: true, version: "0.3.0" }), 0, log.lines.join("\n"));
  assertEquals((await backup(big(), true)).code, 1);
});
