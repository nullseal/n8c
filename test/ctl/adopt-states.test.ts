/**
 * What `adopt` and `adopt --undo` do from each state an adoption can be in, above all around the undo
 * of one that had finished: n8n has written into its new folder since, so nothing may copy over it.
 */
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "./helpers/assert.ts";
import {
  adoptHost,
  type AdoptHost,
  adoptYaml,
  assertAdopted,
  assertBack,
  byHand,
  COPY,
  ctl,
  CTL_UNIT,
  type HostOptions,
  HOSTS,
  MARK,
  MEASURED_HOST,
  noSecret,
  shell,
  USER_N8N,
} from "./helpers/adopt-host.ts";
import { DEFAULT_CONFIG_PATH } from "../../src/ctl/core/config.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";

const NEW = "/var/lib/n8n/.n8n/binaryData/since";
const SINCE = "written by n8c ctl's n8n since the take-over";
const OLD_SINCE = "written by the old n8n";
const LATER = new Date("2026-12-14T03:00:00Z");
/** One old unit of another name, and one that shares its name with ctl's. */
const TWO: [string, HostOptions][] = [["another name", USER_N8N], ["n8n.service", { ...USER_N8N, unit: "n8n.service", dropIn: true }]];

const inPlace = (h: AdoptHost) => h.oldHome === "/var/lib/n8n";

/** Adopted for a while: n8n has written a file since. */
async function adopted(host: HostOptions): Promise<AdoptHost> {
  const h = await adoptHost(host);
  assertEquals((await ctl(h, ["adopt"])).code, 0);
  h.files.set(NEW, SINCE);
  h.changes = [];
  return h;
}

const failAt = (h: AdoptHost, i: number) => {
  h.failing = /./;
  Object.defineProperty(h, "failTimes", { configurable: true, get: () => h.changes.length === i ? 1 : 0, set: () => {} });
};
/** "late": a program did its work and reported a failure, as one that ran into its time limit may have. */
const FAULTS = ["kill", "fail", "full", "late"] as const;
type Fault = typeof FAULTS[number];
function fault(h: AdoptHost, how: Fault, i: number): void {
  if (how === "kill") h.dieAt = h.changes.length + i;
  else if (how === "fail") failAt(h, h.changes.length + i);
  else if (how === "late") h.lateAt = h.changes.length + i;
  else h.fullFrom = h.changes.length + i;
}
/** The host afterwards, without the fault. */
function healed(h: AdoptHost): AdoptHost {
  const c = h.clone();
  c.now = LATER;
  c.crashes.clear();
  return c;
}

/** What n8n wrote on either side is where it was, and ctl's n8n never got the old folder's files. */
function assertKept(h: AdoptHost, at: string) {
  assertEquals(h.files.get(NEW), SINCE, `${at}: a file written since the take-over`);
  const old = `${h.oldHome}/.n8n/later`;
  if (h.files.has(old)) assertEquals(h.files.get(old), OLD_SINCE, at);
  if (!inPlace(h)) assert(!h.files.has("/var/lib/n8n/.n8n/later"), `${at}: nothing is copied`);
  assert(![...h.files.keys()].some((p) => p.startsWith("/var/lib/n8n-before-adopt")), `${at}: nothing is moved aside`);
}

/** The lines to run by hand do what they say, exactly as printed, also twice, and both commands go on. */
async function assertByHand(h: AdoptHost, at: string, said: string) {
  const lines = byHand(said.split("\n"));
  if (lines.length === 0) return;
  for (const then of [["adopt"], ["adopt", "--undo"]]) {
    const c = healed(h);
    await shell(c, lines);
    const what = `${at}: by hand\n${lines.join("\n")}`;
    assertEquals(c.violations, [], what);
    assert(c.running() !== null, `${what}\nno n8n runs`);
    const who = c.running();
    await shell(c, lines);
    assertEquals([c.running(), c.violations], [who, []], `${what}\ntwice`);
    if (c.oldUnit !== "n8n.service") {
      assert(!(c.units.get(c.oldUnit)?.enabled && c.units.get("n8n.service")?.enabled), `${what}\ntwo enabled`);
    }
    if (!c.files.has(MARK)) return;
    const res = await ctl(c, then);
    assertEquals(res.code, 0, `${what}\nthen ${then.join(" ")}\n${res.lines.join("\n")}`);
    if (then.length === 1) assertAdopted(c, what);
    else assertBack(c, c.oldHome, what);
  }
}

/** What holds after every command, whatever failed in it. */
async function assertSane(h: AdoptHost, at: string, said: string, how = "fail") {
  assertEquals(h.violations, [], `${at}\n${said}`);
  if (h.oldUnit !== "n8n.service") {
    assert(!(h.units.get(h.oldUnit)?.enabled && h.units.get("n8n.service")?.enabled), `${at}: two units enabled\n${said}`);
  }
  if (how !== "kill" && h.running() === null) assertStringIncludes(said, "run as root, in this order", at);
  await assertByHand(h, at, said);
  const { components, adoption } = h.state();
  if (how === "kill" && h.files.has(MARK)) return;
  if (!h.files.has(MARK)) {
    const ctls = Boolean(components.n8n && components.postgres && adoption);
    assertEquals(h.running(), ctls ? "ctl" : "old", `${at}: no mark, and the record and the unit differ\n${said}`);
  } else {
    const c = healed(h);
    const { code, lines } = await ctl(c, ["install"]);
    assertEquals([code, c.changes], [1, []], `${at}: install refuses\n${lines.join("\n")}`);
  }
}

// ------------------------------------------------------------------ rule 3

for (const [name, host] of TWO) {
  test(`an undo that cannot write its mark changes nothing: ${name}`, async () => {
    const all = await adopted(host);
    for (const how of ["full", "fail"] as const) {
      const h = all.clone();
      if (how === "full") h.fullFrom = 1;
      else h.failing = /^write \/var\/lib\/n8nctl\/pending\/adopt/;
      const { code, lines } = await ctl(h, ["adopt", "--undo"]);
      const said = lines.join("\n");
      assertEquals(code, 1);
      assertStringIncludes(said, "the undo could not be recorded");
      assertEquals(lines.at(-1), "ERROR adopt --undo stopped before changing anything");
      assertAdopted(h);
      assert(!h.changes.some((c) => c.startsWith("systemctl")), h.changes.join("\n"));
    }
    // Written, but not flushed: the mark does not stay for an undo that never was.
    const h = all.clone();
    h.failing = /^sync /;
    assertEquals((await ctl(h, ["adopt", "--undo"])).code, 1);
    assertAdopted(h);
  });
}

// ------------------------------------------------------------------ rules 3 and 7

for (const [name, host] of HOSTS) {
  test(`whatever goes wrong in the undo of a finished adoption, both commands go on: ${name}`, async () => {
    const start = await adopted(host);
    const whole = start.clone();
    assertEquals((await ctl(whole, ["adopt", "--undo"])).code, 0);
    assertBack(whole, whole.oldHome);
    for (const how of FAULTS) {
      for (let i = 1; i <= whole.changes.length; i++) {
        const h = start.clone();
        fault(h, how, i);
        const { lines, all } = await ctl(h, ["adopt", "--undo"]);
        noSecret(h, all);
        const at = `${how} ${i} ${whole.changes[i - 1]}`;
        await assertSane(h, at, lines.join("\n"), how);
        if (h.running() === "old") h.files.set(`${h.oldHome}/.n8n/later`, OLD_SINCE);
        assertKept(h, at);
        const marked = h.files.has(MARK);
        for (const then of [["adopt"], ["adopt", "--undo"]]) {
          const c = healed(h);
          const res = await ctl(c, then);
          const what = `${at}, then ${then.join(" ")}\n${res.lines.join("\n")}`;
          noSecret(c, res.all);
          if (!marked && h.running() === "old") continue; // the undo had finished: a new adoption, or nothing
          assertEquals(res.code, 0, what);
          if (then.length === 1) assertAdopted(c, what);
          else assertBack(c, c.oldHome, what);
          assertKept(c, what);
          if (then.length === 1) assertEquals((await ctl(c, ["install", "--dry-run"])).code, 0, what);
        }
      }
    }
  });
}

// ------------------------------------------------------------------ rules 4 and 5

/** Hosts whose undo of a finished adoption stopped at a few points that differ. */
async function halfUndone(host: HostOptions): Promise<[string, AdoptHost][]> {
  const start = await adopted(host);
  const whole = start.clone();
  await ctl(whole, ["adopt", "--undo"]);
  const at = (re: RegExp) => whole.changes.findIndex((c) => re.test(c)) + 1;
  const out: [string, AdoptHost][] = [];
  for (const [what, i] of [
    ["ctl's n8n stopped", at(/^systemctl disable n8n.service/)],
    ["the old unit in its place", at(/^usermod/)],
    ["the old n8n started", at(/^systemctl start/)],
    ["the record cleared", at(/^write .*state.json/)],
    ["all but the mark", whole.changes.length - 1 - Number(/^sync/.test(whole.changes.at(-1)!))],
  ] as const) {
    assert(i > 0, what);
    const h = start.clone();
    h.dieAt = i;
    await ctl(h, ["adopt", "--undo"]);
    assert(h.files.has(MARK), what);
    if (h.running() === "old") h.files.set(`${h.oldHome}/.n8n/later`, OLD_SINCE);
    out.push([what, healed(h)]);
  }
  // The old n8n that failed, and ctl's n8n that runs although the mark stayed.
  const broken = start.clone();
  broken.crashes.add("old");
  broken.failing = /^remove \/var\/lib\/n8nctl\/pending\/adopt/;
  await ctl(broken, ["adopt", "--undo"]);
  assertEquals([broken.running(), broken.failed.has(broken.oldUnit) || broken.oldUnit === "n8n.service"], ["ctl", true]);
  assert(broken.files.has(MARK));
  out.push(["ctl's n8n runs, the mark stayed", healed(broken)]);
  return out;
}

for (const [name, host] of TWO) {
  test(`adopt from a cut-off undo that is cut off or fails itself, then both commands: ${name}`, async () => {
    for (const [state, half] of await halfUndone(host)) {
      const whole = half.clone();
      const done = await ctl(whole, ["adopt"]);
      assertEquals(done.code, 0, `${state}\n${done.lines.join("\n")}`);
      assertAdopted(whole, state);
      assertKept(whole, state);
      assert(!whole.changes.some((c) => /^(cp|chown -Rh|pg_dump) /.test(c)), whole.changes.join("\n"));
      assert(!whole.changes.includes("systemctl start n8n-hand.service"));
      for (const how of FAULTS) {
        for (let i = 1; i <= whole.changes.length; i++) {
          const h = half.clone();
          fault(h, how, i);
          const { lines, all } = await ctl(h, ["adopt"]);
          const at = `${state}: ${how} ${i} ${whole.changes[i - 1]}`;
          noSecret(h, all);
          await assertSane(h, at, lines.join("\n"), how);
          assert(!h.changes.some((c) => c === "systemctl start n8n-hand.service"), `${at}: adopt never starts the old n8n`);
          assertKept(h, at);
          for (const then of [["adopt"], ["adopt", "--undo"]]) {
            const c = healed(h);
            const res = await ctl(c, then);
            const what = `${at}, then ${then.join(" ")}\n${res.lines.join("\n")}`;
            assertEquals(res.code, 0, what);
            if (then.length === 1) assertAdopted(c, what);
            else assertBack(c, c.oldHome, what);
            assertKept(c, what);
          }
        }
      }
    }
  });

  test(`a second undo tries the old n8n again and puts n8c ctl's back when it fails: ${name}`, async () => {
    for (const [state, half] of await halfUndone(host)) {
      const h = half.clone();
      h.crashes.add("old");
      // It may run already, from before the cut.
      for (const [unit, u] of h.units) if (h.running() === "old" && unit === h.oldUnit) u.active = false;
      const { code, lines } = await ctl(h, ["adopt", "--undo"]);
      const said = lines.join("\n");
      assertEquals(code, 1, state);
      assertStringIncludes(said, "adopt --undo failed; n8n runs from n8c ctl's n8n.service as before", state);
      assertAdopted(h, `${state}\n${said}`);
      assertKept(h, state);
      h.crashes.clear();
      assertEquals((await ctl(h, ["adopt", "--undo"])).code, 0, state);
      assertBack(h, h.oldHome, state);
    }
  });

  test(`neither n8n comes up: by-hand lines, the mark, and both commands later: ${name}`, async () => {
    for (const argv of [["adopt"], ["adopt", "--undo"]]) {
      const [, half] = (await halfUndone(host))[1];
      half.crashes = new Set(["old", "ctl"]);
      const { code, lines } = await ctl(half, argv);
      const said = lines.join("\n");
      assertEquals([code, half.running(), half.files.has(MARK)], [1, null, true], said);
      await assertSane(half, argv.join(" "), said);
      assertStringIncludes(said, "systemctl enable --now n8n.service");
      if (argv.length === 1) assert(!half.changes.includes(`systemctl start ${half.oldUnit}`) || half.oldUnit === "n8n.service");
      for (const then of [["adopt"], ["adopt", "--undo"]]) {
        const c = healed(half);
        c.crashes.clear();
        assertEquals((await ctl(c, then)).code, 0, then.join(" "));
        assertKept(c, then.join(" "));
      }
    }
  });
}

test("adopt from a cut-off undo does not compare the config with the day of the take-over", async () => {
  for (const [name, host] of TWO) {
    const [, h] = (await halfUndone(host))[2];
    h.files.set(DEFAULT_CONFIG_PATH, adoptYaml((r) => {
      r.n8n.domain = "flows.example.test";
      r.n8n.version = "2.50.0";
      r.n8n.port = 5999; // not installed yet: n8n still listens on the port of its env file
    }));
    const { code, lines } = await ctl(h, ["adopt"]);
    assertEquals(code, 0, `${name}\n${lines.join("\n")}`);
    assertAdopted(h, name);
    assertStringIncludes(lines.join("\n"), `what the old n8n wrote into /home/n8n/.n8n since the undo began stays there and is not carried`);
  }
});

test("adopt from a cut-off undo says what it will do, and refuses when n8c ctl's n8n cannot run", async () => {
  const [, h] = (await halfUndone(USER_N8N))[2];
  const dry = await ctl(h, ["adopt", "--dry-run"]);
  assertEquals([dry.code, h.changes], [0, []]);
  assertStringIncludes(dry.lines.join("\n"), "copies nothing");
  assertStringIncludes(dry.lines.join("\n"), "pgrep");
  assert(!dry.lines.join("\n").includes("would copy"));
  h.files.delete("/usr/bin/n8n");
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals([code, h.changes, h.running()], [1, [], "old"]);
  assertStringIncludes(lines.join("\n"), "/usr/bin/n8n is missing, which n8c ctl's n8n needs");
});

test("adopt from a cut-off undo, when the old n8n failed and when its unit is gone", async () => {
  for (const [name, host] of TWO) {
    const [, h] = (await halfUndone(host))[2];
    h.units.get(h.oldUnit)!.active = false;
    h.failed.add(h.oldUnit);
    if (h.oldUnit !== "n8n.service") h.files.delete(`/etc/systemd/system/${h.oldUnit}`);
    h.files.delete(`${COPY}/unit/etc/systemd/system/${h.oldUnit}`);
    assertEquals((await ctl(h, ["adopt"])).code, 0, name);
    assertEquals(h.running(), "ctl", name);
    assertKept(h, name);
  }
});

test("a mark that outlived the record of a finished adoption leads to n8c ctl's n8n, without a copy", async () => {
  const whole = await adoptHost();
  await ctl(whole, ["adopt"]);
  const h = await adoptHost();
  // Killed right before the mark goes; n8n then ran for days.
  h.dieAt = whole.changes.indexOf(`remove ${MARK}`);
  await ctl(h, ["adopt"]);
  h.dieAt = Infinity;
  assert(h.files.has(MARK) && h.state().adoption);
  h.files.set(NEW, SINCE);
  h.failed.add(h.oldUnit);
  h.files.set(DEFAULT_CONFIG_PATH, adoptYaml((r) => r.n8n.domain = "flows.example.test"));
  assertEquals((await ctl(h, ["adopt"])).code, 0);
  assertAdopted(h);
  assertKept(h, "adopt");
});

// ------------------------------------------------------------------ rules 1, 2 and 6

test("a first run whose old unit ended failed on its stop is finished, wherever it was cut off", async () => {
  for (const [name, host] of TWO) {
    const start = await adoptHost(host);
    start.failsOnStop.add(start.oldUnit);
    const whole = start.clone();
    whole.failsOnStop.add(whole.oldUnit);
    assertEquals((await ctl(whole, ["adopt"])).code, 0, name);
    for (let i = whole.changes.indexOf(`systemctl stop ${whole.oldUnit}`) + 1; i < whole.changes.length; i++) {
      const h = start.clone();
      h.failsOnStop.add(h.oldUnit);
      h.dieAt = i;
      await ctl(h, ["adopt"]);
      if (!h.files.has(MARK)) continue;
      const c = healed(h);
      const { code, lines } = await ctl(c, ["adopt"]);
      assertEquals(code, 0, `${name} after ${whole.changes[i - 1]}\n${lines.join("\n")}`);
      assertAdopted(c, name);
    }
  }
});

test("adopt after a cut-off undo of an unfinished adoption copies the old folder again", async () => {
  for (const [name, host] of TWO) {
    const whole = await adoptHost(host);
    await ctl(whole, ["adopt"]);
    const h = await adoptHost(host);
    h.dieAt = whole.changes.indexOf("systemctl enable --now n8n.service") + 1;
    await ctl(h, ["adopt"]);
    h.dieAt = Infinity;
    // The old n8n runs again and writes; the undo cannot clear its record, and the old n8n fails later.
    h.failing = /^write .*state.json/;
    assertEquals((await ctl(h, ["adopt", "--undo"])).code, 1, name);
    assert(h.files.has(MARK), name);
    assertEquals(h.running(), "old", name);
    h.failing = null;
    h.files.set("/home/n8n/.n8n/later", OLD_SINCE);
    h.units.get(h.oldUnit)!.active = false;
    h.failed.add(h.oldUnit);
    h.now = LATER;
    assertEquals((await ctl(h, ["adopt"])).code, 0, name);
    assertAdopted(h, name);
    assertEquals(h.files.get("/var/lib/n8n/.n8n/later"), OLD_SINCE, name);
  }
});

// ------------------------------------------------------------------ the other findings

test("no program runs without a time limit while n8n is down", async () => {
  for (const [name, host] of HOSTS) {
    const h = await adopted({ ...host });
    assertEquals(h.unlimited, [], `adopt: ${name}`);
    const back = h.clone();
    assertEquals((await ctl(back, ["adopt", "--undo"])).code, 0);
    assertEquals(back.unlimited, [], `undo: ${name}`);
  }
  for (const [name, host] of TWO) {
    const [, half] = (await halfUndone(host))[2];
    assertEquals((await ctl(half, ["adopt"])).code, 0);
    assertEquals(half.unlimited, [], `adopt from an undo: ${name}`);
  }
});

test("a program that runs into its time limit counts as failed", async () => {
  const h = await adoptHost();
  h.on("systemctl stop n8n-hand.service", { code: 0, timedOut: true });
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals([code, h.running(), h.files.has(MARK)], [1, "old", false], lines.join("\n"));
  assertStringIncludes(lines.join("\n"), "timed out");
});

test("the other commands name both ways out of a cut-off undo", async () => {
  const [, finished] = (await halfUndone(USER_N8N))[2];
  const said = (await ctl(finished, ["install"])).lines.join("\n");
  assertStringIncludes(said, "or `sudo n8c ctl adopt` to stay with n8c ctl's n8n");
  const first = JSON.parse(finished.files.get(MARK)!);
  delete first.finishedAt;
  finished.files.set(MARK, JSON.stringify(first));
  assertStringIncludes((await ctl(finished, ["install"])).lines.join("\n"), "to take the host over after all");
});

test("a way back while Postgres is down keeps what adopt changed there for a later one", async () => {
  const h = await adoptHost(MEASURED_HOST);
  h.dbOwner = "postgres";
  await ctl(h, ["adopt"]);
  const back = h.clone();
  back.on(/^psql /, { code: 2, stderr: "could not connect" });
  const { code, lines } = await ctl(back, ["adopt", "--undo"]);
  assertEquals(code, 0);
  assertStringIncludes(lines.join("\n"), "Postgres gave no answer, so what adopt changed there is not listed");
  assertEquals(back.state().adoptionLeft.oldOwner, "postgres");
});

test("a folder made for a restored settings file is closed to other users, also by hand", async () => {
  const h = await adopted({ ...MEASURED_HOST, envFile: "/etc/n8n-hand/env" });
  h.dirs.delete("/etc/n8n-hand");
  h.files.delete("/etc/n8n-hand/env");
  const { code, lines } = await ctl(h, ["adopt", "--undo"]);
  assertEquals(code, 0, lines.join("\n"));
  assertEquals(h.dirs.get("/etc/n8n-hand"), { mode: 0o700, owner: "root:root" });
  assertStringIncludes(lines.join("\n"), "/etc/n8n-hand was missing too and is made anew, open to root only");
  const g = await adoptHost({ ...MEASURED_HOST, envFile: "/etc/n8n-hand/env" });
  g.failing = /^(cp |systemctl start n8n.service)/;
  const said = (await ctl(g, ["adopt"])).lines.join("\n");
  assertStringIncludes(
    said,
    "[ -e /etc/n8n-hand/env ] || { [ -d /etc/n8n-hand ] || install -d -m 700 -o root -g root /etc/n8n-hand; " +
      `install -m 644 -o root -g root ${COPY}/env/etc/n8n-hand/env /etc/n8n-hand/env; }`,
  );
});

test("a home that cannot be set back: the lines say what a reboot does, and the mark stays", async () => {
  const h = await adopted(USER_N8N);
  h.failing = /^usermod /;
  const { code, lines } = await ctl(h, ["adopt", "--undo"]);
  const said = lines.join("\n");
  assertEquals([code, h.running(), h.files.has(MARK)], [1, "old", true]);
  assertStringIncludes(said, "after a reboot the old n8n would run on the copy in /var/lib/n8n/.n8n, not on its own folder");
  assertStringIncludes(said, "run `sudo n8c ctl adopt --undo` again before a reboot");
  h.failing = null;
  assertEquals((await ctl(h, ["adopt", "--undo"])).code, 0);
  assertBack(h, "/home/n8n");
});

test("what is left is named only when it changed", async () => {
  const h = await adoptHost({ ...MEASURED_HOST, unit: "n8n-hand.service" });
  h.role.superuser = 1;
  h.dbOwner = "postgres";
  h.failing = /^cp /;
  const copy = (await ctl(h, ["adopt"])).lines.join("\n");
  assertStringIncludes(copy, "the old n8n runs again");
  for (const no of ["to give them back: ALTER ROLE", "OWNER TO", "the login rules", "n8nctl-backup.service"]) {
    assert(!copy.slice(copy.indexOf("left as they are; once")).includes(no), `${no}\n${copy}`);
  }
  assertStringIncludes(copy, "the Ubuntu package postgresql-contrib, which adopt added");
  assertStringIncludes(copy, "/etc/n8n/encryption-key");

  const early = await adoptHost(MEASURED_HOST);
  early.failing = /^write \/etc\/n8n\/encryption-key/;
  const said = (await ctl(early, ["adopt"])).lines.join("\n");
  assertStringIncludes(said, "the old n8n runs as before");
  for (const no of ["postgresql-contrib, which", "rm -f /etc/n8n", "rm -rf /var/lib/n8n"]) assert(!said.includes(no), `${no}\n${said}`);
  assertStringIncludes(said, `the safety copy: rm -rf ${COPY}`);

  // The very mark: the safety copy with the dump stays.
  const mark = await adoptHost();
  mark.failing = /^write \/var\/lib\/n8nctl\/pending\/adopt/;
  assertStringIncludes((await ctl(mark, ["adopt"])).lines.join("\n"), `rm -rf ${COPY}`);
});

test("a second adoption and undo still name what the first one took away", async () => {
  const h = await adoptHost(MEASURED_HOST);
  h.role.superuser = 1;
  h.dbOwner = "postgres";
  await ctl(h, ["adopt"]);
  await ctl(h, ["adopt", "--undo"]);
  h.now = LATER;
  assertEquals((await ctl(h, ["adopt"])).code, 0);
  const said = (await ctl(h, ["adopt", "--undo"])).lines.join("\n");
  assertStringIncludes(said, 'lost (SUPERUSER, CREATEDB); to give them back: ALTER ROLE "n8n_user" SUPERUSER CREATEDB;');
  assertStringIncludes(said, 'ALTER DATABASE "n8n" OWNER TO "postgres";');
  assertStringIncludes(said, "the Ubuntu package postgresql-contrib, which adopt added");
  // Given back in the meantime: nothing to name.
  Object.assign(h.role, { superuser: 1, createdb: 1 });
  h.dbOwner = "postgres";
  h.files.set(STATE_PATH, h.files.get(STATE_PATH)!);
  h.now = new Date("2026-12-15T03:00:00Z");
  h.failing = /^cp /;
  assert(!(await ctl(h, ["adopt"])).lines.join("\n").includes("OWNER TO"));
});

test("the closing lines say what an earlier copy may be the only one of", async () => {
  const h = await adopted({});
  await ctl(h, ["adopt", "--undo"]);
  h.now = LATER;
  const said = (await ctl(h, ["adopt"])).lines.join("\n");
  assertStringIncludes(said, "/var/lib/n8n-before-adopt/20261214T030000Z");
  assertStringIncludes(said, "can hold the only copy of binary data and community nodes");
  assert(h.files.has(CTL_UNIT));
});

// ------------------------------------------------------------------ an unfinished adoption that went back

const UNFINISHED: [string, HostOptions][] = [...TWO, ["the measured host", MEASURED_HOST], ["the user node", {}]];

/** The old n8n writes a file, and then it is not there: `adopt` must carry the file. */
async function assertCarried(h: AdoptHost, at: string) {
  for (const end of ["stopped", "failed", "runs"]) {
    const c = healed(h);
    c.files.set(`${c.oldHome}/.n8n/later`, OLD_SINCE);
    if (end !== "runs") {
      c.units.get(c.oldUnit)!.active = false;
      if (end === "failed") c.failed.add(c.oldUnit);
    }
    const { code, lines } = await ctl(c, ["adopt"]);
    const what = `${at}, the old n8n ${end}\n${lines.join("\n")}`;
    assertEquals(code, 0, what);
    assertAdopted(c, what);
    assertEquals(c.files.get("/var/lib/n8n/.n8n/later"), OLD_SINCE, what);
  }
}

for (const [name, host] of UNFINISHED) {
  test(`a way back of an unfinished adoption, on a full disk or with any fault, leaves no copy that adopt trusts: ${name}`, async () => {
    const whole = await adoptHost(host);
    await ctl(whole, ["adopt"]);
    const stop = whole.changes.indexOf(`systemctl stop ${whole.oldUnit}`);
    let carried = 0;
    // The run itself fails, and goes back by itself.
    for (const how of ["full", "late"] as const) {
      for (let i = stop + 1; i <= whole.changes.length; i++) {
        const h = await adoptHost(host);
        fault(h, how, i);
        const { code, lines, all } = await ctl(h, ["adopt"]);
        noSecret(h, all);
        const at = `${how} ${i} ${whole.changes[i - 1]}`;
        if (code === 0) continue;
        await assertSane(h, at, lines.join("\n"));
        if (h.running() !== "old" || !h.files.has(MARK)) continue;
        // But for an old n8n that a reboot would start in ctl's folder: there it must find its key.
        const home = h.users.get(h.oldUser)!.home;
        assertEquals(h.files.has("/var/lib/n8n/.n8n/config"), home !== h.oldHome, `${at}: ctl's copy is set aside`);
        carried++;
        await assertCarried(h, at);
      }
    }
    // It is killed, and the undo has no disk space, or is killed as well.
    const copied = whole.changes.findIndex((c) => c.startsWith("rename /var/lib/n8n/.n8n.adopting"));
    for (const i of [copied + 1, copied + 6, whole.changes.indexOf("systemctl enable --now n8n.service") + 1]) {
      for (let j = 0; j < 30; j++) {
        const h = await adoptHost(host);
        h.dieAt = i;
        await ctl(h, ["adopt"]);
        h.dieAt = Infinity;
        h.changes = [];
        h.fullFrom = 1;
        if (j > 0) h.dieAt = j;
        const { lines } = await ctl(h, ["adopt", "--undo"]);
        const at = `killed after ${whole.changes[i - 1]}, undo on a full disk${j ? `, killed after ${h.changes.at(-1)}` : ""}`;
        await assertSane(h, at, lines.join("\n"), j > 0 ? "kill" : "fail");
        if (h.running() !== "old" || !h.files.has(MARK)) continue;
        carried++;
        await assertCarried(h, at);
      }
    }
    assert(carried > 10, `only ${carried}`);
  });

  test(`an old n8n that crashes on the way back of an unfinished adoption: the lines start it: ${name}`, async () => {
    const whole = await adoptHost(host);
    await ctl(whole, ["adopt"]);
    const stop = whole.changes.indexOf(`systemctl stop ${whole.oldUnit}`);
    for (let i = stop + 2; i < whole.changes.length; i++) {
      const h = await adoptHost(host);
      failAt(h, i);
      h.crashes.add("old");
      const { code, lines } = await ctl(h, ["adopt"]);
      if (code === 0) continue;
      const at = `fail ${i} ${whole.changes[i - 1]}`;
      assertEquals(h.running(), null, `${at}\n${lines.join("\n")}`);
      await assertSane(h, at, lines.join("\n"));
      const c = healed(h);
      await shell(c, byHand(lines));
      assertEquals([c.running(), c.users.get(c.oldUser)!.home], ["old", c.oldHome], at);
      // Without the safety copy too: the old file is still beside its place.
      for (const m of [c.files, c.dirs]) for (const p of [...m.keys()]) if (p.startsWith(COPY)) m.delete(p);
      assertEquals((await ctl(c, ["adopt", "--undo"])).code, 0, at);
    }
  });
}

// ------------------------------------------------------------------ a second fault, in the fallback of --undo

for (const [name, host] of HOSTS) {
  test(`an old n8n that crashes in --undo, and a fault while n8c ctl's comes back: ${name}`, async () => {
    const start = await adopted(host);
    start.crashes.add("old");
    const whole = start.clone();
    assertEquals((await ctl(whole, ["adopt", "--undo"])).code, 1);
    assertAdopted(whole);
    const from = whole.changes.indexOf(`systemctl start ${whole.oldUnit}`) + 1;
    assert(from > 1);
    for (const how of FAULTS) {
      for (let i = from; i <= whole.changes.length; i++) {
        const h = start.clone();
        fault(h, how, i);
        const { lines } = await ctl(h, ["adopt", "--undo"]);
        const at = `${how} ${i} ${whole.changes[i - 1]}`;
        await assertSane(h, at, lines.join("\n"), how);
        assertKept(h, at);
        if (!h.files.has(MARK)) continue;
        for (const then of [["adopt"], ["adopt", "--undo"]]) {
          const c = healed(h);
          const res = await ctl(c, then);
          assertEquals(res.code, 0, `${at}, then ${then.join(" ")}\n${res.lines.join("\n")}`);
          assertKept(c, at);
        }
      }
    }
  });
}

// ------------------------------------------------------------------ the lines of a failed adopt

test("adopt that cannot write n8c ctl's unit file changes nothing and prints no lines", async () => {
  for (const [name, host] of TWO) {
    for (const state of [3, 4]) {
      const [what, h] = (await halfUndone(host))[state];
      for (const p of [...h.files.keys()]) if (p === `${CTL_UNIT}.n8c-adopt-ctl` || (p === CTL_UNIT && h.oldUnit !== "n8n.service")) h.files.delete(p);
      h.reload();
      h.failing = /n8c-adopt-ctl/;
      const units = JSON.stringify([...h.units]);
      const { code, lines } = await ctl(h, ["adopt"]);
      const said = lines.join("\n");
      assertEquals([code, h.running(), byHand(lines)], [1, "old", []], `${name}, ${what}\n${said}`);
      assertStringIncludes(said, "nothing was changed, and what ran before still runs");
      assert(!said.includes("n8n may be down"), said);
      assertEquals(JSON.stringify([...h.units]), units);
      // The old n8n does not come up in --undo, and ctl's unit cannot be written either.
      h.units.get(h.oldUnit)!.active = false;
      h.crashes.add("old");
      const undo = await ctl(h, ["adopt", "--undo"]);
      assertEquals([undo.code, h.running()], [1, null]);
      await assertSane(h, `${name}, ${what}`, undo.lines.join("\n"));
    }
  }
});

// ------------------------------------------------------------------ a unit file that somebody edited

test("an old n8n.service that was edited meanwhile is never taken for n8c ctl's, nor lost", async () => {
  const finished = await adopted(TWO[1][1]);
  finished.failing = /^write .*state.json/;
  assertEquals((await ctl(finished, ["adopt", "--undo"])).code, 1);
  const first = await adoptHost(TWO[1][1]);
  first.fullFrom = /^systemctl enable --now n8n.service/;
  await ctl(first, ["adopt"]);
  for (const [name, from] of [["finished", finished], ["unfinished", first]] as const) {
    for (const crash of [false, true]) {
      const h = healed(from);
      assertEquals([h.running(), h.files.has(MARK)], ["old", true], name);
      const edited = `${h.oldUnitText()}# edited\n`;
      h.files.set(CTL_UNIT, edited);
      h.reload();
      if (crash) {
        h.units.get("n8n.service")!.active = false;
        h.failed.add("n8n.service");
        h.crashes.add("old");
      }
      let said = "";
      for (const argv of [["adopt"], ["adopt", "--undo"]]) {
        const { code, lines } = await ctl(h, argv);
        said = lines.join("\n");
        assertEquals([code, h.changes, h.files.get(CTL_UNIT)], [1, [], edited], `${name}\n${said}`);
        assertStringIncludes(said, `${CTL_UNIT} is neither n8c ctl's unit nor the old one in the safety copy`);
      }
      // The operator says that it is the old unit, with the lines that were printed.
      const original = `${COPY}/unit${CTL_UNIT}.original`;
      assertStringIncludes(said, `keeps the original as ${original}`);
      await shell(h, [/`sudo (cp [^`]+)`/.exec(said)![1]]);
      const line = /`sudo (install [^`]+)`/.exec(said)![1];
      assertStringIncludes(line, `${CTL_UNIT} ${COPY}/unit${CTL_UNIT}`);
      h.crashes.clear();
      await shell(h, [line]);
      assertEquals(h.files.get(original), h.oldUnitText());
      // Once more, after a second edit: still the one from before adopt.
      await shell(h, [/`sudo (cp [^`]+)`/.exec(said)![1], line]);
      assertEquals([h.files.get(original), h.files.get(`${COPY}/unit${CTL_UNIT}`)], [h.oldUnitText(), edited]);
      const back = h.clone();
      assertEquals((await ctl(back, ["adopt", "--undo"])).code, 0, name);
      assertEquals([back.running(), back.files.get(CTL_UNIT), back.violations], ["old", edited, []], name);
      const on = await ctl(h, ["adopt"]);
      assertEquals(on.code, 0, on.lines.join("\n"));
      assertAdopted(h, name);
      assertEquals(h.files.get(`${COPY}/unit${CTL_UNIT}`), edited);
    }
  }
});

test("a drop-in of the old unit that was edited meanwhile is not replaced by the undo", async () => {
  const h = await adopted(TWO[1][1]);
  h.failing = /^write .*state.json/;
  await ctl(h, ["adopt", "--undo"]);
  const c = healed(h);
  c.files.set(c.oldDropIn(), "[Service]\nMemoryMax=3G\n");
  c.reload();
  assertEquals((await ctl(c, ["adopt", "--undo"])).code, 0);
  assertEquals(c.files.get(c.oldDropIn()), "[Service]\nMemoryMax=3G\n");
});

// ------------------------------------------------------------------ a drop-in made since the take-over

const MINE = "[Service]\nCPUWeight=50\n# mine\n";

/** `systemctl edit n8n` for n8c ctl's n8n, at the path of the old unit's own drop-in. */
function edit(h: AdoptHost): string {
  const path = h.oldDropIn();
  h.files.set(path, MINE);
  h.reload();
  return path;
}

test("undo refuses over a drop-in that somebody made since the take-over, and goes on once it is moved", async () => {
  const start = await adopted(TWO[1][1]);
  const path = edit(start);
  for (const argv of [["adopt", "--undo", "--dry-run"], ["adopt", "--undo"]]) {
    const h = start.clone();
    const { code, lines } = await ctl(h, argv);
    assertEquals([code, h.changes, h.running(), h.files.get(path)], [1, [], "ctl", MINE], lines.join("\n"));
    assertStringIncludes(lines[0], `${path} was made since the take-over`);
    assertStringIncludes(lines[0], `sudo mv -n ${path} /root/`);
    assertEquals(lines.at(-1), "ERROR adopt --undo stopped before changing anything");
  }
  // Moved away: every fault of the undo then ends as without it.
  start.files.delete(path);
  start.reload();
  const whole = start.clone();
  assertEquals((await ctl(whole, ["adopt", "--undo"])).code, 0);
  assertBack(whole, whole.oldHome);
  assertEquals(whole.files.get(path), "[Service]\nMemoryMax=1G\n");
  // The same text as in the safety copy is no loss.
  const same = start.clone();
  same.files.set(path, "[Service]\nMemoryMax=1G\n");
  same.reload();
  assertEquals((await ctl(same, ["adopt", "--undo"])).code, 0);
  assertEquals([same.running(), same.files.get(path)], ["old", "[Service]\nMemoryMax=1G\n"]);
  // An old unit of another name keeps its drop-ins in their place, where a change is a change to it.
  const other = await adopted({ ...USER_N8N, dropIn: true });
  edit(other);
  assertEquals((await ctl(other, ["adopt", "--undo"])).code, 0);
  assertEquals(other.files.get(other.oldDropIn()), MINE);
});

test("a drop-in made after a run or an undo was cut off is never lost, and blocks no way back for good", async () => {
  const host = TWO[1][1];
  const finished = await adopted(host);
  const froms: [string, () => Promise<AdoptHost>, string[]][] = [
    ["adopt", () => adoptHost(host), ["adopt"]],
    ["undo", () => Promise.resolve(finished.clone()), ["adopt", "--undo"]],
  ];
  for (const [name, from, argv] of froms) {
    const whole = await from();
    assertEquals((await ctl(whole, argv)).code, 0);
    const seen = { refused: 0, undone: 0 };
    for (let i = 1; i < whole.changes.length; i++) {
      const cut = await from();
      cut.dieAt = i;
      await ctl(cut, argv);
      const at = `${name} cut after ${whole.changes[i - 1]}`;
      if (!cut.files.has(MARK)) continue;
      const h = healed(cut);
      // Without the drop-in of somebody else nothing is refused, wherever the run was cut off.
      const plain = h.clone();
      const res = await ctl(plain, ["adopt", "--undo"]);
      assertEquals(res.code, 0, `${at}\n${res.lines.join("\n")}`);
      const path = edit(h);
      const before = h.changes.length;
      const { code, lines } = await ctl(h, ["adopt", "--undo"]);
      const said = `${at}\n${lines.join("\n")}`;
      assertEquals(h.files.get(path), MINE, said);
      if (code === 0) {
        assertEquals(h.running(), "old", said);
        seen.undone++;
        continue;
      }
      seen.refused++;
      assertEquals(h.changes.length, before, said);
      assertStringIncludes(said, `${path} was made since the take-over`);
      // Both ways out bring an n8n up.
      const on = h.clone();
      assertEquals([(await ctl(on, ["adopt"])).code, on.running()], [0, "ctl"], said);
      h.files.delete(path);
      h.reload();
      const back = await ctl(h, ["adopt", "--undo"]);
      assertEquals(back.code, 0, `${said}\n${back.lines.join("\n")}`);
      assertBack(h, h.oldHome, said);
    }
    assert(seen.refused > 0 && seen.undone > 0, JSON.stringify(seen));
  }
});

// ------------------------------------------------------------------ the state file

test("a take-over that was taken back is not a finished one, whatever the state file says", async () => {
  // Also one that does not start at boot, so that nothing of its unit shows it once it has stopped.
  const all = [true, false].flatMap((boot) => UNFINISHED.map(([name, host]) => ({ name, host, boot })));
  for (const { name, host, boot } of all) {
    const whole = await adoptHost(host);
    whole.units.get(whole.oldUnit)!.enabled = boot;
    await ctl(whole, ["adopt"]);
    const h = await adoptHost(host);
    if (!boot) {
      h.units.get(h.oldUnit)!.enabled = false;
      h.files.delete(`/etc/systemd/system/multi-user.target.wants/${h.oldUnit}`);
    }
    // From the removal of the mark on, nothing under /var/lib/n8nctl can be written.
    const at = whole.changes.indexOf(`remove ${MARK}`);
    Object.defineProperty(h, "failing", {
      configurable: true,
      get: () => h.changes.length > at ? /^(write|remove|mkdir) \/var\/lib\/n8nctl/ : null,
      set: () => {},
    });
    assertEquals((await ctl(h, ["adopt"])).code, 1, name);
    assertEquals([h.running(), h.files.has(MARK), JSON.parse(h.files.get(MARK)!).undoing], ["old", true, false], name);
    assert(h.state().adoption.finishedAt, name);
    await assertCarried(h, name);
  }
});

test("a home that is not back is a sign of the old n8n, when nothing else could be recorded", async () => {
  for (const [name, host] of TWO) {
    const [whole, h] = [await adoptHost(host), await adoptHost(host)];
    for (const x of [whole, h]) {
      x.units.get(x.oldUnit)!.enabled = false; // it never started at boot
      x.files.delete(`/etc/systemd/system/multi-user.target.wants/${x.oldUnit}`);
    }
    await ctl(whole, ["adopt"]);
    const at = whole.changes.indexOf(`remove ${MARK}`);
    Object.defineProperty(h, "failing", {
      configurable: true,
      get: () => h.changes.length > at ? /^((write|remove|mkdir) \/var\/lib\/n8nctl|usermod )/ : null,
      set: () => {},
    });
    assertEquals((await ctl(h, ["adopt"])).code, 1, name);
    assert(h.state().adoption.finishedAt && h.files.has("/var/lib/n8n/.n8n/config"), name);
    assertEquals([h.running(), h.users.get("n8n")!.home], ["old", "/var/lib/n8n"], name);
    await assertCarried(h, name);
  }
});

test("a state file that cannot be read stops both commands", async () => {
  const whole = await adoptHost();
  await ctl(whole, ["adopt"]);
  for (const mark of [true, false]) {
    const h = await adoptHost();
    h.dieAt = whole.changes.indexOf(`remove ${MARK}`) + (mark ? 0 : 2);
    await ctl(h, ["adopt"]);
    h.dieAt = Infinity;
    assertEquals(h.files.has(MARK), mark);
    h.files.set(STATE_PATH, "{");
    h.changes = [];
    for (const argv of [["adopt"], ["adopt", "--undo"]]) {
      const { code, lines } = await ctl(h, argv);
      assertEquals([code, h.changes, h.running()], [1, [], "ctl"], lines.join("\n"));
      assertStringIncludes(lines.join("\n"), `state file ${STATE_PATH} is not valid JSON`);
      assertStringIncludes(lines.at(-1)!, "stopped before changing anything");
    }
  }
});

// ------------------------------------------------------------------ slow units

test("the old unit gets the time that it allows itself to stop and to start", async () => {
  const minutes = (h: AdoptHost, line: string) => (h.limits.get(line) ?? 0) / 60_000;
  for (const [start, least] of [["20min", 20], ["infinity", 15]] as const) {
    const h = await adoptHost(USER_N8N);
    h.shows.set("TimeoutStopUSec", "10min 30s");
    h.shows.set("TimeoutStartUSec", start);
    h.failing = /^cp /;
    assertEquals((await ctl(h, ["adopt"])).code, 1);
    assert(minutes(h, "systemctl stop n8n-hand.service") > 10.5);
    // A start waits for a stop that has not ended.
    const limit = minutes(h, "systemctl start n8n-hand.service");
    assert(limit > least + 10.5 && limit < 120, String(limit));
    h.failing = null;
    h.now = LATER;
    assertEquals((await ctl(h, ["adopt"])).code, 0);
    h.limits.clear();
    assertEquals((await ctl(h, ["adopt", "--undo"])).code, 0);
    assert(minutes(h, "systemctl start n8n-hand.service") > least + 10.5);
  }
  const usual = await adoptHost();
  await ctl(usual, ["adopt"]);
  assertEquals(minutes(usual, "systemctl stop n8n-hand.service"), 4);
});

// ------------------------------------------------------------------ systemd's start limit, and what else is left

test("a unit that crashed too often is started again, in both directions and by hand", async () => {
  for (const [name, host] of TWO) {
    // The old unit restarts itself until systemd has enough of it, and may share its name with ctl's.
    const h = await adopted(host);
    h.crashes.add("old");
    const { code, lines } = await ctl(h, ["adopt", "--undo"]);
    assertEquals([code, h.running()], [1, "ctl"], `${name}\n${lines.join("\n")}`);
    assertAdopted(h, name);
    h.crashes.clear();
    assertEquals((await ctl(h, ["adopt", "--undo"])).code, 0, name);
    assertBack(h, h.oldHome, name);
    // And ctl's in a first run, over a mark of a run before it.
    const first = await adoptHost(host);
    first.crashes = new Set(["ctl", "old"]);
    const failed = await ctl(first, ["adopt"]);
    assertEquals([failed.code, first.running()], [1, null], name);
    assertStringIncludes(failed.lines.join("\n"), `systemctl reset-failed ${first.oldUnit}`);
    first.crashes.clear();
    first.now = LATER;
    assertEquals((await ctl(first, ["adopt"])).code, 0, name);
    assertAdopted(first, name);
  }
});

test("the lines that start n8c ctl's n8n leave a healthy old one alone when ctl's unit is gone", async () => {
  for (const [name, host] of TWO) {
    const [, h] = (await halfUndone(host))[1];
    h.crashes = new Set(["old", "ctl"]);
    const lines = byHand((await ctl(h, ["adopt"])).lines);
    assert(lines.length > 0);
    const [, old] = (await halfUndone(host))[4];
    for (const p of [CTL_UNIT, `${CTL_UNIT}.n8c-adopt-ctl`]) if (old.oldUnit !== "n8n.service" || p !== CTL_UNIT) old.files.delete(p);
    old.reload();
    assertEquals(old.running(), "old");
    await shell(old, lines);
    assertEquals([old.running(), old.units.get(old.oldUnit)!.enabled, old.violations], ["old", true, []], name);
  }
});

test("after an undo systemd no longer knows n8c ctl's unit, and no restart is owed", async () => {
  const whole = await adoptHost();
  await ctl(whole, ["adopt"]);
  const owed = "/var/lib/n8nctl/pending/n8n-restart";
  const h = await adoptHost();
  h.dieAt = whole.changes.indexOf(`write ${CTL_UNIT}`) + 1;
  await ctl(h, ["adopt"]);
  h.dieAt = Infinity;
  assert(h.files.has(owed) && h.files.has(CTL_UNIT));
  const { code, lines } = await ctl(h, ["adopt", "--undo"]);
  assertEquals(code, 0, lines.join("\n"));
  assertBack(h, "/home/node");
  assert(!h.files.has(owed));
  assertEquals((await h.run("systemctl", ["start", "n8n.service"])).code, 5);
});

test("status names what each command does over a cut-off undo", async () => {
  const [, h] = (await halfUndone(USER_N8N))[2];
  const line = (await ctl(h, ["status"])).lines.find((l) => l.startsWith("FAIL unfinished adopt"))!;
  assertStringIncludes(line, "`sudo n8c ctl adopt --undo` again to finish it, or `sudo n8c ctl adopt` to stay with n8c ctl's n8n");
});

test("the lines bring back an old n8n.service that did not start at boot, when ctl's could not be stopped", async () => {
  const host = TWO[1][1];
  const whole = await adoptHost(host);
  await ctl(whole, ["adopt"]);
  const started = whole.changes.indexOf("systemctl enable --now n8n.service");
  const h = await adoptHost(host);
  h.units.get("n8n.service")!.enabled = false;
  h.files.delete("/etc/systemd/system/multi-user.target.wants/n8n.service");
  Object.defineProperty(h, "failing", {
    configurable: true,
    get: () => h.changes.length > started ? /^systemctl (stop|enable --now n8nctl)/ : null,
    set: () => {},
  });
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals([code, h.running()], [1, "ctl"], lines.join("\n"));
  const c = healed(h);
  await shell(c, byHand(lines));
  assertEquals([c.running(), c.violations, c.units.get("n8n.service")!.enabled], ["old", [], false]);
  assertEquals((await ctl(c, ["adopt", "--undo"])).code, 0);
  assertEquals([c.running(), c.files.has(MARK)], ["old", false]);
});

// ------------------------------------------------------------------ a reboot while the home is not back

test("a reboot before the home is back starts the old n8n on a folder with its key", async () => {
  for (const [name, host] of [...TWO, ["the measured host", MEASURED_HOST]] as [string, HostOptions][]) {
    const h = await adoptHost(host);
    h.fullFrom = /^systemctl enable --now n8n.service/;
    const { code, lines } = await ctl(h, ["adopt"]);
    const said = lines.join("\n");
    assertEquals([code, h.running(), h.users.get("n8n")!.home], [1, "old", "/var/lib/n8n"], `${name}\n${said}`);
    assertStringIncludes(said, "after a reboot the old n8n would run on the copy in /var/lib/n8n/.n8n, not on its own folder");
    const up = healed(h);
    up.reboot();
    assertEquals([up.running(), up.files.has("/var/lib/n8n/.n8n/config")], ["old", true], name);
    assert(!up.violations.some((v) => v.includes("started without")), up.violations.join("\n"));
    up.violations = [];
    // Before or after the reboot, --undo ends it, and sets the copy aside then.
    for (const c of [healed(h), up]) {
      assertEquals((await ctl(c, ["adopt", "--undo"])).code, 0, name);
      assertBack(c, "/home/n8n", name);
      assert(!c.files.has("/var/lib/n8n/.n8n/config"), name);
      c.reboot();
      assertBack(c, "/home/n8n", name);
    }
  }
});

// ------------------------------------------------------------------ a finished adoption whose mark a kill left

/** ctl's n8n has run for days, and the mark of the first run is still there. */
async function markLeft(host: HostOptions): Promise<AdoptHost> {
  const whole = await adoptHost(host);
  await ctl(whole, ["adopt"]);
  const h = await adoptHost(host);
  h.dieAt = whole.changes.indexOf(`remove ${MARK}`);
  await ctl(h, ["adopt"]);
  const c = healed(h);
  assert(c.files.has(MARK) && c.state().adoption);
  c.files.set(NEW, SINCE);
  return c;
}

test("a finished adoption stays one when n8c ctl's unit was disabled by hand", async () => {
  for (const [name, host] of TWO) {
    for (const active of [true, false]) {
      const h = await markLeft(host);
      Object.assign(h.units.get("n8n.service")!, { active, enabled: false });
      const undo = h.clone();
      const { code, lines } = await ctl(h, ["adopt"]);
      assertEquals(code, 0, `${name}\n${lines.join("\n")}`);
      assertAdopted(h, name);
      assertKept(h, name);
      // --undo is that of a finished one: it needs its mark, and falls back to ctl's n8n.
      const full = undo.clone();
      full.fullFrom = 1;
      assertStringIncludes((await ctl(full, ["adopt", "--undo"])).lines.join("\n"), "the undo could not be recorded");
      undo.crashes.add("old");
      assertEquals([(await ctl(undo, ["adopt", "--undo"])).code, undo.running()], [1, "ctl"], name);
      assertKept(undo, name);
    }
  }
});

test("a systemctl show that fails stops both commands, and decides nothing", async () => {
  for (const [name, host] of TWO) {
    for (const argv of [["adopt"], ["adopt", "--undo"]]) {
      const h = await markLeft(host);
      h.on(/^systemctl show \S+ --property=ActiveState,UnitFileState$/, { code: 1, stderr: "Failed to connect to bus" });
      const { code, lines } = await ctl(h, argv);
      if (host.unit === "n8n.service") {
        // The file in place says enough here; what fails later is not taken for an answer.
        assertKept(h, name);
        continue;
      }
      assertEquals([code, h.changes, h.running()], [1, [], "ctl"], `${name}\n${lines.join("\n")}`);
      assertStringIncludes(lines.join("\n"), "Failed to connect to bus");
      assertStringIncludes(lines.at(-1)!, "stopped before changing anything");
    }
    // A first run that goes on: no answer is no reason to trust a copy, nor to stop anything.
    const whole = await adoptHost(host);
    await ctl(whole, ["adopt"]);
    const h = await adoptHost(host);
    h.dieAt = whole.changes.indexOf("systemctl enable --now n8n.service") + 1;
    await ctl(h, ["adopt"]);
    const c = healed(h);
    c.on(/^systemctl show \S+ --property=ActiveState,UnitFileState$/, { code: 1, stderr: "Failed to connect to bus" });
    const { code, lines } = await ctl(c, ["adopt"]);
    assertEquals(code, 1, name);
    assertStringIncludes(lines.join("\n"), "Failed to connect to bus");
    assertEquals(c.violations, [], name);
  }
});

// ------------------------------------------------------------------ systemd gives no answer

type Unanswered = "once" | "for good";
/**
 * Runs a command once for each `systemctl show` in it, which fails: that one, or it and all after it.
 * Returns how many runs met a fault.
 */
async function eachShow(
  from: () => Promise<AdoptHost>,
  argv: string[],
  check: (h: AdoptHost, at: string, res: { code: number; said: string }, how: Unanswered) => Promise<void>,
): Promise<number> {
  let runs = 0;
  for (const how of ["once", "for good"] as const) {
    for (let i = 1;; i++) {
      const h = await from();
      h.showCount = 0;
      h.unanswered = (n) => how === "once" ? n === i : n >= i;
      const { code, lines, all } = await ctl(h, argv);
      if (h.showCount < i) break;
      runs++;
      noSecret(h, all);
      await check(h, `${argv.join(" ")}, show ${i} fails ${how}`, { code, said: lines.join("\n") }, how);
    }
  }
  return runs;
}

/** Both commands go on from what a run over a finished adoption left. */
async function assertGoesOn(h: AdoptHost, at: string) {
  assertKept(h, at);
  if (!h.files.has(MARK)) return;
  for (const then of [["adopt"], ["adopt", "--undo"]]) {
    const c = healed(h);
    const res = await ctl(c, then);
    const what = `${at}, then ${then.join(" ")}\n${res.lines.join("\n")}`;
    assertEquals(res.code, 0, what);
    if (then.length === 1) assertAdopted(c, what);
    else assertBack(c, c.oldHome, what);
    assertKept(c, what);
  }
}

for (const [name, host] of HOSTS) {
  test(`one systemctl show without an answer does not stop the undo of a finished adoption, nor its fallback: ${name}`, async () => {
    const start = await adopted(host);
    // The old n8n comes up slowly; it crashes; ctl's cannot be disabled.
    const faults: [string, (h: AdoptHost) => void, "old" | "ctl"][] = [
      ["slow", (h) => h.slowStart = 3, "old"],
      ["crash", (h) => h.crashes.add("old"), "ctl"],
      ["disable", (h) => h.failing = /^systemctl disable n8n.service/, "ctl"],
    ];
    for (const [what, setup, ends] of faults) {
      const from = () => {
        const h = start.clone();
        setup(h);
        return Promise.resolve(h);
      };
      const runs = await eachShow(from, ["adopt", "--undo"], async (h, where, { code, said }, how) => {
        const at = `${what}: ${where}`;
        await assertSane(h, at, said);
        await assertGoesOn(h, at);
        if (how === "for good") return;
        if (ends === "old") {
          assertEquals(code, 0, `${at}\n${said}`);
          assertBack(h, h.oldHome, at);
        } else assertAdopted(h, `${at}\n${said}`);
      });
      // ctl's unit never left its place under that name, and nothing has to be asked.
      assertEquals(runs > 0, what !== "disable" || host.unit !== "n8n.service", what);
    }
  });
}

for (const [name, host] of TWO) {
  test(`one systemctl show without an answer does not stop adopt over a cut-off undo: ${name}`, async () => {
    let runs = 0;
    for (const [state, half] of await halfUndone(host)) {
      runs += await eachShow(() => Promise.resolve(half.clone()), ["adopt"], async (h, where, { code, said }, how) => {
        const at = `${state}: ${where}`;
        await assertSane(h, at, said);
        await assertGoesOn(h, at);
        if (how === "for good") return;
        assertEquals(code, 0, `${at}\n${said}`);
        assertAdopted(h, at);
      });
    }
    assert(runs > 0);
  });
}

for (const [name, host] of UNFINISHED) {
  test(`one systemctl show without an answer does not stop the way back of an unfinished adoption: ${name}`, async () => {
    const whole = await adoptHost(host);
    await ctl(whole, ["adopt"]);
    const started = whole.changes.indexOf("systemctl enable --now n8n.service") + 1;
    const killed = await adoptHost(host);
    killed.dieAt = started;
    await ctl(killed, ["adopt"]);
    const undo = () => {
      const h = healed(killed);
      h.slowStart = 3;
      return Promise.resolve(h);
    };
    const runs = await eachShow(undo, ["adopt", "--undo"], async (h, at, { code, said }, how) => {
      await assertSane(h, at, said);
      if (how === "once") {
        assertEquals(code, 0, `${at}\n${said}`);
        assertBack(h, h.oldHome, at);
      } else if (h.running() === "old" && h.files.has(MARK)) await assertCarried(h, at);
    });
    assert(runs > 0);
    // The run that failed goes back by itself.
    const adopt = async () => {
      const h = await adoptHost(host);
      h.slowStart = 3;
      h.failing = /^systemctl enable --now n8n.service/;
      return h;
    };
    await eachShow(adopt, ["adopt"], async (h, at, { code, said }, how) => {
      assertEquals(code, 1, at);
      await assertSane(h, at, said);
      if (how === "once") assertBack(h, h.oldHome, `${at}\n${said}`);
      else if (h.running() === "old" && h.files.has(MARK)) await assertCarried(h, at);
    });
  });
}

test("a look at the ports without an answer does not end the wait for the old n8n", async () => {
  for (const [name, host] of TWO) {
    for (const forGood of [false, true]) {
      const h = await adopted(host);
      const run = h.run.bind(h);
      let asked = 0;
      h.run = async (cmd, args, opts) => {
        if (cmd === "ss" && h.running() === "old" && (++asked === 1 || forGood)) {
          return { code: 1, stdout: "", stderr: "ss is broken", timedOut: false };
        }
        return await run(cmd, args, opts);
      };
      const { code, lines } = await ctl(h, ["adopt", "--undo"]);
      const said = lines.join("\n");
      if (forGood) {
        assertStringIncludes(said, "300 s after the start; see `journalctl -u", name);
        assertStringIncludes(said, "; the last look failed: ss -Htlnp exited 1: ss is broken", name);
        assertAdopted(h, `${name}\n${said}`);
      } else {
        assertEquals([code, asked > 1], [0, true], `${name}\n${said}`);
        assertBack(h, h.oldHome, name);
      }
    }
  }
});
