import { test } from "node:test";
import { assertEquals } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { LoggingRunner } from "../../src/ctl/core/logging-runner.ts";

test("LoggingRunner logs command lines, exits and changes, never stdin, env values or content", async () => {
  const inner = new FakeRunner().on("psql -X").on("false", { code: 1 });
  const lines: string[] = [];
  const r = new LoggingRunner(inner, (l) => lines.push(l));
  await r.run("psql", ["-X"], { stdin: "ALTER ROLE x PASSWORD 'hunter2'", user: "postgres" });
  await r.run("false", [], { env: { PGPASSWORD: "hunter3" } });
  await r.writeFile("/etc/n8n/n8n.env", "DB_POSTGRESDB_PASSWORD=hunter4", {
    mode: 0o640,
    owner: "root:n8n",
  });
  await r.mkdir("/var/lib/n8n", { mode: 0o750 });
  await r.createFile("/root/n8nctl.yaml", "x: 1", { mode: 0o644 });
  await r.rename("/etc/n8n/n8n.env", "/etc/n8n/old.env");
  await r.remove("/etc/n8n/old.env");
  await r.readFile("/etc/hostname").catch(() => {});
  assertEquals(lines, [
    "$ psql -X (as postgres, with stdin)",
    "  exit 0",
    "$ false (env PGPASSWORD)",
    "  exit 1",
    "write /etc/n8n/n8n.env (mode 640, owner root:n8n)",
    "mkdir /var/lib/n8n (mode 750)",
    "create /root/n8nctl.yaml (mode 644)",
    "rename /etc/n8n/n8n.env -> /etc/n8n/old.env",
    "remove /etc/n8n/old.env",
  ]);
  assertEquals(inner.calls[0].opts.stdin, "ALTER ROLE x PASSWORD 'hunter2'");
  assertEquals(inner.calls[0].opts.user, "postgres");
});

test("LoggingRunner passes reads on unlogged, and marks a run that timed out", async () => {
  const inner = new FakeRunner().on("sleep 9", { code: 143, timedOut: true });
  inner.files.set("/etc/n8n/n8n.env", "A=1\n");
  const lines: string[] = [];
  const r = new LoggingRunner(inner, (l) => lines.push(l));
  assertEquals(await r.readRegularFile("/etc/n8n/n8n.env", 100, { timeoutMs: 10 }), {
    kind: "file",
    text: "A=1\n",
  });
  assertEquals(await r.readRegularFile("/etc/n8n/n8n.env", 1), { kind: "too large" });
  await r.run("sleep", ["9"], { timeoutMs: 10 });
  await r.writeFile("/etc/a", "x", { owner: "n8n" });
  await r.createFile("/etc/b", "x");
  await r.mkdir("/etc/c", { mode: 0o700 });
  assertEquals(lines, [
    "$ sleep 9",
    "  exit 143 (timed out)",
    "write /etc/a (owner n8n)",
    "create /etc/b",
    "mkdir /etc/c (mode 700)",
  ]);
});
