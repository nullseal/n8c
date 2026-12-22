import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "./helpers/assert.ts";
import { aptInstall, packageInstalled } from "../../src/ctl/core/apt.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import type { RunResult } from "../../src/ctl/core/runner.ts";

const UPDATE = "apt-get -q -o DPkg::Lock::Timeout=600 update";
const INSTALL = "apt-get -q -o DPkg::Lock::Timeout=600 install -y nginx postgresql";

test("aptInstall updates, then installs non-interactively, waiting for the lock", async () => {
  const r = new FakeRunner().on(UPDATE).on(INSTALL);
  await aptInstall(r, ["nginx", "postgresql"]);
  assertEquals(r.calls.map((c) => c.line), [UPDATE, INSTALL]);
  for (const c of r.calls) assertEquals(c.opts.env, { DEBIAN_FRONTEND: "noninteractive" });
  assert(r.calls.every((c) => (c.opts.timeoutMs ?? 0) > 0));
});

test("aptInstall retries a failed run and then succeeds", async () => {
  const r = new FakeRunner().on(UPDATE);
  const results: Partial<RunResult>[] = [{ code: 100, stderr: "E: temporary failure" }, {}];
  const run = r.run.bind(r);
  r.run = async (cmd, args, opts) => {
    const res = await run(cmd, args, opts);
    if (args.includes("install")) return { code: 0, stdout: "", stderr: "", ...results.shift() };
    return res;
  };
  await aptInstall(r, ["nginx", "postgresql"], { retryDelayMs: 0 });
  assertEquals(r.calls.map((c) => c.line), [UPDATE, INSTALL, INSTALL]);
});

test("aptInstall gives up after the last attempt with the exit code and stderr tail", async () => {
  const r = new FakeRunner().on(UPDATE).on(INSTALL, {
    code: 100,
    stderr: "noise\nE: Unable to locate package nginx\n",
  });
  const err = await assertRejects(() =>
    aptInstall(r, ["nginx", "postgresql"], { attempts: 3, retryDelayMs: 0 })
  );
  assertEquals(
    (err as Error).message,
    `${INSTALL} exited 100 after 3 attempts: noise | E: Unable to locate package nginx`,
  );
  assertEquals(r.calls.filter((c) => c.line === INSTALL).length, 3);
});

test("aptInstall stops when apt-get update keeps failing", async () => {
  const r = new FakeRunner().on(UPDATE, { code: 100, stderr: "E: no network" });
  await assertRejects(
    () => aptInstall(r, ["nginx"], { attempts: 2, retryDelayMs: 0 }),
    Error,
    "update exited 100 after 2 attempts: E: no network",
  );
  assertEquals(r.calls.length, 2);
});

test("aptInstall rejects odd package names and does nothing for an empty list", async () => {
  const r = new FakeRunner();
  await aptInstall(r, []);
  for (const bad of ["-o", "nginx postgresql", "", "Nginx"]) {
    await assertRejects(() => aptInstall(r, [bad]), Error, "not a package name");
  }
  assertEquals(r.calls, []);
  await aptInstall(r.on(/^apt-get /), ["nodejs=22.12.0-1nodesource1", "libc6:amd64", "g++"]);
  assertEquals(r.calls.length, 2);
});

test("packageInstalled asks dpkg-query for the package status", async () => {
  const r = new FakeRunner()
    .on("dpkg-query -W -f=${Status} nginx", { stdout: "install ok installed" })
    .on("dpkg-query -W -f=${Status} nodejs", { stdout: "deinstall ok config-files" })
    .on("dpkg-query -W -f=${Status} qdrant", { code: 1, stderr: "no packages found" });
  assertEquals(await packageInstalled(r, "nginx"), true);
  assertEquals(await packageInstalled(r, "nodejs"), false);
  assertEquals(await packageInstalled(r, "qdrant"), false);
});

test("an apt-get that timed out is retried even when it exited 0", async () => {
  const r = new FakeRunner().on(UPDATE).on(INSTALL);
  let timeouts = 1;
  const run = r.run.bind(r);
  r.run = async (cmd, args, opts) => {
    const res = await run(cmd, args, opts);
    if (args.includes("update") && timeouts-- > 0) return { ...res, timedOut: true };
    return res;
  };
  await aptInstall(r, ["nginx", "postgresql"], { retryDelayMs: 0 });
  assertEquals(r.calls.map((c) => c.line), [UPDATE, UPDATE, INSTALL]);
});
