import { test } from "node:test";
import { assertEquals, assertRejects } from "./helpers/assert.ts";
import { ActionError, runActions } from "../../src/ctl/core/action.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import { DEFAULT_PACE, type Pace, span, timed } from "../../src/ctl/core/progress.ts";
import { runSteps } from "../../src/ctl/core/step.ts";

/** A clock that the test moves, and a timer that the test fires. */
function pace(): Pace & { at: number; tick: () => void; stopped: number } {
  const p = {
    everyMs: 30_000,
    tookMs: 10_000,
    at: 0,
    stopped: 0,
    tick: () => {},
    now: () => p.at,
    every(tick: () => void, ms: number) {
      assertEquals(ms, 30_000);
      p.tick = tick;
      return () => void p.stopped++;
    },
  };
  return p;
}

test("span reads as seconds, minutes and hours", () => {
  assertEquals([0, 999, 42_000, 60_000, 185_000, 3_600_000, 3_725_000].map(span), [
    "0s",
    "0s",
    "42s",
    "1m 0s",
    "3m 5s",
    "1h 0m",
    "1h 2m",
  ]);
});

test("quick work says nothing; long work says that it still runs, and how long it took", async () => {
  const log = new MemoryLogger();
  const p = pace();
  assertEquals(await timed(log, "quick", () => Promise.resolve(7), p), 7);
  assertEquals(log.lines, []);
  assertEquals(p.stopped, 1);

  await timed(log, "postgres: db.dump", () => {
    p.at += 30_000;
    p.tick();
    p.at += 30_000;
    p.tick();
    p.at += 12_000;
    return Promise.resolve();
  }, p);
  assertEquals(log.lines, [
    "      still running after 30s: postgres: db.dump",
    "      still running after 1m 0s: postgres: db.dump",
    "      took 1m 12s: postgres: db.dump",
  ]);
});

test("failed work says how long it ran, and its timer stops", async () => {
  const log = new MemoryLogger();
  const p = pace();
  await assertRejects(
    () =>
      timed(log, "npm install", () => {
        p.at += 15_000;
        return Promise.reject(new Error("boom"));
      }, p),
    Error,
    "boom",
  );
  assertEquals(log.lines, ["      took 15s: npm install"]);
  assertEquals(p.stopped, 1);
});

test("the default pace: a line every 30 seconds, and its timer can be stopped", async () => {
  assertEquals([DEFAULT_PACE.everyMs, DEFAULT_PACE.tookMs], [30_000, 10_000]);
  let ticks = 0;
  const stop = DEFAULT_PACE.every(() => ticks++, 1);
  await new Promise((r) => setTimeout(r, 20));
  stop();
  const seen = ticks;
  assertEquals(seen > 0, true);
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(ticks, seen);
  assertEquals(Math.abs(DEFAULT_PACE.now() - Date.now()) < 1000, true);
});

test("each action and each install step is timed, a failed one too", async () => {
  const log = new MemoryLogger();
  const p = pace();
  const slow = () => {
    p.at += 20_000;
    return Promise.resolve();
  };
  await runActions([{ name: "a", run: slow }, { name: "b", run: () => Promise.resolve() }], {
    dryRun: false,
    log,
    pace: p,
  });
  await assertRejects(
    () =>
      runActions([{ name: "c", run: () => slow().then(() => Promise.reject(new Error("no"))) }], {
        dryRun: false,
        log,
        pace: p,
      }),
    ActionError,
  );
  let done = false;
  await runSteps([{
    name: "s",
    check: () => Promise.resolve(done ? { state: "done" } : { state: "needed", reason: "missing" }),
    apply: () => slow().then(() => void (done = true)),
  }], { dryRun: false, log, pace: p });
  assertEquals(log.lines, [
    "run   a",
    "      took 20s: a",
    "run   b",
    "run   c",
    "      took 20s: c",
    "apply s: missing",
    "      took 20s: s",
  ]);
});
