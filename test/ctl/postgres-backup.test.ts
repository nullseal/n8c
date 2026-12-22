import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertThrows } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import {
  databaseSizeBytes,
  dumpDatabase,
  postgresServerVersion,
  preRestoreName,
  restoreDatabaseAction,
  schemaDumpCheck,
} from "../../src/ctl/modules/postgres.ts";
import { ctxFor, exampleConfig } from "./helpers/helpers.ts";

const PW = "c0ffee".repeat(8);
const ENV = `DB_POSTGRESDB_PASSWORD=${PW}\n`;
const TS = "20261220t023000z";

function host(): FakeRunner {
  const r = new FakeRunner();
  r.files.set("/etc/n8n/n8n.env", ENV);
  r.on(/^pg_dump /).on(/^pg_restore /).on(/^chmod /).on(/^chown /).on(/^psql /);
  return r;
}

const lines = (r: FakeRunner) => r.calls.map((c) => c.line);

test("databaseSizeBytes and postgresServerVersion ask as the postgres user", async () => {
  const r = new FakeRunner()
    .on(/^psql .* -c SELECT pg_database_size\('n8n'\)$/, { stdout: "7928855\n" })
    .on(/^psql .* -c SHOW server_version$/, { stdout: "16.4 (Ubuntu 16.4-1)\n" });
  assertEquals(await databaseSizeBytes(r, "n8n"), 7928855);
  assertEquals(await postgresServerVersion(r), "16.4");
  assert(r.calls.every((c) => c.opts.user === "postgres"));
});

test("dumpDatabase dumps as the n8n role over TCP, password only in the environment", async () => {
  const r = host();
  await dumpDatabase(r, exampleConfig(), "/b/x/db.dump");
  const dump = r.calls.find((c) => c.cmd === "pg_dump")!;
  assertEquals(
    dump.line,
    "pg_dump -h 127.0.0.1 -p 5432 -U n8n_user -d n8n -Fc -f /b/x/db.dump",
  );
  assertEquals(dump.opts.env?.PGPASSWORD, PW);
  assertEquals(dump.opts.user, undefined);
  assert(lines(r).includes("chmod 600 /b/x/db.dump"));
  assert(lines(r).includes("chown root:root /b/x/db.dump"));
  assertEquals(lines(r).at(-1), "pg_restore -l /b/x/db.dump");
  assert(r.calls.every((c) => !c.line.includes(PW)));
});

test("dumpDatabase fails without a stored password and on a failed pg_dump or check", async () => {
  const none = host();
  none.files.delete("/etc/n8n/n8n.env");
  await assertRejects(() => dumpDatabase(none, exampleConfig(), "/b/db.dump"), Error, "password");

  const bad = host().on(/^pg_dump /, { code: 1, stderr: `FATAL: auth failed for ${PW}` });
  const e = await assertRejects(() => dumpDatabase(bad, exampleConfig(), "/b/db.dump"));
  assert(!(e as Error).message.includes(PW), "the password is masked");
  assert((e as Error).message.startsWith("pg_dump "));

  const broken = host().on(/^pg_restore -l /, { code: 1, stderr: "not a valid archive" });
  await assertRejects(
    () => dumpDatabase(broken, exampleConfig(), "/b/db.dump"),
    Error,
    "not a valid archive",
  );
});

test("preRestoreName is a plain identifier that Postgres would not cut short", () => {
  assertEquals(preRestoreName("n8n", TS), "n8n_pre_restore_20261220t023000z");
  assertThrows(() => preRestoreName("a".repeat(40), TS), Error, "longer than 63");
});

test("the restore renames the live database aside, then restores into a new one", async () => {
  const r = host();
  const action = restoreDatabaseAction(ctxFor(r, new MemoryLogger()), "/b/x/db.dump", TS);
  await action.run();
  const sql = r.calls.filter((c) => c.cmd === "psql").map((c) => c.args.at(-1));
  assertEquals(sql, [
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'n8n' AND pid <> pg_backend_pid()",
    'ALTER DATABASE "n8n" RENAME TO "n8n_pre_restore_20261220t023000z"',
    `CREATE DATABASE "n8n" OWNER "n8n_user" ENCODING 'UTF8' TEMPLATE template0`,
    'GRANT USAGE, CREATE ON SCHEMA public TO "n8n_user"',
  ]);
  const restore = r.calls.find((c) => c.cmd === "pg_restore")!;
  assertEquals(
    restore.line,
    "pg_restore -h 127.0.0.1 -p 5432 -U n8n_user -d n8n --single-transaction --exit-on-error " +
      "--no-owner --no-acl /b/x/db.dump",
  );
  assertEquals(restore.opts.env?.PGPASSWORD, PW);
  assertEquals(action.undo, [
    `printf '%s\\n' "SELECT 'DROP DATABASE IF EXISTS \\"n8n\\"' WHERE EXISTS (SELECT FROM ` +
    `pg_database WHERE datname = 'n8n_pre_restore_20261220t023000z') \\gexec" | ` +
    "runuser -u postgres -- psql -X -v ON_ERROR_STOP=1",
    `printf '%s\\n' "SELECT 'ALTER DATABASE \\"n8n_pre_restore_20261220t023000z\\" RENAME TO ` +
    `\\"n8n\\"' WHERE EXISTS (SELECT FROM pg_database WHERE datname = ` +
    `'n8n_pre_restore_20261220t023000z') \\gexec" | runuser -u postgres -- psql -X -v ON_ERROR_STOP=1`,
  ]);
});

test("a failed pg_restore drops the new database and puts the old one back", async () => {
  const r = host().on(/^pg_restore -h/, { code: 1, stderr: "ERROR: boom" });
  const action = restoreDatabaseAction(ctxFor(r), "/b/x/db.dump", TS);
  await assertRejects(() => action.run(), Error, "the database n8n is as it was");
  const sql = r.calls.filter((c) => c.cmd === "psql").map((c) => c.args.at(-1));
  assertEquals(sql.slice(-3), [
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'n8n' AND pid <> pg_backend_pid()",
    'DROP DATABASE IF EXISTS "n8n"',
    'ALTER DATABASE "n8n_pre_restore_20261220t023000z" RENAME TO "n8n"',
  ]);
});

test("when putting the old database back fails too, the error says what to run", async () => {
  const r = host().on(/^pg_restore -h/, { code: 1, stderr: "ERROR: boom" })
    .on(/RENAME TO "n8n"$/, { code: 1, stderr: "rename failed" });
  const e = await assertRejects(() => restoreDatabaseAction(ctxFor(r), "/b/db.dump", TS).run());
  assert((e as Error).message.includes("could not put the old database back"));
  assert((e as Error).message.includes("n8n_pre_restore_20261220t023000z"));
});

test("a failed rename changes nothing else", async () => {
  const r = host().on(/RENAME TO "n8n_pre_restore/, { code: 1, stderr: "in use" });
  await assertRejects(
    () => restoreDatabaseAction(ctxFor(r), "/b/db.dump", TS).run(),
    Error,
    "in use",
  );
  assert(!lines(r).some((l) => l.startsWith("pg_restore") || l.includes("CREATE DATABASE")));
});

test("databaseSizeBytes refuses an answer that is not a number", async () => {
  const r = new FakeRunner().on(/^psql .* -c SELECT pg_database_size\('n8n'\)$/, {
    stdout: "n/a\n",
  });
  await assertRejects(() => databaseSizeBytes(r, "n8n"), Error, "no size for the database n8n");
});

test("the restore reports a failure that is not an Error, and one while putting the old database back", async () => {
  const failing = (refuse: RegExp, why: string) => {
    const r = host();
    const run = r.run.bind(r);
    r.run = (cmd, args, o) => refuse.test(args.at(-1) ?? "") ? Promise.reject(why) : run(cmd, args, o);
    return r;
  };
  const created = failing(/^CREATE DATABASE /, "create refused");
  await assertRejects(
    () => restoreDatabaseAction(ctxFor(created), "/b/db.dump", TS).run(),
    Error,
    "create refused; the database n8n is as it was",
  );

  const both = failing(/^(CREATE|DROP) DATABASE /, "server gone");
  const e = await assertRejects(() => restoreDatabaseAction(ctxFor(both), "/b/db.dump", TS).run());
  assertEquals(
    (e as Error).message,
    "server gone; then could not put the old database back (server gone): it is kept as " +
      "n8n_pre_restore_20261220t023000z",
  );
});

test("schemaDumpCheck dumps the schema as the n8n role to nowhere, and fails with the reason", async () => {
  const r = host();
  await schemaDumpCheck(r, exampleConfig());
  const dump = r.calls.find((c) => c.cmd === "pg_dump")!;
  assertEquals(
    dump.line,
    "pg_dump -h 127.0.0.1 -p 5432 -U n8n_user -d n8n --schema-only -f /dev/null",
  );
  assertEquals(dump.opts.env?.PGPASSWORD, PW);
  const bad = host().on(/^pg_dump /, { code: 1, stderr: "permission denied for table x" });
  await assertRejects(
    () => schemaDumpCheck(bad, exampleConfig()),
    Error,
    "permission denied for table x",
  );
});
