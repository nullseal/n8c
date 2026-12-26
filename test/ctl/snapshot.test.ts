import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes, assertThrows } from "./helpers/assert.ts";
import { ConfigError, DEFAULT_CONFIG_PATH } from "../../src/ctl/core/config.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import type { RunOptions, RunResult } from "../../src/ctl/core/runner.ts";
import { OPERATOR_SECRETS_PATH } from "../../src/ctl/core/secrets.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import type { Step } from "../../src/ctl/core/step.ts";
import {
  parseSnapshotInfo,
  readSnapshot,
  runInstallFrom,
  runSnapshot,
  snapshotFileName,
  type SnapshotSource,
} from "../../src/ctl/commands/snapshot.ts";
import { scramVerifier } from "../../src/ctl/modules/postgres.ts";
import { QDRANT_KEY_PATH, QDRANT_SNAPSHOTS, QDRANT_STORAGE } from "../../src/ctl/templates/qdrant.ts";
import { ctxFor, EXAMPLE_YAML, exampleConfig, freshHost, healthyRunner } from "./helpers/helpers.ts";

const DIR = "/var/backups/n8n";
const OUT = "/var/backups/n8c-snapshot";
const NAME = "20261213T030000Z_2.49.9";
const F = `${DIR}/${NAME}`;
const FILE = `${OUT}/n8c-snapshot-${NAME}.tar`;
const STAGE = `${OUT}/.n8c-snapshot-${NAME}`;
const SUM = "a".repeat(64);
const PW = "c0ffee".repeat(8);
const SNAP = "full-snapshot-2026-12-13-03-00-00.snapshot";
const SECRETS = 'smtpPassword: "pw"\n';
const DF = (avail: number) =>
  `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 25000000 1 ${avail} 9% /\n`;
const INFO = { formatVersion: 1, createdAt: "2026-12-13T03:00:00.000Z", n8cVersion: "0.12.0", backup: NAME };

test("snapshotFileName and parseSnapshotInfo", () => {
  assertEquals(snapshotFileName(NAME), `n8c-snapshot-${NAME}.tar`);
  assertEquals(parseSnapshotInfo(JSON.stringify(INFO)), INFO);
  const bad: [string, string][] = [
    ["{", "not valid JSON"],
    ["[]", "not an object"],
    ["null", "not an object"],
    ["7", "not an object"],
    [JSON.stringify({ ...INFO, formatVersion: 2 }), "unknown formatVersion 2"],
    [JSON.stringify({ ...INFO, createdAt: 1 }), "bad createdAt"],
    [JSON.stringify({ ...INFO, n8cVersion: null }), "bad n8cVersion"],
    [JSON.stringify({ ...INFO, backup: undefined }), "bad backup"],
    [JSON.stringify({ ...INFO, backup: "../etc" }), "bad backup"],
  ];
  for (const [text, why] of bad) assertThrows(() => parseSnapshotInfo(text), Error, why);
});

// --- snapshot ---------------------------------------------------------------------------------

/** A host that n8c installed, whose dump, tar and mv leave the files they would write. */
class OldHost extends FakeRunner {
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

function oldHost(): OldHost {
  const r = new OldHost();
  r.files.set(STATE_PATH, JSON.stringify({ components: { n8n: { installedAt: "x" } } }));
  r.files.set(DEFAULT_CONFIG_PATH, EXAMPLE_YAML);
  r.files.set(OPERATOR_SECRETS_PATH, SECRETS);
  r.files.set("/etc/n8n/n8n.env", `DB_POSTGRESDB_PASSWORD=${PW}\n`);
  r.files.set("/var/lib/n8n/config", "{}");
  r.files.set("/usr/lib/node_modules/n8n/package.json", JSON.stringify({ version: "2.49.9" }));
  r.files.set(QDRANT_KEY_PATH, "k");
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

async function snapshot(r: FakeRunner, dryRun = false) {
  const log = new MemoryLogger();
  const code = await runSnapshot(ctxFor(r, log), { dryRun, output: OUT, version: "0.12.0" });
  return { code, lines: log.lines };
}

test("a snapshot is a new backup, the config and the secrets file in one root-only file", async () => {
  const r = oldHost();
  // What an earlier run that was killed left.
  r.dirs.set(STAGE, {});
  r.files.set(`${STAGE}/old`, "x");
  const res = await snapshot(r);
  assertEquals(res.code, 0, res.lines.join("\n"));
  const tar = r.calls.find((c) => c.line.startsWith("tar -cf"))!;
  assertEquals(
    tar.line,
    `tar -cf ${FILE}.partial -C ${STAGE} snapshot.json config.yaml secrets.yaml -C ${DIR} ${NAME}`,
  );
  // Root-only before tar writes into it.
  assertEquals(r.fileOptions.get(FILE), { mode: 0o600, owner: "root:root" });
  assertEquals(r.dirs.get(OUT), { mode: 0o700, owner: "root:root" });
  assert(!r.files.has(`${FILE}.partial`));
  assert(![...r.files.keys()].some((p) => p.startsWith(STAGE)), "the staging folder is gone");
  assertEquals(JSON.parse(r.files.get(`${F}/manifest.json`)!).status, "complete");
  const sync = r.calls.filter((c) => c.cmd === "sync").map((c) => c.line);
  assertEquals(sync.slice(-2), [`sync ${FILE}.partial`, `sync ${OUT}`]);
  const steps = [
    "preflight passed: room for the backup and for the snapshot file",
    `snapshot step 1 of 2: a new backup of this host into ${DIR}; n8n keeps running`,
    `backup complete: ${NAME}, 1 MB`,
    `snapshot step 2 of 2: writing ${FILE}: the backup ${NAME} (1 MB), ${DEFAULT_CONFIG_PATH} and ${OPERATOR_SECRETS_PATH}`,
    "  this copies the backup once; a large one takes a few minutes",
    "  written; flushing it to the disk",
    `snapshot complete: ${FILE}, 0 MB`,
  ].map((l) => res.lines.indexOf(l));
  assert(steps.every((n, i) => n >= 0 && (i === 0 || n > steps[i - 1])), `${steps}\n${res.lines.join("\n")}`);
  const at = res.lines.indexOf(`snapshot complete: ${FILE}, 0 MB`);
  assert(at > res.lines.indexOf(`backup complete: ${NAME}, 1 MB`), res.lines.join("\n"));
  const rest = res.lines.slice(at + 1).join("\n");
  assertStringIncludes(rest, "encryption key");
  assertStringIncludes(rest, "sudo n8c ctl install --from <the file>");
  assertStringIncludes(rest, "n8n on this host keeps running and nothing here changed");
  // n8n was never stopped.
  assert(!r.calls.some((c) => /^systemctl (stop|restart|start) /.test(c.line)));
});

test("the staged files are what the file holds: what it says, the config, the secrets file", async () => {
  const r = oldHost();
  const staged = new Map<string, string>();
  const write = r.writeFile.bind(r);
  r.writeFile = (path, content, opts) => {
    if (path.startsWith(`${STAGE}/`)) {
      staged.set(path.slice(STAGE.length + 1), content);
      assertEquals(opts, { mode: 0o600, owner: "root:root" });
    }
    return write(path, content, opts);
  };
  assertEquals((await snapshot(r)).code, 0);
  assertEquals(JSON.parse(staged.get("snapshot.json")!), INFO);
  assertEquals(staged.get("config.yaml"), EXAMPLE_YAML);
  assertEquals(staged.get("secrets.yaml"), SECRETS);
});

test("a host without a secrets file gets a snapshot without one", async () => {
  const r = oldHost();
  r.files.delete(OPERATOR_SECRETS_PATH);
  const res = await snapshot(r);
  assertEquals(res.code, 0);
  assertStringIncludes(res.lines.join("\n"), `${DEFAULT_CONFIG_PATH}; there is no ${OPERATOR_SECRETS_PATH} on this host`);
  assertEquals(
    r.calls.find((c) => c.line.startsWith("tar -cf"))!.line,
    `tar -cf ${FILE}.partial -C ${STAGE} snapshot.json config.yaml -C ${DIR} ${NAME}`,
  );
});

test("a snapshot dry run writes nothing and says what it would write", async () => {
  const r = oldHost();
  const before = new Map(r.files);
  const res = await snapshot(r, true);
  assertEquals(res.code, 0, res.lines.join("\n"));
  assertEquals(r.files, before);
  assertEquals(res.lines[0], "preflight passed: room for the backup and for the snapshot file");
  assertEquals(res.lines[1], `snapshot step 1 of 2: a new backup of this host into ${DIR} (dry run)`);
  assertStringIncludes(res.lines.at(-2)!, `snapshot step 2 of 2: would write the backup, ${DEFAULT_CONFIG_PATH} and`);
  assertEquals(res.lines.at(-1), "dry run: no snapshot written");
  assert(!r.calls.some((c) => c.line.startsWith("tar -cf")));
});

test("snapshot refusals write nothing: what backup refuses, an --output that is a file, no room for both", async () => {
  const cases: [(r: FakeRunner) => void, string][] = [
    [(r) => r.on("pg_isready -q", { code: 2 }), "ERROR preflight: postgres does not accept connections"],
    [(r) => r.files.set(OUT, "a file"), `ERROR preflight: ${OUT} (--output) is not a folder`],
    // The backup alone needs about 267 MB; the file needs what the backup holds once more.
    [
      (r) => r.on(/^df -Pk /, { stdout: DF(280_000) }),
      "ERROR preflight: not enough free disk on / for a snapshot: needs about 278 MB " +
      `(for ${DIR}, ${OUT}), 274 MB free`,
    ],
  ];
  for (const [change, want] of cases) {
    const r = oldHost();
    change(r);
    const before = new Map(r.files);
    const res = await snapshot(r);
    assertEquals(res.code, 1);
    assertEquals(res.lines, [want, "ERROR snapshot stopped before writing anything"]);
    assertEquals(r.files, before);
  }
});

test("a failed backup gives no snapshot file", async () => {
  const r = oldHost().on(/^pg_dump /, { code: 1, stderr: "pg_dump: boom" });
  const res = await snapshot(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.at(-1), "ERROR snapshot: no file written, as the backup is not complete");
  assert(!r.calls.some((c) => c.line.startsWith("tar -cf")));
  // A dry run that backup refuses on its own says no more than backup.
  const dry = oldHost();
  dry.dirs.delete(DIR);
  assertEquals((await snapshot(dry, true)).code, 1);
});

test("when the file cannot be written the backup stays, and no half file", async () => {
  const r = oldHost().on(/^tar -cf /, { code: 2, stderr: "tar: no space left on device" });
  const res = await snapshot(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-2), [
    `ERROR snapshot failed: tar -cf ${FILE}.partial -C ${STAGE} snapshot.json config.yaml secrets.yaml -C ${DIR} ${NAME} ` +
    "exited 2: tar: no space left on device",
    `ERROR the backup ${NAME} is complete and stays in ${DIR}; no snapshot file was written`,
  ]);
  assert(![...r.files.keys()].some((p) => p.startsWith(OUT)), "nothing is left in the output folder");
  assertEquals(JSON.parse(r.files.get(`${F}/manifest.json`)!).status, "complete");
});

// --- install --from -----------------------------------------------------------------------------

const BACKUP_FILES = ["db.dump", "etc-n8n.tar.gz", "var-lib-n8n.tar.gz", "qdrant.snapshot"];
function manifest(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    formatVersion: 1,
    status: "complete",
    createdAt: "2026-12-13T03:00:00.000Z",
    n8nctlVersion: "0.12.0",
    n8nVersion: "2.49.9",
    nodeVersion: "24.1.0",
    postgresVersion: "16.4",
    qdrantVersion: "1.18.1",
    database: "n8n",
    databaseBytes: 8_000_000,
    n8nRunning: true,
    files: Object.fromEntries(BACKUP_FILES.map((f) => [f, { size: f.length, sha256: SUM }])),
    qdrantCollections: ["docs"],
    warnings: [],
    ...over,
  });
}

/** What the snapshot file holds, by entry; the backup's files are their names. */
interface Tar {
  [entry: string]: string;
}
const tarOf = (over: Tar = {}): Tar => ({
  "snapshot.json": JSON.stringify(INFO),
  "config.yaml": EXAMPLE_YAML,
  "secrets.yaml": SECRETS,
  [`${NAME}/manifest.json`]: manifest(),
  ...Object.fromEntries(BACKUP_FILES.map((f) => [`${NAME}/${f}`, f])),
  ...over,
});

/**
 * A bare host with the snapshot file on it. tar lists, prints and unpacks `tar`; what install would
 * set up for restore answers already, as install's steps are replaced in these tests.
 */
class NewHost extends FakeRunner {
  tar: Tar = tarOf();
  override run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const done = (stdout: string) => {
      super.run(cmd, args, opts);
      return Promise.resolve({ code: 0, stdout, stderr: "" });
    };
    if (cmd === "tar" && args[0] === "-tf") return done(Object.keys(this.tar).join("\n") + "\n");
    if (cmd === "tar" && args[0] === "-xOf" && args[2] in this.tar) return done(this.tar[args[2]]);
    if (cmd === "tar" && args[0] === "-xf" && args[1] === SNAPSHOT && !this.unpackFails) {
      for (const [entry, text] of Object.entries(this.tar)) {
        if (entry.startsWith(`${NAME}/`)) this.files.set(`${args[3]}/${entry}`, text);
      }
    }
    if (cmd === "tar" && args[0] === "-xzpf" && args[1].endsWith("/etc-n8n.tar.gz")) {
      this.files.set("/etc/n8n/n8n.env", `DB_POSTGRESDB_PASSWORD=${PW}\n`);
    }
    return super.run(cmd, args, opts);
  }
  unpackFails = false;
}
const SNAPSHOT = "/root/n8c-snapshot.tar";

const BARE = [
  ["ss -Htln", { stdout: "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n" }],
  [/^systemctl show /, { stdout: "LoadState=not-found\nActiveState=inactive\n" }],
] as const;

/** A bare host: nothing of n8n listens or is loaded. After `installed` ran, every status check passes. */
async function newHost(): Promise<NewHost> {
  const r = new NewHost();
  healthyRunner(r);
  const fresh = freshHost();
  for (const [p, t] of fresh.files) r.files.set(p, t);
  for (const [url, a] of fresh.responses) r.responses.set(url, a);
  r.files.delete(OPERATOR_SECRETS_PATH);
  r.files.delete("/usr/lib/node_modules/n8n/package.json");
  r.files.set(SNAPSHOT, "tar");
  r.dirs.set(DIR, { mode: 0o700, owner: "root:root" });
  const verifier = await scramVerifier(PW);
  r.on("id -u", { stdout: "0\n" })
    .on(/^getent (passwd|group) /, { code: 2 })
    .on("/usr/local/bin/qdrant --version", { stdout: "qdrant 1.18.1\n" })
    .on(/^sha256sum /, { stdout: `${SUM}  f\n` })
    .on(/^df -Pk /, { stdout: DF(20_000_000) })
    .on(/^psql /)
    .on(/^psql .*SELECT 1 FROM pg_database WHERE datname = '\w+'$/, { stdout: "1\n" })
    .on(/^psql .*FROM pg_authid/, { stdout: `1 0 ${verifier}\n` })
    .on(/^(systemctl|systemd-run|cp|chmod|chown|tar|pg_restore|sync|rmdir) /);
  for (const [match, result] of BARE) r.on(match, result);
  r.responses.set("http://127.0.0.1:6333/collections", {
    status: 200,
    body: JSON.stringify({ result: { collections: [{ name: "docs" }] } }),
  });
  return r;
}

/** install's steps, replaced: one step that leaves what restore needs of an installed host. */
function installed(r: NewHost, events: string[], fails = false): Step[] {
  let done = false;
  return [{
    name: "test install",
    check: () => Promise.resolve(done ? { state: "done" } : { state: "needed", reason: "missing" }),
    apply: () => {
      if (fails) return Promise.reject(new Error("apt-get failed"));
      events.push(`installed with ${r.files.has(DEFAULT_CONFIG_PATH) ? "a" : "no"} config and ` +
        `${r.files.has(OPERATOR_SECRETS_PATH) ? "a" : "no"} secrets file`);
      r.files.set(STATE_PATH, JSON.stringify({ components: { n8n: { installedAt: "x" } } }));
      r.files.set("/etc/n8n/n8n.env", "DB_POSTGRESDB_PASSWORD=other\n");
      r.files.set("/var/lib/n8n/config", "{}");
      r.files.set("/usr/lib/node_modules/n8n/package.json", JSON.stringify({ version: "2.49.9" }));
      r.files.set(QDRANT_KEY_PATH, "k");
      r.dirs.set(QDRANT_STORAGE, { mode: 0o750, owner: "qdrant:qdrant" });
      healthyRunner(r);
      r.on(/^df -Pk /, { stdout: DF(20_000_000) })
        .on(/^(systemctl|systemd-run) (stop|start|restart|reset-failed|daemon-reload|is-active|--|-)/);
      done = true;
      return Promise.resolve();
    },
  }];
}

async function from(r: NewHost, opts: { dryRun?: boolean; installFails?: boolean; src?: SnapshotSource } = {}) {
  const log = new MemoryLogger();
  const events: string[] = [];
  const src = opts.src ?? await readSnapshot(r, SNAPSHOT, DEFAULT_CONFIG_PATH);
  const code = await runInstallFrom(ctxFor(r, log, src.cfg), src, {
    dryRun: opts.dryRun ?? false,
    steps: () => installed(r, events, opts.installFails),
    n8nReadyTimeoutMs: 50,
  });
  return { code, lines: log.lines, events, text: log.lines.join("\n") };
}

test("readSnapshot takes the config of the file on a bare host, and the host's own when there is one", async () => {
  const r = await newHost();
  const src = await readSnapshot(r, SNAPSHOT, DEFAULT_CONFIG_PATH);
  assertEquals(src.info, INFO);
  assertEquals(src.manifest.databaseBytes, 8_000_000);
  assertEquals(src.configText, EXAMPLE_YAML);
  assertEquals(src.secretsText, SECRETS);
  assertEquals(src.cfg, exampleConfig());

  const own = EXAMPLE_YAML.replace("port: 5678", "port: 5679");
  assert(own !== EXAMPLE_YAML);
  r.files.set(DEFAULT_CONFIG_PATH, own);
  delete r.tar["secrets.yaml"];
  const kept = await readSnapshot(r, SNAPSHOT, DEFAULT_CONFIG_PATH);
  assertEquals(kept.configText, null);
  assertEquals(kept.secretsText, null);
  assertEquals(kept.cfg.n8n.port, 5679);
});

test("readSnapshot says in one line why a file is not a snapshot", async () => {
  const cases: [(r: NewHost) => void, string][] = [
    [(r) => r.files.delete(SNAPSHOT), `${SNAPSHOT} (--from) is not a file`],
    [
      (r) => r.on(/^tar -tf /, { code: 2, stderr: "tar: not a tar archive" }) && (r.tar = {}),
      `${SNAPSHOT} (--from) is not a snapshot of n8c ctl: it holds no snapshot.json or no config.yaml`,
    ],
    [(r) => delete r.tar["config.yaml"], "it holds no snapshot.json or no config.yaml"],
    [(r) => r.tar["snapshot.json"] = "{", `${SNAPSHOT} (--from): snapshot.json: not valid JSON`],
    [
      (r) => r.tar[`${NAME}/manifest.json`] = "{",
      `${SNAPSHOT} (--from): the manifest of its backup ${NAME}: not valid JSON`,
    ],
  ];
  for (const [change, why] of cases) {
    const r = await newHost();
    change(r);
    await assertRejects(() => readSnapshot(r, SNAPSHOT, DEFAULT_CONFIG_PATH), Error, why);
  }
  // A file tar cannot list.
  const r = new FakeRunner().on(/^tar -tf /, { code: 2, stderr: "tar: not a tar archive" });
  r.files.set(SNAPSHOT, "x");
  await assertRejects(
    () => readSnapshot(r, SNAPSHOT, DEFAULT_CONFIG_PATH),
    Error,
    `${SNAPSHOT} (--from) is not a snapshot of n8c ctl: tar cannot list it: `,
  );
});

test("readSnapshot names the snapshot's config when that is not valid, and passes other errors on", async () => {
  const r = await newHost();
  r.tar["config.yaml"] = EXAMPLE_YAML.replace("port: 5678", "port: nine");
  const e = await assertRejects(() => readSnapshot(r, SNAPSHOT, DEFAULT_CONFIG_PATH), ConfigError);
  assertStringIncludes((e as ConfigError).problems[0], `config.yaml in ${SNAPSHOT}: `);
});

test("install --from writes the config and the secrets file, installs, unpacks the backup and restores it", async () => {
  const r = await newHost();
  const res = await from(r);
  assertEquals(res.code, 0, res.text);
  assertEquals(res.events, ["installed with a config and a secrets file"]);
  assertEquals(r.files.get(DEFAULT_CONFIG_PATH), EXAMPLE_YAML);
  assertEquals(r.fileOptions.get(DEFAULT_CONFIG_PATH), { mode: 0o600, owner: "root:root" });
  assertEquals(r.files.get(OPERATOR_SECRETS_PATH), SECRETS);
  assertEquals(r.fileOptions.get(OPERATOR_SECRETS_PATH), { mode: 0o600, owner: "root:root" });
  assert(r.calls.some((c) => c.line === `tar -xf ${SNAPSHOT} -C ${DIR} --no-same-owner ${NAME}`));
  const order = [
    `snapshot ${SNAPSHOT}: n8n 2.49.9, backup ${NAME}, made by n8c 0.12.0`,
    `config: the one in the snapshot; it is written to ${DEFAULT_CONFIG_PATH}`,
    "preflight passed: the snapshot fits this config, and there is room to unpack and restore it",
    "install --from step 1 of 4: the config and the secrets file",
    `wrote ${DEFAULT_CONFIG_PATH}`,
    `wrote ${OPERATOR_SECRETS_PATH}`,
    "install --from step 2 of 4: install n8n 2.49.9 and what it needs on this host; this is the long part on a new host",
    "preflight passed",
    `install --from step 3 of 4: unpack the backup ${NAME} (1 MB) into ${DIR}`,
    `unpacked the backup ${NAME} into ${DIR}`,
    "install --from step 4 of 4: restore the database (8 MB), n8n's files and qdrant; n8n stops for it and starts again at the end",
    `restore from ${F}`,
    `restore complete from ${NAME}`,
    `install --from complete: this host runs n8n with the data of the snapshot ${SNAPSHOT}`,
  ].map((l) => res.lines.indexOf(l));
  assert(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), `${order}\n${res.text}`);
  // The database password of the old host is the one n8n has now.
  assertEquals(r.files.get("/etc/n8n/n8n.env"), `DB_POSTGRESDB_PASSWORD=${PW}\n`);
});

test("install --from keeps a config and a secrets file that the host has", async () => {
  const r = await newHost();
  const own = `${EXAMPLE_YAML}# changed for this host\n`;
  r.files.set(DEFAULT_CONFIG_PATH, own);
  r.files.set(OPERATOR_SECRETS_PATH, 'smtpPassword: "mine"\n');
  r.fileOptions.set(OPERATOR_SECRETS_PATH, { mode: 0o600, owner: "root:root" });
  const res = await from(r);
  assertEquals(res.code, 0, res.text);
  assertEquals(r.files.get(DEFAULT_CONFIG_PATH), own);
  assertEquals(r.files.get(OPERATOR_SECRETS_PATH), 'smtpPassword: "mine"\n');
  assertStringIncludes(res.text, `config: ${DEFAULT_CONFIG_PATH} of this host (the one in the snapshot is not used)`);
  assert(!res.text.includes("wrote "));
  assertStringIncludes(res.text, "nothing to write: this host has both already");
});

test("an install --from dry run changes nothing, and install sees the files that the real run writes first", async () => {
  const r = await newHost();
  const before = new Map(r.files);
  const log = new MemoryLogger();
  const src = await readSnapshot(r, SNAPSHOT, DEFAULT_CONFIG_PATH);
  const seen: unknown[] = [];
  const steps = ({ runner }: { runner: FakeRunner }): Step[] => [{
    name: "reads the config and the secrets",
    async check() {
      seen.push(
        await runner.readFile(DEFAULT_CONFIG_PATH) === EXAMPLE_YAML,
        await runner.readFile(OPERATOR_SECRETS_PATH),
        await runner.exists(OPERATOR_SECRETS_PATH),
        await runner.exists("/nowhere"),
        (await runner.stat(OPERATOR_SECRETS_PATH))?.mode,
        await runner.stat("/nowhere"),
        await runner.readRegularFile(OPERATOR_SECRETS_PATH, 100),
        await runner.readFile("/etc/fstab"),
        (await runner.run("id", ["-u"])).stdout,
        runner.files === r.files,
      );
      seen.push((await runner.readRegularFile("/etc/os-release", 1000)).kind);
      return { state: "needed", reason: "missing" };
    },
    apply: () => Promise.reject(new Error("a dry run applies nothing")),
  }];
  const code = await runInstallFrom(ctxFor(r, log, src.cfg), src, {
    dryRun: true,
    steps: (ctx) => steps(ctx as unknown as { runner: FakeRunner }),
  });
  assertEquals(code, 0, log.lines.join("\n"));
  assertEquals(r.files, before);
  assertEquals(seen, [
    true,
    SECRETS,
    true,
    false,
    0o600,
    null,
    { kind: "file", text: SECRETS },
    "UUID=1234-abcd / ext4 defaults 0 1\n",
    "0\n",
    true,
    "file",
  ]);
  assertEquals(log.lines, [
    `snapshot ${SNAPSHOT}: n8n 2.49.9, backup ${NAME}, made by n8c 0.12.0`,
    `config: the one in the snapshot; it is written to ${DEFAULT_CONFIG_PATH}`,
    "preflight passed: the snapshot fits this config, and there is room to unpack and restore it",
    "install --from step 1 of 4: the config and the secrets file (dry run)",
    `would write ${DEFAULT_CONFIG_PATH} from the snapshot`,
    `would write ${OPERATOR_SECRETS_PATH} from the snapshot`,
    "install --from step 2 of 4: install n8n 2.49.9 and what it needs on this host (dry run)",
    "preflight passed",
    "would reads the config and the secrets: missing",
    "dry run: 1 steps would run, 0 already done",
    "install --from step 3 of 4: unpack the backup (dry run)",
    `would unpack the backup ${NAME} (1 MB) into ${DIR}`,
    "install --from step 4 of 4: restore the data (dry run)",
    `would restore ${NAME}: the database (8 MB), n8n's files and qdrant`,
    "dry run: nothing changed",
  ]);
});

test("install --from refuses before any change what restore would refuse afterwards", async () => {
  const cases: [(r: NewHost) => void, string][] = [
    [
      (r) => r.tar[`${NAME}/manifest.json`] = manifest({ status: "incomplete" }),
      `the backup ${NAME} in ${SNAPSHOT} is not complete`,
    ],
    [
      (r) => r.tar[`${NAME}/manifest.json`] = manifest({ files: { "db.dump": { size: 7, sha256: SUM } } }),
      `the backup ${NAME} in ${SNAPSHOT} lacks etc-n8n.tar.gz, var-lib-n8n.tar.gz`,
    ],
    [
      (r) => r.tar[`${NAME}/manifest.json`] = manifest({ database: "other" }),
      `the snapshot holds the database other, but postgres.database in ${DEFAULT_CONFIG_PATH} is n8n; they must be the same`,
    ],
    [
      (r) => r.tar[`${NAME}/manifest.json`] = manifest({ n8nVersion: "2.50.1" }),
      `the snapshot was made with n8n 2.50.1, but n8n.version in ${DEFAULT_CONFIG_PATH} is 2.49.9: n8n cannot ` +
      "read the data of a newer n8n; set n8n.version to 2.50.1 or later",
    ],
    [
      (r) => r.files.set(`${F}/manifest.json`, manifest({ createdAt: "2026-01-01T00:00:00.000Z" })),
      `${F} exists already and is not the backup of this snapshot; move it away, or restore it by its name with ` +
      "`n8c ctl restore`",
    ],
    [(r) => r.files.set(`${F}/other`, "x"), `${F} exists already and is not the backup of this snapshot`],
    [
      (r) => r.on(/^df -Pk /, { stdout: DF(200_000) }),
      "not enough free disk on / for the snapshot: needs about 272 MB " +
      `(for ${DIR}, /var/lib/postgresql, /var/lib/n8n, /var/lib/qdrant), 196 MB free`,
    ],
    [(r) => r.on(/^df -Pk /, { code: 1, stderr: "df: boom" }), "cannot check the free disk: df -Pk "],
  ];
  for (const [change, want] of cases) {
    const r = await newHost();
    change(r);
    const before = new Map(r.files);
    const res = await from(r);
    assertEquals(res.code, 1, res.text);
    assertStringIncludes(res.lines.at(-2)!, `ERROR preflight: ${want}`);
    assertEquals(res.lines.at(-1), "ERROR install stopped before changing anything");
    assertEquals(r.files, before);
    assertEquals(res.events, []);
  }
});

test("a snapshot without a qdrant snapshot asks for no room for qdrant and restores without it", async () => {
  const r = await newHost();
  const files = Object.fromEntries(BACKUP_FILES.slice(0, 3).map((f) => [f, { size: f.length, sha256: SUM }]));
  r.tar[`${NAME}/manifest.json`] = manifest({ files, qdrantVersion: "none", qdrantCollections: [] });
  delete r.tar[`${NAME}/qdrant.snapshot`];
  const dry = await from(r, { dryRun: true });
  assertEquals(dry.lines.at(-2), `would restore ${NAME}: the database (8 MB), n8n's files`);
  r.on(/^df -Pk /, { stdout: DF(200_000) });
  assertStringIncludes((await from(r)).text, `(for ${DIR}, /var/lib/postgresql, /var/lib/n8n), 196 MB free`);
});

test("a failed install restores nothing, and the same command goes on from there", async () => {
  const r = await newHost();
  const failed = await from(r, { installFails: true });
  assertEquals(failed.code, 1);
  assertEquals(
    failed.lines.at(-1),
    "ERROR the install did not finish, so nothing was restored; fix what it names, then run the same command again: " +
      `sudo n8c ctl install --from ${SNAPSHOT}`,
  );
  assert(!r.calls.some((c) => c.line.startsWith("tar -xf")));
  // The config is on the host now; the second run uses it and writes nothing over it.
  const again = await from(r);
  assertEquals(again.code, 0, again.text);
  assertStringIncludes(again.text, "of this host (the one in the snapshot is not used)");
  assertStringIncludes(again.text, `restore complete from ${NAME}`);
});

test("a dry run stops at an install that would be refused", async () => {
  const r = await newHost();
  r.on("id -u", { stdout: "1000\n" });
  const res = await from(r, { dryRun: true });
  assertEquals(res.code, 1);
  assert(!res.text.includes("would unpack"));
});

test("a backup that cannot be unpacked leaves no half folder", async () => {
  const r = await newHost();
  r.unpackFails = true;
  r.on(/^tar -xf /, { code: 2, stderr: "tar: unexpected end of file" });
  const res = await from(r);
  assertEquals(res.code, 1);
  assertEquals(res.lines.slice(-2), [
    `ERROR could not unpack the backup ${NAME} into ${DIR}: tar -xf ${SNAPSHOT} -C ${DIR} --no-same-owner ${NAME} ` +
    "exited 2: tar: unexpected end of file",
    "ERROR n8n is installed and empty, and nothing was restored; fix what it names, then run the same command again: " +
    `sudo n8c ctl install --from ${SNAPSHOT}`,
  ]);
  assert(![...r.files.keys()].some((p) => p.startsWith(F)));
});

test("a backup that an earlier run unpacked is not unpacked again; a failed restore says how to go on", async () => {
  const r = await newHost();
  for (const [entry, text] of Object.entries(r.tar)) {
    if (entry.startsWith(`${NAME}/`)) r.files.set(`${DIR}/${entry}`, text);
  }
  r.on(/^pg_restore /, { code: 1, stderr: "pg_restore: boom" });
  const res = await from(r);
  assertEquals(res.code, 1);
  assert(!r.calls.some((c) => c.line.startsWith("tar -xf")));
  assertStringIncludes(res.text, `the backup ${NAME} is in ${DIR} already`);
  assertEquals(
    res.lines.at(-1),
    `ERROR n8n is installed, but the restore of ${NAME} did not finish; do what it says above, then run: ` +
      `sudo n8c ctl restore ${NAME}`,
  );
});
