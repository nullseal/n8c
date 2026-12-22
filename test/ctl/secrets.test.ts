import { test } from "node:test";
import { assert, assertEquals, assertNotEquals, assertRejects } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import {
  ensureSecretFile,
  generateSecret,
  OPERATOR_SECRETS_PATH,
  readOperatorSecrets,
  readSecret,
} from "../../src/ctl/core/secrets.ts";
import { parseConfig } from "../../src/ctl/core/config.ts";
import { NotFoundError, PermissionDeniedError } from "../../src/ctl/core/errors.ts";

test("generateSecret returns random hex, 32 bytes by default", () => {
  const a = generateSecret();
  assert(/^[0-9a-f]{64}$/.test(a));
  assertNotEquals(a, generateSecret());
  assertEquals(generateSecret(16).length, 32);
});

test("ensureSecretFile creates a secret once and never overwrites it", async () => {
  const r = new FakeRunner();
  const opts = { mode: 0o640, owner: "root:n8n" };
  assertEquals(await ensureSecretFile(r, "/etc/n8n/encryption-key", opts), "created");
  const first = r.files.get("/etc/n8n/encryption-key")!;
  assert(/^[0-9a-f]{64}\n$/.test(first));
  assertEquals(r.fileOptions.get("/etc/n8n/encryption-key"), opts);
  assertEquals(await ensureSecretFile(r, "/etc/n8n/encryption-key", opts), "kept");
  assertEquals(r.files.get("/etc/n8n/encryption-key"), first);
  assertEquals(r.calls, []);
});

test("readSecret trims; an empty or missing file is an error without content", async () => {
  const r = new FakeRunner();
  r.files.set("/etc/qdrant/api-key", "abc123\n");
  assertEquals(await readSecret(r, "/etc/qdrant/api-key"), "abc123");
  r.files.set("/etc/qdrant/api-key", " \n");
  await assertRejects(
    () => readSecret(r, "/etc/qdrant/api-key"),
    Error,
    "secret file /etc/qdrant/api-key is empty",
  );
  await assertRejects(
    () => readSecret(r, "/nope"),
    NotFoundError,
    "secret file /nope not found",
  );
});

test("readOperatorSecrets: missing file is empty, a valid file gives the password", async () => {
  const r = new FakeRunner();
  assertEquals(await readOperatorSecrets(r), {});
  r.files.set(OPERATOR_SECRETS_PATH, 'smtpPassword: "s3cret pass"\n');
  assertEquals(await readOperatorSecrets(r), { smtpPassword: "s3cret pass" });
  r.files.set("/x.yaml", "# nothing yet\n");
  assertEquals(await readOperatorSecrets(r, "/x.yaml"), {});
});

test("readOperatorSecrets errors name keys and lines, never values", async () => {
  const r = new FakeRunner();
  const cases: [string, string][] = [
    ["smtpPassword: hunter2\nextra: hunter3\n", "unknown key extra"],
    ["smtpPassword: 123456\n", "smtpPassword must be a string; put it in quotes"],
    ["smtpPassword: ''\n", "smtpPassword is empty"],
    ["smtpPassword: [hunter2\n", "not valid YAML"],
    ["- hunter2\n", "must be a mapping"],
  ];
  for (const [text, msg] of cases) {
    r.files.set("/s.yaml", text);
    const err = await assertRejects(() => readOperatorSecrets(r, "/s.yaml"));
    const m = (err as Error).message;
    assert(m.includes(msg), m);
    assert(m.startsWith("/s.yaml: "), m);
    assert(!m.includes("hunter") && !m.includes("123456"), m);
  }
});

test("readOperatorSecrets refuses a password n8n would change: outer spaces or quotes", async () => {
  // n8n's config loader trims every value and strips one pair of surrounding quotes.
  const r = new FakeRunner();
  for (const pw of [" hunter2", "hunter2 ", "'hunter2'", '\\"hunter2\\"']) {
    r.files.set("/s.yaml", `smtpPassword: "${pw}"\n`);
    const err = await assertRejects(() => readOperatorSecrets(r, "/s.yaml"));
    const m = (err as Error).message;
    assert(m.includes("n8n would"), m);
    assert(!m.includes("hunter"), m);
  }
  r.files.set("/s.yaml", "smtpPassword: 'p w#1$x\"y\\z'\n");
  assertEquals(await readOperatorSecrets(r, "/s.yaml"), { smtpPassword: 'p w#1$x"y\\z' });
});

test("readSecret and readOperatorSecrets pass on a refused read as it is", async () => {
  const r = new FakeRunner();
  r.files.set("/etc/n8n/key", "s3cret\n");
  r.files.set(OPERATOR_SECRETS_PATH, "smtpPassword: x\n");
  r.denied.add("/etc");
  await assertRejects(() => readSecret(r, "/etc/n8n/key"), PermissionDeniedError);
  await assertRejects(() => readOperatorSecrets(r), PermissionDeniedError);
});

test("readOperatorSecrets names the line of a YAML error only when the parser does", async () => {
  const r = new FakeRunner();
  // An alias with no anchor: the parser names no line.
  r.files.set(OPERATOR_SECRETS_PATH, "smtpPassword: *pw\n");
  const err = await assertRejects(() => readOperatorSecrets(r));
  assertEquals(err.message, `${OPERATOR_SECRETS_PATH}: not valid YAML`);
  r.files.set(OPERATOR_SECRETS_PATH, "a: 1\nsmtpPassword: [x\n  y: 1\n");
  assertEquals(
    (await assertRejects(() => readOperatorSecrets(r))).message,
    `${OPERATOR_SECRETS_PATH}: not valid YAML at line 2`,
  );
});

/** The process warnings `fn` gives; Node.js and Deno print them on stderr. */
async function warningsOf(fn: () => unknown): Promise<string[]> {
  const seen: string[] = [];
  const note = (w: Error) => seen.push(w.message);
  process.on("warning", note);
  try {
    await fn();
    await new Promise((resolve) => setTimeout(resolve, 10)); // warnings come a tick later
  } finally {
    process.off("warning", note);
  }
  return seen;
}

test("an unquoted password that YAML reads as a tag or directive is not printed in a warning", async () => {
  const r = new FakeRunner();
  for (const text of ["smtpPassword: !hunter2\n", "smtpPassword: !!hunter2 x\n", "%hunter2\n---\na: 1\n"]) {
    r.files.set(OPERATOR_SECRETS_PATH, text);
    assertEquals(await warningsOf(() => readOperatorSecrets(r).catch(() => {})), [], text);
  }
  const config = "n8n: !hunter2 x\n? { hunter2: 1 }\n: x\n";
  assertEquals(await warningsOf(() => assertRejects(async () => parseConfig(config))), []);
});
