import { test } from "node:test";
import { assertEquals, assertRejects } from "./helpers/assert.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import { runSteps, type Step, StepError } from "../../src/ctl/core/step.ts";

function step(name: string, done: boolean, onApply: () => void, fixes = true): Step {
  let state = done;
  return {
    name,
    check: () =>
      Promise.resolve(state ? { state: "done" } : { state: "needed", reason: "missing" }),
    apply: () => {
      onApply();
      if (fixes) state = true;
      return Promise.resolve();
    },
  };
}

test("skips done steps and applies needed ones in order", async () => {
  const applied: string[] = [];
  const reports = await runSteps(
    [step("a", true, () => applied.push("a")), step("b", false, () => applied.push("b"))],
    { dryRun: false, log: new MemoryLogger() },
  );
  assertEquals(applied, ["b"]);
  assertEquals(reports, [
    { name: "a", outcome: "skipped" },
    { name: "b", outcome: "applied", reason: "missing" },
  ]);
});

test("dry run never applies", async () => {
  const applied: string[] = [];
  const log = new MemoryLogger();
  const reports = await runSteps([step("b", false, () => applied.push("b"))], {
    dryRun: true,
    log,
  });
  assertEquals(applied, []);
  assertEquals(reports, [{ name: "b", outcome: "would-apply", reason: "missing" }]);
  assertEquals(log.lines, ["would b: missing"]);
});

test("a second run does nothing", async () => {
  const applied: string[] = [];
  const steps = [step("b", false, () => applied.push("b"))];
  await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  const again = await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertEquals(applied, ["b"]);
  assertEquals(again, [{ name: "b", outcome: "skipped" }]);
});

test("a step still needed after apply is a failure", async () => {
  const err = await assertRejects(
    () => runSteps([step("b", false, () => {}, false)], { dryRun: false, log: new MemoryLogger() }),
    StepError,
  );
  assertEquals(err.step, "b");
});

test("an apply error stops the run and names the step", async () => {
  const applied: string[] = [];
  const boom: Step = {
    name: "boom",
    check: () => Promise.resolve({ state: "needed", reason: "x" }),
    apply: () => Promise.reject(new Error("exit code 1")),
  };
  const err = await assertRejects(
    () =>
      runSteps([boom, step("after", false, () => applied.push("after"))], {
        dryRun: false,
        log: new MemoryLogger(),
      }),
    StepError,
  );
  assertEquals(err.step, "boom");
  assertEquals(err.message, "boom: exit code 1");
  assertEquals(applied, []);
});

test("a check error before apply is a StepError naming the step", async () => {
  const bad: Step = {
    name: "probe",
    check: () => Promise.reject(new Error("permission denied")),
    apply: () => Promise.resolve(),
  };
  const err = await assertRejects(
    () => runSteps([bad], { dryRun: false, log: new MemoryLogger() }),
    StepError,
  );
  assertEquals(err.message, "probe: permission denied");
});

test("a check error after apply is a StepError naming the step", async () => {
  let calls = 0;
  const bad: Step = {
    name: "probe",
    check: () =>
      ++calls === 1
        ? Promise.resolve({ state: "needed", reason: "x" })
        : Promise.reject(new Error("gone")),
    apply: () => Promise.resolve(),
  };
  const err = await assertRejects(
    () => runSteps([bad], { dryRun: false, log: new MemoryLogger() }),
    StepError,
  );
  assertEquals(err.message, "probe: gone");
});

test("a check that throws something other than an Error is a StepError with its text", async () => {
  const bad: Step = {
    name: "probe",
    check: () => Promise.reject("no reason given"),
    apply: () => Promise.resolve(),
  };
  const err = await assertRejects(
    () => runSteps([bad], { dryRun: false, log: new MemoryLogger() }),
    StepError,
  );
  assertEquals(err.message, "probe: no reason given");
});
