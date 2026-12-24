/**
 * `n8c ctl adopt`: the one opt-in exception to "never take over software n8c did not install", for one
 * kind of host: n8n from npm under a systemd unit, its database in a Postgres from Ubuntu packages on
 * the same host. The data stays where it is; how n8n is run is replaced by what `install` sets up.
 *
 * Two rules shape the order of the actions. Everything that can fail or takes long and does not need a
 * stopped n8n runs first (the dump, the key, the password, the packages). And from the moment the old
 * n8n is stopped, a failure puts it back (`goBack`), the same way as `adopt --undo`.
 *
 * The way back must work on a full disk, since a full disk is a likely reason for it. So nothing it
 * needs is written then: a unit file changes place by a rename beside itself (`OLD`, `CTL`), and the
 * home of the user n8n changes only after the big copy is whole.
 */
import { type Action, ActionError, type ActionWatch, runActions } from "../core/action.ts";
import {
  ADOPT_MARK,
  clearAdoptionMark,
  markAdoption,
  STILL_RUNNING,
  unfinishedAdoption,
  unreadableAdoptionLines,
} from "../core/adoption.ts";
import { packageInstalled } from "../core/apt.ts";
import type { InstallContext } from "../core/context.ts";
import { DB_PASSWORD_KEY, N8N_ENV_PATH } from "../core/db-password.ts";
import { flush, LONG_TIMEOUT_MS } from "../core/disk.ts";
import { nameProblem, withoutAdvice } from "../core/extra-env.ts";
import { runChecked } from "../core/exec.ts";
import { settle } from "../core/pending.ts";
import type { Runner } from "../core/runner.ts";
import type { Adoption, AdoptionLeft } from "../core/state.ts";
import { runSteps, type Step } from "../core/step.ts";
import { parseSsProcesses, unitOfCgroup } from "../core/host-probe.ts";
import { ALL_INTERFACES } from "../core/config.ts";
import { UNIT_DIR, waitReady } from "../core/systemd.ts";
import { BACKUP_SERVICE, BACKUP_TIMER, backupTimerInstallSteps } from "../modules/backup.ts";
import {
  installedN8nVersion,
  N8N_BIN,
  N8N_CONFIG_DIR,
  N8N_HOME,
  N8N_KEY_PATH,
  N8N_PACKAGE_DIR,
  n8nInstallSteps,
  n8nProbeAddress,
  n8nReady,
} from "../modules/n8n.ts";
import {
  dumpDatabase,
  hbaOriginal,
  postgresInstallSteps,
  postgresNow,
  sqlIdent,
} from "../modules/postgres.ts";
import { FSTAB_PATH, parseProperties, SWAP_FILE, systemInstallSteps } from "../modules/system.ts";
import {
  type AdoptPlan,
  adoptPreflight,
  CTL_UNIT,
  CTL_UNIT_PATH,
  installProblems,
  namesUnder,
  optionsOf,
  parseEnvFile,
  pathSettings,
  stampOf,
} from "./adopt-preflight.ts";
import { isRoot } from "./backup.ts";
import { ALL } from "./discover.ts";
import { n8nUnit, templateSetting } from "../templates/n8n.ts";
import { installSteps } from "./install.ts";
import { newerVersion } from "./restore.ts";
import { runStatus } from "./status.ts";

const SECRET_FILE = { mode: 0o600, owner: "root:root" };
const DATA = `${N8N_HOME}/.n8n`;
/** Where the copy of n8n's files grows, so that `DATA` is only ever a whole one. */
const GROWING = `${N8N_HOME}/.n8n.adopting`;
const TIMER_PATH = `${UNIT_DIR}/${BACKUP_TIMER}`;
/**
 * Where copies of n8n's files from adoptions that were undone go: n8n may have written files there that
 * are nowhere else. Beside n8n's folder, so that it is a rename; not in it, as `backup` archives all of
 * it.
 */
const BEFORE = `${N8N_HOME}-before-adopt`;
/** Beside a unit file or drop-in, where systemd does not read it: the old n8n's, and ctl's. */
const OLD = ".n8c-adopt-old";
const CTL = ".n8c-adopt-ctl";
const ADOPT = "sudo n8c ctl adopt";
const UNDO = `${ADOPT} --undo`;
const MARK_UNDO = "mark the way back as unfinished";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const mb = (kb: number) => `${Math.ceil(kb / 1024)} MB`;
/** One word for a shell. */
const quoted = (word: string) =>
  /^[A-Za-z0-9@%+=:,./_-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

export interface AdoptOptions {
  dryRun: boolean;
  watch?: ActionWatch;
  /** How long an n8n that the way back starts has to come up. Default 5 minutes. */
  listenTimeoutMs?: number;
}

/** What these get. systemd gives a unit 90 s to start or stop unless its file says something else. */
const CALL_TIMEOUT_MS = 3 * 60_000;
const QUICK = /^(systemctl|usermod|ss|ps|psql|pg_isready|getent)$/;

/**
 * The same host, where no program can run for ever: from the stop of n8n on, a signal does not end the
 * run, so a unit that never stops or a statement that waits for a lock would hold it for good. A program
 * that runs into its limit counts as failed.
 */
function limited(ctx: InstallContext): InstallContext {
  const runner = new Proxy(ctx.runner, {
    get(target, name) {
      if (name === "run") {
        return ((cmd, args, opts = {}) => {
          // Any other may be a download, an unpack or file work, and cutting off apt breaks its database.
          const limit = QUICK.test(cmd) ? CALL_TIMEOUT_MS : LONG_TIMEOUT_MS;
          return target.run(cmd, args, { ...opts, timeoutMs: opts.timeoutMs ?? limit });
        }) satisfies Runner["run"];
      }
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...ctx, runner };
}

// ------------------------------------------------------------------ what is there

/** Rejects when systemd gives no answer: that must never pass for "not running" or "not enabled". */
async function props(runner: Runner, unit: string): Promise<Record<string, string>> {
  return parseProperties(
    (await runChecked(runner, "systemctl", ["show", unit, "--property=ActiveState,UnitFileState"])).stdout,
  );
}

/**
 * The same in the middle of a way back, when n8n may be down: one question without an answer must not leave
 * the host without n8n, so it is asked again for a few seconds.
 */
async function propsOnTheWay(runner: Runner, unit: string): Promise<Record<string, string>> {
  let found: Record<string, string> | undefined;
  let why: unknown;
  await waitReady(async () => {
    found = await props(runner, unit).catch((e) => void (why = e));
    return found !== undefined;
  }, { timeoutMs: 10_000, intervalMs: 1000 });
  if (found === undefined) throw why;
  return found;
}

/** Nothing of a unit runs: one that failed stays `failed` after a stop and a disable. */
const isDown = (activeState: string | undefined) => activeState === "inactive" || activeState === "failed";

/** A file's content; null when it is not there. */
const contentOf = async (runner: Runner, path: string) =>
  await runner.exists(path) ? await runner.readFile(path) : null;

/** Only ctl's unit has this line: the preflight refuses an old n8n that reads its settings from there. */
const CTL_LINE = `EnvironmentFile=${N8N_ENV_PATH}`;

/**
 * Whose unit file is at ctl's place: ctl's, known by its own text; the old one, as in the safety copy;
 * `"other"` when it is neither, such as an old one that somebody edited since; null for none. Without
 * the safety copy nobody can tell an edit, so the file counts as the old one, which adopt only moves.
 */
async function unitInPlace(runner: Runner, a: Adoption): Promise<"ctl" | "old" | "other" | null> {
  const text = await contentOf(runner, CTL_UNIT_PATH);
  if (text === null) return null;
  const old = oldUnitFile(a);
  const kept = old ? await contentOf(runner, old.kept) : null;
  if (text === kept) return "old";
  if (text.split("\n").includes(CTL_LINE)) return "ctl";
  return old && kept === null ? "old" : "other";
}

const oldUnitFile = (a: Adoption) => a.files.find((f) => f.path === CTL_UNIT_PATH);

const ctlUnitIsThere = async (ctx: InstallContext, a: Adoption) =>
  await unitInPlace(ctx.runner, a) === "ctl";

/** Why neither command goes on over a unit file that is not known: a guess could take n8n down. */
async function unknownUnit(ctx: InstallContext, a: Adoption): Promise<string[]> {
  if (a.stage === "prepare" || await unitInPlace(ctx.runner, a) !== "other") return [];
  const old = oldUnitFile(a);
  if (!old) return [`${CTL_UNIT_PATH} is not n8c ctl's unit, and somebody put it there since; move it away`];
  return [
    `${CTL_UNIT_PATH} is neither n8c ctl's unit nor the old one in the safety copy: somebody changed it since`,
    `when it is the unit that runs the old n8n, run \`sudo cp -an ${old.kept} ${old.kept}.original\`, which ` +
    `keeps the original as ${old.kept}.original, make the changed one the one that --undo goes back to, with ` +
    `\`sudo install -D -m 600 -o root -g root ${CTL_UNIT_PATH} ${old.kept}\`, and run the command again; ` +
    `otherwise put the old one, ${old.kept}, back in its place`,
  ];
}

const isEnabled = (state: string | undefined) => state?.startsWith("enabled") ?? false;

/**
 * Whether ctl's n8n was the last one set up to run: its unit is in place and enabled, and the old one is
 * not. Only then does `/var/lib/n8n/.n8n` hold the newest files. A mark cannot say so: a way back on a full
 * disk could not write it, and the old n8n has run since.
 */
async function ctlWasLast(ctx: InstallContext, a: Adoption): Promise<boolean> {
  const { runner } = ctx;
  if (!(await ctlUnitIsThere(ctx, a)) || !isEnabled((await props(runner, CTL_UNIT)).UnitFileState)) return false;
  if (a.unit === CTL_UNIT) return true;
  const old = await props(runner, a.unit);
  return isDown(old.ActiveState) && !isEnabled(old.UnitFileState);
}

/**
 * Whether there are signs that the old n8n came back after ctl's had been the one to run: its unit runs, is
 * enabled or is in its place, or the way back has set ctl's copy aside or could not set the home back.
 */
async function oldCameBack(ctx: InstallContext, a: Adoption): Promise<boolean> {
  const { runner } = ctx;
  if (await runner.exists(homeOverride(a))) return true;
  if (!a.inPlace && !(await runner.exists(DATA))) return true;
  if (a.unit === CTL_UNIT) return await unitInPlace(runner, a) === "old";
  const old = await props(runner, a.unit);
  return !isDown(old.ActiveState) || isEnabled(old.UnitFileState);
}

/**
 * The time that the old unit gets to stop and to start. systemd counts its limit for each step of a stop
 * or a start on its own, hence twice; and a start first waits for a stop that has not ended.
 */
const stopLimit = (a: Adoption) => 2 * (a.stopMs ?? 90_000) + 60_000;
const startLimit = (a: Adoption) => stopLimit(a) + 2 * (a.startMs ?? 90_000);

/**
 * Before every start: systemd refuses one of a unit that restarted itself too often a moment ago, and the
 * old unit may share its name with ctl's. A unit that is not loaded has nothing to reset, which is an error.
 */
const forgetFailures = async (runner: Runner, unit: string) =>
  void await runner.run("systemctl", ["reset-failed", unit]);

const stopOld = (runner: Runner, a: Adoption) =>
  runChecked(runner, "systemctl", ["stop", a.unit], { timeoutMs: stopLimit(a) });

/** The old unit's drop-ins that would change ctl's unit too: those of `n8n.service` itself. */
const movedDropIns = (a: Adoption) =>
  a.unit === CTL_UNIT ? a.files.slice(1).filter((f) => f.path.includes(`/${CTL_UNIT}.d/`)) : [];

/** The old unit's files that make room for ctl's, and come back with it. */
const swapped = (a: Adoption) =>
  a.unit === CTL_UNIT
    ? [...a.files.slice(0, 1).filter((f) => f.path === CTL_UNIT_PATH), ...movedDropIns(a)]
    : [];

const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

/**
 * Whether n8n listens on `port`: a process of `unit`. Another program may hold the same port on
 * another address, such as a proxy on the public one.
 */
async function unitListens(runner: Runner, unit: string, port: number): Promise<boolean> {
  const ss = await runChecked(runner, "ss", ["-Htlnp"]);
  for (const l of parseSsProcesses(ss.stdout)) {
    if (l.port === port && await ofUnit(runner, l.pids, unit)) return true;
  }
  return false;
}

/** The pids of a listener that belong to `unit`. */
const ofUnit = async (runner: Runner, pids: number[], unit: string) => {
  for (const pid of pids) {
    const cgroup = await runner.readFile(`/proc/${pid}/cgroup`).catch(() => "");
    if (unitOfCgroup(cgroup).unit === unit) return true;
  }
  return false;
};

/** Whether something but ctl's own n8n holds the very address that n8n needs. */
async function addressTaken(runner: Runner, a: Adoption): Promise<boolean> {
  const needs = a.checked["n8n.listenAddress"];
  const ss = await runChecked(runner, "ss", ["-Htlnp"]);
  for (const l of parseSsProcesses(ss.stdout)) {
    if (l.port !== a.port) continue;
    if (needs !== ALL_INTERFACES && !ALL.has(l.address) && l.address !== needs) continue;
    // An earlier run started it; `copyFiles` stops it when the files are copied again.
    if (a.unit !== CTL_UNIT && await ofUnit(runner, l.pids, CTL_UNIT)) continue;
    return true;
  }
  return false;
}

// ------------------------------------------------------------------ the undo lines

/** Shell: whether ctl's unit file is in its place. */
const CTL_IN_PLACE = `grep -qsx ${CTL_LINE} ${CTL_UNIT_PATH}`;

/** The shell lines that take ctl's n8n and its backups out of service. */
function installUndo(a: Adoption): string[] {
  return [
    `systemctl disable --now ${CTL_UNIT}`,
    `[ ! -e ${TIMER_PATH} ] || systemctl disable --now ${BACKUP_TIMER}`,
    // The old unit is no longer hidden by a file at ctl's place.
    ...(a.files.some((f) => f.path === CTL_UNIT_PATH)
      ? []
      : [`rm -f ${CTL_UNIT_PATH} && systemctl daemon-reload`]),
  ];
}

function stopUndo(a: Adoption): string[] {
  const back = swapped(a).map((f) => {
    const [owner, group] = f.owner.split(":");
    const [path, kept, old] = [f.path, f.kept, f.path + OLD].map(quoted);
    // One that is back in its place already stays; the file beside it is there without the safety copy too.
    return `if ${f.path === CTL_UNIT_PATH ? `${CTL_IN_PLACE} || ` : ""}[ ! -e ${path} ]; then if [ -e ${old} ]; ` +
      `then mv -T ${old} ${path}; elif [ -e ${kept} ]; then install -D -m ${f.mode.toString(8)} -o ${owner} ` +
      `-g ${group} ${kept} ${path}; fi; fi`;
  });
  return [
    ...a.envFiles.filter((f) => f.kept !== null).map((f) => {
      const [owner, group] = f.owner.split(":");
      const path = quoted(f.path);
      const dir = quoted(folderOf(f.path));
      // As `restoreSettingsFiles`: a folder that has to be made is root's alone.
      return `[ -e ${path} ] || { [ -d ${dir} ] || install -d -m 700 -o root -g root ${dir}; install -m ` +
        `${f.mode.toString(8)} -o ${owner} -g ${group} ${quoted(f.kept!)} ${path}; }`;
    }),
    ...back,
    ...(back.length > 0 ? ["systemctl daemon-reload"] : []),
    `systemctl reset-failed ${a.unit}`,
    `systemctl ${a.enabled ? "enable --now" : "start"} ${a.unit}`,
  ];
}

const homeUndo = (a: Adoption) => a.oldHome === null ? [] : [`usermod -d ${quoted(a.oldHome)} n8n`];

const foldersUndo = (a: Adoption) =>
  a.folders.flatMap((f) => [
    `chown ${f.owner} ${f.path}`,
    `chmod ${f.mode.toString(8)} ${f.path}`,
  ]);

// ------------------------------------------------------------------ the actions

/** Runs install's own steps, with their normal lines. */
async function apply(ctx: InstallContext, steps: Step[]): Promise<{ applied: number; done: number }> {
  const reports = await runSteps(steps, { dryRun: false, log: ctx.log });
  const applied = reports.filter((r) => r.outcome === "applied").length;
  return { applied, done: reports.length - applied };
}

const named = (steps: Step[], ...names: string[]) => steps.filter((s) => names.includes(s.name));

/**
 * The actions of a run, in order. `a` is the record that the mark and the state file hold; the actions
 * change it as they go. `fresh` is null for a run that goes on after the old n8n was stopped.
 *
 * Decided here, against the order in the brief for this command:
 * - The key and the password are carried before the old n8n stops. Its process may be the only place
 *   that shows them, so a run killed right after the stop could otherwise not go on. The two files are
 *   new and nothing reads them yet.
 * - The packages (swap, Node.js, a missing `postgresql-contrib`, n8n) come before the stop too: a
 *   download of minutes, which may fail, must not add to the time without n8n.
 * - The home of the user n8n changes after the copy: `usermod` needs disk space, which a copy that
 *   filled the disk leaves none of for the way back.
 */
function adoptActions(
  plain: InstallContext,
  a: Adoption,
  fresh: AdoptPlan["fresh"] | null,
  resumed: boolean,
): Action[] {
  // Also for what runs before the stop: it changes nothing there but that a call cannot hang.
  const ctx = limited(plain);
  const { runner, cfg, state } = ctx;
  const actions: Action[] = [];
  if (fresh) {
    if (!resumed) {
      actions.push(safetyCopyAction(ctx, a, fresh), {
        name: "mark the run as unfinished",
        run: () => markAdoption(runner, a),
      });
    }
    actions.push(
      { name: `encryption key: ${N8N_KEY_PATH}`, run: () => carry(runner, N8N_KEY_PATH, fresh.secrets.key) },
      {
        name: `database password: ${N8N_ENV_PATH}`,
        // As ensureDbPassword writes it for a new host; the env file step keeps this password.
        run: () => carry(runner, N8N_ENV_PATH, `${DB_PASSWORD_KEY}=${fresh.secrets.password}`),
      },
      {
        name: `n8n package, Node.js${cfg.system.swapSize === 0 ? "" : " and swap"}${
          fresh.postgres.adds.map((p) => `, ${p}`).join("")
        }: what install needs`,
        async run() {
          await apply(ctx, [
            ...systemInstallSteps(ctx),
            ...(fresh.postgres.adds.length > 0
              ? named(postgresInstallSteps(ctx), "postgres: packages")
              : []),
            ...named(n8nInstallSteps(ctx), "n8n package"),
          ]);
        },
      },
    );
  }
  actions.push({
    name: `stop and disable ${a.unit}`,
    undo: stopUndo(a),
    // Until the new n8n runs, or the old one again after a failure.
    holds: true,
    run: () => stopOldUnit(ctx, a),
  }, {
    name: `n8n user and folders: ${N8N_CONFIG_DIR}, ${N8N_HOME}`,
    undo: foldersUndo(a),
    // The user step refuses a user with another home, which changes below.
    run: async () =>
      void await apply(
        ctx,
        named(n8nInstallSteps(ctx), ...(a.oldHome === null ? ["n8n user"] : []), "n8n folders"),
      ),
  });
  if (!a.inPlace) {
    actions.push({
      name: `copy ${a.userFolder}/.n8n to ${DATA}, owned by n8n`,
      run: () => copyFiles(ctx, a),
    });
  }
  if (a.oldHome !== null) {
    actions.push({
      name: `home of the user n8n: ${a.oldHome} -> ${N8N_HOME}`,
      undo: homeUndo(a),
      // Without -m: the files are copied, and the old home stays the way back.
      run: () => setHome(runner, N8N_HOME),
    });
  }
  actions.push(
    {
      // Node.js is not recorded: install takes any Node.js of the right major without a record, and
      // the record would claim that n8c installed one that somebody else did.
      name: "record n8n and postgres in the state file",
      async run() {
        await state.record("postgres", ctx.now());
        await state.record("n8n", ctx.now());
      },
    },
    {
      name: "install: every step that is not done yet",
      undo: installUndo(a),
      async run() {
        const problems = await installProblems(ctx);
        if (problems.length > 0) throw new Error(problems.join("; "));
        await makeRoom(ctx, a);
        await forgetFailures(runner, CTL_UNIT);
        const { applied, done } = await apply(ctx, installSteps(ctx));
        ctx.log.info(`install: ${applied} steps applied, ${done} already done`);
      },
    },
    {
      name: `check that ${CTL_UNIT} runs n8n and finish`,
      run: () => finish(ctx, a),
    },
  );
  return actions;
}

/** Writes a secret into a file of its own, which never replaces anything of somebody else's. */
async function carry(runner: Runner, path: string, content: string): Promise<void> {
  if (!(await runner.exists(N8N_CONFIG_DIR))) {
    await runner.mkdir(N8N_CONFIG_DIR, { mode: 0o750, owner: "root:root" });
  }
  await runner.writeFile(path, `${content}\n`, SECRET_FILE);
}

function safetyCopyAction(
  ctx: InstallContext,
  a: Adoption,
  fresh: NonNullable<AdoptPlan["fresh"]>,
): Action {
  const { runner, cfg } = ctx;
  return {
    // No name that `backup` writes, so its pruning, which looks at those only, never deletes it.
    name: `safety copy in ${a.copy}: db.dump, the unit's files${
      a.envFiles.filter((f) => f.kept !== null).map((f) => `, ${f.path}`).join("")
    }`,
    async run() {
      await apply(ctx, named(backupTimerInstallSteps(ctx), "backup directory"));
      if (await runner.exists(a.copy)) throw new Error(`${a.copy} exists already`);
      try {
        await runner.mkdir(a.copy, { mode: 0o700, owner: "root:root" });
        await dumpDatabase(runner, cfg, `${a.copy}/db.dump`, fresh.secrets.password);
        const written = [`${a.copy}/db.dump`];
        const write = async (path: string, content: string) => {
          await runner.writeFile(path, content, SECRET_FILE);
          written.push(path);
        };
        for (const [i, f] of a.files.entries()) {
          await runner.mkdir(folderOf(f.kept), { mode: 0o700, owner: "root:root" });
          await write(f.kept, fresh.contents[i]);
        }
        for (const [kept, text] of fresh.settingsFiles) {
          await runner.mkdir(folderOf(kept), { mode: 0o700, owner: "root:root" });
          await write(kept, text);
        }
        // As if the old n8n were stopped already: this record is for a host whose mark was lost, and
        // only that stage makes the way back look at everything and start the old unit.
        const record: Adoption = { ...a, stage: "switch" };
        await write(`${a.copy}/adopt.json`, `${JSON.stringify(record, null, 2)}\n`);
        await flush(runner, [...written, a.copy, cfg.backup.directory]);
      } catch (e) {
        // Half a copy is of no use, and the next run makes its own.
        await runner.remove(a.copy).catch(() => {});
        throw e;
      }
    },
  };
}

async function stopOldUnit(ctx: InstallContext, a: Adoption): Promise<void> {
  const { runner } = ctx;
  // First: after a kill in the middle of this, the next run must not look for the old process.
  const { stage, undoing } = a;
  // The old n8n may have run since the copy: after a way back, or by hand after a kill.
  if (undoing || (a.filesCopied && !(await ctlWasLast(ctx, a)))) a.filesCopied = false;
  a.stage = "switch";
  a.undoing = false;
  try {
    await markAdoption(runner, a);
  } catch (e) {
    Object.assign(a, { stage, undoing }); // nothing was stopped
    throw e;
  }
  if (a.unit === CTL_UNIT && await ctlUnitIsThere(ctx, a)) return; // an earlier run got further
  if (!isDown((await props(runner, a.unit)).ActiveState)) {
    await stopOld(runner, a);
    if (await addressTaken(runner, a)) {
      throw new Error(`${a.unit} is stopped, but something still listens on port ${a.port}`);
    }
  }
  // A way back that was cut off may have left the file beside its place.
  if (a.enabled && await runner.exists(a.files[0].path)) {
    await runChecked(runner, "systemctl", ["disable", a.unit]);
  }
}

/**
 * Moves the old `n8n.service` and its drop-ins aside, right before install writes ctl's: until here the
 * old unit can be started as it is. They stay beside their place until the take-over is done.
 */
async function makeRoom(ctx: InstallContext, a: Adoption): Promise<void> {
  const { runner } = ctx;
  let moved = await dropHomeOverride(runner, a);
  const ctls = await ctlUnitIsThere(ctx, a);
  for (const f of swapped(a)) {
    if (!(await runner.exists(f.path)) || (f.path === CTL_UNIT_PATH && ctls)) continue;
    await runner.rename(f.path, f.path + OLD);
    moved = true;
  }
  if (moved) await runChecked(runner, "systemctl", ["daemon-reload"]);
}

/** Removes the files that `makeRoom` and the way back put beside their place. */
async function clearAsides(runner: Runner, a: Adoption): Promise<void> {
  const paths = [CTL_UNIT_PATH + CTL];
  // Without the safety copy, the file beside its place is the last one of the old unit.
  // One that somebody edited is in no safety copy either.
  for (const f of swapped(a)) {
    if (await contentOf(runner, f.path + OLD) === await contentOf(runner, f.kept)) paths.push(f.path + OLD);
  }
  for (const path of paths) {
    if (await runner.exists(path)) await runner.remove(path);
  }
  for (const dir of new Set(movedDropIns(a).map((f) => folderOf(f.path)))) {
    await runner.run("rmdir", ["--ignore-fail-on-non-empty", dir]);
  }
}

const homeOf = async (runner: Runner) =>
  (await runner.run("getent", ["passwd", "n8n"])).stdout.split(":")[5];

async function setHome(runner: Runner, home: string): Promise<void> {
  if (await homeOf(runner) !== home) await runChecked(runner, "usermod", ["-d", home, "n8n"]);
}

/** A drop-in on a file system in memory, for a way back that cannot write /etc/passwd. */
const homeOverride = (a: Adoption) => `/run/systemd/system/${a.unit}.d/n8c-adopt-home.conf`;

async function dropHomeOverride(runner: Runner, a: Adoption): Promise<boolean> {
  const there = await runner.exists(homeOverride(a));
  if (there) await runner.remove(homeOverride(a));
  return there;
}

/** The copies of n8n's files that adoptions which were undone left. */
async function earlierCopies(runner: Runner): Promise<string[]> {
  const at = async (dir: string, start: string) =>
    await runner.exists(dir)
      ? (await runner.listDir(dir)).filter((n) => n.startsWith(start)).sort().map((n) => `${dir}/${n}`)
      : [];
  return [...await at(BEFORE, ""), ...await at(N8N_HOME, ".n8n.before-adopt-")];
}

/** Puts back what the old unit reads its settings from, when somebody cleaned it up. */
async function restoreSettingsFiles(ctx: InstallContext, a: Adoption): Promise<void> {
  const { runner, log } = ctx;
  for (const f of a.envFiles) {
    if (f.kept === null || await runner.exists(f.path) || !(await runner.exists(f.kept))) continue;
    const dir = folderOf(f.path);
    if (!(await runner.exists(dir))) {
      // Its mode is not known, and may have been what kept other users from a file with secrets.
      await runner.mkdir(dir, { mode: 0o700, owner: "root:root" });
      log.info(`${dir} was missing too and is made anew, open to root only`);
    }
    await runner.writeFile(f.path, await runner.readFile(f.kept), optionsOf(f));
    log.info(`${f.path} was missing and is back, from ${f.kept}`);
  }
}

async function copyFiles(ctx: InstallContext, a: Adoption): Promise<void> {
  const { runner } = ctx;
  if (a.filesCopied) return;
  // An n8n of ctl's that an earlier run started must not write while its files are replaced.
  if (await ctlUnitIsThere(ctx, a)) {
    // A run that died before its daemon-reload left systemd without the unit.
    await runChecked(runner, "systemctl", ["daemon-reload"]);
    await runChecked(runner, "systemctl", ["stop", CTL_UNIT]);
  }
  try {
    if (await runner.exists(GROWING)) await runner.remove(GROWING);
    await runner.mkdir(GROWING, { mode: 0o700, owner: "n8n:n8n" });
    const long = { timeoutMs: LONG_TIMEOUT_MS };
    await runChecked(runner, "cp", ["-a", "--", `${a.userFolder}/.n8n/.`, GROWING], long);
    // -h: the owner of a link, never of what it points at.
    await runChecked(runner, "chown", ["-Rh", "n8n:n8n", GROWING], long);
    // The mark is about to say that the copy is whole, which must hold after a power cut too.
    await runChecked(runner, "sync", ["-f", GROWING], long);
  } catch (e) {
    // It may have filled the disk, and holds a copy of the key. `leftLines` names what stays.
    if (await runner.exists(GROWING).catch(() => false)) await runner.remove(GROWING).catch(() => {});
    throw e;
  }
  await setCopyAside(ctx);
  await runner.rename(GROWING, DATA);
  a.filesCopied = true;
  await markAdoption(runner, a);
}

/** Renames what is in ctl's place for n8n's files: it may be the only copy of what n8n wrote there. */
async function setCopyAside(ctx: InstallContext): Promise<void> {
  const { runner } = ctx;
  if (!(await runner.exists(DATA))) return;
  const free = async (path: string) => {
    let n = 1;
    while (await runner.exists(n === 1 ? path : `${path}-${n}`)) n++;
    return n === 1 ? path : `${path}-${n}`;
  };
  const stamp = stampOf(ctx.now());
  try {
    if (!(await runner.exists(BEFORE))) {
      // Its own mode protects what is in it: the folder above is open to every user.
      await runner.mkdir(BEFORE, { mode: 0o700, owner: "root:root" });
    }
    await runner.rename(DATA, await free(`${BEFORE}/${stamp}`));
  } catch {
    // N8N_HOME is a file system of its own, where a copy could fill the disk while n8n is down; or the
    // disk is full, and has no room for the new folder either.
    await runner.rename(DATA, await free(`${DATA}.before-adopt-${stamp}`));
  }
}

async function finish(ctx: InstallContext, a: Adoption): Promise<void> {
  const { runner, cfg, state } = ctx;
  // The unit file is ctl's: install's own step has just checked it.
  const { ActiveState } = await props(runner, CTL_UNIT);
  if (ActiveState !== "active") throw new Error(`${CTL_UNIT} is ${ActiveState || "not there"}`);
  if (a.unit !== CTL_UNIT && (await props(runner, a.unit)).ActiveState === "active") {
    throw new Error(`the old ${a.unit} runs again`);
  }
  const ready = await n8nReady(runner, cfg.n8n.port, n8nProbeAddress(cfg.n8n.listenAddress));
  if (!ready.ok) throw new Error(`n8n is not ready: ${ready.detail}`);
  a.finishedAt = ctx.now().toISOString();
  // Best effort, as somebody may have removed the safety copy: the state file has the record too.
  await runner.writeFile(`${a.copy}/adopt.json`, `${JSON.stringify(a, null, 2)}\n`, SECRET_FILE).catch(() => {});
  // The record first: a kill between the two leaves a mark, and the next run comes here again.
  await state.finishAdoption(a);
  await clearAdoptionMark(runner);
  await clearAsides(runner, a).catch(() => {}); // systemd does not read them
}

// ------------------------------------------------------------------ the way back

/**
 * What a way back ended with: the old n8n, and all is cleared; the old n8n, but something is left to do;
 * ctl's n8n as before (`--undo` of a finished adoption), also with something left; neither; or it never
 * began, as it could not be recorded.
 */
type Outcome = "old" | "old, not done" | "ctl" | "ctl, not done" | "none" | "untouched";

interface BackAction extends Action {
  /** The old n8n cannot run without it. A failure of any other is reported, and the rest goes on. */
  needed?: boolean;
}

/** Counts and prints what a way back could not do although the old n8n can run without it. */
class NotDone {
  count = 0;
  /** Something that ran may be stopped. */
  touched = false;
  private readonly ctx: InstallContext;
  constructor(ctx: InstallContext) {
    this.ctx = ctx;
  }
  add(line: string): void {
    this.count++;
    this.ctx.log.error(`not done: ${line}`);
  }
}

/**
 * The way back, for `--undo` and for a run that failed. It asks what is there before each change, so it
 * may start from any point of a run and run again after a kill. What the old n8n needs comes first:
 * ctl's n8n stopped, the unit file, the home, the start. The home comes before the start, or the old
 * n8n would silently run on ctl's copy. The rest waits until n8n runs.
 */
function backActions(
  ctx: InstallContext,
  a: Adoption,
  listenTimeoutMs: number,
  notDone: NotDone,
): BackAction[] {
  const { runner, state } = ctx;
  const mark: BackAction = {
    name: MARK_UNDO,
    // Without it, a finished adoption that is half undone would look finished: `install` would start
    // ctl's n8n beside the old one.
    needed: a.finishedAt !== undefined,
    async run() {
      a.undoing = true;
      const before = await unfinishedAdoption(runner);
      const there = before !== null && before !== "unreadable" &&
        (!a.finishedAt || (before.undoing && before.finishedAt !== undefined));
      try {
        await markAdoption(runner, a);
      } catch (e) {
        if (there) return; // the older mark leads back here too
        // Written, but maybe not on disk: nothing is stopped, so nothing is unfinished.
        if (before === null) await clearAdoptionMark(runner).catch(() => {});
        if (a.finishedAt) throw e;
      }
    },
  };
  const records: BackAction = {
    name: "clear away the unit file of n8c ctl and the record of the adoption",
    async run() {
      // The mark leads a second --undo here, and ctl's unit file is what a failed one goes back to.
      if (notDone.count > 0) {
        await markAdoption(runner, a).catch(() => {});
        return;
      }
      // First: whatever fails from here on, the mark stays, and `install` never takes n8n for n8c's.
      await state.undoAdoption(ctx.now(), await leftBehind(ctx, a).catch(() => ofPostgres(ctx, a)));
      if (a.stage === "switch") {
        // install writes it again, and a start by hand would put a second n8n on the database.
        if (a.unit !== CTL_UNIT && await runner.exists(CTL_UNIT_PATH)) {
          await runner.remove(CTL_UNIT_PATH);
          await runChecked(runner, "systemctl", ["daemon-reload"]);
        }
        await clearAsides(runner, a);
      }
      // Of ctl's n8n, which is gone. What install owes another service, such as nginx, it still does.
      await settle(runner, "n8n-restart");
      await clearAdoptionMark(runner);
    },
  };
  // The old n8n was never touched.
  if (a.stage === "prepare") return [mark, records];
  return [
    mark,
    ...(a.envFiles.every((f) => f.kept === null) ? [] : [{
      name: "put back what is missing of the old n8n's settings files",
      // ctl's n8n runs well until the next actions, so it is not stopped for an old one that lacks them.
      needed: a.finishedAt !== undefined,
      run: () => restoreSettingsFiles(ctx, a),
    }]),
    ...(swapped(a).length === 0 ? [] : [{
      // While n8n still runs: these are the only writes, and they may fail.
      name: `put the old unit's files beside n8c ctl's`,
      needed: true,
      async run() {
        const ctls = await ctlUnitIsThere(ctx, a);
        for (const f of swapped(a)) {
          if (await runner.exists(f.path + OLD)) continue;
          // Back in its place already, from an earlier way back, and maybe edited since.
          if (!ctls && await runner.exists(f.path)) continue;
          const kept = await runner.readFile(f.kept);
          if (await contentOf(runner, f.path) === kept) continue;
          if (!(await runner.exists(folderOf(f.path)))) {
            await runner.mkdir(folderOf(f.path), { mode: 0o755, owner: "root:root" });
          }
          await runner.writeFile(f.path + OLD, kept, optionsOf(f));
        }
      },
    }]),
    {
      name: `stop and disable n8c ctl's ${CTL_UNIT}`,
      needed: true,
      holds: true,
      async run() {
        if (!(await ctlUnitIsThere(ctx, a))) return;
        // A run that died before its daemon-reload left systemd without the unit.
        await runner.run("systemctl", ["daemon-reload"]);
        await runChecked(runner, "systemctl", ["stop", CTL_UNIT]);
        await runChecked(runner, "systemctl", ["disable", CTL_UNIT]);
      },
    },
    {
      name: a.oldHome === null
        ? `put the old ${a.unit} back in its place`
        : `put the old ${a.unit} and the home of the user n8n back`,
      needed: true,
      async run() {
        // A file at ctl's place hides the old one also when that is in another folder.
        if (a.unit === CTL_UNIT && await ctlUnitIsThere(ctx, a)) {
          await runner.rename(CTL_UNIT_PATH, CTL_UNIT_PATH + CTL);
        }
        for (const f of swapped(a)) {
          if (await runner.exists(f.path + OLD)) await runner.rename(f.path + OLD, f.path);
        }
        if (a.oldHome !== null) await homeBack(ctx, a, a.oldHome, notDone);
        await runChecked(runner, "systemctl", ["daemon-reload"]);
      },
    },
    ...(a.finishedAt || a.inPlace ? [] : [{
      // Before the old n8n writes: so no later run finds a copy that is out of date. A rename needs no
      // free disk, and `ctlWasLast` still holds when it fails.
      name: `set n8c ctl's copy of n8n's files aside`,
      async run() {
        // The home is not back: after a reboot the old n8n starts in ctl's folder. Without the copy it would
        // make itself a new encryption key there. The --undo that sets the home back sets it aside.
        if (await runner.exists(homeOverride(a))) return;
        await setCopyAside(ctx).catch((e) =>
          ctx.log.info(`${DATA} could not be set aside, and a later adopt does not use it: ${message(e)}`)
        );
      },
    }]),
    // A unit that did not start at boot before does not now: the way back changes nothing else.
    ...(a.enabled
      ? [{
        name: `enable the old ${a.unit}`,
        run: async () => void await runChecked(runner, "systemctl", ["enable", a.unit]),
      }]
      : []),
    {
      name: `start the old ${a.unit} and wait until n8n listens on port ${a.port}`,
      needed: true,
      run: () => startOldUnit(ctx, a, listenTimeoutMs),
    },
    {
      name: `disable ${BACKUP_TIMER}`,
      async run() {
        if (await runner.exists(TIMER_PATH)) {
          await runChecked(runner, "systemctl", ["disable", "--now", BACKUP_TIMER]);
        }
      },
    },
    ...(a.folders.length === 0 ? [] : [{
      name: `put the owner and mode of ${a.folders.map((f) => f.path).join(" and ")} back`,
      async run() {
        for (const f of a.folders) {
          if (!(await runner.exists(f.path))) continue;
          await runChecked(runner, "chown", [f.owner, f.path]);
          await runChecked(runner, "chmod", [f.mode.toString(8), f.path]);
        }
      },
    }]),
    records,
  ];
}

/** Sets the home back; when that cannot be written, gives the old unit its home until a reboot. */
async function homeBack(
  ctx: InstallContext,
  a: Adoption,
  home: string,
  notDone: NotDone,
): Promise<void> {
  const { runner } = ctx;
  try {
    if (await homeOf(runner) !== home) {
      // usermod refuses while the old n8n runs, started by hand after a kill or by an earlier way back.
      // A unit whose file has just come back may not be loaded, and then there is nothing to stop.
      if (!isDown((await propsOnTheWay(runner, a.unit)).ActiveState)) await stopOld(runner, a);
      await setHome(runner, home);
    }
    await dropHomeOverride(runner, a);
  } catch (e) {
    const path = homeOverride(a);
    await runner.mkdir(folderOf(path), { mode: 0o755, owner: "root:root" });
    await runner.writeFile(path, `[Service]\nEnvironment="HOME=${home}"\n`, {
      mode: 0o644,
      owner: "root:root",
    });
    notDone.add(
      `the home of the user n8n could not be set back to ${home}: ${message(e)}; ${path} gives ${a.unit} ` +
        `that home until the next reboot, and after a reboot the old n8n would run on the copy in ${DATA}, ` +
        `not on its own folder: run \`${UNDO}\` again before a reboot`,
    );
  }
}

async function startOldUnit(ctx: InstallContext, a: Adoption, timeoutMs: number): Promise<void> {
  const { runner } = ctx;
  await forgetFailures(runner, a.unit);
  await runChecked(runner, "systemctl", ["start", a.unit], { timeoutMs: startLimit(a) });
  let failed = false;
  let unseen = "";
  const up = await waitReady(async () => {
    unseen = "";
    // No answer is no failure: the old n8n may be well, and is asked again.
    const noAnswer = (e: unknown) => void (unseen = `; the last look failed: ${message(e)}`);
    if (await unitListens(runner, a.unit, a.port).catch(noAnswer)) return true;
    failed = (await props(runner, a.unit).catch(noAnswer))?.ActiveState === "failed";
    return failed;
  }, { timeoutMs, intervalMs: 1000 });
  if (failed) throw new Error(`${a.unit} failed; see \`journalctl -u ${a.unit}\``);
  if (!up) {
    throw new Error(
      `n8n does not listen on port ${a.port} ${timeoutMs / 1000} s after the start; see ` +
        `\`journalctl -u ${a.unit}\`${unseen}`,
    );
  }
}

/**
 * To ctl's n8n, from any point of the `--undo` of a finished adoption: when that cannot bring the old n8n
 * up, and for `adopt`, which then means "stay with ctl's n8n". Everything is there already, and
 * `/var/lib/n8n/.n8n` holds what n8n wrote since the take-over: so nothing is copied, whatever the old
 * unit's state is, and the config is not compared with the one of that day.
 */
function ctlActions(
  ctx: InstallContext,
  a: Adoption,
  timeoutMs: number,
  notDone: NotDone,
): BackAction[] {
  const { runner, cfg, state } = ctx;
  return [
    {
      // Before anything stops: it may need disk space.
      name: `make sure that n8c ctl's ${CTL_UNIT} is there`,
      needed: true,
      async run() {
        if (await ctlUnitIsThere(ctx, a) || await runner.exists(CTL_UNIT_PATH + CTL)) return;
        // The undo had come to its end, and only its mark was left.
        await runner.writeFile(CTL_UNIT_PATH + CTL, n8nUnit(cfg, N8N_BIN), { mode: 0o644, owner: "root:root" });
      },
    },
    {
      name: `stop and disable the old ${a.unit}`,
      needed: true,
      holds: true,
      async run() {
        if (a.unit === CTL_UNIT && await ctlUnitIsThere(ctx, a)) {
          notDone.touched = true;
          return; // that name is ctl's again
        }
        const { ActiveState, UnitFileState } = await propsOnTheWay(runner, a.unit);
        notDone.touched = true;
        // Two n8n must never run on one database, so nothing below without this.
        if (!isDown(ActiveState)) await stopOld(runner, a);
        if (a.unit !== CTL_UNIT && isEnabled(UnitFileState)) {
          await runChecked(runner, "systemctl", ["disable", a.unit]);
        }
      },
    },
    {
      name: `put n8c ctl's ${CTL_UNIT} in its place`,
      needed: true,
      async run() {
        await makeRoom(ctx, a);
        if (!(await ctlUnitIsThere(ctx, a))) await runner.rename(CTL_UNIT_PATH + CTL, CTL_UNIT_PATH);
        await runChecked(runner, "systemctl", ["daemon-reload"]);
      },
    },
    ...(a.oldHome === null ? [] : [{
      name: `home of the user n8n: ${N8N_HOME}`,
      async run() {
        // ctl's n8n finds its files without it; only install wants it so.
        try {
          if (await homeOf(runner) === N8N_HOME) return;
          // usermod refuses while a program of the user runs.
          await runChecked(runner, "systemctl", ["stop", CTL_UNIT]);
          await setHome(runner, N8N_HOME);
        } catch (e) {
          notDone.add(`the home of the user n8n could not be set to ${N8N_HOME}: ${message(e)}`);
        }
      },
    }]),
    {
      name: `owner and mode of ${N8N_CONFIG_DIR} and ${N8N_HOME}`,
      run: async () => void await apply(ctx, named(n8nInstallSteps(ctx), "n8n folders")),
    },
    {
      name: `start n8c ctl's ${CTL_UNIT} and wait until n8n is ready`,
      needed: true,
      run: () => startCtlUnit(ctx, timeoutMs),
    },
    {
      name: `enable ${CTL_UNIT} and ${BACKUP_TIMER}`,
      async run() {
        await runChecked(runner, "systemctl", ["enable", CTL_UNIT]);
        if (await runner.exists(TIMER_PATH)) {
          await runChecked(runner, "systemctl", ["enable", "--now", BACKUP_TIMER]);
        }
      },
    },
    {
      name: "record n8n, postgres and the adoption in the state file",
      async run() {
        if (await state.has("n8n") && await state.has("postgres") && await state.adoption()) return;
        await state.record("postgres", ctx.now());
        await state.record("n8n", ctx.now());
        await state.finishAdoption({ ...a, undoing: false });
      },
    },
    {
      name: "clear the mark of the unfinished undo",
      async run() {
        if (notDone.count > 0) return;
        await clearAsides(runner, a).catch(() => {}); // systemd does not read them
        await clearAdoptionMark(runner);
      },
    },
  ];
}

async function startCtlUnit(ctx: InstallContext, timeoutMs: number): Promise<void> {
  const { runner, cfg } = ctx;
  await forgetFailures(runner, CTL_UNIT);
  await runChecked(runner, "systemctl", ["start", CTL_UNIT]);
  // What n8n was last installed with: the config may have changed since.
  const env = parseEnvFile(await runner.readFile(N8N_ENV_PATH));
  const port = Number(env.get("N8N_PORT")) || cfg.n8n.port;
  const address = n8nProbeAddress(env.get("N8N_LISTEN_ADDRESS") ?? cfg.n8n.listenAddress);
  let failed = false;
  const up = await waitReady(async () => {
    if ((await n8nReady(runner, port, address)).ok) return true;
    // No answer is no failure: n8n itself is asked again.
    failed = (await props(runner, CTL_UNIT).catch(() => null))?.ActiveState === "failed";
    return failed;
  }, { timeoutMs, intervalMs: 1000 });
  if (failed) throw new Error(`${CTL_UNIT} failed; see \`journalctl -u n8n\``);
  if (!up) throw new Error(`n8n is not ready ${timeoutMs / 1000} s after the start; see \`journalctl -u n8n\``);
}

/**
 * What an operator runs when `ctlActions` failed: the same, in the same order. Each line does nothing
 * without ctl's unit file, in its place or beside it: the old n8n must not stop for one that cannot start.
 */
function ctlLines(a: Adoption): string[] {
  const aside = CTL_UNIT_PATH + CTL;
  const stop = a.unit === CTL_UNIT ? `systemctl stop ${CTL_UNIT}` : `systemctl disable --now ${a.unit}`;
  return [
    `if [ -e ${aside} ] || ${CTL_IN_PLACE}; then ${stop}; fi`,
    ...swapped(a).reverse().map((f) => {
      const path = quoted(f.path);
      const done = f.path === CTL_UNIT_PATH ? `${CTL_IN_PLACE} || ` : "";
      return `[ ! -e ${aside} ] || ${done}[ ! -e ${path} ] || mv -T ${path} ${quoted(f.path + OLD)}`;
    }),
    `[ ! -e ${aside} ] || mv -T ${aside} ${CTL_UNIT_PATH}`,
    `${CTL_IN_PLACE} && rm -f ${homeOverride(a)}`,
    ...(a.oldHome === null ? [] : [`${CTL_IN_PLACE} && usermod -d ${N8N_HOME} n8n`]),
    "systemctl daemon-reload",
    `${CTL_IN_PLACE} && systemctl reset-failed ${CTL_UNIT}`,
    `${CTL_IN_PLACE} && systemctl enable --now ${CTL_UNIT}`,
  ];
}

/** After `ctlActions` failed: how to get an n8n running by hand, from what is on the host now. */
async function sayByHand(ctx: InstallContext, a: Adoption): Promise<void> {
  const { runner, log } = ctx;
  // When that cannot be seen: the lines look for themselves.
  const there = await ctlUnitIsThere(ctx, a).catch(() => true) ||
    await runner.exists(CTL_UNIT_PATH + CTL).catch(() => true);
  if (there) {
    log.error(`n8n may be down; to start n8c ctl's n8n again ${BY_HAND}`);
    for (const l of ctlLines(a)) log.error(`  ${l}`);
  } else {
    log.error(`n8n may be down, and n8c ctl's unit file could not be written; to start the old n8n ${BY_HAND}`);
    log.error(`  systemctl reset-failed ${a.unit}`);
    log.error(`  systemctl start ${a.unit}`);
  }
  log.error(`then run \`${ADOPT}\` to stay with n8c ctl's n8n, or \`${UNDO}\` to go back to the old one`);
}

const BY_HAND = "by hand, run as root, in this order; none does harm when it is done already, but it can " +
  "then print an error, which is expected:";

/** Runs the actions of a way back or to ctl's n8n: only one that is needed stops the rest. */
async function runNeeded(
  ctx: InstallContext,
  actions: BackAction[],
  notDone: NotDone,
  watch?: ActionWatch,
): Promise<void> {
  const each = actions.map((x): Action =>
    x.needed ? x : { ...x, run: () => x.run().catch((e) => notDone.add(`${x.name}: ${message(e)}`)) }
  );
  await runActions(each, { dryRun: false, log: ctx.log, watch });
}

/**
 * Runs the way back and says what it could not do. When the old n8n does not run at the end, prints
 * what is left to do by hand; the mark stays in every case but a complete way back and `"ctl"`.
 */
async function goBack(plain: InstallContext, a: Adoption, opts: AdoptOptions): Promise<Outcome> {
  const ctx = limited(plain);
  const { log } = ctx;
  const timeoutMs = opts.listenTimeoutMs ?? 5 * 60_000;
  const notDone = new NotDone(ctx);
  try {
    await runNeeded(ctx, backActions(ctx, a, timeoutMs, notDone), notDone, opts.watch);
    return notDone.count > 0 ? "old, not done" : "old";
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    if (e.action === MARK_UNDO) {
      log.error(`the undo could not be recorded in ${ADOPT_MARK}, so it does not begin: ${e.detail}`);
      return "untouched";
    }
    log.error(`putting the old n8n back failed at "${e.action}": ${e.detail}`);
  }
  if (a.finishedAt) {
    log.info("putting n8c ctl's n8n back");
    const still = new NotDone(ctx);
    try {
      await runNeeded(ctx, ctlActions(ctx, a, timeoutMs, still), still);
      return still.count > 0 ? "ctl, not done" : "ctl";
    } catch (e) {
      if (!(e instanceof ActionError)) throw e;
      log.error(`that failed too, at "${e.action}": ${e.detail}`);
    }
    await sayByHand(ctx, a);
    return "none";
  }
  log.error(`to put the old n8n back ${BY_HAND}`);
  // The undo lines of the run itself, last action first.
  const lines = adoptActions(ctx, a, null, true).reverse().flatMap((x) => x.undo ?? []);
  for (const l of lines) log.error(`  ${l}`);
  log.error(`then run \`${UNDO}\`, also when n8n runs again: it goes on from here and clears the record`);
  return "none";
}

/** What adopt was to change in Postgres, and stays changed after a way back. */
const ofPostgres = (ctx: InstallContext, a: Adoption): AdoptionLeft => ({
  // The names of that day: the config may have changed since.
  database: String(a.checked["postgres.database"] ?? ctx.cfg.postgres.database),
  user: String(a.checked["postgres.user"] ?? ctx.cfg.postgres.user),
  rights: a.rights,
  oldOwner: a.oldOwner,
  databaseRights: a.databaseRights,
  packages: a.packages,
  loginRules: a.loginRules ?? [],
});

/** The part of it that stands on the host now: a run that failed early changed less than it planned. */
async function leftBehind(ctx: InstallContext, a: Adoption): Promise<AdoptionLeft> {
  const { runner } = ctx;
  const { database, user, loginRules } = ofPostgres(ctx, a);
  const packages: string[] = [];
  for (const p of a.packages) if (await packageInstalled(runner, p)) packages.push(p);
  const now = await postgresNow(runner, database, user);
  return {
    database,
    user,
    rights: a.rights.filter((r) => !now.rights.includes(r)),
    oldOwner: a.oldOwner === now.owner ? null : a.oldOwner,
    databaseRights: a.databaseRights,
    packages,
    loginRules: loginRules.filter((r) => !now.missingRules.includes(r)),
  };
}

/**
 * How to give the database its old owner back. The role's own rights became the new owner's in the take-over,
 * and go to the old owner with the first line: without the second one n8n may not log in any more.
 */
function ownerLines({ database, user, oldOwner, databaseRights }: AdoptionLeft): string[] {
  if (oldOwner === null) return [];
  const [db, role] = [sqlIdent(database), sqlIdent(user)];
  const owner = (how: string) =>
    `  the owner of the database ${database}, ${oldOwner} before; to set it back${how}: ALTER DATABASE ${db} ` +
    `OWNER TO ${sqlIdent(oldOwner)};`;
  if (databaseRights?.length === 0) return [owner("")];
  return [
    owner(", run this line and the next one"),
    `  the rights that ${user} had on the database${
      databaseRights ? "" : " (not recorded, so this may be more than it had)"
    }: the line above takes them away, and without them n8n may not log in: GRANT ${
      databaseRights?.join(", ") ?? "ALL PRIVILEGES"
    } ON DATABASE ${db} TO ${role};`,
  ];
}

const ONLY_COPY = "it can hold the only copy of binary data and community nodes that n8n wrote while it ran " +
  "under n8c ctl";

/** What stays on the host after a way back, and how to remove each by hand. */
async function leftLines(ctx: InstallContext, a: Adoption): Promise<string[]> {
  const { runner } = ctx;
  // Named when that cannot be seen: a line too many does less harm than a missing one.
  const there = (path: string) => runner.exists(path).catch(() => true);
  const left = await leftBehind(ctx, a).catch(() => null);
  const { database, loginRules } = ofPostgres(ctx, a);
  // Only the pg_hba step makes this file, and it runs only when it adds a rule.
  const hba = loginRules.length === 0 ? null : await hbaOriginal(runner).catch(() => null);
  const swap = await ctx.state.has("swap").catch(() => false) && await there(SWAP_FILE);
  const switched = a.stage === "switch";
  const files = !a.inPlace && await there(DATA);
  const secrets = [];
  for (const p of [N8N_KEY_PATH, N8N_ENV_PATH]) if (await there(p)) secrets.push(p);
  return [
    `the database is the same one all along, so nothing that n8n stored in ${database} is lost`,
    ...(switched && !a.inPlace
      ? [
        `n8n's old files in ${a.userFolder}/.n8n are in use again${
          files ? `; what n8n wrote into ${DATA} since the take-over was not copied back` : ""
        }`,
      ]
      : []),
    "left as they are; once you are sure that you do not need them, remove each by hand:",
    ...(secrets.length === 0 ? [] : [`  secrets of n8n: rm -f ${secrets.join(" ")}`]),
    ...(files ? [`  a copy of n8n's files, with what n8n wrote since the take-over: rm -rf ${DATA}`] : []),
    ...(await earlierCopies(runner).catch(() => [])).map((p) =>
      `  n8n's files from a take-over that was taken back (${ONLY_COPY}): rm -rf ${p}`
    ),
    ...(await there(TIMER_PATH)
      ? [
        `  ${BACKUP_SERVICE} and ${BACKUP_TIMER} (disabled; the state file still names backupTimer): ` +
        `rm -f ${UNIT_DIR}/${BACKUP_SERVICE} ${TIMER_PATH} && systemctl daemon-reload`,
      ]
      : []),
    ...(a.packageDir !== N8N_PACKAGE_DIR && await there(N8N_PACKAGE_DIR)
      ? [`  ${N8N_PACKAGE_DIR} (n8c ctl's n8n): npm uninstall -g n8n, with the npm whose prefix is /usr`]
      : []),
    ...(await there(GROWING)
      ? [`  ${GROWING} (part of a copy of n8n's files, maybe with the key): rm -rf ${GROWING}`]
      : []),
    ...(left === null
      ? ["  Postgres gave no answer, so what adopt changed there is not listed: the plan in the log of " +
        `the run that began at ${a.startedAt}, in /var/log/n8nctl, names it`]
      : [
        ...(left.rights.length === 0 ? [] : [
          `  the rights the role ${left.user} lost (${left.rights.join(", ")}); to give them back: ` +
          rightsLine(left.user, left.rights),
        ]),
        ...ownerLines(left),
        ...left.packages.map((p) => `  the Ubuntu package ${p}, which adopt added: apt-get remove ${p}`),
        ...(left.loginRules.length === 0 ? [] : [
          `  the login rules that adopt added to pg_hba.conf: ${
            left.loginRules.map((r) => r.replace(/\s+/g, " ")).join("; ")
          }`,
        ]),
        ...(hba === null
          ? []
          : [`  ${hba} (pg_hba.conf from before n8c first changed it): rm -f ${hba}`]),
      ]),
    ...(swap
      ? [
        `  the swap file ${SWAP_FILE}, which n8c made: swapoff ${SWAP_FILE} && rm -f ${SWAP_FILE}, and take its ` +
        `line out of ${FSTAB_PATH}`,
      ]
      : []),
    ...(await there(a.copy) ? [safetyCopyLeft(a)] : []),
  ];
}

const safetyCopyLeft = (a: Adoption) => `  the safety copy: rm -rf ${a.copy}`;

// ------------------------------------------------------------------ the commands

const rightsLine = (user: string, rights: string[]) =>
  `ALTER ROLE ${sqlIdent(user)} ${rights.join(" ")};`;

function planLines(ctx: InstallContext, a: Adoption, plan: AdoptPlan, resumed: boolean): string[] {
  const { fresh } = plan;
  const { database, user } = ctx.cfg.postgres;
  if (!fresh) {
    return [
      `goes on with the adopt that began at ${a.startedAt}: ${a.unit} was to be stopped, and its key and ` +
      "password are carried",
      `safety copy: ${a.copy}, kept from the first run`,
      STILL_RUNNING,
    ];
  }
  const { settings, postgres, node } = fresh;
  // The lost settings that the config refuses under n8n.env: the advice to put one there does not fit.
  const refused = settings.dropped.flatMap((n) => {
    const own = templateSetting(n);
    // One that n8c ctl writes itself, from a key of the config that is not set, such as n8n.smtp.
    if (own) return [`  ${n}: ${own.set ? `to keep it, ${own.set}` : `n8c ctl writes ${own.name} itself`}`];
    const why = nameProblem(n);
    return why === null ? [] : [`  ${n} cannot be kept: the config refuses it (${withoutAdvice(why)})`];
  });
  const files = a.inPlace ? "which stay in place" : mb(fresh.filesKb);
  const needsPackage = a.packageDir !== N8N_PACKAGE_DIR;
  const list = (names: string[]) => names.join(", ");
  return [
    `found n8n ${a.version}, run by the systemd unit ${a.unit} as the user ${fresh.runsAs}, from ${a.packageDir}`,
    `found n8n's files in ${a.userFolder}/.n8n (${files})`,
    `found the database ${database} (${mb(postgres.sizeKb)}) and its role ${user} in the Postgres on this host`,
    ...(resumed
      ? [`safety copy: ${a.copy}, kept from the run that began at ${a.startedAt}`, STILL_RUNNING]
      : []),
    node === null
      ? "Node.js: root's PATH has none, so install installs its own Node.js from NodeSource; the one the " +
        "old n8n runs on stays as it is"
      : `Node.js ${node} is used as it is, unless n8n ${a.version} needs a newer release of the ` +
        "same major: then install updates it, which every program that uses it gets",
    needsPackage
      ? `n8n package: npm install -g n8n@${a.version} into ${N8N_PACKAGE_DIR}, a download of a few minutes ` +
        "while the old n8n still runs"
      : `n8n package: the one in ${N8N_PACKAGE_DIR} is used as it is`,
    ...(postgres.adds.length === 0 ? [] : [
      `Postgres: apt adds the package ${list(postgres.adds)} and changes no other, while the old n8n still runs`,
    ]),
    "n8n is down from the stop of the old unit until the new one is ready" +
    (a.inPlace ? "" : `, with the copy of ${files} in between`),
    ...(a.oldHome === null ? [] : [
      `the home of the user n8n becomes ${N8N_HOME}: a login with SSH keys or a cron job of that user no ` +
      `longer finds what is in ${a.oldHome}`,
    ]),
    ...(postgres.lostRights.length === 0
      ? [`database role ${user}: loses no rights`]
      : [`database role ${user}: loses ${list(postgres.lostRights)}, which n8n does not need; to give ` +
        `them back: ${rightsLine(user, postgres.lostRights)}`]),
    ...(postgres.md5
      ? [`database role ${user}: its password stays the same, stored as SCRAM instead of MD5`]
      : []),
    ...(postgres.otherOwner === null
      ? []
      : [`database ${database}: its owner changes from ${postgres.otherOwner} to ${user}`]),
    ...(fresh.memory === null ? [] : [fresh.memory]),
    ...(settings.changed.length === 0
      ? ["settings that change: none"]
      : ["settings that change (now -> after):", ...settings.changed.map((c) => `  ${c}`)]),
    `settings carried by the config and the secrets file: ${list(settings.carried) || "none"}`,
    ...fresh.pathSettings.map((n) =>
      `  ${n} holds a path: the user n8n must be able to read it there, and to write it where n8n does`
    ),
    ...(settings.added.length === 0
      ? []
      : [`settings that the config and the secrets file add: ${list(settings.added)}`]),
    `settings that n8n has now and loses: ${list(settings.dropped) || "none"}`,
    ...(settings.dropped.length === refused.length ? [] : [
      "  to keep one, stop here and put it in n8n.env of the config, or in n8nEnv of " +
      "/etc/n8nctl/secrets.yaml when its value is a secret",
    ]),
    ...refused,
    `left as they are: ${a.userFolder}/.n8n, the unit file ${
      a.unit === CTL_UNIT ? "(in the safety copy)" : `of ${a.unit} (disabled)`
    }, ${a.envFiles.filter((f) => f.kept !== null).map((f) => `${f.path}, `).join("")}every other database and program on this host`,
  ];
}

/** The last lines of a run. */
async function closingLines(ctx: InstallContext, a: Adoption, wasPackage: boolean): Promise<string[]> {
  // The preflight refuses a setting into the old `.n8n`; this holds for every folder named here.
  const paths = await pathSettings(ctx);
  const unitFile = a.files[0].path;
  const unused = [
    ...(a.unit === CTL_UNIT && unitFile === CTL_UNIT_PATH ? [] : [`the old unit file ${unitFile}`]),
    // It has secrets of n8n in it, so it must not be forgotten.
    // One without a copy was never there.
    ...a.envFiles.filter((f) => f.kept !== null && namesUnder(paths, f.path).length === 0)
      .map((f) => `${f.path} (it still holds the old n8n's settings, maybe its database password and key)`),
    ...(a.inPlace || namesUnder(paths, `${a.userFolder}/.n8n`).length > 0
      ? []
      : [`the old folder ${a.userFolder}/.n8n`]),
    ...(wasPackage || namesUnder(paths, a.packageDir).length > 0
      ? []
      : [`the old n8n package in ${a.packageDir}`]),
  ];
  const dump = await ctx.runner.exists(`${a.copy}/db.dump`);
  return [
    `adopt complete: n8n ${a.version} runs from n8c ctl's ${CTL_UNIT}, on the same database`,
    dump
      ? `safety copy: ${a.copy} (n8c never deletes it; it holds a dump of the database and ` +
        "the old n8n's settings files)"
      : `the safety copy ${a.copy} is gone, with its dump of the database and the old n8n's settings files`,
    ...(unused.length === 0 ? [] : [
      `no longer used; remove them once you are sure, after which there is no way back: ${unused.join(", ")}`,
    ]),
    ...(a.packageDir.startsWith("/usr/local/")
      ? ["note: /usr/local/bin comes first in the PATH, so the command n8n is still the old one until " +
        "you remove it"]
      : []),
    ...(await earlierCopies(ctx.runner)).map((p) =>
      `kept from an earlier take-over that was undone, and in ${
        p.startsWith(`${BEFORE}/`) ? "no" : "every"
      } backup: ${p}; ${ONLY_COPY} before, so look into it before you remove it`
    ),
    `to go back to the old n8n: ${UNDO}`,
    "next: sudo n8c ctl backup, then sudo n8c ctl status",
  ];
}

/** `n8c ctl adopt`. Exit 0 done, planned or nothing to do; 1 refused or failed. */
export async function runAdopt(ctx: InstallContext, opts: AdoptOptions): Promise<number> {
  const { runner, cfg, log, state } = ctx;
  const refuse = (problems: string[]) => {
    for (const p of problems) log.error(`preflight: ${p}`);
    log.error("adopt stopped before changing anything");
    return 1;
  };
  const mark = await isRoot(runner) ? await markOf(ctx) : null;
  if (mark === "unreadable") return stopped(ctx, "adopt", unreadableAdoptionLines(cfg.backup.directory));
  if (isProblem(mark)) return refuse([mark.problem]);
  const unknown = mark ? await unknownUnit(ctx, mark) : [];
  if (unknown.length > 0) return refuse(unknown);
  if (mark?.finishedAt) return await stayWithCtl(ctx, mark, opts);
  if (mark === null) {
    try {
      const has = [];
      for (const c of ["n8n", "postgres"] as const) if (await state.has(c)) has.push(c);
      if (has.length > 0) {
        log.info(
          `nothing to adopt: this host is already managed by n8c ctl (the state file records ${
            has.join(" and ")
          })`,
        );
        return 0;
      }
    } catch (e) {
      return refuse([`cannot check what n8c installed: ${message(e)}`]);
    }
  }
  const plan = await adoptPreflight(ctx, mark);
  if (!plan.adoption) return refuse(plan.problems);
  log.info("preflight passed");
  const a = plan.adoption;
  if (plan.fresh && a.oldOwner !== null) {
    const { otherOwner, databaseRights } = plan.fresh.postgres;
    // Without another owner now, `oldOwner` is that of an earlier adoption, and so is what the role had then.
    a.databaseRights = otherOwner === null
      ? (await state.adoptionLeft())?.databaseRights
      : databaseRights;
  }
  for (const line of planLines(ctx, a, plan, mark !== null)) log.info(line);
  // What install will use, before it puts its own package there.
  const wasPackage = a.packageDir === N8N_PACKAGE_DIR;
  const actions = adoptActions(ctx, a, plan.fresh ?? null, mark !== null);
  if (opts.dryRun) {
    await runActions(actions, { dryRun: true, log });
    log.info("dry run: nothing changed");
    return 0;
  }
  try {
    await runActions(actions, { dryRun: false, log, watch: opts.watch });
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    log.error(`adopt failed at "${e.action}": ${e.detail}`);
    if (a.stage === "prepare" && await unfinishedAdoption(runner) === null) {
      // The safety copy failed, or the mark after it: the old n8n was not touched.
      log.info("nothing that n8n uses was changed; the old n8n runs as before");
      if (await runner.exists(a.copy)) {
        log.info("left, with a dump of the database and secrets in it; remove it by hand:");
        log.info(safetyCopyLeft(a));
      }
      return 1;
    }
    // Only what failed is an error.
    log.info(
      a.stage === "switch" ? "putting the old n8n back" : "the old n8n still runs; clearing what adopt recorded",
    );
    // Whatever finished before belongs to an earlier run; this one is not to be taken forward.
    delete a.finishedAt;
    // No watch: a signal that stopped the run must not stop the way back too.
    const end = await goBack(ctx, a, { ...opts, watch: undefined });
    if (end !== "none") {
      log.info(a.stage === "switch" ? `the old n8n runs again from ${a.unit}` : "the old n8n runs as before");
      for (const l of await leftLines(limited(ctx), a)) log.info(l);
      log.info(
        end === "old"
          ? "fix what failed, then run adopt again"
          : `the lines "not done" above say what is left; once their cause is fixed, run \`${UNDO}\``,
      );
    }
    return 1;
  }
  log.info("status:");
  const code = await runStatus(
    limited(ctx).runner,
    cfg,
    { json: false, now: ctx.now(), afterInstall: true },
    (l) => log.info(l),
  );
  for (const l of await closingLines(limited(ctx), a, wasPackage)) log.info(l);
  if (code !== 0) log.error("n8n is taken over, but the status report has failures");
  return code;
}

interface Problem {
  problem: string;
}

const isProblem = (mark: Adoption | Problem | null): mark is Problem => mark !== null && "problem" in mark;

/**
 * The mark, or why it cannot be judged. One that a kill left right after the state file had the finished
 * adoption is that of a finished one, as n8n may have run under ctl for days since; but not when the run
 * went back after that and could write neither file.
 */
async function markOf(ctx: InstallContext): Promise<Adoption | "unreadable" | Problem | null> {
  const mark = await unfinishedAdoption(ctx.runner);
  if (mark === null || mark === "unreadable") return mark;
  let done: Adoption | null;
  try {
    done = await ctx.state.adoption();
  } catch (e) {
    return {
      problem: `cannot check what n8c installed: ${message(e)}; whether the adoption of ${mark.startedAt} ` +
        "had finished is recorded there, so repair the file first",
    };
  }
  if (mark.undoing || done?.startedAt !== mark.startedAt) return mark;
  try {
    return await oldCameBack(ctx, mark) ? mark : { ...mark, finishedAt: done.finishedAt };
  } catch (e) {
    return { problem: `cannot see whether the old ${mark.unit} runs: ${message(e)}; run the command again` };
  }
}

/** `adopt` over the unfinished `--undo` of a finished adoption: ctl's n8n runs again, nothing else. */
async function stayWithCtl(plain: InstallContext, a: Adoption, opts: AdoptOptions): Promise<number> {
  const ctx = limited(plain);
  const { runner, log } = ctx;
  const problems: string[] = [];
  for (const path of [N8N_BIN, N8N_ENV_PATH, DATA]) {
    if (!(await runner.exists(path))) problems.push(`preflight: ${path} is missing, which n8c ctl's n8n needs`);
  }
  if (problems.length > 0) {
    return stopped(ctx, "adopt", [...problems, `to go back to the old n8n instead: ${UNDO}`]);
  }
  log.info(
    `the adoption of ${a.startedAt} had finished${a.undoing ? ", and its undo has not" : ""}: this run ` +
      `stays with n8c ctl's n8n, copies nothing and leaves ${DATA} as it is`,
  );
  if (a.undoing && !a.inPlace) {
    log.info(
      `what the old n8n wrote into ${a.userFolder}/.n8n since the undo began stays there and is not carried`,
    );
  }
  log.info(STILL_RUNNING);
  const notDone = new NotDone(ctx);
  const actions = ctlActions(ctx, a, opts.listenTimeoutMs ?? 5 * 60_000, notDone);
  if (opts.dryRun) {
    await runActions(actions, { dryRun: true, log });
    log.info("dry run: nothing changed");
    return 0;
  }
  try {
    await runNeeded(ctx, actions, notDone, opts.watch);
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    log.error(`adopt failed at "${e.action}": ${e.detail}`);
    // Never on to the old n8n from here: that is the direction of --undo.
    const runs = async () =>
      (await props(runner, a.unit)).ActiveState === "active" ||
      (await props(runner, CTL_UNIT)).ActiveState === "active";
    if (!notDone.touched && await runs().catch(() => false)) {
      log.error("nothing was changed, and what ran before still runs");
      log.error(`fix what failed, then run \`${ADOPT}\` again, or \`${UNDO}\` to go back to the old n8n`);
    } else await sayByHand(ctx, a);
    return 1;
  }
  if (notDone.count > 0) {
    log.error(CTL_NOT_DONE);
    return 1;
  }
  log.info(`n8n runs from n8c ctl's ${CTL_UNIT}, and the adoption stands`);
  log.info(`to go back to the old n8n: ${UNDO}`);
  log.info("next: sudo n8c ctl status");
  return 0;
}

const CTL_NOT_DONE = `n8n runs from n8c ctl's ${CTL_UNIT}, but the lines "not done" above say what is left; ` +
  `once their cause is fixed, run \`${ADOPT}\` to finish`;

function stopped(ctx: InstallContext, what: string, lines: string[]): number {
  for (const l of lines) ctx.log.error(l);
  ctx.log.error(`${what} stopped before changing anything`);
  return 1;
}

/** The version of the old n8n's package now; the one at the take-over when it cannot be read. */
const oldVersion = async (runner: Runner, a: Adoption) =>
  await installedN8nVersion(runner, `${a.packageDir}/package.json`) ?? a.version;

/** Why the old n8n could not run again, so that nothing is stopped for a way back that ends nowhere. */
async function undoProblems(ctx: InstallContext, a: Adoption): Promise<string[]> {
  const { runner } = ctx;
  if (a.stage === "prepare") return [];
  const problems: string[] = [];
  const needed: string[] = [];
  const ctls = await ctlUnitIsThere(ctx, a);
  for (const f of a.files) {
    if (!swapped(a).includes(f)) needed.push(f.path);
    // The old file itself, in its place or beside it, does as well as the safety copy.
    else if (!(await runner.exists(f.path + OLD)) && (ctls || !(await runner.exists(f.path)))) needed.push(f.kept);
  }
  for (const f of a.envFiles) {
    if (!f.optional && (f.kept === null || !(await runner.exists(f.kept)))) needed.push(f.path);
  }
  needed.push(`${a.userFolder}/.n8n`);
  for (const path of needed) {
    if (!(await runner.exists(path))) problems.push(`${path} is missing, which the old n8n needs`);
  }
  // adopt and the way back never leave a file here while the old one is elsewhere, wherever they are cut
  // off. The lines to run by hand can put the old one back beside ctl's unit, and that is no loss.
  for (const f of movedDropIns(a)) {
    const text = await contentOf(runner, f.path);
    const aside = await contentOf(runner, f.path + OLD);
    if (text === null || (!ctls && aside === null)) continue; // nothing is put in its place
    if (text === aside || text === await contentOf(runner, f.kept)) continue;
    problems.push(
      `${f.path} was made since the take-over, and --undo puts the old unit's file of that name there; this ` +
        `one is in no copy, so move it away first, for example with \`sudo mv -n ${quoted(f.path)} /root/\`, ` +
        `and run \`${UNDO}\` again`,
    );
  }
  // The old unit runs the very package that `upgrade` replaced, so it runs on that database.
  if (a.packageDir === N8N_PACKAGE_DIR) return problems;
  // Its own package stays as it is in an upgrade, and n8n cannot run on the database of a newer version.
  // No word of `rollback`: it goes back one upgrade only, and a second one drops what n8n stored since.
  const now = await installedN8nVersion(runner);
  const old = await oldVersion(runner, a);
  const upgraded = now !== null && newerVersion(now, old);
  const install = `install n8n ${upgraded ? now : old} there, with the npm of that folder, and run ` +
    `\`${UNDO}\` again`;
  if (!(await runner.exists(`${a.packageDir}/package.json`))) {
    problems.push(`the old n8n in ${a.packageDir} is missing; ${install}`);
  } else if (upgraded) {
    problems.push(
      `n8n was upgraded to ${now} since the take-over, and the old n8n in ${a.packageDir} is ${old}, which ` +
        `cannot run on the database of a newer version; ${install}`,
    );
  }
  return problems;
}

/** `n8c ctl adopt --undo`, for an adoption that finished or one that stopped halfway. */
export async function runAdoptUndo(ctx: InstallContext, opts: AdoptOptions): Promise<number> {
  const { runner, cfg, log, state } = ctx;
  const what = "adopt --undo";
  if (!(await isRoot(runner))) return stopped(ctx, what, [`${what} must run as root (use sudo)`]);
  const mark = await markOf(ctx);
  if (mark === "unreadable") return stopped(ctx, what, unreadableAdoptionLines(cfg.backup.directory));
  if (isProblem(mark)) return stopped(ctx, what, [`preflight: ${mark.problem}`]);
  let a: Adoption | null;
  try {
    a = mark ?? await state.adoption();
  } catch (e) {
    return stopped(ctx, what, [`preflight: cannot check what n8c installed: ${message(e)}`]);
  }
  if (a === null) {
    return stopped(ctx, what, [
      "there is nothing to undo: no adoption is recorded on this host, neither a finished one nor one " +
      "that stopped halfway",
    ]);
  }
  const unknown = await unknownUnit(ctx, a);
  if (unknown.length > 0) return stopped(ctx, what, unknown.map((p) => `preflight: ${p}`));
  const problems = await undoProblems(ctx, a);
  if (problems.length > 0) {
    return stopped(ctx, what, [
      ...problems.map((p) => `preflight: ${p}`),
      ...(mark ? [`to have n8c ctl's n8n run instead: ${ADOPT}`] : []),
    ]);
  }
  const now = await oldVersion(runner, a);
  // `upgrade` replaced the package in /usr, which an old unit may run too.
  const other = a.packageDir === N8N_PACKAGE_DIR && now !== a.version ? now : null;
  if (mark) log.info(STILL_RUNNING);
  log.info(
    `goes back from the adoption of ${a.startedAt} to the old n8n ` +
      (other ? `in ${a.unit}, which runs n8n ${other} now` : `${now} in ${a.unit}`) +
      (a.finishedAt ? "" : ", which had not finished"),
  );
  if (other) {
    log.info(
      `WARN n8n was ${a.version} at the take-over and is ${other} now: the old ${a.unit} runs the same ` +
        `package, in ${N8N_PACKAGE_DIR}, and --undo does not change n8n's version`,
    );
  }
  if (opts.dryRun) {
    for (const f of a.envFiles) {
      if (f.kept === null || await runner.exists(f.path) || !(await runner.exists(f.kept))) continue;
      log.info(`${f.path} is missing and would come back from ${f.kept}`);
    }
    await runActions(backActions(ctx, a, 0, new NotDone(ctx)), { dryRun: true, log });
    log.info("dry run: nothing changed");
    return 0;
  }
  const end = await goBack(ctx, a, opts);
  if (end === "none") return 1;
  if (end === "untouched") return stopped(ctx, what, [`n8n runs from n8c ctl's ${CTL_UNIT} as before`]);
  if (end === "ctl, not done") {
    log.error(CTL_NOT_DONE);
    return 1;
  }
  if (end === "ctl") {
    log.error(`adopt --undo failed; n8n runs from n8c ctl's ${CTL_UNIT} as before, and nothing was lost`);
    log.info(`fix what kept the old ${a.unit} from running, then run \`${UNDO}\` again`);
    // The old unit made room for ctl's: say where the next undo takes it from.
    for (const f of swapped(a)) {
      const aside = await runner.exists(f.path + OLD);
      if (!aside && !(await runner.exists(f.kept))) continue;
      log.info(
        `the next \`adopt --undo\` takes the old unit's ${f.path} from ${aside ? f.path + OLD : f.kept}, as it ` +
          "is: a change to the old unit goes there" +
          (aside ? "" : `; keep the original first with \`sudo cp -an ${f.kept} ${f.kept}.original\``),
      );
    }
    return 1;
  }
  log.info(
    a.stage === "switch"
      ? `adopt undone: the old n8n runs again from ${a.unit}`
      : "adopt undone: it had not stopped the old n8n",
  );
  for (const l of await leftLines(limited(ctx), a)) log.info(l);
  if (end !== "old") {
    log.error(`the lines "not done" above say what is left; once their cause is fixed, run \`${UNDO}\` again`);
    return 1;
  }
  log.info("to take the host over again: sudo n8c ctl adopt");
  return 0;
}
