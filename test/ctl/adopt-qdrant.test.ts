// `n8c ctl adopt` takes over a qdrant that was installed by hand.
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "./helpers/assert.ts";
import { adoptYaml, assertAdopted, byHand, ctl, noSecret } from "./helpers/adopt-host.ts";
import {
  assertOldQdrant,
  assertTaken,
  bothByHand,
  managedHost,
  NEW_STORAGE,
  NEW_UNIT_PATH,
  OLD_STORAGE,
  OLD_UNIT,
  OLD_UNIT_PATH,
  QCOPY,
  type QdrantAdoptHost,
  qdrantYaml,
  QKEY,
  QMARK,
} from "./helpers/adopt-qdrant-host.ts";
import { signalDuring } from "./helpers/upgrade-host.ts";
import { DEFAULT_CONFIG_PATH } from "../../src/ctl/core/config.ts";
import { OPERATOR_SECRETS_PATH } from "../../src/ctl/core/secrets.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";

const STOP = `stop and disable ${OLD_UNIT}`;
const DATA = "/collections/docs/data";
const UNDONE = "adopt undone: the old qdrant runs again from vector-db.service";

/** No output, command line or record has qdrant's key. */
function noKey(h: QdrantAdoptHost, lines: string[]) {
  noSecret(h, lines);
  const kept = [...lines, ...h.calls.map((c) => c.line), h.files.get(STATE_PATH), h.files.get(QMARK), h.files.get(`${QCOPY}/adopt.json`)];
  assert(!kept.join("\n").includes(QKEY), "qdrant's key shows");
}

async function run(h: QdrantAdoptHost, argv: string[], code = 0, o: Parameters<typeof ctl>[2] = {}) {
  const res = await ctl(h, argv, o);
  assertEquals(res.code, code, res.lines.join("\n"));
  noKey(h, res.all);
  return res.lines.join("\n");
}

/** For a host whose state file is broken, which `noKey` cannot read. */
const run2 = async (h: QdrantAdoptHost, argv: string[]) => (await ctl(h, argv)).lines.join("\n");

// --- the take-over ---

test("the dry run on a managed host prints the plan for qdrant and changes nothing", async () => {
  const h = await managedHost();
  const plan = await run(h, ["adopt", "--dry-run"]);
  for (const s of [
    "found qdrant 1.18.1, run by the systemd unit vector-db.service, on port 6333 (HTTP) and 6334 (gRPC)",
    "found its data in /srv/vector-db/storage (12 MB): the collection docs",
    "API key: the one that its clients use now is carried into /etc/qdrant/api-key",
    "settings that qdrant has now and loses: none",
    "qdrant is down from the stop of vector-db.service until n8c ctl's has loaded the data",
    `would safety copy in ${QCOPY}: the unit's files`,
    `would ${STOP}`,
    "dry run: nothing changed",
  ]) assertStringIncludes(plan, s);
  assertEquals(h.changes, []);
  assert(!plan.includes("n8n-hand.service"), "n8n is not touched");
});

test("adopt takes qdrant over on a managed host, and the host is as install leaves one", async () => {
  const h = await managedHost();
  const unit = h.files.get(OLD_UNIT_PATH);
  h.lateWrite = "one point, and a late one"; // after the plan, until the very stop
  const out = await run(h, ["adopt"]);
  assertTaken(h, "one point, and a late one");
  assertAdopted(h);
  for (const s of [
    "adopt complete: qdrant 1.18.1 runs from n8c ctl's qdrant.service, with the data of vector-db.service",
    `safety copy: ${QCOPY}`,
    "the old unit file /etc/systemd/system/vector-db.service",
    "the old data in /srv/vector-db/storage",
    "to go back to the old qdrant: sudo n8c ctl adopt --undo",
  ]) assertStringIncludes(out, s);
  assertEquals(h.files.get(OLD_UNIT_PATH), unit);
  assertEquals(h.files.get(`${QCOPY}/unit${OLD_UNIT_PATH}`), unit);
  assertEquals(h.files.get(`${QCOPY}/qdrant.snapshot`), "one point, and a late one");
  assertEquals(h.files.get("/etc/qdrant/api-key"), `${QKEY}\n`);
  assertEquals(h.fileOptions.get("/etc/qdrant/api-key"), { mode: 0o640, owner: "root:qdrant" });
  assert(![...h.files.keys()].some((p) => p.startsWith("/run/") || /snapshots\/(full|n8c)/.test(p)), "nothing is left behind");

  assertStringIncludes(await run(h, ["install", "--dry-run"]), "dry run: 0 steps would run");
  h.now = new Date("2026-12-13T04:00:00Z");
  await run(h, ["backup"]);
  assertEquals(h.files.get("/var/backups/n8n/20261213T040000Z_2.49.9/qdrant.snapshot"), "one point, and a late one");
  assertStringIncludes(await run(h, ["status"]), "all checks passed");
  h.changes = [];
  assertStringIncludes(await run(h, ["adopt"]), "nothing to adopt: this host is already managed by n8c ctl");
  assertEquals(h.changes, []);
});

test("no client can reach the qdrant that loads the snapshot: what it wrote there could be lost", async () => {
  const h = await managedHost();
  const seen: string[] = [];
  const fetch = h.fetch.bind(h);
  h.fetch = (url, opts) => {
    if (h.transients.size > 0) seen.push(h.ask());
    return fetch(url, opts);
  };
  await run(h, ["adopt"]);
  assert(seen.length > 3, String(seen.length));
  assertEquals([...new Set(seen)], ["refused"]);
});

test("no client can reach the qdrant that the snapshot is taken from", async () => {
  const h = await managedHost();
  let at = "";
  const fetch = h.fetch.bind(h);
  h.fetch = (url, opts) => {
    if (opts?.method === "POST") at = `${url} ${h.ask()} ${h.units.get(OLD_UNIT)!.active}`;
    return fetch(url, opts);
  };
  await run(h, ["adopt"]);
  assert(!at.includes(":6333/"), at);
  assert(at.endsWith(" refused false"), at);
});

test("one run takes n8n and qdrant over; --undo takes back one at a time, the last one first", async () => {
  const h = await bothByHand();
  const plan = await run(h, ["adopt", "--dry-run"]);
  assertStringIncludes(plan, "found n8n 2.49.9");
  assertStringIncludes(plan, "found qdrant 1.18.1");
  assertStringIncludes(plan, "every other database and program on this host but qdrant");
  assertEquals(h.changes, []);
  const out = await run(h, ["adopt"]);
  assertAdopted(h);
  assertTaken(h);
  assertStringIncludes(out, "`sudo n8c ctl adopt --undo` goes back one take-over at a time: qdrant's first, n8n's when you run it again");
  assertStringIncludes(await run(h, ["install", "--dry-run"]), "dry run: 0 steps would run");

  const undo = await run(h, ["adopt", "--undo"]);
  assertStringIncludes(undo, UNDONE);
  assertStringIncludes(undo, "n8n stays with n8c ctl; to go back to the old n8n too, run `sudo n8c ctl adopt --undo` again");
  assertOldQdrant(h);
  assertEquals(h.running(), "ctl");
  assertStringIncludes(await run(h, ["adopt", "--undo"]), "adopt undone: the old n8n runs again");
  assertEquals(h.running(), "old");
  assertEquals(h.ask(), "one point");
});

test("a failure of qdrant's part leaves n8n taken over, and the next adopt takes qdrant alone", async () => {
  const h = await bothByHand();
  h.fails.add("load");
  const out = await run(h, ["adopt"], 1);
  assertAdopted(h);
  assertOldQdrant(h);
  assertStringIncludes(out, "n8n is taken over and stays so; only qdrant's part failed");
  h.fails.clear();
  h.now = new Date("2026-12-14T03:00:00Z");
  await run(h, ["adopt"]);
  assertTaken(h);
});

test("a problem with qdrant stops the run before n8n is touched", async () => {
  const h = await bothByHand({ yaml: qdrantYaml({ version: "1.17.1", sha256: "a".repeat(64) }) });
  const out = await run(h, ["adopt"], 1);
  assertStringIncludes(out, "ERROR preflight: qdrant 1.18.1 runs here, and qdrant.version in the config is 1.17.1");
  assertStringIncludes(out, "adopt stopped before changing anything");
  assertEquals(h.changes, []);
});

test("without the qdrant block adopt leaves a qdrant alone", async () => {
  const h = await bothByHand({ yaml: adoptYaml() });
  const out = await run(h, ["adopt"]);
  assertAdopted(h);
  assertEquals(h.units.get(OLD_UNIT), { active: true, enabled: true });
  assert(!out.includes("vector-db"));
  assertStringIncludes(await run(h, ["adopt"]), "nothing to adopt");
});

test("a managed host where no qdrant runs has nothing to adopt, and adopt says what the block is for", async () => {
  const h = await managedHost();
  h.units.get(OLD_UNIT)!.active = false;
  const out = await run(h, ["adopt"]);
  assertStringIncludes(out, "nothing to adopt");
  assertStringIncludes(out, "no qdrant runs here, so there is none to take over: start it and run adopt again, or run `sudo n8c ctl install` for a new one");
  assertEquals(h.changes, []);
});

// --- the API key ---

test("the key is found where qdrant gets it from, and proved on the running qdrant", async () => {
  const file = "/etc/vector-db/config.yaml";
  const cases: [string, (h: QdrantAdoptHost) => void][] = [
    ["its config file", (h) => h.files.set(file, `service:\n  api_key: ${QKEY}\n`)],
    ["a local config that the named one does not set", (h) => h.files.set("/srv/vector-db/config/local.yaml", `service: {api_key: "${QKEY}"}\n`)],
    ["a config without a named one", (h) => {
      h.oldArgs = "";
      h.files.set("/proc/77/cmdline", "/opt/vector-db/qdrant\0");
      h.unitProps.set("ExecStart", "{ path=/opt/vector-db/qdrant ; argv[]=/opt/vector-db/qdrant ; ignore_errors=no ; pid=77 }");
      h.files.set("/srv/vector-db/config/config.yaml", `service:\n  api_key: ${QKEY}\n`);
    }],
    ["the secrets file, when the config has an old one", (h) => {
      h.files.set(file, "service:\n  api_key: another\n");
      h.files.set(OPERATOR_SECRETS_PATH, `${h.files.get(OPERATOR_SECRETS_PATH)}qdrantApiKey: "${QKEY}"\n`);
    }],
  ];
  for (const [what, set] of cases) {
    const h = await managedHost();
    h.setQdrantEnviron({});
    set(h);
    await run(h, ["adopt"]);
    assertTaken(h, "one point", what);
  }
});

test("a key that cannot be found or carried is refused, and never shown", async () => {
  const lost = await managedHost();
  lost.setQdrantEnviron({});
  assertStringIncludes(
    await run(lost, ["adopt"], 1),
    "qdrant needs an API key, and adopt did not find the one that it takes; put it into /etc/n8c/secrets.yaml as qdrantApiKey",
  );
  const odd = await managedHost((h) => void (h.oldKey = `"${QKEY}\\`));
  assertStringIncludes(await run(odd, ["adopt"], 1), "with which it would not reach qdrant unchanged through /etc/qdrant/qdrant.env");
  assertEquals([...lost.changes, ...odd.changes], []);
});

test("a qdrant without a key gets one: a new one, or the one of the secrets file", async () => {
  const h = await managedHost((x) => void (x.oldKey = null));
  const out = await run(h, ["adopt"]);
  assertStringIncludes(out, "WARN qdrant has no API key now, and n8c ctl's always has one: every client must send it from then on");
  const made = h.files.get("/etc/qdrant/api-key")!.trim();
  assertEquals(made.length, 64);
  assert(!out.includes(made));
  assertTaken(h, "one point", "", made);
  const own = await managedHost((x) => void (x.oldKey = null));
  own.files.set(OPERATOR_SECRETS_PATH, `${own.files.get(OPERATOR_SECRETS_PATH)}qdrantApiKey: "${QKEY}"\n`);
  await run(own, ["adopt"]);
  assertTaken(own);
});

test("the plan names the settings that qdrant loses, without their values", async () => {
  const h = await managedHost();
  h.setQdrantEnviron({ QDRANT__SERVICE__API_KEY: QKEY, QDRANT__SERVICE__MAX_REQUEST_SIZE_MB: "987654" });
  h.files.set("/etc/vector-db/config.yaml", "log_level: WARN\nservice:\n  static_content_dir: /x\nstorage:\n  optimizers:\n    default_segment_number: 2\n  node_type: Normal\n");
  const plan = await run(h, ["adopt", "--dry-run"]);
  assertStringIncludes(plan, "settings that qdrant has now and loses: service.max_request_size_mb, service.static_content_dir, storage.node_type, storage.optimizers.default_segment_number");
  assert(!plan.includes("987654"));
});

// --- refusals ---

const config = (text: string) => (h: QdrantAdoptHost) => void h.files.set("/etc/vector-db/config.yaml", text);
const unit = (k: string, v: string) => (h: QdrantAdoptHost) => void h.unitProps.set(k, v);
const yaml = (over: Record<string, unknown>) => (h: QdrantAdoptHost) => void h.files.set(DEFAULT_CONFIG_PATH, qdrantYaml(over));

const REFUSALS: [string, (h: QdrantAdoptHost) => void, string][] = [
  ["a container", (h) => void (h.pidNamespace = "pid:[1]"), "qdrant (pid 77) runs in a container"],
  ["no unit", (h) => h.files.set("/proc/77/cgroup", "0::/user.slice/session-1.scope\n"), "qdrant (pid 77) is not run by a systemd unit"],
  ["a user's systemd", (h) => h.files.set("/proc/77/cgroup", "0::/user.slice/user-1000.slice/user@1000.service/app.slice/vector-db.service\n"), "of a user's own systemd"],
  ["an odd unit name", (h) => h.files.set("/proc/77/cgroup", "0::/system.slice/vector\\x2ddb.service\n"), "a unit name with other characters"],
  ["a unit without a file", unit("FragmentPath", ""), "is not a unit with a file on this host"],
  ["n8c's own unit name", (h) => {
    h.files.set("/proc/77/cgroup", "0::/system.slice/qdrant.service\n");
    h.files.set(NEW_UNIT_PATH, "[Service]\n");
  }, "qdrant is run by qdrant.service, which is the name of n8c ctl's own unit; rename yours"],
  ["a unit that systemd made", unit("FragmentPath", "/run/systemd/transient/vector-db.service"), "which systemd made itself and deletes"],
  ["a timer that starts it", unit("TriggeredBy", "kick.timer"), "kick.timer would start vector-db.service again after adopt disabled it, and two qdrant would want the same ports"],
  ["a unit that restore could not run", unit("DynamicUser", "yes"), "vector-db.service cannot be taken over: it has DynamicUser="],
  ["settings in the unit", unit("Environment", "A=b"), "vector-db.service cannot be taken over: it sets Environment="],
  ["a missing settings file", (h) => h.files.delete("/etc/vector-db/env"), "/etc/vector-db/env, from which vector-db.service reads qdrant's settings, is gone"],
  ["a program replaced since the start", unit("exe", "/opt/vector-db/qdrant (deleted)"), "was replaced since it started"],
  ["a cluster", config("cluster:\n  enabled: true\n"), "qdrant runs as a cluster (cluster.enabled)"],
  ["TLS", config("service:\n  enable_tls: true\n"), "service.enable_tls"],
  ["JWT", config("service:\n  jwt_rbac: true\n"), "service.jwt_rbac"],
  ["a read-only key", config("service:\n  read_only_api_key: SECRETREAD\n"), "service.read_only_api_key"],
  ["snapshots in S3", config("storage:\n  snapshots_config:\n    snapshots_storage: s3\n"), "keeps its snapshots in S3"],
  ["a config that is no YAML", config("a: [SECRETREAD\n"), "/etc/vector-db/config.yaml, qdrant's config, could not be read as YAML"],
  ["a config that is gone", (h) => h.files.delete("/etc/vector-db/config.yaml"), "/etc/vector-db/config.yaml, qdrant's config, is gone"],
  ["a TOML config", (h) => h.files.set("/srv/vector-db/config/local.toml", "x"), "/srv/vector-db/config/local.toml, a config that qdrant reads and adopt does not"],
  ["a config that is a folder", (h) => {
    h.files.delete("/etc/vector-db/config.yaml");
    h.dirs.set("/etc/vector-db/config.yaml", {});
  }, "/etc/vector-db/config.yaml, qdrant's config, could not be read (directory)"],
  ["an option that changes the data", (h) => {
    h.oldArgs = "--config-path=/etc/vector-db/config.yaml --disable-telemetry --force-snapshot";
    h.files.set("/proc/77/cmdline", `/opt/vector-db/qdrant\0${h.oldArgs.replaceAll(" ", "\0")}\0`);
  }, "ExecStart= of vector-db.service has more than --config-path after the program (--force-snapshot)"],
  ["no port", (h) => void (h.oldPorts = [0, 0]), "qdrant (pid 77) listens on no port that adopt can see"],
  ["a gRPC port of somebody else", (h) => {
    h.oldPorts = [6333, 0];
    h.otherListeners = 'LISTEN 0 1 127.0.0.1:6334 0.0.0.0:* users:(("x",pid=9,fd=1))\n';
  }, "port 6334 (qdrant.grpcPort) is in use by another program"],
  ["an answer that is not qdrant's", (h) => h.answers.set("/", { status: 200, body: "<html>" }), "could not read the version of the running qdrant"],
  ["an API that fails", (h) => h.answers.set("/collections", { status: 500, body: "" }), "qdrant gives HTTP 500 to GET /collections"],
  ["a broken secrets file", (h) => h.files.set(OPERATOR_SECRETS_PATH, "qdrantApiKey: 1\n"), "qdrantApiKey must be a string in quotes"],
  ["the old files in n8c's place", (h) => {
    h.files.set("/etc/qdrant/config.yaml", "service:\n  host: 127.0.0.1\n");
    h.oldArgs = "--config-path /etc/qdrant/config.yaml";
    h.files.set("/proc/77/cmdline", "/opt/vector-db/qdrant\0--config-path\0/etc/qdrant/config.yaml\0");
  }, "vector-db.service uses it: move the old qdrant's files to another place"],
  ["a small disk for the snapshot", (h) => void (h.ownDisk = "/srv/vector-db/snapshots"), "not enough free disk on /srv for adopt"],
  ["no environment", (h) => h.files.set("/proc/77/environ", ""), "the environment of qdrant (pid 77) could not be read"],
  ["another HTTP port", yaml({ httpPort: 7333 }), "qdrant listens on port 6333, 6334, and qdrant.httpPort in the config is 7333"],
  ["another gRPC port", yaml({ grpcPort: 7334 }), "qdrant's gRPC port is 6334, and qdrant.grpcPort in the config is 7334"],
  ["every address", (h) => void (h.oldAddress = "0.0.0.0"), "qdrant listens on 0.0.0.0, and n8c ctl's listens on 127.0.0.1 only"],
  ["a newer qdrant", (h) => void (h.oldVersion = "1.19.0"), "qdrant 1.19.0 runs here, and qdrant.version in the config is 1.18.1; a snapshot does not load into an older qdrant"],
  ["a qdrant two minor versions back", (h) => void (h.oldVersion = "1.16.3"), "a snapshot loads only into the same or the next minor version"],
  ["another major version", (h) => void (h.oldVersion = "0.11.0"), "a snapshot loads only into the same or the next minor version"],
  ["a version that is none", (h) => void (h.oldVersion = "dev"), "could not read the version of the running qdrant"],
  ["a wrong digest", yaml({ sha256: "a".repeat(64) }), "qdrant.sha256 in the config is not the digest of qdrant 1.18.1 for this host"],
  ["n8c's folder in use", (h) => h.files.set("/etc/qdrant/config.yaml", "x"), "/etc/qdrant is there already, where n8c ctl puts its own qdrant"],
  ["n8c's data folder in use", (h) => h.files.set("/var/lib/qdrant/x", "x"), "/var/lib/qdrant is there already"],
  ["n8c's binary in use", (h) => h.files.set("/usr/local/bin/qdrant", "x"), "/usr/local/bin/qdrant is there already"],
  ["n8c's unit in use", (h) => h.files.set(NEW_UNIT_PATH, "x"), "/etc/systemd/system/qdrant.service is there already"],
  ["data elsewhere", (h) => h.files.delete(OLD_STORAGE + DATA), "/srv/vector-db/storage has no folder collections in it"],
  ["no snapshots folder", (h) => void h.dirs.delete("/srv/vector-db/snapshots"), "/srv/vector-db/snapshots, where qdrant writes its snapshots, is not a folder"],
  ["a small disk", (h) => void (h.freeKb = 300_000), "not enough free disk on / for adopt"],
];

test("what cannot be taken over is refused before any change", async () => {
  for (const [what, set, message] of REFUSALS) {
    const h = await managedHost();
    set(h);
    const out = await run(h, ["adopt"], 1);
    assertStringIncludes(out, message, `${what}:\n${out}`);
    assertStringIncludes(out, "ERROR adopt stopped before changing anything");
    assert(!out.includes("SECRETREAD"), what);
    assertEquals(h.changes, [], what);
  }
});

// --- going back ---

test("--undo brings the old qdrant back, and says where the data since then is", async () => {
  const h = await managedHost();
  await run(h, ["adopt"]);
  h.store("stored under n8c");
  assertStringIncludes(await run(h, ["adopt", "--undo", "--dry-run"]), "would start the old vector-db.service");
  assertTaken(h, "stored under n8c");
  const out = await run(h, ["adopt", "--undo"]);
  assertOldQdrant(h);
  assertEquals(h.files.get(NEW_STORAGE + DATA), "stored under n8c");
  for (const s of [
    UNDONE,
    "what qdrant stored since the take-over is not in the old one; it is in /var/lib/qdrant/storage",
    "take the qdrant block out of the config",
    "    unit: vector-db.service",
    "    storagePath: /srv/vector-db/storage",
    `rm -rf ${QCOPY}`,
  ]) assertStringIncludes(out, s);
  assertStringIncludes(await run(h, ["install"], 1), "n8c did not install qdrant");

  // Again: what n8c's qdrant had stored is kept aside, and the old one's data is loaded.
  h.store("stored in the old one");
  h.now = new Date("2026-12-14T03:00:00Z");
  const again = await run(h, ["adopt"]);
  assertTaken(h, "stored in the old one");
  assertEquals(h.files.get(`${NEW_STORAGE}.before-adopt-20261214T030000Z${DATA}`), "stored under n8c");
  assertStringIncludes(again, `${NEW_STORAGE}.before-adopt-20261214T030000Z`);
});

test("--undo keeps a unit that did not start at boot from doing so", async () => {
  const h = await managedHost((x) => void x);
  h.units.get(OLD_UNIT)!.enabled = false;
  await run(h, ["adopt"]);
  assertTaken(h);
  await run(h, ["adopt", "--undo"]);
  assertEquals(h.units.get(OLD_UNIT), { active: true, enabled: false });
});

test("a failure at any point puts the old qdrant back by itself", async () => {
  const points: [string, (h: QdrantAdoptHost) => void][] = [
    ["the download", (h) => void (h.failing = /^tar -xzf/)],
    ["the mark", (h) => void (h.failing = /^write .*pending\/adopt-qdrant/)],
    ["the safety copy", (h) => void (h.failing = /^write .*adopt.json/)],
    ["the stop", (h) => void (h.failing = /^systemctl disable vector-db/)],
    ["the source", (h) => void h.fails.add("source")],
    ["the snapshot", (h) => void (h.failing = /^snapshot by/)],
    ["the copy of the snapshot", (h) => void (h.failing = /^cp /)],
    ["the load", (h) => void h.fails.add("load")],
    ["n8c's unit", (h) => void (h.failing = /^write .*qdrant.service/)],
    ["n8c's qdrant", (h) => void h.fails.add("ctl")],
    ["the state", (h) => void (h.failing = /^write .*state.json/)],
  ];
  for (const [what, set] of points) {
    const h = await managedHost();
    set(h);
    h.failTimes = 1;
    const out = await run(h, ["adopt"], 1);
    assertStringIncludes(out, "ERROR adopt failed at", what);
    assertOldQdrant(h, "one point", what);
    assertAdopted(h, what);
    // Nothing of the failure is in the way of the next run.
    h.fails.clear();
    h.now = new Date("2026-12-14T03:00:00Z");
    await run(h, ["adopt"]);
    assertTaken(h, "one point", what);
  }
});

test("a run that is killed anywhere can be finished, or taken back", async () => {
  const whole = await managedHost();
  await run(whole, ["adopt"]);
  const n = whole.changes.length;
  assert(n > 25, String(n));
  for (const then of [["adopt"], ["adopt", "--undo"]]) {
    for (let i = 1; i < n; i++) {
      const what = `${then.join(" ")} after change ${i}, ${whole.changes[i - 1]}`;
      const h = await managedHost();
      h.dieAt = i;
      await ctl(h, ["adopt"]);
      h.dieAt = Infinity;
      h.now = new Date("2026-12-14T03:00:00Z");
      const marked = h.files.has(QMARK);
      if (marked) {
        assertStringIncludes(await run(h, ["backup"], 1), "adopt", what);
        assertStringIncludes((await ctl(h, ["status"])).lines.join("\n"), "FAIL unfinished adopt", what);
      }
      const { lines } = await ctl(h, then);
      if (then.length === 1) assertTaken(h, "one point", `${what}\n${lines.join("\n")}`);
      else if (marked) assertOldQdrant(h, "one point", `${what}\n${lines.join("\n")}`);
      noKey(h, lines);
    }
  }
});

test("an undo that is killed anywhere can be finished, or n8c's qdrant kept with its data", async () => {
  const whole = await managedHost();
  await run(whole, ["adopt"]);
  whole.changes = [];
  await run(whole, ["adopt", "--undo"]);
  const n = whole.changes.length;
  assert(n > 10, String(n));
  for (const then of [["adopt"], ["adopt", "--undo"]]) {
    for (let i = 1; i < n; i++) {
      const what = `${then.join(" ")} after change ${i}, ${whole.changes[i - 1]}`;
      const h = await managedHost();
      await run(h, ["adopt"]);
      h.store("stored under n8c");
      h.changes = [];
      h.dieAt = i;
      await ctl(h, ["adopt", "--undo"]);
      h.dieAt = Infinity;
      if (!h.files.has(QMARK)) continue;
      const { lines } = await ctl(h, then);
      if (then.length === 1) assertTaken(h, "stored under n8c", `${what}\n${lines.join("\n")}`);
      else assertOldQdrant(h, "one point", `${what}\n${lines.join("\n")}`);
    }
  }
});

test("writes into the old qdrant that somebody started after a kill are carried by the next adopt", async () => {
  const h = await managedHost();
  h.failing = /^$/;
  const whole = await managedHost();
  await run(whole, ["adopt"]);
  // Killed once the data is loaded, right before n8c's unit is written.
  h.dieAt = whole.changes.findIndex((c) => c === `write ${NEW_UNIT_PATH}`);
  await ctl(h, ["adopt"]);
  h.dieAt = Infinity;
  h.units.get(OLD_UNIT)!.active = true;
  h.store("written by hand");
  await run(h, ["adopt"]);
  assertTaken(h, "written by hand");
});

test("an old qdrant that does not come up: --undo puts n8c's back with its data", async () => {
  const h = await managedHost();
  await run(h, ["adopt"]);
  h.store("stored under n8c");
  h.fails.add("old");
  const out = await run(h, ["adopt", "--undo"], 1);
  assertTaken(h, "stored under n8c");
  assertStringIncludes(out, "putting n8c ctl's qdrant back");
  assertStringIncludes(out, "ERROR adopt --undo failed; qdrant runs from n8c ctl's qdrant.service as before, and nothing was lost");
  // The start that adopt tried must not leave the old unit marked as failed.
  assert(h.calls.some((c) => c.cmd === "systemctl" && c.args.join(" ") === `reset-failed ${OLD_UNIT}`), "no reset-failed");
  assert(!h.failed.has(OLD_UNIT));
});

test("neither qdrant starts: the lines to run by hand are printed and the mark stays", async () => {
  const undo = await managedHost();
  await run(undo, ["adopt"]);
  undo.fails.add("old").add("ctl");
  const out = await run(undo, ["adopt", "--undo"], 1);
  assert(undo.files.has(QMARK));
  assertStringIncludes(out, "qdrant may be down");
  assert(byHand(out.split("\n")).includes("systemctl enable --now qdrant.service"), out);
  undo.fails.clear();
  await run(undo, ["adopt"]);
  assertTaken(undo);

  const fresh = await managedHost();
  fresh.fails.add("load").add("old");
  const lines = byHand((await run(fresh, ["adopt"], 1)).split("\n"));
  assert(lines.includes("systemctl enable --now vector-db.service"), lines.join("\n"));
  fresh.fails.clear();
  await run(fresh, ["adopt", "--undo"]);
  assertOldQdrant(fresh);
});

test("a qdrant that systemd starts again and again, or that never gets ready, counts as failed", async () => {
  const loops = await managedHost();
  await run(loops, ["adopt"]);
  loops.restartsForEver = true;
  loops.fails.add("old");
  assertStringIncludes(await run(loops, ["adopt", "--undo"], 1), "vector-db.service failed; see `journalctl -u vector-db.service`");
  assertTaken(loops);
  const slow = await managedHost();
  slow.answers.set("/readyz", { status: 503, body: "" });
  assertStringIncludes(await run(slow, ["adopt"], 1), "qdrant is not ready 900 s after the start of n8c-qdrant-source");
  assertOldQdrant(slow);
});

test("something else on the port after the stop fails the run", async () => {
  const h = await managedHost();
  h.otherListeners = 'LISTEN 0 1 192.0.2.7:6333 0.0.0.0:* users:(("proxy",pid=9,fd=1))\n';
  assertStringIncludes(await run(h, ["adopt"], 1), "vector-db.service is stopped, but something still listens on port 6333");
  assertOldQdrant(h);
});

test("adopt over a cut-off undo: its dry run, and what it needs to stay", async () => {
  const h = await managedHost();
  await run(h, ["adopt"]);
  h.fails.add("old").add("ctl");
  await run(h, ["adopt", "--undo"], 1);
  h.fails.clear();
  assertStringIncludes(await run(h, ["backup"], 1), "an `adopt --undo` of qdrant has not finished; run `sudo n8c ctl adopt --undo` again to finish it, or `sudo n8c ctl adopt` to stay with n8c ctl's qdrant");
  h.changes = [];
  assertStringIncludes(await run(h, ["adopt", "--dry-run"]), "would start n8c ctl's qdrant.service and wait until it is ready");
  h.files.delete("/etc/qdrant/api-key");
  const unit = h.files.get(NEW_UNIT_PATH)!;
  h.files.delete(NEW_UNIT_PATH);
  h.files.set(DEFAULT_CONFIG_PATH, adoptYaml());
  const out = await run(h, ["adopt"], 1);
  assertStringIncludes(out, "/etc/qdrant/api-key is missing, which n8c ctl's qdrant needs");
  assertStringIncludes(out, "n8c ctl's unit file is gone; put the block back");
  assertEquals(h.changes, []);
  // Without the block, as long as the unit is there.
  h.files.set("/etc/qdrant/api-key", `${QKEY}\n`);
  h.files.set(NEW_UNIT_PATH, unit);
  await run(h, ["adopt"]);
  assertTaken(h);
});

test("a cut-off run before the stop cannot go on without a running qdrant", async () => {
  const h = await managedHost();
  const whole = await managedHost();
  await run(whole, ["adopt"]);
  h.dieAt = whole.changes.findIndex((c) => c.startsWith("tar "));
  await ctl(h, ["adopt"]);
  h.dieAt = Infinity;
  h.units.get(OLD_UNIT)!.active = false;
  assertStringIncludes(await run(h, ["adopt"], 1), "an adopt of qdrant has begun, but no qdrant runs here");
});

test("a qdrant that ends while n8n is taken over is not taken over", async () => {
  const h = await bothByHand();
  h.adoptedN8n = () => void (h.units.get(OLD_UNIT)!.active = false);
  assertStringIncludes(await run(h, ["adopt"], 1), "qdrant no longer runs, so it was not taken over");
  assertAdopted(h);
});

test("a state file that cannot be read stops adopt", async () => {
  const h = await managedHost();
  h.files.set(STATE_PATH, "{");
  assertStringIncludes(await run2(h, ["adopt"]), "cannot check what n8c installed");
});

test("--undo refuses when the old qdrant could not run, and stops nothing", async () => {
  for (const path of [OLD_UNIT_PATH, "/opt/vector-db/qdrant", OLD_STORAGE + DATA, "/etc/vector-db/env", "/etc/vector-db/config.yaml"]) {
    const h = await managedHost();
    await run(h, ["adopt"]);
    h.files.delete(path);
    h.changes = [];
    const out = await run(h, ["adopt", "--undo"], 1);
    assertStringIncludes(out, "is missing, which the old qdrant needs", path);
    assertEquals(h.changes, [], path);
  }
});

test("a way back that cannot be recorded does not begin", async () => {
  const h = await managedHost();
  await run(h, ["adopt"]);
  h.failing = /^write .*pending\/adopt-qdrant/;
  assertStringIncludes(await run(h, ["adopt", "--undo"], 1), "the undo could not be recorded in");
  assertTaken(h);
});

test("a way back that cannot be cleared keeps its mark, and the next --undo ends it", async () => {
  const h = await managedHost();
  await run(h, ["adopt"]);
  h.failing = /^systemctl enable vector-db/;
  h.failTimes = 1;
  const out = await run(h, ["adopt", "--undo"], 1);
  assertStringIncludes(out, 'ERROR not done: enable the old vector-db.service');
  assert(h.files.has(QMARK));
  await run(h, ["adopt", "--undo"]);
  assertOldQdrant(h);
});

test("Ctrl-C before the stop ends the run, and after it the run goes on", async () => {
  const before = await managedHost();
  const out = await run(before, ["adopt"], 1, { watch: signalDuring("mark the run as unfinished", "SIGINT") });
  assertStringIncludes(out, "stopped by SIGINT before this action");
  assertOldQdrant(before);
  const after = await managedHost();
  const held: string[] = [];
  await run(after, ["adopt"], 0, { watch: { ...signalDuring(STOP, "SIGINT"), hold: (what) => void held.push(what ?? "n8n") } });
  assertTaken(after);
  assertEquals(held, ["qdrant"]);
});

// --- found by a review ---

/** A managed host whose adopt was killed right before n8c's running qdrant went into the state file. */
async function cutBeforeTheEnd(): Promise<QdrantAdoptHost> {
  const whole = await managedHost();
  await run(whole, ["adopt"]);
  const h = await managedHost();
  h.dieAt = whole.changes.map((c) => c.endsWith("/state.json")).lastIndexOf(true);
  await ctl(h, ["adopt"]);
  h.dieAt = Infinity;
  h.now = new Date("2026-12-14T03:00:00Z");
  return h;
}

const SINCE = "what qdrant stored since the take-over is not in the old one; it is in /var/lib/qdrant/storage";

test("a way back names the writes that n8c's qdrant took before its take-over had finished", async () => {
  const h = await cutBeforeTheEnd();
  h.store("stored before the end");
  const undo = await run(h, ["adopt", "--undo"]);
  assertOldQdrant(h);
  assertStringIncludes(undo, SINCE);
  assertStringIncludes(undo, "  the data of n8c ctl's qdrant, with what it stored: rm -rf /var/lib/qdrant");
  // The same for the way back that a run takes by itself.
  const f = await managedHost();
  const finish = f.writeFile.bind(f);
  f.writeFile = (path, text, opts) =>
    path === STATE_PATH && text.includes('"qdrantAdoption"') ? Promise.reject(new Error("no space")) : finish(path, text, opts);
  const failed = await run(f, ["adopt"], 1);
  assertOldQdrant(f);
  assertStringIncludes(failed, SINCE);
  // One that never ran has stored nothing.
  const never = await managedHost();
  never.fails.add("load");
  assert(!(await run(never, ["adopt"], 1)).includes("since the take-over"));
});

test("a stopped qdrant is not passed over for a new, empty one", async () => {
  const h = await bothByHand();
  h.units.get(OLD_UNIT)!.active = false;
  assertStringIncludes(
    await run(h, ["adopt"], 1),
    "/etc/systemd/system/vector-db.service runs a qdrant that is stopped, and adopt takes over a running one; start it",
  );
  assertEquals(h.changes, []);
  // Without one at all, install's steps bring a new one, and the plan says so.
  const none = await bothByHand();
  none.units.delete(OLD_UNIT);
  none.files.delete(OLD_UNIT_PATH);
  assertStringIncludes(await run(none, ["adopt"]), "WARN no qdrant runs here, so the qdrant block has a new, empty one installed");
  assertEquals(none.units.get("qdrant.service"), { active: true, enabled: true });
});

test("nothing about qdrant keeps an n8n down that a cut-off adopt had stopped", async () => {
  const cut = async () => {
    const whole = await bothByHand();
    await run(whole, ["adopt"]);
    const h = await bothByHand();
    h.dieAt = whole.changes.findIndex((c) => c.startsWith("cp -a"));
    await ctl(h, ["adopt"]);
    h.dieAt = Infinity;
    assertEquals(h.running(), null);
    return h;
  };
  const gone = await cut();
  gone.units.get(OLD_UNIT)!.active = false;
  assertStringIncludes(await run(gone, ["adopt"], 1), "qdrant was not taken over: no qdrant runs here");
  assertAdopted(gone);
  assertEquals([gone.units.get("qdrant.service"), gone.state().components.qdrant], [undefined, undefined]);
  const other = await cut();
  other.oldAddress = "0.0.0.0";
  assertStringIncludes(await run(other, ["adopt"], 1), "qdrant was not taken over: qdrant listens on 0.0.0.0");
  assertAdopted(other);
  assertEquals(other.units.get(OLD_UNIT), { active: true, enabled: true });
});

test("--undo reaches n8n once the old qdrant was removed for good", async () => {
  const h = await bothByHand();
  await run(h, ["adopt"]);
  h.files.delete("/opt/vector-db/qdrant");
  assertStringIncludes(
    await run(h, ["adopt", "--undo"], 1),
    "to go back to the old n8n alone, remove the old qdrant's unit file /etc/systemd/system/vector-db.service and its data in /srv/vector-db/storage too",
  );
  h.files.delete(OLD_UNIT_PATH);
  h.files.delete(OLD_STORAGE + DATA);
  const out = await run(h, ["adopt", "--undo"]);
  assertStringIncludes(out, "the old qdrant was removed, so qdrant stays with n8c ctl");
  assertStringIncludes(out, "adopt undone: the old n8n runs again");
  assertEquals(h.running(), "old");
  assertEquals(h.units.get("qdrant.service"), { active: true, enabled: true });
});

test("the size of the data follows links, and a file that goes meanwhile is no failure", async () => {
  const h = await managedHost();
  h.duCode = 1;
  assertStringIncludes(await run(h, ["adopt", "--dry-run"]), "/srv/vector-db/storage (12 MB)");
  h.diskKb = NaN;
  assertStringIncludes(await run(h, ["adopt"], 1), "the size of /srv/vector-db/storage could not be read; run adopt again");
});

test("an error in qdrant's part of a run says that n8n is done", async () => {
  const h = await bothByHand();
  h.adoptedN8n = () => void (h.stat = (p) => p.startsWith("/srv/") ? Promise.reject(new Error("I/O error")) : Promise.resolve(null));
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 1);
  assertStringIncludes(lines.join("\n"), "ERROR qdrant's part failed: I/O error");
  assertStringIncludes(lines.join("\n"), "n8n is taken over and stays so");
});

test("a source that lacks a collection of the running qdrant fails the run", async () => {
  const h = await managedHost();
  const transient = h.run.bind(h);
  h.run = (cmd, args, opts) => {
    if (cmd === "systemd-run") h.collections = ["stale"];
    return transient(cmd, args, opts);
  };
  assertStringIncludes(await run(h, ["adopt"], 1), "the old qdrant lacks the collection docs, which it had while its unit ran");
  assertEquals(h.units.get(OLD_UNIT), { active: true, enabled: true });
});

test("the transient qdrants may open as many files as n8c's own", async () => {
  const h = await managedHost();
  await run(h, ["adopt"]);
  const lines = h.calls.map((c) => c.line).filter((l) => l.startsWith("systemd-run "));
  assertEquals(lines.length, 2);
  for (const l of lines) assertStringIncludes(l, "--property=LimitNOFILE=65535");
});

test("a program that an undone adopt left in another version is named before any change", async () => {
  const h = await bothByHand();
  await run(h, ["adopt"]);
  await run(h, ["adopt", "--undo"]);
  await run(h, ["adopt", "--undo"]);
  h.files.set(DEFAULT_CONFIG_PATH, qdrantYaml({ version: "1.18.2" }));
  h.changes = [];
  assertStringIncludes(await run(h, ["adopt"], 1), "/usr/local/bin/qdrant is qdrant 1.18.1, left from an adopt that was undone; remove it");
  assertEquals(h.changes, []);
});

test("an undo that stopped before the old qdrant ran costs nothing that n8c's stored", async () => {
  const h = await cutBeforeTheEnd();
  h.store("stored under n8c");
  h.changes = [];
  h.dieAt = 5; // the mark of the way back is written
  await ctl(h, ["adopt", "--undo"]);
  h.dieAt = Infinity;
  assert(JSON.parse(h.files.get(QMARK)!).undoing);
  await run(h, ["adopt"]);
  assertTaken(h, "stored under n8c");
});

test("an undo that fails finds n8c's qdrant on the port that it has since", async () => {
  const h = await managedHost();
  await run(h, ["adopt"]);
  h.files.set(DEFAULT_CONFIG_PATH, qdrantYaml({ httpPort: 7333 }));
  await run(h, ["install"]);
  assertEquals(h.ask(7333), "one point");
  h.fails.add("old");
  assertStringIncludes(await run(h, ["adopt", "--undo"], 1), "nothing was lost");
  assertEquals(h.ask(7333), "one point");
});

test("Ctrl-C before qdrant is stopped ends a run that has done n8n", async () => {
  const h = await bothByHand();
  let held = false;
  let stop: string | null = null;
  const watch = {
    starting: (name: string) => void (name.startsWith("safety copy in /var/backups/n8n/adopt-qdrant") && !held && (stop = "SIGINT")),
    stopRequested: () => stop,
    hold: () => void (held = true),
    release: () => void (held = false),
  };
  assertStringIncludes(await run(h, ["adopt"], 1, { watch }), "stopped by SIGINT before this action");
  assertAdopted(h);
  assertOldQdrant(h);
});

test("the loaded data is on disk before the mark says so", async () => {
  const h = await managedHost();
  await run(h, ["adopt"]);
  assert(h.changes.includes("sync -f /var/lib/qdrant/storage"));
});

// --- records and the other commands ---

test("a config that is changed over an unfinished run is refused", async () => {
  const cut = async () => {
    const h = await managedHost();
    const whole = await managedHost();
    await run(whole, ["adopt"]);
    h.dieAt = whole.changes.findIndex((c) => c.startsWith("systemd-run"));
    await ctl(h, ["adopt"]);
    h.dieAt = Infinity;
    return h;
  };
  for (const [change, message] of [
    [qdrantYaml({ httpPort: 7333 }), "qdrant.httpPort was 6333 when the adopt began, and is 7333 now"],
    [adoptYaml(), "the config has no qdrant block any more"],
  ]) {
    const h = await cut();
    h.files.set(DEFAULT_CONFIG_PATH, change);
    assertStringIncludes(await run(h, ["adopt"], 1), message);
    await run(h, ["adopt", "--undo"]);
    assertOldQdrant(h);
  }
  const lost = await cut();
  lost.files.delete("/etc/qdrant/api-key");
  assertStringIncludes(await run(lost, ["adopt"], 1), "/etc/qdrant/api-key is missing, which the first run had written");
});

test("a record that cannot be read is named by every command", async () => {
  const h = await managedHost();
  for (const text of ["{", "{}"]) {
    h.files.set(QMARK, text);
    for (const argv of [["adopt"], ["adopt", "--undo"], ["backup"]]) {
      assertStringIncludes(await run(h, argv, 1), `an adopt of qdrant has not finished, and its record ${QMARK} cannot be read`);
    }
  }
  h.files.delete(QMARK);
  const state = h.state();
  h.files.set(STATE_PATH, JSON.stringify({ ...state, qdrantAdoption: { unit: 1 } }));
  assertStringIncludes(await run(h, ["adopt", "--undo"], 1), "has an unreadable qdrantAdoption");
});

test("backup.qdrant for a qdrant that was taken over is explained", async () => {
  const h = await managedHost();
  await run(h, ["adopt"]);
  const hand = { unit: OLD_UNIT, httpPort: 6333, storagePath: OLD_STORAGE, snapshotsPath: "/srv/vector-db/snapshots" };
  h.files.set(DEFAULT_CONFIG_PATH, adoptYaml((raw) => void (raw.backup.qdrant = hand)));
  assertStringIncludes(await run(h, ["backup"], 1), "n8c ctl adopt took the qdrant of vector-db.service over; put the qdrant block into the config in place of backup.qdrant");
  h.files.set(DEFAULT_CONFIG_PATH, qdrantYaml().replace("backup:\n", `backup:\n  qdrant: ${JSON.stringify(hand)}\n`));
  assertStringIncludes(await run(h, ["adopt"], 2), "to have adopt take that qdrant over, keep the qdrant block and delete backup.qdrant");
});

test("adopt clears what a run of 0.11.0 that was cut off left under the old names", async () => {
  const whole = await managedHost();
  await run(whole, ["adopt"]);
  const h = await managedHost();
  h.dieAt = whole.changes.findIndex((c) => c.startsWith("systemctl stop vector-db")) + 1;
  await ctl(h, ["adopt"]);
  h.dieAt = Infinity;
  h.files.set("/run/n8nctl-qdrant-ports.env", "x");
  h.files.set("/var/lib/qdrant/snapshots/n8nctl-adopt.snapshot", "x");
  h.calls = [];
  await run(h, ["adopt"]);
  assert(![...h.files.keys()].some((p) => p.includes("n8nctl")));
  for (const unit of ["n8nctl-qdrant-source", "n8nctl-qdrant-restore"]) {
    assert(h.calls.some((c) => c.line === `systemctl stop ${unit}`), unit);
  }
});

/** Moves n8c's folders to the names of 0.11.0, or back. */
function rename(h: QdrantAdoptHost, from: string, to: string): void {
  for (const map of [h.files, h.fileOptions, h.dirs] as Map<string, unknown>[]) {
    for (const [path, v] of [...map]) {
      const other = path.replace(new RegExp(`^(/etc|/var/lib|/var/log)/${from}(?=/|$)`), `$1/${to}`);
      if (other !== path) map.delete(path), map.set(other, v);
    }
  }
}

test("on a host with the old names adopt and its undo work there, and rename nothing", async () => {
  const h = await managedHost();
  rename(h, "n8c", "n8nctl");
  const out = await run(h, ["adopt"]) + await run(h, ["backup"]) + await run(h, ["adopt", "--undo"]);
  assert(!/\/(etc|lib|log)\/n8c\b/.test(out), out);
  assert(![...h.files.keys(), ...h.dirs.keys()].some((p) => /^\/(etc|var\/lib|var\/log)\/n8c(\/|$)/.test(p)));
  rename(h, "n8nctl", "n8c");
  assertOldQdrant(h);
});
