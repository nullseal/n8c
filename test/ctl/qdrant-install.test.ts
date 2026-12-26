import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "./helpers/assert.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import { LoggingRunner } from "../../src/ctl/core/logging-runner.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import { runSteps } from "../../src/ctl/core/step.ts";
import {
  installedQdrantVersion,
  QDRANT_DEFAULT_VERSION,
  QDRANT_SHA256,
  qdrantAsset,
  qdrantChecks,
  qdrantInstallSteps,
} from "../../src/ctl/modules/qdrant.ts";
import {
  QDRANT_BIN,
  QDRANT_CONFIG_PATH,
  QDRANT_ENV_PATH,
  QDRANT_KEY_PATH,
  qdrantConfig,
  qdrantEnv,
  qdrantUnit,
} from "../../src/ctl/templates/qdrant.ts";
import { ctxFor, EXAMPLE_YAML, exampleConfig } from "./helpers/helpers.ts";
import {
  BASE,
  installedHost,
  lines,
  QdrantHost,
  step,
  stepsFor,
  SUM_AARCH64,
  SUM_X86_64,
  TARBALL,
  TMP,
  UNIT_PATH,
} from "./helpers/qdrant-host.ts";

const NAMES = [
  "qdrant binary 1.18.1",
  "qdrant user",
  "qdrant folders",
  "qdrant API key",
  "qdrant env file",
  "qdrant config",
  "qdrant unit",
  "qdrant service",
  "qdrant readiness",
];

test("qdrant steps come in order", () => {
  assertEquals(stepsFor(new QdrantHost()).map((s) => s.name), NAMES);
});

test("qdrant config template", () => {
  assertEquals(
    qdrantConfig({ httpPort: 6333, grpcPort: 6334 }),
    `# Written by n8c ctl install; local changes are overwritten.
# The API key is not in this file: systemd passes it to qdrant as
# QDRANT__SERVICE__API_KEY from /etc/qdrant/qdrant.env.
log_level: INFO

storage:
  storage_path: /var/lib/qdrant/storage
  snapshots_path: /var/lib/qdrant/snapshots

service:
  host: 127.0.0.1
  http_port: 6333
  grpc_port: 6334

telemetry_disabled: true
`,
  );
});

test("qdrant env template", () => {
  assertEquals(
    qdrantEnv("ab12"),
    `# Written by n8c ctl install from /etc/qdrant/api-key; read by systemd for qdrant.service.
QDRANT__SERVICE__API_KEY=ab12
`,
  );
});

test("qdrant unit template", () => {
  assertEquals(
    qdrantUnit(),
    `# Written by n8c ctl install; local changes are overwritten.
[Unit]
Description=Qdrant vector search engine
Documentation=https://qdrant.tech/documentation/
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=qdrant
Group=qdrant
WorkingDirectory=/var/lib/qdrant
EnvironmentFile=/etc/qdrant/qdrant.env
ExecStart=/usr/local/bin/qdrant --config-path /etc/qdrant/config.yaml
Restart=on-failure
RestartSec=5
LimitNOFILE=65535
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=/var/lib/qdrant

[Install]
WantedBy=multi-user.target
`,
  );
});

test("binary: needed when missing, done at the configured one, another version refused", async () => {
  const r = new QdrantHost();
  const s = step(stepsFor(r), "qdrant binary 1.18.1");
  assertEquals((await s.check()).state, "needed");
  r.version = "1.17.0";
  await assertRejects(
    () => s.check(),
    Error,
    "qdrant 1.17.0 is installed but the config says 1.18.1; qdrant upgrades are not " +
      "supported by this version of n8c",
  );
  r.version = "1.18.1";
  assertEquals(await s.check(), { state: "done" });
  // check changes nothing.
  assertEquals(lines(r), Array(3).fill(`${QDRANT_BIN} --version`));
});

test("binary: apply refuses another installed version and changes nothing", async () => {
  const r = await installedHost();
  r.version = "1.19.0";
  await assertRejects(
    () => step(stepsFor(r), "qdrant binary 1.18.1").apply(),
    Error,
    "qdrant upgrades are not supported by this version of n8c",
  );
  assertEquals(lines(r), [`${QDRANT_BIN} --version`]);
  assertEquals(r.version, "1.19.0");
  assert(r.active);
});

test("binary: downloads, verifies, extracts, then installs root 755 and records qdrant", async () => {
  const r = new QdrantHost();
  const ctx = ctxFor(r);
  ctx.cfg.qdrant!.sha256 = SUM_AARCH64;
  await step(qdrantInstallSteps(ctx), "qdrant binary 1.18.1").apply();
  assertEquals(lines(r), [
    `${QDRANT_BIN} --version`,
    "uname -m",
    "curl --version",
    "mktemp -d /tmp/n8c-qdrant.XXXXXX",
    `curl -fsSL --proto =https --tlsv1.2 --retry 3 -o ${TARBALL} ${BASE}/qdrant-aarch64-unknown-linux-musl.tar.gz`,
    `sha256sum ${TARBALL}`,
    `tar -xzf ${TARBALL} -C ${TMP} --no-same-owner qdrant`,
    "systemctl show qdrant --property=LoadState,ActiveState,UnitFileState,NRestarts",
    `install -m 0755 -o root -g root ${TMP}/qdrant ${QDRANT_BIN}`,
  ]);
  assertEquals(r.version, "1.18.1");
  assertEquals(await r.exists(TMP), false, "temp folder removed");
  assertStringIncludes(r.files.get(STATE_PATH) ?? "", '"qdrant"');
});

test("binary: x86_64 downloads the gnu build", async () => {
  const r = new QdrantHost();
  r.arch = "x86_64";
  r.downloadedSum = SUM_X86_64;
  const ctx = ctxFor(r);
  ctx.cfg.qdrant!.sha256 = SUM_X86_64;
  await step(qdrantInstallSteps(ctx), "qdrant binary 1.18.1").apply();
  assert(lines(r).some((l) => l.endsWith(`${BASE}/qdrant-x86_64-unknown-linux-musl.tar.gz`)));
  assertEquals(r.version, "1.18.1");
});

test("binary: a running service is stopped only after download, check and extract", async () => {
  const r = await installedHost();
  // A binary that no longer runs (for example a half-written one) is replaced.
  r.version = null;
  assert(r.active);
  await step(stepsFor(r), "qdrant binary 1.18.1").apply();
  const l = lines(r);
  const at = (p: string) => l.findIndex((x) => x.startsWith(p));
  assert(at("curl -fsSL") < at("sha256sum") && at("sha256sum") < at("tar "));
  assert(at("tar ") < at("systemctl stop qdrant"), l.join("\n"));
  assert(at("systemctl stop qdrant") < at("install "));
  assertEquals(r.active, false);
});

test("binary: a stopped service is not stopped again", async () => {
  const r = new QdrantHost();
  await step(stepsFor(r), "qdrant binary 1.18.1").apply();
  assert(!lines(r).includes("systemctl stop qdrant"));
});

test("binary: checksum mismatch fails before extracting, removes the download, names the arch", async () => {
  const r = await installedHost();
  r.version = null;
  r.downloadedSum = "f".repeat(64);
  const err = await assertRejects(
    () => step(stepsFor(r), "qdrant binary 1.18.1").apply(),
    Error,
  );
  assertStringIncludes(err.message, "qdrant-aarch64-unknown-linux-musl.tar.gz");
  assertStringIncludes(err.message, "qdrant.sha256");
  assertStringIncludes(err.message, "aarch64");
  assertStringIncludes(err.message, "f".repeat(64));
  assertEquals(await r.exists(TARBALL), false);
  assertEquals(await r.exists(TMP), false);
  const l = lines(r);
  assert(!l.some((x) => x.startsWith("tar ") || x.startsWith("install ")), l.join("\n"));
  assert(!l.includes("systemctl stop qdrant"));
  assert(r.active, "service left running");
  assertEquals(r.version, null);
});

test("binary: a checksum mismatch on a fresh host records nothing", async () => {
  const r = new QdrantHost();
  r.downloadedSum = "f".repeat(64);
  const ctx = ctxFor(r);
  ctx.cfg.qdrant!.sha256 = SUM_AARCH64;
  const binary = qdrantInstallSteps(ctx)[0];
  await assertRejects(() => binary.apply(), Error, "qdrant.sha256");
  assertEquals(await ctx.state.has("qdrant"), false);
});

test("binary: an unsupported architecture fails clearly before downloading", async () => {
  const r = new QdrantHost();
  r.arch = "armv7l";
  const err = await assertRejects(() => step(stepsFor(r), "qdrant binary 1.18.1").apply(), Error);
  assertStringIncludes(err.message, "armv7l");
  assertStringIncludes(err.message, "x86_64");
  assertStringIncludes(err.message, "aarch64");
  assertEquals(lines(r), [`${QDRANT_BIN} --version`, "uname -m"]);
});

test("binary: a failed download removes the temp folder", async () => {
  const r = new QdrantHost();
  const orig = r.run.bind(r);
  r.run = (cmd, args, opts) => {
    if (cmd === "curl" && args[0] === "-fsSL") {
      r.calls.push({ cmd, args, opts: opts ?? {}, line: [cmd, ...args].join(" ") });
      r.files.set(TARBALL, "partial");
      return Promise.resolve({ code: 22, stdout: "", stderr: "curl: (22) 404 Not Found" });
    }
    return orig(cmd, args, opts);
  };
  const err = await assertRejects(() => step(stepsFor(r), "qdrant binary 1.18.1").apply(), Error);
  assertStringIncludes(err.message, "404");
  assertEquals(await r.exists(TMP), false);
});

test("binary: installs curl first when it is missing", async () => {
  const r = new QdrantHost();
  const orig = r.run.bind(r);
  let haveCurl = false;
  r.run = (cmd, args, opts) => {
    const line = [cmd, ...args].join(" ");
    if (line === "curl --version" && !haveCurl) {
      r.calls.push({ cmd, args, opts: opts ?? {}, line });
      return Promise.resolve({ code: 127, stdout: "", stderr: "curl: command not found" });
    }
    if (cmd === "apt-get") {
      r.calls.push({ cmd, args, opts: opts ?? {}, line });
      if (args.includes("install")) haveCurl = true;
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }
    return orig(cmd, args, opts);
  };
  await step(stepsFor(r), "qdrant binary 1.18.1").apply();
  const l = lines(r);
  assert(l.some((x) => x.startsWith("apt-get") && x.includes("install") && x.includes("curl")));
  assertEquals(r.version, "1.18.1");
});

test("user: needed until user and group exist", async () => {
  const r = new QdrantHost();
  const s = step(stepsFor(r), "qdrant user");
  assertEquals((await s.check()).state, "needed");
  await s.apply();
  assertEquals(await s.check(), { state: "done" });
  assertEquals(lines(r).filter((l) => /^(groupadd|useradd)/.test(l)), [
    "groupadd --system qdrant",
    "useradd --system --gid qdrant --home-dir /var/lib/qdrant --no-create-home --shell /usr/sbin/nologin qdrant",
  ]);
});

test("user: an existing group is reused", async () => {
  const r = new QdrantHost();
  r.groups.add("qdrant");
  await step(stepsFor(r), "qdrant user").apply();
  assert(!lines(r).some((l) => l.startsWith("groupadd")));
  assert(r.users.has("qdrant"));
});

test("folders: created with owners and modes; wrong mode is needed again", async () => {
  const r = new QdrantHost();
  const s = step(stepsFor(r), "qdrant folders");
  assertEquals((await s.check()).state, "needed");
  await s.apply();
  assertEquals(await s.check(), { state: "done" });
  assertEquals(r.dirs.get("/etc/qdrant"), { mode: 0o750, owner: "root:qdrant" });
  for (const d of ["/var/lib/qdrant", "/var/lib/qdrant/storage", "/var/lib/qdrant/snapshots"]) {
    assertEquals(r.dirs.get(d), { mode: 0o750, owner: "qdrant:qdrant" }, d);
  }
  r.dirs.set("/var/lib/qdrant/storage", { mode: 0o755, owner: "root:root" });
  const res = await s.check();
  assert(res.state === "needed" && res.reason.includes("/var/lib/qdrant/storage"));
});

test("folders: a link in qdrant's own folder is not followed, and a right one is left alone", async () => {
  const r = new QdrantHost();
  const made: [string, boolean | undefined][] = [];
  const mkdir = r.mkdir.bind(r);
  r.mkdir = (path, opts) => {
    made.push([path, opts?.noFollow]);
    return mkdir(path, opts);
  };
  const s = step(stepsFor(r), "qdrant folders");
  await s.apply();
  assertEquals(made, [
    ["/etc/qdrant", undefined],
    ["/var/lib/qdrant", undefined],
    ["/var/lib/qdrant/storage", true],
    ["/var/lib/qdrant/snapshots", true],
  ]);
  made.length = 0;
  r.dirs.set("/var/lib/qdrant/snapshots", { mode: 0o755, owner: "root:root" });
  await s.apply();
  assertEquals(made, [["/var/lib/qdrant/snapshots", true]]);
});

test("API key: generated once, root:qdrant 640, never overwritten", async () => {
  const r = new QdrantHost();
  r.dirs.set("/etc/qdrant", { mode: 0o750, owner: "root:qdrant" });
  const s = step(stepsFor(r), "qdrant API key");
  assertEquals((await s.check()).state, "needed");
  await s.apply();
  const key = r.files.get(QDRANT_KEY_PATH) ?? "";
  assert(/^[0-9a-f]{64}\n$/.test(key), "64 hex characters");
  assertEquals(r.fileOptions.get(QDRANT_KEY_PATH), { mode: 0o640, owner: "root:qdrant" });
  assertEquals(await s.check(), { state: "done" });
  await s.apply();
  assertEquals(r.files.get(QDRANT_KEY_PATH), key);
});

test("API key: an existing key is kept; only its owner and mode are fixed", async () => {
  const r = new QdrantHost();
  r.files.set(QDRANT_KEY_PATH, "operator-chosen\n");
  r.fileOptions.set(QDRANT_KEY_PATH, { mode: 0o644, owner: "root:root" });
  const s = step(stepsFor(r), "qdrant API key");
  assertEquals((await s.check()).state, "needed");
  await s.apply();
  assertEquals(r.files.get(QDRANT_KEY_PATH), "operator-chosen\n");
  assertEquals(lines(r), [
    `chown root:qdrant ${QDRANT_KEY_PATH}`,
    `chmod 640 ${QDRANT_KEY_PATH}`,
  ]);
});

test("API key: a lost key file comes back from the env file, never as a new key", async () => {
  const r = await installedHost();
  const key = r.files.get(QDRANT_KEY_PATH)!;
  const env = r.files.get(QDRANT_ENV_PATH);
  const starts = r.starts;
  await r.remove(QDRANT_KEY_PATH);
  const s = step(stepsFor(r), "qdrant API key");
  assertEquals(await s.check(), {
    state: "needed",
    reason: `put ${QDRANT_KEY_PATH} back from ${QDRANT_ENV_PATH}`,
  });
  const log = new MemoryLogger();
  await runSteps(stepsFor(r), { dryRun: false, log });
  assertEquals(r.files.get(QDRANT_KEY_PATH), key);
  assertEquals(r.fileOptions.get(QDRANT_KEY_PATH), { mode: 0o640, owner: "root:qdrant" });
  assertEquals(r.files.get(QDRANT_ENV_PATH), env);
  assertEquals(r.starts, starts, "qdrant keeps running");
  assert(!log.lines.join("\n").includes(key.trim()));
});

test("API key: an env file without a key gives no key back", async () => {
  for (const env of ["# no key here\n", "QDRANT__SERVICE__API_KEY=\n", "QDRANT__SERVICE__API_KEY= \n"]) {
    const r = new QdrantHost();
    r.files.set(QDRANT_ENV_PATH, env);
    await step(stepsFor(r), "qdrant API key").apply();
    assert(/^[0-9a-f]{64}\n$/.test(r.files.get(QDRANT_KEY_PATH)!), JSON.stringify(env));
  }
});

test("env file: needs the key; written root 600 with the key; rewritten when the key differs", async () => {
  const r = new QdrantHost();
  const s = step(stepsFor(r), "qdrant env file");
  const missing = await s.check();
  assert(missing.state === "needed" && missing.reason.includes(QDRANT_KEY_PATH));
  r.files.set(QDRANT_KEY_PATH, "k1\n");
  assertEquals((await s.check()).state, "needed");
  await s.apply();
  assertEquals(r.files.get(QDRANT_ENV_PATH), qdrantEnv("k1"));
  assertEquals(r.fileOptions.get(QDRANT_ENV_PATH), { mode: 0o600, owner: "root:root" });
  assertEquals(await s.check(), { state: "done" });
  r.files.set(QDRANT_KEY_PATH, "k2\n");
  const res = await s.check();
  assert(res.state === "needed" && !res.reason.includes("k2"));
  await s.apply();
  assertEquals(r.files.get(QDRANT_ENV_PATH), qdrantEnv("k2"));
});

test("env file: apply fails without the key file", async () => {
  const r = new QdrantHost();
  await assertRejects(() => step(stepsFor(r), "qdrant env file").apply(), Error, QDRANT_KEY_PATH);
});

test("config: written root:qdrant 640 from the configured ports", async () => {
  const r = new QdrantHost();
  const s = step(stepsFor(r), "qdrant config");
  assertEquals((await s.check()).state, "needed");
  await s.apply();
  assertEquals(r.files.get(QDRANT_CONFIG_PATH), qdrantConfig({ httpPort: 6333, grpcPort: 6334 }));
  assertEquals(r.fileOptions.get(QDRANT_CONFIG_PATH), { mode: 0o640, owner: "root:qdrant" });
  assertEquals(await s.check(), { state: "done" });
  r.files.set(QDRANT_CONFIG_PATH, "edited\n");
  assertEquals((await s.check()).state, "needed");
});

test("unit: written via writeUnit with daemon-reload", async () => {
  const r = new QdrantHost();
  const s = step(stepsFor(r), "qdrant unit");
  assertEquals((await s.check()).state, "needed");
  await s.apply();
  assertEquals(r.files.get(UNIT_PATH), qdrantUnit());
  assertEquals(lines(r), ["systemctl daemon-reload"]);
  assertEquals(await s.check(), { state: "done" });
});

test("unit: a current file systemd has not read yet is loaded", async () => {
  const r = await installedHost();
  const run = r.run.bind(r);
  let stale = true;
  r.run = async (cmd, args, opts) => {
    const res = await run(cmd, args, opts);
    if (args[0] === "daemon-reload") stale = false;
    return args[2] === "--property=NeedDaemonReload"
      ? { ...res, stdout: `NeedDaemonReload=${stale ? "yes" : "no"}\n` }
      : res;
  };
  const s = step(stepsFor(r), "qdrant unit");
  assertEquals(await s.check(), {
    state: "needed",
    reason: `systemd has not read the current ${UNIT_PATH}`,
  });
  await s.apply();
  assertEquals(await s.check(), { state: "done" });
});

test("full run on a fresh host: applies every step, then a second run applies nothing", async () => {
  const r = new QdrantHost();
  const first = await runSteps(stepsFor(r), { dryRun: false, log: new MemoryLogger() });
  assertEquals(first.map((x) => x.outcome), Array(NAMES.length).fill("applied"));
  assert(r.active && r.enabled);
  assert(lines(r).includes("systemctl enable --now qdrant"));
  assert(!lines(r).includes("systemctl restart qdrant"), "a fresh start needs no restart");
  r.calls = [];
  const second = await runSteps(stepsFor(r), { dryRun: false, log: new MemoryLogger() });
  assertEquals(second.map((x) => x.outcome), Array(NAMES.length).fill("skipped"));
  assert(
    !lines(r).some((l) =>
      /^(curl|install|useradd|groupadd|systemctl (stop|restart|enable))/.test(l)
    ),
  );
});

test("dry run on a fresh host changes nothing and every step would apply", async () => {
  const r = new QdrantHost();
  const reports = await runSteps(stepsFor(r), { dryRun: true, log: new MemoryLogger() });
  assertEquals(reports.map((x) => x.outcome), Array(NAMES.length).fill("would-apply"));
  assertEquals(r.files.size, 0);
  assertEquals(r.dirs.size, 0);
  assert(
    lines(r).every((l) => /^(\/usr\/local\/bin\/qdrant --version|getent |systemctl show )/.test(l)),
  );
});

test("a changed config or unit restarts the running service", async () => {
  const r = await installedHost();
  const ctx = ctxFor(r);
  ctx.cfg.qdrant!.sha256 = SUM_AARCH64;
  ctx.cfg.qdrant!.httpPort = 7333;
  const reports = await runSteps(
    qdrantInstallSteps(ctx, { readyTimeoutMs: 30, readyIntervalMs: 5 }),
    {
      dryRun: false,
      log: new MemoryLogger(),
    },
  );
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => x.name), [
    "qdrant config",
    "qdrant service",
    "qdrant readiness",
  ]);
  assert(lines(r).includes("systemctl restart qdrant"));
  assert(r.fetches.some((f) => f.url === "http://127.0.0.1:7333/readyz"));

  r.calls = [];
  r.files.set(UNIT_PATH, "# edited\n");
  await runSteps(stepsFor(r), { dryRun: false, log: new MemoryLogger() });
  assert(lines(r).includes("systemctl restart qdrant"));
});

test("a stopped but installed service is started, not restarted", async () => {
  const r = await installedHost();
  r.active = false;
  const reports = await runSteps(stepsFor(r), { dryRun: false, log: new MemoryLogger() });
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => x.name), [
    "qdrant service",
    "qdrant readiness",
  ]);
  assert(lines(r).includes("systemctl enable --now qdrant"));
  assert(!lines(r).includes("systemctl restart qdrant"));
});

test("a broken binary is replaced, and the service started again", async () => {
  const r = await installedHost();
  r.version = null;
  const reports = await runSteps(stepsFor(r), { dryRun: false, log: new MemoryLogger() });
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => x.name), [
    "qdrant binary 1.18.1",
    "qdrant service",
    "qdrant readiness",
  ]);
  assert(r.active);
});

test("readiness: probes /readyz, then checks the key is refused without and accepted with it", async () => {
  const r = await installedHost();
  const s = step(stepsFor(r), "qdrant readiness");
  assertEquals(await s.check(), { state: "done" });
  await s.apply();
  const key = (r.files.get(QDRANT_KEY_PATH) ?? "").trim();
  assertEquals(r.fetches.map((f) => [f.url, f.headers["api-key"] === key]), [
    ["http://127.0.0.1:6333/readyz", false],
    ["http://127.0.0.1:6333/collections", false],
    ["http://127.0.0.1:6333/collections", true],
    ["http://127.0.0.1:6333/readyz", false],
    ["http://127.0.0.1:6333/collections", false],
    ["http://127.0.0.1:6333/collections", true],
  ]);
  assertEquals(r.fetches[1].headers, {});
});

test("readiness: fails when qdrant never answers", async () => {
  const r = await installedHost();
  r.answers = false;
  const s = step(stepsFor(r), "qdrant readiness");
  assertEquals((await s.check()).state, "needed");
  await assertRejects(() => s.apply(), Error, "/readyz");
});

test("readiness: fails when qdrant answers without the API key", async () => {
  const r = await installedHost();
  r.enforcesKey = false;
  const s = step(stepsFor(r), "qdrant readiness");
  const res = await s.check();
  assert(res.state === "needed" && res.reason.includes("without the API key"));
  await assertRejects(() => s.apply(), Error, "without the API key");
});

test("readiness: fails when the key in the key file is refused", async () => {
  const r = await installedHost();
  r.files.set(QDRANT_KEY_PATH, "another\n");
  r.enforcesKey = true;
  // The fake compares with the key file, so make it refuse every key.
  const orig = r.fetch.bind(r);
  r.fetch = (url, opts) =>
    url.endsWith("/collections") ? Promise.resolve({ status: 401, body: "no" }) : orig(url, opts);
  const err = await assertRejects(() => step(stepsFor(r), "qdrant readiness").apply(), Error);
  assertStringIncludes(err.message, "refuses the API key");
  assert(!err.message.includes("another"));
});

test("the API key appears in no command line, env value, log line or file-log line", async () => {
  const fake = new QdrantHost();
  const sink: string[] = [];
  const logged = new LoggingRunner(fake, (l) => sink.push(l));
  const log = new MemoryLogger();
  const ctx = ctxFor(fake, log);
  ctx.runner = logged;
  ctx.cfg.qdrant!.sha256 = SUM_AARCH64;
  const run = () =>
    runSteps(qdrantInstallSteps(ctx, { readyTimeoutMs: 30, readyIntervalMs: 5 }), {
      dryRun: false,
      log,
    });
  await run();
  const keys = [(fake.files.get(QDRANT_KEY_PATH) ?? "").trim()];
  // Both files that hold the key lost: a new key is made, qdrant restarted and probed.
  fake.files.delete(QDRANT_KEY_PATH);
  fake.files.delete(QDRANT_ENV_PATH);
  await run();
  keys.push((fake.files.get(QDRANT_KEY_PATH) ?? "").trim());
  assert(lines(fake).includes("systemctl restart qdrant"));
  assert(sink.length > 0 && log.lines.length > 0);
  for (const key of keys) {
    assertEquals(key.length, 64);
    for (const c of fake.calls) {
      assert(!c.line.includes(key), c.line);
      assert(!Object.values(c.opts.env ?? {}).some((v) => v.includes(key)), c.line);
      assert(!(c.opts.stdin ?? "").includes(key), c.line);
    }
    for (const l of sink) assert(!l.includes(key), l);
    for (const l of log.lines) assert(!l.includes(key), l);
    assert(fake.fetches.every((f) => !f.url.includes(key)));
  }
});

test("there is no default key: two fresh hosts get different keys", async () => {
  const a = new QdrantHost();
  const b = new QdrantHost();
  for (const r of [a, b]) {
    r.dirs.set("/etc/qdrant", {});
    await step(stepsFor(r), "qdrant API key").apply();
  }
  assert(a.files.get(QDRANT_KEY_PATH) !== b.files.get(QDRANT_KEY_PATH));
});

test("a run that dies between a config change and the restart leaves the restart owed", async () => {
  const r = await installedHost();
  const ctx = ctxFor(r);
  ctx.cfg.qdrant!.sha256 = SUM_AARCH64;
  ctx.cfg.qdrant!.httpPort = 7333;
  const opts = { readyTimeoutMs: 30, readyIntervalMs: 5 };
  // The first run writes the new config, then dies before the service step.
  await step(qdrantInstallSteps(ctx, opts), "qdrant config").apply();
  assert(!lines(r).includes("systemctl restart qdrant"));

  // The next run finds the config current but still owes the restart.
  const steps = qdrantInstallSteps(ctx, opts);
  assertEquals(await step(steps, "qdrant config").check(), { state: "done" });
  assertEquals(await step(steps, "qdrant service").check(), {
    state: "needed",
    reason: "a restart is owed: its env file, config or unit changed",
  });
  const reports = await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => x.name), [
    "qdrant service",
    "qdrant readiness",
  ]);
  assert(lines(r).includes("systemctl restart qdrant"));

  // Once restarted, nothing is owed any more.
  r.calls = [];
  const again = await runSteps(qdrantInstallSteps(ctx, opts), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(again.filter((x) => x.outcome === "applied"), []);
});

test("discover's qdrant digests are the example config's", () => {
  const sums = QDRANT_SHA256[QDRANT_DEFAULT_VERSION];
  assertStringIncludes(EXAMPLE_YAML, `  version: ${QDRANT_DEFAULT_VERSION}\n`);
  assertStringIncludes(EXAMPLE_YAML, `  sha256: ${sums.x86_64}\n`);
  assertStringIncludes(EXAMPLE_YAML, `#   ${sums.aarch64}\n`);
});

test("binary: a qdrant whose --version names no version is refused as an unknown one", async () => {
  const r = new QdrantHost();
  r.version = "dev";
  const s = step(stepsFor(r), "qdrant binary 1.18.1");
  const why = "qdrant unknown is installed but the config says 1.18.1";
  await assertRejects(() => s.check(), Error, why);
  await assertRejects(() => s.apply(), Error, why);
  assert(!lines(r).some((l) => l.startsWith("curl ")));
});

test("binary: an odd mktemp path stops the install before the download", async () => {
  const r = new QdrantHost();
  const run = r.run.bind(r);
  r.run = (cmd, args, o) =>
    cmd === "mktemp"
      ? Promise.resolve({ code: 0, stdout: "/var/tmp/elsewhere\n", stderr: "" })
      : run(cmd, args, o);
  await assertRejects(
    () => step(stepsFor(r), "qdrant binary 1.18.1").apply(),
    Error,
    "mktemp gave an odd path: /var/tmp/elsewhere",
  );
  assert(!lines(r).some((l) => l.startsWith("curl -fsSL")));
});

test("user: a group without the user gets only the user", async () => {
  const r = new QdrantHost();
  r.groups.add("qdrant");
  const s = step(stepsFor(r), "qdrant user");
  assertEquals(await s.check(), { state: "needed", reason: "user qdrant is missing" });
  await s.apply();
  assertEquals(await s.check(), { state: "done" });
});

test("folders: a file where a folder belongs is refused", async () => {
  const r = new QdrantHost();
  r.dirs.set("/etc/qdrant", { mode: 0o750, owner: "root:qdrant" });
  r.files.set("/var/lib/qdrant", "not a folder");
  await assertRejects(
    () => step(stepsFor(r), "qdrant folders").check(),
    Error,
    "/var/lib/qdrant exists and is not a folder",
  );
});

test("env file and config: a wrong owner or mode is needed again", async () => {
  const r = await installedHost();
  r.fileOptions.set(QDRANT_ENV_PATH, { mode: 0o644, owner: "root:qdrant" });
  r.fileOptions.set(QDRANT_CONFIG_PATH, { mode: 0o644, owner: "root:root" });
  assertEquals(await step(stepsFor(r), "qdrant env file").check(), {
    state: "needed",
    reason: `${QDRANT_ENV_PATH} is root:qdrant 644, want root:root 600`,
  });
  assertEquals(await step(stepsFor(r), "qdrant config").check(), {
    state: "needed",
    reason: `${QDRANT_CONFIG_PATH} is root:root 644, want root:qdrant 640`,
  });
});

test("env file: an env file it may not read is an error, not a missing file", async () => {
  const r = await installedHost();
  r.denied.add(QDRANT_ENV_PATH);
  await assertRejects(
    () => step(stepsFor(r), "qdrant env file").check(),
    PermissionDeniedError,
    "permission denied",
  );
});

test("service: a running qdrant that is not enabled gets enabled, not restarted", async () => {
  const r = await installedHost();
  r.enabled = false;
  const s = step(stepsFor(r), "qdrant service");
  assertEquals(await s.check(), { state: "needed", reason: "qdrant is not enabled" });
  await s.apply();
  assertEquals(r.enabled, true);
  assertEquals(r.starts, 0);
  assertEquals(await s.check(), { state: "done" });
});

test("readiness: a missing key file or an API that does not answer is named", async () => {
  const r = await installedHost();
  const orig = r.fetch.bind(r);
  r.fetch = (url, opts) =>
    url.endsWith("/collections") ? Promise.resolve({ status: 0, body: "reset" }) : orig(url, opts);
  assertEquals(await step(stepsFor(r), "qdrant readiness").check(), {
    state: "needed",
    reason: "qdrant does not answer on http://127.0.0.1:6333",
  });
  r.files.delete(QDRANT_KEY_PATH);
  assertEquals(await step(stepsFor(r), "qdrant readiness").check(), {
    state: "needed",
    reason: `${QDRANT_KEY_PATH} is missing`,
  });
});

test("readiness: without timings it waits with the defaults and returns once qdrant is ready", async () => {
  const r = await installedHost();
  const ctx = ctxFor(r);
  ctx.cfg.qdrant!.sha256 = SUM_AARCH64;
  await step(qdrantInstallSteps(ctx), "qdrant readiness").apply();
  assertEquals(r.fetches[0].url, "http://127.0.0.1:6333/readyz");
});

test("status: qdrant readiness reports an HTTP error as such", async () => {
  const r = await installedHost();
  const orig = r.fetch.bind(r);
  r.fetch = (url, opts) =>
    url.endsWith("/readyz") ? Promise.resolve({ status: 503, body: "" }) : orig(url, opts);
  const checks = await qdrantChecks(r, exampleConfig());
  assertEquals(checks.find((c) => c.name === "qdrant readiness"), {
    name: "qdrant readiness",
    ok: false,
    detail: "HTTP 503",
  });
});

test("qdrantAsset and installedQdrantVersion, as discover, backup and restore use them", async () => {
  assertEquals(qdrantAsset("x86_64"), "qdrant-x86_64-unknown-linux-musl.tar.gz");
  assertEquals(qdrantAsset("aarch64"), "qdrant-aarch64-unknown-linux-musl.tar.gz");
  assertEquals(qdrantAsset("riscv64"), undefined);
  const r = new QdrantHost();
  assertEquals(await installedQdrantVersion(r), null);
  r.version = "1.18.1";
  assertEquals(await installedQdrantVersion(r), "1.18.1");
});

test("the files of 0.11.0 get the new name in their comments without a restart", async () => {
  const r = await installedHost();
  const paths = [QDRANT_ENV_PATH, QDRANT_CONFIG_PATH, UNIT_PATH];
  const want = paths.map((p) => r.files.get(p)!);
  paths.forEach((p, i) => r.files.set(p, want[i].replace("# Written by n8c ctl install", "# Written by n8nctl install")));
  r.calls = [];
  const reports = await runSteps(stepsFor(r), { dryRun: false, log: new MemoryLogger() });
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => [x.name, x.reason]), [
    ["qdrant env file", `only n8c's name in the comments of ${QDRANT_ENV_PATH} changes, so qdrant is not restarted`],
    ["qdrant config", `only n8c's name in the comments of ${QDRANT_CONFIG_PATH} changes, so qdrant is not restarted`],
    ["qdrant unit", `only n8c's name in the comments of ${UNIT_PATH} changes, so qdrant is not restarted`],
  ]);
  assertEquals(paths.map((p) => r.files.get(p)!), want);
  assert(!lines(r).includes("systemctl restart qdrant"));
  assert(lines(r).includes("systemctl daemon-reload"));
});
