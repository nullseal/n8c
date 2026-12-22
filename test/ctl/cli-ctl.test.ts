import { test } from "node:test";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { assertEquals, assertStringIncludes } from "./helpers/assert.ts";
import { buildProgram } from "../../src/cli.ts";

const cli = new URL("../../src/cli.ts", import.meta.url).pathname;
const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

// These run the npm entry with Node.js; on Deno (the server binary's runtime) they are skipped.
const onDeno = { skip: "Deno" in globalThis };

/** Runs `n8c <args>` as the npm entry does; returns its exit code and output. */
async function n8c(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, ...args], {
      cwd: "/",
      timeout: 30_000,
    });
    return { code: 0, out: stdout, err: stderr };
  } catch (e) {
    const x = e as { code: number; stdout: string; stderr: string };
    return { code: x.code, out: x.stdout, err: x.stderr };
  }
}

test("n8c ctl hands its arguments to ctl, with ctl's exit codes", onDeno, async () => {
  assertEquals(await n8c("ctl", "--version"), { code: 0, out: `${pkg.version}\n`, err: "" });
  assertEquals(await n8c("ctl", "status", "--jsn"), { code: 2, out: "unknown option: --jsn\n", err: "" });
  // n8c's own --debug is ctl's unknown option, not dropped.
  assertEquals((await n8c("ctl", "status", "--debug")).out, "unknown option: --debug\n");
  const help = await n8c("ctl", "--help");
  assertEquals(help.code, 0);
  assertStringIncludes(help.out, "n8c ctl install [--dry-run] [-y] [--config PATH]");
});

test("from Node.js, n8c ctl install changes nothing and says to use the server binary", onDeno, async () => {
  const res = await n8c("ctl", "install", "--yes");
  assertEquals(res.code, 2);
  assertStringIncludes(res.out, "n8c ctl install runs only from the n8c server binary");
});

test("an n8c option before ctl is refused with exit 2", onDeno, async () => {
  for (const args of [["-e", "prod", "ctl", "status"], ["--allow-shell-env", "ctl"]]) {
    const res = await n8c(...args);
    assertEquals(res.code, 2);
    assertStringIncludes(res.err, "n8c ctl takes no n8c option before it");
  }
});

test("n8c --help lists ctl", () => {
  const ctl = buildProgram().commands.find((c) => c.name() === "ctl")!;
  assertStringIncludes(ctl.description(), "the n8n server this runs on");
});
