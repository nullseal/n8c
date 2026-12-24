import { aptInstall, type AptOptions, packageInstalled } from "../core/apt.ts";
import { type CheckItem, item } from "../core/check.ts";
import type { Action } from "../core/action.ts";
import type { InstallContext } from "../core/context.ts";
import { failure, runChecked } from "../core/exec.ts";
import type { Runner } from "../core/runner.ts";
import type { CheckResult, Step } from "../core/step.ts";
import { fstabSwapLine, nodesourceList, nodesourcePin } from "../templates/system.ts";
import { NotFoundError } from "../core/errors.ts";

export const SWAP_FILE = "/swapfile";
export const FSTAB_PATH = "/etc/fstab";
const PROC_SWAPS = "/proc/swaps";
/** fallocate, mkswap and swapon each get this long; none of them may hang install. */
const SWAP_CMD_TIMEOUT_MS = 5 * 60 * 1000;

export const NODESOURCE_KEY_URL = "https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key";
/** Primary key of the NodeSource repository ("NSolid <nsolid-gpg@nodesource.com>"). */
export const NODESOURCE_FINGERPRINT = "6F71F525282841EEDAF851B42F59B5F99B1BE0B4";
/** ASCII-armoured; apt reads `.asc` keyrings directly, so no gpg is needed. */
export const NODESOURCE_KEYRING = "/etc/apt/keyrings/nodesource.asc";
export const NODESOURCE_LIST = "/etc/apt/sources.list.d/nodesource.list";
export const NODESOURCE_PIN = "/etc/apt/preferences.d/nodesource";
/** Node.js majors install may choose, highest first. */
export const NODE_MAJORS = [24, 22, 20];
const FETCH_TIMEOUT_MS = 30_000;

export function npmVersionUrl(version: string): string {
  return `https://registry.npmjs.org/n8n/${version}`;
}

/**
 * Install steps for the host itself, in this order: the swap file, then Node.js.
 *
 * - Swap: when `system.swapSize` is not 0 and the host has less active swap than
 *   that, a swap file of that size (fallocate, mode 600, mkswap, swapon) added to
 *   `/etc/fstab` once. Records `swap` once the swap is on. A host that cannot turn
 *   on swap (a container) fails the step with a message that says to set
 *   `system.swapSize: 0`; the new file is removed and nothing is recorded.
 * - Node.js (decision 6): read `engines.node` of the pinned n8n version from the
 *   npm registry over HTTPS (`runner.fetch`); pick the highest of 20, 22, 24 that
 *   satisfies it. Install from NodeSource with the signing key (checked against
 *   NODESOURCE_FINGERPRINT) stored in a keyring file under `/etc/apt/keyrings`
 *   and the repository pinned to that origin; then `aptInstall(["nodejs"])`.
 *   Records `node`. An existing Node.js of another major is never replaced.
 *
 * `apt` exists so tests can retry apt without waiting.
 */
export function systemInstallSteps(ctx: InstallContext, apt: AptOptions = {}): Step[] {
  const steps: Step[] = [];
  if (ctx.cfg.system.swapSize !== 0) steps.push(swapStep(ctx, ctx.cfg.system.swapSize));
  steps.push(nodeStep(ctx, apt));
  return steps;
}

// ------------------------------------------------------------------ swap

/** True when `/proc/swaps` lists the file. */
export function swapListed(procSwaps: string, file: string): boolean {
  return procSwaps.split("\n").slice(1).some((l) => l.trim().split(/\s+/)[0] === file);
}

/** KiB of all active swap (files and partitions) in `/proc/swaps`. */
export function activeSwapKb(procSwaps: string): number {
  return procSwaps.split("\n").slice(1).reduce((sum, l) => {
    const size = Number(l.trim().split(/\s+/)[2]);
    return Number.isFinite(size) ? sum + size : sum;
  }, 0);
}

/** "4G" -> KiB. */
export function sizeKb(size: string): number {
  const n = Number(size.slice(0, -1));
  return n * { K: 1, M: 1024, G: 1024 * 1024 }[size.slice(-1) as "K" | "M" | "G"];
}

/**
 * /proc/swaps lists a swap area one header page short of its file or partition
 * (4194300 KiB for a 4 GiB /swap.img), and pages are up to 64 KiB; 1 MiB of
 * slack makes an existing swap of exactly the configured size count.
 */
const SWAP_SLACK_KB = 1024;

/** True when an uncommented fstab line mounts the file as swap. */
export function fstabHasSwap(fstab: string, file: string): boolean {
  return fstab.split("\n").some((l) => {
    const f = l.trim().split(/\s+/);
    return !f[0].startsWith("#") && f[0] === file && f[2] === "swap";
  });
}

async function readOrEmpty(runner: Runner, path: string): Promise<string> {
  try {
    return await runner.readFile(path);
  } catch (e) {
    if (e instanceof NotFoundError) return "";
    throw e;
  }
}

function swapStep(ctx: InstallContext, size: string): Step {
  const { runner } = ctx;
  const active = async () => swapListed(await readOrEmpty(runner, PROC_SWAPS), SWAP_FILE);
  const inFstab = async () => fstabHasSwap(await readOrEmpty(runner, FSTAB_PATH), SWAP_FILE);
  const timeout = { timeoutMs: SWAP_CMD_TIMEOUT_MS };

  const foreignActive = (kb: number) =>
    new Error(
      `${SWAP_FILE} is active but was not created by n8c (${Math.round(kb / 1024)}M, ` +
        `${size} wanted); n8c leaves it and ${FSTAB_PATH} alone. Make the swap big ` +
        `enough yourself or set system.swapSize: 0`,
    );

  /** fallocate, chmod, mkswap and swapon; a file this call created is removed again on failure. */
  async function turnOn(): Promise<void> {
    let created = false;
    if (await runner.exists(SWAP_FILE)) {
      if (!(await ctx.state.has("swap"))) {
        throw new Error(
          `${SWAP_FILE} exists but was not created by n8c; remove it or set system.swapSize: 0`,
        );
      }
    }
    try {
      if (!(await runner.exists(SWAP_FILE))) {
        // Root-only from the start: fallocate would make it 644, and a user who opened it before
        // the chmod could read what is swapped out later.
        await runner.createFile(SWAP_FILE, "", { mode: 0o600 });
        created = true;
        await runChecked(runner, "fallocate", ["-l", size, SWAP_FILE], timeout);
      }
      await runChecked(runner, "chmod", ["600", SWAP_FILE]);
      await runChecked(runner, "mkswap", [SWAP_FILE], timeout);
      const res = await runner.run("swapon", [SWAP_FILE], timeout);
      if (res.code !== 0 || res.timedOut) {
        throw new Error(
          `cannot turn on swap: ${failure("swapon", [SWAP_FILE], res)}; this host may not ` +
            `allow swap (for example a container): set system.swapSize: 0 to skip the swap step` +
            (created ? ` (${SWAP_FILE} was removed again)` : ""),
        );
      }
    } catch (e) {
      if (created) await runner.remove(SWAP_FILE).catch(() => {});
      throw e;
    }
    // Recorded only once the swap works, so a host that refuses swap keeps no record of it.
    // A run killed between fallocate and here leaves an unrecorded /swapfile, which the
    // next run refuses with a message that says to remove it.
    await ctx.state.record("swap", ctx.now());
  }

  return {
    name: `swap file ${SWAP_FILE} (${size})`,
    async check(): Promise<CheckResult> {
      const procSwaps = await readOrEmpty(runner, PROC_SWAPS);
      const ours = swapListed(procSwaps, SWAP_FILE);
      // Any active swap of at least the configured size (Ubuntu's /swap.img, a
      // partition, a /swapfile someone else made) is enough; n8c does not add a
      // second one, and never adopts a foreign /swapfile (no fstab line for it).
      const kb = activeSwapKb(procSwaps);
      const enough = kb + SWAP_SLACK_KB >= sizeKb(size);
      if (ours && !(await ctx.state.has("swap"))) {
        if (enough) return { state: "done" };
        throw foreignActive(kb);
      }
      if (!ours && enough) return { state: "done" };
      const missing: string[] = [];
      if (!ours) missing.push("not active");
      if (!(await inFstab())) missing.push(`not in ${FSTAB_PATH}`);
      if (missing.length === 0) return { state: "done" };
      const reason = missing.join(", ");
      if (ours || kb === 0) return { state: "needed", reason };
      return {
        state: "needed",
        reason: `${Math.round(kb / 1024)}M of swap active, ${size} wanted; ${SWAP_FILE} ${reason}`,
      };
    },
    async apply() {
      if (!(await active())) await turnOn();
      else if (!(await ctx.state.has("swap"))) {
        throw foreignActive(activeSwapKb(await readOrEmpty(runner, PROC_SWAPS)));
      }
      const fstab = await readOrEmpty(runner, FSTAB_PATH);
      if (!fstabHasSwap(fstab, SWAP_FILE)) {
        const sep = fstab === "" || fstab.endsWith("\n") ? "" : "\n";
        await runner.writeFile(FSTAB_PATH, `${fstab}${sep}${fstabSwapLine(SWAP_FILE)}\n`, {
          mode: 0o644,
          owner: "root:root",
        });
      }
    },
  };
}

// ------------------------------------------------------------------ Node.js version ranges

export type Version = [number, number, number];
type Op = ">=" | ">" | "<" | "<=";
interface Comparator {
  op: Op;
  v: Version;
}

/** "22", "22.16", "24.x", "20.19.0" -> the known numbers; null when not a version. */
function parsePartial(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length > 3) return null;
  const known: number[] = [];
  let wildcard = false;
  for (const p of parts) {
    if (/^\d+$/.test(p) && !wildcard) known.push(Number(p));
    else if (/^[xX*]$/.test(p)) wildcard = true;
    else return null; // not a number, or a number after a wildcard
  }
  return known;
}

function pad(known: number[]): Version {
  return [known[0] ?? 0, known[1] ?? 0, known[2] ?? 0];
}

/** The first version above every version that starts with `known`: 24 -> 25.0.0, 20.19 -> 20.20.0. */
function bump(known: number[]): Version {
  const v = pad(known);
  v[known.length - 1] += 1;
  for (let i = known.length; i < 3; i++) v[i] = 0;
  return v;
}

/**
 * Parse a Node.js `engines` range as n8n publishes it: space-separated
 * comparators (`>=`, `>`, `<`, `<=`, `=` or none) on full or partial versions,
 * for example `>=20.19 <= 24.x` or `>=22.16`. Throws on anything else
 * (`||`, `^`, `~`, hyphen ranges, prerelease tags) rather than guessing.
 */
export function parseNodeRange(range: string): Comparator[] {
  const bad = () => new Error(`cannot read the Node.js version range ${JSON.stringify(range)}`);
  const tokens = range.trim().replace(/(>=|<=|>|<|=)\s+/g, "$1").split(/\s+/);
  if (tokens.length === 1 && tokens[0] === "") throw bad();
  const out: Comparator[] = [];
  for (const token of tokens) {
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(token);
    const known = m ? parsePartial(m[2]) : null;
    if (!m || !known) throw bad();
    const op = m[1] ?? "=";
    if (known.length === 0) {
      if (op === "=" || op === ">=") continue; // "*" or ">=x": any version
      throw bad();
    }
    if (known.length === 3) {
      if (op === "=") out.push({ op: ">=", v: pad(known) }, { op: "<=", v: pad(known) });
      else out.push({ op: op as Op, v: pad(known) });
      continue;
    }
    switch (op) {
      case ">=":
        out.push({ op: ">=", v: pad(known) });
        break;
      case ">":
        out.push({ op: ">=", v: bump(known) });
        break;
      case "<":
        out.push({ op: "<", v: pad(known) });
        break;
      case "<=":
        out.push({ op: "<", v: bump(known) });
        break;
      default:
        out.push({ op: ">=", v: pad(known) }, { op: "<", v: bump(known) });
    }
  }
  return out;
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

export function satisfies(v: Version, range: string): boolean {
  return parseNodeRange(range).every(({ op, v: w }) => {
    const c = compare(v, w);
    return op === ">=" ? c >= 0 : op === ">" ? c > 0 : op === "<" ? c < 0 : c <= 0;
  });
}

/**
 * The highest of 20, 22, 24 whose newest release satisfies the range (NodeSource
 * installs the newest release of a major). Throws when none does.
 */
export function pickNodeMajor(range: string): number {
  const newest = 1e9;
  const major = NODE_MAJORS.find((m) => satisfies([m, newest, newest], range));
  if (major === undefined) {
    throw new Error(
      `no supported Node.js major (${NODE_MAJORS.join(", ")}) satisfies ${JSON.stringify(range)}`,
    );
  }
  return major;
}

/** "v24.11.1" -> [24, 11, 1]; null for anything else. */
export function parseNodeVersion(text: string): Version | null {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// ------------------------------------------------------------------ NodeSource key

function dearmor(text: string): Uint8Array {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const begin = lines.indexOf("-----BEGIN PGP PUBLIC KEY BLOCK-----");
  const end = lines.indexOf("-----END PGP PUBLIC KEY BLOCK-----");
  if (begin < 0 || end < begin) throw new Error("not an armoured OpenPGP public key");
  let i = begin + 1;
  while (i < end && lines[i] !== "") i++; // armour headers end at the first blank line
  const body = lines.slice(i + 1, end).filter((l) => l !== "" && !l.startsWith("="));
  try {
    return Uint8Array.from(atob(body.join("")), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("not an armoured OpenPGP public key");
  }
}

/**
 * Exactly one armoured public key block and nothing else. apt looks for the block in its own way
 * (the first line that starts with `-----BEGIN`, to the first that starts with `-----END`), so in
 * any other file it could trust another key than the one `primaryKeyFingerprints` reads.
 */
const ONE_KEY_BLOCK = new RegExp(
  "^-----BEGIN PGP PUBLIC KEY BLOCK-----\\n" +
    "(?:[A-Za-z]+: [^\\r\\n]*\\n)*\\n" + // armour headers, then a blank line
    "(?:[A-Za-z0-9+/]+={0,2}\\n)+(?:=[A-Za-z0-9+/]{4}\\n)?" + // the key, then its checksum
    "-----END PGP PUBLIC KEY BLOCK-----\\n*$",
);

/** Fingerprints (upper-case hex) of the primary public keys in an armoured key block. */
export async function primaryKeyFingerprints(armoured: string): Promise<string[]> {
  const bytes = dearmor(armoured);
  const bad = () => new Error("damaged OpenPGP public key");
  const out: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const h = bytes[i++];
    if (!(h & 0x80)) throw bad();
    let tag: number;
    let len: number;
    if (h & 0x40) {
      tag = h & 0x3f;
      const o = bytes[i++];
      if (o < 192) len = o;
      else if (o < 224) len = ((o - 192) << 8) + bytes[i++] + 192;
      else if (o === 255) {
        len = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
        i += 4;
      } else throw bad(); // partial lengths never occur in key material
    } else {
      tag = (h >> 2) & 0x0f;
      const n = [1, 2, 4][h & 3];
      if (n === undefined) throw bad();
      len = 0;
      for (let k = 0; k < n; k++) len = len * 256 + bytes[i++];
    }
    if (Number.isNaN(len) || i + len > bytes.length) throw bad();
    const body = bytes.subarray(i, i + len);
    i += len;
    if (tag !== 6) continue;
    if (body[0] !== 4) throw new Error(`unsupported OpenPGP key version ${body[0]}`);
    const data = new Uint8Array(3 + len);
    data.set([0x99, len >> 8, len & 0xff]);
    data.set(body, 3);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", data));
    out.push([...digest].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase());
  }
  return out;
}

// ------------------------------------------------------------------ Node.js

export interface NodeRequirement {
  range: string;
  major: number;
}

/**
 * `engines.node` of an n8n version from the npm registry, and the Node.js major install picks
 * for it. Throws a one-line reason: the version is not in the registry, the registry cannot be
 * reached, or no supported major satisfies the range.
 */
export async function readNodeRequirement(
  runner: Runner,
  version: string,
): Promise<NodeRequirement> {
  const url = npmVersionUrl(version);
  const res = await runner.fetch(url, { timeoutMs: FETCH_TIMEOUT_MS });
  const where = `engines.node of n8n ${version} from ${url}`;
  if (res.status === 404) throw new Error(`n8n ${version} is not in the npm registry`);
  if (res.status !== 200) {
    throw new Error(
      `cannot read ${where}: ${res.status === 0 ? res.body : `HTTP ${res.status}`}`,
    );
  }
  let range: unknown;
  try {
    range = (JSON.parse(res.body) as { engines?: { node?: unknown } })?.engines?.node;
  } catch {
    throw new Error(`cannot read ${where}: the answer is not JSON`);
  }
  if (typeof range !== "string") throw new Error(`cannot read ${where}: it is missing`);
  return { range, major: pickNodeMajor(range) };
}

/** The installed Node.js (`node --version`), or null when there is none. */
export async function installedNode(
  runner: Runner,
): Promise<{ text: string; v: Version } | null> {
  const res = await runner.run("node", ["--version"]);
  if (res.code !== 0) return null;
  const text = res.stdout.trim();
  const v = parseNodeVersion(text);
  if (!v) throw new Error(`cannot read the output of node --version: ${JSON.stringify(text)}`);
  return { text, v };
}

function otherMajor(cur: string, version: string, req: NodeRequirement): string {
  return `Node.js ${cur} is installed, but n8n ${version} needs Node.js ${req.major} ` +
    `(${req.range}); install does not replace an existing Node.js`;
}

/**
 * An apt source other than n8c's own that already names NodeSource, or null. A second one with
 * another key makes every `apt-get update` fail ("Conflicting values set for option Signed-By"), so
 * the Node.js step never writes its own beside it.
 */
async function foreignNodeSource(runner: Runner, version: string): Promise<string | null> {
  const dir = "/etc/apt/sources.list.d";
  const files = (await runner.listDir(dir)).filter((f) => /\.(list|sources)$/.test(f));
  for (const path of ["/etc/apt/sources.list", ...files.map((f) => `${dir}/${f}`)]) {
    // The step writes this file itself, over one that NodeSource's older script left there too.
    if (path === NODESOURCE_LIST || !(await runner.exists(path))) continue;
    // With its line break: an empty line in a comment's place would split the stanza of a .sources file.
    const text = (await runner.readFile(path)).replace(/^[ \t]*#.*(\r?\n|$)/gm, "");
    const active = text.split(/\n\s*\n/).some((s) =>
      s.includes("deb.nodesource.com") && !/^Enabled:\s*(no|false|off|0)\s*$/im.test(s)
    );
    if (!active) continue;
    return `${path} already has apt get Node.js from deb.nodesource.com, and a second source of n8c's ` +
      "would break apt-get update; either install or update Node.js from it yourself (sudo apt-get " +
      `update, sudo apt-get install nodejs) to a release that n8n ${version} takes, or remove that file`;
  }
  return null;
}

/**
 * Preflight: null when Node.js is missing or of the major the pinned n8n needs;
 * otherwise the same refusal the Node.js step gives. Reads the npm registry only
 * when a Node.js is installed. Also a NodeSource source of somebody else's that is in the step's way.
 */
export async function nodeMajorProblem(runner: Runner, version: string): Promise<string | null> {
  const cur = await installedNode(runner);
  if (!cur) return await foreignNodeSource(runner, version);
  const req = await readNodeRequirement(runner, version);
  if (cur.v[0] !== req.major) return otherMajor(cur.text, version, req);
  return satisfies(cur.v, req.range) ? null : await foreignNodeSource(runner, version);
}

function nodeStep(ctx: InstallContext, apt: AptOptions): Step {
  const { runner } = ctx;
  const version = ctx.cfg.n8n.version;
  let requirement: Promise<NodeRequirement> | undefined;
  const need = () => (requirement ??= readNodeRequirement(runner, version));

  /** True when n8c's apt pin file exists with other content than the template. */
  async function stalePin(): Promise<boolean> {
    try {
      return (await runner.readFile(NODESOURCE_PIN)) !== nodesourcePin();
    } catch (e) {
      if (e instanceof NotFoundError) return false;
      throw e;
    }
  }

  async function refuseForeignSource(): Promise<void> {
    const foreign = await foreignNodeSource(runner, version);
    if (foreign) throw new Error(foreign);
  }

  async function installRepository(major: number): Promise<void> {
    const key = await runner.fetch(NODESOURCE_KEY_URL, { timeoutMs: FETCH_TIMEOUT_MS });
    if (key.status !== 200) {
      throw new Error(
        `cannot download the NodeSource key from ${NODESOURCE_KEY_URL}: ${
          key.status === 0 ? key.body : `HTTP ${key.status}`
        }`,
      );
    }
    let fingerprints: string[];
    try {
      fingerprints = await primaryKeyFingerprints(key.body);
      if (!ONE_KEY_BLOCK.test(key.body)) throw new Error("not one plain armoured key block");
    } catch (e) {
      throw new Error(
        `the NodeSource key from ${NODESOURCE_KEY_URL} is unreadable: ${(e as Error).message}`,
      );
    }
    if (fingerprints.length !== 1 || fingerprints[0] !== NODESOURCE_FINGERPRINT) {
      throw new Error(
        `the NodeSource key from ${NODESOURCE_KEY_URL} has fingerprint ` +
          `${fingerprints.join(", ") || "(none)"}, expected ${NODESOURCE_FINGERPRINT}`,
      );
    }
    const file = { mode: 0o644, owner: "root:root" };
    await runner.mkdir("/etc/apt/keyrings", { mode: 0o755, owner: "root:root" });
    await runner.writeFile(NODESOURCE_KEYRING, key.body, file);
    await runner.writeFile(NODESOURCE_LIST, nodesourceList(major, NODESOURCE_KEYRING), file);
    await runner.writeFile(NODESOURCE_PIN, nodesourcePin(), file);
  }

  return {
    name: "Node.js from NodeSource",
    async check(): Promise<CheckResult> {
      const req = await need();
      const { range, major } = req;
      const cur = await installedNode(runner);
      if (!cur) {
        await refuseForeignSource();
        return { state: "needed", reason: `install Node.js ${major} (n8n needs ${range})` };
      }
      if (cur.v[0] !== major) throw new Error(otherMajor(cur.text, version, req));
      if (!satisfies(cur.v, range)) {
        await refuseForeignSource();
        return { state: "needed", reason: `Node.js ${cur.text} does not satisfy ${range}` };
      }
      if (await stalePin()) {
        return { state: "needed", reason: `${NODESOURCE_PIN} differs from the template` };
      }
      return { state: "done" };
    },
    async apply() {
      const { range, major } = await need();
      const cur0 = await installedNode(runner);
      if (cur0 && cur0.v[0] === major && satisfies(cur0.v, range)) {
        // Node.js is fine; only an older apt pin of n8c's needs the current one.
        if (await stalePin()) {
          await runner.writeFile(NODESOURCE_PIN, nodesourcePin(), {
            mode: 0o644,
            owner: "root:root",
          });
        }
        return;
      }
      await refuseForeignSource();
      // apt needs the CA bundle to reach the NodeSource repository over HTTPS.
      if (!(await packageInstalled(runner, "ca-certificates"))) {
        await aptInstall(runner, ["ca-certificates"], apt);
      }
      await installRepository(major);
      // Recorded first, so a Node.js that a failed apt run leaves behind counts as ours.
      await ctx.state.record("node", ctx.now());
      await aptInstall(runner, ["nodejs"], apt);
      const cur = await installedNode(runner);
      if (!cur) throw new Error("node is missing after installing nodejs");
      if (cur.v[0] !== major || !satisfies(cur.v, range)) {
        throw new Error(`installed Node.js ${cur.text} does not satisfy ${range}`);
      }
    },
  };
}

/**
 * Brings Node.js to the newest release of the installed major, for an n8n version whose range
 * the installed release does not satisfy: `aptInstall(["nodejs"])` from the NodeSource
 * repository install set up for that major, then the check that the result satisfies `range`.
 * Never another major (`upgrade` refuses that in its preflight).
 */
export function nodeUpdateAction(
  ctx: InstallContext,
  major: number,
  range: string,
  apt: AptOptions = {},
): Action {
  const { runner } = ctx;
  return {
    name: `Node.js: newest ${major}.x (n8n needs ${range})`,
    async run() {
      await aptInstall(runner, ["nodejs"], apt);
      const cur = await installedNode(runner);
      if (!cur) throw new Error("node is missing after installing nodejs");
      if (cur.v[0] !== major || !satisfies(cur.v, range)) {
        throw new Error(`Node.js ${cur.text} is installed now, which does not satisfy ${range}`);
      }
    },
  };
}

/** Parse "Key=value" lines, as printed by `systemctl show`. */
export function parseProperties(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1).trim();
  }
  return out;
}

export interface ServiceState {
  installed: boolean;
  active: boolean;
  enabled: boolean;
  restarts: number;
}

export async function serviceState(runner: Runner, unit: string): Promise<ServiceState> {
  const res = await runner.run("systemctl", [
    "show",
    unit,
    "--property=LoadState,ActiveState,UnitFileState,NRestarts",
  ]);
  if (res.code !== 0) return { installed: false, active: false, enabled: false, restarts: 0 };
  const p = parseProperties(res.stdout);
  return {
    installed: p.LoadState === "loaded",
    active: p.ActiveState === "active",
    enabled: p.UnitFileState === "enabled" || p.UnitFileState === "enabled-runtime",
    restarts: Number(p.NRestarts) || 0,
  };
}

export async function serviceCheck(runner: Runner, unit: string): Promise<CheckItem> {
  const s = await serviceState(runner, unit);
  const name = `service ${unit}`;
  if (!s.installed) return item(name, false, "not installed");
  const detail = `${s.active ? "active" : "not active"}, ${
    s.enabled ? "enabled" : "not enabled"
  }, ${s.restarts} restarts`;
  return item(name, s.active && s.enabled, detail);
}

/** Run a version command and report its first output line. */
export async function versionCheck(
  runner: Runner,
  name: string,
  cmd: string,
  args: string[],
): Promise<CheckItem> {
  const res = await runner.run(cmd, args);
  if (res.code !== 0) return item(`${name} version`, false, "not installed");
  const line = (res.stdout.trim() || res.stderr.trim()).split("\n")[0];
  return item(`${name} version`, true, line);
}

const MIN_AVAILABLE_MB = 256;
const MAX_USE_PERCENT = 90;

function meminfoKb(text: string, key: string): number {
  const m = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(text);
  return m ? Number(m[1]) : 0;
}

/** A df use column such as "9%"; null when the filesystem does not report one ("-"). */
function usePercent(col: string | undefined): number | null {
  return col !== undefined && /^\d+%$/.test(col) ? parseInt(col, 10) : null;
}

/** Second line of POSIX `df -P` output, split into columns. */
function dfColumns(stdout: string): string[] {
  return (stdout.trim().split("\n")[1] ?? "").trim().split(/\s+/);
}

export async function resourceChecks(runner: Runner, swapExpected: boolean): Promise<CheckItem[]> {
  const checks: CheckItem[] = [];

  let meminfo: string | null = null;
  try {
    meminfo = await runner.readFile("/proc/meminfo");
  } catch {
    meminfo = null;
  }
  if (meminfo === null) {
    checks.push(item("memory", false, "cannot read /proc/meminfo"));
    checks.push(item("swap", !swapExpected, "unknown"));
  } else {
    const totalMb = Math.round(meminfoKb(meminfo, "MemTotal") / 1024);
    const availMb = Math.round(meminfoKb(meminfo, "MemAvailable") / 1024);
    const swapMb = Math.round(meminfoKb(meminfo, "SwapTotal") / 1024);
    checks.push(
      item("memory", availMb >= MIN_AVAILABLE_MB, `${availMb} MB available of ${totalMb} MB`),
    );
    checks.push(item("swap", !swapExpected || swapMb > 0, swapMb > 0 ? `${swapMb} MB` : "none"));
  }

  const disk = await runner.run("df", ["-Pk", "/"]);
  if (disk.code !== 0) {
    checks.push(item("disk /", false, "cannot run df"));
  } else {
    const cols = dfColumns(disk.stdout);
    const use = usePercent(cols[4]);
    const freeGb = (Number(cols[3]) / 1048576).toFixed(1);
    checks.push(
      use === null
        ? item("disk /", true, "not reported")
        : item("disk /", use < MAX_USE_PERCENT, `${use}% used, ${freeGb}G free`),
    );
  }

  const inodes = await runner.run("df", ["-Pi", "/"]);
  if (inodes.code !== 0) {
    checks.push(item("inodes /", false, "cannot run df"));
  } else {
    const use = usePercent(dfColumns(inodes.stdout)[4]);
    checks.push(
      use === null
        ? item("inodes /", true, "not reported")
        : item("inodes /", use < MAX_USE_PERCENT, `${use}% used`),
    );
  }

  return checks;
}

export interface PortSpec {
  port: number;
  label: string;
  /** True for service ports that must not be reachable from the network. */
  loopbackOnly: boolean;
  /**
   * The one address the port must listen on, which replaces `loopbackOnly`. 127.0.0.1
   * keeps the loopback rule (any loopback address, as 0.2.0 accepted); any other address
   * must be the only listener.
   */
  address?: string;
}

/** Parse `ss -Htln` output into port -> listening hosts. */
export function parseListeners(text: string): Map<number, string[]> {
  const map = new Map<number, string[]>();
  for (const line of text.split("\n")) {
    const local = line.trim().split(/\s+/)[3];
    if (!local) continue;
    const idx = local.lastIndexOf(":");
    const port = Number(local.slice(idx + 1));
    if (idx < 0 || !Number.isInteger(port)) continue;
    const hosts = map.get(port) ?? [];
    hosts.push(local.slice(0, idx));
    map.set(port, hosts);
  }
  return map;
}

function isLoopback(host: string): boolean {
  return host.startsWith("127.") || host === "[::1]" || /^\[::ffff:127\./i.test(host);
}

export async function portChecks(runner: Runner, specs: PortSpec[]): Promise<CheckItem[]> {
  const res = await runner.run("ss", ["-Htln"]);
  if (res.code !== 0) return [item("ports", false, "cannot run ss")];
  const listeners = parseListeners(res.stdout);
  return specs.map((spec) => {
    const name = `port ${spec.port} (${spec.label})`;
    const hosts = listeners.get(spec.port) ?? [];
    if (hosts.length === 0) return item(name, false, "not listening");
    if (spec.address !== undefined) {
      const want = spec.address;
      const other = hosts.filter((h) => want === "127.0.0.1" ? !isLoopback(h) : h !== want);
      if (other.length > 0) {
        return item(name, false, `open on ${other.join(", ")}, config says ${want}`);
      }
      return item(name, true, `listening on ${hosts.join(", ")}`);
    }
    const exposed = hosts.filter((h) => !isLoopback(h));
    if (spec.loopbackOnly && exposed.length > 0) {
      return item(name, false, `open to the network on ${exposed.join(", ")}`);
    }
    return item(name, true, `listening on ${hosts.join(", ")}`);
  });
}
