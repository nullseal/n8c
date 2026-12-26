import { test } from "node:test";
import { assertEquals, assertRejects, assertThrows } from "./helpers/assert.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import {
  backupChecks,
  backupFolderName,
  listBackups,
  type Manifest,
  parseManifest,
  pruneList,
  readManifest,
} from "../../src/ctl/modules/backup.ts";
import { exampleConfig } from "./helpers/helpers.ts";

const DIR = "/var/backups/n8n";
const SHA = "a".repeat(64);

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

test("parseManifest names each malformed field", () => {
  const bad: [string, string][] = [
    ["null", "not an object"],
    ["[]", "not an object"],
    ["3", "not an object"],
    [JSON.stringify({ ...manifest(), n8nRunning: "yes" }), "bad n8nRunning"],
    [JSON.stringify({ ...manifest(), files: undefined }), "bad files"],
    [JSON.stringify({ ...manifest(), files: null }), "bad files"],
    [JSON.stringify({ ...manifest(), files: [] }), "bad files"],
    [JSON.stringify({ ...manifest(), files: { "x.tar": { size: 1, sha256: SHA } } }), "bad files entry x.tar"],
    [JSON.stringify({ ...manifest(), qdrantCollections: "docs" }), "bad qdrantCollections"],
    [JSON.stringify({ ...manifest(), qdrantCollections: ["docs", 2] }), "bad qdrantCollections"],
    [JSON.stringify({ ...manifest(), warnings: null }), "bad warnings"],
  ];
  for (const [text, why] of bad) {
    assertThrows(() => parseManifest(text), Error, why);
  }
  const files = { "db.dump": { size: 7, sha256: SHA } };
  assertEquals(parseManifest(JSON.stringify(manifest({ files }))).files, files);
});

test("parseManifest takes a manifest with or without databaseBytes, and refuses a bad one", () => {
  assertEquals(parseManifest(JSON.stringify(manifest())).databaseBytes, undefined);
  assertEquals(parseManifest(JSON.stringify(manifest({ databaseBytes: 3_500_000_000 }))).databaseBytes, 3_500_000_000);
  for (const v of [0, -1, 1.5, "7", null, true]) {
    assertThrows(() => parseManifest(JSON.stringify({ ...manifest(), databaseBytes: v })), Error, "bad databaseBytes");
  }
});

test("readManifest passes on an error other than a missing file", async () => {
  const r = new FakeRunner();
  r.files.set(`${DIR}/x/manifest.json`, JSON.stringify(manifest()));
  r.denied.add(DIR);
  await assertRejects(() => readManifest(r, `${DIR}/x`), PermissionDeniedError, "permission denied");
});

test("readManifest names the file and the reason for a broken manifest", async () => {
  const r = new FakeRunner();
  r.files.set(`${DIR}/x/manifest.json`, JSON.stringify({ ...manifest(), formatVersion: 9 }));
  await assertRejects(
    () => readManifest(r, `${DIR}/x`),
    Error,
    `${DIR}/x/manifest.json: unknown formatVersion 9`,
  );
});

const cfg = exampleConfig();
const NOW = new Date("2026-12-13T08:30:00Z");
const NEWEST = `${DIR}/20261213T023000Z_2.49.9`;

test("newest backup: broken, incomplete, undated, then a complete one", async () => {
  const r = new FakeRunner();
  const newest = async () => (await backupChecks(r, cfg, NOW))[0].detail;
  r.files.set(`${NEWEST}/manifest.json`, "{");
  assertEquals(await newest(), "20261213T023000Z_2.49.9 has no readable manifest");
  r.files.set(`${NEWEST}/manifest.json`, JSON.stringify(manifest({ status: "incomplete" })));
  assertEquals(await newest(), "20261213T023000Z_2.49.9 is incomplete");
  r.files.set(`${NEWEST}/manifest.json`, JSON.stringify({ status: "complete", createdAt: "soon" }));
  assertEquals((await backupChecks(r, cfg, NOW))[0], {
    name: "newest backup",
    ok: false,
    detail: "20261213T023000Z_2.49.9 has no readable manifest",
  });
  r.files.set(`${NEWEST}/manifest.json`, JSON.stringify(manifest()));
  assertEquals((await backupChecks(r, cfg, NOW))[0], {
    name: "newest backup",
    ok: true,
    detail: "20261213T023000Z_2.49.9, 6 hours old",
  });
});

test("newest backup: a folder it cannot list is reported, whatever was thrown", async () => {
  const r = new FakeRunner();
  r.denied.add(DIR);
  assertEquals((await backupChecks(r, cfg, NOW))[0], {
    name: "newest backup",
    ok: false,
    detail: "cannot check: permission denied",
  });
  r.listDir = () => Promise.reject("listing refused");
  assertEquals((await backupChecks(r, cfg, NOW))[0], {
    name: "newest backup",
    ok: false,
    detail: "cannot check: listing refused",
  });
});

test("backup timer check: only an enabled timer counts, not a static one", async () => {
  const r = new FakeRunner().on("systemctl is-enabled n8nctl-backup.timer", { stdout: "static\n" });
  assertEquals((await backupChecks(r, cfg, NOW))[1], {
    name: "backup timer",
    ok: false,
    detail: "not enabled",
  });
  r.on("systemctl is-enabled n8nctl-backup.timer", { stdout: "enabled\n" });
  assertEquals((await backupChecks(r, cfg, NOW))[1], {
    name: "backup timer",
    ok: true,
    detail: "enabled",
  });
});
