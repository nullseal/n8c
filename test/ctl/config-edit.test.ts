import { test } from "node:test";
import { assertEquals, assertThrows } from "./helpers/assert.ts";
import { stringify } from "yaml";
import { parse } from "yaml";
import { parseConfig } from "../../src/ctl/core/config.ts";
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
    '  version: 2.49.9 # exact version; "latest" is rejected',
    '  version: 2.50.16 # exact version; "latest" is rejected',
  ]]);
  const cfg = parseConfig(out);
  assertEquals(cfg.n8n.version, "2.50.16");
  assertEquals(cfg.qdrant.version, "1.18.1");
});

test("setN8nVersion keeps quotes, CRLF line ends and a key before version", () => {
  for (const q of ['"', "'"]) {
    const text = EXAMPLE_YAML.replace("version: 2.49.9", `version: ${q}2.49.9${q}`);
    const out = setN8nVersion(text, "2.50.16");
    assertEquals(changedLines(text, out).map(([, b]) => b), [
      `  version: ${q}2.50.16${q} # exact version; "latest" is rejected`,
    ]);
  }
  const crlf = EXAMPLE_YAML.replaceAll("\n", "\r\n");
  const out = setN8nVersion(crlf, "2.50.16");
  assertEquals(out, setN8nVersion(EXAMPLE_YAML, "2.50.16").replaceAll("\n", "\r\n"));

  const moved = EXAMPLE_YAML.replace(
    '  version: 2.49.9 # exact version; "latest" is rejected\n  domain: n8n.example.com',
    '  domain: n8n.example.com\n  version: 2.49.9 # exact version; "latest" is rejected',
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
