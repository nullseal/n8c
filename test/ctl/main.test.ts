import { PassThrough } from "node:stream";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals } from "./helpers/assert.ts";
import { IS_ROOT, unprivileged } from "./helpers/privileges.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import { type Deps, main, onNode, parseCommandLine, readLineFrom, type RunLog, VERSION } from "../../src/ctl/main.ts";
import { EXAMPLE_YAML } from "./helpers/helpers.ts";
import { backupFolderName } from "../../src/ctl/modules/backup.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";

async function run(argv: string[], runner = new FakeRunner()) {
  const lines: string[] = [];
  const code = await main(argv, {
    runner,
    out: (l) => lines.push(l),
    now: () => new Date("2026-12-13T03:00:00Z"),
  });
  return { code, lines };
}

test("--version prints the version", async () => {
  assertEquals(await run(["--version"]), { code: 0, lines: [VERSION] });
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assertEquals(VERSION, pkg.version);
});

test("--help exits 0, no command exits 2, both print usage", async () => {
  const help = await run(["--help"]);
  assertEquals(help.code, 0);
  assert(help.lines.join("\n").includes("n8c ctl status"));
  assert(help.lines.join("\n").includes("n8c ctl install [--dry-run] [-y]"));
  assert(help.lines.join("\n").includes("n8c ctl backup [--dry-run]"));
  assert(help.lines.join("\n").includes("n8c ctl restore BACKUP [--db-only] [--dry-run] [-y]"));
  assert(help.lines.join("\n").includes("n8c ctl upgrade VERSION [--allow-major] [--dry-run] [-y]"));
  assert(help.lines.join("\n").includes("n8c ctl rollback [BACKUP] [--dry-run] [-y]"));
  assert(help.lines.join("\n").includes("n8c ctl discover [--output PATH]"));
  assertEquals((await run([])).code, 2);
});

test("an unknown command exits 2", async () => {
  const res = await run(["frobnicate"]);
  assertEquals(res.code, 2);
  assertEquals(res.lines[0], "unknown command: frobnicate");
});

test("upgrade needs one exact VERSION; rollback takes at most one BACKUP", async () => {
  assertEquals(await run(["upgrade"]), { code: 2, lines: ["upgrade needs VERSION"] });
  for (const v of ["latest", "2.50", "v2.50.16", "2.50.16-beta.1"]) {
    assertEquals(await run(["upgrade", v]), {
      code: 2,
      lines: ["VERSION must be an exact version like 2.50.16"],
    });
  }
  assertEquals(await run(["upgrade", "2.50.16", "x"]), {
    code: 2,
    lines: ["unexpected argument: x"],
  });
  assertEquals(await run(["upgrade", "2.50.16", "--db-only"]), {
    code: 2,
    lines: ["upgrade does not take --db-only"],
  });
  assertEquals(await run(["rollback", "a", "b"]), { code: 2, lines: ["unexpected argument: b"] });
  assertEquals(await run(["rollback", "--allow-major"]), {
    code: 2,
    lines: ["rollback does not take --allow-major"],
  });
  assertEquals(await run(["install", "--allow-major"]), {
    code: 2,
    lines: ["install does not take --allow-major"],
  });
  // Arguments are fine; the missing config is what stops these.
  for (const argv of [["rollback"], ["rollback", "x"], ["upgrade", "2.50.16", "--allow-major"]]) {
    assertEquals((await run(argv)).lines, [
      "config: config file not found: /etc/n8nctl/config.yaml",
    ]);
  }
});

test("options of another command are refused", async () => {
  assertEquals(await run(["status", "--dry-run"]), {
    code: 2,
    lines: ["status does not take --dry-run"],
  });
  assertEquals(await run(["install", "--json"]), {
    code: 2,
    lines: ["install does not take --json"],
  });
});

test("backup takes no --yes or --db-only and no argument", async () => {
  assertEquals(await run(["backup", "--yes"]), { code: 2, lines: ["backup does not take --yes"] });
  assertEquals(await run(["backup", "--db-only"]), {
    code: 2,
    lines: ["backup does not take --db-only"],
  });
  assertEquals(await run(["backup", "x"]), { code: 2, lines: ["unexpected argument: x"] });
});

test("restore needs exactly one BACKUP argument", async () => {
  assertEquals(await run(["restore"]), { code: 2, lines: ["restore needs BACKUP"] });
  assertEquals(await run(["restore", "a", "b"]), { code: 2, lines: ["unexpected argument: b"] });
  assertEquals(await run(["status", "x"]), { code: 2, lines: ["unexpected argument: x"] });
});

test("status with a missing config exits 2", async () => {
  const res = await run(["status"]);
  assertEquals(res, { code: 2, lines: ["config: config file not found: /etc/n8nctl/config.yaml"] });
});

test("status reads --config and runs the checks", async () => {
  const r = new FakeRunner();
  r.files.set("/tmp/c.yaml", EXAMPLE_YAML);
  const res = await run(["status", "--config", "/tmp/c.yaml", "--json"], r);
  assertEquals(res.code, 1);
  assertEquals(JSON.parse(res.lines[0]).ok, false);
});

test("an unknown option exits 2 with one line and runs nothing", async () => {
  for (const flag of ["--jsn", "-v"]) {
    const r = new FakeRunner();
    const res = await run(["status", flag], r);
    assertEquals(res, { code: 2, lines: [`unknown option: ${flag}`] });
    assertEquals(r.calls.length, 0);
  }
});

test("--config without a value exits 2 with one line", async () => {
  for (const argv of [["status", "--config"], ["status", "--config", "--json"]]) {
    assertEquals(await run(argv), { code: 2, lines: ["--config needs a path"] });
  }
});

test("an extra argument exits 2 with one line", async () => {
  assertEquals(await run(["status", "--config", "/x", "extra"]), {
    code: 2,
    lines: ["unexpected argument: extra"],
  });
});

test("an unreadable config exits 2", async () => {
  const r = new FakeRunner();
  r.readFile = () => Promise.reject(new PermissionDeniedError("permission denied"));
  assertEquals(await run(["status"], r), {
    code: 2,
    lines: ["config: config file not readable: /etc/n8nctl/config.yaml"],
  });
});

test("an unexpected error prints one line and exits 2", async () => {
  const r = new FakeRunner();
  r.readFile = () => Promise.reject(new Error("disk on fire"));
  assertEquals(await run(["status"], r), { code: 2, lines: ["error: disk on fire"] });
});

test("discover takes --output and nothing else; other commands do not take --output", async () => {
  assertEquals(await run(["discover", "--config", "/x"]), {
    code: 2,
    lines: ["discover does not take --config"],
  });
  assertEquals(await run(["discover", "--config=/x"]), {
    code: 2,
    lines: ["discover does not take --config"],
  });
  for (const flag of ["--dry-run", "--yes", "--json"]) {
    assertEquals(await run(["discover", flag]), {
      code: 2,
      lines: [`discover does not take ${flag}`],
    });
  }
  assertEquals(await run(["discover", "x"]), { code: 2, lines: ["unexpected argument: x"] });
  for (const argv of [["discover", "--output"], ["discover", "--output="]]) {
    assertEquals(await run(argv), { code: 2, lines: ["--output needs a path"] });
  }
  assertEquals(await run(["status", "--output", "/tmp/x.yaml"]), {
    code: 2,
    lines: ["status does not take --output"],
  });
});

test("discover runs without a config and changes nothing", async () => {
  const user = new FakeRunner();
  user.on("id -u", { stdout: "1000\n" });
  const res = await run(["discover"], user);
  assertEquals(res.code, 1);
  assert(res.lines[0].startsWith("discover must run as root (use sudo)"));

  const r = new FakeRunner();
  r.on("id -u", { stdout: "0\n" });
  r.files.set("/tmp/c.yaml", "already here\n");
  assertEquals(await run(["discover", "--output", "/tmp/c.yaml"], r), {
    code: 1,
    lines: [
      "discover: /tmp/c.yaml exists; discover never overwrites a file: remove it or pick " +
      "another path",
    ],
  });
  assertEquals(r.files.get("/tmp/c.yaml"), "already here\n");
});

test("install, restore, upgrade and rollback do not change the host from Node.js; dry runs do", async () => {
  const onNode = async (argv: string[]) => {
    const lines: string[] = [];
    const r = new FakeRunner();
    const code = await main(argv, { runner: r, out: (l) => lines.push(l), node: "/usr/bin/node" });
    return { code, lines, calls: r.calls.length };
  };
  for (const argv of [["install", "--yes"], ["restore", "x"], ["upgrade", "2.50.16"], ["rollback"]]) {
    const res = await onNode(argv);
    assertEquals(res.code, 2);
    assertEquals(res.calls, 0);
    assertEquals(res.lines, [
      `n8c ctl ${argv[0]} runs only from the n8c server binary (/usr/local/bin/n8c), which ` +
      `carries its own runtime; this n8c runs on Node.js (/usr/bin/node), which ${argv[0]} may ` +
      "change. --dry-run works here.",
    ]);
  }
  // A dry run and the read-only commands go on to read the config.
  for (const argv of [["install", "--dry-run"], ["status"], ["backup"]]) {
    assertEquals((await onNode(argv)).lines, ["config: config file not found: /etc/n8nctl/config.yaml"]);
  }
});

test("the command line reads like n8nctl's: values, booleans, short flags and --", () => {
  const parsed = (argv: string[]) => parseCommandLine(argv);
  assertEquals(parsed(["status", "--config=/a.yaml", "--json=false"]).args.config, "/a.yaml");
  assertEquals(parsed(["status", "--json=false"]).args.json, false);
  assertEquals(parsed(["status", "--json", "false"]).args, { ...parsed(["status"]).args, json: false });
  assertEquals(parsed(["status", "--json", "true"]).args.json, true);
  assertEquals(parsed(["install", "-hy"]).args.help, true);
  assertEquals(parsed(["install", "-hy"]).args.yes, true);
  assertEquals(parsed(["install", "-yv"]).unknown, "-yv");
  assertEquals(parsed(["restore", "--", "--odd-name"]).args._, ["restore", "--odd-name"]);
  assertEquals(parsed(["status", "--config", "-"]).args.config, "");
  assertEquals(parsed(["status", "--nope=1", "--nada"]).unknown, "--nope=1");
  assertEquals(parsed(["status", "-"]).args._, ["status", "-"]);
});

test("--h and --y are help and yes, as in @std/cli", () => {
  assertEquals(parseCommandLine(["status", "--h"]), parseCommandLine(["status", "--help"]));
  assertEquals(parseCommandLine(["install", "--y"]).args.yes, true);
  assertEquals(parseCommandLine(["status", "--h=false"]).args.help, false);
  const no = parseCommandLine(["install", "--y", "false"]);
  assertEquals(no, { args: { ...parseCommandLine(["install"]).args }, unknown: null });
});

test("a value written onto a short flag counts as @std/cli's value would: false when empty or zero", async () => {
  const yes = (arg: string) => parseCommandLine(["install", arg]).args.yes;
  for (const arg of ["-y=1", "-y=false", "-y=x", "-y-", "-y.5", "-y12"]) assertEquals(yes(arg), true, arg);
  for (const arg of ["-y0", "-y=0", "-y=", "-y=-0", "-y00", "-y=0e5"]) assertEquals(yes(arg), false, arg);
  // A value on the first flag of a group belongs to it: -hy=false is help with the value "y=false".
  assertEquals(parseCommandLine(["install", "-hy=false"]).args, {
    ...parseCommandLine(["install"]).args,
    help: true,
  });
  assertEquals(parseCommandLine(["install", "-hy0"]).args.yes, false);
  assertEquals(parseCommandLine(["install", "-yh.0"]).args.help, false);
  assertEquals(parseCommandLine(["status", "-x=1"]).unknown, "-x=1");
  // A non-word character after a flag starts its value; a digit is no flag of a group.
  assertEquals(parseCommandLine(["install", "-y.x"]).args.yes, true);
  assertEquals(parseCommandLine(["install", "-y-"]).args.yes, true);
  assertEquals(parseCommandLine(["status", "-1y"]).unknown, "-1y");
  // The run then goes on as with no -y.
  assertEquals((await run(["install", "-y0"])).lines, ["config: config file not found: /etc/n8nctl/config.yaml"]);
});

test("the last short flag of a group takes a following true or false", () => {
  const empty = parseCommandLine(["install"]).args;
  assertEquals(parseCommandLine(["install", "-y", "false"]).args, empty);
  assertEquals(parseCommandLine(["install", "-hy", "false"]).args, { ...empty, help: true });
  assertEquals(parseCommandLine(["install", "-yh", "false"]).args, { ...empty, yes: true });
  assertEquals(parseCommandLine(["install", "-y", "true"]).args, { ...empty, yes: true });
  assertEquals(parseCommandLine(["restore", "-y", "x"]).args, { ...empty, _: ["restore", "x"], yes: true });
  assertEquals(parseCommandLine(["status", "-x", "false"]).unknown, "-x");
});

test("arguments read as numbers, as @std/cli gives them; after -- they stay as written", () => {
  assertEquals(parseCommandLine(["restore", "007"]).args._, ["restore", "7"]);
  assertEquals(parseCommandLine(["restore", "--", "007"]).args._, ["restore", "007"]);
  assertEquals(parseCommandLine(["restore", "--", "-y", "--"]).args, {
    ...parseCommandLine(["restore", "-y=0"]).args,
    _: ["restore", "-y", "--"],
  });
  assertEquals(parseCommandLine(["status", "--no-json"]).unknown, "--no-json");
  assertEquals(parseCommandLine(["status", "--config", "true"]).args.config, "true");
  assertEquals(parseCommandLine(["status", "--config", ""]).args.config, "");
});

test("readLineFrom reads one line from a stream, without its line end", async () => {
  const one = new PassThrough();
  const line = readLineFrom(one);
  one.write("y");
  one.write("es\r\nmore\n");
  assertEquals(await line, "yes");
  const ended = new PassThrough();
  const last = readLineFrom(ended);
  ended.end("no newline");
  assertEquals(await last, "no newline");
  const empty = new PassThrough();
  const none = readLineFrom(empty);
  empty.end();
  assertEquals(await none, null);
  const text = new PassThrough({ encoding: "utf8" });
  const decoded = readLineFrom(text);
  text.write("ü\n");
  assertEquals(await decoded, "ü");
});

test("onNode is the path of Node.js, and undefined where Deno runs n8c", () => {
  if ("Deno" in globalThis) {
    // This run is on Deno, as the server binary is.
    assertEquals(onNode(), undefined);
    return;
  }
  assertEquals(onNode(), process.execPath);
  const g = globalThis as { Deno?: unknown };
  g.Deno = {};
  try {
    assertEquals(onNode(), undefined);
  } finally {
    delete g.Deno;
  }
});

/** A runner whose config is the example one. */
function configured(): FakeRunner {
  const r = new FakeRunner();
  r.files.set("/etc/n8nctl/config.yaml", EXAMPLE_YAML);
  return r;
}

/** A run log in memory, without a file or `detail`. */
class PlainLog extends MemoryLogger implements RunLog {
  closed = false;
  close() {
    this.closed = true;
  }
}

async function runWith(argv: string[], deps: Partial<Deps>) {
  const lines: string[] = [];
  const code = await main(argv, { runner: configured(), out: (l) => lines.push(l), now: () => new Date(0), ...deps });
  return { code, lines };
}

test("without a runner main makes a real one, which reads the config", async () => {
  for (const argv of [["status"], ["restore", "b1", "--dry-run"]]) {
    const lines: string[] = [];
    const code = await main([...argv, "--config", "/nonexistent/n8c-ctl-test.yaml"], { out: (l) => lines.push(l) });
    assertEquals({ code, lines }, { code: 2, lines: ["config: config file not found: /nonexistent/n8c-ctl-test.yaml"] });
  }
});

test("status takes the time of day when none is given", async () => {
  // A backup made three hours ago, as the clock reads now.
  const r = configured();
  const made = new Date(Date.now() - 3 * 3_600_000 - 60_000);
  const folder = `/var/backups/n8n/${backupFolderName(made, "2.49.9")}`;
  r.files.set(`${folder}/manifest.json`, JSON.stringify({ status: "complete", createdAt: made.toISOString() }));
  const lines: string[] = [];
  await main(["status"], { runner: r, out: (l) => lines.push(l) });
  assert(lines.some((l) => l.includes(`${folder.slice(17)}, 3 hours old`)), lines.join("\n"));
});

test("the dry runs of backup, upgrade, rollback and restore run the commands themselves", async () => {
  const cases: [string[], string][] = [
    [["backup", "--dry-run"], "ERROR preflight: backup must run as root (use sudo)"],
    [["upgrade", "2.50.16", "--dry-run"], "ERROR preflight: upgrade must run as root (use sudo)"],
    [["rollback", "--dry-run"], "ERROR preflight: rollback must run as root (use sudo)"],
    [["rollback", "b1", "--dry-run"], "ERROR preflight: rollback must run as root (use sudo)"],
    [["restore", "b1", "--dry-run"], "ERROR preflight: restore must run as root (use sudo)"],
  ];
  for (const [argv, line] of cases) {
    const res = await runWith(argv, {});
    assertEquals(res.code, 1, argv.join(" "));
    assert(res.lines.includes(line), res.lines.join("\n"));
  }
});

test("something other than an Error thrown is printed as it is", async () => {
  const res = await runWith(["backup", "--dry-run"], { command: () => Promise.reject("boom") });
  assertEquals(res, { code: 2, lines: ["error: boom"] });
});

test("a lock or log that fails for another reason ends the run as an unexpected error", async () => {
  const lockFails = await runWith(["backup"], { lock: () => Promise.reject(new Error("no /run")) });
  assertEquals(lockFails, { code: 2, lines: ["error: no /run"] });
  const released: string[] = [];
  const lock = () => Promise.resolve({ release: () => Promise.resolve(void released.push("lock")) });
  const logFails = await runWith(["backup"], {
    lock,
    openLog: () => {
      throw new Error("disk full");
    },
  });
  assertEquals(logFails, { code: 2, lines: ["error: disk full"] });
  const logDenied = await runWith(["backup"], {
    lock,
    openLog: () => {
      throw new PermissionDeniedError("denied");
    },
  });
  assertEquals(logDenied, {
    code: 1,
    lines: ["backup must run as root (use sudo): cannot write the log in /var/log/n8nctl"],
  });
  assertEquals(released, ["lock", "lock"]);
});

test("a run log without a file gets the plain runner, and an unexpected error as an error line", async () => {
  const log = new PlainLog();
  const lock = () => Promise.resolve({ release: () => Promise.resolve() });
  const res = await runWith(["backup"], {
    lock,
    openLog: () => log,
    command: (ctx) => {
      assert(ctx.runner instanceof FakeRunner, "no LoggingRunner without detail");
      return Promise.reject("boom");
    },
  });
  assertEquals(res, { code: 2, lines: ["error: boom"] });
  assertEquals(log.lines, ["ERROR unexpected error: boom"]);
  assertEquals(log.closed, true);
  const second = new PlainLog();
  const res2 = await runWith(["backup"], {
    lock,
    openLog: () => second,
    command: () => Promise.reject(new Error("disk gone")),
  });
  assertEquals(res2, { code: 2, lines: ["error: disk gone"] });
  assertEquals(second.lines, ["ERROR unexpected error: disk gone"]);
});

test("a guarded run holds the process's own signal guard by default, and lets it go", async () => {
  const before = process.listenerCount("SIGINT");
  let during = -1;
  const res = await runWith(["restore", "b1", "--yes"], {
    lock: () => Promise.resolve({ release: () => Promise.resolve() }),
    openLog: () => new PlainLog(),
    command: () => {
      during = process.listenerCount("SIGINT");
      return Promise.resolve(0);
    },
  });
  assertEquals(res, { code: 0, lines: [] });
  assertEquals([during, process.listenerCount("SIGINT")], [before + 1, before]);
});

test("without root's rights the default lock and log say to use sudo", { skip: IS_ROOT && !process.seteuid }, async () => {
  // As root this runs as nobody: /run and /var/log stay as they are.
  const lockRes = await unprivileged(() => runWith(["backup"], {}));
  assertEquals(lockRes, { code: 1, lines: ["backup must run as root (use sudo): cannot open the lock /run/n8nctl.lock"] });
  const logRes = await unprivileged(() =>
    runWith(["backup"], { lock: () => Promise.resolve({ release: () => Promise.resolve() }) })
  );
  assertEquals(logRes, {
    code: 1,
    lines: ["backup must run as root (use sudo): cannot write the log in /var/log/n8nctl"],
  });
});

test("by default the question reads stdin, and only a terminal is asked", async () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const code = `import { main } from ${url("../../src/ctl/main.ts")};
import { FakeRunner } from ${url("../../src/ctl/core/fake-runner.ts")};
import { EXAMPLE_YAML } from ${url("./helpers/helpers.ts")};
const runner = new FakeRunner();
runner.files.set("/etc/n8nctl/config.yaml", EXAMPLE_YAML);
const lock = () => Promise.resolve({ release: () => Promise.resolve() });
const deps = { runner, lock, command: () => Promise.resolve(0) };
console.log(await main(["restore", "b1"], deps));
console.log(await main(["restore", "b1"], { ...deps, isTerminal: () => true }));
`;
  // Deno finds n8c's npm packages from a working folder in the package.
  const args = "Deno" in globalThis ? ["eval", code] : ["--input-type=module", "-e", code];
  const cwd = new URL("../..", import.meta.url).pathname;
  const child = execFile(process.execPath, args, { cwd, timeout: 30_000 });
  child.stdin!.end("n\n");
  let out = "";
  child.stdout!.on("data", (d) => (out += d));
  await new Promise((resolve) => child.on("close", resolve));
  assertEquals(out.split("\n"), [
    "restore: stdin is not a terminal; pass --yes to restore without the question",
    "2",
    "Plan:",
    "Proceed? [y/N]",
    "restore: cancelled, nothing changed",
    "1",
    "",
  ]);
});
