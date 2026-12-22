import type { Logger } from "./log.ts";

/**
 * One thing a backup or restore does. Unlike a Step it is never "already done": a backup
 * writes a new folder each time. `undo` holds shell lines an operator can run to put the
 * change back by hand; they never hold a secret.
 */
export interface Action {
  name: string;
  run(): Promise<void>;
  undo?: string[];
}

/** A run stopped at `action`; `done` lists the actions that finished, `cause` what it threw. */
export class ActionError extends Error {
  readonly action: string;
  readonly detail: string;
  readonly done: Action[];
  constructor(action: string, detail: string, done: Action[], cause?: unknown) {
    super(`${action}: ${detail}`, cause === undefined ? undefined : { cause });
    this.action = action;
    this.detail = detail;
    this.done = done;
    this.name = "ActionError";
  }
}

/** Lets a signal stop a run between two actions (see `src/core/interrupt.ts`). */
export interface ActionWatch {
  /** Called right before each action runs. */
  starting(name: string): void;
  /** The name of the signal that asked the run to stop, or null. */
  stopRequested(): string | null;
}

/**
 * Runs the actions in order and logs `run   <name>` before each; stops at the first failure
 * with an ActionError that lists the actions that finished. When `watch` says a signal asked
 * to stop, the run stops before the next action with an ActionError for that action. A dry
 * run logs `would <name>` for each and runs none.
 */
export async function runActions(
  actions: Action[],
  opts: { dryRun: boolean; log: Logger; watch?: ActionWatch },
): Promise<void> {
  const done: Action[] = [];
  for (const a of actions) {
    if (opts.dryRun) {
      opts.log.info(`would ${a.name}`);
      continue;
    }
    const signal = opts.watch?.stopRequested() ?? null;
    if (signal !== null) {
      throw new ActionError(a.name, `stopped by ${signal} before this action`, done);
    }
    opts.watch?.starting(a.name);
    opts.log.info(`run   ${a.name}`);
    try {
      await a.run();
    } catch (e) {
      throw new ActionError(a.name, e instanceof Error ? e.message : String(e), done, e);
    }
    done.push(a);
  }
}
