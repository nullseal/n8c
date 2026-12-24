/**
 * What `adopt` reads and checks before it takes over a qdrant that somebody installed by hand: the running
 * process and its unit, the settings it runs with, its API key, and every place that n8c's qdrant uses.
 *
 * Secrets: the API key is kept in memory (`QdrantPlan.fresh.key`) for the one file that adopt writes. No
 * message, plan line or record holds it, nor the value of any other setting.
 */
import { posix } from "node:path";
import { parse } from "yaml";
import { type QdrantConfig, qdrantOf } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { freeKb, LONG_TIMEOUT_MS } from "../core/disk.ts";
import {
  type Listener,
  parseEnviron,
  parsePs,
  parseSsProcesses,
  type Proc,
} from "../core/host-probe.ts";
import type { Runner } from "../core/runner.ts";
import { OPERATOR_SECRETS_PATH, readOperatorSecrets } from "../core/secrets.ts";
import type { QdrantAdoption, StateStore } from "../core/state.ts";
import { UNIT_DIR } from "../core/systemd.ts";
import { EXACT_VERSION } from "../core/version.ts";
import { changedBySystemd } from "../modules/n8n.ts";
import { installedQdrantVersion, QDRANT_SHA256, QDRANT_UNIT } from "../modules/qdrant.ts";
import { readUnit } from "../modules/qdrant-target.ts";
import { parseProperties } from "../modules/system.ts";
import {
  QDRANT_BIN,
  QDRANT_CONFIG_DIR,
  QDRANT_ENV_PATH,
  QDRANT_HOME,
  QDRANT_KEY_PATH,
} from "../templates/qdrant.ts";
import { message } from "./adopt-common.ts";
import {
  environmentFiles,
  stampOf,
  under,
  unitFileProblems,
  unitFiles,
} from "./adopt-preflight.ts";
import { isRoot, spaceProblems } from "./backup.ts";
import { placeOf, readOwnedFile } from "./discover.ts";
import { preflight } from "./install.ts";
import { newerVersion } from "./restore.ts";

const SCOPE = "adopt takes over a qdrant from its release that a systemd unit runs";
const ALONE = "take the qdrant block out of the config to leave it alone";
export const QDRANT_UNIT_PATH = `${UNIT_DIR}/${QDRANT_UNIT}`;

/** The qdrant that runs on the host and is not n8c's. */
export interface HandQdrant {
  pid: number;
  /** What it listens on; empty when `ss` shows nothing. */
  listeners: Listener[];
}

export interface QdrantPlan {
  problems: string[];
  /** Set when there are no problems. */
  adoption?: QdrantAdoption;
  /** Set for a run that has yet to stop the old qdrant. */
  fresh?: {
    /** The key of the old qdrant; null when it has none. */
    key: string | null;
    /** The key that the secrets file gives a qdrant that has none. */
    chosenKey: string | null;
    /** The text of `adoption.files`, in the same order. */
    contents: string[];
    /** The names of the settings that n8c's qdrant does not get. */
    lost: string[];
    sizeKb: number;
  };
}

/** The program's own name first: a script or a container's shell is no qdrant. */
const isQdrant = (p: Proc) => /(^|\/)qdrant[^/]*$/.test(p.args.split(/\s+/)[0]);

/**
 * The qdrant that adopt is to take over: one runs, the config has the `qdrant` block, and n8c did not
 * install it. Null when any of that is not so. With several, the one on the config's port. `mark`: an
 * adoption of it has begun, and the state file has qdrant on the list from its first change on.
 */
export async function handQdrant(ctx: InstallContext, mark: QdrantAdoption | null): Promise<HandQdrant | null> {
  const { runner, cfg } = ctx;
  if (!cfg.qdrant || (mark === null && await ctx.state.has("qdrant"))) return null;
  const ps = await runner.run("ps", ["-eo", "pid=,args="]);
  const ss = await runner.run("ss", ["-Htlnp"]);
  const all = parseSsProcesses(ss.stdout);
  const found = parsePs(ps.stdout).filter(isQdrant).map((p) => ({
    pid: p.pid,
    listeners: all.filter((l) => l.pids.includes(p.pid)),
  }));
  const { httpPort } = cfg.qdrant;
  return found.find((q) => q.listeners.some((l) => l.port === httpPort)) ??
    found.find((q) => q.listeners.length > 0) ?? found[0] ?? null;
}

/** The unit file of a qdrant that is stopped, or null: such a one would be passed over for a new one. */
export async function stoppedQdrant(runner: Runner): Promise<string | null> {
  for (const name of await runner.listDir(UNIT_DIR)) {
    if (!name.endsWith(".service") || name === QDRANT_UNIT) continue;
    const path = `${UNIT_DIR}/${name}`;
    const text = await runner.readFile(path).catch(() => "");
    if (/^ExecStart=\W*(\S*\/)?qdrant[^/\s"]*("|\s|$)/m.test(text)) return path;
  }
  return null;
}

// ------------------------------------------------------------------ its settings

interface Settings {
  /** Every setting by its dotted name, as qdrant takes them together. */
  values: Map<string, unknown>;
  /** The config files that it reads. */
  files: string[];
}

/** `{ service: { http_port: 1 } }` -> `service.http_port`. */
function flatten(value: unknown, into: Map<string, unknown>, at: string[] = []): void {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) flatten(v, into, [...at, k]);
  } else into.set(at.join("."), value);
}

const YAML_FILE = /\.(ya?ml|json)$/;
const OTHER_FILE = /\.(toml|ini|ron|json5)$/;

/**
 * The settings of a running qdrant, as it puts them together itself (measured with 1.18.1): the files
 * `config/config`, `config/<RUN_MODE>` and `config/local` in its working folder, then the file of
 * `--config-path`, then the variables `QDRANT__…`; a later one wins.
 */
async function readSettings(
  runner: Runner,
  environ: Map<string, string>,
  configPath: string | null,
  cwd: string,
  problems: string[],
): Promise<Settings> {
  const values = new Map<string, unknown>();
  const files: string[] = [];
  const dir = posix.join(cwd, "config");
  const names = await runner.listDir(dir).catch(() => [] as string[]);
  const paths: string[] = [];
  for (const base of ["config", environ.get("RUN_MODE") || "development", "local"]) {
    for (const name of names.filter((n) => n.slice(0, n.lastIndexOf(".")) === base)) {
      if (YAML_FILE.test(name)) paths.push(posix.join(dir, name));
      else if (OTHER_FILE.test(name)) problems.push(otherFormat(posix.join(dir, name)));
    }
  }
  if (configPath !== null) {
    const path = posix.resolve(cwd, configPath);
    const there = await runner.exists(path)
      ? path
      : (await Promise.all([".yaml", ".yml", ".json"].map(async (x) =>
        await runner.exists(path + x) ? path + x : null
      ))).find((p) => p !== null);
    if (OTHER_FILE.test(path)) problems.push(otherFormat(path));
    else if (!there) {
      problems.push(`${path}, qdrant's config, is gone, so the old qdrant could not start again; put it back first`);
    } else paths.push(there);
  }
  for (const path of paths) {
    files.push(path);
    // A link is followed here, so that only what it leads to has to be a regular file.
    const real = (await runner.run("readlink", ["-f", path])).stdout.trim() || path;
    const read = await readOwnedFile(runner, real);
    if (read.kind !== "file") {
      problems.push(`${path}, qdrant's config, could not be read (${read.kind})`);
      continue;
    }
    try {
      flatten(parse(read.text, { merge: true, logLevel: "error" }) ?? {}, values);
    } catch {
      // The error quotes the file, which may hold the key.
      problems.push(`${path}, qdrant's config, could not be read as YAML`);
    }
  }
  for (const [name, value] of environ) {
    if (name.startsWith("QDRANT__")) values.set(name.slice(8).toLowerCase().replaceAll("__", "."), value);
  }
  return { values, files };
}

const otherFormat = (path: string) =>
  `${path}, a config that qdrant reads and adopt does not: write it as YAML, restart qdrant and run adopt again`;

const isOn = (v: unknown) => v === true || /^(true|1|yes|on)$/i.test(String(v));
const isSet = (v: unknown) => v !== undefined && v !== null && v !== "";

/** What n8c's qdrant cannot do for the clients of the old one: the setting, and why. */
const CANNOT: [string, (v: unknown) => boolean, string][] = [
  ["cluster.enabled", isOn, "qdrant runs as a cluster (cluster.enabled), and n8c ctl runs a single qdrant"],
  ["service.enable_tls", isOn, "qdrant serves TLS itself (service.enable_tls), and n8c ctl's answers plain HTTP on 127.0.0.1"],
  ["service.jwt_rbac", isOn, "clients may log in with JSON web tokens (service.jwt_rbac), which n8c ctl's qdrant does not take"],
  ["service.read_only_api_key", isSet, "qdrant has a second, read-only key (service.read_only_api_key), and n8c ctl's has one key only"],
  ["service.alt_api_key", isSet, "qdrant has a second key (service.alt_api_key), and n8c ctl's has one key only"],
  ["storage.snapshots_config.snapshots_storage", (v) => String(v).toLowerCase() === "s3",
    "qdrant keeps its snapshots in S3 (storage.snapshots_config), and adopt needs them in a folder of this host"],
];

/** What n8c's config sets itself, or what the plan says in a line of its own. */
const CARRIED = new Set([
  "log_level",
  "telemetry_disabled",
  "storage.storage_path",
  "storage.snapshots_path",
  "service.host",
  "service.http_port",
  "service.grpc_port",
  "service.api_key",
  "service.enable_static_content",
]);

// ------------------------------------------------------------------ the preflight

/** A state store that takes every part of the host for n8c's, as they will be. */
function takenState(state: StateStore): StateStore {
  const has: StateStore["has"] = async (c) => await state.has(c) || ["n8n", "postgres", "qdrant"].includes(c);
  return Object.assign(Object.create(state) as StateStore, { has });
}

/** The options of qdrant that change nothing about its data; any other could at the next start. */
const PLAIN_OPTIONS = new Set(["--disable-telemetry", "--stacktrace"]);

/** The path after `--config-path`, and the options that adopt does not take. */
function readOptions(args: string[]): { configPath: string | null; others: string[] } {
  let configPath: string | null = null;
  const others: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--config-path") configPath = args[++i] ?? null;
    else if (args[i].startsWith("--config-path=")) configPath = args[i].slice("--config-path=".length);
    else if (!PLAIN_OPTIONS.has(args[i])) others.push(args[i]);
  }
  return { configPath, others };
}

/**
 * The full preflight, for a run that has yet to stop the old qdrant. `mark` is the unfinished adoption that
 * an earlier run left in that state. `alone`: n8n is n8c's already, so nothing else looks at the host.
 */
export async function qdrantPreflight(
  ctx: InstallContext,
  hand: HandQdrant,
  mark: QdrantAdoption | null,
  { alone }: { alone: boolean },
): Promise<QdrantPlan> {
  const { runner, state } = ctx;
  const cfg = qdrantOf(ctx.cfg);
  if (!(await isRoot(runner))) return { problems: ["adopt must run as root (use sudo)"] };
  const problems: string[] = [];
  if (alone) problems.push(...await preflight({ ...ctx, state: takenState(state) }));
  const { pid } = hand;
  const refuse = (...more: string[]): QdrantPlan => ({ problems: [...new Set([...problems, ...more])] });

  const place = await placeOf(runner, pid, []);
  if (place.container) return refuse(`qdrant (pid ${pid}) runs in a container; ${SCOPE}; ${ALONE}`);
  const name = place.unit;
  if (name === null) {
    return refuse(`qdrant (pid ${pid}) is not run by a systemd unit; ${SCOPE}. Give it one, or ${ALONE}`);
  }
  const cgroup = await runner.readFile(`/proc/${pid}/cgroup`).catch(() => "");
  if (/\/user@\d+\.service\//.test(cgroup)) {
    return refuse(
      `qdrant (pid ${pid}) is run by ${name} of a user's own systemd; ${SCOPE}, a unit of the system. Give it ` +
        `one in ${UNIT_DIR}, or ${ALONE}`,
    );
  }
  // The name goes into the lines to run by hand as it is.
  if (!/^[A-Za-z0-9@._-]+\.service$/.test(name)) {
    return refuse(
      `qdrant's unit ${JSON.stringify(name)} has a unit name with other characters than letters, digits, ` +
        "@ . _ -; rename it first",
    );
  }
  if (name === QDRANT_UNIT) {
    return refuse(
      `qdrant is run by ${QDRANT_UNIT}, which is the name of n8c ctl's own unit; rename yours, for example ` +
        "with `sudo systemctl disable --now qdrant`, " +
        `\`sudo mv ${QDRANT_UNIT_PATH} ${UNIT_DIR}/qdrant-old.service\` (and its drop-ins, if it has any), ` +
        "`sudo systemctl daemon-reload` and `sudo systemctl enable --now qdrant-old`, check that qdrant " +
        "works, and run adopt again",
    );
  }
  const show = await runner.run("systemctl", [
    "show",
    name,
    "--property=LoadState,UnitFileState,FragmentPath,DropInPaths,EnvironmentFiles,TimeoutStopUSec,TimeoutStartUSec",
  ]);
  const p = parseProperties(show.stdout);
  if (p.LoadState !== "loaded" || !p.FragmentPath?.startsWith("/")) {
    return refuse(`qdrant (pid ${pid}) runs in ${name}, which is not a unit with a file on this host; ${SCOPE}`);
  }
  const unit = await unitFileProblems(runner, name, p, {
    program: "qdrant",
    two: "two qdrant would want the same ports",
  });
  problems.push(...unit.problems);
  // It is what a restore could run, and what takes the snapshot once the unit is stopped.
  const loader = await readUnit(runner, name, "taken over");
  if ("problem" in loader) return refuse(loader.problem);

  const environ = parseEnviron(await runner.readFile(`/proc/${pid}/environ`).catch(() => ""));
  const cwd = (await runner.run("readlink", [`/proc/${pid}/cwd`])).stdout.trim();
  if (environ.size === 0 || cwd === "") {
    return refuse(`the environment of qdrant (pid ${pid}) could not be read; run adopt again`);
  }
  const exe = (await runner.run("readlink", [`/proc/${pid}/exe`])).stdout.trim();
  if (exe.endsWith(" (deleted)")) {
    problems.push(
      `the program of ${name} was replaced since it started, so adopt does not know which qdrant would start ` +
        `now; run \`sudo systemctl restart ${name}\`, check that qdrant works, and run adopt again`,
    );
  }
  const program = loader.args.find((a) => !a.startsWith("--property="))!;
  const { configPath, others } = readOptions(loader.args.slice(loader.args.indexOf(program) + 1));
  if (others.length > 0) {
    problems.push(
      `ExecStart= of ${name} has more than --config-path after the program (${others[0]}), which can change ` +
        "the data at a start; take it out, restart qdrant and run adopt again",
    );
  }

  const settings = await readSettings(runner, environ, configPath, cwd, problems);
  const { values } = settings;
  for (const [key, bad, why] of CANNOT) {
    if (bad(values.get(key))) problems.push(`${why}; ${ALONE}`);
  }
  const folder = (key: string, standard: string) => {
    const v = values.get(key);
    return posix.resolve(cwd, isSet(v) ? String(v) : standard);
  };
  const storage = folder("storage.storage_path", "./storage");
  const snapshots = folder("storage.snapshots_path", "./snapshots");
  if (!(await runner.stat(`${storage}/collections`))?.isDirectory) {
    problems.push(`${storage} has no folder collections in it, so adopt does not know where qdrant keeps its data`);
  }
  if (!(await runner.stat(snapshots))?.isDirectory) {
    problems.push(`${snapshots}, where qdrant writes its snapshots, is not a folder; make it, for qdrant's user`);
  }

  const envFiles = environmentFiles(show.stdout);
  for (const f of envFiles) {
    if (f.optional || await runner.exists(f.path)) continue;
    problems.push(
      `${f.path}, from which ${name} reads qdrant's settings, is gone, so the old qdrant could not start ` +
        "again and there would be no way back; put it back first",
    );
  }
  const needs = [
    program,
    ...settings.files,
    ...envFiles.filter((f) => !f.optional).map((f) => f.path),
    `${storage}/collections`,
  ];
  // What an adoption left that was undone, or that this run goes on with, is adopt's own.
  const ours = mark !== null || await state.qdrantAdoptionUndoneAt() !== null;
  problems.push(...await placeProblems(runner, name, [...needs, snapshots], ours));
  const left = ours ? await installedQdrantVersion(runner) : null;
  if (left !== null && left !== cfg.version) {
    problems.push(
      `${QDRANT_BIN} is qdrant ${left}, left from an adopt that was undone; remove it, so that adopt can install ` +
        `qdrant ${cfg.version}`,
    );
  }

  const listens = await listenProblems(runner, hand, cfg);
  problems.push(...listens);
  const reachable = hand.listeners.some((l) => l.port === cfg.httpPort);
  let version = "";
  let key: { old: string | null; chosen: string | null } | null = null;
  let collections: string[] = [];
  // Without the port there is nobody to ask, and the port is the problem to solve first.
  if (reachable) {
    version = await runningVersion(runner, cfg.httpPort);
    problems.push(...await versionProblems(runner, cfg, version));
    const found = await keyOf(runner, cfg.httpPort, values.get("service.api_key"));
    if ("problem" in found) problems.push(found.problem);
    else ({ key, collections } = found);
  }
  if (problems.length > 0) return refuse();
  // Only a host that is fine otherwise is asked for its sizes.
  const sizeKb = await dataKb(runner, storage);
  if (sizeKb === null) return refuse(`the size of ${storage} could not be read; run adopt again`);
  const space = await spaceProblems(runner, await spaceNeeds(ctx, snapshots, sizeKb), "adopt");
  if (space.length > 0) return refuse(...space);

  const at = ctx.now();
  const copy = mark?.copy ?? `${ctx.cfg.backup.directory}/adopt-qdrant-${stampOf(at)}`;
  const files = (await unitFiles(runner, p)).map((f) => ({ ...f, kept: `${copy}/unit${f.path}` }));
  const contents: string[] = [];
  for (const f of files) contents.push(await runner.readFile(f.path));
  return {
    problems,
    adoption: {
      startedAt: mark?.startedAt ?? at.toISOString(),
      unit: name,
      enabled: p.UnitFileState === "enabled",
      files,
      needs,
      version,
      httpPort: cfg.httpPort,
      grpcPort: cfg.grpcPort,
      storage,
      snapshots,
      hadKey: key!.old !== null,
      stopMs: unit.stopMs,
      startMs: unit.startMs,
      copy,
      collections,
      stage: "prepare",
      loaded: false,
      undoing: false,
    },
    fresh: {
      key: key!.old,
      chosenKey: key!.chosen,
      contents,
      lost: [...values.keys()].filter((k) =>
        !CARRIED.has(k) && !CANNOT.some(([c]) => c === k) && isSet(values.get(k)) &&
        !(k === "service.static_content_dir" && cfg.webUi)
      ).sort(),
      sizeKb,
    },
  };
}

/**
 * The size of the data. The folder or its parts may be links to another disk, which `-L` follows. qdrant
 * runs and removes files of its own meanwhile: du then exits 1 and prints the size all the same.
 */
async function dataKb(runner: Runner, storage: string): Promise<number | null> {
  const { stdout } = await runner.run("du", ["-skL", storage], { timeoutMs: LONG_TIMEOUT_MS });
  const kb = Number(stdout.trim().split(/\s+/)[0] || NaN);
  return Number.isFinite(kb) ? kb : null;
}

/**
 * The disk that a take-over of `sizeKb` of data needs. Measured: a full snapshot is as big as the data, and
 * loading it takes up to 2.2 times the data beside the copy of the snapshot that it is read from.
 */
async function spaceNeeds(
  ctx: InstallContext,
  snapshots: string,
  sizeKb: number,
): Promise<[string, number][]> {
  const dir = ctx.cfg.backup.directory;
  const needs: [string, number][] = [[dir, sizeKb], [QDRANT_HOME, 4 * sizeKb]];
  // qdrant writes the snapshot in its own folder first.
  if ((await freeKb(ctx.runner, snapshots)).mount !== (await freeKb(ctx.runner, dir)).mount) {
    needs.push([snapshots, sizeKb]);
  }
  return needs;
}

/** What is in the places of n8c's qdrant already. */
async function placeProblems(
  runner: Runner,
  unit: string,
  used: string[],
  ours: boolean,
): Promise<string[]> {
  const places = [QDRANT_BIN, QDRANT_CONFIG_DIR, QDRANT_HOME, QDRANT_UNIT_PATH, `${QDRANT_UNIT_PATH}.d`];
  const out: string[] = [];
  for (const path of places) {
    // The old qdrant's own files there would be replaced, whoever else left something.
    const inUse = used.some((u) => under(u, path));
    const st = await runner.stat(path);
    const there = st !== null && (!st.isDirectory || (await runner.listDir(path)).length > 0);
    if (!inUse && (ours || !there)) continue;
    out.push(
      `${path} is there already, where n8c ctl puts its own qdrant; ` + (inUse
        ? `${unit} uses it: move the old qdrant's files to another place, change the unit and qdrant's ` +
          "config to it, restart qdrant, check that it works, and run adopt again"
        : "move it away when nothing needs it, and run adopt again"),
    );
  }
  return out;
}

/** The clients of the old qdrant must find n8c's where it was: 127.0.0.1 and the two ports. */
async function listenProblems(runner: Runner, hand: HandQdrant, cfg: QdrantConfig): Promise<string[]> {
  const { listeners, pid } = hand;
  const ports = [...new Set(listeners.map((l) => l.port))].sort((a, b) => a - b);
  if (ports.length === 0) {
    return [
      `qdrant (pid ${pid}) listens on no port that adopt can see; wait until it is ready and run adopt again`,
    ];
  }
  const out: string[] = [];
  if (!ports.includes(cfg.httpPort)) {
    out.push(
      `qdrant listens on port ${ports.join(", ")}, and qdrant.httpPort in the config is ${cfg.httpPort}; its ` +
        "clients use the first, so set qdrant.httpPort to its HTTP port. To have n8c install another qdrant " +
        "beside this one, adopt without the qdrant block first, then add it and run install",
    );
  } else {
    const others = ports.filter((port) => port !== cfg.httpPort);
    if (others.length > 0 && !others.includes(cfg.grpcPort)) {
      out.push(
        `qdrant's gRPC port is ${others.join(" or ")}, and qdrant.grpcPort in the config is ${cfg.grpcPort}; its ` +
          "clients use the first, so set qdrant.grpcPort to it",
      );
    } else if (others.length === 0) {
      const ss = parseSsProcesses((await runner.run("ss", ["-Htlnp"])).stdout);
      if (ss.some((l) => l.port === cfg.grpcPort)) {
        out.push(`port ${cfg.grpcPort} (qdrant.grpcPort) is in use by another program; set another one`);
      }
    }
  }
  const open = [...new Set(listeners.map((l) => l.address))].filter((a) => a !== "127.0.0.1");
  if (open.length > 0) {
    out.push(
      `qdrant listens on ${open.join(", ")}, and n8c ctl's listens on 127.0.0.1 only, so a client on another ` +
        "host would lose it; set service.host to 127.0.0.1 in qdrant's config, restart it, check that every " +
        `client still works, and run adopt again, or ${ALONE}`,
    );
  }
  return out;
}

/** The version that the running qdrant reports, which needs no key; "" when it gives none. */
async function runningVersion(runner: Runner, port: number): Promise<string> {
  const res = await runner.fetch(`http://127.0.0.1:${port}/`, { timeoutMs: 5000 });
  try {
    const { version } = JSON.parse(res.body);
    return EXACT_VERSION.test(version) ? version : "";
  } catch {
    return "";
  }
}

/**
 * qdrant's documentation has a snapshot restore into the same or the next minor version only. Measured:
 * 1.18.1 does not start on a snapshot of 1.12, and ignores parts of one of 1.15.
 */
async function versionProblems(runner: Runner, cfg: QdrantConfig, runs: string): Promise<string[]> {
  if (runs === "") {
    return ["adopt could not read the version of the running qdrant; wait until it is ready and run adopt again"];
  }
  const out: string[] = [];
  const both = `qdrant ${runs} runs here, and qdrant.version in the config is ${cfg.version}`;
  const [from, to] = [runs, cfg.version].map((v) => v.split(".").map(Number));
  if (newerVersion(runs, cfg.version)) {
    out.push(
      `${both}; a snapshot does not load into an older qdrant: set qdrant.version to ${runs}, or a later one ` +
        "of the same or the next minor version, and qdrant.sha256 to its digest",
    );
  } else if (from[0] !== to[0] || to[1] - from[1] > 1) {
    out.push(
      `${both}; a snapshot loads only into the same or the next minor version: upgrade the old qdrant one ` +
        "minor version at a time first, or set qdrant.version nearer to it, and qdrant.sha256 to its digest",
    );
  }
  const arch = (await runner.run("uname", ["-m"])).stdout.trim();
  const known = QDRANT_SHA256[cfg.version]?.[arch];
  if (known !== undefined && known !== cfg.sha256) {
    out.push(`qdrant.sha256 in the config is not the digest of qdrant ${cfg.version} for this host, ${known}`);
  }
  return out;
}

/**
 * The key that the running qdrant takes, tried on it: the one of its settings, or `qdrantApiKey` of the
 * secrets file, for a key that adopt does not find. A qdrant without a key gets that one, when it is there.
 */
async function keyOf(
  runner: Runner,
  port: number,
  setting: unknown,
): Promise<{ key: { old: string | null; chosen: string | null }; collections: string[] } | { problem: string }> {
  let given: string | null;
  try {
    given = (await readOperatorSecrets(runner)).qdrantApiKey ?? null;
  } catch (e) {
    return { problem: message(e) };
  }
  const ask = async (key: string | null): Promise<string[] | number> => {
    const res = await runner.fetch(`http://127.0.0.1:${port}/collections`, {
      ...(key === null ? {} : { headers: { "api-key": key } }),
      timeoutMs: 30_000,
    });
    if (res.status !== 200) return res.status;
    return (JSON.parse(res.body)?.result?.collections ?? []).map((c: { name: unknown }) => String(c.name)).sort();
  };
  const open = await ask(null);
  if (Array.isArray(open)) {
    const why = given === null ? null : keyTrouble(given, `qdrantApiKey in ${OPERATOR_SECRETS_PATH}`);
    return why ? { problem: why } : { key: { old: null, chosen: given }, collections: open };
  }
  if (open !== 401 && open !== 403) {
    return { problem: `qdrant gives ${open === 0 ? "no answer" : `HTTP ${open}`} to GET /collections; run adopt again` };
  }
  for (const key of [isSet(setting) ? String(setting) : null, given]) {
    // No header can carry another one, and the error would quote it.
    if (key === null || !/^[\x20-\x7e]+$/.test(key)) continue;
    const collections = await ask(key);
    if (!Array.isArray(collections)) continue;
    const why = keyTrouble(key, "qdrant's API key");
    return why ? { problem: why } : { key: { old: key, chosen: null }, collections };
  }
  return {
    problem: "qdrant needs an API key, and adopt did not find the one that it takes; put it into " +
      `${OPERATOR_SECRETS_PATH} as qdrantApiKey (root:root 600) and run adopt again`,
  };
}

/** Why a key would not reach n8c's qdrant as it is, through a file that systemd reads. */
function keyTrouble(key: string, what: string): string | null {
  if (/^[\x21-\x7e]+$/.test(key) && changedBySystemd(key).length === 0) return null;
  return `${what} has a space, a backslash or a quote at its start, with which it would not reach qdrant ` +
    `unchanged through ${QDRANT_ENV_PATH}; give qdrant another key, of letters and digits, restart it, give ` +
    "it to the clients and run adopt again";
}

/**
 * The preflight of a run that goes on after the old qdrant was stopped: its key is in n8c's file already,
 * and the config must still say what the first run compared.
 */
export async function qdrantResumeProblems(ctx: InstallContext, a: QdrantAdoption): Promise<string[]> {
  const { runner } = ctx;
  if (!(await isRoot(runner))) return ["adopt must run as root (use sudo)"];
  const back = "put it back, or go back with `sudo n8c ctl adopt --undo`";
  if (!ctx.cfg.qdrant) return [`the config has no qdrant block any more, and an adopt of qdrant has begun; ${back}`];
  const problems = await preflight({ ...ctx, state: takenState(ctx.state) });
  for (const name of ["httpPort", "grpcPort"] as const) {
    if (ctx.cfg.qdrant[name] === a[name]) continue;
    problems.push(`qdrant.${name} was ${a[name]} when the adopt began, and is ${ctx.cfg.qdrant[name]} now; ${back}`);
  }
  if (!(await runner.exists(QDRANT_KEY_PATH))) {
    problems.push(`${QDRANT_KEY_PATH} is missing, which the first run had written; go back with \`sudo n8c ctl adopt --undo\``);
  }
  return [...problems, ...await missing(runner, a)];
}

/** What the old qdrant needs and is no longer there. */
export async function missing(runner: Runner, a: QdrantAdoption): Promise<string[]> {
  const out: string[] = [];
  for (const path of [a.files[0].path, ...a.needs]) {
    if (!(await runner.exists(path))) out.push(`${path} is missing, which the old qdrant needs`);
  }
  return out;
}
