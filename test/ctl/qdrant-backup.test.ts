import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import {
  qdrantCollections,
  restoreQdrantActions,
  snapshotQdrant,
} from "../../src/ctl/modules/qdrant-backup.ts";
import { QDRANT_KEY_PATH, QDRANT_SNAPSHOTS, QDRANT_STORAGE } from "../../src/ctl/templates/qdrant.ts";
import { ctxFor, exampleConfig } from "./helpers/helpers.ts";

const KEY = "5ec2e7".repeat(10);
const BASE = "http://127.0.0.1:6333";
const SNAP = "full-snapshot-2026-12-20-02-30-05.snapshot";
const SUM = "b".repeat(64);
const FILE = "/var/backups/n8n/20261220T023000Z_2.49.9/qdrant.snapshot";
const TS = "20261220t023000z";

function host(): FakeRunner {
  const r = new FakeRunner();
  r.files.set(QDRANT_KEY_PATH, `${KEY}\n`);
  r.responses.set(`GET ${BASE}/collections`, {
    status: 200,
    body: JSON.stringify({ result: { collections: [{ name: "docs" }, { name: "a" }] } }),
  });
  r.responses.set(`POST ${BASE}/snapshots?wait=true`, {
    status: 200,
    body: JSON.stringify({ result: { name: SNAP, size: 10, checksum: SUM } }),
  });
  r.responses.set(`DELETE ${BASE}/snapshots/${SNAP}`, { status: 200, body: "{}" });
  r.files.set(`${QDRANT_SNAPSHOTS}/${SNAP}`, "tar");
  r.files.set(`${QDRANT_SNAPSHOTS}/${SNAP}.checksum`, SUM);
  r.files.set(`${QDRANT_SNAPSHOTS}/docs/docs-123-2026-12-20-02-30-05.snapshot.checksum`, "x");
  r.files.set(`${QDRANT_SNAPSHOTS}/docs/docs-123-2026-12-19-02-30-05.snapshot.checksum`, "old");
  // qdrant names a collection's snapshot when it writes it, which can be seconds after the full one's name.
  r.files.set(`${QDRANT_SNAPSHOTS}/a/a-9-2026-12-20-02-30-06.snapshot.checksum`, "x");
  r.files.set(`${QDRANT_SNAPSHOTS}/a/a-9-2026-12-20-02-31-40.snapshot.checksum`, "x");
  r.files.set(`${QDRANT_SNAPSHOTS}/a/a-notes.txt`, "an operator's own file");
  r.on(`mv ${QDRANT_SNAPSHOTS}/${SNAP} ${FILE}`).on(/^chmod /).on(/^chown /)
    .on(`sha256sum ${FILE}`, { stdout: `${SUM}  ${FILE}\n` });
  return r;
}

const lines = (r: FakeRunner) => r.calls.map((c) => c.line);

test("qdrantCollections lists the names, sorted, with the key in a header", async () => {
  const r = host();
  assertEquals(await qdrantCollections(r, exampleConfig()), ["a", "docs"]);
  assertEquals(r.fetchLog[0].opts.headers, { "api-key": KEY });
});

test("snapshotQdrant moves the snapshot into the backup, checks it, and cleans up", async () => {
  const r = host();
  assertEquals(await snapshotQdrant(r, exampleConfig(), FILE), { collections: ["a", "docs"] });
  assertEquals(lines(r), [
    `mv ${QDRANT_SNAPSHOTS}/${SNAP} ${FILE}`,
    `chmod 600 ${FILE}`,
    `chown root:root ${FILE}`,
    `sha256sum ${FILE}`,
  ]);
  const post = r.fetchLog.find((f) => f.method === "POST")!;
  assertEquals(post.opts.headers, { "api-key": KEY });
  assert((post.opts.timeoutMs ?? 0) >= 3600_000, "a long timeout for a big snapshot");
  // The per-collection checksum files of this snapshot are gone; older ones stay.
  // (FakeRunner's mv runs nothing, so the snapshot file itself is still listed.)
  const left = [...r.files.keys()].filter((k) =>
    k.startsWith(QDRANT_SNAPSHOTS) && k !== `${QDRANT_SNAPSHOTS}/${SNAP}`
  );
  assertEquals(left, [
    `${QDRANT_SNAPSHOTS}/docs/docs-123-2026-12-19-02-30-05.snapshot.checksum`,
    `${QDRANT_SNAPSHOTS}/a/a-notes.txt`,
  ]);
  assert(!r.fetchLog.some((f) => f.method === "DELETE"));
  assert(r.calls.every((c) => !c.line.includes(KEY)));
});

test("a checksum mismatch fails and asks qdrant to delete its snapshot", async () => {
  const r = host().on(`sha256sum ${FILE}`, { stdout: `${"c".repeat(64)}  ${FILE}\n` });
  await assertRejects(
    () => snapshotQdrant(r, exampleConfig(), FILE),
    Error,
    "qdrant.snapshot has sha256 cccc",
  );
  assert(r.fetchLog.some((f) => f.method === "DELETE" && f.url.endsWith(`/snapshots/${SNAP}`)));
});

test("a refused snapshot call fails with the HTTP status and never names the key", async () => {
  const r = host();
  r.responses.set(`POST ${BASE}/snapshots?wait=true`, { status: 403, body: "nope" });
  const e = await assertRejects(() => snapshotQdrant(r, exampleConfig(), FILE));
  assert((e as Error).message.includes("HTTP 403"));
  assert(!(e as Error).message.includes(KEY));
});

test("a snapshot name with a slash is refused", async () => {
  const r = host();
  r.responses.set(`POST ${BASE}/snapshots?wait=true`, {
    status: 200,
    body: JSON.stringify({ result: { name: "../x.snapshot", size: 1, checksum: SUM } }),
  });
  await assertRejects(
    () => snapshotQdrant(r, exampleConfig(), FILE),
    Error,
    "unexpected snapshot name",
  );
});

test("restoreQdrantActions: stop, storage aside, load through a transient unit, start", async () => {
  const r = new FakeRunner().on(/^systemctl /).on(/^systemd-run /).on(/^cp /).on(/^chmod /)
    .on(/^chown /);
  r.files.set(QDRANT_KEY_PATH, `${KEY}\n`);
  r.dirs.set(QDRANT_STORAGE, { mode: 0o750, owner: "qdrant:qdrant" });
  r.responses.set(`GET ${BASE}/readyz`, { status: 200, body: "" });
  r.responses.set(`GET ${BASE}/collections`, {
    status: 200,
    body: JSON.stringify({ result: { collections: [{ name: "docs" }] } }),
  });
  const actions = restoreQdrantActions(ctxFor(r), FILE, ["docs"], TS, { intervalMs: 1 });
  for (const a of actions) await a.run();
  const copy = `${QDRANT_SNAPSHOTS}/n8nctl-restore-${TS}.snapshot`;
  assertEquals(lines(r), [
    "systemctl stop qdrant",
    `cp ${FILE} ${copy}`,
    `chown qdrant:qdrant ${copy}`,
    `chmod 600 ${copy}`,
    "systemd-run --unit=n8nctl-qdrant-restore --property=User=qdrant --property=Group=qdrant " +
    "--property=EnvironmentFile=/etc/qdrant/qdrant.env --property=WorkingDirectory=/var/lib/qdrant " +
    `/usr/local/bin/qdrant --config-path /etc/qdrant/config.yaml --storage-snapshot ${copy}`,
    "systemctl stop n8nctl-qdrant-restore",
    "systemctl reset-failed n8nctl-qdrant-restore",
    "systemctl start qdrant",
  ]);
  assertEquals(r.dirs.get(QDRANT_STORAGE), { mode: 0o750, owner: "qdrant:qdrant" });
  assert(r.dirs.has(`${QDRANT_STORAGE}.pre-restore-${TS}`));
  assert(!r.files.has(copy), "the copy is removed");
  assertEquals(actions.map((a) => a.undo !== undefined), [true, true, false, true]);
});

test("a load that never shows the collections stops the transient unit and fails", async () => {
  const r = new FakeRunner().on(/^systemctl /).on(/^systemd-run /).on(/^cp /).on(/^chmod /)
    .on(/^chown /);
  r.files.set(QDRANT_KEY_PATH, `${KEY}\n`);
  r.responses.set(`GET ${BASE}/readyz`, { status: 200, body: "" });
  r.responses.set(`GET ${BASE}/collections`, {
    status: 200,
    body: JSON.stringify({ result: { collections: [] } }),
  });
  r.dirs.set(QDRANT_STORAGE, { mode: 0o750, owner: "qdrant:qdrant" });
  const actions = restoreQdrantActions(ctxFor(r), FILE, ["docs"], TS, {
    intervalMs: 1,
    timeoutMs: 5,
  });
  await actions[0].run();
  await actions[1].run();
  await assertRejects(() => actions[2].run(), Error, "want docs");
  assert(lines(r).includes("systemctl stop n8nctl-qdrant-restore"));
  assert(!r.files.has(`${QDRANT_SNAPSHOTS}/n8nctl-restore-${TS}.snapshot`));
});

test("qdrantCollections: no answer, a refusal, and an answer without collections", async () => {
  const r = host();
  r.responses.delete(`GET ${BASE}/collections`);
  await assertRejects(
    () => qdrantCollections(r, exampleConfig()),
    Error,
    "qdrant does not answer (GET /collections)",
  );
  r.responses.set(`GET ${BASE}/collections`, { status: 401, body: "" });
  await assertRejects(
    () => qdrantCollections(r, exampleConfig()),
    Error,
    "qdrant answers HTTP 401 to GET /collections",
  );
  r.responses.set(`GET ${BASE}/collections`, { status: 200, body: "{}" });
  assertEquals(await qdrantCollections(r, exampleConfig()), []);
});

test("a snapshot answer without a result names no snapshot and deletes nothing", async () => {
  const r = host();
  r.responses.set(`POST ${BASE}/snapshots?wait=true`, { status: 200, body: "{}" });
  await assertRejects(
    () => snapshotQdrant(r, exampleConfig(), FILE),
    Error,
    "qdrant gave an unexpected snapshot name undefined",
  );
  assertEquals(lines(r), []);
  assert(!r.fetchLog.some((f) => f.method === "DELETE"));
});

/** A host whose mkdir fails, to show the storage folder is put back. */
class NoMkdirRunner extends FakeRunner {
  override mkdir(path: string): Promise<void> {
    return Promise.reject(new Error(`mkdir ${path}: no space left on device`));
  }
}

test("a storage folder that cannot be made puts the old one back", async () => {
  const r = new NoMkdirRunner().on(/^systemctl /);
  r.dirs.set(QDRANT_STORAGE, { mode: 0o750, owner: "qdrant:qdrant" });
  r.files.set(`${QDRANT_STORAGE}/collections/docs/x`, "data");
  const actions = restoreQdrantActions(ctxFor(r), FILE, ["docs"], TS, { intervalMs: 1 });
  await actions[0].run();
  await assertRejects(
    () => actions[1].run(),
    Error,
    `no space left on device; ${QDRANT_STORAGE} is as it was`,
  );
  assertEquals(r.dirs.get(QDRANT_STORAGE), { mode: 0o750, owner: "qdrant:qdrant" });
  assertEquals(r.files.get(`${QDRANT_STORAGE}/collections/docs/x`), "data");
  assert(!r.dirs.has(`${QDRANT_STORAGE}.pre-restore-${TS}`));
});

test("a load that never gets ready names no collections and wants none", async () => {
  const r = new FakeRunner().on(/^systemctl /).on(/^systemd-run /).on(/^cp /).on(/^chmod /)
    .on(/^chown /);
  r.files.set(QDRANT_KEY_PATH, `${KEY}\n`);
  r.dirs.set(QDRANT_STORAGE, { mode: 0o750, owner: "qdrant:qdrant" });
  const actions = restoreQdrantActions(ctxFor(r), FILE, [], TS, { intervalMs: 1, timeoutMs: 5 });
  await assertRejects(
    () => actions[2].run(),
    Error,
    "it lists no collections, want none; see journalctl -u n8nctl-qdrant-restore",
  );
  assert(!r.fetchLog.some((f) => f.url.endsWith("/collections")), "never asked before ready");
});

test("a qdrant that does not get ready after the restore fails the start", async () => {
  const r = new FakeRunner().on(/^systemctl /);
  const actions = restoreQdrantActions(ctxFor(r), FILE, ["docs"], TS, {
    intervalMs: 1,
    timeoutMs: 5,
  });
  await assertRejects(
    () => actions[3].run(),
    Error,
    "qdrant did not become ready after the restore; see journalctl -u qdrant",
  );
  assertEquals(lines(r), ["systemctl start qdrant"]);
});

test("a storage folder that cannot be put back is left aside and said so", async () => {
  const r = new NoMkdirRunner().on(/^systemctl /);
  r.dirs.set(QDRANT_STORAGE, { mode: 0o750, owner: "qdrant:qdrant" });
  const rename = r.rename.bind(r);
  r.rename = (from, to) =>
    to === QDRANT_STORAGE ? Promise.reject(new Error("rename refused")) : rename(from, to);
  const keep = restoreQdrantActions(ctxFor(r), FILE, ["docs"], TS, { intervalMs: 1 })[1];
  await assertRejects(
    () => keep.run(),
    Error,
    `no space left on device; then could not put ${QDRANT_STORAGE} back (rename refused): it is ` +
      `kept as ${QDRANT_STORAGE}.pre-restore-${TS}`,
  );
  assertEquals(keep.leftChanged, true);
});
