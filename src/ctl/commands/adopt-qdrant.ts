/**
 * The part of `n8c ctl adopt` that takes over a qdrant which somebody installed by hand. It is a run of its
 * own, with its own mark, record and way back: after n8n's part on a host where both are by hand, or alone
 * on a host whose n8n is n8c's already. So a qdrant that cannot be taken over never costs n8n its own.
 *
 * The data moves as a snapshot. Clients may write until the old unit stops, and a snapshot taken before
 * that would silently lose what they wrote after it. So the old qdrant is stopped first and started once
 * more on two ports that nobody knows, in a transient unit, for as long as the snapshot takes. The qdrant
 * that loads it runs on such ports too: a run that goes on after a kill throws half a load away, and no
 * client may have stored anything in it.
 *
 * The old unit, program, config and storage are never changed: going back is starting the old unit again.
 */
import { type Action, ActionError, runActions } from "../core/action.ts";
import {
  clearQdrantAdoptionMark,
  markQdrantAdoption,
  QDRANT_ADOPT_MARK,
  unfinishedQdrantAdoption,
  unreadableQdrantAdoptionLines,
} from "../core/adoption.ts";
import { qdrantOf } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { flush, LONG_TIMEOUT_MS } from "../core/disk.ts";
import { runChecked } from "../core/exec.ts";
import { parseSsProcesses } from "../core/host-probe.ts";
import { settle } from "../core/pending.ts";
import type { Runner } from "../core/runner.ts";
import { OPERATOR_SECRETS_PATH, readSecret } from "../core/secrets.ts";
import type { QdrantAdoption } from "../core/state.ts";
import type { Step } from "../core/step.ts";
import { waitReady } from "../core/systemd.ts";
import { backupTimerInstallSteps } from "../modules/backup.ts";
import { KEY_FILE, QDRANT_UNIT, qdrantInstallSteps } from "../modules/qdrant.ts";
import {
  collectionsOf,
  hasFailed,
  loadSnapshot,
  RESTORE_UNIT,
  stopTransient,
  takeSnapshot,
} from "../modules/qdrant-backup.ts";
import { ownQdrant, qdrantReadyz, type QdrantTarget, readUnit } from "../modules/qdrant-target.ts";
import { parseProperties } from "../modules/system.ts";
import {
  QDRANT_BIN,
  QDRANT_CONFIG_DIR,
  QDRANT_CONFIG_PATH,
  QDRANT_HOME,
  QDRANT_KEY_PATH,
  QDRANT_SNAPSHOTS,
  QDRANT_STORAGE,
  QDRANT_WEB_UI_ROOT,
} from "../templates/qdrant.ts";
import {
  type AdoptOptions,
  apply,
  type BackAction,
  BY_HAND,
  forgetFailures,
  isDown,
  limited,
  mb,
  message,
  named,
  NotDone,
  props,
  propsOnTheWay,
  runNeeded,
  startLimit,
  stopLimit,
  unitListens,
} from "./adopt-common.ts";
import { stampOf } from "./adopt-preflight.ts";
import {
  type HandQdrant,
  missing,
  QDRANT_UNIT_PATH,
  type QdrantPlan,
  qdrantPreflight,
  qdrantResumeProblems,
} from "./adopt-qdrant-preflight.ts";
import { runStatus } from "./status.ts";

const SECRET_FILE = { mode: 0o600, owner: "root:root" };
const ADOPT = "sudo n8c ctl adopt";
const UNDO = `${ADOPT} --undo`;
/** The transient unit that runs the old qdrant for the snapshot, and the file with its private ports. */
const SOURCE_UNIT = "n8c-qdrant-source";
const PORTS_ENV = "/run/n8c-qdrant-ports.env";
/** The copy of the snapshot that n8c's qdrant loads from. */
const LOAD_COPY = `${QDRANT_SNAPSHOTS}/n8c-adopt.snapshot`;
/** The same up to 0.11.0: a run of that binary may have been cut off. */
const OLD_UNITS = ["n8nctl-qdrant-source", "n8nctl-qdrant-restore"];
const OLD_FILES = ["/run/n8nctl-qdrant-ports.env", `${QDRANT_SNAPSHOTS}/n8nctl-adopt.snapshot`];
const ASIDE = `${QDRANT_STORAGE}.before-adopt-`;
/** qdrant answers only once it has read all its data, which takes a while for a big one. */
const START = { timeoutMs: 15 * 60_000, intervalMs: 1000 };
const MOVE = { timeoutMs: 60 * 60_000, intervalMs: 1000 };

type Fresh = NonNullable<QdrantPlan["fresh"]>;

// ------------------------------------------------------------------ the take-over

/**
 * The actions of a run, in order; they change the record `a` as they go. `fresh` is null for a run that
 * goes on after the old qdrant was stopped. All that takes long or can fail and needs no stopped qdrant
 * comes before the stop: the download, the user, the folders, the key.
 */
function takeActions(plain: InstallContext, a: QdrantAdoption, fresh: Fresh | null, resumed: boolean): Action[] {
  // From the stop on, a signal does not end the run, so no program may hold it for ever.
  const ctx = limited(plain);
  const { runner, state } = ctx;
  const { version } = qdrantOf(ctx.cfg);
  const steps = () => qdrantInstallSteps(ctx, { readyTimeoutMs: START.timeoutMs });
  const file = `${a.copy}/qdrant.snapshot`;
  const before: Action[] = fresh === null ? [] : [
    {
      name: `safety copy in ${a.copy}: the unit's files`,
      run: () => safetyCopy(ctx, a, fresh, resumed),
    },
    {
      name: "mark the run as unfinished",
      run: () => markQdrantAdoption(runner, a),
    },
    {
      name: `qdrant ${version}, its user, folders and API key, while the old one still runs`,
      async run() {
        // Before anything lands in n8c's places. The way back takes it out again.
        await state.record("qdrant", ctx.now());
        const upTo = (name: string, from = 0): Step[] => {
          const all = steps();
          return all.slice(from, all.findIndex((s) => s.name === name));
        };
        const first = upTo("qdrant API key");
        await apply(ctx, first);
        // The API key step makes a new one only when there is none.
        const key = fresh.key ?? fresh.chosenKey;
        if (key !== null) await runner.writeFile(QDRANT_KEY_PATH, `${key}\n`, KEY_FILE);
        await apply(ctx, upTo("qdrant config", first.length));
      },
    },
  ];
  return [
    ...before,
    {
      name: `stop and disable ${a.unit}`,
      holds: true,
      down: "qdrant",
      run: () => stopOld(ctx, a),
    },
    {
      name: `snapshot of the old qdrant, which runs on private ports for it: ${file}`,
      async run() {
        if (a.loaded) return;
        const have = await snapshotOld(ctx, a, file);
        // Its config may have changed since it was started, and name another folder.
        const lost = a.collections.filter((c) => !have.includes(c));
        if (lost.length > 0) {
          throw new Error(
            `the old qdrant lacks the collection ${lost.join(", ")}, which it had while its unit ran; look at ` +
              "storage_path in its config, and whether somebody deleted it just now",
          );
        }
        a.collections = have;
      },
    },
    {
      name: `load the snapshot into ${QDRANT_STORAGE}`,
      run: () => load(ctx, a, file),
    },
    {
      name: "install: every qdrant step that is not done yet",
      async run() {
        const all = steps();
        const at = all.findIndex((s) => s.name === "qdrant readiness");
        await forgetFailures(runner, QDRANT_UNIT);
        a.served = true;
        await markQdrantAdoption(runner, a);
        await apply(ctx, all.slice(0, at));
        await untilReady(runner, ownQdrant(a.httpPort), QDRANT_UNIT);
        await apply(ctx, all.slice(at));
      },
    },
    {
      name: `check that ${QDRANT_UNIT} has the data and finish`,
      run: () => finish(ctx, a),
    },
  ];
}

async function safetyCopy(ctx: InstallContext, a: QdrantAdoption, fresh: Fresh, resumed: boolean): Promise<void> {
  const { runner, cfg } = ctx;
  await apply(ctx, named(backupTimerInstallSteps(ctx), "backup directory"));
  if (await runner.exists(a.copy)) {
    if (!resumed) throw new Error(`${a.copy} exists already`);
    // Of the run that this one starts over: the old qdrant ran all along, so nothing in it is needed.
    await runner.remove(a.copy);
  }
  try {
    await runner.mkdir(a.copy, { mode: 0o700, owner: "root:root" });
    const written: string[] = [];
    const write = async (path: string, text: string) => {
      await runner.mkdir(path.slice(0, path.lastIndexOf("/")), { mode: 0o700, owner: "root:root" });
      await runner.writeFile(path, text, SECRET_FILE);
      written.push(path);
    };
    for (const [i, f] of a.files.entries()) await write(f.kept, fresh.contents[i]);
    // As if the old qdrant were stopped already: this record is for a host whose mark was lost.
    const record: QdrantAdoption = { ...a, stage: "switch" };
    await write(`${a.copy}/adopt.json`, `${JSON.stringify(record, null, 2)}\n`);
    await flush(runner, [...written, a.copy, cfg.backup.directory]);
  } catch (e) {
    await runner.remove(a.copy).catch(() => {});
    throw e;
  }
}

async function stopOld(ctx: InstallContext, a: QdrantAdoption): Promise<void> {
  const { runner } = ctx;
  const old = await props(runner, a.unit);
  const { stage, loaded, undoing } = a;
  // It may have taken writes since the load: started by hand, or by a way back, which marks that.
  if (!isDown(old.ActiveState)) a.loaded = false;
  a.stage = "switch";
  a.undoing = false;
  try {
    await markQdrantAdoption(runner, a);
  } catch (e) {
    Object.assign(a, { stage, loaded, undoing }); // nothing was stopped
    throw e;
  }
  await clearTransients(runner);
  // One that an earlier run started: its data goes aside when the old one's is loaded again.
  if (!a.loaded) await stopOwn(runner);
  if (!isDown(old.ActiveState)) {
    await runChecked(runner, "systemctl", ["stop", a.unit], { timeoutMs: stopLimit(a) });
  }
  if (a.enabled) await runChecked(runner, "systemctl", ["disable", a.unit]);
  const ss = await runChecked(runner, "ss", ["-Htlnp"]);
  if (!a.loaded && parseSsProcesses(ss.stdout).some((l) => l.port === a.httpPort)) {
    throw new Error(`${a.unit} is stopped, but something still listens on port ${a.httpPort}`);
  }
}

/** Stops what a run that was cut off may have left: the transient units and their files. */
async function clearTransients(runner: Runner): Promise<void> {
  for (const unit of [SOURCE_UNIT, RESTORE_UNIT, ...OLD_UNITS]) await stopTransient(runner, unit);
  for (const path of [PORTS_ENV, LOAD_COPY, ...OLD_FILES]) {
    if (await runner.exists(path)) await runner.remove(path);
  }
}

/** Stops n8c's own qdrant, when its unit file is there. */
async function stopOwn(runner: Runner): Promise<void> {
  if (!(await runner.exists(QDRANT_UNIT_PATH))) return;
  // A run that died before its daemon-reload left systemd without the unit.
  await runner.run("systemctl", ["daemon-reload"]);
  await runChecked(runner, "systemctl", ["stop", QDRANT_UNIT]);
  await runChecked(runner, "systemctl", ["disable", QDRANT_UNIT]);
}

/**
 * Gives `run` two ports of 127.0.0.1 that no client knows, and a function that puts them into the arguments
 * of a loader: as the last settings file, so that it wins over the unit's own.
 */
async function onPrivatePorts<T>(
  ctx: InstallContext,
  a: QdrantAdoption,
  run: (httpPort: number, withPorts: (args: string[]) => string[]) => Promise<T>,
): Promise<T> {
  const { runner } = ctx;
  const ss = await runChecked(runner, "ss", ["-Htlnp"]);
  const used = new Set([a.httpPort, a.grpcPort, ...parseSsProcesses(ss.stdout).map((l) => l.port)]);
  let port = 16333;
  while (used.has(port) || used.has(port + 1)) port++;
  await runner.writeFile(
    PORTS_ENV,
    "QDRANT__SERVICE__HOST=127.0.0.1\n" +
      `QDRANT__SERVICE__HTTP_PORT=${port}\nQDRANT__SERVICE__GRPC_PORT=${port + 1}\n`,
    SECRET_FILE,
  );
  try {
    return await run(port, (args) => {
      const program = args.findIndex((x) => !x.startsWith("--property="));
      return [
        ...args.slice(0, program),
        // As in n8c's own unit: systemd's default is too low for many collections.
        "--property=LimitNOFILE=65535",
        `--property=EnvironmentFile=${PORTS_ENV}`,
        ...args.slice(program),
      ];
    });
  } finally {
    await runner.remove(PORTS_ENV).catch(() => {});
  }
}

/** Runs the old qdrant once more, as its unit does but on private ports, and takes a full snapshot. */
async function snapshotOld(ctx: InstallContext, a: QdrantAdoption, file: string): Promise<string[]> {
  const { runner } = ctx;
  const loader = await readUnit(runner, a.unit, "taken over");
  if ("problem" in loader) throw new Error(loader.problem);
  return await onPrivatePorts(ctx, a, async (httpPort, withPorts) => {
    const old: QdrantTarget = {
      ...ownQdrant(httpPort),
      label: `qdrant (${a.unit})`,
      unit: SOURCE_UNIT,
      storage: a.storage,
      snapshots: a.snapshots,
      foreign: true,
      wrongSnapshots: "adopt does not know where this qdrant keeps its snapshots",
      key: (r) => a.hadKey ? readSecret(r, QDRANT_KEY_PATH) : Promise.resolve(null),
    };
    try {
      await runChecked(runner, "systemd-run", [`--unit=${SOURCE_UNIT}`, ...withPorts(loader.args)]);
      await untilReady(runner, old, SOURCE_UNIT);
      const { collections } = await takeSnapshot(runner, old, file);
      await flush(runner, [file, a.copy]);
      return collections;
    } finally {
      await stopTransient(runner, SOURCE_UNIT);
    }
  });
}

/** Waits until qdrant is ready; one that has ended, or ends again and again, is not waited for. */
async function untilReady(runner: Runner, q: QdrantTarget, unit: string): Promise<void> {
  let crashed = false;
  const ready = await waitReady(async () => {
    if ((await qdrantReadyz(runner, q)).status === 200) return true;
    crashed = await crashes(runner, unit);
    return crashed;
  }, START);
  if (crashed) throw new Error(`${unit} failed; see \`journalctl -u ${unit}\``);
  if (!ready) {
    throw new Error(
      `qdrant is not ready ${START.timeoutMs / 1000} s after the start of ${unit}; see \`journalctl -u ${unit}\``,
    );
  }
}

/** With `Restart=on-failure` and a pause, systemd starts a broken program for ever, and it is never `failed`. */
async function crashes(runner: Runner, unit: string): Promise<boolean> {
  if (await hasFailed(runner, unit)) return true;
  const { stdout } = await runner.run("systemctl", ["show", unit, "--property=NRestarts"]);
  return Number(parseProperties(stdout).NRestarts) >= 3;
}

async function load(ctx: InstallContext, a: QdrantAdoption, file: string): Promise<void> {
  const { runner } = ctx;
  if (a.loaded) return;
  if ((await runner.listDir(QDRANT_STORAGE)).length > 0) {
    // Half a load that a kill cut off is no data. Anything else may be the only copy of what clients
    // stored in n8c's qdrant before a way back.
    if (a.loading) await runner.remove(QDRANT_STORAGE);
    else await runner.rename(QDRANT_STORAGE, await freeAside(runner, stampOf(ctx.now())));
  }
  a.loading = true;
  await markQdrantAdoption(runner, a);
  await apply(ctx, named(qdrantInstallSteps(ctx), "qdrant folders", "qdrant config"));
  await onPrivatePorts(ctx, a, async (httpPort, withPorts) => {
    const own = ownQdrant(httpPort);
    const loader = async (r: Runner) => {
      const { owner, args } = await own.loader(r);
      return { owner, args: withPorts(args) };
    };
    await loadSnapshot(runner, { ...own, loader }, file, a.collections, LOAD_COPY, MOVE);
  });
  // The mark is about to say that the data is whole, which must hold after a power cut too.
  await runChecked(runner, "sync", ["-f", QDRANT_STORAGE], { timeoutMs: LONG_TIMEOUT_MS });
  a.loading = false;
  a.loaded = true;
  await markQdrantAdoption(runner, a);
}

async function freeAside(runner: Runner, stamp: string): Promise<string> {
  let n = 1;
  const path = () => `${ASIDE}${stamp}${n === 1 ? "" : `-${n}`}`;
  while (await runner.exists(path())) n++;
  return path();
}

async function finish(ctx: InstallContext, a: QdrantAdoption): Promise<void> {
  const { runner, state } = ctx;
  const { ActiveState } = await props(runner, a.unit);
  if (!isDown(ActiveState)) throw new Error(`the old ${a.unit} runs again`);
  // A client may have made a new collection by now; none may be missing.
  const have = await collectionsOf(runner, ownQdrant(a.httpPort));
  const lost = a.collections.filter((c) => !have.includes(c));
  if (lost.length > 0) throw new Error(`n8c ctl's qdrant lacks ${lost.join(", ")}`);
  a.finishedAt = ctx.now().toISOString();
  await runner.writeFile(`${a.copy}/adopt.json`, `${JSON.stringify(a, null, 2)}\n`, SECRET_FILE).catch(() => {});
  // The record first: a kill between the two leaves a mark, and the next run comes to the same end.
  await state.finishQdrantAdoption(a, ctx.now());
  await clearQdrantAdoptionMark(runner);
}

// ------------------------------------------------------------------ the way back

const MARK_UNDO = "mark the way back as unfinished";

/**
 * The way back, for `--undo` and for a run that failed. Each action asks what is there first, so it may
 * start from any point of a run, and run again after a kill.
 */
function backActions(ctx: InstallContext, a: QdrantAdoption, notDone: NotDone, listenMs: number): BackAction[] {
  const { runner, state } = ctx;
  const mark: BackAction = {
    name: MARK_UNDO,
    // Without it a finished adoption that is half undone would look finished. In any other case the
    // older mark leads back here too.
    needed: a.finishedAt !== undefined,
    async run() {
      const there = await unfinishedQdrantAdoption(runner) !== null;
      a.undoing = true;
      try {
        await markQdrantAdoption(runner, a);
      } catch (e) {
        if (there) return;
        await clearQdrantAdoptionMark(runner).catch(() => {});
        throw e;
      }
    },
  };
  const records: BackAction = {
    name: "clear away the unit file of n8c ctl's qdrant and the record of the adoption",
    async run() {
      if (notDone.count > 0) return; // the mark leads a second --undo here
      await state.undoQdrantAdoption(ctx.now());
      if (await runner.exists(QDRANT_UNIT_PATH)) {
        await runner.remove(QDRANT_UNIT_PATH);
        await runChecked(runner, "systemctl", ["daemon-reload"]);
      }
      await settle(runner, "qdrant-restart");
      await clearQdrantAdoptionMark(runner);
    },
  };
  // The old qdrant was never touched.
  if (a.stage === "prepare") return [mark, records];
  return [
    mark,
    {
      name: `stop and disable n8c ctl's ${QDRANT_UNIT}`,
      needed: true,
      holds: true,
      down: "qdrant",
      async run() {
        await clearTransients(runner);
        await stopOwn(runner);
      },
    },
    ...(a.enabled
      ? [{
        name: `enable the old ${a.unit}`,
        run: async () => void await runChecked(runner, "systemctl", ["enable", a.unit]),
      }]
      : []),
    {
      name: `start the old ${a.unit} and wait until qdrant listens on port ${a.httpPort}`,
      needed: true,
      async run() {
        // From here on the old one has the newest data. Best effort, as the disk may be full.
        if (a.loaded) {
          a.loaded = false;
          await markQdrantAdoption(runner, a).catch(() => {});
        }
        await startOld(runner, a, listenMs);
      },
    },
    ...(a.loading
      ? [{
        name: `remove the half-loaded data in ${QDRANT_STORAGE}`,
        run: () => runner.remove(QDRANT_STORAGE),
      }]
      : []),
    records,
  ];
}

async function startOld(runner: Runner, a: QdrantAdoption, timeoutMs: number): Promise<void> {
  await forgetFailures(runner, a.unit);
  await runChecked(runner, "systemctl", ["start", a.unit], { timeoutMs: startLimit(a) });
  let failed = false;
  const up = await waitReady(async () => {
    // No answer is no failure: it is asked again.
    if (await unitListens(runner, a.unit, a.httpPort).catch(() => false)) return true;
    failed = await crashes(runner, a.unit);
    return failed;
  }, { timeoutMs, intervalMs: 1000 });
  if (failed) throw new Error(`${a.unit} failed; see \`journalctl -u ${a.unit}\``);
  if (!up) {
    throw new Error(
      `qdrant does not listen on port ${a.httpPort} ${timeoutMs / 1000} s after the start; see ` +
        `\`journalctl -u ${a.unit}\``,
    );
  }
}

/** The port in the config that n8c's qdrant starts with: `install` may have changed it since the take-over. */
async function ownPort(runner: Runner, a: QdrantAdoption): Promise<number> {
  const text = await runner.readFile(QDRANT_CONFIG_PATH).catch(() => "");
  return Number(/^ +http_port: (\d+)$/m.exec(text)?.[1] ?? a.httpPort);
}

/**
 * To n8c's qdrant, from any point of the `--undo` of a finished adoption: its storage holds what clients
 * stored since the take-over, so nothing is loaded.
 */
function ownActions(ctx: InstallContext, a: QdrantAdoption): BackAction[] {
  const { runner, state } = ctx;
  return [
    {
      name: `stop and disable the old ${a.unit}`,
      needed: true,
      holds: true,
      down: "qdrant",
      async run() {
        if (!isDown((await propsOnTheWay(runner, a.unit)).ActiveState)) {
          await runChecked(runner, "systemctl", ["stop", a.unit], { timeoutMs: stopLimit(a) });
        }
        if (await runner.exists(a.files[0].path)) await runChecked(runner, "systemctl", ["disable", a.unit]);
        // A start that did not work may have left the unit as failed: it is to rest as before.
        await forgetFailures(runner, a.unit);
      },
    },
    {
      name: `start n8c ctl's ${QDRANT_UNIT} and wait until it is ready`,
      needed: true,
      async run() {
        await forgetFailures(runner, QDRANT_UNIT);
        // Its unit file is gone when the undo had come to its end; the config may lack the block by now.
        const all = qdrantInstallSteps(ctx, { readyTimeoutMs: START.timeoutMs });
        await apply(ctx, named(all, "qdrant unit"));
        await runChecked(runner, "systemctl", ["enable", "--now", QDRANT_UNIT]);
        await untilReady(runner, ownQdrant(await ownPort(runner, a)), QDRANT_UNIT);
      },
    },
    {
      name: "record the adoption in the state file, and clear the mark of the unfinished undo",
      needed: true,
      async run() {
        await state.finishQdrantAdoption({ ...a, undoing: false }, ctx.now());
        await clearQdrantAdoptionMark(runner);
      },
    },
  ];
}

/**
 * What a way back ended with: the old qdrant; the old one, but something is left to do; n8c's as before;
 * neither; or it never began.
 */
type Outcome = "old" | "old, not done" | "own" | "none" | "untouched";

async function goBack(plain: InstallContext, a: QdrantAdoption, opts: AdoptOptions): Promise<Outcome> {
  const ctx = limited(plain);
  const { log } = ctx;
  const notDone = new NotDone(ctx);
  try {
    await runNeeded(ctx, backActions(ctx, a, notDone, opts.listenTimeoutMs ?? START.timeoutMs), notDone, opts.watch);
    return notDone.count > 0 ? "old, not done" : "old";
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    if (e.action === MARK_UNDO) {
      log.error(`the undo could not be recorded in ${QDRANT_ADOPT_MARK}, so it does not begin: ${e.detail}`);
      return "untouched";
    }
    log.error(`putting the old qdrant back failed at "${e.action}": ${e.detail}`);
  }
  if (a.finishedAt) {
    log.info("putting n8c ctl's qdrant back");
    if (await toOwn(ctx, a)) return "own";
    return "none";
  }
  log.error(`qdrant may be down; to put the old one back ${BY_HAND}`);
  for (
    const l of [
      `systemctl stop ${[SOURCE_UNIT, RESTORE_UNIT, ...OLD_UNITS].map((u) => `'${u}*'`).join(" ")}`,
      `systemctl disable --now ${QDRANT_UNIT}`,
      `systemctl reset-failed ${a.unit}`,
      `systemctl ${a.enabled ? "enable --now" : "start"} ${a.unit}`,
    ]
  ) log.error(`  ${l}`);
  log.error(`then run \`${UNDO}\`, also when qdrant runs again: it goes on from here and clears the record`);
  return "none";
}

/** Runs `ownActions`; when they fail, prints how to start n8c's qdrant by hand. */
async function toOwn(ctx: InstallContext, a: QdrantAdoption, opts?: AdoptOptions): Promise<boolean> {
  const { log } = ctx;
  try {
    await runNeeded(ctx, ownActions(ctx, a), new NotDone(ctx), opts?.watch);
    return true;
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    log.error(`that failed at "${e.action}": ${e.detail}`);
  }
  log.error(`qdrant may be down; to start n8c ctl's again ${BY_HAND}`);
  for (
    const l of [
      `systemctl disable --now ${a.unit}`,
      `systemctl reset-failed ${QDRANT_UNIT}`,
      `systemctl enable --now ${QDRANT_UNIT}`,
    ]
  ) log.error(`  ${l}`);
  log.error(`then run \`${ADOPT}\` to stay with n8c ctl's qdrant, or \`${UNDO}\` to go back to the old one`);
  return false;
}

/** What n8c's qdrant had stored before way backs, set aside by later adoptions. */
async function asides(runner: Runner): Promise<string[]> {
  return (await runner.listDir(QDRANT_HOME)).map((n) => `${QDRANT_HOME}/${n}`).filter((p) => p.startsWith(ASIDE)).sort();
}

const ONLY_COPY = "what clients stored in n8c ctl's qdrant before a way back, maybe the only copy";

/** What stays on the host after a way back, and how to remove each by hand. */
async function leftLines(ctx: InstallContext, a: QdrantAdoption): Promise<string[]> {
  const { runner } = ctx;
  // Named when that cannot be seen: a line too many does less harm than a missing one.
  const there = (path: string) => runner.exists(path).catch(() => true);
  const line = async (what: string, path: string) => await there(path) ? [`  ${what}: rm -rf ${path}`] : [];
  const data = await there(QDRANT_STORAGE);
  return [
    ...(data && a.served
      ? [`what qdrant stored since the take-over is not in the old one; it is in ${QDRANT_STORAGE}`]
      : []),
    "left as they are; once you are sure that you do not need them, remove each by hand:",
    ...(await asides(runner).catch(() => [])).map((p) => `  ${ONLY_COPY}: rm -rf ${p}`),
    ...await line(
      a.served ? "the data of n8c ctl's qdrant, with what it stored" : "the folders of n8c ctl's qdrant",
      QDRANT_HOME,
    ),
    ...await line("its config and API key", QDRANT_CONFIG_DIR),
    ...await line("its program", QDRANT_BIN),
    ...await line("its web UI", QDRANT_WEB_UI_ROOT),
    ...await line("the safety copy", a.copy),
    "until the next adopt, take the qdrant block out of the config: install refuses it, and backups fail " +
    "with it. To have the old qdrant in the backups, put this under backup:",
    "  qdrant:",
    `    unit: ${a.unit}`,
    `    httpPort: ${a.httpPort}`,
    `    storagePath: ${a.storage}`,
    `    snapshotsPath: ${a.snapshots}`,
    ...(a.hadKey ? [`  and its API key into ${OPERATOR_SECRETS_PATH} as qdrantApiKey`] : []),
  ];
}

// ------------------------------------------------------------------ the commands

function planLines(ctx: InstallContext, a: QdrantAdoption, fresh: Fresh | null): string[] {
  const { version } = qdrantOf(ctx.cfg);
  if (!fresh) {
    return [
      `goes on with the adopt of qdrant that began at ${a.startedAt}: ${a.unit} was to be stopped`,
      `safety copy: ${a.copy}, kept from the first run`,
    ];
  }
  const { collections: c } = a;
  return [
    `found qdrant ${a.version}, run by the systemd unit ${a.unit}, on port ${a.httpPort} (HTTP) and ${a.grpcPort} (gRPC)`,
    `found its data in ${a.storage} (${mb(fresh.sizeKb)}): ${
      c.length === 0 ? "no collection" : `the collection${c.length > 1 ? "s" : ""} ${c.join(", ")}`
    }`,
    `n8c ctl's qdrant ${version} runs from ${QDRANT_UNIT} as the user qdrant, on the same ports of 127.0.0.1, ` +
    `with its data in ${QDRANT_STORAGE}`,
    fresh.key !== null
      ? `API key: the one that its clients use now is carried into ${QDRANT_KEY_PATH}`
      : "WARN qdrant has no API key now, and n8c ctl's always has one: every client must send it from then on; " +
        (fresh.chosenKey !== null
          ? `it is qdrantApiKey of ${OPERATOR_SECRETS_PATH}`
          : `adopt makes a new one in ${QDRANT_KEY_PATH}. To give it to the clients beforehand, choose one, put ` +
            `it into ${OPERATOR_SECRETS_PATH} as qdrantApiKey, and stop here: a qdrant without a key does not ` +
            "mind a client that sends one"),
    `qdrant is down from the stop of ${a.unit} until n8c ctl's has loaded the data: a snapshot of ${
      mb(fresh.sizeKb)
    } and its load`,
    `settings that qdrant has now and loses: ${fresh.lost.join(", ") || "none"}`,
    `left as they are: ${a.storage}, the unit file of ${a.unit} (disabled), ${a.needs[0]}`,
  ];
}

async function closingLines(ctx: InstallContext, a: QdrantAdoption): Promise<string[]> {
  const configs = a.needs.slice(1, -1);
  return [
    `adopt complete: qdrant ${qdrantOf(ctx.cfg).version} runs from n8c ctl's ${QDRANT_UNIT}, with the data of ${a.unit}`,
    `safety copy: ${a.copy} (n8c never deletes it; it holds the old unit file and the snapshot, a full copy ` +
    "of the data)",
    "no longer used; remove them once you are sure, after which there is no way back: " + [
      `the old unit file ${a.files[0].path}`,
      `the old program ${a.needs[0]}`,
      ...configs.map((p) => `${p} (it may hold qdrant's API key)`),
      `the old data in ${a.storage}`,
    ].join(", "),
    ...(await asides(ctx.runner)).map((p) =>
      `kept from an earlier take-over that was undone: ${p}, ${ONLY_COPY}; look into it before you remove it`
    ),
    `to go back to the old qdrant: ${UNDO}`,
    "next: sudo n8c ctl backup, then sudo n8c ctl status",
  ];
}

/** Whether the adoption of the mark had finished: a kill can leave the mark right after the state file. */
async function hadFinished(ctx: InstallContext, a: QdrantAdoption): Promise<QdrantAdoption> {
  const done = await ctx.state.qdrantAdoption();
  return done?.startedAt === a.startedAt ? { ...a, finishedAt: done.finishedAt } : a;
}

/** The unfinished adoption of a qdrant, `"unreadable"`, or null. */
export async function qdrantMarkOf(ctx: InstallContext): Promise<QdrantAdoption | "unreadable" | null> {
  const mark = await unfinishedQdrantAdoption(ctx.runner);
  return mark === null || mark === "unreadable" ? mark : await hadFinished(ctx, mark);
}

export async function refuseUnreadable(ctx: InstallContext, what: string): Promise<number> {
  for (const l of await unreadableQdrantAdoptionLines(ctx.runner, ctx.cfg.backup.directory)) ctx.log.error(l);
  ctx.log.error(`${what} stopped before changing anything`);
  return 1;
}

/**
 * Takes over the qdrant `hand`, or goes on with `mark`. Exit 0 done or planned; 1 refused or failed.
 */
export async function runQdrantAdopt(
  ctx: InstallContext,
  hand: HandQdrant | null,
  mark: QdrantAdoption | null,
  opts: AdoptOptions,
): Promise<number> {
  const { runner, cfg, log } = ctx;
  if (mark?.finishedAt) return await stay(ctx, mark, opts);
  let plan: QdrantPlan;
  if (mark?.stage === "switch") {
    const problems = await qdrantResumeProblems(ctx, mark);
    plan = problems.length > 0 ? { problems } : { problems, adoption: mark };
  } else if (hand === null) {
    plan = {
      problems: [
        "an adopt of qdrant has begun, but no qdrant runs here, or the config has no qdrant block any more; " +
        `start it, or put the block back, and run adopt again, or run \`${UNDO}\``,
      ],
    };
  } else plan = await qdrantPreflight(ctx, hand, mark, { alone: true });
  const a = plan.adoption;
  if (!a) {
    for (const p of plan.problems) log.error(`preflight: ${p}`);
    log.error("adopt stopped before changing anything");
    return 1;
  }
  log.info("preflight passed");
  for (const l of planLines(ctx, a, plan.fresh ?? null)) log.info(l);
  const actions = takeActions(ctx, a, plan.fresh ?? null, mark !== null);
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
    if (a.stage === "prepare" && await unfinishedQdrantAdoption(runner) === null) {
      log.info("nothing that qdrant uses was changed; the old qdrant runs as before");
      if (await runner.exists(a.copy)) await runner.remove(a.copy);
      return 1;
    }
    log.info(
      a.stage === "switch" ? "putting the old qdrant back" : "the old qdrant still runs; clearing what adopt recorded",
    );
    delete a.finishedAt;
    // No watch: a signal that stopped the run must not stop the way back too.
    const end = await goBack(ctx, a, { ...opts, watch: undefined });
    if (end !== "none") {
      log.info(a.stage === "switch" ? `the old qdrant runs again from ${a.unit}` : "the old qdrant runs as before");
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
  for (const l of await closingLines(ctx, a)) log.info(l);
  if (code !== 0) log.error("qdrant is taken over, but the status report has failures");
  return code;
}

/** `adopt` over the unfinished `--undo` of a finished adoption: n8c's qdrant runs again, nothing else. */
async function stay(plain: InstallContext, a: QdrantAdoption, opts: AdoptOptions): Promise<number> {
  const ctx = limited(plain);
  const { runner, log } = ctx;
  const problems: string[] = [];
  for (const path of [QDRANT_BIN, QDRANT_KEY_PATH, QDRANT_STORAGE]) {
    if (!(await runner.exists(path))) problems.push(`${path} is missing, which n8c ctl's qdrant needs`);
  }
  if (!ctx.cfg.qdrant && !(await runner.exists(QDRANT_UNIT_PATH))) {
    problems.push("the config has no qdrant block, and n8c ctl's unit file is gone; put the block back");
  }
  if (problems.length > 0) {
    for (const p of problems) log.error(`preflight: ${p}`);
    log.error(`to go back to the old qdrant instead: ${UNDO}`);
    log.error("adopt stopped before changing anything");
    return 1;
  }
  log.info(
    `the adoption of qdrant of ${a.startedAt} had finished${a.undoing ? ", and its undo has not" : ""}: this ` +
      `run stays with n8c ctl's qdrant and leaves ${QDRANT_STORAGE} as it is; what the old one stored since ` +
      "the undo began stays there",
  );
  if (opts.dryRun) {
    await runActions(ownActions(ctx, a), { dryRun: true, log });
    log.info("dry run: nothing changed");
    return 0;
  }
  if (!(await toOwn(ctx, a, opts))) return 1;
  log.info(`qdrant runs from n8c ctl's ${QDRANT_UNIT}, and the adoption stands`);
  log.info(`to go back to the old qdrant: ${UNDO}`);
  return 0;
}

/** Whether the operator removed the old qdrant for good, as the closing lines allow: its unit and its data. */
export async function oldQdrantGone(runner: Runner, a: QdrantAdoption): Promise<boolean> {
  return !(await runner.exists(a.files[0].path)) && !(await runner.exists(a.storage));
}

/** `n8c ctl adopt --undo` for the adoption of a qdrant, finished or not. */
export async function runQdrantUndo(ctx: InstallContext, a: QdrantAdoption, opts: AdoptOptions): Promise<number> {
  const { runner, log } = ctx;
  const stopped = (lines: string[]) => {
    for (const l of lines) log.error(l);
    log.error("adopt --undo stopped before changing anything");
    return 1;
  };
  const problems = a.stage === "prepare" ? [] : await missing(runner, a);
  if (problems.length > 0) {
    return stopped([
      ...problems.map((p) => `preflight: ${p}`),
      ...(a.finishedAt && await ctx.state.adoption()
        ? [
          "qdrant's take-over was the last one, so it goes back first; to go back to the old n8n alone, remove " +
          `the old qdrant's unit file ${a.files[0].path} and its data in ${a.storage} too, and qdrant stays with ` +
          "n8c ctl for good",
        ]
        : []),
    ]);
  }
  log.info(
    `goes back from the adoption of qdrant of ${a.startedAt} to the old qdrant in ${a.unit}` +
      (a.finishedAt ? "" : ", which had not finished"),
  );
  if (a.served) {
    log.info(
      `what qdrant stored since the take-over does not come along: it stays in ${QDRANT_STORAGE}, and the old ` +
        "qdrant has its data of that day",
    );
  }
  if (opts.dryRun) {
    await runActions(backActions(ctx, a, new NotDone(ctx), 0), { dryRun: true, log });
    log.info("dry run: nothing changed");
    return 0;
  }
  const end = await goBack(ctx, a, opts);
  if (end === "none") return 1;
  if (end === "untouched") return stopped([`qdrant runs from n8c ctl's ${QDRANT_UNIT} as before`]);
  if (end === "own") {
    log.error(`adopt --undo failed; qdrant runs from n8c ctl's ${QDRANT_UNIT} as before, and nothing was lost`);
    log.info(`fix what kept the old ${a.unit} from running, then run \`${UNDO}\` again`);
    return 1;
  }
  log.info(
    a.stage === "switch"
      ? `adopt undone: the old qdrant runs again from ${a.unit}`
      : "adopt undone: it had not stopped the old qdrant",
  );
  for (const l of await leftLines(limited(ctx), a)) log.info(l);
  if (end !== "old") {
    log.error(`the lines "not done" above say what is left; once their cause is fixed, run \`${UNDO}\` again`);
    return 1;
  }
  if (await ctx.state.adoption().then((x) => x !== null, (e) => (log.error(message(e)), false))) {
    log.info(`n8n stays with n8c ctl; to go back to the old n8n too, run \`${UNDO}\` again`);
  }
  return 0;
}
