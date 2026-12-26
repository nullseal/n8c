import { packageVersion } from "../package-version.ts";
import { runAdopt, runAdoptUndo } from "./commands/adopt.ts";
import { runBackup } from "./commands/backup.ts";
import { runDiscover } from "./commands/discover.ts";
import { DEFAULT_OUTPUT, runExport } from "./commands/export.ts";
import { runInstall } from "./commands/install.ts";
import {
  DEFAULT_SNAPSHOT_OUTPUT,
  readSnapshot,
  runInstallFrom,
  runSnapshot,
  type SnapshotSource,
} from "./commands/snapshot.ts";
import { runRestore } from "./commands/restore.ts";
import { runRollback } from "./commands/rollback.ts";
import { runStatus } from "./commands/status.ts";
import { runUpgrade } from "./commands/upgrade.ts";
import type { ActionWatch } from "./core/action.ts";
import { adoptionLines } from "./core/adoption.ts";
import { type Config, ConfigError, DEFAULT_CONFIG_PATH, loadConfig } from "./core/config.ts";
import type { InstallContext } from "./core/context.ts";
import { acquireHostLock, type Lock, LOCK_PATH, LockError } from "./core/lock.ts";
import { RunGuard } from "./core/interrupt.ts";
import { ConsoleLogger, FileLogger, logFileName, type Logger, safeEcho } from "./core/log.ts";
import { CONFIG_DIR, FOLDERS, inPlace, logPlace, namesHere, place, STATE_DIR } from "./core/places.ts";
import { LoggingRunner } from "./core/logging-runner.ts";
import { RealRunner } from "./core/real-runner.ts";
import type { Runner } from "./core/runner.ts";
import { openState } from "./core/state.ts";
import type { Step } from "./core/step.ts";
import { unfinishedLines } from "./core/unfinished.ts";
import { EXACT_VERSION } from "./core/version.ts";
import { PermissionDeniedError } from "./core/errors.ts";

/** The version of n8c, which `ctl` is part of. */
export const VERSION = packageVersion();

const USAGE = `n8c ctl ${VERSION} - install and operate a self-hosted n8n server

Usage:
  n8c ctl install [--dry-run] [-y] [--config PATH]  set up this host; safe to re-run
  n8c ctl install --from FILE [--dry-run] [-y] [--config PATH]
                                                    set up this host from a snapshot file of
                                                    another host: its config, then its data
  n8c ctl status [--json] [--config PATH]           check the host; changes nothing
  n8c ctl backup [--dry-run] [--config PATH]        write a backup into backup.directory
  n8c ctl snapshot [--dry-run] [--output FOLDER] [--config PATH]
                                                    make a backup and write it, the config and
                                                    the secrets file into one file, for
                                                    install --from on another host
  n8c ctl restore BACKUP [--db-only] [--dry-run] [-y] [--config PATH]
                                                    put the host back to a backup (BACKUP is
                                                    a folder name in backup.directory)
  n8c ctl upgrade VERSION [--allow-major] [--dry-run] [-y] [--config PATH]
                                                    back up, then move n8n to VERSION
  n8c ctl rollback [BACKUP] [--dry-run] [-y] [--config PATH]
                                                    go back to the n8n version and data of a
                                                    backup (default: the last upgrade's)
  n8c ctl discover [--output PATH]                  write a config template from the n8n stack
                                                    already on this host; changes nothing
  n8c ctl export [--dry-run] [--output FOLDER]      write a backup of an n8n that somebody set up
                                                    by hand on this host, for restore on a host
                                                    that n8c ctl installed; changes nothing else
  n8c ctl adopt [--undo] [--dry-run] [-y] [--config PATH]
                                                    take over an n8n that a systemd unit runs
                                                    and its Postgres on this host, both set up
                                                    by hand; with the qdrant block also a
                                                    qdrant; --undo goes back to the old one

Options:
  --config PATH   host config (default ${DEFAULT_CONFIG_PATH})
  --output PATH   discover: write the config to PATH, which must not exist (default: print it);
                  export: the folder in which it makes the backup's own folder (default
                  ${DEFAULT_OUTPUT}); snapshot: the folder for its file (default
                  ${DEFAULT_SNAPSHOT_OUTPUT})
  --from FILE     install: a file that snapshot wrote on another host
  --dry-run       show what the command would change, change nothing
  -y, --yes       do not ask before changing the host (install, restore, upgrade,
                  rollback, adopt)
  --undo          put back the n8n or the qdrant that adopt took over last
  --db-only       restore only the database; files and qdrant stay as they are
  --allow-major   let upgrade move to another major version of n8n
  --json          print the status report as JSON
  --version       print the version
  -h, --help      print this help

Exit codes: 0 success, 1 a check or step failed, 2 usage, config or unexpected error.`;

/** Options each command accepts, besides --config and --help. */
const COMMAND_FLAGS: Record<string, string[]> = {
  status: ["json"],
  install: ["dry-run", "yes"],
  backup: ["dry-run"],
  snapshot: ["dry-run"],
  restore: ["dry-run", "yes", "db-only"],
  upgrade: ["dry-run", "yes", "allow-major"],
  rollback: ["dry-run", "yes"],
  discover: [],
  export: ["dry-run"],
  adopt: ["dry-run", "yes", "undo"],
};
const BOOLEAN_FLAGS = ["json", "dry-run", "yes", "db-only", "allow-major", "undo"] as const;
const STRING_OPTIONS = ["config", "output", "from"] as const;
const SHORT: Record<string, string> = { h: "help", y: "yes" };

/** The options that take a value; the others are booleans. */
const STRINGS = new Set<string>(STRING_OPTIONS);
/** Every boolean name, short ones included. */
const BOOLEANS = new Set<string>(["help", "version", ...BOOLEAN_FLAGS, ...Object.keys(SHORT)]);

// These follow @std/cli 1.0.32's parse_args.ts (MIT), as do the steps of parseCommandLine.
const FLAG_REGEXP = /^(?:-(?:(?<doubleDash>-)(?<negated>no-)?)?)(?<key>.+?)(?:=(?<value>.*))?$/s;
const LETTER_REGEXP = /[A-Za-z]/;
const NUMBER_REGEXP = /-?\d+(\.\d*)?(e-?\d+)?$/;
const VALUE_REGEXP = /=(?<value>.+)/;
const SPECIAL_CHAR_REGEXP = /\W/;

/** Whether @std/cli reads `text` as a number. */
function isNumber(text: string): boolean {
  return /\S/.test(text) && Number.isFinite(Number(text));
}

/**
 * Whether a value written onto a short flag (`-y=0`, `-y0`) is truthy as @std/cli gives it: a
 * number when it reads as one, else the string.
 */
function truthy(value: string): boolean {
  return isNumber(value) ? Number(value) !== 0 : value !== "";
}

/** The command line as `ctl` reads it. */
interface Args {
  _: string[];
  help: boolean;
  version: boolean;
  json: boolean;
  "dry-run": boolean;
  yes: boolean;
  "db-only": boolean;
  "allow-major": boolean;
  undo: boolean;
  config?: string;
  output?: string;
  from?: string;
}

/**
 * Reads the command line; its argument loop follows `parseArgs` of
 * @std/cli 1.0.32 with ctl's booleans, `config`, `output` and `from` as strings, and `-h`, `-y` as
 * aliases, so every message stays the same. In short: `--opt=value` and `--opt value`; a string
 * option with no value, or one followed by an option, is ""; a long boolean takes `=value`
 * (anything but "false" is true) or a following `true` or `false`; `-hy` is `-h -y`; a short
 * flag takes a value written onto it (`-y=0`, `-y0`, false when "" or a numeric zero) or a
 * following `true` or `false`; `--h` and `--y` are help and yes; an argument that is a number
 * is read as one (`007` is `7`); everything after the first `--` is an argument as written. A
 * boolean is true when @std/cli's value is truthy. The first unknown option is returned as it
 * was written.
 */
export function parseCommandLine(argv: string[]): { args: Args; unknown: string | null } {
  const strings: Partial<Record<string, string>> = {};
  const booleans: Partial<Record<string, boolean>> = {};
  const _: string[] = [];
  let unknown: string | null = null;
  /** @std/cli's setArgument: a known option keeps the value, the first unknown one is noted. */
  const set = (key: string, value: string | boolean, arg: string) => {
    if (STRINGS.has(key)) strings[key] = value as string;
    else if (!BOOLEANS.has(key)) unknown ??= arg;
    else booleans[SHORT[key] ?? key] = typeof value === "string" ? truthy(value) : value;
  };
  // Everything after the first "--" is an argument, as written.
  const end = argv.indexOf("--");
  const words = end === -1 ? argv : argv.slice(0, end);
  const rest = end === -1 ? [] : argv.slice(end + 1);
  words: for (let i = 0; i < words.length; i++) {
    const arg = words[i];
    const groups = FLAG_REGEXP.exec(arg)?.groups;
    if (!groups) {
      _.push(isNumber(arg) ? String(Number(arg)) : arg);
      continue;
    }
    const { doubleDash, negated, value } = groups;
    let key = groups.key;
    if (doubleDash) {
      if (value !== undefined) {
        set(key, BOOLEANS.has(key) ? value !== "false" : value, arg);
        continue;
      }
      if (negated) key = `no-${key}`;
      const next = words[i + 1];
      // @std/cli lets any non-boolean take the next word; only a string option keeps it, and an
      // unknown option ends the run whatever follows it.
      if (STRINGS.has(key) && next && !next.startsWith("-")) {
        set(key, next, arg);
        i++;
      } else if (next === "true" || next === "false") {
        set(key, next === "true", arg);
        i++;
      } else set(key, STRINGS.has(key) ? "" : true, arg);
      continue;
    }
    // A group of short flags: all letters but the last, which may take the next word.
    const letters = arg.slice(1, -1);
    for (let j = 0; j < letters.length; j++) {
      const letter = letters[j];
      const after = arg.slice(j + 2);
      if (after === "-") {
        set(letter, after, arg);
        continue;
      }
      if (after === "=") {
        set(letter, "", arg);
        continue words;
      }
      if (LETTER_REGEXP.test(letter)) {
        const written = VALUE_REGEXP.exec(after)?.groups?.value;
        if (written !== undefined) {
          set(letter, written, arg);
          continue words;
        }
        if (NUMBER_REGEXP.test(after)) {
          set(letter, after, arg);
          continue words;
        }
      }
      if (SPECIAL_CHAR_REGEXP.test(letters[j + 1] ?? "")) {
        set(letter, after, arg);
        continue words;
      }
      set(letter, true, arg); // no string option has a short name
    }
    key = arg.slice(-1);
    if (key === "-") continue;
    // As above, only `true` or `false` after the last flag changes what a run does.
    const next = words[i + 1];
    if (next === "true" || next === "false") {
      set(key, next === "true", arg);
      i++;
    } else set(key, true, arg);
  }
  _.push(...rest);
  return {
    args: {
      _,
      help: booleans.help ?? false,
      version: booleans.version ?? false,
      json: booleans.json ?? false,
      "dry-run": booleans["dry-run"] ?? false,
      yes: booleans.yes ?? false,
      "db-only": booleans["db-only"] ?? false,
      "allow-major": booleans["allow-major"] ?? false,
      undo: booleans.undo ?? false,
      config: strings.config,
      output: strings.output,
      from: strings.from,
    },
    unknown,
  };
}

/** The arguments after the command each command takes, in order. */
const POSITIONAL: Record<string, { name: string; optional?: boolean }[]> = {
  restore: [{ name: "BACKUP" }],
  upgrade: [{ name: "VERSION" }],
  rollback: [{ name: "BACKUP", optional: true }],
};

/**
 * The long runs that stop n8n: they survive a dropped SSH session and stop only between two
 * actions on Ctrl-C (`src/ctl/core/interrupt.ts`).
 */
const GUARDED = ["restore", "upgrade", "rollback", "adopt"];

/**
 * Commands that change n8n or the Node.js it runs on. They run only from the n8c server binary,
 * which carries its own runtime: `install` and `upgrade` manage the host's Node.js, and n8c must
 * not replace the runtime it runs on. A dry run changes nothing and runs anywhere.
 */
const SERVER_BINARY_ONLY = ["install", "restore", "upgrade", "rollback", "adopt"];

/** The log of one mutating run. */
export interface RunLog extends Logger {
  /** Where the log is kept, when it is a file. */
  path?: string;
  /** A line for the log file only (command lines); not shown on the console. */
  detail?(line: string): void;
  close(): void;
}

export interface Deps {
  runner: Runner;
  out: (line: string) => void;
  now: () => Date;
  /** Whether stdin is a terminal a person can answer on. */
  isTerminal: () => boolean;
  /** One line from stdin without its newline; null at end of input. */
  readLine: () => Promise<string | null>;
  /** Take the host-wide lock. */
  lock: () => Promise<Lock>;
  /** Open the log of a mutating run. */
  openLog: (command: string, now: Date, out: (line: string) => void, dir: string) => RunLog;
  /** Replaces the install steps; for tests of the command flow only. */
  installSteps?: (ctx: InstallContext) => Step[];
  /** Replaces what backup, restore, upgrade or rollback does; for tests of the command flow. */
  command?: (ctx: InstallContext, dryRun: boolean, watch?: ActionWatch) => Promise<number>;
  /** The signal guard of a long run (GUARDED); `say` prints a line. */
  guard: (say: (line: string) => void) => Guard;
  /**
   * The path of Node.js when n8c runs on it, not as the server binary: the commands of
   * SERVER_BINARY_ONLY then refuse to change the host.
   */
  node?: string;
}

/** What a long run needs of its signal guard. */
export interface Guard extends ActionWatch {
  dispose(): void;
}

/** Reads stdin up to the first newline. */
export function readLineFrom(stdin: NodeJS.ReadableStream): Promise<string | null> {
  const decoder = new TextDecoder();
  let text = "";
  return new Promise((resolve) => {
    const done = (line: string | null) => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onEnd);
      stdin.pause();
      resolve(line);
    };
    const onData = (chunk: Buffer | string) => {
      text += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      const nl = text.indexOf("\n");
      if (nl >= 0) done(text.slice(0, nl).replace(/\r$/, ""));
    };
    const onEnd = () => done(text === "" ? null : text);
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onEnd);
    stdin.resume();
  });
}

const defaults: Omit<Deps, "runner" | "out" | "now"> = {
  isTerminal: () => process.stdin.isTTY === true,
  readLine: () => readLineFrom(process.stdin),
  lock: () => acquireHostLock(),
  openLog: (command, now, out, dir) => new FileLogger(`${dir}/${logFileName(command, now)}`, out),
  guard: (say) => new RunGuard(say),
};

export async function main(argv: string[], deps: Partial<Deps> = {}): Promise<number> {
  // A console that went away (a dropped SSH session) must never end a run.
  const out = safeEcho(deps.out ?? ((line: string) => console.log(line)));
  try {
    return await run(argv, deps, out);
  } catch (e) {
    // Never a stack trace: one line, usage-or-config exit code.
    out(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

async function run(
  argv: string[],
  deps: Partial<Deps>,
  out: (line: string) => void,
): Promise<number> {
  const now = deps.now ?? (() => new Date());
  const { args, unknown } = parseCommandLine(argv);

  if (unknown !== null) {
    out(`unknown option: ${unknown}`);
    return 2;
  }
  for (const option of STRING_OPTIONS) {
    if (args[option] === "") {
      out(`--${option} needs a path`);
      return 2;
    }
  }
  if (args.version) {
    out(VERSION);
    return 0;
  }
  const command = args._[0];
  if (args.help || command === undefined) {
    out(USAGE);
    return args.help ? 0 : 2;
  }
  const flags = COMMAND_FLAGS[String(command)];
  if (flags === undefined) {
    out(`unknown command: ${command}`);
    out(USAGE);
    return 2;
  }
  for (const flag of BOOLEAN_FLAGS) {
    if (args[flag] && !flags.includes(flag)) {
      out(`${command} does not take --${flag}`);
      return 2;
    }
  }
  // discover and export run on a host with no config yet, and write where they are told.
  const noConfig = command === "discover" || command === "export";
  const wrong = [
    ...(noConfig ? ["config" as const] : []),
    ...(noConfig || command === "snapshot" ? [] : ["output" as const]),
    ...(command === "install" ? [] : ["from" as const]),
  ].find((option) => args[option] !== undefined);
  if (wrong !== undefined) {
    out(`${command} does not take --${wrong}`);
    return 2;
  }
  const positional = POSITIONAL[String(command)] ?? [];
  if (args._.length > positional.length + 1) {
    out(`unexpected argument: ${args._[positional.length + 1]}`);
    return 2;
  }
  const missing = positional.slice(args._.length - 1).find((p) => !p.optional);
  if (missing) {
    out(`${command} needs ${missing.name}`);
    return 2;
  }
  if (command === "upgrade" && !EXACT_VERSION.test(String(args._[1]))) {
    out("VERSION must be an exact version like 2.50.16");
    return 2;
  }
  if (deps.node && SERVER_BINARY_ONLY.includes(command) && !args["dry-run"]) {
    out(
      `n8c ctl ${command} runs only from the n8c server binary (/usr/local/bin/n8c), which ` +
        `carries its own runtime; this n8c runs on Node.js (${deps.node}), which ${command} ` +
        "may change. --dry-run works here.",
    );
    return 2;
  }

  // The children of a long run get sessions of their own, so a hangup or Ctrl-C reaches only
  // n8c (see GUARDED).
  const runner = deps.runner ??
    new RealRunner({ detached: GUARDED.includes(String(command)) || args.from !== undefined });
  // Before anything else: a thing under its old and its new name at once is for the operator to settle.
  const uses = command === "install" ? FOLDERS : [CONFIG_DIR, STATE_DIR] as const;
  for (const dir of uses) await place(runner, dir);
  if (command === "discover") {
    // Read-only, and run on a host with no config yet: no config, lock or run log.
    return await runDiscover(runner, { output: args.output, version: VERSION, now: now() }, out);
  }
  if (command === "export") {
    // It changes nothing but the folder it writes: no lock and no run log on somebody else's host.
    return await runExport(
      { runner, log: new ConsoleLogger(out), now },
      { dryRun: args["dry-run"], output: absolute(args.output ?? DEFAULT_OUTPUT), version: VERSION },
    );
  }
  const configFile = await inPlace(runner, args.config ?? DEFAULT_CONFIG_PATH);
  const here = await namesHere(runner);
  const say = (line: string) => out(here(line));
  let cfg: Config;
  // install --from: the config may come from the snapshot file.
  let source: SnapshotSource | null = null;
  try {
    if (args.from !== undefined) {
      source = await readSnapshot(runner, absolute(args.from), absolute(configFile));
      cfg = source.cfg;
    } else cfg = await loadConfig(runner, configFile);
  } catch (e) {
    if (e instanceof ConfigError) {
      for (const problem of e.problems) say(`config: ${problem}`);
      return 2;
    }
    throw e;
  }
  if (command === "status") {
    return await runStatus(runner, cfg, { json: args.json, now: now() }, say);
  }
  const configPath = absolute(configFile);
  const full: Deps = { ...defaults, ...deps, runner, out, now };
  const opts = { dryRun: args["dry-run"], yes: args.yes, configPath };
  if (command === "install" && source !== null) {
    const from = source;
    // It ends in a restore, so it runs as one: the same guard against a dropped connection.
    return await mutating(
      "install",
      cfg,
      { ...opts, ask: true, guarded: true },
      full,
      (ctx, dryRun, watch) => runInstallFrom(ctx, from, { dryRun, steps: full.installSteps, watch }),
    );
  }
  if (command === "install") {
    return await mutating(
      "install",
      cfg,
      { ...opts, ask: true },
      full,
      (ctx, dryRun) => runInstall(ctx, { dryRun, steps: full.installSteps?.(ctx) }),
    );
  }
  if (command === "snapshot") {
    const output = absolute(args.output ?? DEFAULT_SNAPSHOT_OUTPUT);
    return await mutating(
      "snapshot",
      cfg,
      { ...opts, ask: false },
      full,
      (ctx, dryRun) => runSnapshot(ctx, { dryRun, output, version: VERSION }),
    );
  }
  if (command === "backup") {
    // The timer runs it: no question, so no --yes.
    return await mutating(
      "backup",
      cfg,
      { ...opts, ask: false },
      full,
      (ctx, dryRun) =>
        full.command ? full.command(ctx, dryRun) : runBackup(ctx, { dryRun, version: VERSION }),
    );
  }
  if (command === "upgrade") {
    const target = String(args._[1]);
    const allowMajor = args["allow-major"];
    return await mutating(
      "upgrade",
      cfg,
      { ...opts, ask: true },
      full,
      (ctx, dryRun, watch) =>
        full.command
          ? full.command(ctx, dryRun, watch)
          : runUpgrade(ctx, target, { allowMajor, dryRun, version: VERSION, watch }),
    );
  }
  if (command === "rollback") {
    const name = args._[1] === undefined ? null : String(args._[1]);
    return await mutating(
      "rollback",
      cfg,
      { ...opts, ask: true },
      full,
      (ctx, dryRun, watch) =>
        full.command ? full.command(ctx, dryRun, watch) : runRollback(ctx, name, { dryRun, watch }),
    );
  }
  if (command === "adopt") {
    const run = args.undo ? runAdoptUndo : runAdopt;
    return await mutating(
      "adopt",
      cfg,
      { ...opts, ask: true },
      full,
      (ctx, dryRun, watch) => run(ctx, { dryRun, watch }),
    );
  }
  const name = String(args._[1]);
  const dbOnly = args["db-only"];
  return await mutating(
    "restore",
    cfg,
    { ...opts, ask: true },
    full,
    (ctx, dryRun, watch) =>
      full.command
        ? full.command(ctx, dryRun, watch)
        : runRestore(ctx, name, { dbOnly, dryRun, watch }),
  );
}

/** The config path as an absolute path, so units that run n8c later find the same file. */
function absolute(path: string): string {
  if (path.startsWith("/")) return path;
  return `${process.cwd().replace(/\/+$/, "")}/${path.replace(/^(\.\/)+/, "")}`;
}

/**
 * The flow every command that changes the host shares. A dry run takes no lock and writes no
 * log. A real run takes the lock; with `ask` and without `--yes` it shows the dry run as the
 * plan and asks once (no terminal: exit 2); then it opens the run log and runs. A real run of a
 * GUARDED command also holds a signal guard from the lock to the end. Over an unfinished restore
 * or rollback (`src/ctl/core/unfinished.ts`) no command runs, a dry run included: it says what to do.
 * Over an unfinished adoption (`src/ctl/core/adoption.ts`) only `adopt` runs, to finish or undo it.
 */
async function mutating(
  command: string,
  cfg: Config,
  opts: { dryRun: boolean; yes: boolean; ask: boolean; configPath: string; guarded?: boolean },
  deps: Deps,
  runCommand: (ctx: InstallContext, dryRun: boolean, watch?: ActionWatch) => Promise<number>,
): Promise<number> {
  const { runner, out, now } = deps;
  // Messages name the places of this host; install renames them, and its own say which is which.
  const here = command === "install" ? (line: string) => line : await namesHere(runner);
  const context = (r: Runner, log: Logger): InstallContext => ({
    runner: r,
    cfg,
    state: openState(r),
    log: { info: (line) => log.info(here(line)), error: (line) => log.error(here(line)) },
    now,
    configPath: opts.configPath,
  });
  const screen = new ConsoleLogger(out);
  const run: typeof runCommand = async (ctx, dryRun, watch) => {
    const unfinished = await unfinishedLines(ctx.runner) ??
      (command === "adopt" ? null : await adoptionLines(ctx.runner, cfg.backup.directory));
    if (unfinished === null) return await runCommand(ctx, dryRun, watch);
    for (const line of unfinished) ctx.log.error(line);
    ctx.log.error(`${command} stopped before changing anything`);
    return 1;
  };

  if (opts.dryRun) return await run(context(runner, screen), true);

  if (opts.ask && !opts.yes && !deps.isTerminal()) {
    out(`${command}: stdin is not a terminal; pass --yes to ${command} without the question`);
    return 2;
  }

  // Lines of the guard go to the run log once it is open, else to the console.
  let runLog: RunLog | null = null;
  const guard = opts.guarded || GUARDED.includes(command)
    ? deps.guard((line) => runLog ? runLog.error(line) : out(`ERROR ${line}`))
    : undefined;
  try {
    return await locked(command, opts, deps, context, screen, run, guard, (l) => runLog = l);
  } finally {
    guard?.dispose();
  }
}

/** The part of `mutating` from the lock on. */
async function locked(
  command: string,
  opts: { yes: boolean; ask: boolean },
  deps: Deps,
  context: (r: Runner, log: Logger) => InstallContext,
  screen: Logger,
  run: (ctx: InstallContext, dryRun: boolean, watch?: ActionWatch) => Promise<number>,
  guard: Guard | undefined,
  opened: (log: RunLog | null) => void,
): Promise<number> {
  const { runner, out, now } = deps;
  const ask = opts.ask && !opts.yes;
  let lock: Lock;
  try {
    lock = await deps.lock();
  } catch (e) {
    if (e instanceof LockError) {
      out(`${command}: ${e.message}`);
      return 1;
    }
    if (e instanceof PermissionDeniedError) {
      out(`${command} must run as root (use sudo): cannot open the lock ${LOCK_PATH}`);
      return 1;
    }
    throw e;
  }
  try {
    if (ask) {
      out("Plan:");
      const planned = await run(context(runner, screen), true);
      if (planned !== 0) return planned;
      out("Proceed? [y/N]");
      const answer = (await deps.readLine())?.trim().toLowerCase();
      if (answer !== "y" && answer !== "yes") {
        out(`${command}: cancelled, nothing changed`);
        return 1;
      }
    }
    let log: RunLog;
    const { dir: logDir, both } = await logPlace(runner);
    try {
      log = deps.openLog(command, now(), out, logDir);
    } catch (e) {
      if (e instanceof PermissionDeniedError) {
        out(`${command} must run as root (use sudo): cannot write the log in ${logDir}`);
        return 1;
      }
      throw e;
    }
    opened(log);
    try {
      if (log.path) out(`log: ${log.path}`);
      if (both) log.info(`WARN ${both}`);
      if (log.path && guard) {
        out(`if the connection drops, the run goes on; follow it with: sudo tail -f ${log.path}`);
      }
      const logged = log.detail ? new LoggingRunner(runner, (l) => log.detail!(l)) : runner;
      return await run(context(logged, log), false, guard);
    } catch (e) {
      // main() prints it to the console; the run log must hold it too. File only, so the
      // console does not show it twice.
      const line = `unexpected error: ${e instanceof Error ? e.message : String(e)}`;
      if (log.detail) log.detail(`ERROR ${line}`);
      else log.error(line);
      throw e;
    } finally {
      opened(null); // a late signal's line goes to the console, not to a closed file
      log.close();
    }
  } finally {
    await lock.release();
  }
}

/**
 * Runs `n8c ctl` with the arguments after `ctl` and ends the process with its exit code. A
 * console that went away (a dropped SSH session gives EIO, a closed pipe EPIPE) emits an error
 * on stdout or stderr instead of throwing; it must not end the run, and the run log keeps every
 * line (`safeEcho`).
 */
export async function runCtl(argv: string[]): Promise<never> {
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  process.exit(await main(argv, { node: onNode() }));
}

/** The path of Node.js when n8c runs on it; undefined in the server binary (Deno). */
export function onNode(): string | undefined {
  return "Deno" in globalThis ? undefined : process.execPath;
}
