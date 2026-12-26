import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "./helpers/assert.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import { runSteps } from "../../src/ctl/core/step.ts";
import { qdrantChecks } from "../../src/ctl/modules/qdrant.ts";
import { webUiSteps } from "../../src/ctl/modules/qdrant-web-ui.ts";
import {
  QDRANT_CONFIG_PATH,
  QDRANT_WEB_UI_ROOT,
  qdrantConfig,
  qdrantWebUiDir,
} from "../../src/ctl/templates/qdrant.ts";
import { ctxFor, exampleConfig } from "./helpers/helpers.ts";
import {
  installedHost,
  lines,
  QdrantHost,
  realEntries,
  STAGING,
  step,
  stepsFor,
  WEB_UI,
  WEB_UI_SUM,
  WEB_UI_TMP,
  WEB_UI_URL,
  WEB_UI_ZIP,
} from "./helpers/qdrant-host.ts";

const DIR = `${QDRANT_WEB_UI_ROOT}/0.2.12`;
const MARKER = `${DIR}/.n8c-web-ui`;
const FILES = "qdrant web ui 0.2.12";
const SERVED = "qdrant web ui served";
const log = () => new MemoryLogger();

/** Names of the steps a run applied; `null` is a config without the web ui block. */
async function applied(r: QdrantHost, webUi: typeof WEB_UI | null = WEB_UI) {
  const reports = await runSteps(stepsFor(r, log(), webUi ?? undefined), {
    dryRun: false,
    log: log(),
  });
  return reports.filter((x) => x.outcome === "applied").map((x) => x.name);
}

/** Every path below the web ui root, files and folders. */
function under(r: QdrantHost, root = QDRANT_WEB_UI_ROOT): string[] {
  return [...r.files.keys(), ...r.dirs.keys()].filter((k) => k === root || k.startsWith(`${root}/`))
    .sort();
}

test("web ui paths: one root-owned folder per version under /usr/local/share", () => {
  assertEquals(QDRANT_WEB_UI_ROOT, "/usr/local/share/qdrant-web-ui");
  assertEquals(qdrantWebUiDir("0.2.12"), "/usr/local/share/qdrant-web-ui/0.2.12");
});

test("qdrant config template with the web ui names its folder; without it, 0.2.1's text", () => {
  const without = qdrantConfig({ httpPort: 6333, grpcPort: 6334 });
  assert(!without.includes("static"));
  assertEquals(qdrantConfig({ httpPort: 6333, grpcPort: 6334, webUi: undefined }), without);
  const withUi = qdrantConfig({ httpPort: 6333, grpcPort: 6334, webUi: WEB_UI });
  assertEquals(
    withUi,
    without.replace(
      "  grpc_port: 6334\n",
      `  grpc_port: 6334
  # The qdrant Web UI (qdrant-web-ui 0.2.12), served at /dashboard; installed by n8c ctl.
  enable_static_content: true
  static_content_dir: /usr/local/share/qdrant-web-ui/0.2.12
`,
    ),
  );
  assert(withUi.includes("  host: 127.0.0.1\n"));
  assert(!withUi.includes(WEB_UI_SUM));
});

test("without the block the qdrant steps are 0.2.1's; with it two web ui steps join", () => {
  const plain = stepsFor(new QdrantHost()).map((s) => s.name);
  assert(!plain.some((n) => n.includes("web ui")));
  const names = stepsFor(new QdrantHost(), log(), WEB_UI).map((s) => s.name);
  assertEquals(names, [
    "qdrant binary 1.18.1",
    "qdrant user",
    "qdrant folders",
    "qdrant API key",
    "qdrant env file",
    FILES,
    "qdrant config",
    "qdrant unit",
    "qdrant service",
    "qdrant readiness",
    SERVED,
  ]);
});

test("an installed 0.2.1 host with an unchanged config applies nothing and fetches no ui", async () => {
  const r = await installedHost();
  const config = r.files.get(QDRANT_CONFIG_PATH);
  assertEquals(await applied(r, null), []);
  assertEquals(r.files.get(QDRANT_CONFIG_PATH), config);
  assertEquals(r.starts, 0);
  assert(!lines(r).some((l) => /^(curl|unzip|mktemp|systemctl (restart|stop|enable))/.test(l)));
  assertEquals(await r.exists(QDRANT_WEB_UI_ROOT), false);
});

test("adding the block to an installed host: files, config, one restart, then the ui is served", async () => {
  const r = await installedHost();
  const names = await applied(r);
  // The served step only checks here: after the restart /dashboard/ answers and there is no
  // earlier version to remove.
  assertEquals(names, [FILES, "qdrant config", "qdrant service", "qdrant readiness"]);
  assertEquals(r.starts, 1, "exactly one restart");
  assertEquals(lines(r).filter((l) => l === "systemctl restart qdrant").length, 1);
  assertEquals(
    r.files.get(QDRANT_CONFIG_PATH),
    qdrantConfig({ httpPort: 6333, grpcPort: 6334, webUi: WEB_UI }),
  );
  assertEquals((await r.fetch("http://127.0.0.1:6333/dashboard/")).status, 200);
  // Data endpoints still need the key.
  assertEquals((await r.fetch("http://127.0.0.1:6333/collections")).status, 401);

  // The second run applies nothing and restarts nothing.
  r.calls = [];
  r.starts = 0;
  assertEquals(await applied(r), []);
  assertEquals(r.starts, 0);
  assert(!lines(r).some((l) => /^(curl|unzip|mktemp|chown|chmod)/.test(l)), lines(r).join("\n"));
});

test("dry run on an installed 0.2.1 host lists the web ui, the config and the served check", async () => {
  const r = await installedHost();
  const out = log();
  const reports = await runSteps(stepsFor(r, out, WEB_UI), { dryRun: true, log: out });
  assertEquals(
    reports.filter((x) => x.outcome === "would-apply").map((x) => `${x.name}: ${x.reason}`),
    [
      `${FILES}: ${DIR} is missing`,
      `qdrant config: ${QDRANT_CONFIG_PATH} differs from the template`,
      `${SERVED}: http://127.0.0.1:6333/dashboard/ answers HTTP 401`,
    ],
  );
  assertEquals(await r.exists(QDRANT_WEB_UI_ROOT), false);
  assertEquals(r.starts, 0);
});

test("files: download over https into a temp folder, sha256 before unpacking, unpack beside, rename", async () => {
  const r = await installedHost();
  await step(stepsFor(r, log(), WEB_UI), FILES).apply();
  const l = lines(r);
  assertEquals(l, [
    "curl --version",
    "unzip -v",
    "mktemp -d /tmp/n8c-qdrant-web-ui.XXXXXX",
    `curl -fsSL --proto =https --tlsv1.2 --retry 3 -o ${WEB_UI_ZIP} ${WEB_UI_URL}`,
    `sha256sum ${WEB_UI_ZIP}`,
    `unzip -Z1 ${WEB_UI_ZIP}`,
    `unzip -Z ${WEB_UI_ZIP}`,
    `mktemp -d ${QDRANT_WEB_UI_ROOT}/.n8c-unpack.XXXXXX`,
    `unzip -q -o ${WEB_UI_ZIP} -d ${STAGING}`,
    `find ${STAGING} ! -type f ! -type d`,
    `chown -R root:root ${STAGING}/dist`,
    `chmod -R u=rwX,go=rX ${STAGING}/dist`,
  ]);
  assertEquals(r.dirs.get(QDRANT_WEB_UI_ROOT), { mode: 0o755, owner: "root:root" });
  assertEquals(r.files.get(`${DIR}/index.html`), "content of dist/index.html");
  assertEquals(r.files.get(`${DIR}/assets/index-Ab12.js`), "content of dist/assets/index-Ab12.js");
  assertEquals(r.files.get(MARKER), `qdrant-web-ui 0.2.12\nsha256 ${WEB_UI_SUM}\n`);
  assertEquals(r.fileOptions.get(MARKER), { mode: 0o644, owner: "root:root" });
  assertEquals(await r.exists(WEB_UI_TMP), false, "download folder removed");
  assertEquals(await r.exists(STAGING), false, "unpack folder removed");
  const state = JSON.parse(r.files.get(STATE_PATH) ?? "{}");
  assert(Object.hasOwn(state.folders ?? {}, DIR), "the version folder is recorded as n8c's");
  assertEquals(await step(stepsFor(r, log(), WEB_UI), FILES).check(), { state: "done" });
});

test("files: a checksum mismatch leaves no files, records nothing and restarts nothing", async () => {
  const r = await installedHost();
  r.webUiSum = "f".repeat(64);
  const config = r.files.get(QDRANT_CONFIG_PATH);
  const err = await assertRejects(() => applied(r), Error);
  assertStringIncludes(err.message, `sha256 of dist-qdrant.zip is ${"f".repeat(64)}`);
  assertStringIncludes(err.message, "qdrant.webUi.sha256");
  assertEquals(under(r), []);
  assertEquals(under(r, WEB_UI_TMP), []);
  assert(!lines(r).some((l) => l.startsWith("unzip -q") || l.startsWith("unzip -Z")));
  assertEquals(r.files.get(QDRANT_CONFIG_PATH), config, "config untouched");
  assertEquals(r.starts, 0);
  assert(!(r.files.get(STATE_PATH) ?? "").includes("qdrant-web-ui"));
});

for (
  const [what, entries, want] of [
    [
      "a ../ entry",
      [...realEntries(), { type: "-", name: "dist/../../etc/cron.d/x" }],
      "dist/../../etc/cron.d/x",
    ],
    ["an absolute path", [...realEntries(), { type: "-", name: "/etc/passwd" }], "/etc/passwd"],
    ["a symlink entry", [...realEntries(), { type: "l", name: "dist/link" }], "dist/link"],
    ["an entry outside dist/", [...realEntries(), { type: "-", name: "x.html" }], "x.html"],
    ["a backslash", [...realEntries(), { type: "-", name: "dist\\..\\x" }], "dist\\..\\x"],
    ["a device entry", [...realEntries(), { type: "c", name: "dist/dev" }], "dist/dev"],
    [
      "a control character",
      [...realEntries(), { type: "-", name: "dist/a\x01b" }],
      'entry "dist/a?b" has a control character',
    ],
    [
      "an empty part",
      [...realEntries(), { type: "-", name: "dist//x" }],
      'entry "dist//x" has an empty part',
    ],
    ["no entries", [], "it has no entries"],
  ] as const
) {
  test(`files: an archive with ${what} is refused before unpacking`, async () => {
    const r = await installedHost();
    r.webUiEntries = [...entries];
    const err = await assertRejects(() => applied(r), Error);
    assertStringIncludes(err.message, "dist-qdrant.zip");
    assertStringIncludes(err.message, want);
    assert(!lines(r).some((l) => l.startsWith("unzip -q")), lines(r).join("\n"));
    assertEquals(under(r), []);
    assertEquals(under(r, WEB_UI_TMP), []);
    assertEquals(r.starts, 0);
  });
}

test("files: an archive without dist/index.html is refused", async () => {
  const r = await installedHost();
  r.webUiEntries = realEntries().filter((e) => e.name !== "dist/index.html");
  await assertRejects(() => applied(r), Error, "dist/index.html");
  assertEquals(await r.exists(DIR), false);
  assertEquals(await r.exists(STAGING), false);
});

test("files: a special file found after unpacking is refused and the unpack removed", async () => {
  const r = await installedHost();
  r.specialFiles = [`${STAGING}/dist/sneaky`];
  await assertRejects(() => applied(r), Error, "not a plain file or folder");
  assertEquals(await r.exists(DIR), false);
  assertEquals(await r.exists(STAGING), false);
  assertEquals(r.starts, 0);
});

test("files: an interrupted unpack is never taken for complete, and is cleaned up next time", async () => {
  const r = await installedHost();
  r.unzipFails = true;
  // A kill during unzip leaves the unpack folder behind: simulate by not cleaning up.
  const remove = r.remove.bind(r);
  r.remove = (p) => p === STAGING ? Promise.resolve() : remove(p);
  await assertRejects(() => applied(r), Error, "disk full");
  r.remove = remove;
  assert(await r.exists(STAGING), "the half unpack is left as a crash would leave it");
  assertEquals(await r.exists(DIR), false);
  const check = await step(stepsFor(r, log(), WEB_UI), FILES).check();
  assertEquals(check, { state: "needed", reason: `${DIR} is missing` });

  r.unzipFails = false;
  r.calls = [];
  assertEquals(await applied(r), [
    FILES,
    "qdrant config",
    "qdrant service",
    "qdrant readiness",
  ]);
  assertEquals(await r.exists(STAGING), false);
  assertEquals((await r.fetch("http://127.0.0.1:6333/dashboard/")).status, 200);
});

test("files: a version folder without n8c's marker is incomplete and replaced", async () => {
  const r = await installedHost(WEB_UI);
  r.files.delete(MARKER);
  const s = step(stepsFor(r, log(), WEB_UI), FILES);
  assertEquals(await s.check(), {
    state: "needed",
    reason: `${DIR} is incomplete or holds another download`,
  });
  assertEquals(await applied(r), [FILES]);
  assertEquals(r.files.get(MARKER), `qdrant-web-ui 0.2.12\nsha256 ${WEB_UI_SUM}\n`);
});

test("files: a version folder n8c did not create is refused, never replaced", async () => {
  const r = await installedHost();
  r.files.set(`${DIR}/index.html`, "someone else's");
  await assertRejects(
    () => step(stepsFor(r, log(), WEB_UI), FILES).check(),
    Error,
    `${DIR} exists, but n8c did not create it`,
  );
  await assertRejects(
    () => step(stepsFor(r, log(), WEB_UI), FILES).apply(),
    Error,
    "did not create",
  );
  assertEquals(r.files.get(`${DIR}/index.html`), "someone else's");
  assert(!lines(r).some((l) => l.startsWith("curl -fsSL")));
});

test("files: a wrong owner or mode of the version folder is needed again", async () => {
  const r = await installedHost(WEB_UI);
  r.dirs.set(DIR, { mode: 0o775, owner: "qdrant:qdrant" });
  const res = await step(stepsFor(r, log(), WEB_UI), FILES).check();
  assert(res.state === "needed" && res.reason.includes("want root:root 755"), JSON.stringify(res));
});

test("files: installs unzip through apt when it is missing", async () => {
  const r = await installedHost();
  r.haveUnzip = false;
  const orig = r.run.bind(r);
  r.run = (cmd, args, opts) => {
    if (cmd === "apt-get") {
      r.calls.push({ cmd, args, opts: opts ?? {}, line: [cmd, ...args].join(" ") });
      if (args.includes("install")) r.haveUnzip = true;
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }
    return orig(cmd, args, opts);
  };
  await step(stepsFor(r, log(), WEB_UI), FILES).apply();
  const l = lines(r);
  assert(l.some((x) => x.startsWith("apt-get") && x.includes("install") && x.endsWith(" unzip")));
  assert(await r.exists(MARKER));
});

test("served: removes the previous n8c-created version only after the new one is served", async () => {
  const r = await installedHost(WEB_UI);
  const old = DIR;
  // A folder n8c did not create stays, whatever its name.
  r.files.set(`${QDRANT_WEB_UI_ROOT}/mine/index.html`, "operator's");
  const next = { version: "0.2.13", sha256: "a".repeat(64) };
  r.webUiSum = next.sha256;
  const reports = await runSteps(stepsFor(r, log(), next), { dryRun: false, log: log() });
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => x.name), [
    "qdrant web ui 0.2.13",
    "qdrant config",
    "qdrant service",
    "qdrant readiness",
    SERVED,
  ]);
  assertEquals(r.starts, 1);
  assertEquals(await r.exists(old), false, "the old version is removed");
  assert(await r.exists(`${qdrantWebUiDir("0.2.13")}/index.html`));
  assertEquals(r.files.get(`${QDRANT_WEB_UI_ROOT}/mine/index.html`), "operator's");
  const l = lines(r);
  const at = (p: string) => l.findIndex((x) => x.startsWith(p));
  assert(at("systemctl restart qdrant") >= 0);
  assertEquals((await r.fetch("http://127.0.0.1:6333/dashboard/")).status, 200);
  assertEquals(await applied(r, next), []);
});

test("served: an old version is kept while the new one is not served", async () => {
  const r = await installedHost(WEB_UI);
  const next = { version: "0.2.13", sha256: "a".repeat(64) };
  r.webUiSum = next.sha256;
  const steps = stepsFor(r, log(), next);
  for (const s of steps.filter((x) => x.name !== SERVED)) {
    if ((await s.check()).state === "needed") await s.apply();
  }
  // qdrant stops serving (for example it did not pick the folder up).
  r.servedDir = null;
  await assertRejects(() => step(steps, SERVED).apply(), Error, "/dashboard/");
  assert(await r.exists(DIR), "the old version stays");
});

test("removing the block: config goes back to 0.2.1's, one restart, the files stay", async () => {
  const r = await installedHost(WEB_UI);
  assertEquals(await applied(r, null), [
    "qdrant config",
    "qdrant service",
    "qdrant readiness",
  ]);
  assertEquals(r.files.get(QDRANT_CONFIG_PATH), qdrantConfig({ httpPort: 6333, grpcPort: 6334 }));
  assertEquals(r.starts, 1);
  assert(await r.exists(`${DIR}/index.html`), "files stay");
  assertEquals((await r.fetch("http://127.0.0.1:6333/dashboard/")).status, 401);
  assertEquals(await applied(r, null), []);
});

test("status: the qdrant web ui check only with the block; OK on 200, FAIL otherwise", async () => {
  const cfg = exampleConfig();
  const r = await installedHost(WEB_UI);
  assert(!(await qdrantChecks(r, cfg)).some((c) => c.name === "qdrant web ui"));
  cfg.qdrant.webUi = { ...WEB_UI };
  const ok = (await qdrantChecks(r, cfg)).find((c) => c.name === "qdrant web ui");
  assertEquals(ok, {
    name: "qdrant web ui",
    ok: true,
    detail: "qdrant-web-ui 0.2.12 served at /dashboard/",
  });
  r.servedDir = null;
  const bad = (await qdrantChecks(r, cfg)).find((c) => c.name === "qdrant web ui");
  assertEquals(bad, { name: "qdrant web ui", ok: false, detail: "/dashboard/ answers HTTP 401" });
  r.active = false;
  const none = (await qdrantChecks(r, cfg)).find((c) => c.name === "qdrant web ui");
  assertEquals(none?.detail, "/dashboard/ answers nothing");
});

/** Answer one command line of `r` differently; every other line as before. */
function answerLine(r: QdrantHost, line: string, result: { code?: number; stdout?: string }) {
  const orig = r.run.bind(r);
  r.run = (cmd, args, opts) => {
    if ([cmd, ...args].join(" ") !== line) return orig(cmd, args, opts);
    r.calls.push({ cmd, args, opts: opts ?? {}, line });
    return Promise.resolve({ code: 0, stdout: "", stderr: "", ...result });
  };
}

test("files: a listing whose entry lines do not match the names is refused", async () => {
  const r = await installedHost();
  answerLine(r, `unzip -Z ${WEB_UI_ZIP}`, {
    stdout: "Archive:  x\n-rw-r--r--  3.0 unx      120 tx defN 26-May-21 13:49 dist/index.html\n",
  });
  await assertRejects(
    () => step(stepsFor(r, log(), WEB_UI), FILES).apply(),
    Error,
    "dist-qdrant.zip refused: its listing has 1 entries for 6 names; nothing was unpacked",
  );
  assert(!lines(r).some((l) => l.startsWith("unzip -q")));
  assertEquals(await r.exists(WEB_UI_TMP), false);
});

test("files: a temp folder outside the template is refused", async () => {
  const r = await installedHost();
  answerLine(r, "mktemp -d /tmp/n8c-qdrant-web-ui.XXXXXX", { stdout: "/var/tmp/x\n" });
  await assertRejects(
    () => step(stepsFor(r, log(), WEB_UI), FILES).apply(),
    Error,
    "mktemp gave an odd path: /var/tmp/x",
  );
  answerLine(r, "mktemp -d /tmp/n8c-qdrant-web-ui.XXXXXX", {
    stdout: "/tmp/n8c-qdrant-web-ui.../x\n",
  });
  await assertRejects(
    () => step(stepsFor(r, log(), WEB_UI), FILES).apply(),
    Error,
    "mktemp gave an odd path",
  );
  assert(!lines(r).some((l) => l.startsWith("curl -fsSL")));
});

test("files: installs curl and ca-certificates through apt when curl is missing", async () => {
  const r = await installedHost();
  let haveCurl = false;
  const orig = r.run.bind(r);
  r.run = (cmd, args, opts) => {
    const line = [cmd, ...args].join(" ");
    if (cmd === "apt-get" || (line === "curl --version" && !haveCurl)) {
      r.calls.push({ cmd, args, opts: opts ?? {}, line });
      if (cmd === "apt-get" && args.includes("install")) haveCurl = true;
      return Promise.resolve({ code: cmd === "apt-get" ? 0 : 127, stdout: "", stderr: "" });
    }
    return orig(cmd, args, opts);
  };
  await step(stepsFor(r, log(), WEB_UI), FILES).apply();
  assert(
    lines(r).some((x) => x.startsWith("apt-get") && x.endsWith(" ca-certificates curl")),
    lines(r).join("\n"),
  );
  assert(await r.exists(MARKER));
});

test("files: a web ui root that is a file is refused after the checks", async () => {
  const r = await installedHost();
  r.files.set(QDRANT_WEB_UI_ROOT, "not a folder");
  await assertRejects(
    () => step(stepsFor(r, log(), WEB_UI), FILES).apply(),
    Error,
    `${QDRANT_WEB_UI_ROOT} exists and is not a folder`,
  );
  assertEquals(r.files.get(QDRANT_WEB_UI_ROOT), "not a folder");
  assertEquals(await r.exists(WEB_UI_TMP), false);
});

test("files: an unpack without dist/index.html as a file is refused and removed", async () => {
  const r = await installedHost();
  // Listed as a folder, so unzip makes no index.html file.
  r.webUiEntries = realEntries().map((e) =>
    e.name === "dist/index.html" ? { ...e, type: "d" } : e
  );
  await assertRejects(
    () => step(stepsFor(r, log(), WEB_UI), FILES).apply(),
    Error,
    "dist-qdrant.zip unpacked without dist/index.html; it was removed",
  );
  assertEquals(await r.exists(STAGING), false);
  assertEquals(await r.exists(DIR), false);
});

test("files: a version path that is a file is refused by check and apply", async () => {
  const r = await installedHost();
  r.files.set(DIR, "a file");
  const s = step(stepsFor(r, log(), WEB_UI), FILES);
  await assertRejects(() => s.check(), Error, `${DIR} exists and is not a folder`);
  await assertRejects(() => s.apply(), Error, `${DIR} exists and is not a folder`);
  assertEquals(r.files.get(DIR), "a file");
});

test("files: a marker that cannot be read fails the check", async () => {
  const r = await installedHost(WEB_UI);
  r.denied.add(MARKER);
  await assertRejects(() => step(stepsFor(r, log(), WEB_UI), FILES).check(), Error);
});

test("webUiSteps with no options waits with its defaults and applies when served", async () => {
  const r = await installedHost(WEB_UI);
  const { served } = webUiSteps(ctxFor(r), WEB_UI);
  await served.apply();
  assertEquals(await served.check(), { state: "done" });
});

test("a web ui folder of 0.11.0 is whole by its old marker; an old unpack leftover goes", async () => {
  const r = await installedHost();
  await applied(r);
  const text = r.files.get(MARKER)!;
  r.files.delete(MARKER);
  r.files.set(`${DIR}/.n8nctl-web-ui`, text);
  assertEquals(await applied(r), []);
  r.files.set(`${QDRANT_WEB_UI_ROOT}/.n8nctl-unpack.abc123/dist/index.html`, "half");
  assertEquals(await applied(r), [SERVED]);
  assert(!under(r).some((p) => p.includes("unpack")));
});
