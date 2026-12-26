import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "./helpers/assert.ts";
import { runStatus } from "../../src/ctl/commands/status.ts";
import { parseConfig } from "../../src/ctl/core/config.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import { isOwed, owe, settle } from "../../src/ctl/core/pending.ts";
import { inPlace, newWords, onlyNameDiffers, place } from "../../src/ctl/core/places.ts";
import { readOperatorSecrets } from "../../src/ctl/core/secrets.ts";
import { openState } from "../../src/ctl/core/state.ts";
import { holdN8n, releaseN8n } from "../../src/ctl/core/unfinished.ts";
import { type Deps, main, type RunLog } from "../../src/ctl/main.ts";
import { backupTimerInstallSteps, manifestText, parseManifest } from "../../src/ctl/modules/backup.ts";
import { EXAMPLE_YAML, exampleYamlWith, healthyRunner, SHIPPED_EXAMPLE_YAML } from "./helpers/helpers.ts";
import { Killed, OLD_SERVICE, OldHost, STAMPS, UNITS } from "./helpers/old-host.ts";

const NEW_TIMER = "n8c-backup.timer";
const OLD_TIMER = "n8nctl-backup.timer";

class Log extends MemoryLogger implements RunLog {
  close(): void {}
}

/** One `n8c ctl` on the host; `steps` false leaves out every install step but the rename. */
async function ctl(r: FakeRunner, argv: string[], over: Partial<Deps> = {}) {
  const lines: string[] = [];
  const dirs: string[] = [];
  const code = await main(argv, {
    runner: r,
    out: (l) => lines.push(l),
    now: () => new Date("2026-12-13T03:00:00Z"),
    isTerminal: () => false,
    lock: () => Promise.resolve({ release: () => Promise.resolve() }),
    openLog: (_command, _now, _out, dir) => {
      dirs.push(dir);
      return new class extends Log {
        override info(l: string) {
          lines.push(l);
        }
        override error(l: string) {
          lines.push(`ERROR ${l}`);
        }
      }();
    },
    installSteps: () => [],
    command: (ctx) => {
      lines.push(`runs with ${ctx.configPath}`);
      return Promise.resolve(0);
    },
    guard: () => ({ starting: () => {}, stopRequested: () => null, dispose: () => {} }),
    ...over,
  });
  return { code, lines, dirs, text: lines.join("\n") };
}

// ------------------------------------------------------------------ where a thing is

test("place: the new folder when it has something, else the old one, else the new one", async () => {
  const r = new FakeRunner();
  assertEquals(await place(r, "/etc/n8c"), "/etc/n8c");
  r.files.set("/etc/n8nctl/config.yaml", "x");
  assertEquals(await place(r, "/etc/n8c"), "/etc/n8nctl");
  r.dirs.set("/etc/n8c", {});
  assertEquals(await place(r, "/etc/n8c"), "/etc/n8nctl", "an empty new folder is no place");
  await r.remove("/etc/n8nctl");
  r.dirs.set("/etc/n8nctl", {});
  r.files.set("/etc/n8c/config.yaml", "x");
  assertEquals(await place(r, "/etc/n8c"), "/etc/n8c", "an empty old folder is no place");
  assertEquals(await place(r, "/var/lib/n8c"), "/var/lib/n8c", "each folder by itself");
});

test("place: both with something in them is refused by name, never picked", async () => {
  const r = new FakeRunner();
  r.files.set("/var/lib/n8nctl/state.json", "{}");
  r.files.set("/var/lib/n8c/state.json", "{}");
  const e = await assertRejects(() => place(r, "/var/lib/n8c"), Error, "both /var/lib/n8nctl and /var/lib/n8c");
  assertStringIncludes(e.message, "mv -T /var/lib/n8nctl /var/lib/n8nctl.kept");
});

test("place: a folder only root can read counts as full; other errors are not hidden", async () => {
  const r = new FakeRunner();
  r.dirs.set("/var/lib/n8nctl", {});
  r.denied.add("/var/lib/n8nctl");
  assertEquals(await place(r, "/var/lib/n8c"), "/var/lib/n8nctl");
  r.listDir = () => Promise.reject(new Error("I/O error"));
  await assertRejects(() => place(r, "/var/lib/n8c"), Error, "I/O error");
});

test("inPlace: a path below a new folder is looked up in its place, any other stays", async () => {
  const r = new OldHost();
  assertEquals(await inPlace(r, "/etc/n8c/other.yaml"), "/etc/n8nctl/other.yaml");
  assertEquals(await inPlace(r, "/etc/n8nctl/config.yaml"), "/etc/n8nctl/config.yaml");
  assertEquals(await inPlace(r, "/srv/config.yaml"), "/srv/config.yaml");
});

test("newWords and onlyNameDiffers see the name in comments only", () => {
  assertEquals(newWords("# Written by n8nctl install; see /etc/n8nctl/x"), "# Written by n8c ctl install; see /etc/n8c/x");
  assert(onlyNameDiffers("# Managed by n8nctl.\nA=1\n", "# Managed by n8c ctl.\nA=1\n"));
  assert(onlyNameDiffers("  # by n8nctl.\n", "  # by n8c ctl.\n"));
  assert(!onlyNameDiffers("# Managed by n8nctl.\nA=1\n", "# Managed by n8c ctl.\nA=2\n"));
  assert(!onlyNameDiffers("A=n8nctl\n", "A=n8c ctl\n"), "a value is no comment");
});

// ------------------------------------------------------------------ before the rename

test("before the rename every command works on the old places and moves nothing", async () => {
  for (
    const argv of [
      ["backup"],
      ["restore", "x", "--yes"],
      ["upgrade", "2.50.16", "--yes"],
      ["rollback", "--yes"],
      ["backup", "--config", "/etc/n8nctl/config.yaml"],
      ["backup", "--config", "/etc/n8c/config.yaml"],
    ]
  ) {
    const r = new OldHost();
    const paths = r.oldPaths();
    const run = await ctl(r, argv);
    assertEquals([run.code, run.lines, run.dirs], [0, ["runs with /etc/n8nctl/config.yaml"], ["/var/log/n8nctl"]]);
    assertEquals(r.oldPaths(), paths);
    assertEquals(r.changes, []);
  }
});

test("before the rename state, secrets, marks and messages are those of the old places", async () => {
  const r = new OldHost();
  assertEquals(await openState(r).has("n8n"), true);
  await openState(r).record("node", new Date());
  assertEquals((await readOperatorSecrets(r)).smtpPassword, "pw");
  await owe(r, "n8n-restart");
  assert(r.files.has("/var/lib/n8nctl/pending/n8n-restart"));
  await settle(r, "n8n-restart");
  assertEquals(await isOwed(r, "n8n-restart"), false);
  assert(!r.changes.some((c) => c.includes("/n8c")));

  r.files.set("/etc/n8nctl/config.yaml", exampleYamlWith((raw) => void (raw.n8n.env = { MY_TOKEN: "x" })));
  const bad = await ctl(r, ["backup"]);
  assertEquals(bad.code, 2);
  assertStringIncludes(bad.text, "/etc/n8nctl/secrets.yaml under n8nEnv");
  r.files.set("/etc/n8nctl/secrets.yaml", "n8nEnv:\n  N8N_SMTP_PASS: x\n");
  await assertRejects(() => readOperatorSecrets(r), Error, "set smtpPassword in /etc/n8nctl/secrets.yaml");
});

test("both places of one item: every command refuses and changes nothing", async () => {
  for (const dir of ["/etc", "/var/lib"]) {
    const r = new OldHost();
    r.files.set(`${dir}/n8c/something`, "x");
    for (const argv of [["install", "--yes"], ["install", "--dry-run"], ["backup"], ["status"], ["discover"]]) {
      const run = await ctl(r, argv);
      assertEquals(run.code, 2, `${dir} ${argv}: ${run.text}`);
      assertStringIncludes(run.text, `both ${dir}/n8nctl and ${dir}/n8c`);
    }
    assertEquals(r.changes, []);
  }
});

test("status says that the host has old names, as a warning that fails nothing", async () => {
  const cfg = parseConfig(EXAMPLE_YAML);
  const r = healthyRunner();
  const now = new Date("2026-12-13T03:00:00Z");
  const report = async (json = false) => {
    const lines: string[] = [];
    return { code: await runStatus(r, cfg, { json, now }, (l) => lines.push(l)), lines };
  };
  assert(!(await report()).lines.some((l) => l.includes("old names")));
  r.files.set("/etc/n8nctl/config.yaml", "x");
  r.files.set("/var/log/n8nctl/a.log", "x");
  const { code, lines } = await report();
  assertEquals(code, 0);
  assertEquals(lines.filter((l) => l.includes("n8nctl")), [
    `WARN ${"old names".padEnd(26)} /etc/n8nctl, /var/log/n8nctl; the next \`sudo n8c ctl install\` renames them to n8c's`,
  ]);
  assertEquals(lines.at(-1), "all checks passed, 1 warning");
  assertEquals(JSON.parse((await report(true)).lines[0]).ok, true);
  // Something in both places: install would refuse, so the line says that.
  r.files.set("/var/log/n8c/b.log", "x");
  assert((await report()).lines.some((l) => l.startsWith("WARN old names") && l.includes("both /var/log/n8nctl and")));
});

test("status finds the backup timer under either name", async () => {
  const r = healthyRunner();
  r.on("systemctl is-enabled n8c-backup.timer", { code: 1, stdout: "disabled\n" })
    .on("systemctl is-enabled n8nctl-backup.timer", { stdout: "enabled\n" });
  const lines: string[] = [];
  const cfg = parseConfig(EXAMPLE_YAML);
  r.files.set(`${UNITS}/n8nctl-backup.timer`, "x");
  assertEquals(await runStatus(r, cfg, { json: false, now: new Date("2026-12-13T03:00:00Z") }, (l) => lines.push(l)), 0);
  assert(lines.some((l) => /^OK {3}backup timer/.test(l)));
});

// ------------------------------------------------------------------ the rename

const STEPS = [
  "rename the backup timer",
  "rename /etc/n8nctl",
  "rename /var/lib/n8nctl",
  "rename /var/log/n8nctl",
  "remove the old lock file",
];

test("install --dry-run lists the rename and changes nothing", async () => {
  const r = new OldHost();
  const { code, lines } = await ctl(r, ["install", "--dry-run"]);
  assertEquals(code, 0);
  assertEquals(lines.filter((l) => l.startsWith("would ")), [
    `would ${STEPS[0]}: ${OLD_TIMER} and n8nctl-backup.service become ${NEW_TIMER} and n8c-backup.service`,
    `would ${STEPS[1]}: it becomes /etc/n8c`,
    `would ${STEPS[2]}: it becomes /var/lib/n8c`,
    `would ${STEPS[3]}: it becomes /var/log/n8c`,
    `would ${STEPS[4]}: /run/n8nctl.lock; the lock is /run/n8c.lock now`,
  ]);
  assertEquals(r.changes, []);
});

/** What must hold once an install has finished, whatever came before. */
async function renamed(r: OldHost): Promise<void> {
  assertEquals(r.oldPaths(), []);
  assertEquals(r.files.get("/etc/n8c/config.yaml"), EXAMPLE_YAML);
  assertEquals(await openState(r).has("n8n"), true);
  assertEquals(r.files.get("/var/log/n8c/20261201T000000Z-install.log"), "old log\n");
  assertEquals(r.timer(NEW_TIMER), { enabled: true, active: true });
  assertEquals(r.timer(OLD_TIMER), { enabled: false, active: false });
  assertEquals(r.files.get(`${STAMPS}/stamp-${NEW_TIMER}`), "02:30 of today");
  assert(!r.files.get(`${UNITS}/${NEW_TIMER}`)!.includes("n8nctl"));
  assertStringIncludes(r.files.get(`${UNITS}/${NEW_TIMER}`)!, "OnCalendar=*-*-* 02:30:00\n");
  assertStringIncludes(
    r.files.get(`${UNITS}/n8c-backup.service`)!,
    "ExecStart=/usr/local/bin/n8c ctl backup --config /etc/n8c/config.yaml\n",
  );
}

test("install renames: every item moves, the timer keeps its stamp, a second one has nothing to do", async () => {
  const r = new OldHost();
  const first = await ctl(r, ["install", "--yes"]);
  assertEquals(first.lines.filter((l) => l.startsWith("apply ")).map((l) => l.slice(6).split(":")[0]), STEPS);
  assertEquals(first.dirs, ["/var/log/n8nctl"], "the log is opened before the move");
  assertStringIncludes(first.text, "the log of this run is in /var/log/n8c now");
  await renamed(r);
  assertEquals(r.links.get(`${STAMPS}/stamp-${NEW_TIMER}`), `${STAMPS}/stamp-${OLD_TIMER}`);
  const changes = r.changes.length;
  const second = await ctl(r, ["install", "--yes"]);
  assert(!second.lines.some((l) => l.startsWith("apply ")));
  assertEquals(r.changes.length, changes);
  assertEquals(second.dirs, ["/var/log/n8c"]);
});

/** On a host cut off anywhere: one timer is on, and what it and every command need is found. */
async function usable(r: OldHost, at: string): Promise<void> {
  const on = [OLD_TIMER, NEW_TIMER].filter((t) => r.timer(t).active);
  assertEquals(on.length, 1, `${at}: ${on.length} timers run`);
  assert([OLD_TIMER, NEW_TIMER].some((t) => r.timer(t).enabled), `${at}: no timer is enabled`);
  // The service of that timer finds its config.
  const service = r.files.get(`${UNITS}/${on[0].replace(".timer", ".service")}`)!;
  const config = /--config (\S+)/.exec(service)![1];
  assertEquals((await ctl(r, ["backup", "--config", config])).code, 0, at);
  assertEquals((await ctl(r, ["backup"])).code, 0, at);
  assertEquals(await openState(r).has("n8n"), true, `${at}: the state is lost`);
  assertEquals((await readOperatorSecrets(r)).smtpPassword, "pw", at);
}

test("a rename killed before any of its changes leaves a working host, and the next install ends it", async () => {
  const whole = new OldHost();
  await ctl(whole, ["install", "--yes"]);
  assert(whole.changes.length > 10);
  for (let n = 0; n < whole.changes.length; n++) {
    const r = new OldHost();
    r.killAt = n;
    await ctl(r, ["install", "--yes"]);
    assert(r.dead, `${n}`);
    r.dead = false;
    r.killAt = Infinity;
    const at = `killed before ${whole.changes[n]}`;
    await usable(r, at);
    assertEquals((await ctl(r, ["install", "--yes"])).code >= 0, true, at);
    try {
      await renamed(r);
    } catch (e) {
      throw new Error(`${at}: ${(e as Error).message}`);
    }
  }
});

test("a kill, seen from the runner, is no answer", async () => {
  const r = new OldHost();
  r.killAt = 0;
  await assertRejects(() => r.remove("/x"), Killed);
});

test("without backup.schedule the old timer goes and no new one comes", async () => {
  const r = new OldHost();
  r.files.set("/etc/n8nctl/config.yaml", SHIPPED_EXAMPLE_YAML);
  const dry = await ctl(r, ["install", "--dry-run"]);
  assertStringIncludes(dry.text, `would ${STEPS[0]}: the config has no backup.schedule, so ${OLD_TIMER} goes`);
  await ctl(r, ["install", "--yes"]);
  assertEquals(r.oldPaths(), []);
  assertEquals([r.timer(OLD_TIMER).active, r.timer(NEW_TIMER).active], [false, false]);
  assert(![...r.files.keys()].some((p) => p.includes("n8c-backup")));
  assertEquals(await openState(r).has("backupTimer"), false);
});

test("the operator's drop-ins of the old units come along", async () => {
  const r = new OldHost();
  r.files.set(`${UNITS}/n8nctl-backup.service.d/mail.conf`, "[Unit]\nOnFailure=mail.service\n");
  await ctl(r, ["install", "--yes"]);
  assertEquals(r.files.get(`${UNITS}/n8c-backup.service.d/mail.conf`), "[Unit]\nOnFailure=mail.service\n");
  assertEquals(r.oldPaths(), []);
});

test("a schedule that systemd refuses stops the rename before anything moved", async () => {
  const r = new OldHost();
  r.on(/^systemd-analyze calendar /, { code: 1, stderr: "bogus" });
  const { code, text } = await ctl(r, ["install", "--yes"]);
  assertEquals(code, 1);
  assertStringIncludes(text, "backup.schedule is not a valid systemd OnCalendar value");
  assertEquals(r.changes, []);
});

test("only an old folder is left: only its step runs; an empty one is removed", async () => {
  const r = new OldHost();
  await ctl(r, ["install", "--yes"]);
  r.dirs.set("/var/log/n8nctl", {});
  const { lines } = await ctl(r, ["install", "--yes"]);
  assertEquals(lines.filter((l) => l.startsWith("apply ")), [`apply ${STEPS[3]}: it is empty`]);
  await renamed(r);
});

test("a folder that cannot be renamed: the message says what to do", async () => {
  const r = new OldHost();
  const rename = r.rename.bind(r);
  r.rename = (from, to) => from === "/var/log/n8nctl" ? Promise.reject(new Error("EBUSY")) : rename(from, to);
  const { code, text } = await ctl(r, ["install", "--yes"]);
  assertEquals(code, 1);
  assertStringIncludes(text, "EBUSY; if it is a mount point, mount it at /var/log/n8c");
});

test("install --config with a path in the old folder: the units name the new one", async () => {
  const r = new OldHost();
  r.files.set("/etc/n8nctl/prod.yaml", EXAMPLE_YAML);
  await ctl(r, ["install", "--yes", "--config", "/etc/n8nctl/prod.yaml"]);
  assertStringIncludes(r.files.get(`${UNITS}/n8c-backup.service`)!, "--config /etc/n8c/prod.yaml\n");
  const gone = await ctl(r, ["backup", "--config", "/etc/n8nctl/prod.yaml"]);
  assertEquals([gone.code, gone.lines], [2, [
    "config: config file not found: /etc/n8nctl/prod.yaml; install moved it to /etc/n8c/prod.yaml",
  ]]);
});

test("install refuses to rename under a config value that names a file in an old folder", async () => {
  const r = new OldHost();
  r.files.set("/etc/n8nctl/tls.cert", "cert");
  r.files.set("/etc/n8nctl/config.yaml", exampleYamlWith((raw) => void (raw.nginx.certificate = "/etc/n8nctl/tls.cert")));
  const { code, text } = await ctl(r, ["install", "--yes"]);
  assertEquals(code, 1);
  assertStringIncludes(text, "preflight: nginx.certificate names a path in /etc/n8nctl, which install renames to /etc/n8c");
  assertEquals(r.changes, []);
  // Also in the middle of a value, and in the secrets file, whose value is not shown.
  r.files.set("/etc/n8nctl/config.yaml", exampleYamlWith((raw) => void (raw.n8n.env = { NODE_OPTIONS: "--require=/etc/n8nctl/x.js" })));
  r.files.set("/etc/n8nctl/secrets.yaml", 'smtpPassword: "pw"\nn8nEnv:\n  MY_CERT: /var/lib/n8nctl/SECRET\n');
  const more = (await ctl(r, ["install", "--dry-run"])).text;
  assertStringIncludes(more, "n8n.env.NODE_OPTIONS names a path in /etc/n8nctl");
  assertStringIncludes(more, "n8nEnv.MY_CERT names a path in /var/lib/n8nctl");
  assert(!more.includes("SECRET"));
});

test("logs under both names stop install only; the other runs log to the new folder and say so", async () => {
  const r = new OldHost();
  await ctl(r, ["install", "--yes"]);
  r.files.set("/var/log/n8nctl/x.log", "of 0.11.0, run once more");
  const backup = await ctl(r, ["backup"]);
  assertEquals([backup.code, backup.dirs], [0, ["/var/log/n8c"]]);
  assertStringIncludes(backup.text, "WARN both /var/log/n8nctl and /var/log/n8c");
  const install = await ctl(r, ["install", "--yes"]);
  assertEquals(install.code, 2);
  assertStringIncludes(install.text, "both /var/log/n8nctl and /var/log/n8c");
});

test("a link under the old name to the new folder is no old folder", async () => {
  const r = new OldHost();
  await ctl(r, ["install", "--yes"]);
  r.files.set("/etc/n8nctl/config.yaml", EXAMPLE_YAML); // what is seen through the link
  r.on(/^readlink -f \/etc\//, { stdout: "/etc/n8c\n" });
  assertEquals(await place(r, "/etc/n8c"), "/etc/n8c");
  const { lines } = await ctl(r, ["install", "--yes"]);
  assert(!lines.some((l) => l.startsWith("apply ")), lines.join("\n"));
});

// ------------------------------------------------------------------ unfinished runs

const RUN = { command: "restore" as const, backup: "b", startedAt: "t", kept: ["k"], undo: ["put it back"] };

test("a restore on an old host is held under the old state folder, and release clears both names", async () => {
  const r = new OldHost();
  await holdN8n(r, RUN);
  assertStringIncludes(
    r.files.get(`${UNITS}/n8n.service.d/n8c-restore.conf`)!,
    "AssertPathExists=!/var/lib/n8nctl/pending/restore\n",
  );
  for (const argv of [["install", "--yes"], ["install", "--dry-run"]]) {
    const { code, text } = await ctl(r, argv);
    assertEquals(code, 1);
    assertStringIncludes(text, "put it back");
    assertStringIncludes(text, "install stopped before changing anything");
  }
  assert(r.files.has("/var/lib/n8nctl/pending/restore"));
  r.files.set(`${UNITS}/n8n.service.d/n8nctl-restore.conf`, "x");
  await releaseN8n(r);
  assert(![...r.files.keys()].some((p) => p.includes("restore")));
});

test("unfinished adopts of 0.11.0 stop the rename too", async () => {
  for (const mark of ["adopt", "adopt-qdrant"]) {
    const r = new OldHost();
    r.files.set(`/var/lib/n8nctl/pending/${mark}`, "not json");
    const { code, text } = await ctl(r, ["install", "--yes"]);
    assertEquals(code, 1);
    assertStringIncludes(text, `/var/lib/n8nctl/pending/${mark}`);
    assertStringIncludes(text, "sudo n8c ctl adopt --undo");
    assertEquals(r.changes, []);
  }
});

test("a hold that a killed release left stops the rename, with the line that takes it away", async () => {
  for (const name of ["n8nctl-restore.conf", "n8c-restore.conf"]) {
    const r = new OldHost();
    r.files.set(`${UNITS}/n8n.service.d/${name}`, "x");
    const { code, text } = await ctl(r, ["install", "--yes"]);
    assertEquals(code, 1);
    assertStringIncludes(text, `rm -f ${UNITS}/n8n.service.d/${name} && systemctl daemon-reload`);
    assertEquals(r.changes, []);
  }
});

test("a restart that an interrupted 0.11.0 install owes moves along and is still owed", async () => {
  const r = new OldHost();
  r.files.set("/var/lib/n8nctl/pending/n8n-restart", "");
  await ctl(r, ["install", "--yes"]);
  assert(await isOwed(r, "n8n-restart"));
  assert(r.files.has("/var/lib/n8c/pending/n8n-restart"));
});

// ------------------------------------------------------------------ the backup units without the rename

test("adopt's timer steps on a host with old units keep the old names", async () => {
  const r = new OldHost();
  const steps = backupTimerInstallSteps({
    runner: r,
    cfg: parseConfig(EXAMPLE_YAML),
    state: openState(r),
    log: new MemoryLogger(),
    now: () => new Date(),
    configPath: "/etc/n8nctl/config.yaml",
  });
  for (const s of steps) assertEquals(await s.check(), { state: "done" }, s.name);
  // n8nctl 0.5.1's service runs another program: that is no matter of names.
  r.files.set(`${UNITS}/n8nctl-backup.service`, OLD_SERVICE.replace("/bin/n8c ctl backup", "/bin/n8nctl backup"));
  assertEquals((await steps[0].check()).state, "needed");
  r.files.set(`${UNITS}/n8nctl-backup.timer`, "changed");
  await steps[0].apply();
  assertEquals(await steps[0].check(), { state: "done" });
  assert(![...r.files.keys()].some((p) => p.includes("n8c-backup")));
});

// ------------------------------------------------------------------ backups

test("a manifest of 0.11.0 and one of today both read as n8cVersion", () => {
  const m = {
    formatVersion: 1,
    status: "complete",
    createdAt: "t",
    n8nVersion: "2.49.9",
    nodeVersion: "24.1.0",
    postgresVersion: "16.4",
    qdrantVersion: "none",
    database: "n8n",
    n8nRunning: true,
    files: {},
    qdrantCollections: [],
    warnings: [],
  };
  const old = parseManifest(JSON.stringify({ ...m, n8nctlVersion: "0.11.0" }));
  assertEquals(old.n8cVersion, "0.11.0");
  assert(!("n8nctlVersion" in old));
  assertEquals(parseManifest(JSON.stringify({ ...m, n8cVersion: "0.12.0" })).n8cVersion, "0.12.0");
  // 0.11.0 deletes a backup whose manifest lacks its own name for the version.
  assertEquals(JSON.parse(manifestText(old)).n8nctlVersion, "0.11.0");
  assertEquals(JSON.parse(manifestText(old)).n8cVersion, "0.11.0");
  for (const bad of [m, { ...m, n8nctlVersion: 1 }]) {
    let message = "";
    try {
      parseManifest(JSON.stringify(bad));
    } catch (e) {
      message = (e as Error).message;
    }
    assertEquals(message, "bad n8cVersion");
  }
});

test("a state folder that only root reads is no error for a normal user's status", async () => {
  const r = new OldHost();
  r.denied.add("/var/lib/n8nctl");
  await assertRejects(() => openState(r).has("n8n"), PermissionDeniedError);
});
