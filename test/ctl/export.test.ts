import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "./helpers/assert.ts";
import { DEFAULT_CONFIG_PATH } from "../../src/ctl/core/config.ts";
import { RealRunner } from "../../src/ctl/core/real-runner.ts";
import type { RunOptions, RunResult } from "../../src/ctl/core/runner.ts";
import { OPERATOR_SECRETS_PATH } from "../../src/ctl/core/secrets.ts";
import { main, VERSION as N8C } from "../../src/ctl/main.ts";
import { BACKUP_NAME, parseManifest } from "../../src/ctl/modules/backup.ts";
import { archiveForeignN8nFiles } from "../../src/ctl/modules/n8n-backup.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { parseEnvFile } from "../../src/ctl/commands/adopt-preflight.ts";
import {
  AdoptHost,
  EXTRA_SECRET,
  type HostOptions,
  KEY,
  OLD_SECRET,
  PW,
  VERSION,
} from "./helpers/adopt-host.ts";

const NAME = `20261213T030000Z_${VERSION}`;
const OUT = "/var/backups/n8n";
const F = `${OUT}/${NAME}`;
const SHA = "a".repeat(64);
const FACTS = /^psql .*pg_available_extension_versions/;

/** The host of the adopt tests, without anything of n8c's: export needs no config there. */
class ExportHost extends AdoptHost {
  /** The staged files as the first archive found them. */
  staged = new Map<string, string>();
  noPsql = false;

  constructor(o: HostOptions = {}) {
    super(o);
    this.files.delete(DEFAULT_CONFIG_PATH);
    this.files.delete(OPERATOR_SECRETS_PATH);
    this.files.set("/proc/812/status", `Name:\tnode\nUid:\t${this.users.get(this.oldUser)!.uid}\t1\t1\t1\n`);
    this.on(FACTS, { stdout: "16.4|83886080||\n" });
    for (const v of [16, 17]) this.files.set(`/usr/lib/postgresql/${v}/bin/pg_dump`, "");
    this.on(/^sha256sum /, { stdout: `${SHA}  x\n` });
    this.on(/^find /, { stdout: "" });
  }

  override async run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    if (cmd === "tar") {
      const line = ["tar", ...args].join(" ");
      if (args[0] === "-cf") {
        for (const [p, text] of this.files) if (p.includes("/staging/")) this.staged.set(p, text);
      }
      const res = await super.run(cmd, args, opts);
      const answer = res.code === 127 ? { code: 0, stdout: "", stderr: "" } : res;
      this.changes.push(line);
      if (args[0].startsWith("-c") && answer.code < 2) this.files.set(args[1], "archive");
      return answer;
    }
    // The tools of the server's own version, by their path.
    if (cmd.startsWith("/usr/lib/postgresql/")) {
      const res = await super.run(cmd.slice(cmd.lastIndexOf("/") + 1), args, opts);
      this.calls.at(-1)!.line = [cmd, ...args].join(" ");
      return res;
    }
    if (cmd === "psql" && this.noPsql) return { code: 127, stdout: "", stderr: "" };
    // discover asks it; it only reads.
    if ([cmd, ...args].join(" ") === "nginx -T") return { code: 127, stdout: "", stderr: "" };
    if (cmd === "gzip") {
      this.files.set(`${args[0]}.gz`, "archive");
      this.files.delete(args[0]);
      return { code: 0, stdout: "", stderr: "" };
    }
    return await super.run(cmd, args, opts);
  }

  env_(): Map<string, string> {
    return parseEnvFile(this.staged.get(`${F}/staging/etc/n8n/n8n.env`) ?? "");
  }
}

async function run(h: AdoptHost, ...args: string[]): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await main(["export", ...args], {
    runner: h,
    out: (l) => lines.push(l),
    now: () => h.now,
    lock: () => Promise.reject(new Error("export takes no lock")),
    openLog: () => {
      throw new Error("export writes no log");
    },
  });
  const text = lines.join("\n");
  const commands = h.calls.map((c) => c.line).join("\n");
  for (const s of [PW, KEY, EXTRA_SECRET, OLD_SECRET]) {
    assert(!text.includes(s), `a secret in the output: ${text}`);
    assert(!commands.includes(s), "a secret on a command line");
  }
  return { code, text };
}

/** What changed on the host outside the export's own folder. */
const elsewhere = (h: AdoptHost) => h.changes.filter((c) => !c.includes(OUT) || /^(systemctl|usermod|apt-get)/.test(c));

test("export writes a complete backup and changes nothing else on the host", async () => {
  const h = new ExportHost();
  const before = new Map(h.files);
  const { code, text } = await run(h);
  assertEquals(code, 0, text);
  assert(BACKUP_NAME.test(NAME));
  const m = parseManifest(h.files.get(`${F}/manifest.json`)!);
  assertEquals(m, {
    formatVersion: 1,
    status: "complete",
    createdAt: "2026-12-13T03:00:00.000Z",
    finishedAt: "2026-12-13T03:00:00.000Z",
    n8nctlVersion: N8C,
    n8nVersion: VERSION,
    nodeVersion: "unknown",
    postgresVersion: "16.4",
    qdrantVersion: "none",
    database: "n8n",
    databaseBytes: 83_886_080,
    n8nRunning: true,
    files: {
      "db.dump": { size: 4, sha256: SHA },
      "etc-n8n.tar.gz": { size: 7, sha256: SHA },
      "var-lib-n8n.tar.gz": { size: 7, sha256: SHA },
    },
    qdrantCollections: [],
    warnings: [],
  });
  // The secrets were staged in the folder; nothing of that stays.
  assertEquals((await h.listDir(F)).sort(), ["db.dump", "etc-n8n.tar.gz", "manifest.json", "var-lib-n8n.tar.gz"]);
  assertEquals(h.dirs.get(F), { mode: 0o700, owner: "root:root" });
  assertEquals(h.dirs.get(OUT), { mode: 0o700, owner: "root:root" });
  assertEquals(h.fileOptions.get(`${F}/manifest.json`), { mode: 0o600, owner: "root:root" });
  for (const [p, t] of before) assertEquals(h.files.get(p), t, p);
  assertEquals(elsewhere(h), []);
  assertEquals(h.running(), "old");
  // pg_dump as n8n's own role; the password in the environment.
  const dump = h.calls.find((c) => c.cmd === "pg_dump")!;
  assertEquals(dump.line, `/usr/lib/postgresql/16/bin/pg_dump -h 127.0.0.1 -p 5432 -U n8n_user -d n8n -Fc -f ${F}/db.dump`);
  assertEquals(dump.opts.env, { PGPASSWORD: PW });
  assert(h.calls.some((c) => c.line === `/usr/lib/postgresql/16/bin/pg_restore -l ${F}/db.dump`));
  for (
    const part of [
      "preflight passed",
      `found n8n ${VERSION} (pid 812), run as the user node, from /usr/lib/node_modules/n8n`,
      "found n8n's files in /home/node/.n8n (12 MB)",
      "found the database n8n (80 MB) in Postgres 16.4, with the role n8n_user",
      'N8N_USER_FOLDER: "/home/node" -> "/var/lib/n8n"',
      "settings that n8n has now and that are not in the export: MY_SERVICE_TOKEN",
      "nginx is not in the export",
      `export complete: ${F}, 1 MB`,
      "sudo n8c ctl discover --output",
      "sudo n8c ctl install",
      `sudo n8c ctl restore ${NAME}`,
      "backup.directory",
      "stop n8n on this host before",
      `n8n.version ${VERSION}`,
      "postgres.database n8n",
      "postgres.user n8n_user",
      "n8n.port 5678 and n8n.listenAddress 127.0.0.1",
      "n8nEnv of /etc/n8nctl/secrets.yaml: N8N_LICENSE_ACTIVATION_KEY",
    ]
  ) assertStringIncludes(text, part);
  assert(!text.includes("qdrant runs"));
});

test("the env file in the export is the one that install writes, with n8n's key, password and settings", async () => {
  const h = new ExportHost();
  assertEquals((await run(h)).code, 0);
  assertEquals(h.staged.get(`${F}/staging/etc/n8n/encryption-key`), `${KEY}\n`);
  const env = h.env_();
  assertEquals(env.get("N8N_ENCRYPTION_KEY"), KEY);
  assertEquals(env.get("DB_POSTGRESDB_PASSWORD"), PW);
  assertEquals(env.get("DB_POSTGRESDB_HOST"), "127.0.0.1");
  assertEquals(env.get("DB_POSTGRESDB_USER"), "n8n_user");
  assertEquals(env.get("N8N_HOST"), "n8n.example.com");
  assertEquals(env.get("N8N_USER_FOLDER"), "/var/lib/n8n");
  assertEquals(env.get("GENERIC_TIMEZONE"), "Europe/Berlin");
  assertEquals(env.get("N8N_LICENSE_ACTIVATION_KEY"), EXTRA_SECRET);
  assertEquals(env.has("MY_SERVICE_TOKEN"), false);
});

test("a dry run writes nothing and says what it would do", async () => {
  const h = new ExportHost();
  const { code, text } = await run(h, "--dry-run", "--output", "/srv/out/");
  assertEquals(code, 0, text);
  assertEquals(h.changes, []);
  assertStringIncludes(text, `export: /srv/out/${NAME} (dry run)`);
  assertStringIncludes(text, "would postgres: db.dump");
  assertStringIncludes(text, "dry run: nothing written");
});

test("names that n8c does not take are exported under names that it takes", async () => {
  for (const database of ["Flows-DB", "f".repeat(40)]) {
    const h = new ExportHost({ env: { DB_POSTGRESDB_DATABASE: database, DB_POSTGRESDB_USER: undefined } });
    const { code, text } = await run(h);
    assertEquals(code, 0, text);
    assertStringIncludes(h.calls.find((c) => c.cmd === "pg_dump")!.line, `-U postgres -d ${database} `);
    assertEquals(parseManifest(h.files.get(`${F}/manifest.json`)!).database, "n8n");
    assertEquals([h.env_().get("DB_POSTGRESDB_DATABASE"), h.env_().get("DB_POSTGRESDB_USER")], ["n8n", "n8n_user"]);
    assertStringIncludes(text, `WARN the database is ${database} here and n8n in the export`);
    assertStringIncludes(text, "WARN the database user is postgres here and n8n_user in the export");
  }
});

test("n8n without a user folder or a unit is exported too", async () => {
  const h = new ExportHost({ noHome: true, env: { _: "/usr/lib/node_modules/n8n/bin/n8n" } });
  h.files.set("/proc/812/cgroup", "0::/user.slice/session-3.scope\n");
  const { code, text } = await run(h);
  assertEquals(code, 0, text);
  assertStringIncludes(text, "found n8n's files in /srv/n8n/.n8n");
  assertStringIncludes(h.changes.find((c) => c.includes("--transform"))!, "-C /srv/n8n/.n8n .");
});

test("SMTP travels whole with its password, or is named as missing", async () => {
  const smtp = {
    N8N_EMAIL_MODE: "smtp",
    N8N_SMTP_HOST: "smtp.example.com",
    N8N_SMTP_PORT: "465",
    N8N_SMTP_USER: "mailer",
    N8N_SMTP_SENDER: "n8n@example.com",
    N8N_SMTP_SSL: "true",
  };
  const h = new ExportHost({ env: { ...smtp, N8N_SMTP_PASS: OLD_SECRET } });
  const res = await run(h);
  assertEquals(h.env_().get("N8N_SMTP_PASS"), OLD_SECRET);
  assertEquals(h.env_().get("N8N_SMTP_PORT"), "465");
  assertStringIncludes(res.text, "smtpPassword");
  const none = new ExportHost({ env: smtp });
  await run(none);
  assertEquals(none.env_().get("N8N_SMTP_PASS"), "");
  const half = new ExportHost({ env: { ...smtp, N8N_SMTP_SSL: undefined } });
  const { code, text } = await run(half);
  assertEquals(code, 0, text);
  assertEquals(half.env_().has("N8N_SMTP_HOST"), false);
  assertStringIncludes(text, "WARN n8n's SMTP settings are not in the export");
});

test("what cannot be carried is named", async () => {
  const h = new ExportHost({
    env: {
      N8N_LISTEN_ADDRESS: undefined,
      WEBHOOK_URL: "https://hooks.example.com/",
      N8N_EDITOR_BASE_URL: "https://bob:pw@example.com/",
      N8N_PATH: "/flows/",
      N8N_BINARY_DATA_STORAGE_PATH: "/home/node/.n8n/binaryData;/home/node/.n8n-more",
      N8N_CUSTOM_EXTENSIONS: "/srv/nodes",
      N8N_LOG_FILE_LOCATION: "./logs",
      GENERIC_TIMEZONE: undefined,
      N8N_CERT_DIR: "/home/node//.n8n/certs",
      N8N_LINK: "https://example.com//x",
      DB_POSTGRESDB_SSL_ENABLED: "true",
      DB_POSTGRESDB_SSL_CA: OLD_SECRET,
      N8N_RUNNERS_MODE: "external",
    },
  });
  h.on(/^find /, {
    stdout: "/home/node/.n8n/a\t/mnt/big\0/home/node/.n8n/b\t./config\0/home/node/.n8n/c\t../x\0" +
      "/home/node/.n8n/d\t/home/node/.n8n/config\0",
  });
  h.on(FACTS, { stdout: "17.2|1024||\n" });
  h.psExtra = "    700 ./qdrant --config-path x\n";
  const { code, text } = await run(h);
  assertEquals(code, 0, text);
  assertEquals(h.env_().get("N8N_BINARY_DATA_STORAGE_PATH"), "/var/lib/n8n/.n8n/binaryData;/home/node/.n8n-more");
  assertEquals(h.env_().get("N8N_LISTEN_ADDRESS"), "0.0.0.0");
  assertEquals(h.env_().get("N8N_CERT_DIR"), "/var/lib/n8n/.n8n/certs");
  assertEquals(h.env_().get("N8N_LINK"), "https://example.com//x");
  assertEquals([...h.env_().keys()].filter((n) => n.startsWith("DB_POSTGRESDB_SSL")), []);
  for (
    const part of [
      "WARN n8n's webhook address is https://hooks.example.com/ (WEBHOOK_URL) here",
      "WARN n8n's editor address is an address with a user or password (N8N_EDITOR_BASE_URL) here",
      "N8N_PATH cannot be kept",
      "WARN N8N_BINARY_DATA_STORAGE_PATH points into /home/node/.n8n here",
      "WARN N8N_BINARY_DATA_STORAGE_PATH, N8N_CUSTOM_EXTENSIONS, N8N_LOG_FILE_LOCATION",
      "WARN 3 symbolic links in /home/node/.n8n",
      '"/home/node/.n8n/a", "/home/node/.n8n/c", "/home/node/.n8n/d"',
      "WARN the dump is of Postgres 17",
      "WARN a qdrant runs on this host (pid 700)",
      "WARN DB_POSTGRESDB_SSL_CA, DB_POSTGRESDB_SSL_ENABLED are not in the export",
      "WARN N8N_RUNNERS_MODE is external",
    ]
  ) assertStringIncludes(text, part);
});

test("an address that only this host has is named", async () => {
  const h = new ExportHost();
  h.listen = "192.0.2.10";
  const { code, text } = await run(h);
  assertEquals(code, 0, text);
  assertEquals(h.env_().get("N8N_LISTEN_ADDRESS"), "192.0.2.10");
  assertStringIncludes(text, "WARN n8n listens on 192.0.2.10 here");
  const six = new ExportHost();
  six.listen = "[2001:db8::1]";
  assertEquals((await run(six)).code, 0);
  assertEquals(six.env_().get("N8N_LISTEN_ADDRESS"), "127.0.0.1");
});

test("a file that n8n changes meanwhile is a warning, in the output and the manifest", async () => {
  const h = new ExportHost();
  h.on(/^tar -czf .*var-lib-n8n/, { code: 1, stderr: "tar: ./x: file changed as we read it" });
  const { code, text } = await run(h);
  assertEquals(code, 0, text);
  assertStringIncludes(text, "WARN var-lib-n8n.tar.gz: tar: ./x: file changed as we read it");
  assertEquals(parseManifest(h.files.get(`${F}/manifest.json`)!).warnings.length, 1);
});

test("n8n's folder may be a link, and files may vanish while its size is read", async () => {
  const h = new ExportHost();
  h.on("readlink -f /home/node/.n8n", { stdout: "/mnt/n8n\n" });
  h.files.set("/mnt/n8n/config", "{}");
  h.dirs.set("/mnt/n8n", { mode: 0o700, owner: "node:node" });
  h.on(/^du /, { code: 1, stdout: "2048\t/mnt/n8n\n", stderr: "du: cannot access 'x'" });
  const { code, text } = await run(h);
  assertEquals(code, 0, text);
  assertStringIncludes(text, "found n8n's files in /home/node/.n8n, a link to /mnt/n8n (2 MB)");
  const none = new ExportHost();
  none.on(/^du /, { code: 1, stderr: "du: cannot read" });
  assertEquals((await run(none)).code, 2);
});

const REFUSED: [string, HostOptions, ((h: ExportHost) => void) | null, string[]][] = [
  ["not root", {}, (h) => h.on("id -u", { stdout: "1000\n" }), ["export must run as root (use sudo)"]],
  ["no n8n", {}, (h) => h.on("ps -eo pid=,args=", { stdout: "1 /sbin/init\n" }), ["no running n8n was found", "run export again"]],
  ["two n8n", {}, (h) => h.psExtra = "    900 n8n start\n", ["2 n8n processes run here"]],
  ["a container", {}, (h) => h.on("readlink /proc/812/ns/pid", { stdout: "pid:[1]\n" }), ["runs in a container"]],
  ["queue mode", { env: { EXECUTIONS_MODE: "queue" } }, null, ["queue mode"]],
  ["config files", { env: { N8N_CONFIG_FILES: "/etc/x.json" } }, null, ["N8N_CONFIG_FILES", "export does not read"]],
  ["a _FILE variable", { env: { DB_POSTGRESDB_PASSWORD_FILE: "/run/x" } }, null, ["DB_POSTGRESDB_PASSWORD_FILE"]],
  ["sqlite", { env: { DB_TYPE: undefined } }, null, ["database is sqlite"]],
  ["another database host", { env: { DB_POSTGRESDB_HOST: "192.0.2.9" } }, null, ['"192.0.2.9"', "this host"]],
  ["another database port", { env: { DB_POSTGRESDB_PORT: "6432" } }, null, ['"6432"', "5432"]],
  ["no password", { env: { DB_POSTGRESDB_PASSWORD: undefined } }, null, ["DB_POSTGRESDB_PASSWORD) is not set"]],
  ["a password that would change", { env: { DB_POSTGRESDB_PASSWORD: "a b" } }, null, ["not reach n8n unchanged"]],
  ["two keys", { env: { N8N_ENCRYPTION_KEY: "another" } }, null, ["differ"]],
  ["a key that would change", { env: { N8N_ENCRYPTION_KEY: "a\\b" } }, (h) => h.files.set("/home/node/.n8n/config", "{}"), ["a backslash", "discover.md, section 4"]],
  ["no folder", { env: { N8N_USER_FOLDER: "/nowhere" } }, (h) => {
    for (const p of [...h.files.keys()]) if (p.startsWith("/nowhere")) h.files.delete(p);
  }, ["/nowhere/.n8n does not exist"]],
  ["no domain", { env: { N8N_HOST: undefined, WEBHOOK_URL: "http://192.0.2.4:5678/" } }, null, ["no domain", "N8N_HOST"]],
  ["an n8n that nothing names", {}, (h) => h.files.set("/proc/812/cgroup", "0::/user.slice/session-3.scope\n"), ["export does not know which n8n it is", "run it from a systemd unit with an ExecStart="]],
  ["a domain that the config refuses", { env: { N8N_HOST: "N8N.Example.com" } }, null, ['found "N8N.Example.com"', "must be a host name"]],
  ["not ready yet", {}, (h) => h.ready.old = false, ["could not see the address"]],
  ["no psql", {}, (h) => h.noPsql = true, ["psql"]],
  ["no login", {}, (h) => h.on(FACTS, { code: 2, stderr: `password "${PW}" is wrong` }), ["cannot log in to n8n", "***"]],
  ["an answer that is none", {}, (h) => h.on(FACTS, { stdout: "\n" }), ["Postgres gave no version and size"]],
  ["an extension for superusers", {}, (h) => h.on(FACTS, { stdout: "16.4|1|vector, postgis|\n" }), ["vector, postgis", "superuser"]],
  ["a tablespace", {}, (h) => h.on(FACTS, { stdout: "16.4|1||execution_data\n" }), ["execution_data", "tablespace"]],
  ["no pg_dump of the server's version", {}, (h) => h.on(FACTS, { stdout: "15.2|1||\n" }), ["/usr/lib/postgresql/15/bin/pg_dump", "postgresql-client-15"]],
  ["a link to a folder of somebody else's", {}, (h) => {
    h.on("readlink -f /home/node/.n8n", { stdout: "/root/private\n" });
    h.files.set("/root/private/config", "{}");
  }, ["/home/node/.n8n is a link to /root/private", "belongs to root"]],
  ["an n8n older than 2.49.0", {}, (h) => h.files.set(`${h.pkg}/package.json`, '{"name":"n8n","version":"2.48.8"}'), [
    "n8n 2.48.8 runs here, and n8c ctl supports n8n 2.49.0 and later; upgrade this n8n to 2.49.0 or a later version, the way it was installed, and run export again",
  ]],
  ["a full disk", {}, (h) => h.on(/^df /, { stdout: "F 1 U A C M\n/dev/x 9 9 10 99% /\n" }), ["not enough free disk on / for an export"]],
];

for (const [what, options, edit, wants] of REFUSED) {
  test(`export refuses ${what} before it writes anything`, async () => {
    const h = new ExportHost(options);
    edit?.(h);
    const { code, text } = await run(h);
    assertEquals(code, 1, text);
    for (const w of wants) assertStringIncludes(text, w);
    assertStringIncludes(text, "ERROR export stopped before writing anything");
    assertEquals(text.includes("adopt"), false, text);
    assertEquals(h.changes, []);
  });
}

test("the folder for the export must be root's own, outside n8n's folder and free", async () => {
  const cases: [string, ((h: ExportHost) => void) | null, string][] = [
    ["/tmp", (h) => h.dirs.set("/tmp", { mode: 0o777, owner: "root:root" }), "other users can write"],
    ["/srv/b", (h) => h.dirs.set("/srv/b", { mode: 0o700, owner: "bob:bob" }), "belongs to bob"],
    ["/tmp/new", (h) => h.dirs.set("/tmp", { mode: 0o777, owner: "root:root" }), "/tmp is a folder in which other users"],
    ["/home/bob/a/b", (h) => h.dirs.set("/home/bob", { mode: 0o755, owner: "bob:bob" }), "/home/bob belongs to bob"],
    ["/srv/link/x", (h) => {
      h.dirs.set("/srv/link", {});
      h.on("readlink -f /srv/link", { stdout: "/home/bob/a\n" });
      h.dirs.set("/home/bob", { mode: 0o755, owner: "bob:bob" });
    }, "/home/bob belongs to bob"],
    ["/srv/f", (h) => h.files.set("/srv/f", ""), "is not a folder"],
    ["/srv/a b", null, "letters, digits"],
    ["/home/node/.n8n/out", null, "in n8n's own folder"],
    [OUT, (h) => h.dirs.set(F, {}), "exists already"],
  ];
  for (const [path, edit, want] of cases) {
    const h = new ExportHost();
    edit?.(h);
    const { code, text } = await run(h, "--output", path);
    assertEquals(code, 1, text);
    assertStringIncludes(text, want);
    assertEquals(h.changes, []);
  }
});

test("a folder that is there keeps its mode", async () => {
  const h = new ExportHost();
  h.dirs.set("/srv/out", { mode: 0o755, owner: "root:root" });
  assertEquals((await run(h, "--output", "/srv/out")).code, 0);
  assertEquals(h.dirs.get("/srv/out"), { mode: 0o755, owner: "root:root" });
});

test("a failed export is removed; one that cannot be removed stays marked as incomplete", async () => {
  const h = new ExportHost();
  h.on(/^pg_dump /, { code: 1, stderr: `permission denied for table x, ${PW}` });
  const { code, text } = await run(h);
  assertEquals(code, 1);
  assertStringIncludes(text, 'ERROR export failed at "postgres: db.dump"');
  assertStringIncludes(text, `${F} is removed`);
  assertEquals(await h.exists(F), false);

  const stuck = new ExportHost();
  stuck.on(/^tar -czf /, { code: 2, stderr: "No space left on device" });
  stuck.remove = () => Promise.reject(new Error("busy"));
  const res = await run(stuck);
  assertEquals(res.code, 1);
  assertStringIncludes(res.text, `could not remove ${F} (busy)`);
  assertEquals(parseManifest(stuck.files.get(`${F}/manifest.json`)!).status, "incomplete");

  const early = new ExportHost();
  early.failing = /^mkdir /;
  const first = await run(early);
  assertEquals(first.code, 1);
  assertStringIncludes(first.text, "the disk is broken");
});

test("export takes no config, no --yes and no argument", async () => {
  for (
    const [args, want] of [
      [["--config", "/x"], "export does not take --config"],
      [["--yes"], "export does not take --yes"],
      [["name"], "unexpected argument: name"],
      [["--output"], "--output needs a path"],
    ] as const
  ) {
    const { code, text } = await run(new ExportHost(), ...args);
    assertEquals([code, text], [2, want]);
  }
});

test("a relative --output counts from the working folder", async () => {
  const { text } = await run(new ExportHost(), "--dry-run", "--output", "out");
  assertStringIncludes(text, `export: ${process.cwd()}/out/${NAME} (dry run)`);
});

test("the archives of a real tar have the names, owners and modes of n8c's own", async () => {
  const root = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const source = `${root}/hand/.n8n`;
  await mkdir(`${source}/nodes`, { recursive: true });
  await writeFile(`${source}/config`, "{}", { mode: 0o600 });
  await writeFile(`${source}/.hidden`, "x");
  await symlink("./config", `${source}/link`);
  await mkdir(`${root}/out`);
  const real = new RealRunner();
  const r = new FakeRunner();
  // Not as root the owners cannot be set on disk; the archive names them all the same.
  r.run = (cmd, args) =>
    cmd === "chown" ? Promise.resolve({ code: 0, stdout: "", stderr: "" }) : real.run(cmd, args);
  r.mkdir = (p, o) => real.mkdir(p, { mode: o?.mode });
  r.writeFile = (p, t, o) => real.writeFile(p, t, { mode: o?.mode });
  r.remove = (p) => real.remove(p);
  const warnings = await archiveForeignN8nFiles(r, `${root}/out`, { source, key: "k", env: "A=1\n" });
  assertEquals(warnings, []);
  const list = async (name: string) =>
    (await real.run("tar", ["-tvzf", `${root}/out/${name}`])).stdout.trim().split("\n")
      .map((l) => l.replace(/\s+\d+ \d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)?/, "")).sort();
  assertEquals(await list("etc-n8n.tar.gz"), [
    "-rw------- root/root etc/n8n/./encryption-key",
    "-rw------- root/root etc/n8n/./n8n.env",
    "drwxr-x--- root/n8n etc/n8n/./",
  ]);
  const files = await list("var-lib-n8n.tar.gz");
  assert(files.includes("drwxr-x--- n8n/n8n var/lib/n8n/./"), files.join("\n"));
  assert(files.includes("-rw------- n8n/n8n var/lib/n8n/.n8n/config"), files.join("\n"));
  assert(files.includes("lrwxrwxrwx n8n/n8n var/lib/n8n/.n8n/link -> ./config"), files.join("\n"));
  assert(files.some((f) => f.endsWith(" var/lib/n8n/.n8n/.hidden")), files.join("\n"));
  assertEquals(files.length, 6);
  assertEquals((await stat(`${root}/out/etc-n8n.tar.gz`)).mode & 0o777, 0o600);
  assertEquals(await readFile(`${source}/config`, "utf8"), "{}");
  await rm(root, { recursive: true, force: true });
});
