import type { Logger } from "./log.ts";

/** When a long piece of work says that it still runs, and when it says how long it took. */
export interface Pace {
  /** A line every so often while the work runs. */
  everyMs: number;
  /** A line at the end when the work took at least this long. */
  tookMs: number;
  now(): number;
  /** Calls `tick` every `ms` until the function it returns is called. */
  every(tick: () => void, ms: number): () => void;
}

export const DEFAULT_PACE: Pace = {
  everyMs: 30_000,
  tookMs: 10_000,
  now: () => Date.now(),
  every(tick, ms) {
    const timer = setInterval(tick, ms);
    // The timer alone must not keep the process alive.
    timer.unref();
    return () => clearInterval(timer);
  },
};

/** 42s, 3m 5s, 1h 2m. */
export function span(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/**
 * Runs `work`, named `name` in the log. While it runs, a line every `pace.everyMs` says that it still
 * does and for how long; at its end, also a failed one, a line says how long it took, unless it was
 * quick. So a run log shows where the time went, and a silent screen never means a hung run.
 */
export async function timed<T>(
  log: Logger,
  name: string,
  work: () => Promise<T>,
  pace: Pace = DEFAULT_PACE,
): Promise<T> {
  const start = pace.now();
  const stop = pace.every(() => log.info(`      still running after ${span(pace.now() - start)}: ${name}`), pace.everyMs);
  try {
    return await work();
  } finally {
    stop();
    const ms = pace.now() - start;
    if (ms >= pace.tookMs) log.info(`      took ${span(ms)}: ${name}`);
  }
}
