import type { Logger } from "./log.ts";
import { type Pace, timed } from "./progress.ts";

/** `nameOnly`: all that is wrong is n8c's old name in the comments of a file, which only `install` minds. */
export type CheckResult = { state: "done" } | { state: "needed"; reason: string; nameOnly?: true };

export interface Step {
  name: string;
  /** Is this step already done? Must not change anything. */
  check(): Promise<CheckResult>;
  /** Make the change. */
  apply(): Promise<void>;
}

export interface StepReport {
  name: string;
  outcome: "skipped" | "applied" | "would-apply";
  reason?: string;
}

export class StepError extends Error {
  readonly step: string;
  constructor(step: string, detail: string) {
    super(`${step}: ${detail}`);
    this.step = step;
    this.name = "StepError";
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Runs `check()`; an exception becomes a StepError naming the step. */
async function checkStep(step: Step): Promise<CheckResult> {
  try {
    return await step.check();
  } catch (e) {
    throw new StepError(step.name, message(e));
  }
}

/**
 * Runs steps in order. Stops at the first failure. A step that takes long says so while it runs, and
 * how long it took (`timed`).
 */
export async function runSteps(
  steps: Step[],
  opts: { dryRun: boolean; log: Logger; pace?: Pace },
): Promise<StepReport[]> {
  const reports: StepReport[] = [];
  for (const step of steps) {
    const before = await checkStep(step);
    if (before.state === "done") {
      opts.log.info(`skip  ${step.name}`);
      reports.push({ name: step.name, outcome: "skipped" });
      continue;
    }
    if (opts.dryRun) {
      opts.log.info(`would ${step.name}: ${before.reason}`);
      reports.push({ name: step.name, outcome: "would-apply", reason: before.reason });
      continue;
    }
    opts.log.info(`apply ${step.name}: ${before.reason}`);
    try {
      await timed(opts.log, step.name, () => step.apply(), opts.pace);
    } catch (e) {
      throw new StepError(step.name, message(e));
    }
    const after = await checkStep(step);
    if (after.state === "needed") {
      throw new StepError(step.name, `still needed after apply: ${after.reason}`);
    }
    reports.push({ name: step.name, outcome: "applied", reason: before.reason });
  }
  return reports;
}
