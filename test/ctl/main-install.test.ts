import { test } from "node:test";
import { assert, assertEquals } from "./helpers/assert.ts";
import type { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import type { Step } from "../../src/ctl/core/step.ts";
import { LockError } from "../../src/ctl/core/lock.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import { HOLD_PATH, UNFINISHED_PATH } from "../../src/ctl/core/unfinished.ts";
import { type Deps, main, type RunLog } from "../../src/ctl/main.ts";
import { EXAMPLE_YAML, freshHost } from "./helpers/helpers.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";

const CONFIG = "/etc/n8nctl/config.yaml";

class FakeLog extends MemoryLogger implements RunLog {
  path = "/var/log/n8nctl/20261213T030000Z-install.log";
  details: string[] = [];
  closed = false;
  detail(line: string) {
    this.details.push(line);
  }
  close() {
    this.closed = true;
  }
}

interface Harness {
  runner: FakeRunner;
  lines: string[];
  events: string[];
  logs: FakeLog[];
  deps: Partial<Deps>;
  /** What the signal guard of a long run prints with. */
  say?: (line: string) => void;
}

/** One step that is needed until applied; applying it records "applied" in `events`. */
function oneStep(events: string[]): Step[] {
  let done = false;
  return [{
    name: "test step",
    check: () => Promise.resolve(done ? { state: "done" } : { state: "needed", reason: "missing" }),
    apply: () => {
      events.push("applied");
      done = true;
      return Promise.resolve();
    },
  }];
}

/**
 * main() with every side effect faked; `events` records lock, log and question use.
 * The real install steps run unless `fakeSteps` is set, which replaces them with
 * `oneStep` for tests about the command flow rather than the modules.
 */
function harness(
  opts: {
    tty?: boolean;
    answer?: string | null;
    lock?: () => Promise<never>;
    fakeSteps?: boolean;
  } = {},
): Harness {
  const runner = freshHost();
  runner.files.set(CONFIG, EXAMPLE_YAML);
  const h: Harness = { runner, lines: [], events: [], logs: [], deps: {} };
  h.deps = {
    runner,
    out: (l) => h.lines.push(l),
    now: () => new Date("2026-12-13T03:00:00Z"),
    isTerminal: () => opts.tty ?? false,
    readLine: () => {
      h.events.push("ask");
      return Promise.resolve(opts.answer ?? null);
    },
    lock: opts.lock ?? (() => {
      h.events.push("lock");
      return Promise.resolve({
        release: () => {
          h.events.push("unlock");
          return Promise.resolve();
        },
      });
    }),
    openLog: (command) => {
      h.events.push(`log ${command}`);
      const log = new FakeLog();
      h.logs.push(log);
      return log;
    },
    guard: (say) => {
      h.events.push("guard");
      h.say = say;
      return {
        starting: () => {},
        stopRequested: () => null,
        dispose: () => void h.events.push("dispose"),
      };
    },
  };
  if (opts.fakeSteps) {
    const steps = oneStep(h.events);
    h.deps.installSteps = () => steps;
  }
  return h;
}

test("install --dry-run takes no lock, writes no log and exits 0 when preflight passes", async () => {
  const h = harness();
  assertEquals(await main(["install", "--dry-run"], h.deps), 0);
  assertEquals(h.events, []);
  assertEquals(h.lines[0], "preflight passed");
  assert(
    h.lines.includes("would postgres: packages: not installed: postgresql, postgresql-contrib"),
  );
  assertEquals(h.lines.at(-1), "dry run: 32 steps would run, 1 already done");
});

test("install --dry-run with a preflight problem exits 1 with one line per problem", async () => {
  const h = harness();
  h.runner.files.delete("/etc/ssl/certs/example.cert");
  assertEquals(await main(["install", "--dry-run"], h.deps), 1);
  assertEquals(h.lines, [
    "ERROR preflight: nginx.certificate not found: /etc/ssl/certs/example.cert",
    "ERROR install stopped before changing anything",
  ]);
});

test("install with a bad config exits 2 before anything else", async () => {
  const h = harness();
  h.runner.files.set(CONFIG, "n8n: {}\n");
  assertEquals(await main(["install", "--yes"], h.deps), 2);
  assertEquals(h.events, []);
  assert(h.lines.every((l) => l.startsWith("config: ")));
});

test("install without --yes and without a terminal exits 2 and says to pass --yes", async () => {
  const h = harness({ tty: false });
  assertEquals(await main(["install"], h.deps), 2);
  assertEquals(h.lines, [
    "install: stdin is not a terminal; pass --yes to install without the question",
  ]);
  assertEquals(h.events, []);
});

test("install asks after showing the plan; anything but yes cancels", async () => {
  for (const answer of ["n", "", null, "yess"]) {
    const h = harness({ tty: true, answer, fakeSteps: true });
    assertEquals(await main(["install"], h.deps), 1);
    assertEquals(h.events, ["lock", "ask", "unlock"]);
    assertEquals(h.lines, [
      "Plan:",
      "preflight passed",
      "would test step: missing",
      "dry run: 1 steps would run, 0 already done",
      "Proceed? [y/N]",
      "install: cancelled, nothing changed",
    ]);
  }
});

test("install answered yes runs with a log file and the status report", async () => {
  for (const answer of ["y", " YES "]) {
    const h = harness({ tty: true, answer, fakeSteps: true });
    // The step installs nothing real, so the final status fails.
    assertEquals(await main(["install"], h.deps), 1);
    assertEquals(h.events, ["lock", "ask", "log install", "applied", "unlock"]);
    assert(h.lines.includes(`log: ${h.logs[0].path}`));
    assert(h.logs[0].lines.includes("status:"));
    assert(h.logs[0].closed);
  }
});

test("install --yes asks nothing and logs every command line to the file", async () => {
  const h = harness({ tty: true, fakeSteps: true });
  await main(["install", "-y"], h.deps);
  assertEquals(h.events, ["lock", "log install", "applied", "unlock"]);
  const log = h.logs[0];
  assertEquals(log.lines[0], "preflight passed");
  assert(log.details.includes("$ id -u"), log.details.join("\n"));
  assert(log.details.includes("$ ss -Htln"));
});

test("install a preflight failure on the real run is logged and exits 1", async () => {
  const h = harness();
  h.runner.on("id -u", { stdout: "1000\n" });
  assertEquals(await main(["install", "--yes"], h.deps), 1);
  assertEquals(h.logs[0].lines, [
    "ERROR preflight: install must run as root (use sudo)",
    "ERROR install stopped before changing anything",
  ]);
});

test("install exits 1 when another run holds the lock", async () => {
  const h = harness({ lock: () => Promise.reject(new LockError(4242)) });
  assertEquals(await main(["install", "--yes"], h.deps), 1);
  assertEquals(h.lines, ["install: another n8c ctl run holds the lock (pid 4242)"]);
  assertEquals(h.events, []);
});

test("install as a normal user that cannot open the lock says to use sudo", async () => {
  const h = harness({ lock: () => Promise.reject(new PermissionDeniedError("denied")) });
  assertEquals(await main(["install", "--yes"], h.deps), 1);
  assertEquals(h.lines, [
    "install must run as root (use sudo): cannot open the lock /run/n8nctl.lock",
  ]);
});

test("install hands the --config path to the steps, made absolute", async () => {
  const cases: [string, string][] = [
    [CONFIG, CONFIG],
    ["/srv/n8nctl/prod.yaml", "/srv/n8nctl/prod.yaml"],
    ["./conf.yaml", `${process.cwd()}/conf.yaml`],
  ];
  for (const [given, want] of cases) {
    const h = harness();
    h.runner.files.set(given, EXAMPLE_YAML);
    const seen: string[] = [];
    h.deps.installSteps = (ctx) => {
      seen.push(ctx.configPath);
      return [];
    };
    assertEquals(await main(["install", "--dry-run", "--config", given], h.deps), 0);
    assertEquals(seen, [want]);
  }
});

test("an unexpected error in a real run is written to the run log before main prints it", async () => {
  const h = harness();
  h.deps.installSteps = () => {
    throw new TypeError("boom");
  };
  assertEquals(await main(["install", "--yes"], h.deps), 2);
  assertEquals(h.lines.at(-1), "error: boom");
  assertEquals(h.logs[0].details.at(-1), "ERROR unexpected error: boom");
  assert(h.logs[0].closed);
  assertEquals(h.events, ["lock", "log install", "unlock"]);
});

/** Replaces what backup or restore does with a recorder of its dry-run flag. */
function fakeCommand(h: Harness, code = 0) {
  h.deps.command = (ctx, dryRun, watch) => {
    h.events.push(dryRun ? "plan" : watch ? "run guarded" : "run");
    ctx.log.info(dryRun ? "would x" : "run   x");
    return Promise.resolve(code);
  };
}

test("backup takes the lock and writes a log, and never asks", async () => {
  const h = harness({ tty: true });
  fakeCommand(h);
  assertEquals(await main(["backup"], h.deps), 0);
  assertEquals(h.events, ["lock", "log backup", "run", "unlock"]);
  assertEquals(h.logs[0].lines, ["run   x"]);
  assert(h.logs[0].closed);
});

test("backup without a terminal runs: the timer has none", async () => {
  const h = harness({ tty: false });
  fakeCommand(h);
  assertEquals(await main(["backup"], h.deps), 0);
  assertEquals(h.events, ["lock", "log backup", "run", "unlock"]);
});

test("backup and restore --dry-run take no lock and write no log", async () => {
  for (const argv of [["backup", "--dry-run"], ["restore", "x", "--dry-run"]]) {
    const h = harness();
    fakeCommand(h);
    assertEquals(await main(argv, h.deps), 0);
    assertEquals(h.events, ["plan"]);
    assertEquals(h.lines, ["would x"]);
  }
});

test("backup with a held lock exits 1", async () => {
  const h = harness({ lock: () => Promise.reject(new LockError(42)) });
  fakeCommand(h);
  assertEquals(await main(["backup"], h.deps), 1);
  assertEquals(h.lines, ["backup: another n8c ctl run holds the lock (pid 42)"]);
});

test("restore asks after the plan like install; --yes skips the question", async () => {
  const no = harness({ tty: true, answer: "n" });
  fakeCommand(no);
  assertEquals(await main(["restore", "x"], no.deps), 1);
  assertEquals(no.events, ["guard", "lock", "plan", "ask", "unlock", "dispose"]);
  assertEquals(no.lines.at(-1), "restore: cancelled, nothing changed");

  const yes = harness({ tty: true, answer: "y" });
  fakeCommand(yes);
  assertEquals(await main(["restore", "x"], yes.deps), 0);
  assertEquals(yes.events, [
    "guard",
    "lock",
    "plan",
    "ask",
    "log restore",
    "run guarded",
    "unlock",
    "dispose",
  ]);

  const flag = harness({ tty: false });
  fakeCommand(flag);
  assertEquals(await main(["restore", "x", "--yes"], flag.deps), 0);
  assertEquals(flag.events, ["guard", "lock", "log restore", "run guarded", "unlock", "dispose"]);

  const noTty = harness({ tty: false });
  fakeCommand(noTty);
  assertEquals(await main(["restore", "x"], noTty.deps), 2);
  assertEquals(noTty.lines, [
    "restore: stdin is not a terminal; pass --yes to restore without the question",
  ]);
});

test("a failed restore plan stops before the question", async () => {
  const h = harness({ tty: true, answer: "y" });
  fakeCommand(h, 1);
  assertEquals(await main(["restore", "x"], h.deps), 1);
  assertEquals(h.events, ["guard", "lock", "plan", "unlock", "dispose"]);
});

test("upgrade and rollback run like restore, guarded, and say how to follow the log", async () => {
  for (const argv of [["upgrade", "2.50.16", "--yes"], ["rollback", "--yes"]]) {
    const h = harness({ tty: false });
    fakeCommand(h);
    assertEquals(await main(argv, h.deps), 0);
    assertEquals(h.events, ["guard", "lock", `log ${argv[0]}`, "run guarded", "unlock", "dispose"]);
    assertEquals(h.lines.slice(0, 2), [
      `log: ${h.logs[0].path}`,
      `if the connection drops, the run goes on; follow it with: sudo tail -f ${h.logs[0].path}`,
    ]);
  }
  const noTty = harness({ tty: false });
  fakeCommand(noTty);
  assertEquals(await main(["upgrade", "2.50.16"], noTty.deps), 2);
  assertEquals(noTty.events, []);
});

test("install and backup have no guard; dry runs of any command neither", async () => {
  for (const argv of [["install", "--yes"], ["backup"], ["upgrade", "2.50.16", "--dry-run"]]) {
    const h = harness({ fakeSteps: true });
    fakeCommand(h);
    await main(argv, h.deps);
    assert(!h.events.includes("guard"), argv.join(" "));
    assert(!h.lines.some((l) => l.startsWith("if the connection drops")), argv.join(" "));
  }
});

test("the guard's lines go to the run log while it is open, else to the console", async () => {
  const h = harness({ tty: false });
  h.deps.command = (_ctx, dryRun) => {
    if (!dryRun) h.say!('stopping after "x" finishes; the host is left consistent');
    return Promise.resolve(1);
  };
  assertEquals(await main(["upgrade", "2.50.16", "--yes"], h.deps), 1);
  assertEquals(h.logs[0].lines, [
    'ERROR stopping after "x" finishes; the host is left consistent',
  ]);
  h.say!("late");
  assertEquals(h.lines.at(-1), "ERROR late");
});

/** What a killed restore leaves. */
const LEFT = {
  what: "restore of",
  command: "restore",
  backup: "20261212T023000Z_2.49.9",
  startedAt: "2026-12-12T03:00:00.000Z",
  kept: ["the database n8n_pre_restore_x"],
  undo: ["systemctl start n8n"],
};

test("no command changes the host over an unfinished restore; each says what to do", async () => {
  for (const argv of [
    ["install", "--yes"], ["install", "--dry-run"], ["backup"], ["restore", "x", "--yes"],
    ["upgrade", "2.50.16", "--yes"], ["rollback", "--yes"], ["rollback", "--dry-run"],
  ]) {
    const h = harness({ fakeSteps: true });
    h.runner.files.set(UNFINISHED_PATH, JSON.stringify(LEFT));
    assertEquals(await main(argv, h.deps), 1, argv.join(" "));
    const said = argv.includes("--dry-run") ? h.lines : h.logs[0].lines;
    assertEquals(said[0],
      `ERROR the restore of ${LEFT.backup}, started at ${LEFT.startedAt}, has not finished; if no ` +
        "n8c ctl runs now, it was cut off (a reboot, a kill) or it failed", argv.join(" "));
    assert(said.includes("ERROR   systemctl start n8n"));
    assertEquals(said.at(-1), `ERROR ${argv[0]} stopped before changing anything`);
    assert(!h.events.includes("applied"));
    assert(!h.runner.calls.some((c) => c.cmd === "systemctl"), argv.join(" "));
  }
});

test("an unfinished restore whose record cannot be read is still an unfinished one", async () => {
  for (const text of ["", "[]", "{}", JSON.stringify({ ...LEFT, undo: [1] }), JSON.stringify({ ...LEFT, kept: "x" })]) {
    const h = harness();
    h.runner.files.set(UNFINISHED_PATH, text);
    assertEquals(await main(["install", "--dry-run"], h.deps), 1);
    assertEquals(h.lines, [
      `ERROR a restore or rollback has not finished, and its record ${UNFINISHED_PATH} cannot be read`,
      "ERROR n8n is kept from starting until the host is put back, also after a reboot",
      "ERROR look at the newest restore or rollback log in /var/log/n8nctl, and at the databases and " +
      "folders with pre_restore or pre-restore in their name, which hold what it replaced",
      "ERROR once the data is right, run as root: " +
      `rm -f ${UNFINISHED_PATH} ${HOLD_PATH} && systemctl daemon-reload, then systemctl start n8n`,
      "ERROR install stopped before changing anything",
    ]);
  }
});

test("without root, an unfinished restore cannot be seen and the command's own refusal stands", async () => {
  const h = harness();
  h.runner.on("id -u", { stdout: "1000\n" });
  h.runner.exists = (path) =>
    path === UNFINISHED_PATH ? Promise.reject(new PermissionDeniedError("denied")) : Promise.resolve(false);
  assertEquals(await main(["install", "--dry-run"], h.deps), 1);
  assertEquals(h.lines[0], "ERROR preflight: install must run as root (use sudo)");
  h.runner.exists = () => Promise.reject(new Error("disk gone"));
  assertEquals(await main(["install", "--dry-run"], h.deps), 2);
});

// --- snapshot, install --from -------------------------------------------------------------------

const SNAPSHOT = "/root/n8c-snapshot.tar";
const SNAPSHOT_BACKUP = "20261213T030000Z_2.49.9";

/** The harness host with a snapshot file that tar lists and prints. */
function withSnapshot(h: Harness, config = EXAMPLE_YAML): Harness {
  const manifest = {
    formatVersion: 1,
    status: "complete",
    createdAt: "2026-12-13T03:00:00.000Z",
    n8nctlVersion: "0.12.0",
    n8nVersion: "2.49.9",
    nodeVersion: "24.1.0",
    postgresVersion: "16.4",
    qdrantVersion: "none",
    database: "n8n",
    databaseBytes: 8_000_000,
    n8nRunning: true,
    files: Object.fromEntries(
      ["db.dump", "etc-n8n.tar.gz", "var-lib-n8n.tar.gz"].map((f) => [f, { size: 7, sha256: "a".repeat(64) }]),
    ),
    qdrantCollections: [],
    warnings: [],
  };
  const info = { formatVersion: 1, createdAt: "2026-12-13T03:00:00.000Z", n8cVersion: "0.12.0", backup: SNAPSHOT_BACKUP };
  h.runner.files.set(SNAPSHOT, "tar");
  h.runner
    .on(`tar -tf ${SNAPSHOT}`, { stdout: `snapshot.json\nconfig.yaml\n${SNAPSHOT_BACKUP}/manifest.json\n` })
    .on(`tar -xOf ${SNAPSHOT} snapshot.json`, { stdout: JSON.stringify(info) })
    .on(`tar -xOf ${SNAPSHOT} config.yaml`, { stdout: config })
    .on(`tar -xOf ${SNAPSHOT} ${SNAPSHOT_BACKUP}/manifest.json`, { stdout: JSON.stringify(manifest) })
    .on(/^df -Pk /, {
      stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 25000000 1 20000000 9% /\n",
    });
  return h;
}

test("--from belongs to install and --output to discover, export and snapshot", async () => {
  const h = harness();
  const refused: [string[], string][] = [
    [["status", "--from", SNAPSHOT], "status does not take --from"],
    [["snapshot", "--from", SNAPSHOT], "snapshot does not take --from"],
    [["install", "--output", "/x"], "install does not take --output"],
    [["install", "--from"], "--from needs a path"],
    [["snapshot", "--yes"], "snapshot does not take --yes"],
  ];
  for (const [argv, line] of refused) {
    h.lines.length = 0;
    assertEquals(await main(argv, h.deps), 2);
    assertEquals(h.lines, [line]);
  }
  assertEquals(h.events, []);
});

test("snapshot runs like backup: the lock and a log, no question; its dry run takes neither", async () => {
  const h = harness();
  // The bare host of the harness is no host of n8c: backup's own preflight refuses.
  assertEquals(await main(["snapshot", "--output", "/srv/out"], h.deps), 1);
  assertEquals(h.events, ["lock", "log snapshot", "unlock"]);
  assertEquals(h.logs[0].lines.at(-1), "ERROR snapshot stopped before writing anything");
  h.events.length = 0;
  assertEquals(await main(["snapshot", "--dry-run"], h.deps), 1);
  assertEquals(h.events, []);
});

test("install --from with a file that is no snapshot, or whose config is not valid, exits 2 and changes nothing", async () => {
  const h = harness();
  assertEquals(await main(["install", "--from", "/root/none.tar", "--yes"], h.deps), 2);
  assertEquals(h.lines, ["error: /root/none.tar (--from) is not a file"]);

  const bad = withSnapshot(harness(), "n8n: 3\n");
  bad.runner.files.delete(CONFIG);
  assertEquals(await main(["install", "--from", SNAPSHOT, "--yes"], bad.deps), 2);
  assert(bad.lines.length > 0 && bad.lines.every((l) => l.startsWith(`config: config.yaml in ${SNAPSHOT}: `)), bad.lines.join("\n"));
  assertEquals(bad.events, []);
});

test("install --from --dry-run plans the install and the restore without a lock, from the snapshot's config", async () => {
  const h = withSnapshot(harness({ fakeSteps: true }));
  h.runner.files.delete(CONFIG);
  assertEquals(await main(["install", "--from", SNAPSHOT, "--dry-run"], h.deps), 0, h.lines.join("\n"));
  assertEquals(h.events, []);
  assertEquals(h.lines.slice(-5), [
    "install --from step 3 of 4: unpack the backup (dry run)",
    `would unpack the backup ${SNAPSHOT_BACKUP} (1 MB) into /var/backups/n8n`,
    "install --from step 4 of 4: restore the data (dry run)",
    `would restore ${SNAPSHOT_BACKUP}: the database (8 MB), n8n's files`,
    "dry run: nothing changed",
  ]);
  assert(h.lines.includes(`config: the one in the snapshot; it is written to ${CONFIG}`));
  assert(!h.runner.files.has(CONFIG));
});

test("install --from asks once like install and runs guarded like restore", async () => {
  const h = withSnapshot(harness({ fakeSteps: true, tty: true, answer: "y" }));
  // The fake step installs nothing, so the status report fails and nothing is restored.
  assertEquals(await main(["install", "--from", SNAPSHOT], h.deps), 1);
  assertEquals(h.events, ["guard", "lock", "ask", "log install", "applied", "unlock", "dispose"]);
  assertEquals(
    h.logs[0].lines.at(-1),
    "ERROR the install did not finish, so nothing was restored; fix what it names, then run the same command " +
      `again: sudo n8c ctl install --from ${SNAPSHOT}`,
  );
});
