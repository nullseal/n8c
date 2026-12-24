import { test } from "node:test";
import { assertEquals, assertRejects } from "./helpers/assert.ts";
import { type Action, ActionError, runActions } from "../../src/ctl/core/action.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";

function actions(events: string[], failAt?: string): Action[] {
  return ["one", "two", "three"].map((name) => ({
    name,
    undo: [`undo ${name}`],
    run: () => {
      if (name === failAt) return Promise.reject(new Error(`${name} broke`));
      events.push(name);
      return Promise.resolve();
    },
  }));
}

test("runActions runs every action in order and logs each", async () => {
  const events: string[] = [];
  const log = new MemoryLogger();
  await runActions(actions(events), { dryRun: false, log });
  assertEquals(events, ["one", "two", "three"]);
  assertEquals(log.lines, ["run   one", "run   two", "run   three"]);
});

test("a dry run lists the actions and runs none", async () => {
  const events: string[] = [];
  const log = new MemoryLogger();
  await runActions(actions(events), { dryRun: true, log });
  assertEquals(events, []);
  assertEquals(log.lines, ["would one", "would two", "would three"]);
});

test("a failure stops the run and names the action and what finished", async () => {
  const events: string[] = [];
  const e = await assertRejects(
    () => runActions(actions(events, "two"), { dryRun: false, log: new MemoryLogger() }),
    ActionError,
  );
  assertEquals(events, ["one"]);
  assertEquals(e.action, "two");
  assertEquals(e.message, "two: two broke");
  assertEquals(e.detail, "two broke");
  assertEquals(e.done.map((a) => a.name), ["one"]);
});

test("a stop request ends the run before the next action", async () => {
  const events: string[] = [];
  let stop: string | null = null;
  const started: string[] = [];
  const watch = {
    starting(name: string) {
      started.push(name);
      if (name === "two") stop = "SIGINT";
    },
    stopRequested: () => stop,
  };
  const e = await assertRejects(
    () => runActions(actions(events), { dryRun: false, log: new MemoryLogger(), watch }),
    ActionError,
  );
  assertEquals(events, ["one", "two"]);
  assertEquals(started, ["one", "two"]);
  assertEquals(e.action, "three");
  assertEquals(e.detail, "stopped by SIGINT before this action");
  assertEquals(e.done.map((a) => a.name), ["one", "two"]);
});

test("an action that throws something other than an Error is named with what it threw", async () => {
  const thrower: Action = { name: "odd", undo: [], run: () => Promise.reject("plain text") };
  const e = await assertRejects(
    () => runActions([thrower], { dryRun: false, log: new MemoryLogger() }),
    ActionError,
  );
  assertEquals(e.message.includes("plain text"), true);
});

test("a failed action that left its change in place is in `partly`, any other is not", async () => {
  const failed = async (leftChanged?: boolean) => {
    const a: Action = { name: "a", leftChanged, run: () => Promise.reject(new Error("no")) };
    const run = () => runActions([a], { dryRun: false, log: new MemoryLogger() });
    return (await assertRejects(run, ActionError)).partly === a;
  };
  assertEquals([await failed(true), await failed(false), await failed()], [true, false, false]);
});

test("an action that holds stops the run before it, and nothing does after it", async () => {
  for (const [at, ran] of [["one", ["one"]], ["two", ["one", "two", "three"]]] as const) {
    const events: string[] = [];
    let stop: string | null = null;
    let held = 0;
    const list = actions(events);
    list[1].holds = true;
    const watch = {
      starting: (name: string) => {
        if (name === at) stop = "SIGTERM";
      },
      stopRequested: () => stop,
      hold: () => held++,
    };
    await runActions(list, { dryRun: false, log: new MemoryLogger(), watch }).catch((e) => {
      assertEquals(e.message, "two: stopped by SIGTERM before this action");
    });
    assertEquals([events, held], [[...ran], at === "one" ? 0 : 1]);
  }
});
