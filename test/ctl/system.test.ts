import { test } from "node:test";
import { assertEquals } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import {
  parseListeners,
  portChecks,
  resourceChecks,
  serviceCheck,
  serviceState,
  versionCheck,
} from "../../src/ctl/modules/system.ts";

const SHOW = "--property=LoadState,ActiveState,UnitFileState,NRestarts";

test("serviceState parses systemctl show", async () => {
  const r = new FakeRunner().on(`systemctl show n8n ${SHOW}`, {
    stdout: "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nNRestarts=2\n",
  });
  assertEquals(await serviceState(r, "n8n"), {
    installed: true,
    active: true,
    enabled: true,
    restarts: 2,
  });
});

test("serviceCheck: not installed, stopped, healthy", async () => {
  const r = new FakeRunner()
    .on(`systemctl show gone ${SHOW}`, {
      stdout: "LoadState=not-found\nActiveState=inactive\nUnitFileState=\nNRestarts=0\n",
    })
    .on(`systemctl show down ${SHOW}`, {
      stdout: "LoadState=loaded\nActiveState=failed\nUnitFileState=enabled\nNRestarts=5\n",
    })
    .on(`systemctl show up ${SHOW}`, {
      stdout: "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nNRestarts=0\n",
    });
  assertEquals(await serviceCheck(r, "gone"), {
    name: "service gone",
    ok: false,
    detail: "not installed",
  });
  assertEquals(await serviceCheck(r, "down"), {
    name: "service down",
    ok: false,
    detail: "not active, enabled, 5 restarts",
  });
  assertEquals(await serviceCheck(r, "up"), {
    name: "service up",
    ok: true,
    detail: "active, enabled, 0 restarts",
  });
  assertEquals((await serviceCheck(new FakeRunner(), "x")).detail, "not installed");
});

test("versionCheck reads stdout, falls back to stderr, reports missing", async () => {
  const r = new FakeRunner()
    .on("node --version", { stdout: "v24.1.0\n" })
    .on("nginx -v", { stderr: "nginx version: nginx/1.24.0\n" });
  assertEquals(await versionCheck(r, "node", "node", ["--version"]), {
    name: "node version",
    ok: true,
    detail: "v24.1.0",
  });
  assertEquals(
    (await versionCheck(r, "nginx", "nginx", ["-v"])).detail,
    "nginx version: nginx/1.24.0",
  );
  assertEquals(await versionCheck(r, "psql", "psql", ["--version"]), {
    name: "psql version",
    ok: false,
    detail: "not installed",
  });
});

function resources(mem: string, dfUse: string, inodeUse = "4%"): FakeRunner {
  const r = new FakeRunner();
  r.files.set("/proc/meminfo", mem);
  r.on("df -Pk /", {
    stdout:
      `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 25000000 2200000 22800000 ${dfUse} /\n`,
  });
  r.on("df -Pi /", {
    stdout:
      `Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/vda1 3200000 120000 3080000 ${inodeUse} /\n`,
  });
  return r;
}

test("resourceChecks: healthy host", async () => {
  const r = resources(
    "MemTotal: 6067200 kB\nMemAvailable: 5000000 kB\nSwapTotal: 4194300 kB\n",
    "9%",
  );
  assertEquals(await resourceChecks(r, true), [
    { name: "memory", ok: true, detail: "4883 MB available of 5925 MB" },
    { name: "swap", ok: true, detail: "4096 MB" },
    { name: "disk /", ok: true, detail: "9% used, 21.7G free" },
    { name: "inodes /", ok: true, detail: "4% used" },
  ]);
});

test("resourceChecks: no swap, low memory, full disk", async () => {
  const r = resources("MemTotal: 6067200 kB\nMemAvailable: 100000 kB\nSwapTotal: 0 kB\n", "95%");
  const checks = await resourceChecks(r, true);
  assertEquals(checks.map((c) => c.ok), [false, false, false, true]);
  assertEquals(checks[1].detail, "none");
  const noSwapWanted = await resourceChecks(r, false);
  assertEquals(noSwapWanted[1].ok, true);
});

test("resourceChecks: unreadable meminfo", async () => {
  const checks = await resourceChecks(new FakeRunner(), true);
  assertEquals(checks[0], { name: "memory", ok: false, detail: "cannot read /proc/meminfo" });
});

const SS = [
  "LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*",
  "LISTEN 0 511 127.0.0.1:5678 0.0.0.0:*",
  "LISTEN 0 128 0.0.0.0:6333 0.0.0.0:*",
  "LISTEN 0 511 0.0.0.0:443 0.0.0.0:*",
  "LISTEN 0 511 [::]:443 [::]:*",
  "LISTEN 0 244 [::1]:5432 [::]:*",
  "LISTEN 0 128 [::ffff:127.0.0.1]:6334 *:*",
  "LISTEN 0 511 *:8080 *:*",
  "LISTEN 0 511 [::]:9000 [::]:*",
].join("\n");

test("parseListeners groups hosts by port", () => {
  const m = parseListeners(SS);
  assertEquals(m.get(443), ["0.0.0.0", "[::]"]);
  assertEquals(m.get(5432), ["[::1]"]);
  assertEquals(m.get(53), ["127.0.0.53%lo"]);
  assertEquals(m.get(6334), ["[::ffff:127.0.0.1]"]);
  assertEquals(m.get(8080), ["*"]);
});

test("portChecks: loopback-only, exposed, public, not listening", async () => {
  const r = new FakeRunner().on("ss -Htln", { stdout: SS });
  const checks = await portChecks(r, [
    { port: 5678, label: "n8n", loopbackOnly: true },
    { port: 6333, label: "qdrant", loopbackOnly: true },
    { port: 443, label: "https", loopbackOnly: false },
    { port: 80, label: "http", loopbackOnly: false },
    { port: 5432, label: "postgres", loopbackOnly: true },
    { port: 6334, label: "qdrant grpc", loopbackOnly: true },
    { port: 8080, label: "any", loopbackOnly: true },
    { port: 9000, label: "v6 any", loopbackOnly: true },
  ]);
  assertEquals(checks, [
    { name: "port 5678 (n8n)", ok: true, detail: "listening on 127.0.0.1" },
    { name: "port 6333 (qdrant)", ok: false, detail: "open to the network on 0.0.0.0" },
    { name: "port 443 (https)", ok: true, detail: "listening on 0.0.0.0, [::]" },
    { name: "port 80 (http)", ok: false, detail: "not listening" },
    { name: "port 5432 (postgres)", ok: true, detail: "listening on [::1]" },
    { name: "port 6334 (qdrant grpc)", ok: true, detail: "listening on [::ffff:127.0.0.1]" },
    { name: "port 8080 (any)", ok: false, detail: "open to the network on *" },
    { name: "port 9000 (v6 any)", ok: false, detail: "open to the network on [::]" },
  ]);
});

test("portChecks: ss missing", async () => {
  assertEquals(
    await portChecks(new FakeRunner(), [{ port: 80, label: "http", loopbackOnly: false }]),
    [
      { name: "ports", ok: false, detail: "cannot run ss" },
    ],
  );
});

test("serviceState treats enabled-runtime as enabled", async () => {
  const r = new FakeRunner().on(`systemctl show n8n ${SHOW}`, {
    stdout: "LoadState=loaded\nActiveState=active\nUnitFileState=enabled-runtime\nNRestarts=0\n",
  });
  assertEquals((await serviceState(r, "n8n")).enabled, true);
  r.on(`systemctl show n8n ${SHOW}`, {
    stdout: "LoadState=loaded\nActiveState=active\nUnitFileState=static\nNRestarts=0\n",
  });
  assertEquals((await serviceState(r, "n8n")).enabled, false);
});

test("resourceChecks: df without a use percentage is not reported, not a failure", async () => {
  const mem = "MemTotal: 6067200 kB\nMemAvailable: 5000000 kB\nSwapTotal: 4194300 kB\n";
  const checks = await resourceChecks(resources(mem, "-", "-"), true);
  assertEquals(checks[2], { name: "disk /", ok: true, detail: "not reported" });
  assertEquals(checks[3], { name: "inodes /", ok: true, detail: "not reported" });
});

test("portChecks with an address: exactly that address; 127.0.0.1 keeps the loopback rule", async () => {
  const ss = (lines: string[]) => new FakeRunner().on("ss -Htln", { stdout: lines.join("\n") });
  const n8n = (address: string) => [{ port: 5678, label: "n8n", loopbackOnly: true, address }];
  const check = async (lines: string[], address: string) =>
    (await portChecks(ss(lines), n8n(address)))[0];

  assertEquals(await check(["LISTEN 0 511 10.0.0.20:5678 0.0.0.0:*"], "10.0.0.20"), {
    name: "port 5678 (n8n)",
    ok: true,
    detail: "listening on 10.0.0.20",
  });
  assertEquals(
    await check(
      ["LISTEN 0 511 10.0.0.20:5678 0.0.0.0:*", "LISTEN 0 511 127.0.0.1:5678 0.0.0.0:*"],
      "10.0.0.20",
    ),
    {
      name: "port 5678 (n8n)",
      ok: false,
      detail: "open on 127.0.0.1, config says 10.0.0.20",
    },
  );
  assertEquals(await check(["LISTEN 0 511 0.0.0.0:5678 0.0.0.0:*"], "10.0.0.20"), {
    name: "port 5678 (n8n)",
    ok: false,
    detail: "open on 0.0.0.0, config says 10.0.0.20",
  });
  assertEquals(await check(["LISTEN 0 511 10.0.0.21:5678 0.0.0.0:*"], "10.0.0.20"), {
    name: "port 5678 (n8n)",
    ok: false,
    detail: "open on 10.0.0.21, config says 10.0.0.20",
  });
  assertEquals(await check([], "10.0.0.20"), {
    name: "port 5678 (n8n)",
    ok: false,
    detail: "not listening",
  });
  assertEquals(await check(["LISTEN 0 511 0.0.0.0:5678 0.0.0.0:*"], "0.0.0.0"), {
    name: "port 5678 (n8n)",
    ok: true,
    detail: "listening on 0.0.0.0",
  });
  assertEquals(
    (await check(["LISTEN 0 511 [::]:5678 [::]:*"], "0.0.0.0")).detail,
    "open on [::], config says 0.0.0.0",
  );
  // The default keeps what 0.2.0 accepted: any loopback address, nothing else.
  assertEquals(
    (await check(
      ["LISTEN 0 511 127.0.0.1:5678 0.0.0.0:*", "LISTEN 0 511 [::1]:5678 [::]:*"],
      "127.0.0.1",
    )).ok,
    true,
  );
  assertEquals(await check(["LISTEN 0 511 0.0.0.0:5678 0.0.0.0:*"], "127.0.0.1"), {
    name: "port 5678 (n8n)",
    ok: false,
    detail: "open on 0.0.0.0, config says 127.0.0.1",
  });
});

test("serviceCheck: active but not enabled is not ok", async () => {
  const r = new FakeRunner().on(`systemctl show n8n ${SHOW}`, {
    stdout: "LoadState=loaded\nActiveState=active\nUnitFileState=disabled\nNRestarts=0\n",
  });
  assertEquals(await serviceCheck(r, "n8n"), {
    name: "service n8n",
    ok: false,
    detail: "active, not enabled, 0 restarts",
  });
});

test("resourceChecks: meminfo without the keys and df with only a header", async () => {
  const r = new FakeRunner()
    .on("df -Pk /", { stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n" })
    .on("df -Pi /", { stdout: "Filesystem Inodes IUsed IFree IUse% Mounted on\n" });
  r.files.set("/proc/meminfo", "Buffers: 1 kB\n");
  assertEquals(await resourceChecks(r, false), [
    { name: "memory", ok: false, detail: "0 MB available of 0 MB" },
    { name: "swap", ok: true, detail: "none" },
    { name: "disk /", ok: true, detail: "not reported" },
    { name: "inodes /", ok: true, detail: "not reported" },
  ]);
});

test("parseListeners skips lines without a numeric port", () => {
  const m = parseListeners("LISTEN 0 511 0.0.0.0:* 0.0.0.0:*\nLISTEN 0 511 nocolon 0.0.0.0:*\n");
  assertEquals(m.size, 0);
});
