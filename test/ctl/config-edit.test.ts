import { test } from "node:test";
import { assertEquals, assertRejects, assertThrows } from "./helpers/assert.ts";
import { stringify } from "yaml";
import { parse } from "yaml";
import { ConfigError, parseConfig } from "../../src/ctl/core/config.ts";
import { ConfigEditError, setN8nVersion, writeN8nVersion } from "../../src/ctl/core/config-edit.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { EXAMPLE_YAML } from "./helpers/helpers.ts";

const changedLines = (a: string, b: string) => {
  const x = a.split("\n");
  const y = b.split("\n");
  assertEquals(x.length, y.length);
  return x.flatMap((l, i) => (l === y[i] ? [] : [[l, y[i]]]));
};

test("setN8nVersion changes the one line and keeps its comment", () => {
  const out = setN8nVersion(EXAMPLE_YAML, "2.50.16");
  assertEquals(changedLines(EXAMPLE_YAML, out), [[
    '  version: 2.49.9 # exact version, 2.49.0 or later; "latest" is rejected',
    '  version: 2.50.16 # exact version, 2.49.0 or later; "latest" is rejected',
  ]]);
  const cfg = parseConfig(out);
  assertEquals(cfg.n8n.version, "2.50.16");
  assertEquals(cfg.qdrant!.version, "1.18.1");
});

test("setN8nVersion keeps quotes, CRLF line ends and a key before version", () => {
  for (const q of ['"', "'"]) {
    const text = EXAMPLE_YAML.replace("version: 2.49.9", `version: ${q}2.49.9${q}`);
    const out = setN8nVersion(text, "2.50.16");
    assertEquals(changedLines(text, out).map(([, b]) => b), [
      `  version: ${q}2.50.16${q} # exact version, 2.49.0 or later; "latest" is rejected`,
    ]);
  }
  const crlf = EXAMPLE_YAML.replaceAll("\n", "\r\n");
  const out = setN8nVersion(crlf, "2.50.16");
  assertEquals(out, setN8nVersion(EXAMPLE_YAML, "2.50.16").replaceAll("\n", "\r\n"));

  const moved = EXAMPLE_YAML.replace(
    '  version: 2.49.9 # exact version, 2.49.0 or later; "latest" is rejected\n  domain: n8n.example.com',
    '  domain: n8n.example.com\n  version: 2.49.9 # exact version, 2.49.0 or later; "latest" is rejected',
  ).replace(" # editor URL, webhook URL and nginx server name", "");
  assertEquals(parseConfig(setN8nVersion(moved, "2.50.16")).n8n.version, "2.50.16");
});

test("setN8nVersion refuses shapes it does not edit", () => {
  const raw = parse(EXAMPLE_YAML) as Record<string, unknown>;
  // Each section written in flow style, as `n8n: { version: 2.49.9, ... }`.
  const flow = Object.entries(raw)
    .map(([key, value]) => `${key}: ${stringify(value, { collectionStyle: "flow" }).trim()}`)
    .join("\n");
  assertEquals(parseConfig(flow).n8n.version, "2.49.9");
  assertThrows(() => setN8nVersion(flow, "2.50.16"), ConfigEditError, "flow style");

  const anchored = EXAMPLE_YAML.replace("version: 2.49.9", "version: &v 2.49.9");
  assertThrows(
    () => setN8nVersion(anchored, "2.50.16"),
    ConfigEditError,
    "not written as a plain exact version",
  );
  assertThrows(() => setN8nVersion(EXAMPLE_YAML, "latest"), ConfigEditError, "exact version");
});

test("writeN8nVersion keeps the file's owner and mode", async () => {
  const r = new FakeRunner();
  r.files.set("/etc/n8nctl/config.yaml", EXAMPLE_YAML);
  r.fileOptions.set("/etc/n8nctl/config.yaml", { mode: 0o640, owner: "root:adm" });
  await writeN8nVersion(r, "/etc/n8nctl/config.yaml", "2.50.16");
  assertEquals(parseConfig(r.files.get("/etc/n8nctl/config.yaml")!).n8n.version, "2.50.16");
  assertEquals(r.fileOptions.get("/etc/n8nctl/config.yaml"), { mode: 0o640, owner: "root:adm" });
});

test("setN8nVersion refuses a merge key in the n8n block, or no version line of its own", () => {
  const merged = EXAMPLE_YAML.replace(
    "  memoryHigh: 2G # systemd MemoryHigh for the n8n service\n",
    "  <<: { memoryHigh: 2G }\n",
  );
  assertEquals(parseConfig(merged), parseConfig(EXAMPLE_YAML));
  assertThrows(() => setN8nVersion(merged, "2.50.16"), ConfigEditError, "merge key (<<)");

  const quoted = EXAMPLE_YAML.replace("  version: 2.49.9", '  "version": 2.49.9');
  assertEquals(parseConfig(quoted), parseConfig(EXAMPLE_YAML));
  assertThrows(
    () => setN8nVersion(quoted, "2.50.16"),
    ConfigEditError,
    "no `version:` line in the `n8n:` block",
  );

  const empty = "n8n:\n\n# nothing\n";
  assertThrows(() => setN8nVersion(empty, "2.50.16"), ConfigError);
});

/** The example config written as one flow mapping: lines after `n8n:` may belong to qdrant. */
function flowConfig(qdrant: string): string {
  const raw = parse(EXAMPLE_YAML) as Record<string, unknown>;
  const others = Object.entries(raw)
    .filter(([key]) => key !== "n8n" && key !== "qdrant")
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(", ");
  return `{\nn8n:\n  ${JSON.stringify(raw.n8n)}, qdrant: ${qdrant}\n, ${others}\n}\n`;
}

test("setN8nVersion refuses an edit that would change another key", () => {
  // The only `version:` line below `n8n:` is qdrant's.
  const text = flowConfig(
    "{\n  version: 1.18.1\n  , sha256: 4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67}",
  );
  assertEquals(parseConfig(text), parseConfig(EXAMPLE_YAML));
  assertThrows(
    () => setN8nVersion(text, "2.50.16"),
    ConfigEditError,
    "the edit would change more than n8n.version",
  );
});

test("setN8nVersion refuses an edit after which the config does not parse", () => {
  // The `version:` line is inside a quoted key of a map that qdrant's own httpPort overrides;
  // the edit makes that key the same as the one next to it.
  const text = flowConfig(
    '{<<: {httpPort: {? "x\n  version: 2.49.9\n  ": 1, "x version: 2.50.16 ": 2}}, ' +
      "httpPort: 6333, version: 1.18.1, " +
      "sha256: 4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67}",
  );
  assertEquals(parseConfig(text), parseConfig(EXAMPLE_YAML));
  assertThrows(
    () => setN8nVersion(text, "2.50.16"),
    ConfigEditError,
    "the edited config does not parse: not valid YAML at line 5",
  );
});

test("writeN8nVersion leaves an unchanged file alone and refuses a folder", async () => {
  const r = new FakeRunner();
  r.files.set("/etc/n8nctl/config.yaml", EXAMPLE_YAML);
  const write = r.writeFile.bind(r);
  let writes = 0;
  r.writeFile = (...a) => (writes++, write(...a));
  await writeN8nVersion(r, "/etc/n8nctl/config.yaml", "2.49.9");
  assertEquals(writes, 0);
  assertEquals(r.files.get("/etc/n8nctl/config.yaml"), EXAMPLE_YAML);

  const d = new FakeRunner();
  d.dirs.set("/etc/n8nctl/config.yaml", {});
  const read = d.readFile.bind(d);
  d.readFile = (p) => (p === "/etc/n8nctl/config.yaml" ? Promise.resolve(EXAMPLE_YAML) : read(p));
  await assertRejects(
    () => writeN8nVersion(d, "/etc/n8nctl/config.yaml", "2.50.16"),
    ConfigEditError,
    "/etc/n8nctl/config.yaml is not a file",
  );
});

test("setN8nVersion refuses a flow config whose n8n: lines it cannot tell apart", () => {
  const raw = parse(EXAMPLE_YAML) as Record<string, unknown>;
  const n8n = JSON.stringify(raw.n8n);
  const others = (skip: string[]) =>
    Object.entries(raw).filter(([key]) => ![...skip, "n8n"].includes(key))
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(", ");

  // The value of n8n starts in the first column: nothing below `n8n:` to edit.
  const unindented = `{\nn8n:\n${n8n}, ${others([])}\n}\n`;
  assertEquals(parseConfig(unindented), parseConfig(EXAMPLE_YAML));
  assertThrows(() => setN8nVersion(unindented, "2.50.16"), ConfigEditError, "block is empty");

  // A quoted schedule over three lines, the middle one `n8n:`.
  const backup = raw.backup as Record<string, unknown>;
  const twice = `{\nn8n:\n  ${n8n}, backup: {directory: ${backup.directory}, keep: ${backup.keep}, ` +
    `schedule: "*-*-*\nn8n:\n 02:30:00"}, ${others(["backup"])}\n}\n`;
  assertEquals(parseConfig(twice).backup.schedule, "*-*-* n8n: 02:30:00");
  assertThrows(
    () => setN8nVersion(twice, "2.50.16"),
    ConfigEditError,
    "more than one top-level `n8n:` line",
  );

  // n8n's and qdrant's version lines, each on a line of its own at the same indent.
  const { version, ...rest } = raw.n8n as Record<string, unknown>;
  const q = raw.qdrant as Record<string, unknown>;
  const two = `{\nn8n:\n  {\n  version: ${version}\n  , ${JSON.stringify(rest).slice(1)}, ` +
    `qdrant: {\n  version: ${q.version}\n  , sha256: ${q.sha256}}, ${others(["qdrant"])}\n}\n`;
  assertEquals(parseConfig(two), parseConfig(EXAMPLE_YAML));
  assertThrows(() => setN8nVersion(two, "2.50.16"), ConfigEditError, "two `version:` lines");
});
