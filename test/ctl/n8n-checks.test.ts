import { test } from "node:test";
import { assertEquals } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import {
  installedN8nVersion,
  N8N_PACKAGE_DIR,
  N8N_PACKAGE_JSON,
  n8nChecks,
  npmSpaceNeeds,
} from "../../src/ctl/modules/n8n.ts";
import { exampleConfig } from "./helpers/helpers.ts";

const MB = 1024;

test("installedN8nVersion: a package.json whose version is not a string is no version", async () => {
  const r = new FakeRunner();
  r.files.set(N8N_PACKAGE_JSON, JSON.stringify({ name: "n8n", version: 2 }));
  assertEquals(await installedN8nVersion(r), null);
  assertEquals((await n8nChecks(r, exampleConfig()))[0], {
    name: "n8n version",
    ok: false,
    detail: "not installed",
  });
});

test("n8n memory cap: no MemoryCurrent line at all reads as unknown use", async () => {
  const r = new FakeRunner().on("systemctl show n8n --property=LoadState,MemoryCurrent,MemoryMax", {
    stdout: "LoadState=loaded\nMemoryMax=2621440000\n",
  });
  assertEquals((await n8nChecks(r, exampleConfig()))[4], {
    name: "n8n memory cap",
    ok: true,
    detail: "unknown of 2500 MB",
  });
});

test("npmSpaceNeeds: a second copy of the installed package, or 3 GB without one, plus npm's cache", async () => {
  const r = new FakeRunner();
  assertEquals(await npmSpaceNeeds(r), [
    ["/usr/lib/node_modules", (3072 + 512) * MB],
    ["/var/tmp", 1536 * MB],
  ]);
  r.files.set(N8N_PACKAGE_JSON, JSON.stringify({ version: "2.49.9" }));
  r.on(`du -sk ${N8N_PACKAGE_DIR}`, { stdout: `1200000\t${N8N_PACKAGE_DIR}\n` });
  assertEquals(await npmSpaceNeeds(r), [
    ["/usr/lib/node_modules", 1200000 + 512 * MB],
    ["/var/tmp", 1536 * MB],
  ]);
});
