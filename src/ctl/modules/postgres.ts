import { createHash } from "node:crypto";
import type { Action } from "../core/action.ts";
import { aptInstall, packageInstalled } from "../core/apt.ts";
import { type CheckItem, item } from "../core/check.ts";
import { type Config, reservedPostgresName } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import {
  DB_PASSWORD_KEY,
  ensureDbPassword,
  N8N_ENV_PATH,
  readDbPassword,
} from "../core/db-password.ts";
import { LONG_TIMEOUT_MS } from "../core/disk.ts";
import { failure, lastLines, runChecked } from "../core/exec.ts";
import { COMMAND_NOT_FOUND, type Runner, type RunResult } from "../core/runner.ts";
import type { CheckResult, Step } from "../core/step.ts";
import { enableAndStart, restart, waitReady } from "../core/systemd.ts";
import { versionCheck } from "./system.ts";

export const POSTGRES_PACKAGES = ["postgresql", "postgresql-contrib"];
export const POSTGRES_PORT = 5432;
/** The unchanged pg_hba.conf from before n8c first edited it, next to the original. */
const HBA_BACKUP_SUFFIX = ".n8c-orig";
/** The same up to 0.11.0; the copy stays where it is. */
const OLD_HBA_BACKUP_SUFFIX = ".n8nctl-orig";
/** Table the login test creates inside a transaction it rolls back. */
const LOGIN_TEST_TABLE = "n8c_login_test";
const HBA_METHOD = "scram-sha-256";
const HBA_ADDRESSES = ["127.0.0.1/32", "::1/128"];

/** Timings, so tests need not wait. */
export interface PostgresTimings {
  /** How long to wait for the cluster to accept connections after a start. Default 60 s. */
  readyTimeoutMs: number;
  /** How long the login test may keep failing after the hba reload. Default 15 s. */
  loginTimeoutMs: number;
  intervalMs: number;
  /** Pause between apt-get attempts. Default 10 s. */
  aptRetryDelayMs: number;
}

const DEFAULT_TIMINGS: PostgresTimings = {
  readyTimeoutMs: 60_000,
  loginTimeoutMs: 15_000,
  intervalMs: 1_000,
  aptRetryDelayMs: 10_000,
};

// --- SQL quoting --------------------------------------------------------------------------

/** A double-quoted SQL identifier. */
export function sqlIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** A single-quoted SQL string literal (standard_conforming_strings is on by default). */
export function sqlLiteral(value: string): string {
  if (value.includes("\\") || value.includes("\0")) {
    throw new Error("SQL literal must not contain a backslash or a NUL character");
  }
  return `'${value.replaceAll("'", "''")}'`;
}

/** Replace each secret in `text` with ***. */
function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.replaceAll(s, "***");
  return out;
}

function redacted(res: RunResult, secrets: string[]): RunResult {
  return { ...res, stdout: redact(res.stdout, secrets), stderr: redact(res.stderr, secrets) };
}

// --- SCRAM-SHA-256 verifiers ----------------------------------------------------------------
// The role's password is sent to Postgres as a SCRAM verifier, which Postgres stores as is, so
// the plain password never reaches the server (nor its log). The same math lets the role step
// check whether the stored verifier belongs to the stored password without logging in.

const enc = new TextEncoder();
type Bytes = Uint8Array<ArrayBuffer>;

function b64(bytes: Bytes): string {
  return btoa(String.fromCharCode(...bytes));
}

function unb64(text: string): Bytes {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

async function hmac(key: Bytes, data: string): Promise<Bytes> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

async function scramKeys(
  password: string,
  salt: Bytes,
  iterations: number,
): Promise<{ storedKey: Bytes; serverKey: Bytes }> {
  const base = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const salted = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      base,
      256,
    ),
  );
  const clientKey = await hmac(salted, "Client Key");
  const storedKey = new Uint8Array(await crypto.subtle.digest("SHA-256", clientKey));
  return { storedKey, serverKey: await hmac(salted, "Server Key") };
}

/**
 * A Postgres SCRAM-SHA-256 verifier for `password`. The password must be plain ASCII
 * (n8c's passwords are hex), so SASLprep leaves it unchanged.
 */
export async function scramVerifier(
  password: string,
  salt: Bytes = crypto.getRandomValues(new Uint8Array(16)),
  iterations = 4096,
): Promise<string> {
  if (!/^[\x21-\x7e]+$/.test(password)) throw new Error("password must be printable ASCII");
  const { storedKey, serverKey } = await scramKeys(password, salt, iterations);
  return `SCRAM-SHA-256$${iterations}:${b64(salt)}$${b64(storedKey)}:${b64(serverKey)}`;
}

/** True when the verifier (as in pg_authid.rolpassword) was made from `password`. */
export async function scramMatches(verifier: string, password: string): Promise<boolean> {
  const m = /^SCRAM-SHA-256\$(\d+):([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/
    .exec(verifier);
  if (!m) return false;
  try {
    const again = await scramVerifier(password, unb64(m[2]), Number(m[1]));
    return again === verifier;
  } catch {
    return false;
  }
}

// --- psql ---------------------------------------------------------------------------------

const ADMIN_FLAGS = ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"];

/**
 * Admin SQL as the `postgres` system user over the local socket (peer auth). The SQL goes
 * in an argument, so it must never hold a secret; use `adminScript` for that.
 */
async function adminQuery(runner: Runner, db: string, sql: string): Promise<string> {
  const args = [...ADMIN_FLAGS, "-d", db, "-c", sql];
  const res = await runner.run("psql", args, { user: "postgres" });
  if (res.code !== 0 || res.timedOut) throw new Error(failure("psql", args, res));
  return res.stdout.trim();
}

/** Admin SQL on stdin. `secrets` are masked in any error message. */
async function adminScript(
  runner: Runner,
  db: string,
  sql: string,
  secrets: string[],
): Promise<void> {
  const args = [...ADMIN_FLAGS, "-d", db];
  const res = await runner.run("psql", args, { user: "postgres", stdin: sql });
  if (res.code !== 0 || res.timedOut) {
    throw new Error(failure("psql", args, redacted(res, secrets)));
  }
}

// --- pg_hba.conf --------------------------------------------------------------------------

/** The pg_hba lines n8c needs, in the order they are inserted. */
export function hbaRules(db: string, user: string): string[] {
  return HBA_ADDRESSES.map((a) => `host    ${db}    ${user}    ${a}    ${HBA_METHOD}`);
}

function fields(line: string): string[] {
  return line.replace(/#.*$/, "").trim().split(/\s+/).filter((f) => f !== "");
}

function sameRule(line: string, rule: string): boolean {
  const a = fields(line);
  const b = fields(rule);
  return a.length === b.length && a.every((f, i) => f === b[i]);
}

/** The rules from `rules` that `content` does not hold yet. */
export function missingHbaRules(content: string, rules: string[]): string[] {
  const lines = content.split("\n");
  return rules.filter((r) => !lines.some((l) => sameRule(l, r)));
}

/**
 * `content` with the missing rules inserted before the first `host` line (appended when
 * there is none), so they win over broader rules below. Rules already present stay as they are.
 */
export function withHbaRules(content: string, rules: string[]): string {
  const missing = missingHbaRules(content, rules);
  if (missing.length === 0) return content;
  const lines = content.split("\n");
  const at = lines.findIndex((l) => fields(l)[0] === "host");
  if (at === -1) {
    const body = content === "" || content.endsWith("\n") ? content : `${content}\n`;
    return `${body}${missing.join("\n")}\n`;
  }
  lines.splice(at, 0, ...missing);
  return lines.join("\n");
}

async function hbaFile(runner: Runner): Promise<string> {
  const path = await adminQuery(runner, "postgres", "SHOW hba_file");
  if (!path.startsWith("/")) throw new Error(`SHOW hba_file gave no path: ${path}`);
  return path;
}

async function hbaErrors(runner: Runner): Promise<number> {
  return Number(
    await adminQuery(
      runner,
      "postgres",
      "SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL",
    ),
  );
}

/**
 * The role and database steps ALTER what they are given: a reserved name would strip the
 * cluster's superuser or hand over the maintenance database. The config schema refuses
 * these names; this second guard keeps any other caller from getting that far.
 */
function refuseReserved(ctx: InstallContext): void {
  for (const key of ["user", "database"] as const) {
    const name = ctx.cfg.postgres[key];
    if (reservedPostgresName(name)) {
      throw new Error(
        `postgres.${key} ${JSON.stringify(name)} is reserved by Postgres; n8c will not alter it`,
      );
    }
  }
}

// --- steps --------------------------------------------------------------------------------

const done: CheckResult = { state: "done" };
const needed = (reason: string): CheckResult => ({ state: "needed", reason });

async function ready(runner: Runner): Promise<boolean> {
  return (await runner.run("pg_isready", ["-q"])).code === 0;
}

/** A dry run checks every step before any is applied, so a check must cope with no server. */
async function notRunning(runner: Runner): Promise<CheckResult | null> {
  return (await ready(runner)) ? null : needed("postgres is not running yet");
}

function packagesStep(ctx: InstallContext, t: PostgresTimings): Step {
  const { runner } = ctx;
  return {
    name: "postgres: packages",
    async check() {
      const missing: string[] = [];
      for (const p of POSTGRES_PACKAGES) if (!(await packageInstalled(runner, p))) missing.push(p);
      if (missing.length > 0) return needed(`not installed: ${missing.join(", ")}`);
      if (!(await ctx.state.has("postgres"))) return needed("not recorded as installed by n8c");
      return done;
    },
    async apply() {
      const missing: string[] = [];
      for (const p of POSTGRES_PACKAGES) if (!(await packageInstalled(runner, p))) missing.push(p);
      // Recorded first: preflight found no Postgres, and an apt run that fails halfway
      // may leave one behind that the next run must recognise as its own.
      await ctx.state.record("postgres", ctx.now());
      if (missing.length > 0) {
        // Only these: naming one that is there would have apt upgrade it.
        await aptInstall(runner, missing, { retryDelayMs: t.aptRetryDelayMs });
      }
    },
  };
}

function runningStep(ctx: InstallContext, t: PostgresTimings): Step {
  const { runner } = ctx;
  return {
    name: "postgres: running",
    async check() {
      const enabled = await runner.run("systemctl", ["is-enabled", "postgresql"]);
      if (enabled.stdout.trim() !== "enabled") return needed("postgresql is not enabled");
      if (!(await ready(runner))) return needed("postgres does not accept connections");
      return done;
    },
    async apply() {
      await enableAndStart(runner, "postgresql");
      // On Ubuntu postgresql.service is a wrapper that stays active while the cluster is down.
      if (!(await ready(runner))) await restart(runner, "postgresql");
      const ok = await waitReady(() => ready(runner), {
        timeoutMs: t.readyTimeoutMs,
        intervalMs: t.intervalMs,
      });
      if (!ok) {
        throw new Error(
          `postgres does not accept connections ${t.readyTimeoutMs / 1000} s after the start`,
        );
      }
    },
  };
}

function roleStep(ctx: InstallContext): Step {
  const { runner } = ctx;
  const user = ctx.cfg.postgres.user;
  return {
    name: `postgres: role ${user}`,
    async check() {
      refuseReserved(ctx);
      const password = await readDbPassword(runner);
      if (password === null) return needed("no database password stored yet");
      const down = await notRunning(runner);
      if (down) return down;
      const row = await adminQuery(
        runner,
        "postgres",
        `SELECT rolcanlogin::int || ' ' || rolsuper::int || ' ' || coalesce(rolpassword, '-') ` +
          `FROM pg_authid WHERE rolname = ${sqlLiteral(user)}`,
      );
      if (row === "") return needed("role missing");
      const [canLogin, superuser, verifier] = row.split(" ");
      if (canLogin !== "1") return needed("role cannot log in");
      if (superuser !== "0") return needed("role is a superuser");
      if (!(await scramMatches(verifier ?? "", password))) {
        return needed("role password differs from the stored one");
      }
      return done;
    },
    async apply() {
      refuseReserved(ctx);
      const password = await ensureDbPassword(runner);
      const verifier = await scramVerifier(password);
      const role = sqlIdent(user);
      const sql = [
        // Keep the statement out of the server log even if it fails.
        "SET log_statement = 'none';",
        "SET log_min_error_statement = 'panic';",
        `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = ${sqlLiteral(user)}) ` +
        `THEN CREATE ROLE ${role}; END IF; END $$;`,
        `ALTER ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION ` +
        `PASSWORD ${sqlLiteral(verifier)};`,
        "",
      ].join("\n");
      await adminScript(runner, "postgres", sql, [password, verifier]);
    },
  };
}

function databaseStep(ctx: InstallContext): Step {
  const { runner } = ctx;
  const { database, user } = ctx.cfg.postgres;
  const ownerQuery = `SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = ${
    sqlLiteral(database)
  }`;
  return {
    name: `postgres: database ${database}`,
    async check() {
      refuseReserved(ctx);
      const down = await notRunning(runner);
      if (down) return down;
      const owner = await adminQuery(runner, "postgres", ownerQuery);
      if (owner === "") return needed("database missing");
      if (owner !== user) return needed(`database owned by ${owner}, not ${user}`);
      return done;
    },
    async apply() {
      refuseReserved(ctx);
      const owner = await adminQuery(runner, "postgres", ownerQuery);
      const sql = owner === ""
        ? `CREATE DATABASE ${sqlIdent(database)} OWNER ${
          sqlIdent(user)
        } ENCODING 'UTF8' TEMPLATE template0`
        : `ALTER DATABASE ${sqlIdent(database)} OWNER TO ${sqlIdent(user)}`;
      await adminQuery(runner, "postgres", sql);
    },
  };
}

function schemaStep(ctx: InstallContext): Step {
  const { runner } = ctx;
  const { database, user } = ctx.cfg.postgres;
  return {
    name: "postgres: schema public",
    async check() {
      const down = await notRunning(runner);
      if (down) return down;
      if (!(await databaseExists(runner, database))) return needed("database missing");
      const ok = await adminQuery(
        runner,
        database,
        "SELECT has_schema_privilege(oid, 'public', 'CREATE') FROM pg_roles " +
          `WHERE rolname = ${sqlLiteral(user)}`,
      );
      if (ok === "") return needed("role missing");
      return ok === "t" ? done : needed(`${user} cannot create tables in schema public`);
    },
    async apply() {
      // On PostgreSQL 15+ only the database owner may create in public by default.
      await adminQuery(
        runner,
        database,
        `GRANT USAGE, CREATE ON SCHEMA public TO ${sqlIdent(user)}`,
      );
    },
  };
}

/**
 * n8c's own pg_hba rules. This step's check() is what guarantees they are in
 * the file Postgres reads: the login test below cannot, because Ubuntu's stock
 * `host all all 127.0.0.1/32 scram-sha-256` admits the role just as well. Ours sit
 * before the first `host` line, so they keep working if that stock line goes.
 */
function hbaStep(ctx: InstallContext): Step {
  const { runner } = ctx;
  const rules = hbaRules(ctx.cfg.postgres.database, ctx.cfg.postgres.user);
  return {
    name: "postgres: pg_hba",
    async check() {
      refuseReserved(ctx);
      const down = await notRunning(runner);
      if (down) return down;
      const path = await hbaFile(runner);
      const missing = missingHbaRules(await runner.readFile(path), rules);
      if (missing.length === 0) return done;
      return needed(`${path} lacks: ${missing.map((r) => fields(r).join(" ")).join("; ")}`);
    },
    async apply() {
      refuseReserved(ctx);
      const path = await hbaFile(runner);
      const before = await runner.readFile(path);
      const after = withHbaRules(before, rules);
      if (after === before) return;
      const st = await runner.stat(path);
      const opts = {
        mode: st?.mode ?? 0o640,
        owner: st ? `${st.owner}:${st.group}` : "postgres:postgres",
      };
      if (await hbaOriginal(runner) === null) {
        await runner.writeFile(`${path}${HBA_BACKUP_SUFFIX}`, before, opts);
      }
      const errorsBefore = await hbaErrors(runner);
      await runner.writeFile(path, after, opts);
      // pg_hba_file_rules reads the file on disk, so this checks it before the reload.
      if ((await hbaErrors(runner)) > errorsBefore) {
        await runner.writeFile(path, before, opts);
        throw new Error(`${path} had errors after the edit; the previous file is back`);
      }
      await adminQuery(runner, "postgres", "SELECT pg_reload_conf()");
    },
  };
}

function loginStep(ctx: InstallContext, t: PostgresTimings): Step {
  const { runner } = ctx;
  const { database, user } = ctx.cfg.postgres;
  const args = [
    "-X",
    "-q",
    "-w",
    "-v",
    "ON_ERROR_STOP=1",
    "-h",
    "127.0.0.1",
    "-p",
    String(POSTGRES_PORT),
    "-U",
    user,
    "-d",
    database,
  ];
  const table = `public.${LOGIN_TEST_TABLE}`;
  // Rolled back, so even check() (a dry run) commits nothing to n8n's database.
  const sql = `BEGIN;\nCREATE TABLE ${table} (id int);\nROLLBACK;\n`;

  /**
   * Null when the role logs in over TCP and can create a table; else why not. It
   * proves the password and the grants, not which pg_hba line let it in (the hba
   * step checks that).
   */
  async function attempt(): Promise<string | null> {
    const password = await readDbPassword(runner);
    if (password === null) return "no database password stored yet";
    const res = await runner.run("psql", args, {
      stdin: sql,
      env: { PGPASSWORD: password, PGCONNECT_TIMEOUT: "10" },
      timeoutMs: 30_000,
    });
    if (res.code === 0 && !res.timedOut) return null;
    if (res.code === COMMAND_NOT_FOUND) return "psql not installed";
    return failure("psql", args, redacted(res, [password]));
  }

  return {
    name: `postgres: login test as ${user}`,
    async check() {
      const why = await attempt();
      return why === null ? done : needed(why);
    },
    async apply() {
      // The hba reload is asynchronous; give it a moment before calling it a failure.
      let last = "";
      const ok = await waitReady(async () => {
        const why = await attempt();
        last = why ?? "";
        return why === null;
      }, { timeoutMs: t.loginTimeoutMs, intervalMs: t.intervalMs });
      if (!ok) throw new Error(last);
    },
  };
}

/** `postgresInstallSteps` with adjustable timings, for tests. */
export function postgresSteps(ctx: InstallContext, timings: Partial<PostgresTimings> = {}): Step[] {
  const t = { ...DEFAULT_TIMINGS, ...timings };
  return [
    packagesStep(ctx, t),
    runningStep(ctx, t),
    roleStep(ctx),
    databaseStep(ctx),
    schemaStep(ctx),
    hbaStep(ctx),
    loginStep(ctx, t),
  ];
}

/**
 * Install steps for Postgres, each idempotent:
 * 1. `postgresql` and `postgresql-contrib` from apt; records `postgres` right before apt
 *    runs, so a half-done apt run is not refused as foreign by the next preflight.
 * 2. the cluster enabled and accepting connections.
 * 3. the role `postgres.user` (LOGIN, not a superuser) with the password from
 *    `ensureDbPassword`, sent on psql's stdin as a SCRAM verifier, so the plain password
 *    never appears in an argument, a log or the server. The `postgres` superuser gets no password.
 * 4. the database `postgres.database`, UTF8, owned by the role.
 * 5. CREATE on schema public for the role (needed on PostgreSQL 15+ when not the owner).
 * 6. pg_hba rules for the role over 127.0.0.1 and ::1 with scram-sha-256, inserted once before
 *    the first `host` line of the file `SHOW hba_file` names; the original is kept once as
 *    `<file>.n8c-orig`; Postgres reloads only when the file changed.
 * 7. a login test as the role over TCP 127.0.0.1 (password in PGPASSWORD) that creates a
 *    table in a transaction it rolls back, so it commits nothing.
 * Admin SQL runs as the `postgres` system user over the local socket.
 */
export function postgresInstallSteps(ctx: InstallContext): Step[] {
  return postgresSteps(ctx);
}

/**
 * Ask the server itself. On Ubuntu `postgresql.service` is a wrapper that stays
 * active while the real cluster unit is down, so its state proves nothing.
 */
async function readyCheck(runner: Runner): Promise<CheckItem> {
  const name = "postgres ready";
  const res = await runner.run("pg_isready", ["-q"]);
  if (res.code === 0) return item(name, true, "accepting connections");
  if (res.code === COMMAND_NOT_FOUND) return item(name, false, "not installed");
  return item(name, false, "not accepting connections");
}

export async function postgresChecks(runner: Runner): Promise<CheckItem[]> {
  return [
    await versionCheck(runner, "postgres", "psql", ["--version"]),
    await readyCheck(runner),
  ];
}

// --- backup and restore -------------------------------------------------------------------

/** Whether the server has the database, asked as the `postgres` system user. */
export async function databaseExists(runner: Runner, database: string): Promise<boolean> {
  const sql = `SELECT 1 FROM pg_database WHERE datname = ${sqlLiteral(database)}`;
  return await adminQuery(runner, "postgres", sql) !== "";
}

/** Size of a database in bytes, asked as the `postgres` system user. */
export async function databaseSizeBytes(runner: Runner, database: string): Promise<number> {
  const size = Number(
    await adminQuery(runner, "postgres", `SELECT pg_database_size(${sqlLiteral(database)})`),
  );
  if (!Number.isFinite(size)) throw new Error(`no size for the database ${database}`);
  return size;
}

/** Where the clusters of Ubuntu's Postgres keep their data, the WAL included. */
export const POSTGRES_DATA = "/var/lib/postgresql";

/** max_wal_size of a server that does not say: Postgres's default. */
const DEFAULT_MAX_WAL_KB = 1024 * 1024;

/**
 * How much WAL the server keeps while a database is loaded: its max_wal_size, in kB. It is a
 * soft limit, and what the disk check adds as spare covers a little more.
 */
export async function maxWalKb(runner: Runner): Promise<number> {
  let bytes = NaN;
  try {
    const answer = await adminQuery(runner, "postgres", "SELECT pg_size_bytes(current_setting('max_wal_size'))");
    if (answer !== "") bytes = Number(answer);
  } catch {
    // The default then: the disk check must not fail on this question.
  }
  return Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes / 1024) : DEFAULT_MAX_WAL_KB;
}

/** The server's version, for example 16.4. */
export async function postgresServerVersion(runner: Runner): Promise<string> {
  return (await adminQuery(runner, "postgres", "SHOW server_version")).split(" ")[0];
}

/** pg_dump and pg_restore connect as the n8n role over TCP; the password travels in PGPASSWORD. */
async function asRole(
  cfg: Pick<Config, "postgres">,
  runner: Runner,
  given: string | null = null,
): Promise<{
  conn: string[];
  run: (cmd: string, args: string[]) => Promise<void>;
}> {
  const password = given ?? await readDbPassword(runner);
  if (password === null) {
    throw new Error("no database password in /etc/n8n/n8n.env; run `n8c ctl install` first");
  }
  const conn = ["-h", "127.0.0.1", "-p", String(POSTGRES_PORT), "-U", cfg.postgres.user];
  return {
    conn,
    run: async (cmd, args) => {
      const res = await runner.run(cmd, args, {
        env: { PGPASSWORD: password },
        timeoutMs: LONG_TIMEOUT_MS,
      });
      if (res.code !== 0 || res.timedOut) {
        throw new Error(failure(cmd, args, redacted(res, [password])));
      }
    },
  };
}

/**
 * `pg_dump -Fc` of `postgres.database` into `file` (root:root 600), run by root as the n8n
 * role, so it can write into the root-only backup folder; then `pg_restore -l` must read it.
 * `password`: the role's, for adopt and export, which dump before or without /etc/n8n/n8n.env.
 * `bin`: the folder of the two programs with a slash at its end, when not those of the PATH.
 */
export async function dumpDatabase(
  runner: Runner,
  cfg: Pick<Config, "postgres">,
  file: string,
  password: string | null = null,
  bin = "",
): Promise<void> {
  const role = await asRole(cfg, runner, password);
  await role.run(`${bin}pg_dump`, [...role.conn, "-d", cfg.postgres.database, "-Fc", "-f", file]);
  await runChecked(runner, "chmod", ["600", file]);
  await runChecked(runner, "chown", ["root:root", file]);
  await runChecked(runner, `${bin}pg_restore`, ["-l", file], { timeoutMs: LONG_TIMEOUT_MS });
}

/**
 * The spec's test before an upgrade: `pg_dump --schema-only` of `postgres.database` as the n8n
 * role, written nowhere. Throws the reason when the role cannot dump.
 */
export async function schemaDumpCheck(runner: Runner, cfg: Config): Promise<void> {
  const role = await asRole(cfg, runner);
  await role.run("pg_dump", [
    ...role.conn,
    "-d",
    cfg.postgres.database,
    "--schema-only",
    "-f",
    "/dev/null",
  ]);
}

/** What adopt must know of a Postgres, a role and a database that n8c did not make. */
export interface PostgresFacts {
  /** One line per reason why install's Postgres steps cannot run over them. */
  problems: string[];
  /** The rights the role step takes from the role. */
  lostRights: string[];
  /** The role's password is stored as MD5; the role step stores the same one as SCRAM. */
  md5: boolean;
  /** The database's owner, when it is not the role yet: the database step changes it. */
  otherOwner: string | null;
  /** What the role may do on a database of another owner: CONNECT, CREATE, TEMPORARY. */
  databaseRights: string[];
  /** Packages that the packages step adds. */
  adds: string[];
  /** The rules that the pg_hba step adds. */
  loginRules: string[];
  sizeKb: number;
}

/**
 * Decides, per Postgres step of install, whether it may run over a Postgres that n8c did not
 * install. Read-only. `password` is the one the running n8n logs in with.
 *
 * - packages: `postgresql` must be there. Of a host that has only a versioned package, it would bring
 *   this Ubuntu release's version and a second cluster. A plain Ubuntu Postgres lacks
 *   `postgresql-contrib`; the step adds it when apt says that it adds that package and no other.
 * - running: an enable or start is harmless, but the server must answer now, or nothing below can
 *   be read. `SHOW port` proves that psql's default cluster is the one on 5432.
 * - role: must exist with n8n's password (as SCRAM or MD5), so that the step sets that same password
 *   and nobody else's login breaks. It takes SUPERUSER, CREATEDB, CREATEROLE and REPLICATION, but
 *   only when it runs at all: for a superuser or an MD5 password. Refused then: a table of the
 *   database that a superuser reads although another role owns it, a schema of n8n's tables that the
 *   role may use only as a superuser, and a session of the role in
 *   another database, which belongs to another program that may need those rights.
 * - database: must exist. A change of its owner gives the role rights and takes none from its tables.
 * - schema, pg_hba: they only add a grant and two lines for this role and database.
 * - login test: runs here first, over TCP as `pg_dump` and ctl's n8n log in.
 */
export async function postgresFacts(
  runner: Runner,
  cfg: Config,
  password: string | null,
  schema: string,
): Promise<PostgresFacts> {
  const { database, user } = cfg.postgres;
  const facts: PostgresFacts = {
    problems: [],
    lostRights: [],
    md5: false,
    otherOwner: null,
    databaseRights: [],
    adds: [],
    loginRules: [],
    sizeKb: 0,
  };
  const { problems } = facts;
  if (!(await packageInstalled(runner, POSTGRES_PACKAGES[0]))) {
    const dpkg = await runner.run("dpkg-query", ["-W", "-f=${Package} ${Status}\n", "postgresql-[0-9]*"]);
    const there = [...dpkg.stdout.matchAll(/^(\S+) install ok installed$/gm)].map((m) => m[1]);
    problems.push(
      "postgresql is not installed from Ubuntu packages on this host" +
        (there.length > 0
          ? `, only ${there.join(", ")}. n8c ctl needs the package postgresql and does not add it here: ` +
            "it brings this Ubuntu release's version of Postgres, which can be a second cluster beside " +
            "the one that holds the data. Install it yourself when you know that it is the same version"
          : "; this version takes over an n8n whose database is in such a Postgres on the same host"),
    );
    return facts;
  }
  for (const p of POSTGRES_PACKAGES.slice(1)) {
    if (await packageInstalled(runner, p)) continue;
    facts.adds.push(p);
    // -s: apt says what it would do and does nothing.
    const sim = await runner.run("apt-get", ["install", "-s", p], { env: { LC_ALL: "C" }, timeoutMs: 60_000 });
    const touched = [...sim.stdout.matchAll(/^(?:Inst|Remv) (\S+)/gm)].map((m) => m[1]);
    if (sim.code !== 0 || sim.timedOut) {
      problems.push(
        `${p} is not installed, and apt cannot say what adding it would change: ${
          lastLines(sim.stderr) || `apt-get exited ${sim.code}`
        }; run sudo apt-get update, then adopt again`,
      );
    } else if (touched.some((t) => t !== p)) {
      problems.push(
        `${p} is not installed, and with it apt would change more on this host (${
          touched.filter((t) => t !== p).join(", ")
        }), perhaps another version of Postgres; install the ${p} that fits the running Postgres yourself`,
      );
    }
  }
  if (!(await ready(runner))) {
    problems.push("Postgres does not accept connections; start it and run adopt again");
    return facts;
  }
  try {
    const port = await adminQuery(runner, "postgres", "SHOW port");
    if (port !== String(POSTGRES_PORT)) {
      problems.push(
        `the Postgres that psql reaches on this host listens on port ${port}, not ${POSTGRES_PORT}; ` +
          "n8c ctl works with the one on 5432 only",
      );
      return facts;
    }
    await roleAndDatabaseFacts(runner, cfg, password, schema, facts);
    const hba = await runner.readFile(await hbaFile(runner));
    facts.loginRules = missingHbaRules(hba, hbaRules(database, user));
  } catch (e) {
    problems.push(`cannot ask Postgres about ${database}: ${(e as Error).message}`);
  }
  return facts;
}

/** The rights the role step takes away, and their columns in pg_roles. */
const RIGHTS = {
  SUPERUSER: "rolsuper",
  CREATEDB: "rolcreatedb",
  CREATEROLE: "rolcreaterole",
  REPLICATION: "rolreplication",
};

const DATABASE_RIGHTS = ["CONNECT", "CREATE", "TEMPORARY"];

/**
 * The rights on the database that the role has now, by a grant to itself, to a role it is in or to PUBLIC.
 * A change of the owner merges the role's own grant into the owner's rights, so the way back cannot see it.
 */
async function databaseRightsOf(runner: Runner, database: string, user: string): Promise<string[]> {
  const has = await adminQuery(
    runner,
    "postgres",
    `SELECT ${
      DATABASE_RIGHTS.map((r) =>
        `has_database_privilege(${sqlLiteral(user)}, ${sqlLiteral(database)}, '${r}')::int`
      ).join(" || ' ' || ")
    }`,
  );
  return DATABASE_RIGHTS.filter((_, i) => has.split(" ")[i] === "1");
}

/** The first pg_hba.conf that the pg_hba step kept, or null when there is none. */
export async function hbaOriginal(runner: Runner): Promise<string | null> {
  const file = await hbaFile(runner);
  for (const suffix of [OLD_HBA_BACKUP_SUFFIX, HBA_BACKUP_SUFFIX]) {
    if (await runner.exists(file + suffix)) return file + suffix;
  }
  return null;
}

/** Which of the things that adopt changes in Postgres stand now, whoever changed them. */
export async function postgresNow(
  runner: Runner,
  database: string,
  user: string,
): Promise<{ rights: string[]; owner: string; missingRules: string[] }> {
  const has = await adminQuery(
    runner,
    "postgres",
    `SELECT ${Object.values(RIGHTS).map((r) => `${r}::int`).join(" || ' ' || ")} FROM pg_roles WHERE ` +
      `rolname = ${sqlLiteral(user)}`,
  );
  const owner = await adminQuery(
    runner,
    "postgres",
    `SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = ${sqlLiteral(database)}`,
  );
  return {
    rights: Object.keys(RIGHTS).filter((_, i) => has.split(" ")[i] === "1"),
    owner,
    missingRules: missingHbaRules(await runner.readFile(await hbaFile(runner)), hbaRules(database, user)),
  };
}

async function roleAndDatabaseFacts(
  runner: Runner,
  cfg: Pick<Config, "postgres">,
  password: string | null,
  schema: string,
  facts: PostgresFacts,
): Promise<void> {
  const { problems } = facts;
  const { database, user } = cfg.postgres;
  const owner = await adminQuery(
    runner,
    "postgres",
    `SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = ${sqlLiteral(database)}`,
  );
  if (owner === "") problems.push(`the database ${database} does not exist in this Postgres`);
  else if (owner !== user) facts.otherOwner = owner;
  const row = await adminQuery(
    runner,
    "postgres",
    `SELECT ${["rolcanlogin", ...Object.values(RIGHTS)].map((r) => `${r}::int || ' ' || `).join("")}` +
      `coalesce(rolpassword, '-') FROM pg_authid WHERE rolname = ${sqlLiteral(user)}`,
  );
  if (row === "") problems.push(`the role ${user} does not exist in this Postgres`);
  if (row === "" || owner === "") return;
  if (facts.otherOwner !== null) facts.databaseRights = await databaseRightsOf(runner, database, user);
  facts.sizeKb = Math.ceil((await databaseSizeBytes(runner, database)) / 1024);
  if (password === null) return;

  const [, superuser, createdb, createrole, replication, verifier] = row.split(" ");
  const md5 = `md5${createHash("md5").update(password + user).digest("hex")}`;
  facts.md5 = verifier === md5;
  if (!facts.md5 && !(await scramMatches(verifier, password))) {
    problems.push(
      `the password of the role ${user} in Postgres is not the one n8n uses (pg_hba.conf lets n8n in ` +
        "without checking it); install would change it. Set it to n8n's yourself: sudo -u postgres " +
        `psql, then \\password ${user}`,
    );
    return;
  }
  if (superuser === "1" || facts.md5) {
    facts.lostRights = Object.entries({
      SUPERUSER: superuser,
      CREATEDB: createdb,
      CREATEROLE: createrole,
      REPLICATION: replication,
    }).filter(([, has]) => has === "1").map(([right]) => right);
  }
  if (facts.lostRights.length > 0) await lostRightsProblems(runner, database, user, schema, facts);

  const login = await queryAsRole(runner, cfg, password, "SELECT 1");
  if (login.code !== 0 || login.timedOut) {
    problems.push(
      `${cannotLogIn(cfg, login)}; n8c ctl connects that way, so let pg_hba.conf allow it`,
    );
  }
}

/** One query as n8n's role over TCP, as `pg_dump` and ctl's n8n log in; the password is masked in the answer. */
async function queryAsRole(
  runner: Runner,
  { postgres: { database, user } }: Pick<Config, "postgres">,
  password: string,
  sql: string,
): Promise<RunResult> {
  return redacted(
    await runner.run("psql", [
      ...["-X", "-q", "-A", "-t", "-w", "-h", "127.0.0.1", "-p", String(POSTGRES_PORT)],
      ...["-U", user, "-d", database, "-c", sql],
    ], { env: { PGPASSWORD: password, PGCONNECT_TIMEOUT: "10" }, timeoutMs: 30_000 }),
    [password],
  );
}

const cannotLogIn = ({ postgres: { database, user } }: Pick<Config, "postgres">, res: RunResult) =>
  `the role ${user} cannot log in to ${database} over 127.0.0.1 with n8n's password: ${
    lastLines(res.stderr) || `psql exited ${res.code}`
  }`;

/** What export must know of a database that n8c did not make. */
export interface DumpFacts {
  /** One line per reason why it cannot be dumped, or its dump not be loaded by `restore`. */
  problems: string[];
  /** The server's version, for example 16.4. */
  version: string;
  sizeKb: number;
  /** The folder of the server's own version of pg_dump, with a slash at its end. */
  bin: string;
}

/**
 * Asks everything as n8n's own role, which is also the one that dumps, so that it needs no rights of the
 * superuser and always speaks to the Postgres that n8n uses. `restore` loads a dump as a role that is no
 * superuser, so an extension that only one can create would stop it; before Postgres 13 there is no
 * `trusted` that says so. A tablespace of its own is not in a dump of one database.
 *
 * The dump is made with the pg_dump of the server's version: an older one refuses, and the file of a
 * newer one, which Ubuntu's `pg_dump` would pick for a login over TCP, can be too new for the new host.
 */
export async function dumpFacts(
  runner: Runner,
  cfg: Pick<Config, "postgres">,
  password: string,
): Promise<DumpFacts> {
  const facts: DumpFacts = { problems: [], version: "", sizeKb: 0, bin: "" };
  const res = await queryAsRole(
    runner,
    cfg,
    password,
    "SELECT split_part(current_setting('server_version'), ' ', 1), pg_database_size(current_database()), " +
      "(SELECT string_agg(e.extname, ', ' ORDER BY e.extname) FROM pg_extension e JOIN " +
      "pg_available_extension_versions v ON v.name = e.extname AND v.version = e.extversion WHERE " +
      "to_jsonb(v) ->> 'trusted' = 'false'), (SELECT string_agg(c.relname, ', ' ORDER BY c.relname) FROM " +
      "pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.reltablespace <> 0 AND n.nspname " +
      "!~ '^pg_')",
  );
  if (res.code === COMMAND_NOT_FOUND) {
    facts.problems.push(
      "psql was not found, and export needs it and pg_dump; install the postgresql-client of the server's " +
        "version",
    );
    return facts;
  }
  if (res.code !== 0 || res.timedOut) {
    facts.problems.push(`${cannotLogIn(cfg, res)}; pg_dump logs in that way, so let pg_hba.conf allow it`);
    return facts;
  }
  const [version, size, extensions, elsewhere] = res.stdout.trim().split("|");
  if (!version || !/^\d+$/.test(size ?? "")) {
    facts.problems.push(`Postgres gave no version and size of the database ${cfg.postgres.database}`);
    return facts;
  }
  if (extensions) {
    facts.problems.push(
      `the database ${cfg.postgres.database} uses the extension ${extensions}, which only a superuser of ` +
        "Postgres can create; restore loads the dump as n8n's role, which is none. n8n itself does not need " +
        "it: when nothing else uses it, remove it (DROP EXTENSION, which refuses when a table needs it)",
    );
  }
  if (elsewhere) {
    facts.problems.push(
      `${elsewhere} of the database ${cfg.postgres.database} ${elsewhere.includes(",") ? "are" : "is"} in a ` +
        "tablespace of its own, which the new host does not have, so restore could not load the dump; move " +
        "it back first (ALTER TABLE or ALTER INDEX <name> SET TABLESPACE pg_default)",
    );
  }
  const major = Number.parseInt(version, 10);
  const bin = `/usr/lib/postgresql/${major}/bin/`;
  if (!(await runner.exists(`${bin}pg_dump`))) {
    facts.problems.push(
      `the server is Postgres ${major}, and ${bin}pg_dump of the same version is missing; install ` +
        `postgresql-client-${major}`,
    );
  }
  return { ...facts, version, sizeKb: Math.ceil(Number(size) / 1024), bin };
}

async function lostRightsProblems(
  runner: Runner,
  database: string,
  user: string,
  schema: string,
  facts: PostgresFacts,
): Promise<void> {
  const elsewhere = await adminQuery(
    runner,
    "postgres",
    `SELECT string_agg(DISTINCT datname, ', ') FROM pg_stat_activity WHERE usename = ${
      sqlLiteral(user)
    } AND datname <> ${sqlLiteral(database)}`,
  );
  if (elsewhere !== "") {
    facts.problems.push(
      `the role ${user} is also logged in to ${elsewhere}, and install would take ` +
        `${facts.lostRights.join(", ")} from it, which another program may need; give n8n a role ` +
        "of its own first",
    );
  }
  if (!facts.lostRights.includes("SUPERUSER")) return;
  // On `public` install grants both rights itself. has_schema_privilege answers yes for a superuser, so
  // this reads who owns the schema and what it grants.
  if (schema !== "public") {
    const usable = await adminQuery(
      runner,
      database,
      "SELECT n.nspowner = r.oid OR (SELECT count(DISTINCT x.privilege_type) FROM " +
        "aclexplode(n.nspacl) x WHERE x.grantee IN (0, r.oid) AND x.privilege_type IN " +
        `('USAGE', 'CREATE')) = 2 FROM pg_namespace n, pg_roles r WHERE n.nspname = ${
          sqlLiteral(schema)
        } AND r.rolname = ${sqlLiteral(user)}`,
    );
    if (usable !== "t") {
      facts.problems.push(
        `the role ${user} may use the schema ${schema} only because it is a superuser, which install ` +
          `ends; give it the schema first: ALTER SCHEMA ${sqlIdent(schema)} OWNER TO ${user}`,
      );
    }
  }
  // Tables, sequences, views and their like; not what an extension brought, which stays as it is.
  const foreign = await adminQuery(
    runner,
    database,
    "SELECT string_agg(format('%s.%s (%s)', n.nspname, c.relname, pg_get_userbyid(c.relowner)), " +
      "', ' ORDER BY n.nspname, c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid = " +
      "c.relnamespace WHERE c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f') AND n.nspname !~ '^pg_' " +
      `AND n.nspname <> 'information_schema' AND pg_get_userbyid(c.relowner) <> ${
        sqlLiteral(user)
      } AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')`,
  );
  if (foreign === "") return;
  facts.problems.push(
    `the role ${user} is a superuser, which install ends, and ${database} holds tables that ` +
      `another role owns, which n8n could then not read: ${foreign}; give each to ${user} first ` +
      `(ALTER TABLE <name> OWNER TO ${user})`,
  );
}

/** Postgres cuts identifiers at 63 bytes; a cut name would not be the one printed. */
const MAX_IDENT = 63;

/** `<database>_pre_restore_<ts>`, where the old database is kept. */
export function preRestoreName(database: string, ts: string): string {
  const name = `${database}_pre_restore_${ts}`;
  if (name.length > MAX_IDENT) {
    throw new Error(`the database name ${name} is longer than ${MAX_IDENT} characters`);
  }
  return name;
}

/** `text` inside double quotes in a shell line. */
const inQuotes = (text: string) => text.replaceAll('"', '\\"');

/**
 * The shell line that runs `sql` as the `postgres` system user, but only while the database `kept`
 * exists: psql's \gexec runs what the SELECT returns. So a second round of undo lines does nothing.
 */
function whileKeptLine(kept: string, sql: string): string {
  const select = `SELECT ${sqlLiteral(sql)} WHERE EXISTS ` +
    `(SELECT FROM pg_database WHERE datname = ${sqlLiteral(kept)}) \\gexec`;
  return `printf '%s\\n' "${inQuotes(select)}" | runuser -u postgres -- psql -X -v ON_ERROR_STOP=1`;
}

async function terminateSessions(runner: Runner, database: string): Promise<void> {
  await adminQuery(
    runner,
    "postgres",
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${
      sqlLiteral(database)
    } AND pid <> pg_backend_pid()`,
  );
}

/**
 * The database part of `restore` as one action. n8n must be stopped. The live database is
 * renamed to `<name>_pre_restore_<ts>` (never dropped), a new one is created under the real name
 * (the pg_hba rules of install name the database, so the n8n role can only restore into that
 * name) and `pg_restore --single-transaction --exit-on-error --no-owner --no-acl` fills it as the
 * n8n role. If pg_restore fails, the new database is dropped and the old one renamed back,
 * so the database is as it was. When that fails too (Postgres went away), the action counts as
 * changed (`leftChanged`): n8n must not start on what is there.
 */
export function restoreDatabaseAction(ctx: InstallContext, file: string, ts: string): Action {
  const { runner, cfg } = ctx;
  const { database, user } = cfg.postgres;
  const aside = preRestoreName(database, ts);
  const putBack = async () => {
    await terminateSessions(runner, database);
    await adminQuery(runner, "postgres", `DROP DATABASE IF EXISTS ${sqlIdent(database)}`);
    await adminQuery(
      runner,
      "postgres",
      `ALTER DATABASE ${sqlIdent(aside)} RENAME TO ${sqlIdent(database)}`,
    );
  };
  const action: Action = {
    name: `postgres: keep ${database} as ${aside}, restore db.dump into a new ${database}`,
    undo: [
      whileKeptLine(aside, `DROP DATABASE IF EXISTS ${sqlIdent(database)}`),
      whileKeptLine(aside, `ALTER DATABASE ${sqlIdent(aside)} RENAME TO ${sqlIdent(database)}`),
    ],
    async run() {
      refuseReserved(ctx);
      const role = await asRole(cfg, runner);
      await terminateSessions(runner, database);
      await adminQuery(
        runner,
        "postgres",
        `ALTER DATABASE ${sqlIdent(database)} RENAME TO ${sqlIdent(aside)}`,
      );
      try {
        await adminQuery(
          runner,
          "postgres",
          `CREATE DATABASE ${sqlIdent(database)} OWNER ${
            sqlIdent(user)
          } ENCODING 'UTF8' TEMPLATE template0`,
        );
        // As install does: on PostgreSQL 15+ only the owner may create in public by default.
        await adminQuery(
          runner,
          database,
          `GRANT USAGE, CREATE ON SCHEMA public TO ${sqlIdent(user)}`,
        );
        await role.run("pg_restore", [
          ...role.conn,
          "-d",
          database,
          "--single-transaction",
          "--exit-on-error",
          "--no-owner",
          "--no-acl",
          file,
        ]);
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        try {
          await putBack();
        } catch (e2) {
          action.leftChanged = true;
          throw new Error(
            `${why}; then could not put the old database back (${
              e2 instanceof Error ? e2.message : String(e2)
            }): it is kept as ${aside}`,
          );
        }
        throw new Error(`${why}; the database ${database} is as it was`);
      }
    },
  };
  return action;
}

/**
 * The shell line that sets the role's password to the one in /etc/n8n/n8n.env, for an operator who
 * put the env file back by hand. The password goes through the pipe, never into a command line.
 */
export function rolePasswordLine(cfg: Config): string {
  const role = inQuotes(sqlIdent(cfg.postgres.user));
  return `sed -n "s/^${DB_PASSWORD_KEY}=\\(.*\\)/ALTER ROLE ${role} PASSWORD '\\1';/p" ` +
    `${N8N_ENV_PATH} | runuser -u postgres -- psql`;
}

/**
 * The role step of install: sets the role's password to the one in /etc/n8n/n8n.env. After a
 * restore of the files the env file may hold another password than the role has.
 */
export function rolePasswordStep(ctx: InstallContext): Step {
  return roleStep(ctx);
}
