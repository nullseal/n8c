import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "./helpers/assert.ts";
import {
  DB_PASSWORD_KEY,
  ensureDbPassword,
  N8N_ENV_PATH,
  readDbPassword,
} from "../../src/ctl/core/db-password.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";

test("ensureDbPassword creates a root-only env file holding only the password", async () => {
  const r = new FakeRunner();
  assertEquals(await readDbPassword(r), null);
  const pw = await ensureDbPassword(r);
  assert(/^[0-9a-f]{64}$/.test(pw));
  assertEquals(r.files.get(N8N_ENV_PATH), `${DB_PASSWORD_KEY}=${pw}\n`);
  assertEquals(r.fileOptions.get(N8N_ENV_PATH), { mode: 0o600, owner: "root:root" });
  assertEquals((await r.stat("/etc/n8n"))?.isDirectory, true);
  assertEquals(await ensureDbPassword(r), pw);
  assertEquals(await readDbPassword(r), pw);
  assertEquals(r.calls, []);
});

test("an existing full env file is read, never rewritten", async () => {
  const r = new FakeRunner();
  const text = `N8N_HOST=n8n.example.com\n${DB_PASSWORD_KEY}="abc"\nN8N_PORT=5678\n`;
  r.files.set(N8N_ENV_PATH, text);
  r.fileOptions.set(N8N_ENV_PATH, { mode: 0o640, owner: "root:n8n" });
  assertEquals(await ensureDbPassword(r), "abc");
  assertEquals(r.files.get(N8N_ENV_PATH), text);
  assertEquals(r.fileOptions.get(N8N_ENV_PATH), { mode: 0o640, owner: "root:n8n" });
});

test("an env file without the password is an error, not overwritten", async () => {
  const r = new FakeRunner();
  r.files.set(N8N_ENV_PATH, "N8N_HOST=x\n");
  await assertRejects(
    () => ensureDbPassword(r),
    Error,
    `${N8N_ENV_PATH} exists but has no ${DB_PASSWORD_KEY}`,
  );
  assertEquals(r.files.get(N8N_ENV_PATH), "N8N_HOST=x\n");
});

test("an empty password counts as none; an env file it may not read is an error", async () => {
  const r = new FakeRunner();
  r.files.set(N8N_ENV_PATH, `${DB_PASSWORD_KEY}=\n`);
  assertEquals(await readDbPassword(r), null);
  r.files.set(N8N_ENV_PATH, `${DB_PASSWORD_KEY}=""\n`);
  assertEquals(await readDbPassword(r), null);
  r.denied.add(N8N_ENV_PATH);
  await assertRejects(() => readDbPassword(r), Error, "permission denied");
  await assertRejects(() => ensureDbPassword(r), Error, "permission denied");
  assertEquals(r.files.get(N8N_ENV_PATH), `${DB_PASSWORD_KEY}=""\n`);
});
