import type { Runner, RunOptions, RunResult } from "./runner.ts";

/** The last `n` non-empty lines of program output, joined into one line. */
export function lastLines(text: string, n = 5): string {
  return text.split("\n").map((l) => l.trim()).filter((l) => l !== "").slice(-n).join(" | ");
}

/**
 * One-line description of a failed run: the command line, the exit code and the
 * end of stderr (or stdout when stderr is empty). Safe to log, because secrets
 * never appear in command arguments.
 */
export function failure(cmd: string, args: string[], res: RunResult, suffix = ""): string {
  const line = [cmd, ...args].join(" ");
  const how = res.timedOut ? "timed out" : `exited ${res.code}`;
  const tail = lastLines(res.stderr) || lastLines(res.stdout);
  return `${line} ${how}${suffix}${tail ? `: ${tail}` : ""}`;
}

/** Run a program; a non-zero exit becomes an Error with `failure()` as its message. */
export async function runChecked(
  runner: Runner,
  cmd: string,
  args: string[],
  opts?: RunOptions,
): Promise<RunResult> {
  const res = await runner.run(cmd, args, opts);
  if (res.code !== 0 || res.timedOut) throw new Error(failure(cmd, args, res));
  return res;
}
