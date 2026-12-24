// backup.qdrant: backup, restore and rollback of a qdrant that the operator installed by hand.
import { test } from "node:test";
import { assert, assertEquals } from "./helpers/assert.ts";
import { runBackup } from "../../src/ctl/commands/backup.ts";
import { restorePreflight, runRestore } from "../../src/ctl/commands/restore.ts";
import { rollbackPreflight } from "../../src/ctl/commands/rollback.ts";
import type { Config } from "../../src/ctl/core/config.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import type { RunOptions, RunResult } from "../../src/ctl/core/runner.ts";
import { OPERATOR_SECRETS_PATH } from "../../src/ctl/core/secrets.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import { unfinishedLines } from "../../src/ctl/core/unfinished.ts";
import { scramVerifier } from "../../src/ctl/modules/postgres.ts";
import { restoreQdrantActions } from "../../src/ctl/modules/qdrant-backup.ts";
import { qdrantRestoreWarnings } from "../../src/ctl/modules/qdrant-target.ts";
import {
  addHandQdrant,
  ctxFor,
  exampleConfig,
  HAND_QDRANT,
  handQdrantConfig,
  handUnit,
  noQdrantConfig,
} from "./helpers/helpers.ts";

const DIR = "/var/backups/n8n";
const NEW = `${DIR}/20261213T030000Z_2.49.9`;
const NAME = "20261212T023000Z_2.49.9";
const F = `${DIR}/${NAME}`;
const TS = "20261213t030000z";
const SUM = "a".repeat(64);
const PW = "c0ffee".repeat(8);
const KEY = "MARKER".repeat(6);
const BASE = "http://127.0.0.1:6333";
const SNAP = "full-snapshot-2026-12-13-03-00-00.snapshot";
const { storagePath: STORAGE, snapshotsPath: SNAPSHOTS } = HAND_QDRANT;
const ASIDE = `${STORAGE}.pre-restore-${TS}`;
const COPY = `${SNAPSHOTS}/n8nctl-restore-${TS}.snapshot`;
const FILES = ["db.dump", "etc-n8n.tar.gz", "var-lib-n8n.tar.gz", "qdrant.snapshot"];
const READY = `GET ${BASE}/readyz`;
const LIST = `GET ${BASE}/collections`;
const UNIT_SHOW = /^systemctl show vector-db\.service /;
const DF = (free: number, mount: string) =>
  `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 9 1 ${free} 9% ${mount}\n`;

function manifest(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    formatVersion: 1,
    status: "complete",
    createdAt: "2026-12-12T02:30:00Z",
    n8nctlVersion: "0.9.0",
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

/** Dumps, archives and moves leave the files they would write. */
class Host extends FakeRunner {
  override run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    if (cmd === "pg_dump") this.files.set(args[args.indexOf("-f") + 1], "dump");
    if (cmd === "tar" && args[0] === "-czf") this.files.set(args[1], "tar");
    if (cmd === "tar" && args[0] === "-xzpf" && args[1].endsWith("/etc-n8n.tar.gz")) {
      this.files.set("/etc/n8n/n8n.env", `DB_POSTGRESDB_PASSWORD=${PW}\n`);
    }
    if (cmd === "mv" && this.files.has(args[0])) {
      this.files.set(args[1], "snapshot");
      this.files.delete(args[0]);
    }
    return super.run(cmd, args, opts);
  }
}

/** An adopted host: n8c's n8n, the qdrant of the operator beside it, and one backup of both. */
async function host(): Promise<Host> {
  const r = new Host();
  r.files.set(STATE_PATH, JSON.stringify({ components: { n8n: { installedAt: "x" } } }));
  r.files.set("/etc/n8n/n8n.env", `DB_POSTGRESDB_PASSWORD=${PW}\n`);
  r.files.set("/var/lib/n8n/config", "{}");
  r.files.set(
    "/usr/lib/node_modules/n8n/package.json",
    JSON.stringify({ version: "2.49.9", engines: { node: ">=24.0.0" } }),
  );
  r.dirs.set(DIR, { mode: 0o700, owner: "root:root" });
  r.files.set(`${F}/manifest.json`, manifest());
  for (const f of FILES) r.files.set(`${F}/${f}`, f); // size = name length, as in the manifest
  r.on(/^(systemctl|systemd-run|cp|mv|chmod|chown|tar|pg_dump|pg_restore|sync|rmdir) /)
    .on("id -u", { stdout: "0\n" }).on("pg_isready -q")
    .on("node --version", { stdout: "v24.1.0\n" })
    .on("systemctl is-active n8n", { stdout: "active\n" })
    .on(/^sha256sum /, { stdout: `${SUM}  f\n` })
    .on(/^du -sk /, { stdout: "1000\tx\n" })
    .on(/^df -Pk /, { stdout: DF(20_000_000, "/") })
    .on(/^psql /)
    .on(/^psql .*pg_database_size/, { stdout: "8000000\n" })
    .on(/^psql .*SHOW server_version/, { stdout: "16.4\n" })
    .on(/^psql .*SELECT 1 FROM pg_database WHERE datname = '\w+'$/, { stdout: "1\n" })
    .on(/^psql .*FROM pg_authid/, { stdout: `1 0 ${await scramVerifier(PW)}\n` });
  addHandQdrant(r);
  r.files.set(`${SNAPSHOTS}/${SNAP}`, "snapshot");
  r.responses.set(`POST ${BASE}/snapshots?wait=true`, {
    status: 200,
    body: JSON.stringify({ result: { name: SNAP, size: 1, checksum: SUM } }),
  });
  r.responses.set("http://127.0.0.1:5678/healthz/readiness", { status: 200, body: "" });
  return r;
}

async function backup(r: FakeRunner, dryRun = false) {
  const log = new MemoryLogger();
  const code = await runBackup(ctxFor(r, log, handQdrantConfig()), { dryRun, version: "0.9.0" });
  return { code, lines: log.lines };
}

async function restore(r: FakeRunner, opts: { dryRun?: boolean; dbOnly?: boolean } = {}) {
  const log = new MemoryLogger();
  const code = await runRestore(ctxFor(r, log, handQdrantConfig()), NAME, {
    dbOnly: opts.dbOnly ?? false,
    dryRun: opts.dryRun ?? false,
    n8nReadyTimeoutMs: 50,
  });
  return { code, lines: log.lines };
}

const lines = (r: FakeRunner) => r.calls.map((c) => c.line);

// --- backup ---

test("a backup holds the snapshot of the operator's qdrant, with the version it reports", async () => {
  const r = await host();
  const res = await backup(r);
  assertEquals(res.code, 0, res.lines.join("\n"));
  assert(res.lines.includes("run   qdrant (vector-db.service): qdrant.snapshot"), res.lines.join("\n"));
  const m = JSON.parse(r.files.get(`${NEW}/manifest.json`)!);
  assertEquals([m.status, m.formatVersion, m.qdrantVersion, m.qdrantCollections], [
    "complete",
    1,
    "1.18.1",
    ["docs"],
  ]);
  assertEquals(Object.keys(m.files), FILES);
  assert(lines(r).includes(`mv ${SNAPSHOTS}/${SNAP} ${NEW}/qdrant.snapshot`));
  assert(lines(r).includes(`du -sk ${STORAGE}`));
  // Nothing of it is stopped, started or run, and n8c's own qdrant is not looked for.
  assert(!lines(r).some((l) => /^systemctl (stop|start|restart)|--version$/.test(l) && !l.startsWith("node")));
  assert(!lines(r).some((l) => /var\/lib\/qdrant|usr\/local\/bin\/qdrant/.test(l)));
  // No key in the secrets file: no header.
  assert(r.fetchLog.length > 0 && r.fetchLog.every((f) => f.opts.headers === undefined));
});

test("the API key goes into the header of the calls that need one, and nowhere else", async () => {
  const r = await host();
  r.files.set(OPERATOR_SECRETS_PATH, `qdrantApiKey: '${KEY}'\n`);
  const out = [...(await backup(r)).lines, ...(await restore(r)).lines];
  const sent = r.fetchLog.filter((f) => /\/(collections|snapshots)/.test(f.url));
  assert(sent.length > 2);
  assert(sent.every((f) => f.opts.headers?.["api-key"] === KEY));
  assert(!lines(r).concat(out).some((l) => l.includes(KEY)));
});

test("a backup in which qdrant's version cannot be read says unknown", async () => {
  for (const answer of [{ status: 200, body: "<html>" }, { status: 200, body: "{}" }, { status: 404, body: "" }]) {
    const r = await host();
    r.responses.set(`GET ${BASE}/`, answer);
    assertEquals((await backup(r)).code, 0);
    assertEquals(JSON.parse(r.files.get(`${NEW}/manifest.json`)!).qdrantVersion, "unknown");
  }
});

test("backup preflight: what is wrong with the operator's qdrant, before anything is written", async () => {
  const cases: [string, (r: Host) => void, string[]][] = [
    [
      "not active",
      (r) => {
        r.on(UNIT_SHOW, { stdout: handUnit({ ActiveState: "inactive" }) });
        r.responses.delete(READY);
      },
      [
        "vector-db.service (backup.qdrant.unit) is not active",
        `qdrant (vector-db.service) is not ready: ${BASE}/readyz gives no answer`,
      ],
    ],
    [
      "not ready",
      (r) => r.responses.set(READY, { status: 503, body: "" }),
      [`qdrant (vector-db.service) is not ready: ${BASE}/readyz gives HTTP 503`],
    ],
    [
      "no unit",
      (r) => r.on(UNIT_SHOW, { stdout: "LoadState=not-found\nActiveState=inactive\n" }),
      ["there is no unit vector-db.service (backup.qdrant.unit) on this host"],
    ],
    [
      "no snapshots folder",
      (r) => void r.remove(SNAPSHOTS),
      [`${SNAPSHOTS} (backup.qdrant.snapshotsPath) is not a folder`],
    ],
    [
      "no storage folder",
      (r) => void r.remove(STORAGE),
      [`${STORAGE} (backup.qdrant.storagePath) is not a folder`],
    ],
    [
      "another folder as the storage",
      (r) => void r.dirs.delete(`${STORAGE}/collections`),
      [
        `${STORAGE} (backup.qdrant.storagePath) has no folder collections in it, so it is not where ` +
        "qdrant keeps its data",
      ],
    ],
    [
      "key refused",
      (r) => r.responses.set(LIST, { status: 401, body: "" }),
      [
        "qdrant (vector-db.service) answers HTTP 401 to GET /collections; its API key goes into " +
        `${OPERATOR_SECRETS_PATH} as qdrantApiKey`,
      ],
    ],
    [
      "another error than the key's",
      (r) => r.responses.set(LIST, { status: 500, body: "" }),
      ["qdrant (vector-db.service) answers HTTP 500 to GET /collections"],
    ],
    [
      "broken secrets file",
      (r) => r.files.set(OPERATOR_SECRETS_PATH, "qdrantApiKey: 4711\n"),
      [
        `${OPERATOR_SECRETS_PATH}: qdrantApiKey must be a string in quotes, of printable ASCII ` +
        "characters without spaces",
      ],
    ],
    [
      "n8c's own qdrant",
      (r) =>
        r.files.set(STATE_PATH, JSON.stringify({ components: { n8n: {}, qdrant: {} } })),
      [
        "n8c installed qdrant on this host, and that one is backed up through the qdrant block; " +
        "backup.qdrant is for a qdrant that n8c did not install",
      ],
    ],
  ];
  for (const [label, change, want] of cases) {
    const r = await host();
    change(r);
    const res = await backup(r);
    assertEquals(res, {
      code: 1,
      lines: [
        ...want.map((w) => `ERROR preflight: ${w}`),
        "ERROR backup stopped before writing anything",
      ],
    }, label);
    assert(!r.dirs.has(NEW), label);
  }
});

test("a snapshots folder on another disk needs room for the snapshot there too", async () => {
  const r = await host();
  r.on(`df -Pk ${SNAPSHOTS}`, { stdout: DF(100_000, "/opt") });
  assertEquals((await backup(r)).lines[0],
    "ERROR preflight: not enough free disk on /opt for a backup: needs about 257 MB " +
      `(for ${SNAPSHOTS}), 98 MB free`);
});

test("a snapshot that does not show up in snapshotsPath: the error says so and qdrant deletes it", async () => {
  const r = await host();
  r.files.delete(`${SNAPSHOTS}/${SNAP}`);
  const res = await backup(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-2), [
    `ERROR backup failed at "qdrant (vector-db.service): qdrant.snapshot": qdrant wrote ${SNAP}, but ` +
    `it is not in ${SNAPSHOTS}; set backup.qdrant.snapshotsPath to the folder that qdrant keeps its ` +
    "snapshots in (snapshots_path in its config; a relative one starts at the unit's WorkingDirectory=)",
    `ERROR backup incomplete: ${NEW}`,
  ]);
  assert(r.fetchLog.some((f) => f.method === "DELETE" && f.url === `${BASE}/snapshots/${SNAP}`));
  assert(!lines(r).some((l) => l.startsWith("mv ")));
});

// --- what restore would refuse, said at backup time ---

const WOULD_REFUSE = "WARN the backup can be taken, but restore would refuse this qdrant: ";
const DYNAMIC = "vector-db.service cannot be restored: it has DynamicUser=, so its data belongs to a " +
  "user that only it has";
const MOUNTED = `${STORAGE} (backup.qdrant.storagePath) is a file system of its own, and a restore ` +
  "has to rename the folder; keep qdrant's storage in a folder below the mount point";
const warns = (l: string[]) => l.filter((x) => x.startsWith("WARN"));

test("a backup warns of a qdrant that restore would refuse, and is taken all the same", async () => {
  const clean = await host();
  assertEquals(warns((await backup(clean)).lines), []);
  for (const dryRun of [false, true]) {
    const r = await host();
    r.on(UNIT_SHOW, { stdout: handUnit({ DynamicUser: "yes" }) });
    r.on(`df -Pk ${STORAGE}`, { stdout: DF(20_000_000, STORAGE) });
    const res = await backup(r, dryRun);
    assertEquals(res.code, 0, res.lines.join("\n"));
    assertEquals(warns(res.lines), [WOULD_REFUSE + DYNAMIC, WOULD_REFUSE + MOUNTED]);
    assertEquals(res.lines.at(-1), dryRun ? "dry run: nothing written" : `backup complete: ${NEW.slice(DIR.length + 1)}, 1 MB`);
    assertEquals(r.files.has(`${NEW}/qdrant.snapshot`), !dryRun);
    // The preflight's calls and the snapshot's: the warnings ask qdrant nothing.
    const asked = (x: FakeRunner) => x.fetchLog.map((f) => `${f.method} ${f.url}`);
    const same = await host();
    await backup(same, dryRun);
    assertEquals(asked(r), asked(same));
  }
});

test("a check of the unit that fails is a warning, not the end of the backup", async () => {
  const r = await host();
  r.on(/^systemctl show vector-db\.service .*NeedDaemonReload/, { code: 1, stderr: "bus error" });
  const res = await backup(r);
  assertEquals(res.code, 0, res.lines.join("\n"));
  const [warn, ...more] = warns(res.lines);
  assertEquals(more, []);
  assert(warn.startsWith("WARN could not check whether restore would refuse this qdrant: "), warn);
  assert(warn.includes("bus error"), warn);
});

test("n8c's own qdrant and a config without one are not looked at", async () => {
  for (const cfg of [exampleConfig(), noQdrantConfig()]) {
    const r = await host();
    assertEquals(await qdrantRestoreWarnings(ctxFor(r, undefined, cfg)), []);
    assertEquals(r.calls, []);
  }
});

// --- restore ---

const QDRANT_RUNS = [
  "run   qdrant (vector-db.service): stop",
  `run   qdrant (vector-db.service): keep ${STORAGE} as ${ASIDE}, start from an empty one`,
  "run   qdrant (vector-db.service): load qdrant.snapshot",
  "run   qdrant (vector-db.service): start",
];

test("a restore loads the snapshot as the operator's unit runs qdrant, and leaves the unit file alone", async () => {
  const r = await host();
  const res = await restore(r);
  assertEquals(res.lines.filter((l) => l.startsWith("run") && l.includes("qdrant")), QDRANT_RUNS);
  assert(res.lines.includes(`restore complete from ${NAME}`), res.lines.join("\n"));
  assert(res.lines.includes(`kept  ${ASIDE}: remove with: rm -rf ${ASIDE}`));
  const at = lines(r).indexOf("systemctl stop vector-db.service");
  assertEquals(
    lines(r).slice(at, lines(r).indexOf("systemctl start vector-db.service") + 1)
      .filter((l) => !UNIT_SHOW.test(l)),
    [
      "systemctl stop vector-db.service",
      `cp ${F}/qdrant.snapshot ${COPY}`,
      `chown vector:vectors ${COPY}`,
      `chmod 600 ${COPY}`,
      "systemd-run --unit=n8nctl-qdrant-restore --property=User=vector --property=Group=vectors " +
      "--property=EnvironmentFile=/etc/vector-db/env --property=EnvironmentFile=-/etc/vector-db/more.env " +
      "--property=WorkingDirectory=/srv/vector-db /opt/vector-db/qdrant " +
      `--config-path /etc/vector-db/config.yaml --storage-snapshot ${COPY}`,
      "systemctl stop n8nctl-qdrant-restore",
      "systemctl reset-failed n8nctl-qdrant-restore",
      "systemctl start vector-db.service",
    ],
  );
  // The new storage has the owner and mode of the old one.
  assertEquals(r.dirs.get(STORAGE), { mode: 0o700, owner: "vector:data" });
  assertEquals(r.dirs.get(ASIDE), { mode: 0o700, owner: "vector:data" });
  assert(!r.files.has(COPY));
  assert(![...r.files.keys()].some((k) => k.includes("vector-db.service")));
});

/** The systemd-run line and the owner of the snapshot's copy, with a unit changed by `over`. */
async function loaderWith(over: Record<string, string>) {
  const r = await host();
  r.on(UNIT_SHOW, { stdout: handUnit(over) });
  const res = await restore(r);
  assert(res.lines.includes(`restore complete from ${NAME}`), res.lines.join("\n"));
  return [
    lines(r).find((l) => l.startsWith("systemd-run "))!,
    lines(r).find((l) => l.startsWith("chown ") && l.endsWith(COPY))!,
  ];
}

test("a unit without User=, Group=, EnvironmentFile= or WorkingDirectory= works: root in /, as systemd does", async () => {
  const [run, chown] = await loaderWith({
    User: "",
    Group: "",
    EnvironmentFiles: "",
    WorkingDirectory: "",
  });
  assertEquals(run, "systemd-run --unit=n8nctl-qdrant-restore /opt/vector-db/qdrant " +
    `--config-path /etc/vector-db/config.yaml --storage-snapshot ${COPY}`);
  assertEquals(chown, `chown root ${COPY}`);
});

test("a unit with User= alone, and an optional WorkingDirectory=, works", async () => {
  // systemctl shows `WorkingDirectory=-/srv/vector-db` with a `!`.
  const [run, chown] = await loaderWith({ Group: "", WorkingDirectory: "!/srv/vector-db" });
  assert(run.includes("--property=User=vector --property=EnvironmentFile="), run);
  assert(run.includes("--property=WorkingDirectory=-/srv/vector-db "), run);
  assertEquals(chown, `chown vector ${COPY}`);
});

test("a unit with StateDirectory= works, and so does a program with another argv[0]", async () => {
  const [run] = await loaderWith({
    StateDirectory: "vector-db",
    ExecStart: "{ path=/opt/vector-db/qdrant ; argv[]=vectors --config-path /etc/vector-db/config.yaml " +
      "; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }",
  });
  assert(run.includes(" /opt/vector-db/qdrant --config-path /etc/vector-db/config.yaml "), run);
});

test("a unit that a restore cannot run qdrant like is refused before any change", async () => {
  const exec = (path: string, argv: string) =>
    `{ path=${path} ; argv[]=${argv} ; ignore_errors=no ; start_time=[n/a] ; pid=0 }`;
  const cannot = "vector-db.service cannot be restored: ";
  const wrapper = "its ExecStart= does not run the qdrant program itself, so n8c cannot have it load a " +
    "snapshot";
  const differs = "its running process has other arguments than its ExecStart= shows: an argument with " +
    "a space or a script does that, or a unit that changed since qdrant started";
  const cases: [Record<string, string>, string][] = [
    [{ LoadState: "not-found" }, "there is no unit vector-db.service (backup.qdrant.unit) on this host"],
    [{ DynamicUser: "yes" }, `${cannot}it has DynamicUser=, so its data belongs to a user that only it has`],
    [
      { NeedDaemonReload: "yes" },
      `${cannot}systemd has not read its current file; run systemctl daemon-reload`,
    ],
    [
      { Environment: "QDRANT__SERVICE__API_KEY=MARKER" },
      `${cannot}it sets Environment=, which may hold a secret and would show on a command line; move ` +
      "it into a file that EnvironmentFile= names",
    ],
    ...["PassEnvironment", "RootDirectory", "RootImage", "BindPaths"].map((
      k,
    ): [Record<string, string>, string] => [
      { [k]: "/x" },
      `${cannot}it sets ${k}=, which n8c does not carry over to the qdrant that loads the snapshot`,
    ]),
    [{ ExecStart: exec("/usr/bin/docker", "/usr/bin/docker run qdrant/qdrant") }, cannot + wrapper],
    [{ ExecStart: "" }, cannot + wrapper],
    [
      { ExecStart: exec("/opt/q/qdrant", "/opt/q/qdrant --config-path ${CONF}") },
      `${cannot}its ExecStart= has a variable ($)`,
    ],
    [
      { ExecStart: exec("/opt/vector-db/qdrant", "/opt/vector-db/qdrant --config-path /etc/my db.yaml") },
      cannot + differs,
    ],
  ];
  for (const [over, want] of cases) {
    const label = JSON.stringify(over);
    const r = await host();
    r.on(UNIT_SHOW, { stdout: handUnit(over) });
    // The process as such a unit would start it.
    if (want === cannot + differs) {
      r.files.set("/proc/77/cmdline", "/opt/vector-db/qdrant\0--config-path\0/etc/my db.yaml\0");
    }
    const res = await restore(r);
    assertEquals(res.code, 1, label);
    assertEquals(res.lines.filter((l) => l.startsWith("ERROR")), [
      `ERROR preflight: ${want}`,
      "ERROR restore stopped before changing anything",
    ], label);
    assert(!res.lines.some((l) => l.includes("MARKER")));
    assert(!lines(r).some((l) => /^(systemctl (stop|start)|systemd-run|tar|cp) /.test(l)), label);
  }
});

test("a storage folder that is a file system of its own is refused: it cannot be renamed", async () => {
  const r = await host();
  r.on(`df -Pk ${STORAGE}`, { stdout: DF(20_000_000, STORAGE) });
  const res = await restore(r);
  assertEquals(res.lines, [
    `ERROR preflight: ${STORAGE} (backup.qdrant.storagePath) is a file system of its own, and a restore ` +
    "has to rename the folder; keep qdrant's storage in a folder below the mount point",
    "ERROR restore stopped before changing anything",
  ]);
});

test("a restore needs room for the copy of the snapshot and for the new storage", async () => {
  const r = await host();
  r.files.set(`${F}/manifest.json`, manifest({
    files: Object.fromEntries(FILES.map((f) => [f, { size: f.length, sha256: SUM }])),
  }));
  r.on(/^df -Pk \/opt\/vector-db\/storage$/, { stdout: DF(1, "/data1") })
    .on(/^df -Pk \/opt\/vector-db\/snapshots$/, { stdout: DF(1, "/data2") });
  const errors = (await restore(r)).lines.filter((l) => l.startsWith("ERROR preflight"));
  assertEquals(errors.map((l) => /\(for (.*)\)/.exec(l)![1]), [STORAGE, SNAPSHOTS]);
});

test("a broken qdrant can be restored: one that does not run is no obstacle, with a note", async () => {
  const r = await host();
  r.on(UNIT_SHOW, { stdout: handUnit({ ActiveState: "failed", MainPID: "0" }) });
  r.files.delete("/proc/77/cmdline");
  r.responses.delete(READY);
  r.responses.delete(LIST);
  r.responses.delete(`GET ${BASE}/`);
  const res = await restore(r, { dryRun: true });
  assertEquals(res.code, 0, res.lines.join("\n"));
  assertEquals(res.lines[0],
    "NOTE qdrant (vector-db.service) does not answer, so its version and its API key were not checked");
});

test("a restore refuses a wrong key and a newer qdrant's snapshot before any change", async () => {
  const wrong = await host();
  wrong.responses.set(LIST, { status: 401, body: "" });
  assertEquals((await restore(wrong)).lines[0],
    "ERROR preflight: qdrant (vector-db.service) answers HTTP 401 to GET /collections; its API key goes " +
      `into ${OPERATOR_SECRETS_PATH} as qdrantApiKey`);
  const older = await host();
  older.files.set(`${F}/manifest.json`, manifest({ qdrantVersion: "1.19.0" }));
  assertEquals((await restore(older)).lines[0],
    `ERROR preflight: ${NAME} is of qdrant 1.19.0, newer than the installed 1.18.1`);
  const own = await host();
  own.files.set(STATE_PATH, JSON.stringify({ components: { n8n: {}, qdrant: {} } }));
  assert((await restore(own)).lines[0].startsWith("ERROR preflight: n8c installed qdrant on this host"));
  for (const r of [wrong, older, own]) assert(!lines(r).some((l) => l.startsWith("systemctl stop")));
});

test("--db-only and a backup without a snapshot leave the operator's qdrant alone", async () => {
  const dbOnly = await host();
  assert((await restore(dbOnly, { dbOnly: true })).lines.includes(`restore complete from ${NAME}`));
  const none = await host();
  const three = FILES.slice(0, 3);
  none.files.set(`${F}/manifest.json`, manifest({
    qdrantVersion: "none",
    qdrantCollections: [],
    files: Object.fromEntries(three.map((f) => [f, { size: f.length, sha256: SUM }])),
  }));
  const res = await restore(none);
  assertEquals(res.lines[0], `NOTE ${NAME} holds no qdrant snapshot; qdrant is left as it is`);
  assert(res.lines.includes(`restore complete from ${NAME}`));
  for (const r of [dbOnly, none]) {
    assert(!lines(r).some((l) => /^systemd-run|^systemctl (stop|start) vector-db/.test(l)));
  }
});

test("a snapshot of n8c's own qdrant restores into the operator's, and the other way round", async () => {
  // The backup says nothing of who installed qdrant, so both read the same manifest.
  for (const cfg of [handQdrantConfig(), exampleConfig()] as Config[]) {
    const r = await host();
    r.on("/usr/local/bin/qdrant --version", { stdout: "qdrant 1.18.1\n" });
    const plan = await restorePreflight(ctxFor(r, undefined, cfg), NAME, { dbOnly: false });
    assertEquals([plan.problems, plan.notes], [[], []]);
  }
});

test("rollback says that what the operator's qdrant stored since is lost", async () => {
  const r = await host();
  r.files.set("/etc/n8nctl/config.yaml", "n8n:\n  version: 2.49.9\n");
  const plan = await rollbackPreflight(ctxFor(r, undefined, handQdrantConfig()), NAME);
  assertEquals(plan.problems, []);
  assertEquals(plan.notes, [
    `${NAME} was taken at 2026-12-12T02:30:00Z: what n8n and qdrant stored after that is lost`,
  ]);
});

const back = [
  "systemctl stop vector-db.service",
  "systemctl stop 'n8nctl-qdrant-restore*'; systemctl reset-failed 'n8nctl-qdrant-restore*'",
  `rm -f ${COPY}`,
  `[ ! -e ${ASIDE} ] || rm -rf ${STORAGE}`,
  `[ ! -e ${ASIDE} ] || mv -T ${ASIDE} ${STORAGE}`,
  "systemctl start vector-db.service",
];

test("a failed load names the operator's unit and folders in the lines that put the host back", async () => {
  const r = await host();
  r.on(/^systemd-run /, { code: 1, stderr: "Failed to start transient service unit" });
  const res = await restore(r);
  assertEquals(res.code, 1);
  const at = res.lines.findIndex((l) => l.startsWith("ERROR to put the host back"));
  assertEquals(res.lines.slice(at + 1, at + 4), back.slice(3).map((l) => `ERROR   ${l}`));
  // The record of a run that is cut off has them too.
  const unfinished = (await unfinishedLines(r))!.join("\n");
  assert(unfinished.includes(back.map((l) => `  ${l}`).join("\n")), unfinished);
  assert(unfinished.includes(ASIDE));
  assert((await restorePreflight(ctxFor(r, undefined, handQdrantConfig()), NAME, { dbOnly: true }))
    .notes.includes(`an earlier restore kept ${ASIDE}`));
});

/** The last action, the start, on a host changed by `change`. */
async function startError(change: (r: Host) => void): Promise<string> {
  const r = await host();
  change(r);
  const actions = restoreQdrantActions(ctxFor(r, undefined, handQdrantConfig()), `${F}/qdrant.snapshot`, [
    "docs",
  ], TS, { intervalMs: 1, timeoutMs: 5 });
  return await actions[3].run().then(() => "", (e: Error) => e.message);
}

test("after the restore the operator's unit must list the collections, not only answer", async () => {
  assertEquals(await startError(() => {}), "");
  assertEquals(
    await startError((r) => r.responses.delete(READY)),
    "qdrant (vector-db.service) did not become ready after the restore; see journalctl -u " +
      "vector-db.service",
  );
  assertEquals(
    await startError((r) => r.responses.set(LIST, { status: 200, body: "{}" })),
    "qdrant (vector-db.service) runs, but lists no collections, want docs: it does not use " +
      `${STORAGE} as the qdrant that loaded the snapshot did; see journalctl -u vector-db.service`,
  );
});

test("a unit or storage folder that changed after the preflight fails its action", async () => {
  const r = await host();
  const actions = restoreQdrantActions(ctxFor(r, undefined, handQdrantConfig()), `${F}/qdrant.snapshot`, [
    "docs",
  ], TS, { intervalMs: 1, timeoutMs: 5 });
  const fails = (i: number) => actions[i].run().then(() => "", (e: Error) => e.message);
  r.on(UNIT_SHOW, { stdout: handUnit({ DynamicUser: "yes" }) });
  assert((await fails(2)).startsWith("vector-db.service cannot be restored: it has DynamicUser="));
  assert(!lines(r).some((l) => l.startsWith("systemd-run")));
  await r.remove(STORAGE);
  assertEquals(await fails(1), `${STORAGE} is missing`);
});
