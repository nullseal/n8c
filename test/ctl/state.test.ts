import { test } from "node:test";
import { assertEquals, assertRejects } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { openState, STATE_PATH } from "../../src/ctl/core/state.ts";

const T1 = new Date("2026-12-13T03:00:00Z");
const T2 = new Date("2026-12-14T03:00:00Z");

test("an absent state file means nothing is installed", async () => {
  const s = openState(new FakeRunner());
  assertEquals(await s.has("postgres"), false);
});

test("record writes a root-only state file and has() sees it", async () => {
  const r = new FakeRunner();
  const s = openState(r);
  await s.record("postgres", T1);
  assertEquals(await s.has("postgres"), true);
  assertEquals(await s.has("nginx"), false);
  assertEquals(JSON.parse(r.files.get(STATE_PATH)!), {
    components: { postgres: { installedAt: "2026-12-13T03:00:00.000Z" } },
  });
  assertEquals(r.fileOptions.get(STATE_PATH), { mode: 0o600, owner: "root:root" });
  assertEquals((await r.stat("/var/lib/n8nctl"))?.mode, 0o700);
});

test("an adoption is recorded, and goes with n8n and postgres when it is undone", async () => {
  const a = {
    startedAt: "2026-12-13T03:00:00.000Z",
    unit: "n8n-hand.service",
    enabled: true,
    files: [{ path: "/etc/systemd/system/n8n-hand.service", kept: "/b/unit", mode: 0o644, owner: "root:root" }],
    version: "2.49.9",
    packageDir: "/usr/lib/node_modules/n8n",
    port: 5678,
    userFolder: "/home/node",
    inPlace: false,
    oldHome: null,
    folders: [],
    envFiles: [],
    rights: [],
    oldOwner: null,
    packages: [],
    copy: "/b",
    checked: {},
    stage: "switch" as const,
    filesCopied: true,
    undoing: false,
  };
  const r = new FakeRunner();
  const s = openState(r);
  assertEquals([await s.adoption(), await s.adoptionUndoneAt()], [null, null]);
  await s.record("n8n", T1);
  await s.record("node", T1);
  await s.finishAdoption(a);
  assertEquals(await s.adoption(), a);
  await s.undoAdoption(T2);
  assertEquals([await s.adoption(), await s.adoptionUndoneAt()], [null, T2.toISOString()]);
  assertEquals([await s.has("n8n"), await s.has("node")], [false, true]);
  await s.finishAdoption(a);
  assertEquals(await s.adoptionUndoneAt(), null);
  for (const broken of [{ ...a, stage: "x" }, { ...a, files: [{}] }, { ...a, oldHome: 1 }, { ...a, envFiles: null }, { ...a, rights: 1 }, { ...a, packages: undefined }, { ...a, oldOwner: 1 }, [], null]) {
    r.files.set(STATE_PATH, JSON.stringify({ components: {}, adoption: broken }));
    await assertRejects(() => s.adoption(), Error, "has an unreadable adoption");
  }
});

test("forget takes one component out; one that is not recorded writes nothing", async () => {
  const r = new FakeRunner();
  const s = openState(r);
  await s.forget("backupTimer");
  assertEquals(r.files.has(STATE_PATH), false);
  await s.record("postgres", T1);
  await s.record("backupTimer", T1);
  await s.forget("backupTimer");
  assertEquals([await s.has("backupTimer"), await s.has("postgres")], [false, true]);
});

test("record keeps the first time and the other components", async () => {
  const r = new FakeRunner();
  const s = openState(r, "/tmp/state.json");
  await s.record("postgres", T1);
  await s.record("n8n", T2);
  await s.record("postgres", T2);
  assertEquals(JSON.parse(r.files.get("/tmp/state.json")!).components, {
    postgres: { installedAt: "2026-12-13T03:00:00.000Z" },
    n8n: { installedAt: "2026-12-14T03:00:00.000Z" },
  });
  const writes = r.files.size;
  assertEquals(writes, 1);
});

test("a damaged state file is an error that names the file", async () => {
  const r = new FakeRunner();
  r.files.set(STATE_PATH, "{not json");
  const err = await assertRejects(() => openState(r).has("n8n"));
  assertEquals((err as Error).message, `state file ${STATE_PATH} is not valid JSON`);
  r.files.set(STATE_PATH, '{"components": []}');
  await assertRejects(() => openState(r).has("n8n"), Error, "has no components object");
});

test("folders n8c created are recorded by path, next to the components", async () => {
  const r = new FakeRunner();
  const s = openState(r);
  assertEquals(await s.createdFolder("/var/backups/n8n"), false);
  await s.recordFolder("/var/backups/n8n", T1);
  await s.recordFolder("/var/backups/n8n", T2);
  await s.record("postgres", T1);
  assertEquals(await s.createdFolder("/var/backups/n8n"), true);
  assertEquals(await s.createdFolder("/var/backups"), false);
  assertEquals(await s.has("postgres"), true);
  assertEquals(JSON.parse(r.files.get(STATE_PATH)!), {
    components: { postgres: { installedAt: "2026-12-13T03:00:00.000Z" } },
    folders: { "/var/backups/n8n": { createdAt: "2026-12-13T03:00:00.000Z" } },
  });
  r.files.set(STATE_PATH, '{"components": {}, "folders": []}');
  await assertRejects(() => s.createdFolder("/x/y"), Error, "has no folders object");
});

test("the last upgrade is kept beside the components and replaced as a whole", async () => {
  const r = new FakeRunner();
  const s = openState(r);
  assertEquals(await s.lastUpgrade(), null);
  await s.record("n8n", T1);
  const first = {
    from: "2.49.9",
    to: "2.50.16",
    backup: "20261213T030000Z_2.49.9",
    startedAt: "2026-12-13T03:00:00.000Z",
    result: "running" as const,
  };
  await s.setLastUpgrade(first);
  assertEquals(await s.lastUpgrade(), first);
  await s.setLastUpgrade({ ...first, result: "complete", finishedAt: "2026-12-13T03:10:00.000Z" });
  assertEquals((await s.lastUpgrade())?.result, "complete");
  assertEquals(await s.has("n8n"), true);
  const file = JSON.parse(r.files.get(STATE_PATH)!);
  assertEquals(Object.keys(file), ["components", "lastUpgrade"]);
});

test("an unreadable lastUpgrade is an error, not a missing record", async () => {
  const r = new FakeRunner();
  r.files.set(STATE_PATH, JSON.stringify({ components: {}, lastUpgrade: { from: 1 } }));
  await assertRejects(() => openState(r).lastUpgrade(), Error, "unreadable lastUpgrade");
});

test("a lastUpgrade that is not an object, or is a list, is unreadable", async () => {
  for (const last of ["complete", null, [], 7]) {
    const r = new FakeRunner();
    r.files.set(STATE_PATH, JSON.stringify({ components: {}, lastUpgrade: last }));
    await assertRejects(() => openState(r).lastUpgrade(), Error, "unreadable lastUpgrade");
  }
});

test("a state file in the root folder is saved there", async () => {
  const r = new FakeRunner();
  const s = openState(r, "/state.json");
  await s.record("postgres", T1);
  assertEquals(await s.has("postgres"), true);
  assertEquals(JSON.parse(r.files.get("/state.json")!).components.postgres, {
    installedAt: T1.toISOString(),
  });
});
