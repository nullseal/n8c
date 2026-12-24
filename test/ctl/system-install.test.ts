import { test } from "node:test";
import { assert, assertEquals, assertFalse, assertRejects, assertThrows } from "./helpers/assert.ts";
import type { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import type { RunResult } from "../../src/ctl/core/runner.ts";
import { openState, STATE_PATH } from "../../src/ctl/core/state.ts";
import { runSteps } from "../../src/ctl/core/step.ts";
import {
  FSTAB_PATH,
  fstabHasSwap,
  NODESOURCE_FINGERPRINT,
  NODESOURCE_KEY_URL,
  NODESOURCE_KEYRING,
  NODESOURCE_LIST,
  NODESOURCE_PIN,
  nodeMajorProblem,
  nodeUpdateAction,
  npmVersionUrl,
  parseNodeRange,
  parseNodeVersion,
  pickNodeMajor,
  primaryKeyFingerprints,
  readNodeRequirement,
  satisfies,
  SWAP_FILE,
  swapListed,
  systemInstallSteps,
} from "../../src/ctl/modules/system.ts";
import { ctxFor, freshHost } from "./helpers/helpers.ts";

// ------------------------------------------------------------------ fixtures (real output)

/** The NodeSource repository key as served by NODESOURCE_KEY_URL (December 2026). */
const NODESOURCE_KEY = `-----BEGIN PGP PUBLIC KEY BLOCK-----

mQENBFdDN1ABCADaNd/I3j3tn40deQNgz7hB2NvT+syXe6k4ZmdiEcOfBvFrkS8B
hNS67t93etHsxEy7E0qwsZH32bKazMqe9zDwoa3aVImryjh6SHC9lMtW27JPHFeM
Srkt9YmH1WMwWcRO6eSY9B3PpazquhnvbammLuUojXRIxkDroy6Fw4UKmUNSRr32
9Ej87jRoR1B2/57Kfp2Y4+vFGGzSvh3AFQpBHq51qsNHALU6+8PjLfIt+5TPvaWR
TB+kAZnQZkaIQM2nr1n3oj6ak2RATY/+kjLizgFWzgEfbCrbsyq68UoY5FPBnu4Z
E3iDZpaIqwKr0seUC7iA1xM5eHi5kty1oB7HABEBAAG0Ik5Tb2xpZCA8bnNvbGlk
LWdwZ0Bub2Rlc291cmNlLmNvbT6JAU4EEwEKADgCGwMCHgECF4AWIQRvcfUlKChB
7tr4UbQvWbX5mxvgtAUCaWfGnwULCQgHAgYVCgkICwIEFgIDAQAKCRAvWbX5mxvg
tL0CB/0TTur63uXTPbq+JBQET6jnEVaDrNmpHI/z2RMuj163gmy9CtCwG060c+TI
qzmzlPacbTkGc5C50teX2mhs+5JIthfhMibR6Dgy0zeSVuvt9WJ3TNWBpoW5Ezka
17SA3Xv9UEJS2eyRd7ALf7TGGAj8DG+xRABXl6bJIXh1s7Hki7kwgVrpNxm/EqyX
OrzExm0g2UjgdkbnZrnTyZMB6X8f8fZPo0QcByPvLee2DtkKeE+SZlFXyvnCzcw0
94K45vlWkEdRzmiiWAG7guzZyZYGcCO5EoJ3LUP90qhrmQUfsbtczeoEW17EW1jM
RohLo8BqVyYc1CAFlULIDNeS3aipuQENBFdDN1ABCACq02gutmss6jiD2u50vdAR
x3JOGd92trWRf7qH9/MTToslhoU/LiXhaE0x5+UkKuRbcruCtytn226brvwD0BdO
QGpY81ZAxjTFuKUpIDmrHcrI/N9XLrLKx19kWEttsIPNJOgvx8JoeReOX2hLjcbF
fmz8e6D1K7eZ+hjMfOLxD94tfhQwYtKbfwf0JwxQV5ItQRryd+X+TcA3nyvFWiJ8
Vz92Tf1iG7Z+XasaaZFf2JDuxoiZaSZY7va395ClCEMykFsRbGwgDyB6Fr+6x/UU
sYA4rYV7RumIOUdWngWyWjzVy/cKSWASW4jI5ABWs+AfeRTqmZt6+6B7oIghrB19
ABEBAAGJAR8EGAECAAkFAldDN1ACGwwACgkQL1m1+Zsb4LRPzgf9FTfPA0d2N37q
su5av3bYZJ+w6pvWF3aK2Zdy9ednhCBfPNmhvBRN6mXWixo0DuKEoQMjVpkX0hrq
B9FxEVwCPZ9K/JuJgzMROq7T+7R3rcv+TPMdwk8rjIMeRiw2hFLwbrJ0w/v7/3wT
MESv3GfXbuT0huEedK7bLfqGMgtmqMeCNkoI7Rf3GO2xArGQ6Zc2rTd4L9+D5HHS
IPEixwFZS+Debc7pg3os0bKXEsqMtitvocClOAuPnXpCy04PK450UTr6ZVdirWhJ
Oq8SrSERQwqEJ4PMHybiDKwzSr6mcBURre3G71uTAp7h/DISLTpfVMadcB6eoLWr
/4fBqejAWg==
=wh5k
-----END PGP PUBLIC KEY BLOCK-----
`;

/** /proc/swaps with no swap, and with the swap file on, from Ubuntu 24.04. */
const SWAPS_NONE = "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n";
const SWAPS_ON =
  `${SWAPS_NONE}/swapfile                               file\t\t4194300\t\t0\t\t-2\n`;
const FSTAB = "# /etc/fstab: static file system information.\nUUID=1234-abcd / ext4 defaults 0 1\n";
const SWAP_LINE = "/swapfile none swap sw 0 0";
const SWAPON_DENIED = "swapon: /swapfile: swapon failed: Operation not permitted\n";

const UPDATE = "apt-get -q -o DPkg::Lock::Timeout=600 update";
const INSTALL_CA = "apt-get -q -o DPkg::Lock::Timeout=600 install -y ca-certificates";
const INSTALL_NODE = "apt-get -q -o DPkg::Lock::Timeout=600 install -y nodejs";
const DPKG_CA = "dpkg-query -W -f=${Status} ca-certificates";
const N8N_URL = npmVersionUrl("2.49.9");
const APT = { attempts: 1, retryDelayMs: 0 };

/** An armoured block around one made-up v4 public key packet. */
function fakeKey(): string {
  const body = new Uint8Array([4, 0x57, 0x43, 0x37, 0x50, 1, 0, 8, 0xab, 0, 3, 1, 0, 1]);
  const packet = new Uint8Array([0xc6, body.length, ...body]);
  return armour(packet);
}

function armour(bytes: Uint8Array): string {
  const b64 = btoa(String.fromCharCode(...bytes));
  return `-----BEGIN PGP PUBLIC KEY BLOCK-----\n\n${b64}\n-----END PGP PUBLIC KEY BLOCK-----\n`;
}

function dearmourBody(text: string): Uint8Array {
  const body = text.split("\n").filter((l) => /^[A-Za-z0-9+/]+=*$/.test(l) && !l.startsWith("="));
  return Uint8Array.from(atob(body.join("")), (c) => c.charCodeAt(0));
}

interface Sim {
  /** swapon succeeds (a VM) or is refused (a container). */
  swapAllowed: boolean;
  /** `node --version` before install; null when node is missing. */
  node: string | null;
  /** What `apt-get install nodejs` leaves behind. */
  nodeAfterInstall: string | null;
  caInstalled: boolean;
}

/**
 * A fresh host that changes the way a real one would: fallocate creates the
 * file, swapon lists it in /proc/swaps, apt installs nodejs.
 */
function simHost(opts: Partial<Sim> = {}): { r: FakeRunner; sim: Sim } {
  const sim: Sim = {
    swapAllowed: true,
    node: null,
    nodeAfterInstall: "v24.24.0",
    caInstalled: true,
    ...opts,
  };
  const r = freshHost();
  r.files.set("/proc/swaps", SWAPS_NONE);
  r.files.set(FSTAB_PATH, FSTAB);
  r.responses.set(N8N_URL, {
    status: 200,
    body: JSON.stringify({ name: "n8n", version: "2.49.9", engines: { node: ">=24.0.0" } }),
  });
  r.responses.set(NODESOURCE_KEY_URL, { status: 200, body: NODESOURCE_KEY });
  const run = r.run.bind(r);
  const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
  r.run = async (cmd, args, o) => {
    const res = await run(cmd, args, o);
    const line = [cmd, ...args].join(" ");
    if (res.code !== 127) return res; // a handler set by the test wins
    switch (cmd) {
      case "fallocate":
        r.files.set(SWAP_FILE, "");
        r.fileOptions.set(SWAP_FILE, { mode: 0o644 });
        return ok();
      case "chmod":
        r.fileOptions.set(args[1], { mode: 0o600 });
        return ok();
      case "mkswap":
        return ok("Setting up swapspace version 1, size = 4 GiB (4294963200 bytes)\n");
      case "swapon":
        if (!sim.swapAllowed) return { code: 255, stdout: "", stderr: SWAPON_DENIED };
        r.files.set("/proc/swaps", SWAPS_ON);
        return ok();
      case "dpkg-query":
        return ok(sim.caInstalled ? "install ok installed" : "unknown ok not-installed");
      case "apt-get":
        if (line === INSTALL_CA) sim.caInstalled = true;
        if (line === INSTALL_NODE) sim.node = sim.nodeAfterInstall;
        return ok();
      case "node":
        return sim.node ? ok(`${sim.node}\n`) : res;
    }
    return res;
  };
  return { r, sim };
}

const lines = (r: FakeRunner) => r.calls.map((c) => c.line);

/** nodejs from NodeSource; every other package NodeSource may carry stays below Ubuntu's 500. */
const PIN = "Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n\n" +
  "Package: *\nPin: origin deb.nodesource.com\nPin-Priority: 100\n";

test("node: an apt pin left by n8nctl 0.1 (nodejs only) is rewritten, nothing else runs", async () => {
  const { r, sim } = simHost();
  sim.node = "v24.11.1";
  const old = "Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n";
  r.files.set(NODESOURCE_PIN, old);
  const node = systemInstallSteps(ctxFor(r))[1];
  assertEquals(await node.check(), {
    state: "needed",
    reason: `${NODESOURCE_PIN} differs from the template`,
  });
  await node.apply();
  assertEquals(r.files.get(NODESOURCE_PIN), PIN);
  assertEquals(r.fileOptions.get(NODESOURCE_PIN), { mode: 0o644, owner: "root:root" });
  assertEquals(lines(r).filter((l) => l.startsWith("apt-get")), []);
  assertEquals(await node.check(), { state: "done" });
  // A Node.js without n8c's pin file (not installed through n8c) gets none.
  r.files.delete(NODESOURCE_PIN);
  assertEquals(await node.check(), { state: "done" });
});

// ------------------------------------------------------------------ engines.node ranges

test("pickNodeMajor picks the highest of 20, 22, 24 for every range n8n has published", () => {
  const cases: [string, number][] = [
    [">=18.10", 24],
    [">=18.17 <= 22", 22],
    [">=20.19 <= 24.x", 24],
    [">=22.16", 24],
    [">=22.22", 24],
    [">=24.0.0", 24],
    [">= 20 < 23", 22],
    ["20.x", 20],
    ["*", 24],
  ];
  for (const [range, major] of cases) assertEquals(pickNodeMajor(range), major, range);
});

test("pickNodeMajor fails when no supported major fits", () => {
  const err = assertThrows(() => pickNodeMajor(">=26"), Error);
  assertEquals(err.message, 'no supported Node.js major (24, 22, 20) satisfies ">=26"');
  assertThrows(() => pickNodeMajor("<20"));
});

test("satisfies treats partial versions like npm's semver", () => {
  const cases: [string, string, boolean][] = [
    ["v20.19.0", ">=20.19 <= 24.x", true],
    ["v20.18.9", ">=20.19 <= 24.x", false],
    ["v24.99.0", ">=20.19 <= 24.x", true],
    ["v25.0.0", ">=20.19 <= 24.x", false],
    ["v22.99.1", ">=18.17 <= 22", true],
    ["v23.0.0", ">=18.17 <= 22", false],
    ["v22.15.9", ">=22.16", false],
    ["v22.16.0", ">=22.16", true],
    ["v22.0.0", ">22", false],
    ["v23.0.0", ">22", true],
    ["v22.3.0", ">22.2", true],
    ["v22.2.9", ">22.2", false],
    ["v21.9.9", "<22", true],
    ["v22.0.0", "<22", false],
    ["v24.1.0", "=24", true],
    ["v24.1.0", "24.1.0", true],
    ["v24.1.1", "24.1.0", false],
    ["v24.1.0", "24.1", true],
    ["v24.1.0", "<=24.1.0", true],
    ["v24.1.1", "<=24.1.0", false],
    ["v24.1.1", ">24.1.0", true],
  ];
  for (const [v, range, want] of cases) {
    assertEquals(satisfies(parseNodeVersion(v)!, range), want, `${v} ${range}`);
  }
});

test("parseNodeRange refuses forms it cannot read instead of guessing", () => {
  for (
    const range of [
      "",
      "   ",
      "^20.19",
      "~22.1",
      ">=18 || >=20",
      "20 - 22",
      ">=20.0.0-rc.1",
      "1.2.3.4",
      "x.2",
      ">x",
      "v20",
      "latest",
    ]
  ) {
    const err = assertThrows(() => parseNodeRange(range), Error, undefined, range);
    assertEquals(err.message, `cannot read the Node.js version range ${JSON.stringify(range)}`);
  }
});

test("parseNodeVersion reads node --version output only", () => {
  assertEquals(parseNodeVersion("v24.24.0\n"), [24, 24, 0]);
  assertEquals(parseNodeVersion("24.24.0"), null);
  assertEquals(parseNodeVersion("v24"), null);
});

// ------------------------------------------------------------------ NodeSource key

test("primaryKeyFingerprints reads the real NodeSource key", async () => {
  assertEquals(await primaryKeyFingerprints(NODESOURCE_KEY), [NODESOURCE_FINGERPRINT]);
});

test("primaryKeyFingerprints sees an extra primary key and rejects damage", async () => {
  const both = armour(
    new Uint8Array([...dearmourBody(NODESOURCE_KEY), ...dearmourBody(fakeKey())]),
  );
  const fps = await primaryKeyFingerprints(both);
  assertEquals(fps.length, 2);
  assertEquals(fps[0], NODESOURCE_FINGERPRINT);
  await assertRejects(() => primaryKeyFingerprints("<html>not found</html>"), Error, "armoured");
  const cut = armour(dearmourBody(NODESOURCE_KEY).subarray(0, 100));
  await assertRejects(() => primaryKeyFingerprints(cut), Error, "damaged OpenPGP public key");
});

// ------------------------------------------------------------------ step list

test("systemInstallSteps: swap then Node.js; no swap step when swapSize is 0", () => {
  const ctx = ctxFor(freshHost());
  assertEquals(systemInstallSteps(ctx).map((s) => s.name), [
    "swap file /swapfile (4G)",
    "Node.js from NodeSource",
  ]);
  ctx.cfg.system.swapSize = 0;
  assertEquals(systemInstallSteps(ctx).map((s) => s.name), ["Node.js from NodeSource"]);
});

// ------------------------------------------------------------------ swap

test("swapListed and fstabHasSwap read the real file formats", () => {
  assertFalse(swapListed(SWAPS_NONE, SWAP_FILE));
  assert(swapListed(SWAPS_ON, SWAP_FILE));
  assertFalse(fstabHasSwap(FSTAB, SWAP_FILE));
  assert(fstabHasSwap(`${FSTAB}/swapfile\tnone\tswap\tsw\t0\t0\n`, SWAP_FILE));
  assertFalse(fstabHasSwap(`${FSTAB}# /swapfile none swap sw 0 0\n`, SWAP_FILE));
  assertFalse(fstabHasSwap(`${FSTAB}/swap.img none swap sw 0 0\n`, SWAP_FILE));
  assertFalse(fstabHasSwap("", SWAP_FILE));
});

test("swap check: needed on a fresh host, done when active and in fstab; changes nothing", async () => {
  const { r } = simHost();
  const ctx = ctxFor(r);
  const [swap] = systemInstallSteps(ctx);
  assertEquals(await swap.check(), {
    state: "needed",
    reason: "not active, not in /etc/fstab",
  });
  await ctx.state.record("swap", ctx.now());
  r.calls = [];
  r.files.set("/proc/swaps", SWAPS_ON);
  assertEquals(await swap.check(), { state: "needed", reason: "not in /etc/fstab" });
  r.files.set(FSTAB_PATH, `${FSTAB}${SWAP_LINE}\n`);
  assertEquals(await swap.check(), { state: "done" });
  assertEquals(r.calls, []);
});

test("swap apply: fallocate, chmod 600, mkswap, swapon, fstab line; records swap", async () => {
  const { r } = simHost();
  const [swap] = systemInstallSteps(ctxFor(r));
  await swap.apply();
  assertEquals(lines(r), [
    "fallocate -l 4G /swapfile",
    "chmod 600 /swapfile",
    "mkswap /swapfile",
    "swapon /swapfile",
  ]);
  assert(r.calls.every((c) => c.cmd === "chmod" || (c.opts.timeoutMs ?? 0) > 0));
  assertEquals(r.fileOptions.get(SWAP_FILE)?.mode, 0o600);
  assertEquals(r.files.get(FSTAB_PATH), `${FSTAB}${SWAP_LINE}\n`);
  assertEquals(r.fileOptions.get(FSTAB_PATH), { mode: 0o644, owner: "root:root" });
  assertEquals(JSON.parse(r.files.get(STATE_PATH)!).components.swap, {
    installedAt: "2026-12-13T03:00:00.000Z",
  });
  assertEquals(await swap.check(), { state: "done" });
});

test("swap apply: the swap file is root-only before fallocate gives it its size", async () => {
  // fallocate would create it 644: a user who opened it before the chmod could read what is
  // swapped out later.
  const { r } = simHost();
  const run = r.run.bind(r);
  let before: number | undefined;
  r.run = async (cmd, args, o) => {
    if (cmd === "fallocate") before = (await r.stat(SWAP_FILE))?.mode;
    return await run(cmd, args, o);
  };
  await systemInstallSteps(ctxFor(r))[0].apply();
  assertEquals(before, 0o600);
});

test("swap apply adds the fstab line once, also to a file without a final newline", async () => {
  const { r } = simHost();
  r.files.set(FSTAB_PATH, FSTAB.trimEnd());
  r.files.set("/proc/swaps", SWAPS_ON);
  const ctx = ctxFor(r);
  await ctx.state.record("swap", ctx.now());
  const [swap] = systemInstallSteps(ctx);
  await swap.apply();
  await swap.apply();
  assertEquals(r.files.get(FSTAB_PATH), `${FSTAB}${SWAP_LINE}\n`);
  assertEquals(r.calls, []); // already active: no swap commands
});

test("swap apply only turns on a recorded swap file that is off (no fallocate)", async () => {
  const { r } = simHost();
  r.files.set(SWAP_FILE, "");
  r.files.set(FSTAB_PATH, `${FSTAB}${SWAP_LINE}\n`);
  const ctx = ctxFor(r);
  await ctx.state.record("swap", ctx.now());
  await systemInstallSteps(ctx)[0].apply();
  assertEquals(lines(r), ["chmod 600 /swapfile", "mkswap /swapfile", "swapon /swapfile"]);
});

test("swap apply refuses a /swapfile that n8c did not create", async () => {
  const { r } = simHost();
  r.files.set(SWAP_FILE, "someone's data");
  const [swap] = systemInstallSteps(ctxFor(r));
  await assertRejects(
    () => swap.apply(),
    Error,
    "/swapfile exists but was not created by n8c; remove it or set system.swapSize: 0",
  );
  assertEquals(r.calls, []);
  assertEquals(r.files.get(SWAP_FILE), "someone's data");
});

test("swap apply on a host that refuses swap fails clearly and removes the new file", async () => {
  const { r } = simHost({ swapAllowed: false });
  const [swap] = systemInstallSteps(ctxFor(r));
  const err = await assertRejects(() => swap.apply());
  assertEquals(
    (err as Error).message,
    "cannot turn on swap: swapon /swapfile exited 255: swapon: /swapfile: swapon failed: " +
      "Operation not permitted; this host may not allow swap (for example a container): " +
      "set system.swapSize: 0 to skip the swap step (/swapfile was removed again)",
  );
  assertFalse(r.files.has(SWAP_FILE));
  assertEquals(r.files.get(FSTAB_PATH), FSTAB);
});

test("swap apply: a swapon that times out fails instead of hanging", async () => {
  const { r } = simHost();
  r.on("swapon /swapfile", { code: -1, timedOut: true });
  const err = await assertRejects(() => systemInstallSteps(ctxFor(r))[0].apply());
  assert((err as Error).message.startsWith("cannot turn on swap: swapon /swapfile timed out;"));
});

test("swap apply: a failed fallocate removes what it left and names the error", async () => {
  const { r } = simHost();
  r.on("fallocate -l 4G /swapfile", {
    code: 1,
    stderr: "fallocate: fallocate failed: No space left on device\n",
  });
  const run = r.run.bind(r);
  r.run = async (cmd, args, o) => {
    const res = await run(cmd, args, o);
    if (cmd === "fallocate") r.files.set(SWAP_FILE, ""); // a failed fallocate may leave a file
    return res;
  };
  await assertRejects(
    () => systemInstallSteps(ctxFor(r))[0].apply(),
    Error,
    "fallocate -l 4G /swapfile exited 1: fallocate: fallocate failed: No space left on device",
  );
  assertFalse(r.files.has(SWAP_FILE));
  assertFalse(r.files.has(STATE_PATH));
});

/** Ubuntu's installer makes a /swap.img of 4 GiB; /proc/swaps lists it one header page short. */
const SWAPS_IMG =
  `${SWAPS_NONE}/swap.img                                file\t\t4194300\t\t0\t\t-2\n`;

test("swap check: an active swap of at least the configured size counts as done", async () => {
  const { r } = simHost();
  r.files.set("/proc/swaps", SWAPS_IMG);
  r.files.set(FSTAB_PATH, `${FSTAB}/swap.img none swap sw 0 0\n`);
  const ctx = ctxFor(r);
  const reports = await runSteps(systemInstallSteps(ctx).slice(0, 1), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(reports.map((x) => x.outcome), ["skipped"]);
  assertEquals(r.calls, []);
  assertFalse(r.files.has(SWAP_FILE));
  assertFalse(r.files.has(STATE_PATH));

  // A partition counts too; several swaps add up.
  r.files.set(
    "/proc/swaps",
    `${SWAPS_NONE}/dev/vda3 partition\t2097148\t0\t-2\n/swap.img file\t2097148\t0\t-3\n`,
  );
  assertEquals(await systemInstallSteps(ctx)[0].check(), { state: "done" });
});

test("swap check: a smaller active swap does not count; ours is added", async () => {
  const { r } = simHost();
  const small = `${SWAPS_NONE}/swap.img file\t2097148\t0\t-2\n`;
  r.files.set("/proc/swaps", small);
  const [swap] = systemInstallSteps(ctxFor(r));
  assertEquals(await swap.check(), {
    state: "needed",
    reason: "2048M of swap active, 4G wanted; /swapfile not active, not in /etc/fstab",
  });
  await swap.apply();
  assert(lines(r).includes("fallocate -l 4G /swapfile"));
});

test("swap: an active /swapfile n8c did not create is left alone, fstab included", async () => {
  const { r } = simHost();
  r.files.set(SWAP_FILE, "");
  r.files.set("/proc/swaps", SWAPS_ON);
  const ctx = ctxFor(r);
  const [swap] = systemInstallSteps(ctx);
  // Big enough: counts as done like any other swap; n8c does not adopt it.
  assertEquals(await swap.check(), { state: "done" });
  await assertRejects(
    () => swap.apply(),
    Error,
    "/swapfile is active but was not created by n8c",
  );
  assertEquals(r.files.get(FSTAB_PATH), FSTAB);
  assertFalse(await ctx.state.has("swap"));
  // Too small: n8c cannot add its own /swapfile next to it, and says so.
  r.files.set("/proc/swaps", `${SWAPS_NONE}/swapfile file\t1048572\t0\t-2\n`);
  await assertRejects(
    () => swap.check(),
    Error,
    "/swapfile is active but was not created by n8c (1024M, 4G wanted)",
  );
  assertEquals(r.files.get(FSTAB_PATH), FSTAB);
  assertEquals(r.calls, []);
});

test("swap: a refused swapon records nothing in the state file", async () => {
  const { r } = simHost({ swapAllowed: false });
  const ctx = ctxFor(r);
  await assertRejects(() => systemInstallSteps(ctx)[0].apply(), Error, "cannot turn on swap");
  assertFalse(await ctx.state.has("swap"));
  assertFalse(r.files.has(SWAP_FILE));
  // The next run is not refused by a leftover file: it tries again from scratch.
  r.calls = [];
  await assertRejects(() => systemInstallSteps(ctx)[0].apply(), Error, "cannot turn on swap");
  assertEquals(lines(r)[0], "fallocate -l 4G /swapfile");
});

test("swap: a failed mkswap removes the new file and records nothing", async () => {
  const { r } = simHost();
  r.on("mkswap /swapfile", {
    code: 1,
    stderr: "mkswap: error: swap area needs to be at least 40 KiB\n",
  });
  const ctx = ctxFor(r);
  await assertRejects(() => systemInstallSteps(ctx)[0].apply(), Error, "mkswap /swapfile exited 1");
  assertFalse(r.files.has(SWAP_FILE));
  assertFalse(await ctx.state.has("swap"));
});

// ------------------------------------------------------------------ Node.js

test("node check: needed when node is missing, done at the wanted major", async () => {
  const { r, sim } = simHost();
  const before = new Map(r.files);
  const node = systemInstallSteps(ctxFor(r))[1];
  assertEquals(await node.check(), {
    state: "needed",
    reason: "install Node.js 24 (n8n needs >=24.0.0)",
  });
  sim.node = "v24.11.1";
  assertEquals(await node.check(), { state: "done" });
  assertEquals(lines(r), ["node --version", "node --version"]);
  assertEquals(r.files, before); // nothing written
});

test("node check reads engines.node of the pinned version once", async () => {
  const { r } = simHost();
  let fetches = 0;
  const fetch = r.fetch.bind(r);
  r.fetch = (url, o) => {
    if (url === N8N_URL) fetches++;
    return fetch(url, o);
  };
  const node = systemInstallSteps(ctxFor(r))[1];
  await node.check();
  await node.check();
  assertEquals(fetches, 1);
});

test("node check refuses to replace an existing Node.js of another major", async () => {
  const { r } = simHost({ node: "v18.19.1" });
  const node = systemInstallSteps(ctxFor(r))[1];
  await assertRejects(
    () => node.check(),
    Error,
    "Node.js v18.19.1 is installed, but n8n 2.49.9 needs Node.js 24 (>=24.0.0); " +
      "install does not replace an existing Node.js",
  );
});

test("node check: the wanted major but too old for the range is needed", async () => {
  const { r } = simHost({ node: "v20.10.0" });
  r.responses.set(N8N_URL, { status: 200, body: '{"engines":{"node":">=20.19 <= 20.x"}}' });
  assertEquals(await systemInstallSteps(ctxFor(r))[1].check(), {
    state: "needed",
    reason: "Node.js v20.10.0 does not satisfy >=20.19 <= 20.x",
  });
});

test("node check fails clearly when engines.node cannot be read", async () => {
  const cases: [{ status: number; body: string }, string][] = [
    [{ status: 0, body: "connection refused" }, "connection refused"],
    [{ status: 500, body: "oops" }, "HTTP 500"],
    [{ status: 200, body: "<html>" }, "the answer is not JSON"],
    [{ status: 200, body: '{"name":"n8n"}' }, "it is missing"],
  ];
  for (const [res, why] of cases) {
    const { r } = simHost();
    r.responses.set(N8N_URL, res);
    await assertRejects(
      () => systemInstallSteps(ctxFor(r))[1].check(),
      Error,
      `cannot read engines.node of n8n 2.49.9 from ${N8N_URL}: ${why}`,
    );
  }
  const missing = simHost().r;
  missing.responses.set(N8N_URL, { status: 404, body: '"version not found: 2.49.9"' });
  await assertRejects(
    () => systemInstallSteps(ctxFor(missing))[1].check(),
    Error,
    "n8n 2.49.9 is not in the npm registry",
  );
  const { r } = simHost();
  r.responses.set(N8N_URL, { status: 200, body: '{"engines":{"node":"^20 || ^22"}}' });
  await assertRejects(
    () => systemInstallSteps(ctxFor(r))[1].check(),
    Error,
    'cannot read the Node.js version range "^20 || ^22"',
  );
});

test("node apply: CA bundle, NodeSource key, source, pin, apt install, record", async () => {
  const { r } = simHost({ caInstalled: false });
  const node = systemInstallSteps(ctxFor(r), APT)[1];
  await node.apply();
  assertEquals(lines(r), [
    "node --version",
    DPKG_CA,
    UPDATE,
    INSTALL_CA,
    UPDATE,
    INSTALL_NODE,
    "node --version",
  ]);
  const file = { mode: 0o644, owner: "root:root" };
  assertEquals(r.dirs.get("/etc/apt/keyrings"), { mode: 0o755, owner: "root:root" });
  assertEquals(r.files.get(NODESOURCE_KEYRING), NODESOURCE_KEY);
  assertEquals(r.fileOptions.get(NODESOURCE_KEYRING), file);
  assertEquals(
    r.files.get(NODESOURCE_LIST),
    "deb [signed-by=/etc/apt/keyrings/nodesource.asc] https://deb.nodesource.com/node_24.x nodistro main\n",
  );
  assertEquals(r.fileOptions.get(NODESOURCE_LIST), file);
  assertEquals(
    r.files.get(NODESOURCE_PIN),
    PIN,
  );
  assertEquals(r.fileOptions.get(NODESOURCE_PIN), file);
  assertEquals(JSON.parse(r.files.get(STATE_PATH)!).components.node, {
    installedAt: "2026-12-13T03:00:00.000Z",
  });
  assertEquals(await node.check(), { state: "done" });
});

/** What NodeSource's setup script writes, and an older form of it. */
const THEIRS = "Types: deb\nURIs: https://deb.nodesource.com/node_24.x\nSuites: nodistro\n" +
  "Components: main\nSigned-By: /usr/share/keyrings/nodesource.gpg\n";
const THEIR_LIST = "deb [signed-by=/usr/share/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main\n";

test("node: another apt source for NodeSource is refused before anything is written", async () => {
  for (
    const [path, text] of [
      ["/etc/apt/sources.list.d/nodesource.sources", THEIRS],
      ["/etc/apt/sources.list.d/other.sources", `Types: deb\nURIs: https://example.com/\n\n${THEIRS}`],
      ["/etc/apt/sources.list.d/node.list", THEIR_LIST],
      ["/etc/apt/sources.list", `# more\n${THEIR_LIST}`],
    ]
  ) {
    for (const node of [null, "v24.0.0"]) {
      const { r } = simHost({ node });
      r.responses.set(N8N_URL, { status: 200, body: '{"engines":{"node":">=24.11.0"}}' });
      r.files.set(path, text);
      const before = new Map(r.files);
      const step = systemInstallSteps(ctxFor(r), APT)[1];
      const problem = await nodeMajorProblem(r, "2.49.9");
      assert(problem !== null && problem.startsWith(`${path} already has apt get Node.js`), String(problem));
      assert(problem.includes("sudo apt-get install nodejs) to a release that n8n 2.49.9 takes"));
      await assertRejects(() => step.check(), Error, path);
      await assertRejects(() => step.apply(), Error, path);
      assertEquals(r.files, before);
      assertEquals(lines(r).filter((l) => l.startsWith("apt-get")), []);
    }
  }
});

test("node: an apt source for NodeSource that is not in the way is no problem", async () => {
  const sources = "/etc/apt/sources.list.d/nodesource.sources";
  // The right Node.js is there, so the step writes no source.
  const { r: ready } = simHost({ node: "v24.24.0" });
  ready.files.set(sources, THEIRS);
  assertEquals(await nodeMajorProblem(ready, "2.49.9"), null);
  assertEquals(await systemInstallSteps(ctxFor(ready), APT)[1].check(), { state: "done" });
  for (
    const [path, text] of [
      [sources, `Enabled: no\n${THEIRS}`],
      [sources, THEIRS.replace(/^/gm, "# ")],
      ["/etc/apt/sources.list.d/nodesource.list.save", THEIR_LIST],
      // NodeSource's older script writes the file at n8c's own path, which the step overwrites.
      [NODESOURCE_LIST, THEIR_LIST],
      [NODESOURCE_LIST, `deb [signed-by=${NODESOURCE_KEYRING}] https://deb.nodesource.com/node_22.x nodistro main\n`],
    ]
  ) {
    const { r } = simHost();
    r.files.set(path, text);
    assertEquals(await nodeMajorProblem(r, "2.49.9"), null, path);
    await systemInstallSteps(ctxFor(r), APT)[1].apply();
  }
});

test("node: a comment inside a source does not split it from its Enabled: no", async () => {
  const sources = "/etc/apt/sources.list.d/nodesource.sources";
  const off = "Types: deb\nEnabled: no\n  # off for now\nURIs: https://deb.nodesource.com/node_24.x\n";
  for (const text of [off, off.replaceAll("\n", "\r\n"), `${off}# the last line`]) {
    const { r } = simHost();
    r.files.set(sources, text);
    assertEquals(await nodeMajorProblem(r, "2.49.9"), null, JSON.stringify(text));
  }
  // The blank line before a comment still ends the stanza that is off.
  const { r } = simHost();
  r.files.set(sources, `Enabled: no\nURIs: https://example.com/\n\n# NodeSource\n${THEIRS}`);
  assert((await nodeMajorProblem(r, "2.49.9"))?.startsWith(sources));
});

test("node apply skips the CA bundle when it is installed", async () => {
  const { r } = simHost();
  await systemInstallSteps(ctxFor(r), APT)[1].apply();
  assertEquals(lines(r), ["node --version", DPKG_CA, UPDATE, INSTALL_NODE, "node --version"]);
});

test("node apply uses the major from engines.node in the apt source", async () => {
  const { r } = simHost({ nodeAfterInstall: "v22.21.0" });
  r.responses.set(N8N_URL, { status: 200, body: '{"engines":{"node":">=18.17 <= 22"}}' });
  await systemInstallSteps(ctxFor(r), APT)[1].apply();
  assert(r.files.get(NODESOURCE_LIST)!.includes("https://deb.nodesource.com/node_22.x "));
});

test("node apply refuses a NodeSource key with the wrong fingerprint and writes nothing", async () => {
  for (
    const body of [
      fakeKey(),
      armour(new Uint8Array([...dearmourBody(NODESOURCE_KEY), ...dearmourBody(fakeKey())])),
    ]
  ) {
    const { r } = simHost();
    r.responses.set(NODESOURCE_KEY_URL, { status: 200, body });
    const err = await assertRejects(() => systemInstallSteps(ctxFor(r), APT)[1].apply());
    assert(
      (err as Error).message.startsWith(
        `the NodeSource key from ${NODESOURCE_KEY_URL} has fingerprint `,
      ),
    );
    assert((err as Error).message.endsWith(`expected ${NODESOURCE_FINGERPRINT}`));
    assertFalse(r.files.has(NODESOURCE_KEYRING));
    assertFalse(r.files.has(NODESOURCE_LIST));
    assertFalse(lines(r).includes(INSTALL_NODE));
  }
});

test("node apply fails clearly when the key cannot be downloaded or read", async () => {
  const { r } = simHost();
  r.responses.set(NODESOURCE_KEY_URL, { status: 503, body: "" });
  await assertRejects(
    () => systemInstallSteps(ctxFor(r), APT)[1].apply(),
    Error,
    `cannot download the NodeSource key from ${NODESOURCE_KEY_URL}: HTTP 503`,
  );
  const { r: r2 } = simHost();
  r2.responses.set(NODESOURCE_KEY_URL, { status: 200, body: "<html>" });
  await assertRejects(
    () => systemInstallSteps(ctxFor(r2), APT)[1].apply(),
    Error,
    `the NodeSource key from ${NODESOURCE_KEY_URL} is unreadable: not an armoured OpenPGP public key`,
  );
});

test("node apply passes an apt failure on; node is recorded before apt runs", async () => {
  const { r } = simHost();
  r.on(INSTALL_NODE, { code: 100, stderr: "E: Unable to locate package nodejs\n" });
  const ctx = ctxFor(r);
  await assertRejects(
    () => systemInstallSteps(ctx, APT)[1].apply(),
    Error,
    `${INSTALL_NODE} exited 100 after 1 attempts: E: Unable to locate package nodejs`,
  );
  // A half-done apt run may leave a Node.js behind; the next run must know it is its own.
  assert(await ctx.state.has("node"));
});

test("node apply fails when the installed Node.js is missing or not what was wanted", async () => {
  const { r } = simHost({ nodeAfterInstall: "v22.21.0" });
  await assertRejects(
    () => systemInstallSteps(ctxFor(r), APT)[1].apply(),
    Error,
    "installed Node.js v22.21.0 does not satisfy >=24.0.0",
  );
  // Recorded anyway: n8c did install it.
  assert(await openState(r).has("node"));

  const { r: r2 } = simHost({ nodeAfterInstall: null });
  await assertRejects(
    () => systemInstallSteps(ctxFor(r2), APT)[1].apply(),
    Error,
    "node is missing after installing nodejs",
  );
});

// ------------------------------------------------------------------ whole run

test("a second run applies nothing", async () => {
  const { r } = simHost();
  const ctx = ctxFor(r);
  const first = await runSteps(systemInstallSteps(ctx, APT), { dryRun: false, log: ctx.log });
  assertEquals(first.map((s) => s.outcome), ["applied", "applied"]);
  const calls = r.calls.length;
  const files = new Map(r.files);
  const log = new MemoryLogger();
  const second = await runSteps(systemInstallSteps(ctx, APT), { dryRun: false, log });
  assertEquals(second.map((s) => s.outcome), ["skipped", "skipped"]);
  assertEquals(lines(r).slice(calls), ["node --version"]);
  assertEquals(r.files, files);
  assertEquals(log.lines, ["skip  swap file /swapfile (4G)", "skip  Node.js from NodeSource"]);
});

test("a dry run changes nothing and says what it would do", async () => {
  const { r } = simHost();
  const log = new MemoryLogger();
  const files = new Map(r.files);
  const ctx = ctxFor(r, log);
  const reports = await runSteps(systemInstallSteps(ctx, APT), { dryRun: true, log });
  assertEquals(reports.map((s) => s.outcome), ["would-apply", "would-apply"]);
  assertEquals(r.files, files);
  assertEquals(log.lines, [
    "would swap file /swapfile (4G): not active, not in /etc/fstab",
    "would Node.js from NodeSource: install Node.js 24 (n8n needs >=24.0.0)",
  ]);
});

test("readNodeRequirement gives the range and the major install picks", async () => {
  const { r } = simHost();
  assertEquals(await readNodeRequirement(r, "2.49.9"), { range: ">=24.0.0", major: 24 });
});

test("nodeUpdateAction installs nodejs again and checks the result against the range", async () => {
  const { r, sim } = simHost({ node: "v24.1.0", nodeAfterInstall: "v24.24.0" });
  const action = nodeUpdateAction(ctxFor(r), 24, ">=24.5", { attempts: 1, retryDelayMs: 0 });
  assertEquals(action.name, "Node.js: newest 24.x (n8n needs >=24.5)");
  await action.run();
  assertEquals(sim.node, "v24.24.0");
  assert(r.calls.some((c) => c.line === INSTALL_NODE));

  const stale = simHost({ node: "v24.1.0", nodeAfterInstall: "v24.2.0" }).r;
  await assertRejects(
    () => nodeUpdateAction(ctxFor(stale), 24, ">=24.5", { attempts: 1, retryDelayMs: 0 }).run(),
    Error,
    "Node.js v24.2.0 is installed now, which does not satisfy >=24.5",
  );
});

// ------------------------------------------------------------------ less common paths

test("swap: an unreadable /proc/swaps fails the check", async () => {
  const { r } = simHost();
  r.denied.add("/proc/swaps");
  await assertRejects(() => systemInstallSteps(ctxFor(r))[0].check(), Error);
});

test("swap: a refused swapon of n8c's existing /swapfile keeps the file", async () => {
  const { r } = simHost({ swapAllowed: false });
  const ctx = ctxFor(r);
  r.files.set(SWAP_FILE, "");
  await ctx.state.record("swap", ctx.now());
  const err = await assertRejects(() => systemInstallSteps(ctx)[0].apply(), Error);
  assert((err as Error).message.endsWith("set system.swapSize: 0 to skip the swap step"));
  assert(r.files.has(SWAP_FILE), "n8c's earlier file stays");
  assertFalse(lines(r).some((l) => l.startsWith("fallocate")));
});

/** One OpenPGP packet in the new format with the given length octets. */
function newPacket(tag: number, lengthOctets: number[], body: number[]): number[] {
  return [0xc0 | tag, ...lengthOctets, ...body];
}

test("primaryKeyFingerprints reads two- and five-octet lengths and skips other packets", async () => {
  const key = dearmourBody(fakeKey());
  const one = await primaryKeyFingerprints(fakeKey());
  const userId = new Array(200).fill(0x41);
  // 200 = ((192 - 192) << 8) + 8 + 192
  const twoOctet = newPacket(13, [192, 8], userId);
  const fiveOctet = newPacket(13, [255, 0, 0, 0, 3], [0x41, 0x42, 0x43]);
  const fps = await primaryKeyFingerprints(
    armour(new Uint8Array([...twoOctet, ...fiveOctet, ...key])),
  );
  assertEquals(fps, one);
});

test("primaryKeyFingerprints refuses damage it can name", async () => {
  const cases: [Uint8Array | string, string][] = [
    ["-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nAAAA\n", "not an armoured OpenPGP public key"],
    [
      "-----BEGIN PGP PUBLIC KEY BLOCK-----\n\n!!!!\n-----END PGP PUBLIC KEY BLOCK-----\n",
      "not an armoured OpenPGP public key",
    ],
    [new Uint8Array([0x00, 0x01]), "damaged OpenPGP public key"],
    [new Uint8Array(newPacket(6, [230], [4])), "damaged OpenPGP public key"],
    [new Uint8Array([0x9b, 4, 1, 2, 3]), "damaged OpenPGP public key"],
    [new Uint8Array(newPacket(6, [3], [3, 0, 0])), "unsupported OpenPGP key version 3"],
  ];
  for (const [input, want] of cases) {
    const text = typeof input === "string" ? input : armour(input);
    await assertRejects(() => primaryKeyFingerprints(text), Error, want);
  }
  assertEquals(await primaryKeyFingerprints(armour(new Uint8Array(newPacket(13, [1], [0x41])))), []);
  // Without the blank line that ends the armour headers, every line counts as a header.
  const noBlank = fakeKey().replace("-----\n\n", "-----\n");
  assertEquals(await primaryKeyFingerprints(noBlank), []);
});

test("node apply: a key without a primary key names none; a refused download names why", async () => {
  const { r } = simHost();
  r.responses.set(NODESOURCE_KEY_URL, {
    status: 200,
    body: armour(new Uint8Array(newPacket(13, [1], [0x41]))),
  });
  await assertRejects(
    () => systemInstallSteps(ctxFor(r), APT)[1].apply(),
    Error,
    `has fingerprint (none), expected ${NODESOURCE_FINGERPRINT}`,
  );
  const { r: r2 } = simHost();
  r2.responses.set(NODESOURCE_KEY_URL, { status: 0, body: "connection refused" });
  await assertRejects(
    () => systemInstallSteps(ctxFor(r2), APT)[1].apply(),
    Error,
    `cannot download the NodeSource key from ${NODESOURCE_KEY_URL}: connection refused`,
  );
});

test("node check: unreadable node --version output, and an unreadable pin file, fail", async () => {
  const { r } = simHost({ node: "v24" });
  await assertRejects(
    () => systemInstallSteps(ctxFor(r))[1].check(),
    Error,
    'cannot read the output of node --version: "v24"',
  );
  const { r: r2 } = simHost({ node: "v24.11.1" });
  r2.files.set(NODESOURCE_PIN, "x");
  r2.denied.add(NODESOURCE_PIN);
  await assertRejects(() => systemInstallSteps(ctxFor(r2))[1].check(), Error);
});

test("nodeUpdateAction fails when node is gone after the install", async () => {
  const { r } = simHost({ node: "v24.1.0", nodeAfterInstall: null });
  await assertRejects(
    () => nodeUpdateAction(ctxFor(r), 24, ">=24.5", APT).run(),
    Error,
    "node is missing after installing nodejs",
  );
});

test("node apply refuses a key file that apt would read another key from", async () => {
  // apt reads the first block that starts with "-----BEGIN", up to the first "-----END",
  // whatever follows on those lines; so the block checked here must be all there is.
  const block = fakeKey().replaceAll("BLOCK-----", "BLOCK-----#");
  const real = NODESOURCE_KEY;
  const bodies = [
    `${block}${real}`,
    `${real}${block}`,
    `${real}${fakeKey()}`,
    `some text\n${real}`,
    real.replace("\n\n", "\n \n"),
    real.replace("\n=wh5k", "\n =AAAA\n=wh5k"),
    real.replaceAll("\n", "\r\n"),
  ];
  for (const body of bodies) {
    const { r } = simHost();
    r.responses.set(NODESOURCE_KEY_URL, { status: 200, body });
    await assertRejects(
      () => systemInstallSteps(ctxFor(r), APT)[1].apply(),
      Error,
      `the NodeSource key from ${NODESOURCE_KEY_URL} is unreadable: `,
    );
    assertFalse(r.files.has(NODESOURCE_KEYRING));
    assertFalse(r.files.has(NODESOURCE_LIST));
  }
});
