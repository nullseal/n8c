/** What the take-over of n8n (`adopt.ts`) and the one of qdrant (`adopt-qdrant.ts`) share. */
import { type Action, type ActionWatch, runActions } from "../core/action.ts";
import type { InstallContext } from "../core/context.ts";
import { LONG_TIMEOUT_MS } from "../core/disk.ts";
import { runChecked } from "../core/exec.ts";
import { parseSsProcesses, unitOfCgroup } from "../core/host-probe.ts";
import type { Runner } from "../core/runner.ts";
import { runSteps, type Step } from "../core/step.ts";
import { waitReady } from "../core/systemd.ts";
import { parseProperties } from "../modules/system.ts";

export const message = (e: unknown) => e instanceof Error ? e.message : String(e);
export const mb = (kb: number) => `${Math.ceil(kb / 1024)} MB`;

export interface AdoptOptions {
  dryRun: boolean;
  watch?: ActionWatch;
  /** How long a program that the way back starts has to come up. Default 5 minutes. */
  listenTimeoutMs?: number;
}

/** How long a unit may take to stop and to start, as its file says. */
interface Times {
  stopMs?: number;
  startMs?: number;
}

/** What these get. systemd gives a unit 90 s to start or stop unless its file says something else. */
const CALL_TIMEOUT_MS = 3 * 60_000;
const QUICK = /^(systemctl|usermod|ss|ps|psql|pg_isready|getent)$/;

/**
 * The same host, where no program can run for ever: from the stop of the old program on, a signal does not end the
 * run, so a unit that never stops or a statement that waits for a lock would hold it for good. A program
 * that runs into its limit counts as failed.
 */
export function limited(ctx: InstallContext): InstallContext {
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

/** Rejects when systemd gives no answer: that must never pass for "not running" or "not enabled". */
export async function props(runner: Runner, unit: string): Promise<Record<string, string>> {
  return parseProperties(
    (await runChecked(runner, "systemctl", ["show", unit, "--property=ActiveState,UnitFileState"])).stdout,
  );
}

/**
 * The same in the middle of a way back, when n8n or qdrant may be down: one question without an answer must not
 * leave the host without it, so it is asked again for a few seconds.
 */
export async function propsOnTheWay(runner: Runner, unit: string): Promise<Record<string, string>> {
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
export const isDown = (activeState: string | undefined) => activeState === "inactive" || activeState === "failed";

export const isEnabled = (state: string | undefined) => state?.startsWith("enabled") ?? false;

/**
 * The time that the old unit gets to stop and to start. systemd counts its limit for each step of a stop
 * or a start on its own, hence twice; and a start first waits for a stop that has not ended.
 */
export const stopLimit = (a: Times) => 2 * (a.stopMs ?? 90_000) + 60_000;
export const startLimit = (a: Times) => stopLimit(a) + 2 * (a.startMs ?? 90_000);

/**
 * Before every start: systemd refuses one of a unit that restarted itself too often a moment ago, and the
 * old unit may share its name with ctl's. A unit that is not loaded has nothing to reset, which is an error.
 */
export const forgetFailures = async (runner: Runner, unit: string) =>
  void await runner.run("systemctl", ["reset-failed", unit]);

/**
 * Whether a process of `unit` listens on `port`. Another program may hold the same port on
 * another address, such as a proxy on the public one.
 */
export async function unitListens(runner: Runner, unit: string, port: number): Promise<boolean> {
  const ss = await runChecked(runner, "ss", ["-Htlnp"]);
  for (const l of parseSsProcesses(ss.stdout)) {
    if (l.port === port && await ofUnit(runner, l.pids, unit)) return true;
  }
  return false;
}

/** The pids of a listener that belong to `unit`. */
export const ofUnit = async (runner: Runner, pids: number[], unit: string) => {
  for (const pid of pids) {
    const cgroup = await runner.readFile(`/proc/${pid}/cgroup`).catch(() => "");
    if (unitOfCgroup(cgroup).unit === unit) return true;
  }
  return false;
};

/** Runs install's own steps, with their normal lines. */
export async function apply(ctx: InstallContext, steps: Step[]): Promise<{ applied: number; done: number }> {
  const reports = await runSteps(steps, { dryRun: false, log: ctx.log });
  const applied = reports.filter((r) => r.outcome === "applied").length;
  return { applied, done: reports.length - applied };
}

export const named = (steps: Step[], ...names: string[]) => steps.filter((s) => names.includes(s.name));

export interface BackAction extends Action {
  /** The old program cannot run without it. A failure of any other is reported, and the rest goes on. */
  needed?: boolean;
}

/** Counts and prints what a way back could not do although the old program can run without it. */
export class NotDone {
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

export const BY_HAND = "by hand, run as root, in this order; none does harm when it is done already, but it can " +
  "then print an error, which is expected:";

/** Runs the actions of a way back or to ctl's own unit: only one that is needed stops the rest. */
export async function runNeeded(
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
