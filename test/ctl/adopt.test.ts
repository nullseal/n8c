import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "./helpers/assert.ts";
import {
  adoptHost,
  type AdoptHost,
  adoptYaml,
  COPY,
  CTL_PKG,
  CTL_UNIT,
  ctl,
  ENV_FILE,
  HBA,
  assertAdopted,
  assertBack,
  type HostOptions,
  HOSTS,
  KEY,
  MARK,
  MEASURED_HOST,
  noSecret,
  PW,
  SECRETS,
  USER_N8N,
  VERSION,
} from "./helpers/adopt-host.ts";
import { withoutBackupDefaults } from "./helpers/helpers.ts";
import { signalDuring } from "./helpers/upgrade-host.ts";
import { runAdoptUndo } from "../../src/ctl/commands/adopt.ts";
import { hasUnfinishedAdoption } from "../../src/ctl/core/adoption.ts";
import { DEFAULT_CONFIG_PATH, parseConfig } from "../../src/ctl/core/config.ts";
import type { InstallContext } from "../../src/ctl/core/context.ts";
import { openState, STATE_PATH } from "../../src/ctl/core/state.ts";
import { UNFINISHED_PATH } from "../../src/ctl/core/unfinished.ts";

const TIMER = "n8nctl-backup.timer";
/** The first action after which the host is without n8n. */
const STOP = "stop and disable n8n-hand.service";

test("the dry run's plan for a typical host", async () => {
  const h = await adoptHost({ env: { N8N_PROXY_HOPS: "2" } });
  h.role.superuser = 1;
  h.role.createdb = 1;
  h.dbOwner = "postgres";
  const { code, lines } = await ctl(h, ["adopt", "--dry-run"]);
  assertEquals(code, 0, lines.join("\n"));
  const plan = lines.join("\n");
  for (const s of [
    "n8n 2.49.9, run by the systemd unit n8n-hand.service as the user node",
    "/home/node/.n8n (12 MB)",
    "the database n8n (80 MB) and its role n8n_user",
    `would safety copy in ${COPY}`,
    "would stop and disable n8n-hand.service",
    'N8N_PROXY_HOPS: "2" -> "1"',
    'N8N_USER_FOLDER: "/home/node" -> "/var/lib/n8n"',
    "GENERIC_TIMEZONE, N8N_LICENSE_ACTIVATION_KEY",
    "MY_SERVICE_TOKEN, N8N_METRICS",
    "n8n.env of the config",
    "n8nEnv",
    "loses SUPERUSER, CREATEDB",
    "from postgres to n8n_user",
    "Node.js v24.1.0",
    "is used as it is",
    "dry run: nothing changed",
  ]) assertStringIncludes(plan, s);
  assertEquals(h.changes, []);
  noSecret(h, lines);
  const order = lines.filter((l) => l.startsWith("would "));
  assertEquals(order.map((l) => l.split(" ").slice(1, 3).join(" ")), [
    "safety copy", "mark the", "encryption key:", "database password:", "n8n package,", "stop and",
    "n8n user", "copy /home/node/.n8n", "record n8n", "install: every", "check that",
  ]);
});

test("the plan does not say to keep a setting that the config refuses", async () => {
  const h = await adoptHost({ env: { N8N_ENDPOINT_HEALTH: "health", N8N_DIAGNOSTICS_ENABLED: "false" } });
  const { code, lines } = await ctl(h, ["adopt", "--dry-run"]);
  assertEquals(code, 0, lines.join("\n"));
  const at = lines.findIndex((l) => l.includes("settings that n8n has now and loses"));
  assertStringIncludes(lines[at], "N8N_DIAGNOSTICS_ENABLED, N8N_ENDPOINT_HEALTH");
  assertStringIncludes(lines[at + 1], "to keep one, stop here and put it in n8n.env");
  assertStringIncludes(lines[at + 2], "N8N_ENDPOINT_HEALTH cannot be kept: the config refuses it");
  // With nothing left that could be kept, the advice to keep one is not there.
  const only = await adoptHost({
    env: { N8N_ENDPOINT_HEALTH: "health", MY_SERVICE_TOKEN: undefined, N8N_METRICS: undefined },
  });
  const plan = (await ctl(only, ["adopt", "--dry-run"])).lines.join("\n");
  assertStringIncludes(plan, "N8N_ENDPOINT_HEALTH cannot be kept: the config refuses it");
  assertEquals(plan.includes("to keep one"), false);
});

test("the plan names the config key for a lost setting that n8c ctl writes itself", async () => {
  const smtp = { N8N_SMTP_HOST: "mail.example.test", N8N_SMTP_USER: "flows", N8N_SMTP_SENDER: "flows@example.test" };
  const h = await adoptHost({ env: { ...smtp, MY_SERVICE_TOKEN: undefined, N8N_METRICS: undefined } });
  const { code, lines } = await ctl(h, ["adopt", "--dry-run"]);
  assertEquals(code, 0, lines.join("\n"));
  const plan = lines.join("\n");
  assertStringIncludes(plan, "settings that n8n has now and loses: N8N_SMTP_HOST, N8N_SMTP_SENDER, N8N_SMTP_USER");
  assertStringIncludes(plan, "  N8N_SMTP_HOST: to keep it, set n8n.smtp.host");
  assertStringIncludes(plan, "  N8N_SMTP_SENDER: to keep it, set n8n.smtp.sender");
  // They can be kept, and n8n.env is not the place.
  assertEquals(plan.includes("cannot be kept"), false);
  assertEquals(plan.includes("to keep one"), false);
});

test("the plan says what a home that changes and an n8n elsewhere mean", async () => {
  const h = await adoptHost({ ...USER_N8N, pkg: "/usr/local/lib/node_modules/n8n" });
  h.node = null;
  h.role.verifier = h.md5();
  h.role.createrole = 1;
  h.role.replication = 1;
  const { code, lines } = await ctl(h, ["adopt", "--dry-run"]);
  assertEquals(code, 0, lines.join("\n"));
  const plan = lines.join("\n");
  assertStringIncludes(plan, "would home of the user n8n: /home/n8n -> /var/lib/n8n");
  assertStringIncludes(plan, "SSH");
  assertStringIncludes(plan, "npm install -g n8n@2.49.9");
  assertStringIncludes(plan, "installs its own Node.js");
  assertStringIncludes(plan, "MD5");
  assertStringIncludes(plan, "loses CREATEROLE, REPLICATION, which n8n does not need");
  assertStringIncludes(plan, "loses CREATEROLE, REPLICATION");
});

for (const [name, host] of HOSTS) {
  test(`adopt, undo and adopt again: ${name}`, async () => {
    const h = await adoptHost(host);
    const home = h.users.get(h.oldUser)!.home;
    const inPlace = home === "/var/lib/n8n";
    const first = await ctl(h, ["adopt"]);
    assertEquals(first.code, 0, first.lines.join("\n"));
    assertAdopted(h);
    noSecret(h, first.all);
    // The safety copy: root only, with the dump, the unit files and the record.
    assertEquals(h.dirs.get(COPY), { mode: 0o700, owner: "root:root" });
    assertEquals(h.files.get(`${COPY}/db.dump`), "dump");
    assertEquals(h.files.get(`${COPY}/unit/etc/systemd/system/${h.oldUnit}`), h.oldUnitText());
    if (host.dropIn) assert(h.files.has(`${COPY}/unit${h.oldDropIn()}`));
    assert(!h.files.has(h.oldDropIn()));
    for (const [p] of h.files) {
      if (p.startsWith(`${COPY}/`) && !p.endsWith("db.dump")) assertEquals(h.fileOptions.get(p)!.mode, 0o600, p);
    }
    const said = first.lines.join("\n");
    assertStringIncludes(said, "sudo n8c ctl adopt --undo");
    assertStringIncludes(said, "sudo n8c ctl status");
    assertStringIncludes(said, "sudo n8c ctl backup");
    assertStringIncludes(said, COPY);
    if (host.pkg) assertStringIncludes(said, "/usr/local/bin comes first in the PATH");
    if (!inPlace) assertStringIncludes(said, `${home}/.n8n`);
    // It is install's host now: nothing left to do, and nothing to adopt.
    const again = await ctl(h, ["install", "--dry-run"]);
    assertStringIncludes(again.lines.join("\n"), "dry run: 0 steps would run");
    assertEquals((await ctl(h, ["adopt"])).code, 0);

    h.files.set("/var/lib/n8n/.n8n/new", "written since");
    const undo = await ctl(h, ["adopt", "--undo"]);
    assertEquals(undo.code, 0, undo.lines.join("\n"));
    assertBack(h, home);
    noSecret(h, undo.all);
    if (host.dropIn) assertEquals(h.files.get(h.oldDropIn()), "[Service]\nMemoryMax=1G\n");
    const back = undo.lines.join("\n");
    assertStringIncludes(back, "the database is the same one");
    if (!inPlace) assertStringIncludes(back, "not copied back");
    // The package in /usr is ctl's to remove only when the old n8n runs from another one.
    assertEquals(back.includes("npm uninstall -g n8n"), host.pkg !== undefined);
    for (const left of ["/etc/n8n", "/var/lib/n8n", "pg_hba"]) assertStringIncludes(back, left);
    assert(h.files.has("/etc/n8n/n8n.env") && h.files.has("/var/lib/n8n/.n8n/new"));

    // Once more: n8n's files are copied afresh, and what the first take-over left is kept aside.
    h.files.set(`${home}/.n8n/later`, "written after the undo");
    h.now = new Date("2026-12-14T03:00:00Z");
    const second = await ctl(h, ["adopt"]);
    assertEquals(second.code, 0, second.lines.join("\n"));
    assertAdopted(h);
    assertEquals(h.files.get("/var/lib/n8n/.n8n/later"), "written after the undo");
    if (!inPlace) {
      assert(!h.files.has("/var/lib/n8n/.n8n/new"));
      assertEquals(h.files.get("/var/lib/n8n-before-adopt/20261214T030000Z/new"), "written since");
    }
    assert(h.files.has(`${COPY}/db.dump`) && h.files.has("/var/backups/n8n/adopt-20261214T030000Z/db.dump"));
  });

  test(`a failure at each change puts the old n8n back: ${name}`, async () => {
    const whole = await adoptHost(host);
    const home = whole.users.get(whole.oldUser)!.home;
    await ctl(whole, ["adopt"]);
    const total = whole.changes.length;
    assert(total > 20);
    for (let i = 0; i < total; i++) {
      if (whole.changes[i].startsWith("apt-get ")) continue; // tried again after a pause; npm is below
      const h = await adoptHost(host);
      const at = `${i} ${whole.changes[i]}`;
      // Only this one call fails, so the way back works.
      h.failing = /./;
      h.failTimes = 0;
      const failAt = i;
      Object.defineProperty(h, "failTimes", {
        get: () => h.changes.length === failAt + 1 ? 1 : 0,
        set: () => {},
      });
      const { code, lines, all } = await ctl(h, ["adopt"]);
      noSecret(h, all);
      assertEquals(h.violations, [], at);
      if (code === 0) continue; // a call whose failure changes nothing (a clean-up)
      assertEquals(code, 1, at);
      const said = lines.join("\n");
      assertStringIncludes(said, "ERROR adopt failed at ", at);
      if (h.running() === "ctl") throw new Error(`${at}: ctl's n8n still runs\n${said}`);
      assertBack(h, home, `${at}\n${said}`);
      h.now = new Date("2026-12-14T03:00:00Z");
      const again = await ctl(h, ["adopt"]);
      assertEquals(again.code, 0, `${at}: adopt again\n${again.lines.join("\n")}`);
      assertAdopted(h, at);
    }
  });

  test(`a kill after each change can be finished or undone: ${name}`, async () => {
    const whole = await adoptHost(host);
    const home = whole.users.get(whole.oldUser)!.home;
    await ctl(whole, ["adopt"]);
    const total = whole.changes.length;
    assert(total > 20);
    for (let i = 1; i < total; i++) {
      for (const then of ["adopt", "undo"] as const) {
        const h = await adoptHost(host);
        const at = `${then} after ${i} ${whole.changes[i - 1]}`;
        h.dieAt = i;
        const { all } = await ctl(h, ["adopt"]);
        noSecret(h, all);
        h.dieAt = Infinity;
        h.now = new Date("2026-12-14T03:00:00Z");
        if (!h.files.has(MARK)) {
          // Before the mark nothing but the safety copy is there; after it the adoption is recorded.
          assert(h.running() === "old" || h.state().adoption, at);
          if (h.state().adoption) continue;
          assertEquals((await ctl(h, ["adopt"])).code, 0, at);
          assertAdopted(h, at);
          continue;
        }
        const refused = await ctl(h, ["install"]);
        assertEquals(refused.code, 1, at);
        assertStringIncludes(refused.lines.join("\n"), "an adopt has not finished", at);
        const copies = [...h.files.keys()].filter((p) => p.endsWith("/db.dump"));
        const res = await ctl(h, then === "adopt" ? ["adopt"] : ["adopt", "--undo"]);
        assertEquals(res.code, 0, `${at}\n${res.lines.join("\n")}`);
        noSecret(h, res.all);
        if (then === "undo") {
          assertBack(h, home, at);
          assertEquals((await ctl(h, ["adopt"])).code, 0, at);
        } else {
          assertEquals([...h.files.keys()].filter((p) => p.endsWith("/db.dump")), copies, `${at}: one copy`);
        }
        assertAdopted(h, at);
      }
    }
  });

  test(`a kill during the undo is finished by the undo: ${name}`, async () => {
    const adopted = async () => {
      const h = await adoptHost(host);
      await ctl(h, ["adopt"]);
      return h;
    };
    const fresh = await adoptHost(host);
    const home = fresh.users.get(fresh.oldUser)!.home;
    const whole = await adopted();
    const before = whole.changes.length;
    await ctl(whole, ["adopt", "--undo"]);
    assert(whole.changes.length > before + 5);
    for (let i = before + 1; i < whole.changes.length; i++) {
      const h = await adopted();
      h.dieAt = i;
      await ctl(h, ["adopt", "--undo"]);
      h.dieAt = Infinity;
      const at = `after ${whole.changes[i - 1]}`;
      if (h.files.has(MARK) && JSON.parse(h.files.get(MARK)!).undoing) {
        // Either direction goes on from here; the other one is tried on a host of its own.
        const other = await adopted();
        other.dieAt = i;
        await ctl(other, ["adopt", "--undo"]);
        other.dieAt = Infinity;
        const { code, lines } = await ctl(other, ["adopt"]);
        assertEquals(code, 0, `${at}\n${lines.join("\n")}`);
        assertAdopted(other, at);
        assertStringIncludes((await ctl(h, ["backup"], { answer: null })).lines.join("\n"), "adopt --undo` again", at);
      }
      const { code, lines } = await ctl(h, ["adopt", "--undo"]);
      if (code !== 0) {
        assertStringIncludes(lines[0], "nothing to undo", at); // the first undo had finished
      }
      assertBack(h, home, at);
    }
  });
}

test("a way back that fails prints the lines and keeps the mark", async () => {
  for (const host of [{}, { ...USER_N8N, unit: "n8n.service", dropIn: true }] as HostOptions[]) {
    const h = await adoptHost(host);
    h.failing = /^(systemctl start|systemctl enable (--now )?n8n)/;
    const { code, lines, all } = await ctl(h, ["adopt"]);
    assertEquals(code, 1);
    const said = lines.join("\n");
    assertStringIncludes(said, 'adopt failed at "install');
    assertStringIncludes(said, "putting the old n8n back failed at");
    assertStringIncludes(said, "run as root, in this order");
    assertStringIncludes(said, `systemctl enable --now ${h.oldUnit}`);
    if (host.user) {
      assertStringIncludes(said, "usermod -d /home/n8n n8n");
      assertStringIncludes(said, `${COPY}/unit/etc/systemd/system/n8n.service`);
    }
    assertStringIncludes(said, "sudo n8c ctl adopt --undo");
    assert(h.files.has(MARK));
    noSecret(h, all);
    assertStringIncludes(said, "it can then print an error, which is expected");
    h.failing = null;
    const status = await ctl(h, ["status"], { answer: null });
    assertEquals(status.code, 1);
    assert(status.lines.some((l) => l.startsWith("FAIL unfinished adopt")), status.lines.join("\n"));
    assertEquals((await ctl(h, ["adopt", "--undo"])).code, 0);
    assertBack(h, `/home/${h.oldUser}`);
  }
});

test("an unfinished adopt: the other commands refuse, status shows it", async () => {
  const h = await adoptHost();
  h.dieAt = 20;
  await ctl(h, ["adopt"]);
  h.dieAt = Infinity;
  assert(h.files.has(MARK));
  for (const argv of [["install"], ["restore", "x"], ["upgrade", "2.50.16"], ["rollback"], ["backup", "--dry-run"]]) {
    const { code, lines } = await ctl(h, argv.includes("--dry-run") ? argv : [...argv]);
    assertEquals(code, 1, argv.join(" "));
    assertStringIncludes(lines[0], "an adopt has not finished; run `sudo n8c ctl adopt` again to finish it, or `sudo n8c ctl adopt --undo` to go back");
    assertEquals(lines.at(-1), `ERROR ${argv[0]} stopped before changing anything`);
  }
  const status = await ctl(h, ["status"], { answer: null });
  assert(status.lines.some((l) => l.startsWith("FAIL unfinished adopt")), status.lines.join("\n"));
  // A record that nobody can read is still an unfinished adopt.
  h.files.set(MARK, "{}");
  for (const argv of [["install"], ["adopt"], ["adopt", "--undo"]]) {
    const { code, lines } = await ctl(h, argv);
    assertEquals(code, 1);
    assertStringIncludes(lines[0], `its record ${MARK} cannot be read`);
    assertStringIncludes(lines.join("\n"), "adopt-");
  }
});

test("adopt does not run over an unfinished restore", async () => {
  const h = await adoptHost();
  h.files.set(UNFINISHED_PATH, "");
  for (const argv of [["adopt"], ["adopt", "--undo"]]) {
    const { code, lines } = await ctl(h, argv);
    assertEquals(code, 1);
    assertStringIncludes(lines[0], "a restore or rollback has not finished");
    assertEquals(h.changes, []);
  }
});

test("a signal between two actions goes back", async () => {
  const h = await adoptHost();
  const { code, lines } = await ctl(h, ["adopt"], { watch: signalDuring("n8n package, Node.js: what install needs") });
  assertEquals(code, 1);
  assertStringIncludes(lines.join("\n"), `adopt failed at "${STOP}": stopped by SIGTERM before this action`);
  assertBack(h, "/home/node");
  assert(!h.changes.includes("systemctl stop n8n-hand.service"));
});

test("the question shows the plan; no changes nothing", async () => {
  const h = await adoptHost();
  const { code, lines } = await ctl(h, ["adopt"], { answer: "n" });
  assertEquals(code, 1);
  assertEquals(lines[0], "Plan:");
  assertEquals(lines.at(-1), "adopt: cancelled, nothing changed");
  assertEquals(h.changes, []);
});

test("undo without an adoption, or as another user, changes nothing", async () => {
  const h = await adoptHost();
  const none = await ctl(h, ["adopt", "--undo"]);
  assertEquals(none.code, 1);
  assertStringIncludes(none.lines[0], "nothing to undo");
  h.on("id -u", { stdout: "1000\n" });
  assertStringIncludes((await ctl(h, ["adopt", "--undo"])).lines[0], "must run as root");
  assertEquals(h.changes, []);
});

test("undo --dry-run prints the way back and changes nothing", async () => {
  const h = await adoptHost(USER_N8N);
  await ctl(h, ["adopt"]);
  const before = h.changes.length;
  const { code, lines } = await ctl(h, ["adopt", "--undo", "--dry-run"]);
  assertEquals(code, 0);
  assertStringIncludes(lines.join("\n"), "would start the old n8n-hand.service");
  assertEquals(lines.at(-1), "dry run: nothing changed");
  assertEquals(h.changes.length, before);
});

test("undo refuses when the old n8n could not run", async () => {
  const cases: [HostOptions, (h: AdoptHost) => void, string][] = [
    [{}, (h) => h.files.delete("/etc/systemd/system/n8n-hand.service"), "/etc/systemd/system/n8n-hand.service is missing"],
    [{ unit: "n8n.service" }, (h) => h.files.delete(`${COPY}/unit${CTL_UNIT}`), `${COPY}/unit${CTL_UNIT} is missing`],
    [{}, (h) => {
      h.files.delete("/home/node/.n8n/config");
      h.files.delete("/home/node/.n8n/binaryData/1");
    }, "/home/node/.n8n is missing"],
    [{ pkg: "/usr/local/lib/node_modules/n8n" }, (h) => h.files.delete("/usr/local/lib/node_modules/n8n/package.json"), `the old n8n in /usr/local/lib/node_modules/n8n is missing; install n8n ${VERSION} there`],
    [{ pkg: "/usr/local/lib/node_modules/n8n" }, (h) => h.files.set(`${CTL_PKG}/package.json`, '{"version":"2.50.16"}'), `n8n was upgraded to 2.50.16 since the take-over, and the old n8n in /usr/local/lib/node_modules/n8n is ${VERSION}, which cannot run on the database of a newer version; install n8n 2.50.16 there, with the npm of that folder, and run \`sudo n8c ctl adopt --undo\` again`],
    // One line, with the version that the database needs now.
    [{ pkg: "/usr/local/lib/node_modules/n8n" }, (h) => {
      h.files.delete("/usr/local/lib/node_modules/n8n/package.json");
      h.files.set(`${CTL_PKG}/package.json`, '{"version":"2.50.16"}');
    }, "the old n8n in /usr/local/lib/node_modules/n8n is missing; install n8n 2.50.16 there"],
  ];
  for (const [host, setup, says] of cases) {
    const h = await adoptHost(host);
    await ctl(h, ["adopt"]);
    setup(h);
    const before = h.changes.length;
    const { code, lines } = await ctl(h, ["adopt", "--undo"]);
    assertEquals(code, 1, says);
    assertStringIncludes(lines.join("\n"), says);
    assert(!lines.join("\n").includes("rollback"), "a second rollback restores the same backup again");
    assertEquals(lines.length, 2, lines.join("\n"));
    assertEquals(lines.at(-1), "ERROR adopt --undo stopped before changing anything");
    assertEquals(h.changes.length, before);
    assertEquals(h.running(), "ctl");
  }
});

test("undo after an upgrade goes back when the old unit has a package of that version", async () => {
  // The old n8n was the package in /usr, which `upgrade` replaced: the old unit runs the new version.
  const h = await adoptHost();
  await ctl(h, ["adopt"]);
  h.files.set(`${CTL_PKG}/package.json`, '{"version":"2.50.16"}');
  const before = h.changes.length;
  const dry = await ctl(h, ["adopt", "--undo", "--dry-run"]);
  assertEquals(dry.code, 0);
  assertStringIncludes(dry.lines[0], "to the old n8n in n8n-hand.service, which runs n8n 2.50.16 now");
  assertEquals(
    dry.lines[1],
    `WARN n8n was ${VERSION} at the take-over and is 2.50.16 now: the old n8n-hand.service runs the same package, ` +
      `in ${CTL_PKG}, and --undo does not change n8n's version`,
  );
  assertEquals(h.changes.length, before);
  const real = await ctl(h, ["adopt", "--undo"]);
  assertEquals(real.code, 0, real.lines.join("\n"));
  assertStringIncludes(real.lines.join("\n"), "WARN n8n was");
  assertBack(h, "/home/node");

  // In another folder the old package is as it was, until somebody installs the new version there.
  const old = "/usr/local/lib/node_modules/n8n";
  const other = await adoptHost({ pkg: old });
  await ctl(other, ["adopt"]);
  other.files.set(`${CTL_PKG}/package.json`, '{"version":"2.50.16"}');
  assertEquals((await ctl(other, ["adopt", "--undo"])).code, 1);
  other.files.set(`${old}/package.json`, '{"version":"2.50.16"}');
  const again = await ctl(other, ["adopt", "--undo"]);
  assertEquals(again.code, 0, again.lines.join("\n"));
  assertStringIncludes(again.lines[0], "to the old n8n 2.50.16 in n8n-hand.service");
  assert(!again.lines.join("\n").includes("WARN n8n was"));
  assertBack(other, "/home/node");

  // A run that was cut off after the old n8n stopped is taken back too, whatever the package is now:
  // the other commands refuse while its mark is there, so a refusal here would leave no way.
  const cut = await adoptHost();
  cut.dieAt = h.changes.indexOf("systemctl stop n8n-hand.service") + 1;
  await ctl(cut, ["adopt"]);
  cut.dieAt = Infinity;
  assert(cut.files.has(MARK) && cut.running() === null);
  cut.files.set(`${CTL_PKG}/package.json`, '{"version":"2.50.16"}');
  const back = await ctl(cut, ["adopt", "--undo"]);
  assertEquals(back.code, 0, back.lines.join("\n"));
  assertStringIncludes(back.lines.join("\n"), "which runs n8n 2.50.16 now, which had not finished");
  assertBack(cut, "/home/node");
});

test("an old n8n that does not listen again fails the undo, which can be run again", async () => {
  const h = await adoptHost();
  await ctl(h, ["adopt"]);
  h.crashes.add("old");
  const { code, lines } = await ctl(h, ["adopt", "--undo"]);
  assertEquals(code, 1);
  const said = lines.join("\n");
  assertStringIncludes(said, "n8n-hand.service failed");
  assertStringIncludes(said, "adopt --undo failed; n8n runs from n8c ctl's n8n.service as before");
  assertAdopted(h);
  h.crashes.clear();
  assertEquals((await ctl(h, ["adopt", "--undo"])).code, 0);
  assertBack(h, "/home/node");
});

test("a failed undo names the file that the next one takes the old unit of the same name from", async () => {
  const h = await adoptHost({ unit: "n8n.service" });
  await ctl(h, ["adopt"]);
  h.crashes.add("old");
  const path = CTL_UNIT;
  const kept = `${COPY}/unit${path}`;
  const first = await ctl(h, ["adopt", "--undo"]);
  assertEquals(first.code, 1);
  // ctl's n8n came back, and the old unit is in the safety copy alone.
  assert(!h.files.has(`${path}.n8c-adopt-old`));
  assertEquals(
    first.lines.at(-1),
    `the next \`adopt --undo\` takes the old unit's ${path} from ${kept}, as it is: a change to the old unit ` +
      `goes there; keep the original first with \`sudo cp -an ${kept} ${kept}.original\``,
  );
  // One beside ctl's that somebody changed is the one that is used, and it stays.
  h.files.set(`${path}.n8c-adopt-old`, `${h.files.get(kept)}# changed\n`);
  const second = await ctl(h, ["adopt", "--undo"]);
  assertEquals(second.code, 1);
  assertEquals(
    second.lines.at(-1),
    `the next \`adopt --undo\` takes the old unit's ${path} from ${path}.n8c-adopt-old, as it is: a change to ` +
      "the old unit goes there",
  );
  assertAdopted(h);
  // An old unit of another name stays in its own place, so there is nothing to name.
  const other = await adoptHost();
  await ctl(other, ["adopt"]);
  other.crashes.add("old");
  const said = (await ctl(other, ["adopt", "--undo"])).lines;
  assertStringIncludes(said.at(-1)!, "fix what kept the old n8n-hand.service from running");
});

test("a run over a host whose config or unit changed since the first refuses", async () => {
  const stopped = await adoptHost();
  stopped.dieAt = stopped.changes.length;
  const whole = await adoptHost();
  await ctl(whole, ["adopt"]);
  const at = whole.changes.indexOf("systemctl stop n8n-hand.service");
  const h = await adoptHost();
  h.dieAt = at + 1;
  await ctl(h, ["adopt"]);
  h.dieAt = Infinity;
  h.files.set(DEFAULT_CONFIG_PATH, adoptYaml((r) => r.n8n.domain = "flows.example.test"));
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 1);
  assertStringIncludes(lines.join("\n"), 'n8n.domain was "n8n.example.com" when the adopt began, and is "flows.example.test" now');
  h.files.set(DEFAULT_CONFIG_PATH, adoptYaml((r) => r.n8n.env.DB_TABLE_PREFIX = "x_"));
  assertStringIncludes((await ctl(h, ["adopt"])).lines.join("\n"), "DB_TABLE_PREFIX");
  h.files.set(DEFAULT_CONFIG_PATH, adoptYaml());
  h.files.delete("/etc/n8n/encryption-key");
  assertStringIncludes((await ctl(h, ["adopt"])).lines.join("\n"), "/etc/n8n/encryption-key is missing");
  assertEquals((await ctl(h, ["adopt", "--undo"])).code, 0);

  const early = await adoptHost();
  early.dieAt = whole.changes.findIndex((c) => c === `write ${MARK}`) + 1;
  await ctl(early, ["adopt"]);
  early.dieAt = Infinity;
  early.files.set("/etc/systemd/system/n8n-hand.service", `${early.oldUnitText()}# new\n`);
  assertStringIncludes((await ctl(early, ["adopt"])).lines.join("\n"), "has changed since");
});

test("an old n8n that was started by hand after a kill gets its files copied again", async () => {
  const whole = await adoptHost();
  await ctl(whole, ["adopt"]);
  const h = await adoptHost();
  h.dieAt = whole.changes.findIndex((c) => c.startsWith("rename /var/lib/n8n/.n8n.adopting")) + 3;
  await ctl(h, ["adopt"]);
  h.dieAt = Infinity;
  h.units.get(h.oldUnit)!.active = true;
  h.files.set("/home/node/.n8n/later", "x");
  h.now = new Date("2026-12-14T03:00:00Z");
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 0, lines.join("\n"));
  assertAdopted(h);
  assertEquals(h.files.get("/var/lib/n8n/.n8n/later"), "x");
});

test("a status that has failures after the take-over does not undo it", async () => {
  const h = await adoptHost();
  h.files.set("/proc/meminfo", "MemTotal: 6067200 kB\nMemAvailable: 5 kB\nSwapTotal: 0 kB\n");
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 1);
  assertAdopted(h);
  assertStringIncludes(lines.join("\n"), "n8n is taken over, but the status report has failures");
});

test("ctl's n8n that does not get ready is taken back", async () => {
  const h = await adoptHost();
  h.ready.ctl = false;
  h.on(/^systemctl show n8n --property=LoadState,ActiveState,SubState/, { stdout: "ActiveState=failed\nUnitFileState=enabled\n" });
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 1);
  assertStringIncludes(lines.join("\n"), 'adopt failed at "install: every step that is not done yet": n8n service');
  assertBack(h, "/home/node");
});

test("the .env and the settings in it are kept with the safety copy", async () => {
  const h = await adoptHost({ dotenv: true });
  const { code, all } = await ctl(h, ["adopt"]);
  assertEquals(code, 0, all.join("\n"));
  assertStringIncludes(h.files.get(`${COPY}/dotenv`)!, "N8N_METRICS=true");
  assertEquals(h.fileOptions.get(`${COPY}/dotenv`)!.mode, 0o600);
  noSecret(h, all);
});

test("the role's password stays the same through the take-over, also one stored as MD5", async () => {
  const h = await adoptHost();
  h.role.verifier = h.md5();
  assertEquals((await ctl(h, ["adopt"])).code, 0);
  assert(h.role.verifier.startsWith("SCRAM-SHA-256$"));
  assertEquals((await ctl(h, ["install", "--dry-run"])).lines.at(-1)!.startsWith("dry run: 0 steps"), true);
});

test("a unit that was not enabled stays so after the undo", async () => {
  const h = await adoptHost();
  h.units.get(h.oldUnit)!.enabled = false;
  await ctl(h, ["adopt"]);
  assertEquals((await ctl(h, ["adopt", "--undo"])).code, 0);
  assertEquals(h.units.get(h.oldUnit), { active: true, enabled: false });
});

test("modes and owners of folders that were there come back with the undo", async () => {
  const h = await adoptHost({ user: "n8n", home: "/var/lib/n8n" });
  h.dirs.set("/var/lib/n8n", { mode: 0o711, owner: "n8n:root" });
  h.dirs.set("/etc/n8n", { mode: 0o755, owner: "root:root" });
  await ctl(h, ["adopt"]);
  assertEquals((await h.stat("/etc/n8n"))!.mode, 0o750);
  await ctl(h, ["adopt", "--undo"]);
  assertEquals(h.dirs.get("/var/lib/n8n"), { mode: 0o711, owner: "n8n:root" });
  assertEquals(h.dirs.get("/etc/n8n"), { mode: 0o755, owner: "root:root" });
});

test("adopt keeps the version that runs", async () => {
  const h = await adoptHost({ pkg: "/usr/local/lib/node_modules/n8n" });
  await ctl(h, ["adopt"]);
  assert(h.calls.some((c) => c.line.endsWith(`npm install -g n8n@${VERSION}`)));
  const at = (s: string) => h.changes.findIndex((c) => c.includes(s));
  assert(at("npm install") < at("systemctl stop n8n-hand"), "the package is there before n8n stops");
});

test("a port that stays taken after the stop fails the run and brings the old n8n back", async () => {
  const h = await adoptHost();
  let asked = 0;
  const run = h.run.bind(h);
  h.run = async (cmd, args, opts) => {
    // The first look after the stop.
    if (cmd === "ss" && args[0] === "-Htlnp" && h.running() === null && asked++ === 0) {
      return { code: 0, stdout: "LISTEN 0 511 127.0.0.1:5678 0.0.0.0:*\n", stderr: "", timedOut: false };
    }
    return await run(cmd, args, opts);
  };
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 1);
  assertStringIncludes(lines.join("\n"), "n8n-hand.service is stopped, but something still listens on port 5678");
  assertBack(h, "/home/node");
});

test("the last check sees a new n8n that stopped, that is not ready, and an old one that runs", async () => {
  const cases: [(h: AdoptHost) => void, string][] = [
    [(h) => h.on("systemctl show n8n.service --property=ActiveState,UnitFileState", { stdout: "ActiveState=failed\n" }), "n8n.service is failed"],
    [(h) => h.on("systemctl show n8n.service --property=ActiveState,UnitFileState", { stdout: "" }), "n8n.service is not there"],
    [(h) => {
      // Somebody starts the old unit during the last step of install.
      const run = h.run.bind(h);
      h.run = async (cmd, args, opts) => {
        const res = await run(cmd, args, opts);
        if (args.join(" ") === "enable --now n8nctl-backup.timer") h.units.get(h.oldUnit)!.active = true;
        return res;
      };
    }, "the old n8n-hand.service runs again"],
    [(h) => {
      const run = h.run.bind(h);
      h.run = async (cmd, args, opts) => {
        const res = await run(cmd, args, opts);
        if (args.join(" ") === "enable --now n8nctl-backup.timer") h.ready.ctl = false;
        return res;
      };
    }, "n8n is not ready"],
  ];
  for (const [setup, says] of cases) {
    const h = await adoptHost();
    setup(h);
    const { code, lines } = await ctl(h, ["adopt"]);
    assertEquals(code, 1, says);
    assertStringIncludes(lines.join("\n"), says);
    assertEquals(h.running(), "old", says);
    assert(!h.files.has(MARK));
  }
});

test("an old n8n that starts and never listens fails the undo after the wait", async () => {
  const h = await adoptHost();
  await ctl(h, ["adopt"]);
  h.ready.old = false;
  const said: string[] = [];
  const log = { info: (l: string) => said.push(l), error: (l: string) => said.push(l) };
  const ctx = {
    cfg: parseConfig(h.files.get(DEFAULT_CONFIG_PATH)!),
    configPath: DEFAULT_CONFIG_PATH,
    runner: h,
    log,
    state: openState(h),
    now: () => h.now,
  } as unknown as InstallContext;
  assertEquals(await runAdoptUndo(ctx, { dryRun: false, listenTimeoutMs: 0 }), 1);
  assertStringIncludes(said.join("\n"), "n8n does not listen on port 5678 0 s after the start; see `journalctl -u n8n-hand.service`");
  assertAdopted(h);
  // ctl's n8n does not come up either: both commands can still go on.
  h.ready.ctl = false;
  said.length = 0;
  assertEquals(await runAdoptUndo(ctx, { dryRun: false, listenTimeoutMs: 0 }), 1);
  assertStringIncludes(said.join("\n"), `that failed too, at "start n8c ctl's n8n.service and wait until n8n is ready": n8n is not ready 0 s`);
  assertStringIncludes(said.join("\n"), "then run `sudo n8c ctl adopt` to stay with n8c ctl's n8n");
  assert(h.files.has(MARK));
  h.ready.ctl = true;
  assertEquals((await ctl(h, ["adopt"])).code, 0);
  assertAdopted(h);
});

test("a safety copy whose host lost the mark still leads back to the old n8n", async () => {
  const h = await adoptHost();
  const whole = await adoptHost();
  await ctl(whole, ["adopt"]);
  h.dieAt = whole.changes.indexOf("systemctl disable n8n-hand.service") + 1;
  await ctl(h, ["adopt"]);
  h.dieAt = Infinity;
  assertEquals(h.running(), null);
  // What the message about an unreadable mark tells the operator to do.
  h.files.set(MARK, h.files.get(`${COPY}/adopt.json`)!);
  assertEquals((await ctl(h, ["adopt", "--undo"])).code, 0);
  assertBack(h, "/home/node");
});

test("a mark that only root can see is no unfinished adoption for another user", async () => {
  const h = await adoptHost();
  h.denied.add("/var/lib/n8nctl");
  assertEquals(await hasUnfinishedAdoption(h), false);
  h.exists = () => Promise.reject(new Error("the disk is broken"));
  await assertRejects(() => hasUnfinishedAdoption(h), Error, "the disk is broken");
});

// ------------------------------------------------------------------ the first review

const FULL = "no space left on device";

/** Whatever happened, one n8n runs, on the right files, and the operator is told how to go on. */
async function assertRecovers(h: AdoptHost, home: string, at: string, said: string) {
  assert(h.running() !== null, `${at}: no n8n runs\n${said}`);
  assertEquals(h.violations, [], `${at}\n${said}`);
  h.failing = null;
  h.fullFrom = null;
  h.now = new Date("2026-12-14T03:00:00Z");
  if (h.files.has(MARK) || h.state().adoption) {
    const undo = await ctl(h, ["adopt", "--undo"]);
    assertEquals(undo.code, 0, `${at}\n${said}\n--undo:\n${undo.lines.join("\n")}`);
  }
  assertEquals(h.running(), "old", at);
  assertEquals(h.users.get(h.oldUser)!.home, home, at);
  assert(![...h.files.keys()].some((p) => p.includes("n8c-adopt-")), `${at}: a file is left beside its place`);
  const again = await ctl(h, ["adopt"]);
  assertEquals(again.code, 0, `${at}: adopt again\n${again.lines.join("\n")}`);
  assertAdopted(h, at);
}

test("a disk that fills up during the copy: the old n8n runs again, though nothing can be written", async () => {
  for (const [name, host] of HOSTS.slice(0, 4).concat([["the measured host", MEASURED_HOST]])) {
    const h = await adoptHost(host);
    h.fullFrom = /^cp /;
    const { code, lines, all } = await ctl(h, ["adopt"]);
    const said = lines.join("\n");
    assertEquals(code, 1, name);
    assertStringIncludes(said, FULL);
    assertEquals(h.running(), "old", `${name}\n${said}`);
    assertEquals(h.units.get(h.oldUnit), { active: true, enabled: true }, name);
    assert(!h.dirs.has("/var/lib/n8n/.n8n.adopting"), "the partial copy is gone");
    assertStringIncludes(said, `the old n8n runs again from ${h.oldUnit}`);
    assertStringIncludes(said, "not done: clear away");
    assertStringIncludes(said, "once their cause is fixed, run `sudo n8c ctl adopt --undo`");
    noSecret(h, all);
    await assertRecovers(h, h.oldHome, name, said);
  }
});

test("a partial copy that cannot be removed is named", async () => {
  const h = await adoptHost();
  h.failing = /^(cp |remove .*adopting)/;
  const { lines } = await ctl(h, ["adopt"]);
  assertEquals(h.running(), "old");
  assertStringIncludes(lines.join("\n"), "maybe with the key): rm -rf /var/lib/n8n/.n8n.adopting");
});

for (const [name, host] of HOSTS) {
  test(`a disk that is full from any change on never leaves the host without n8n: ${name}`, async () => {
    const whole = await adoptHost(host);
    await ctl(whole, ["adopt"]);
    let partly = 0;
    for (let i = 1; i <= whole.changes.length; i++) {
      const h = await adoptHost(host);
      h.fullFrom = i;
      const { code, lines, all } = await ctl(h, ["adopt"]);
      noSecret(h, all);
      if (code === 0) continue;
      if (h.files.has(MARK)) partly++;
      await assertRecovers(h, h.oldHome, `full from ${i} ${whole.changes[i - 1]}`, lines.join("\n"));
    }
    assert(partly > 0);
  });

  test(`a failure or a full disk at any change of the undo leaves an n8n running: ${name}`, async () => {
    const adopted = async () => {
      const h = await adoptHost(host);
      await ctl(h, ["adopt"]);
      return h;
    };
    const whole = await adopted();
    const before = whole.changes.length;
    await ctl(whole, ["adopt", "--undo"]);
    const ends = new Set<string>();
    for (let i = before + 1; i <= whole.changes.length; i++) {
      for (const full of [false, true]) {
        const h = await adopted();
        if (full) h.fullFrom = i;
        else {
          h.failing = /./;
          Object.defineProperty(h, "failTimes", { get: () => h.changes.length === i ? 1 : 0, set: () => {} });
        }
        const { code, lines, all } = await ctl(h, ["adopt", "--undo"]);
        const said = lines.join("\n");
        const at = `${full ? "full from" : "failed"} ${i} ${whole.changes[i - 1]}`;
        noSecret(h, all);
        assert(h.running() !== null, `${at}\n${said}`);
        ends.add(`${code} ${h.running()}`);
        if (code === 1 && h.running() === "ctl" && !h.files.has(MARK)) {
          assertStringIncludes(said, "n8n runs from n8c ctl's n8n.service as before", at);
          h.fullFrom = null;
          h.failing = null;
          assertAdopted(h, at);
          assertEquals((await ctl(h, ["install", "--dry-run"])).code, 0, at);
        }
        await assertRecovers(h, h.oldHome, at, said);
      }
    }
    assert(ends.has("1 ctl") && ends.has("1 old"), [...ends].join());
  });
}

test("a failure in a run that goes on after a kill puts the old n8n back", async () => {
  const whole = await adoptHost(MEASURED_HOST);
  await ctl(whole, ["adopt"]);
  const stop = whole.changes.indexOf("systemctl stop n8n.service") + 1;
  for (const killed of [stop, stop + 5, whole.changes.length - 6]) {
    const resumed = async () => {
      const h = await adoptHost(MEASURED_HOST);
      h.dieAt = killed;
      await ctl(h, ["adopt"]);
      h.dieAt = Infinity;
      return h;
    };
    const all = await resumed();
    assertStringIncludes((await ctl(all, ["adopt"])).lines.join("\n"), "may still run; wait until this prints nothing: pgrep");
    assertAdopted(all);
    for (let i = killed + 1; i <= all.changes.length; i++) {
      const h = await resumed();
      h.failing = /./;
      Object.defineProperty(h, "failTimes", { get: () => h.changes.length === i ? 1 : 0, set: () => {} });
      const { code, lines } = await ctl(h, ["adopt"]);
      if (code === 0) continue;
      await assertRecovers(h, h.oldHome, `killed ${killed}, failed ${i} ${all.changes[i - 1]}`, lines.join("\n"));
    }
  }
});

test("no signal stops a run while n8n is down, in either direction", async () => {
  const signalled: string[] = [];
  const watch = (name: string) => {
    let stop: string | null = null;
    return {
      starting: (x: string) => {
        if (x === name) stop = "SIGINT";
      },
      stopRequested: () => stop,
      hold: () => signalled.push(name),
    };
  };
  const h = await adoptHost();
  assertEquals((await ctl(h, ["adopt"], { watch: watch(STOP) })).code, 0);
  assertAdopted(h);
  assertEquals((await ctl(h, ["adopt", "--undo"], { watch: watch("stop and disable n8c ctl's n8n.service") })).code, 0);
  assertBack(h, "/home/node");
  assertEquals(signalled.length, 2);
  // Before that it stops, and n8n runs as before.
  h.now = new Date("2026-12-14T03:00:00Z");
  await ctl(h, ["adopt"]);
  const early = await ctl(h, ["adopt", "--undo"], { watch: watch("mark the way back as unfinished") });
  assertEquals(early.code, 1);
  assertAdopted(h);
});

test("a proxy on n8n's port, on another address, is neither n8n nor in its way", async () => {
  const h = await adoptHost();
  h.otherListeners = 'LISTEN 0 511 192.0.2.10:5678 0.0.0.0:* users:(("nginx",pid=600,fd=6))\n';
  h.files.set("/proc/600/cgroup", "0::/system.slice/nginx.service\n");
  // status has its own view of a second listener on the port, and says so; the take-over holds.
  assertStringIncludes((await ctl(h, ["adopt"])).lines.join("\n"), "adopt complete");
  assertAdopted(h);
  // It does not pass for the old n8n either.
  h.crashes.add("old");
  assertEquals((await ctl(h, ["adopt", "--undo"])).code, 1);
  assertAdopted(h);
});

test("the undo asks for the files that the old unit reads its settings from", async () => {
  const h = await adoptHost({ ...MEASURED_HOST });
  h.shows.set("EnvironmentFiles", "/etc/default/n8n (ignore_errors=no)\nEnvironmentFiles=/etc/maybe (ignore_errors=yes)\nEnvironmentFiles=/etc/x/*.env (ignore_errors=no)");
  const { lines } = await ctl(h, ["adopt"]);
  assertStringIncludes(lines.join("\n"), "/etc/default/n8n (it still holds the old n8n's settings, maybe its database password and key)");
  h.files.delete("/etc/default/n8n");
  h.files.delete(`${COPY}/env/etc/default/n8n`);
  const before = h.changes.length;
  const undo = await ctl(h, ["adopt", "--undo"]);
  assertEquals(undo.code, 1);
  assertEquals(undo.lines.filter((l) => l.includes("is missing")), ["ERROR preflight: /etc/default/n8n is missing, which the old n8n needs"]);
  assertEquals(h.changes.length, before);
  assertEquals(h.running(), "ctl");
});

test("a settings file of the old unit is in the safety copy, and the undo puts a missing one back", async () => {
  const h = await adoptHost(MEASURED_HOST);
  h.fileOptions.set("/etc/default/n8n", { mode: 0o640, owner: "root:n8n" });
  const { all } = await ctl(h, ["adopt"]);
  const kept = `${COPY}/env/etc/default/n8n`;
  assertEquals([h.files.get(kept), h.fileOptions.get(kept)], [ENV_FILE, { mode: 0o600, owner: "root:root" }]);
  h.files.delete("/etc/default/n8n");
  const dry = await ctl(h, ["adopt", "--undo", "--dry-run"]);
  assertEquals(dry.code, 0);
  assertStringIncludes(dry.lines.join("\n"), `/etc/default/n8n is missing and would come back from ${kept}`);
  assert(!h.files.has("/etc/default/n8n"));
  const undo = await ctl(h, ["adopt", "--undo"]);
  assertEquals(undo.code, 0, undo.lines.join("\n"));
  assertStringIncludes(undo.lines.join("\n"), `/etc/default/n8n was missing and is back, from ${kept}`);
  assertEquals(h.files.get("/etc/default/n8n"), ENV_FILE);
  assertEquals(h.fileOptions.get("/etc/default/n8n"), { mode: 0o640, owner: "root:n8n" });
  assertBack(h, "/home/n8n");
  noSecret(h, [...all, ...undo.all]);
});

test("a settings file that cannot be put back leaves n8c ctl's n8n running", async () => {
  const h = await adoptHost(MEASURED_HOST);
  await ctl(h, ["adopt"]);
  h.files.delete("/etc/default/n8n");
  h.failing = /^write \/etc\/default\/n8n/;
  const { code, lines } = await ctl(h, ["adopt", "--undo"]);
  assertEquals(code, 1);
  assertStringIncludes(lines.join("\n"), "n8n runs from n8c ctl's n8n.service as before");
  assertAdopted(h);
});

test("a settings file that is gone when the run fails comes back, also by hand", async () => {
  const h = await adoptHost(MEASURED_HOST);
  h.failing = /^(cp |systemctl start n8n.service)/;
  const { lines } = await ctl(h, ["adopt"]);
  assertStringIncludes(
    lines.join("\n"),
    "[ -d /etc/default ] || install -d -m 700 -o root -g root /etc/default; install -m 644 -o root -g root " +
      `${COPY}/env/etc/default/n8n /etc/default/n8n`,
  );
});

test("only what failed is an error line after an automatic way back", async () => {
  const h = await adoptHost();
  h.failing = /^cp /;
  const { lines } = await ctl(h, ["adopt"]);
  const errors = lines.filter((l) => l.startsWith("ERROR"));
  assertEquals(errors.length, 1, errors.join("\n"));
  assertStringIncludes(errors[0], 'adopt failed at "copy ');
  assert(lines.includes("the old n8n runs again from n8n-hand.service"));
});

test("the lines about what is left name the backup units, and folders only when they were there", async () => {
  const h = await adoptHost(MEASURED_HOST);
  await ctl(h, ["adopt"]);
  const said = (await ctl(h, ["adopt", "--undo"])).lines.join("\n");
  assertStringIncludes(said, "n8nctl-backup.service and n8nctl-backup.timer (disabled; the state file still names backupTimer)");
  assertStringIncludes(said, "the Ubuntu package postgresql-contrib, which adopt added");
  assert(!said.includes("the rights"), said);
  assert(!said.includes("put the owner and mode of"), said);
  const g = await adoptHost();
  g.dirs.set("/etc/n8n", { mode: 0o755, owner: "root:root" });
  await ctl(g, ["adopt"]);
  assertStringIncludes((await ctl(g, ["adopt", "--undo"])).lines.join("\n"), "put the owner and mode of /etc/n8n back");
});

test("a copy kept from an undone adoption is outside what backup archives, and is named", async () => {
  const again = async (exdev: boolean) => {
    const h = await adoptHost();
    await ctl(h, ["adopt"]);
    await ctl(h, ["adopt", "--undo"]);
    h.now = new Date("2026-12-14T03:00:00Z");
    if (exdev) {
      const rename = h.rename.bind(h);
      h.rename = (from, to) =>
        to.startsWith("/var/lib/n8n-before-adopt/")
          ? Promise.reject(Object.assign(new Error("cross-device link"), { code: "EXDEV" }))
          : rename(from, to);
    }
    const { code, lines } = await ctl(h, ["adopt"]);
    assertEquals(code, 0, lines.join("\n"));
    return { h, said: lines.join("\n"), undo: (await ctl(h, ["adopt", "--undo"])).lines.join("\n") };
  };
  const { h, said, undo } = await again(false);
  const kept = "/var/lib/n8n-before-adopt/20261214T030000Z";
  assertEquals(h.dirs.get("/var/lib/n8n-before-adopt"), { mode: 0o700, owner: "root:root" });
  assertStringIncludes(said, `and in no backup: ${kept}; it can hold the only copy`);
  assertStringIncludes(undo, `rm -rf ${kept}`);
  // /var/lib/n8n on a file system of its own: a rename into another one is not possible.
  const other = await again(true);
  assertStringIncludes(other.said, "in every backup: /var/lib/n8n/.n8n.before-adopt-20261214T030000Z; it can hold the only copy");
  assertStringIncludes(other.undo, "rm -rf /var/lib/n8n/.n8n.before-adopt-20261214T030000Z");
});

test("a take-over whose safety copy was deleted can still be finished", async () => {
  const whole = await adoptHost(MEASURED_HOST);
  await ctl(whole, ["adopt"]);
  const h = await adoptHost(MEASURED_HOST);
  h.dieAt = whole.changes.indexOf("systemctl enable --now n8n.service");
  await ctl(h, ["adopt"]);
  h.dieAt = Infinity;
  for (const m of [h.files, h.dirs]) for (const p of [...m.keys()]) if (p.startsWith(COPY) || p.includes("n8c-adopt-old")) m.delete(p);
  const undo = await ctl(h, ["adopt", "--undo"]);
  assertStringIncludes(undo.lines.join("\n"), "to have n8c ctl's n8n run instead: sudo n8c ctl adopt");
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 0, lines.join("\n"));
  assertStringIncludes(lines.join("\n"), `the safety copy ${COPY} is gone`);
  assertAdopted(h);
});

test("the plan and the closing lines of the measured host", async () => {
  const h = await adoptHost(MEASURED_HOST);
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 0, lines.join("\n"));
  const said = lines.join("\n");
  assertStringIncludes(said, "Postgres: apt adds the package postgresql-contrib and changes no other, while the old n8n still runs");
  assertStringIncludes(said, "memory limits: none now -> high ");
  assertStringIncludes(said, "the unit file (in the safety copy), /etc/default/n8n, every other database");
  const at = (s: string) => h.changes.findIndex((c) => c.includes(s));
  assert(at("apt-get") > 0 && at("apt-get") < at("systemctl stop n8n.service"));
  assertStringIncludes(h.changes.find((c) => c.includes("install -y"))!, "install -y postgresql-contrib");
  assert(!h.files.has("/etc/apt/sources.list.d/nodesource.list"));
});

test("the way back names the rights and the owner that the database lost", async () => {
  const h = await adoptHost();
  h.role.superuser = 1;
  h.role.createdb = 1;
  h.dbOwner = "postgres";
  const plan = (await ctl(h, ["adopt"])).lines.join("\n");
  assertStringIncludes(plan, 'to give them back: ALTER ROLE "n8n_user" SUPERUSER CREATEDB;');
  const said = (await ctl(h, ["adopt", "--undo"])).lines.join("\n");
  assertStringIncludes(said, 'lost (SUPERUSER, CREATEDB); to give them back: ALTER ROLE "n8n_user" SUPERUSER CREATEDB;');
  assertStringIncludes(said, 'ALTER DATABASE "n8n" OWNER TO "postgres";');
});

test("the line that gives the database its old owner back comes with one for the role's own rights", async () => {
  const owner = 'run this line and the next one: ALTER DATABASE "n8n" OWNER TO "postgres";';
  const after = (lines: string[]) => lines[lines.findIndex((l) => l.endsWith(owner)) + 1];
  for (const [has, grant] of [["1 1 1", "CONNECT, CREATE, TEMPORARY"], ["1 0 1", "CONNECT, TEMPORARY"]]) {
    const h = await adoptHost();
    h.dbOwner = "postgres";
    h.dbRights = has;
    await ctl(h, ["adopt"]);
    assertEquals(h.state().adoption.databaseRights, grant.split(", "));
    const { lines } = await ctl(h, ["adopt", "--undo"]);
    assertStringIncludes(after(lines), "without them n8n may not log in");
    assert(after(lines).endsWith(`: GRANT ${grant} ON DATABASE "n8n" TO "n8n_user";`), after(lines));
    // The owner stays n8n's role, so only the record still knows what it had.
    h.now = new Date("2026-12-14T03:00:00Z");
    await ctl(h, ["adopt"]);
    assertEquals(h.state().adoption.databaseRights, grant.split(", "));
    assert(after((await ctl(h, ["adopt", "--undo"])).lines).includes(`GRANT ${grant} ON`));
  }
  // An adoption that 0.9.0 recorded.
  const h = await adoptHost();
  h.dbOwner = "postgres";
  await ctl(h, ["adopt"]);
  const state = h.state();
  delete state.adoption.databaseRights;
  h.files.set(STATE_PATH, JSON.stringify(state));
  const line = after((await ctl(h, ["adopt", "--undo"])).lines);
  assertStringIncludes(line, "may be more than it had");
  assert(line.endsWith(': GRANT ALL PRIVILEGES ON DATABASE "n8n" TO "n8n_user";'), line);
  // A role without a right of its own needs no second line.
  const none = await adoptHost();
  none.dbOwner = "postgres";
  none.dbRights = "0 0 0";
  await ctl(none, ["adopt"]);
  const said = (await ctl(none, ["adopt", "--undo"])).lines.join("\n");
  assertStringIncludes(said, 'to set it back: ALTER DATABASE "n8n" OWNER TO "postgres";');
  assert(!said.includes("GRANT"), said);
});

test("the undo names the swap file and the first pg_hba.conf when n8c made them", async () => {
  const h = await adoptHost({ yaml: adoptYaml((r) => r.system.swapSize = "4G") });
  h.on(/^(fallocate|mkswap|swapon) /);
  const run = h.run.bind(h);
  h.run = async (cmd, args, opts) => {
    const res = await run(cmd, args, opts);
    if (cmd === "swapon") h.files.set("/proc/swaps", "Filename\tType\tSize\tUsed\tPriority\n/swapfile\tfile\t4194300\t0\t-2\n");
    return res;
  };
  await ctl(h, ["adopt"]);
  assert(h.files.has("/swapfile") && h.files.get("/etc/fstab")!.includes("/swapfile"));
  const said = (await ctl(h, ["adopt", "--undo"])).lines.join("\n");
  assertStringIncludes(said, "  the swap file /swapfile, which n8c made: swapoff /swapfile && rm -f /swapfile, and take its line out of /etc/fstab");
  assertStringIncludes(said, `  ${HBA}.n8nctl-orig (pg_hba.conf from before n8c first changed it): rm -f ${HBA}.n8nctl-orig`);
  // Nothing of it when somebody else made the swap file, and the rules were there.
  const g = await adoptHost();
  g.files.set("/swapfile", "x");
  g.files.set(HBA, h.files.get(HBA)!);
  await ctl(g, ["adopt"]);
  const other = (await ctl(g, ["adopt", "--undo"])).lines.join("\n");
  assert(!other.includes("swap") && !other.includes("n8nctl-orig"), other);
});

test("a settings file that never existed is not named as left behind", async () => {
  const h = await adoptHost();
  h.shows.set("EnvironmentFiles", "/etc/default/n8n (ignore_errors=yes)");
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 0, lines.join("\n"));
  assertEquals(h.state().adoption.envFiles[0].kept, null);
  assert(!lines.join("\n").includes("/etc/default/n8n"), lines.join("\n"));
});

test("the undo names the database of the take-over when Postgres is down and the config has another", async () => {
  const h = await adoptHost();
  await ctl(h, ["adopt"]);
  h.files.set(DEFAULT_CONFIG_PATH, adoptYaml((r) => r.postgres.database = "flows"));
  h.on(/^psql /, { code: 2, stderr: "could not connect" });
  const said = (await ctl(h, ["adopt", "--undo"])).lines.join("\n");
  assertStringIncludes(said, "nothing that n8n stored in n8n is lost");
});

test("a folder that a setting of the new n8n points into is not called unused", async () => {
  const pkg = "/usr/local/lib/node_modules/n8n";
  const h = await adoptHost({ pkg, yaml: adoptYaml((r) => r.n8n.env.N8N_CUSTOM_EXTENSIONS = `/srv/ext;${pkg}/ext`) });
  const { lines } = await ctl(h, ["adopt"]);
  const said = lines.join("\n");
  assertStringIncludes(said, "N8N_CUSTOM_EXTENSIONS holds a path: the user n8n must be able to read it there");
  const unused = lines.find((l) => l.startsWith("no longer used"))!;
  assertStringIncludes(unused, "/home/node/.n8n");
  assert(!unused.includes(pkg), unused);
});

test("a home that cannot be set again does not keep n8c ctl's n8n from coming back", async () => {
  const h = await adoptHost(USER_N8N);
  await ctl(h, ["adopt"]);
  h.crashes.add("old");
  h.failing = /^usermod -d \/var\/lib\/n8n /;
  const { code, lines } = await ctl(h, ["adopt", "--undo"]);
  assertEquals([code, h.running(), h.files.has(MARK)], [1, "ctl", true]);
  assertStringIncludes(lines.join("\n"), "the home of the user n8n could not be set to /var/lib/n8n");
  assertStringIncludes(lines.join("\n"), "run `sudo n8c ctl adopt` to finish");
  h.failing = null;
  assertEquals((await ctl(h, ["adopt"])).code, 0);
  assertAdopted(h);
});

/** A config that asks for no automatic backups. */
const BY_HAND = adoptYaml((r) => withoutBackupDefaults(r as { backup: Record<string, unknown> }));
const TIMER_FILES = [`/etc/systemd/system/${TIMER}`, "/etc/systemd/system/n8nctl-backup.service"];
const timerCalls = (h: AdoptHost) => h.changes.filter((c) => c.includes("n8nctl-backup"));

test("without backup.schedule adopt and its undo have no timer step and touch no timer", async () => {
  const h = await adoptHost({ yaml: BY_HAND });
  const plan = await ctl(h, ["adopt", "--dry-run"]);
  assertEquals(plan.code, 0, plan.lines.join("\n"));
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 0, lines.join("\n"));
  assert(lines.includes("OK   newest backup              no backups; backup.schedule is not set"));
  assertEquals(h.running(), "ctl");
  assertEquals(h.state().components.backupTimer, undefined);
  // The safety copy needs the folder, schedule or not.
  assert(h.files.has(`${COPY}/db.dump`));
  const dry = await ctl(h, ["adopt", "--undo", "--dry-run"]);
  const undo = await ctl(h, ["adopt", "--undo"]);
  assertEquals(undo.code, 0, undo.lines.join("\n"));
  assertBack(h, "/home/node");
  for (const said of [plan, dry, undo]) {
    assert(!said.lines.some((l) => l.includes("timer")), said.lines.join("\n"));
  }
  assertEquals(timerCalls(h), []);
});

test("without backup.schedule a failed adopt and a failed undo go back without a timer", async () => {
  const h = await adoptHost({ yaml: BY_HAND });
  h.failing = /^cp /;
  assertEquals((await ctl(h, ["adopt"])).code, 1);
  assertBack(h, "/home/node");
  h.failing = null;
  h.now = new Date("2026-12-14T03:00:00Z"); // the first safety copy keeps its name
  assertEquals((await ctl(h, ["adopt"])).code, 0);
  // The old n8n does not listen any more, so the undo ends with n8c ctl's n8n again.
  h.ready.old = false;
  const { code, lines } = await ctl(h, ["adopt", "--undo"]);
  assertEquals(code, 1);
  assertEquals(h.running(), "ctl");
  assert(lines.includes("run   enable n8n.service"), lines.join("\n"));
  assertEquals(timerCalls(h), []);
  assertEquals(h.violations, []);
});

test("a host adopted with a schedule goes back when the config has none any more", async () => {
  const h = await adoptHost();
  await ctl(h, ["adopt"]);
  h.files.set(DEFAULT_CONFIG_PATH, BY_HAND);
  const dry = await ctl(h, ["adopt", "--undo", "--dry-run"]);
  assert(dry.lines.includes(`would disable ${TIMER}`), dry.lines.join("\n"));
  const { code, lines } = await ctl(h, ["adopt", "--undo"]);
  assertEquals(code, 0, lines.join("\n"));
  assertBack(h, "/home/node");
  assertEquals(h.units.get(TIMER), { active: false, enabled: false });
  // The next take-over, still without a schedule, removes what the first one left.
  h.now = new Date("2026-12-14T03:00:00Z");
  assertEquals((await ctl(h, ["adopt"])).code, 0);
  assertEquals(TIMER_FILES.map((p) => h.files.has(p)), [false, false]);
  assertEquals(h.units.get(TIMER), { active: false, enabled: false });
});

test("install on a host of n8c 0.9.2 has nothing to do, and without the schedule one step", async () => {
  const h = await adoptHost();
  await ctl(h, ["adopt"]);
  // What 0.9.2 wrote, to the letter.
  h.files.set(TIMER_FILES[0], "# Managed by n8nctl.\n[Unit]\nDescription=Scheduled n8nctl backup\n\n[Timer]\n" +
    "OnCalendar=*-*-* 02:30:00\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n");
  h.files.set(TIMER_FILES[1], "# Managed by n8nctl.\n[Unit]\nDescription=n8nctl backup of n8n, Postgres and qdrant\n\n" +
    "[Service]\nType=oneshot\nExecStart=/usr/local/bin/n8c ctl backup --config /etc/n8nctl/config.yaml\n" +
    "Nice=10\nIOSchedulingClass=idle\n");
  const same = await ctl(h, ["install", "--dry-run"]);
  assertStringIncludes(same.lines.at(-1)!, "dry run: 0 steps would run");
  h.files.set(DEFAULT_CONFIG_PATH, BY_HAND);
  const off = await ctl(h, ["install", "--dry-run"]);
  assertEquals(off.lines.filter((l) => l.startsWith("would ")), [
    `would backup timer off: ${TIMER_FILES[0]} is there, but the config has no backup.schedule`,
  ]);
  assertEquals((await ctl(h, ["install"])).code, 0);
  assertEquals(TIMER_FILES.map((p) => h.files.has(p)), [false, false]);
  assertStringIncludes((await ctl(h, ["install", "--dry-run"])).lines.at(-1)!, "dry run: 0 steps would run");
});
