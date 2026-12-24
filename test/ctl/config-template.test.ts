import { test } from "node:test";
import { parse } from "yaml";
import { assert, assertEquals, assertStringIncludes, assertThrows } from "./helpers/assert.ts";
import { discover } from "../../src/ctl/commands/discover.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { parseConfig } from "../../src/ctl/core/config.ts";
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

test("discover's config leaves backup.keep and backup.schedule commented out and says what that means", async () => {
  const draft = await discover(new FakeRunner());
  assertEquals(Object.keys(draft.backup), ["directory", "qdrant"]);
  const text = configTemplate(draft, { version: "0.9.0", now: new Date("2026-12-24T00:00:00Z") });
  const backup = text.slice(text.indexOf("\nbackup:\n"));
  const words = backup.replace(/\n *#/g, "").replace(/\s+/g, " ");
  assertStringIncludes(
    words,
    "Without the two keys below n8c takes backups only when asked and keeps all of them.",
  );
  assertStringIncludes(backup, '\n  # schedule: "*-*-* 02:30:00"\n');
  assertStringIncludes(backup, "\n  # keep: 7\n");
  // An operator takes the two marks away, and has both keys.
  const both = backup.replace("  # schedule:", "  schedule:").replace("  # keep:", "  keep:");
  assertEquals(parse(both).backup, {
    directory: "/var/backups/n8n",
    schedule: "*-*-* 02:30:00",
    keep: 7,
  });
});

/** A file for a host with a qdrant that n8c did not install; `sha256` null leaves that value open. */
async function handFile(sha256: string | null = "a".repeat(64)): Promise<string> {
  const draft = await discover(new FakeRunner());
  const found = (value: string | number) => ({ state: "found" as const, value, from: "the host" });
  draft.n8n.version = found("2.49.9");
  draft.n8n.domain = found("n8n.example.com");
  draft.n8n.memoryHigh = found("2G");
  draft.n8n.memoryMax = found("3G");
  draft.qdrant.sha256 = sha256 === null ? { state: "open", why: "put it here" } : found(sha256);
  draft.backup.qdrant = {
    unit: found("vector-db.service"),
    httpPort: found(6333),
    storagePath: found("/srv/vector-db/storage"),
    snapshotsPath: found("/srv/vector-db/snapshots"),
  };
  draft.qdrantNote = "A REASON.";
  return configTemplate(draft, { version: "0.9.0", now: new Date("2026-12-24T00:00:00Z") });
}

const running = (text: string) => text.replace(/^[ #]*#/gm, "").replace(/\s+/g, " ");

test("with backup.qdrant the file is right for adopt as it is: the qdrant block is a comment", async () => {
  const text = await handFile();
  const cfg = parseConfig(text);
  assertEquals(cfg.qdrant, undefined);
  assertEquals(cfg.backup.qdrant!.unit, "vector-db.service");
  const said = running(text);
  assertStringIncludes(said, "n8c did not install the qdrant on this host, so the qdrant block is commented out");
  assertStringIncludes(said, "To have `n8c ctl adopt` take this qdrant over with its data");
  assertStringIncludes(said, "`restore` or `rollback` replaces all data in this qdrant");
  assertStringIncludes(said, "A REASON.");
  assert(!said.includes("Delete the qdrant block to leave qdrant alone"), said);
  assert(text.split("\n").every((l) => l.length <= 100), "a line of more than 100 columns");
});

test("the two edits that the comment names make the file right for install on a clean host", async () => {
  /** What the comment asks for: the first "# " off the block's lines, and backup.qdrant deleted. */
  const forInstall = (text: string) => {
    const lines = text.split("\n");
    const from = lines.indexOf("# qdrant:");
    const to = lines.indexOf("", from);
    const hand = lines.indexOf("  qdrant:", to);
    return [...lines.slice(0, from), ...lines.slice(from, to).map((l) => l.replace(/^# /, "")),
      ...lines.slice(to, hand)].join("\n");
  };
  const text = await handFile();
  assertStringIncludes(running(text), 'take the first "# " off each line from "# qdrant:" to the next empty line');
  const cfg = parseConfig(forInstall(text));
  assertEquals(cfg.qdrant!.version, "1.18.1");
  assertEquals(cfg.qdrant!.webUi, undefined);
  assertEquals(cfg.backup.qdrant, undefined);
  // An open value in the comment stops nobody who leaves it a comment, and is refused once it counts.
  const open = await handFile(null);
  parseConfig(open);
  assertThrows(() => parseConfig(forInstall(open)), Error, "qdrant.sha256: still FILL IN");
});

test("the header says which qdrant block is for which command", async () => {
  const head = running((await handFile()).split("# What discover found here:")[0]);
  assertStringIncludes(head, "On a clean host, first swap the two qdrant blocks");
  assert(!(await header()).includes("qdrant"), "the header names a qdrant block that is not in doubt");
});
