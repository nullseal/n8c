import { test } from "node:test";
import { assert, assertStringIncludes } from "./helpers/assert.ts";
import { discover } from "../../src/ctl/commands/discover.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { configTemplate } from "../../src/ctl/templates/config.ts";

/** The header of a written config as running text: the comment marks and line breaks taken out. */
async function header(env: Record<string, string> = {}): Promise<string> {
  const draft = await discover(new FakeRunner());
  for (const [name, value] of Object.entries(env)) {
    draft.n8n.env[name] = { state: "found", value, from: "the environment of n8n" };
  }
  const text = configTemplate(draft, { version: "0.9.0", now: new Date("2026-12-24T00:00:00Z") });
  return text.split("# What discover found here:")[0].replace(/\n#/g, "").replace(/\s+/g, " ");
}

test("the header of discover's config names adopt on this host first, then install", async () => {
  const text = await header();
  assertStringIncludes(
    text,
    "This config is for `n8c ctl adopt` on this host, when n8n is from npm, a systemd unit runs " +
      "it, and its database is in a Postgres from Ubuntu packages on the same host.",
  );
  assertStringIncludes(text, "For every other stack it is for `n8c ctl install` on a clean host.");
  assert(!text.includes("never takes over"), text);
  assert(!text.includes("removed"), text);
});

test("the header of discover's config does not promise that the file holds no secrets", async () => {
  const left = "discover leaves out the value of every setting whose name looks like a secret.";
  const look = "Look through n8n.env before you share the file.";
  const text = await header({ GENERIC_TIMEZONE: "Europe/Berlin" });
  assertStringIncludes(text, `${left} ${look}`);
  assert(!text.includes("holds no secrets"), text);
  // Without the block there is nothing to look through.
  const none = await header();
  assertStringIncludes(none, left);
  assert(!none.includes("n8n.env"), none);
});
