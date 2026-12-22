import { test } from "node:test";
import { assertEquals, assertRejects } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import {
  backupFolderName,
  listBackups,
  type Manifest,
  parseManifest,
  pruneList,
  readManifest,
} from "../../src/ctl/modules/backup.ts";

const DIR = "/var/backups/n8n";

export function manifest(over: Partial<Manifest> = {}): Manifest {
  return {
    formatVersion: 1,
    status: "complete",
    createdAt: "2026-12-13T02:30:00.000Z",
    finishedAt: "2026-12-13T02:31:00.000Z",
    n8nctlVersion: "0.3.0",
    n8nVersion: "2.49.9",
    nodeVersion: "24.1.0",
    postgresVersion: "16.4",
    qdrantVersion: "1.18.1",
    database: "n8n",
    n8nRunning: true,
    files: {},
    qdrantCollections: [],
    warnings: [],
    ...over,
  };
}

test("backupFolderName is the UTC time and the n8n version", () => {
  assertEquals(
    backupFolderName(new Date("2026-12-13T02:30:05.123Z"), "2.49.9"),
    "20261213T023005Z_2.49.9",
  );
});

test("parseManifest accepts a written manifest and refuses others with a reason", () => {
  assertEquals(parseManifest(JSON.stringify(manifest())), manifest());
  const bad: [string, string][] = [
    ["{", "not valid JSON"],
    [JSON.stringify({ ...manifest(), formatVersion: 2 }), "unknown formatVersion 2"],
    [JSON.stringify({ ...manifest(), status: "done" }), "status"],
    [JSON.stringify({ ...manifest(), database: 3 }), "database"],
    [JSON.stringify({ ...manifest(), files: { "db.dump": { size: 1 } } }), "files"],
  ];
  for (const [text, why] of bad) {
    try {
      parseManifest(text);
      throw new Error(`accepted: ${text}`);
    } catch (e) {
      if (!(e as Error).message.includes(why)) throw e;
    }
  }
});

test("readManifest names the folder when the file is missing", async () => {
  const r = new FakeRunner();
  await assertRejects(
    () => readManifest(r, `${DIR}/x`),
    Error,
    `${DIR}/x/manifest.json is missing`,
  );
});

test("listBackups lists backup folders oldest first, with null for a broken manifest", async () => {
  const r = new FakeRunner();
  r.files.set(`${DIR}/20261214T023000Z_2.49.9/manifest.json`, JSON.stringify(manifest()));
  r.files.set(`${DIR}/20261213T023000Z_2.49.9/manifest.json`, "{");
  r.dirs.set(`${DIR}/20261215T023000Z_2.49.9`, {});
  r.dirs.set(`${DIR}/keep-me`, {});
  r.files.set(`${DIR}/20261216T023000Z_note.txt`, "a file, not a folder");
  const list = await listBackups(r, DIR);
  assertEquals(list.map((b) => [b.name, b.manifest?.status ?? null]), [
    ["20261213T023000Z_2.49.9", null],
    ["20261214T023000Z_2.49.9", "complete"],
    ["20261215T023000Z_2.49.9", null],
  ]);
});

const b = (day: number, status: "complete" | "incomplete" | null) => ({
  name: `202612${String(day).padStart(2, "0")}T023000Z_2.49.9`,
  manifest: status === null ? null : manifest({ status }),
});

test("pruneList keeps the newest `keep` complete ones and drops every incomplete one", () => {
  const list = [
    b(1, "complete"),
    b(2, null),
    b(3, "complete"),
    b(4, "incomplete"),
    b(5, "complete"),
  ];
  assertEquals(pruneList(list, 2, b(5, "complete").name), [
    b(1, null).name,
    b(2, null).name,
    b(4, null).name,
  ]);
  assertEquals(pruneList(list, 7, b(5, null).name), [b(2, null).name, b(4, null).name]);
});

test("pruneList never deletes a protected folder, which does not count as kept", () => {
  const list = [b(1, "complete"), b(2, "complete"), b(3, "complete")];
  assertEquals(pruneList(list, 2, b(3, null).name, [b(1, null).name]), []);
  assertEquals(pruneList(list, 1, b(3, null).name, [b(1, null).name]), [b(2, null).name]);
});

test("pruneList never deletes the folder just written", () => {
  // An older-named folder written last (clock went back) still survives, and counts.
  const list = [b(1, "complete"), b(2, "complete"), b(3, "complete")];
  assertEquals(pruneList(list, 1, b(1, null).name), [b(2, null).name, b(3, null).name]);
});
