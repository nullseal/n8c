import { test } from "node:test";
import { assertEquals, assertRejects } from "./helpers/assert.ts";
import { failure, lastLines, runChecked } from "../../src/ctl/core/exec.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";

test("lastLines keeps the last non-empty lines on one line", () => {
  assertEquals(lastLines("a\n\nb\nc\n", 2), "b | c");
  assertEquals(lastLines(""), "");
});

test("failure names the command, exit code or timeout, and the output tail", () => {
  assertEquals(
    failure("nginx", ["-t"], { code: 1, stdout: "", stderr: "bad\n" }),
    "nginx -t exited 1: bad",
  );
  assertEquals(
    failure("npm", ["i"], { code: 143, stdout: "out", stderr: "", timedOut: true }),
    "npm i timed out: out",
  );
  assertEquals(failure("x", [], { code: 2, stdout: "", stderr: "" }), "x exited 2");
});

test("runChecked returns the result or throws the failure", async () => {
  const r = new FakeRunner().on("true", { stdout: "ok" });
  assertEquals((await runChecked(r, "true", [])).stdout, "ok");
  await assertRejects(
    () => runChecked(r, "nope", ["a"]),
    Error,
    "nope a exited 127: nope: command not found",
  );
});
