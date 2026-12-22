import { test } from "node:test";
import { assertThrows } from "./helpers/assert.ts";
import { n8nEnv } from "../../src/ctl/templates/n8n.ts";
import { exampleConfig } from "./helpers/helpers.ts";

test("n8nEnv refuses an smtp block without an SMTP password", () => {
  const cfg = exampleConfig();
  cfg.n8n.smtp = { host: "smtp.example.com", port: 587, user: "n8n", sender: "n8n@example.com", ssl: false };
  assertThrows(
    () => n8nEnv(cfg, { dbPassword: "a".repeat(64), encryptionKey: "b".repeat(64) }),
    Error,
    "n8n.smtp is set but no SMTP password",
  );
});
