import type { Logger } from "./log.ts";
import { type Pace, timed } from "./progress.ts";

/**
 * One thing a backup or restore does. Unlike a Step it is never "already done": a backup
 * writes a new folder each time. `undo` holds shell lines an operator can run to put the
 * change back by hand; they never hold a secret, and running them a second time does no harm.
 */
export interface Action {
  name: string;
  run(): Promise<void>;
  undo?: string[];
  /**
   * More undo lines, after `undo`, for a run that was killed: what the action's own clean-up, or a
   * later action, would have seen to. Only the record of an unfinished run has them.
   */
  undoIfKilled?: string[];
  /**
   * What a `run` that throws may leave changed: true from the start for an action that never puts
   * its change back (a service start), or set by a `run` whose own clean-up failed. The action's
   * `undo` then belongs to the report, although the action did not finish.
   */
  leftChanged?: boolean;
  /**
   * From this action on no signal stops the run: between it and the end the host is without the thing
   * the run replaces, so only the end or a failure is a good place to stop.
   */
  holds?: boolean;
  /** With `holds`: what is down meanwhile, for the line that answers a signal. Default n8n. */
  down?: string;
}

/**
 * The undo lines of a folder that was renamed to `aside`: remove what stands at `path`, and rename
 * the kept copy back. Both act only while the kept copy is there, so a second round leaves alone
 * what the first one put back.
 */
export function putBackLines(path: string, aside: string): string[] {
  const kept = `[ ! -e ${aside} ] ||`;
  return [`${kept} rm -rf ${path}`, `${kept} mv -T ${aside} ${path}`];
}

/**
 * A run stopped at `action`; `done` lists the actions that finished, `cause` what it threw, `partly`
 * the action itself when it ran and left its change in place.
 */
export class ActionError extends Error {
  readonly action: string;
  readonly detail: string;
  readonly done: Action[];
  readonly partly?: Action;
  constructor(action: string, detail: string, done: Action[], cause?: unknown, partly?: Action) {
    super(`${action}: ${detail}`, cause === undefined ? undefined : { cause });
    this.action = action;
    this.detail = detail;
    this.done = done;
    this.partly = partly;
    this.name = "ActionError";
  }
}

/** Lets a signal stop a run between two actions (see `src/core/interrupt.ts`). */
export interface ActionWatch {
  /** Called right before each action runs. */
  starting(name: string): void;
  /** The name of the signal that asked the run to stop, or null. */
  stopRequested(): string | null;
  /** Called when an action that `holds` begins: a signal no longer stops the run. */
  hold?(what?: string): void;
  /** The host is whole again after a `hold`, and another run follows: a signal may stop that one. */
  release?(): void;
}

/**
 * Runs the actions in order and logs `run   <name>` before each; stops at the first failure
 * with an ActionError that lists the actions that finished. When `watch` says a signal asked
 * to stop, the run stops before the next action with an ActionError for that action. A dry
 * run logs `would <name>` for each and runs none. An action that takes long says so while it runs,
 * and how long it took (`timed`).
 */
export async function runActions(
  actions: Action[],
  opts: { dryRun: boolean; log: Logger; watch?: ActionWatch; pace?: Pace },
): Promise<void> {
  const done: Action[] = [];
  let held = false;
  for (const a of actions) {
    if (opts.dryRun) {
      opts.log.info(`would ${a.name}`);
      continue;
    }
    const signal = held ? null : opts.watch?.stopRequested() ?? null;
    if (signal !== null) {
      throw new ActionError(a.name, `stopped by ${signal} before this action`, done);
    }
    opts.watch?.starting(a.name);
    if (a.holds && !held) {
      held = true;
      opts.watch?.hold?.(a.down);
    }
    opts.log.info(`run   ${a.name}`);
    try {
      await timed(opts.log, a.name, () => a.run(), opts.pace);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      throw new ActionError(a.name, detail, done, e, a.leftChanged ? a : undefined);
    }
    done.push(a);
  }
}
