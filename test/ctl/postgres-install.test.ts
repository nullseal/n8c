import { test } from "node:test";
import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from "./helpers/assert.ts";
import { N8N_ENV_PATH, readDbPassword } from "../../src/ctl/core/db-password.ts";
import { FakeRunner, type RecordedCall } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import type { RunOptions, RunResult } from "../../src/ctl/core/runner.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import { runSteps, type Step } from "../../src/ctl/core/step.ts";
import {
  hbaOriginal,
  hbaRules,
  missingHbaRules,
  postgresInstallSteps,
  postgresSteps,
  rolePasswordStep,
  scramMatches,
  scramVerifier,
  sqlIdent,
  sqlLiteral,
  withHbaRules,
} from "../../src/ctl/modules/postgres.ts";
import { ctxFor } from "./helpers/helpers.ts";

const HBA = "/etc/postgresql/16/main/pg_hba.conf";
const USER = "n8n_user";
const DB = "n8n";

/** The rule part of a fresh Ubuntu 24.04 / PostgreSQL 16 pg_hba.conf, as apt installs it. */
const UBUNTU_HBA = `# Database administrative login by Unix domain socket
local   all             postgres                                peer

# TYPE  DATABASE        USER            ADDRESS                 METHOD

# "local" is for Unix domain socket connections only
local   all             all                                     peer
# IPv4 local connections:
host    all             all             127.0.0.1/32            scram-sha-256
# IPv6 local connections:
host    all             all             ::1/128                 scram-sha-256
# Allow replication connections from localhost, by a user with the
# replication privilege.
local   replication     all                                     peer
host    replication     all             127.0.0.1/32            scram-sha-256
host    replication     all             ::1/128                 scram-sha-256
`;

/** `ALTER ROLE t PASSWORD 'abc123'` on a real PostgreSQL 16 stored this in pg_authid. */
const REAL_VERIFIER = "SCRAM-SHA-256$4096:cSgx/e72cng6jzlc95k63Q==$" +
  "FwMHzo6uZbLWpH+MNrOxK9SeFhuTiH2a3slqgODYgAU=:u8dkF4pJ8t8AVPkgGmmEihfre/1rsvTe+4DCyWN7moU=";

const FAST = { readyTimeoutMs: 30, loginTimeoutMs: 30, intervalMs: 5, aptRetryDelayMs: 1 };

interface Role {
  login: boolean;
  superuser: boolean;
  verifier: string | null;
}

/**
 * A FakeRunner that behaves like apt, systemctl and a PostgreSQL 16 server, enough for the
 * postgres steps: packages, a cluster that may be down, roles, databases, the hba file in
 * `files`, and the TCP login rules. Unmodelled commands fall through to FakeRunner.
 */
class FakePg extends FakeRunner {
  installed = new Set<string>();
  enabled = false;
  running = false;
  /** Like Ubuntu's wrapper unit: `enable --now` leaves a stopped cluster stopped. */
  clusterStaysDown = false;
  /** The cluster never comes up, even on restart. */
  broken = false;
  roles = new Map<string, Role>();
  dbs = new Map<string, string>();
  grants = new Set<string>();
  /** PostgreSQL 15+: the database owner may create in public. False models a lost grant. */
  ownerCanCreate = true;
  hbaErrors = 0;
  /** hba error count once the file holds the n8c rules (a bad edit). */
  hbaErrorsAfterEdit = 0;
  reloads = 0;
  failScript: string | null = null;

  constructor() {
    super();
    this.on(/^apt-get /, {});
  }

  installPostgres() {
    for (const p of ["postgresql", "postgresql-contrib"]) this.installed.add(p);
    this.enabled = true;
    this.running = true;
    this.roles.set("postgres", { login: true, superuser: true, verifier: null });
    this.dbs.set("postgres", "postgres");
    this.files.set(HBA, UBUNTU_HBA);
    this.fileOptions.set(HBA, { mode: 0o640, owner: "postgres:postgres" });
    return this;
  }

  override async run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const res = await this.answer(cmd, args, opts);
    if (res) {
      this.calls.push({ cmd, args, opts, line: [cmd, ...args].join(" ") });
      return { code: 0, stdout: "", stderr: "", ...res };
    }
    return super.run(cmd, args, opts);
  }

  private async answer(
    cmd: string,
    args: string[],
    opts: RunOptions,
  ): Promise<Partial<RunResult> | null> {
    const line = [cmd, ...args].join(" ");
    if (cmd === "dpkg-query") {
      const ok = this.installed.has(args[args.length - 1]);
      return ok ? { stdout: "install ok installed" } : { code: 1 };
    }
    if (line.startsWith("apt-get") && args.includes("install")) {
      this.installPostgres();
      return {};
    }
    const has = this.installed.has("postgresql");
    if (line === "systemctl is-enabled postgresql") {
      if (!has) return { code: 1, stderr: "Failed to get unit file state" };
      return this.enabled ? { stdout: "enabled\n" } : { code: 1, stdout: "disabled\n" };
    }
    if (line === "systemctl enable --now postgresql") {
      this.enabled = true;
      if (!this.clusterStaysDown && !this.broken) this.running = true;
      return {};
    }
    if (line === "systemctl restart postgresql") {
      if (!this.broken) this.running = true;
      return {};
    }
    if (cmd === "pg_isready") {
      if (!has) return { code: 127 };
      return { code: this.running ? 0 : 2 };
    }
    if (cmd !== "psql") return null;
    if (!has) return { code: 127, stderr: "psql: command not found" };
    if (!this.running) {
      return { code: 2, stderr: "psql: error: connection to server failed: No such file" };
    }
    if (opts.user === "postgres") return this.admin(args, opts);
    return await this.tcpLogin(args, opts);
  }

  private admin(args: string[], opts: RunOptions): Partial<RunResult> {
    const db = args[args.indexOf("-d") + 1];
    if (!this.dbs.has(db)) {
      return { code: 2, stderr: `psql: error: FATAL:  database "${db}" does not exist` };
    }
    const c = args.indexOf("-c");
    if (c === -1) return this.script(opts.stdin ?? "");
    const sql = args[c + 1];
    let m;
    if (sql === "SHOW hba_file") return { stdout: `${HBA}\n` };
    if ((m = /FROM pg_authid WHERE rolname = '(\w+)'/.exec(sql))) {
      const r = this.roles.get(m[1]);
      if (!r) return { stdout: "" };
      return {
        stdout: `${+r.login} ${+r.superuser} ${r.verifier ?? "-"}\n`,
      };
    }
    if ((m = /pg_get_userbyid\(datdba\) FROM pg_database WHERE datname = '(\w+)'/.exec(sql))) {
      return { stdout: this.dbs.has(m[1]) ? `${this.dbs.get(m[1])}\n` : "" };
    }
    if ((m = /SELECT 1 FROM pg_database WHERE datname = '(\w+)'/.exec(sql))) {
      return { stdout: this.dbs.has(m[1]) ? "1\n" : "" };
    }
    if (
      (m = /^CREATE DATABASE "(\w+)" OWNER "(\w+)" ENCODING 'UTF8' TEMPLATE template0$/.exec(sql))
    ) {
      if (!this.roles.has(m[2])) {
        return { code: 1, stderr: `ERROR:  role "${m[2]}" does not exist` };
      }
      this.dbs.set(m[1], m[2]);
      return {};
    }
    if ((m = /^ALTER DATABASE "(\w+)" OWNER TO "(\w+)"$/.exec(sql))) {
      this.dbs.set(m[1], m[2]);
      return {};
    }
    if ((m = /^SELECT has_schema_privilege\(oid, 'public', 'CREATE'\) FROM pg_roles WHERE rolname = '(\w+)'$/.exec(sql))) {
      if (!this.roles.has(m[1])) return {};
      return { stdout: this.canCreate(db, m[1]) ? "t\n" : "f\n" };
    }
    if ((m = /^GRANT USAGE, CREATE ON SCHEMA public TO "(\w+)"$/.exec(sql))) {
      this.grants.add(`${db}/${m[1]}`);
      return {};
    }
    if (sql === "SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL") {
      const edited = missingHbaRules(this.files.get(HBA) ?? "", hbaRules(DB, USER)).length === 0;
      return { stdout: `${edited ? this.hbaErrorsAfterEdit : this.hbaErrors}\n` };
    }
    if (sql === "SELECT pg_reload_conf()") {
      this.reloads++;
      return { stdout: "t\n" };
    }
    return { code: 1, stderr: `ERROR:  unmodelled SQL: ${sql}` };
  }

  private canCreate(db: string, user: string): boolean {
    return (this.ownerCanCreate && this.dbs.get(db) === user) || this.grants.has(`${db}/${user}`);
  }

  private script(sql: string): Partial<RunResult> {
    if (this.failScript !== null) {
      return { code: 3, stderr: `ERROR:  ${this.failScript}\nLINE 1: ${sql.split("\n")[3]}` };
    }
    const m = /ALTER ROLE "(\w+)" WITH LOGIN NOSUPERUSER .* PASSWORD '([^']+)';/.exec(sql);
    if (!m) return { code: 1, stderr: "ERROR:  unmodelled script" };
    this.roles.set(m[1], { login: true, superuser: false, verifier: m[2] });
    return {};
  }

  private async tcpLogin(args: string[], opts: RunOptions): Promise<Partial<RunResult>> {
    const user = args[args.indexOf("-U") + 1];
    const db = args[args.indexOf("-d") + 1];
    const fatal = (msg: string) => ({
      code: 2,
      stderr: `psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  ${msg}`,
    });
    const hba = this.files.get(HBA) ?? "";
    // The stock rule "host all all 127.0.0.1/32 scram-sha-256" would admit the role too; the
    // fake insists on n8c's own rule so the test proves the step added it.
    if (missingHbaRules(hba, hbaRules(db, user)).length > 0) {
      return fatal(`no pg_hba.conf entry for host "127.0.0.1", user "${user}", database "${db}"`);
    }
    const role = this.roles.get(user);
    const pw = opts.env?.PGPASSWORD ?? "";
    if (!role?.login || !role.verifier || !(await scramMatches(role.verifier, pw))) {
      return fatal(`password authentication failed for user "${user}"`);
    }
    if (!this.dbs.has(db)) return fatal(`database "${db}" does not exist`);
    if (!this.canCreate(db, user)) {
      return { code: 3, stderr: "ERROR:  permission denied for schema public" };
    }
    return {};
  }
}

function setup(r = new FakePg()) {
  const log = new MemoryLogger();
  const ctx = ctxFor(r, log);
  return { r, log, ctx, steps: postgresSteps(ctx, FAST) };
}

const lines = (calls: RecordedCall[]) => calls.map((c) => c.line);
const writes = (r: FakeRunner) => new Map(r.files);

// --- pure helpers --------------------------------------------------------------------------

test("sqlIdent and sqlLiteral quote safely", () => {
  assertEquals(sqlIdent("n8n_user"), '"n8n_user"');
  assertEquals(sqlIdent('a"b'), '"a""b"');
  assertEquals(sqlLiteral("it's"), "'it''s'");
  for (const bad of ["a\\b", "a\0b"]) {
    let threw = false;
    try {
      sqlLiteral(bad);
    } catch {
      threw = true;
    }
    assert(threw, bad);
  }
});

test("scramMatches accepts a verifier made by a real PostgreSQL 16", async () => {
  assert(await scramMatches(REAL_VERIFIER, "abc123"));
  assertFalse(await scramMatches(REAL_VERIFIER, "abc124"));
  assertFalse(await scramMatches("md5abcdef", "abc123"));
  assertFalse(await scramMatches("-", "abc123"));
});

test("scramVerifier gives the same verifier as PostgreSQL for the same salt", async () => {
  const salt = Uint8Array.from(atob("cSgx/e72cng6jzlc95k63Q=="), (c) => c.charCodeAt(0));
  assertEquals(await scramVerifier("abc123", salt, 4096), REAL_VERIFIER);
  const fresh = await scramVerifier("0123abcd");
  assert(fresh.startsWith("SCRAM-SHA-256$4096:"));
  assert(await scramMatches(fresh, "0123abcd"));
  assert(fresh !== await scramVerifier("0123abcd"), "a new salt every time");
});

test("withHbaRules inserts the rules before the first host line of Ubuntu's file", () => {
  const rules = hbaRules(DB, USER);
  assertEquals(rules, [
    "host    n8n    n8n_user    127.0.0.1/32    scram-sha-256",
    "host    n8n    n8n_user    ::1/128    scram-sha-256",
  ]);
  const out = withHbaRules(UBUNTU_HBA, rules);
  assertStringIncludes(
    out,
    `# IPv4 local connections:\n${rules[0]}\n${
      rules[1]
    }\nhost    all             all             127.0.0.1/32`,
  );
  assertEquals(out.length, UBUNTU_HBA.length + rules[0].length + rules[1].length + 2);
  assertEquals(withHbaRules(out, rules), out, "exactly once");
});

test("withHbaRules adds only what is missing, and appends when there is no host line", () => {
  const rules = hbaRules(DB, USER);
  // Present with other spacing and a trailing comment: counts as present.
  const one = `local all all peer\nhost\tn8n  n8n_user 127.0.0.1/32 scram-sha-256 # mine\n`;
  assertEquals(missingHbaRules(one, rules), [rules[1]]);
  assertEquals(
    withHbaRules(one, rules),
    `local all all peer\n${rules[1]}\n${one.split("\n")[1]}\n`,
  );
  assertEquals(
    withHbaRules("local all all peer", rules),
    `local all all peer\n${rules.join("\n")}\n`,
  );
  // A commented-out rule does not count, and a "#host" comment is not the first host line.
  const commented = `# host n8n n8n_user 127.0.0.1/32 scram-sha-256\nlocal all all peer\n`;
  assertEquals(missingHbaRules(commented, rules), rules);
  // Another method for the same address is not our rule.
  assertEquals(missingHbaRules("host n8n n8n_user 127.0.0.1/32 trust\n", rules).length, 2);
});

// --- the steps -------------------------------------------------------------------------------

test("postgresInstallSteps names the steps in order", () => {
  const { ctx } = setup();
  assertEquals(postgresInstallSteps(ctx).map((s) => s.name), [
    "postgres: packages",
    "postgres: running",
    "postgres: role n8n_user",
    "postgres: database n8n",
    "postgres: schema public",
    "postgres: pg_hba",
    "postgres: login test as n8n_user",
  ]);
});

test("a dry run on a fresh host changes nothing and reports every step as needed", async () => {
  const { r, log, steps } = setup();
  const before = writes(r);
  const reports = await runSteps(steps, { dryRun: true, log });
  assertEquals(reports.map((x) => [x.outcome, x.reason]), [
    ["would-apply", "not installed: postgresql, postgresql-contrib"],
    ["would-apply", "postgresql is not enabled"],
    ["would-apply", "no database password stored yet"],
    ["would-apply", "postgres is not running yet"],
    ["would-apply", "postgres is not running yet"],
    ["would-apply", "postgres is not running yet"],
    ["would-apply", "no database password stored yet"],
  ]);
  assertEquals(r.files, before);
  assertEquals(r.dirs.size, 0);
  assertFalse(lines(r.calls).some((l) => /^apt-get|^systemctl (enable|restart)/.test(l)));
});

test("only the missing package is installed", async () => {
  const { r, log, steps } = setup();
  r.installPostgres();
  r.installed.delete("postgresql-contrib");
  await runSteps(steps.slice(0, 1), { dryRun: false, log });
  const apt = lines(r.calls).filter((l) => l.includes(" install "));
  assertEquals(apt.length, 1);
  assert(apt[0].endsWith(" postgresql-contrib") && !apt[0].includes("postgresql "), apt[0]);
});

test("schema public: a database whose role is missing is needed, not an error", async () => {
  const { r, steps } = setup();
  r.installPostgres();
  r.dbs.set("n8n", "postgres");
  assertEquals(await steps[4].check(), { state: "needed", reason: "role missing" });
});

test("a fresh install applies every step in order and records postgres", async () => {
  const { r, log, steps } = setup();
  const reports = await runSteps(steps, { dryRun: false, log });
  assertEquals(reports.map((x) => `${x.outcome} ${x.name}`), [
    "applied postgres: packages",
    "skipped postgres: running", // apt starts and enables the cluster
    "applied postgres: role n8n_user",
    "applied postgres: database n8n",
    "skipped postgres: schema public", // PostgreSQL 15+: the owner may create in public
    "applied postgres: pg_hba",
    "skipped postgres: login test as n8n_user",
  ]);
  // State recorded right after the packages, with the context's clock.
  assertEquals(JSON.parse(r.files.get(STATE_PATH)!), {
    components: { postgres: { installedAt: "2026-12-13T03:00:00.000Z" } },
  });
  // The password was created once, root-only, and the role holds its verifier.
  const pw = await readDbPassword(r);
  assert(pw !== null && /^[0-9a-f]{64}$/.test(pw));
  assertEquals(r.fileOptions.get(N8N_ENV_PATH), { mode: 0o600, owner: "root:root" });
  assertEquals(r.dirs.get("/etc/n8n"), { mode: 0o750, owner: "root:root" });
  const role = r.roles.get(USER)!;
  assert(role.login && !role.superuser && await scramMatches(role.verifier!, pw));
  // The postgres superuser gets no password.
  assertEquals(r.roles.get("postgres")!.verifier, null);
  assertEquals(r.dbs.get(DB), USER);
  // hba edited once, original kept with the same mode and owner, one reload.
  assertEquals(r.files.get(HBA), withHbaRules(UBUNTU_HBA, hbaRules(DB, USER)));
  assertEquals(r.files.get(`${HBA}.n8c-orig`), UBUNTU_HBA);
  assertEquals(r.fileOptions.get(HBA), { mode: 0o640, owner: "postgres:postgres" });
  assertEquals(r.fileOptions.get(`${HBA}.n8c-orig`), {
    mode: 0o640,
    owner: "postgres:postgres",
  });
  assertEquals(r.reloads, 1);
  // Admin SQL runs as the postgres system user; the login test does not.
  for (const c of r.calls.filter((c) => c.cmd === "psql")) {
    const tcp = c.args.includes("-h");
    assertEquals(c.opts.user, tcp ? undefined : "postgres", c.line);
    if (tcp) {
      assertEquals(c.args.slice(c.args.indexOf("-h"), c.args.indexOf("-h") + 4), [
        "-h",
        "127.0.0.1",
        "-p",
        "5432",
      ]);
      assertStringIncludes(c.opts.stdin!, "CREATE TABLE public.n8c_login_test");
      assertStringIncludes(c.opts.stdin!, "ROLLBACK;");
    }
  }
  const order = lines(r.calls).filter((l) => !l.startsWith("dpkg-query") && l !== "pg_isready -q");
  assertEquals(order.filter((l) => l.startsWith("apt-get")).length, 2);
  const firstApt = order.findIndex((l) => l.startsWith("apt-get"));
  const firstPsql = order.findIndex((l) => l.startsWith("psql"));
  assert(firstApt < firstPsql);
});

test("a second run applies nothing, writes nothing and does not reload", async () => {
  const { r, log, ctx } = setup();
  await runSteps(postgresSteps(ctx, FAST), { dryRun: false, log });
  const files = writes(r);
  const reloads = r.reloads;
  r.calls = [];
  const reports = await runSteps(postgresSteps(ctx, FAST), { dryRun: false, log });
  assertEquals(reports.map((x) => x.outcome), Array(7).fill("skipped"));
  assertEquals(r.files, files);
  assertEquals(r.reloads, reloads);
  assertFalse(
    lines(r.calls).some((l) =>
      /^apt-get|^systemctl (enable|restart)| -c (ALTER|CREATE|GRANT)/.test(l)
    ),
  );
  assertFalse(r.calls.some((c) => c.opts.user === "postgres" && c.opts.stdin !== undefined));
});

test("the password is in no command line and no log line, only in the env or the env file", async () => {
  const { r, log, steps } = setup();
  r.ownerCanCreate = false; // also run the grant step
  await runSteps(steps, { dryRun: false, log });
  await runSteps(steps, { dryRun: true, log });
  const pw = (await readDbPassword(r))!;
  const verifier = r.roles.get(USER)!.verifier!;
  for (const c of r.calls) {
    assertFalse(c.line.includes(pw), c.line);
    assertFalse(c.line.includes(verifier), c.line);
    // Not even the admin SQL carries the plain password: it sends the verifier.
    assertFalse((c.opts.stdin ?? "").includes(pw), c.line);
  }
  for (const l of log.lines) {
    assertFalse(l.includes(pw), l);
    assertFalse(l.includes(verifier), l);
  }
  const withEnv = r.calls.filter((c) => c.opts.env?.PGPASSWORD === pw);
  assert(withEnv.length > 0);
  assert(withEnv.every((c) => c.args.includes("-h")));
  assert(r.calls.some((c) => (c.opts.stdin ?? "").includes(verifier)));
});

test("packages installed but not recorded: records without apt", async () => {
  const { r, log, ctx } = setup(new FakePg().installPostgres());
  const [packages] = postgresSteps(ctx, FAST);
  assertEquals(await packages.check(), {
    state: "needed",
    reason: "not recorded as installed by n8c",
  });
  await runSteps([packages], { dryRun: false, log });
  assertFalse(lines(r.calls).some((l) => l.startsWith("apt-get")));
  assert(await ctx.state.has("postgres"));
});

test("a failing apt-get stops the packages step; postgres is recorded before apt runs", async () => {
  const { r, ctx } = setup();
  r.on(/^apt-get .* update$/, {
    code: 100,
    stderr: "E: Could not get lock /var/lib/apt/lists/lock",
  });
  const [packages] = postgresSteps(ctx, FAST);
  await assertRejects(
    () => packages.apply(),
    Error,
    "update exited 100 after 3 attempts: E: Could not get lock /var/lib/apt/lists/lock",
  );
  assertEquals(lines(r.calls).filter((l) => l.startsWith("apt-get")).length, 3);
  // A half-done apt run may leave Postgres behind; preflight must not refuse it next time.
  assert(await ctx.state.has("postgres"));
});

test("running: a stopped cluster behind an active wrapper is restarted", async () => {
  const { r, log, ctx } = setup(new FakePg().installPostgres());
  r.running = false;
  r.clusterStaysDown = true;
  const running = postgresSteps(ctx, FAST)[1];
  assertEquals(await running.check(), {
    state: "needed",
    reason: "postgres does not accept connections",
  });
  await runSteps([running], { dryRun: false, log });
  assertEquals(
    lines(r.calls).filter((l) => l.startsWith("systemctl ") && !l.includes("is-enabled")),
    ["systemctl enable --now postgresql", "systemctl restart postgresql"],
  );
});

test("running: a cluster that never comes up is an error naming the wait", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.running = false;
  r.broken = true;
  const running = postgresSteps(ctx, FAST)[1];
  await assertRejects(
    () => running.apply(),
    Error,
    "postgres does not accept connections 0.03 s after the start",
  );
});

test("role: an existing role with another password converges to the stored one", async () => {
  const { r, log, ctx } = setup(new FakePg().installPostgres());
  await ctx.state.record("postgres", ctx.now());
  r.files.set(N8N_ENV_PATH, "DB_POSTGRESDB_PASSWORD=feedc0de\n");
  r.roles.set(USER, { login: true, superuser: false, verifier: await scramVerifier("old") });
  const role = postgresSteps(ctx, FAST)[2];
  assertEquals(await role.check(), {
    state: "needed",
    reason: "role password differs from the stored one",
  });
  await runSteps([role], { dryRun: false, log });
  assert(await scramMatches(r.roles.get(USER)!.verifier!, "feedc0de"));
  assertEquals(
    r.files.get(N8N_ENV_PATH),
    "DB_POSTGRESDB_PASSWORD=feedc0de\n",
    "kept, not rewritten",
  );
  const script = r.calls.find((c) => c.opts.stdin !== undefined)!;
  assertEquals(script.line, "psql -X -q -A -t -v ON_ERROR_STOP=1 -d postgres");
  assertStringIncludes(script.opts.stdin!, 'CREATE ROLE "n8n_user"; END IF;');
  assertStringIncludes(script.opts.stdin!, "SET log_min_error_statement = 'panic';");
});

test("role: a role that cannot log in or is a superuser is needed", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.files.set(N8N_ENV_PATH, "DB_POSTGRESDB_PASSWORD=feedc0de\n");
  const role = postgresSteps(ctx, FAST)[2];
  assertEquals(await role.check(), { state: "needed", reason: "role missing" });
  const v = await scramVerifier("feedc0de");
  r.roles.set(USER, { login: false, superuser: false, verifier: v });
  assertEquals(await role.check(), { state: "needed", reason: "role cannot log in" });
  r.roles.set(USER, { login: true, superuser: true, verifier: v });
  assertEquals(await role.check(), { state: "needed", reason: "role is a superuser" });
  r.roles.set(USER, { login: true, superuser: false, verifier: null });
  assertEquals(await role.check(), {
    state: "needed",
    reason: "role password differs from the stored one",
  });
  r.roles.set(USER, { login: true, superuser: false, verifier: v });
  assertEquals(await role.check(), { state: "done" });
});

test("role: a failing script is reported without the verifier or the password", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.failScript = "syntax error at or near";
  const role = postgresSteps(ctx, FAST)[2];
  const err = await assertRejects(
    () => role.apply(),
    Error,
    "psql -X -q -A -t -v ON_ERROR_STOP=1 -d postgres exited 3",
  );
  const pw = (await readDbPassword(r))!;
  assertFalse(err.message.includes(pw));
  assertFalse(err.message.includes("SCRAM-SHA-256$"), err.message);
  assertStringIncludes(err.message, "PASSWORD '***'");
});

test("database: created when missing, owner fixed when wrong", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.roles.set(USER, { login: true, superuser: false, verifier: null });
  const db = postgresSteps(ctx, FAST)[3];
  assertEquals(await db.check(), { state: "needed", reason: "database missing" });
  await db.apply();
  assertEquals(r.dbs.get(DB), USER);
  r.dbs.set(DB, "postgres");
  assertEquals(await db.check(), {
    state: "needed",
    reason: "database owned by postgres, not n8n_user",
  });
  await db.apply();
  assertEquals(await db.check(), { state: "done" });
  assert(
    lines(r.calls).includes(
      'psql -X -q -A -t -v ON_ERROR_STOP=1 -d postgres -c ALTER DATABASE "n8n" OWNER TO "n8n_user"',
    ),
  );
});

test("schema public: grants CREATE when the role cannot create tables", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  const schema = postgresSteps(ctx, FAST)[4];
  assertEquals(await schema.check(), { state: "needed", reason: "database missing" });
  r.dbs.set(DB, USER);
  r.roles.set(USER, { login: true, superuser: false, verifier: null });
  r.ownerCanCreate = false;
  assertEquals(await schema.check(), {
    state: "needed",
    reason: "n8n_user cannot create tables in schema public",
  });
  await schema.apply();
  assertEquals(await schema.check(), { state: "done" });
  const grant = r.calls.find((c) => c.line.includes("GRANT"))!;
  assertEquals(grant.args.slice(-3), [
    "n8n",
    "-c",
    'GRANT USAGE, CREATE ON SCHEMA public TO "n8n_user"',
  ]);
  assertEquals(grant.opts.user, "postgres");
});

test("pg_hba: an existing backup is kept, and one present rule is not added again", async () => {
  const { r, log, ctx } = setup(new FakePg().installPostgres());
  const rules = hbaRules(DB, USER);
  const half = UBUNTU_HBA.replace(
    "# IPv4 local connections:\n",
    `# IPv4 local connections:\n${rules[0]}\n`,
  );
  r.files.set(HBA, half);
  r.files.set(`${HBA}.n8c-orig`, UBUNTU_HBA);
  const hba = postgresSteps(ctx, FAST)[5];
  assertEquals(await hba.check(), {
    state: "needed",
    reason: `${HBA} lacks: host n8n n8n_user ::1/128 scram-sha-256`,
  });
  await runSteps([hba], { dryRun: false, log });
  const out = r.files.get(HBA)!;
  assertEquals(out.split(rules[0]).length, 2);
  assertEquals(out.split(rules[1]).length, 2);
  assertEquals(r.files.get(`${HBA}.n8c-orig`), UBUNTU_HBA);
  assertEquals(r.reloads, 1);
});

test("pg_hba: Ubuntu's stock rule admits the role, but only n8c's own rules satisfy the check", async () => {
  const { ctx } = setup(new FakePg().installPostgres());
  // UBUNTU_HBA has "host all all 127.0.0.1/32 scram-sha-256", which would let the login test
  // pass on a real server; the hba step's own check is what guarantees n8c's rules.
  assert(UBUNTU_HBA.split("\n").some((l) => /^host\s+all\s+all\s+127\.0\.0\.1\/32\s/.test(l)));
  assertEquals(await postgresSteps(ctx, FAST)[5].check(), {
    state: "needed",
    reason: `${HBA} lacks: host n8n n8n_user 127.0.0.1/32 scram-sha-256; ` +
      "host n8n n8n_user ::1/128 scram-sha-256",
  });
});

test("pg_hba: an edit that adds errors is rolled back and nothing reloads", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.hbaErrorsAfterEdit = 1;
  const hba = postgresSteps(ctx, FAST)[5];
  await assertRejects(
    () => hba.apply(),
    Error,
    `${HBA} had errors after the edit; the previous file is back`,
  );
  assertEquals(r.files.get(HBA), UBUNTU_HBA);
  assertEquals(r.reloads, 0);
});

test("login test: fails with psql's reason, without the password", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.files.set(N8N_ENV_PATH, "DB_POSTGRESDB_PASSWORD=feedc0de\n");
  r.roles.set(USER, { login: true, superuser: false, verifier: await scramVerifier("other") });
  r.dbs.set(DB, USER);
  r.files.set(HBA, withHbaRules(UBUNTU_HBA, hbaRules(DB, USER)));
  const login: Step = postgresSteps(ctx, FAST)[6];
  const res = await login.check();
  assertEquals(res.state, "needed");
  const err = await assertRejects(() => login.apply(), Error);
  assertEquals(
    err.message,
    "psql -X -q -w -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5432 -U n8n_user -d n8n exited 2: " +
      'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  ' +
      'password authentication failed for user "n8n_user"',
  );
  const call = r.calls.find((c) => c.args.includes("-h"))!;
  assertEquals(call.opts.env, { PGPASSWORD: "feedc0de", PGCONNECT_TIMEOUT: "10" });
  assertEquals(call.opts.user, undefined);
});

test("role, database and pg_hba steps refuse a reserved name even past the config schema", async () => {
  for (
    const [key, name] of [
      ["user", "postgres"],
      ["user", "pg_monitor"],
      ["user", "all"],
      ["database", "postgres"],
      ["database", "template1"],
      ["database", "replication"],
    ] as const
  ) {
    const { r, ctx } = setup(new FakePg().installPostgres());
    r.files.set(N8N_ENV_PATH, "DB_POSTGRESDB_PASSWORD=feedc0de\n");
    ctx.cfg.postgres[key] = name;
    const [, , role, db, , hba] = postgresSteps(ctx, FAST);
    for (const step of [role, db, hba]) {
      const before = r.calls.length;
      await assertRejects(() => step.check(), Error, "reserved");
      await assertRejects(() => step.apply(), Error, "reserved");
      assertEquals(r.calls.length, before, `${step.name} ran no command`);
    }
    assertEquals(r.roles.get("postgres")?.superuser, true);
    assertEquals(r.dbs.get("postgres"), "postgres");
    assertEquals(r.files.get(HBA), UBUNTU_HBA);
  }
});

test("login test: the test table is created inside a transaction that is rolled back", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.files.set(N8N_ENV_PATH, "DB_POSTGRESDB_PASSWORD=feedc0de\n");
  r.roles.set(USER, { login: true, superuser: false, verifier: await scramVerifier("feedc0de") });
  r.dbs.set(DB, USER);
  r.files.set(HBA, withHbaRules(UBUNTU_HBA, hbaRules(DB, USER)));
  assertEquals(await postgresSteps(ctx, FAST)[6].check(), { state: "done" });
  const call = r.calls.find((c) => c.args.includes("-h"))!;
  assertEquals(
    call.opts.stdin,
    "BEGIN;\nCREATE TABLE public.n8c_login_test (id int);\nROLLBACK;\n",
  );
});

test("scramVerifier refuses a password that is not printable ASCII; scramMatches says no", async () => {
  for (const pw of ["", "two words", "caf\u00e9", "tab\there"]) {
    await assertRejects(() => scramVerifier(pw), Error, "password must be printable ASCII");
    assertFalse(await scramMatches(REAL_VERIFIER, pw));
  }
});

test("withHbaRules appends to an empty file and to one that ends in a newline", () => {
  const rules = hbaRules(DB, USER);
  assertEquals(withHbaRules("", rules), `${rules.join("\n")}\n`);
  assertEquals(
    withHbaRules("local all all peer\n", rules),
    `local all all peer\n${rules.join("\n")}\n`,
  );
});

test("role: with a stored password but no running server, the check waits for it", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.files.set(N8N_ENV_PATH, "DB_POSTGRESDB_PASSWORD=feedc0de\n");
  r.running = false;
  assertEquals(await postgresSteps(ctx, FAST)[2].check(), {
    state: "needed",
    reason: "postgres is not running yet",
  });
  assertFalse(r.calls.some((c) => c.cmd === "psql"));
});

test("role: a row without a password column counts as another password", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.files.set(N8N_ENV_PATH, "DB_POSTGRESDB_PASSWORD=feedc0de\n");
  const run = r.run.bind(r);
  r.run = (cmd, args, o) =>
    cmd === "psql" && /FROM pg_authid/.test(args.at(-1) ?? "")
      ? Promise.resolve({ code: 0, stdout: "1 0\n", stderr: "" })
      : run(cmd, args, o);
  assertEquals(await postgresSteps(ctx, FAST)[2].check(), {
    state: "needed",
    reason: "role password differs from the stored one",
  });
});

test("pg_hba: apply with every rule present writes nothing and does not reload", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  const done = withHbaRules(UBUNTU_HBA, hbaRules(DB, USER));
  r.files.set(HBA, done);
  await postgresSteps(ctx, FAST)[5].apply();
  assertEquals(r.files.get(HBA), done);
  assertFalse(r.files.has(`${HBA}.n8c-orig`));
  assertEquals(r.reloads, 0);
});

test("pg_hba: without a stat of the file, the copies are postgres:postgres 640", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.fileOptions.set(HBA, { mode: 0o600, owner: "root:root" });
  const stat = r.stat.bind(r);
  r.stat = (path) => path === HBA ? Promise.resolve(null) : stat(path);
  await postgresSteps(ctx, FAST)[5].apply();
  const want = { mode: 0o640, owner: "postgres:postgres" };
  assertEquals(r.fileOptions.get(HBA), want);
  assertEquals(r.fileOptions.get(`${HBA}.n8c-orig`), want);
  assertEquals(r.files.get(`${HBA}.n8c-orig`), UBUNTU_HBA);
  assertEquals(r.reloads, 1);
});

test("login test: needed while psql is not installed", async () => {
  const { r, ctx } = setup();
  r.files.set(N8N_ENV_PATH, "DB_POSTGRESDB_PASSWORD=feedc0de\n");
  assertEquals(await postgresSteps(ctx, FAST)[6].check(), {
    state: "needed",
    reason: "psql not installed",
  });
});

test("login test: apply returns once the role logs in", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.files.set(N8N_ENV_PATH, "DB_POSTGRESDB_PASSWORD=feedc0de\n");
  r.roles.set(USER, { login: true, superuser: false, verifier: await scramVerifier("feedc0de") });
  r.dbs.set(DB, USER);
  r.files.set(HBA, withHbaRules(UBUNTU_HBA, hbaRules(DB, USER)));
  await postgresSteps(ctx, FAST)[6].apply();
  assertEquals(r.calls.filter((c) => c.args.includes("-h")).length, 1);
});

test("pg_hba: a SHOW hba_file answer that is not a path is an error", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  const run = r.run.bind(r);
  r.run = (cmd, args, o) =>
    cmd === "psql" && args.at(-1) === "SHOW hba_file"
      ? Promise.resolve({ code: 0, stdout: "\n", stderr: "" })
      : run(cmd, args, o);
  const hba = postgresSteps(ctx, FAST)[5];
  await assertRejects(() => hba.check(), Error, "SHOW hba_file gave no path: ");
  await assertRejects(() => hba.apply(), Error, "SHOW hba_file gave no path: ");
  assertEquals(r.files.get(HBA), UBUNTU_HBA);
});

test("rolePasswordStep is the role step of install", async () => {
  const { r, ctx } = setup(new FakePg().installPostgres());
  r.files.set(N8N_ENV_PATH, "DB_POSTGRESDB_PASSWORD=feedc0de\n");
  const step = rolePasswordStep(ctx);
  assertEquals(step.name, "postgres: role n8n_user");
  assertEquals(await step.check(), { state: "needed", reason: "role missing" });
  await step.apply();
  assert(await scramMatches(r.roles.get(USER)!.verifier!, "feedc0de"));
  assertEquals(await step.check(), { state: "done" });
});

test("pg_hba: the copy that 0.11.0 kept is the original, and no second one is made", async () => {
  const { r, log, ctx } = setup(new FakePg().installPostgres());
  r.files.set(HBA, UBUNTU_HBA);
  r.files.set(`${HBA}.n8nctl-orig`, "the first original\n");
  assertEquals(await hbaOriginal(r), `${HBA}.n8nctl-orig`);
  await runSteps([postgresSteps(ctx, FAST)[5]], { dryRun: false, log });
  assert(r.files.get(HBA) !== UBUNTU_HBA, "the rules are in");
  assertFalse(r.files.has(`${HBA}.n8c-orig`));
  assertEquals(r.files.get(`${HBA}.n8nctl-orig`), "the first original\n");
});
