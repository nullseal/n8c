/**
 * `n8c ctl discover`: reads the n8n stack that runs on this host, whoever installed it, and writes
 * an n8c config template. Read-only: it runs `ps`, `ss`, `systemctl show`, `nginx -T`, `uname`,
 * `readlink`, `stat`, `df` and `id`, reads files under `/proc`, and sends GET requests to qdrant. It never runs n8n
 * or qdrant.
 *
 * Secrets: n8n's environment holds the database password, the encryption key and the SMTP
 * password. `keep` takes only the KEPT keys and, for the SECRET keys, whether they are set.
 * `extraSettings` takes the settings the env file template does not write, and keeps only the
 * names of those that may be secrets; the rest is dropped where it is parsed.
 */
import { posix } from "node:path";
import { FILL_IN, handFolderProblems, isIPAddress, valueProblem } from "../core/config.ts";
import { looksSecret, settingProblem, withoutAdvice } from "../core/extra-env.ts";
import {
  type Listener,
  MEMORY_CAP_MIB,
  memorySuggestion,
  parseDotenv,
  parseEnviron,
  parsePs,
  parseSsProcesses,
  type Proc,
  sizeOfBytes,
  swapSizeOfKb,
  unitOfCgroup,
} from "../core/host-probe.ts";
import { type NginxConf, type NginxServer, parseNginxConf } from "../core/nginx-conf.ts";
import type { FileRead, Runner, RunResult } from "../core/runner.ts";
import { namesHere } from "../core/places.ts";
import { OPERATOR_SECRETS_PATH, secretSettingNames } from "../core/secrets.ts";
import { openState } from "../core/state.ts";
import { UNIT_DIR } from "../core/systemd.ts";
import { EXACT_VERSION } from "../core/version.ts";
import {
  QDRANT_DEFAULT_VERSION,
  QDRANT_SHA256,
  qdrantAsset,
  qdrantAssetUrl,
} from "../modules/qdrant.ts";
import { type ConfigRead, type QdrantFolder, qdrantFolders } from "../modules/qdrant-folders.ts";
import {
  handQdrant,
  qdrantBackupProblems,
  qdrantRestoreProblems,
  unitRestoreProblem,
} from "../modules/qdrant-target.ts";
import { activeSwapKb, parseProperties } from "../modules/system.ts";
import { configTemplate } from "../templates/config.ts";
import { templateSetting } from "../templates/n8n.ts";
import { qdrantUnit } from "../templates/qdrant.ts";
import { parseOsRelease, SUPPORTED } from "./install.ts";
import { AlreadyExistsError } from "../core/errors.ts";

export type Value = string | number | boolean;

/** One value of the template: found on the host, a default to check, or open. */
export type Field =
  | { state: "found"; value: Value; from: string }
  | { state: "check"; value: Value; why: string }
  | { state: "open"; why: string };

export interface Draft {
  n8n: {
    version: Field;
    domain: Field;
    port: Field;
    listenAddress: Field;
    memoryHigh: Field;
    memoryMax: Field;
    smtp: { host: Field; port: Field; user: Field; sender: Field; ssl: Field } | null;
    /** Why there is no smtp block, when there is none. */
    smtpNote: string;
    /** The `n8n.env` block: settings the env file template does not write, sorted by name. */
    env: Record<string, Field>;
  };
  postgres: { database: Field; user: Field };
  qdrant: { version: Field; sha256: Field; httpPort: Field; grpcPort: Field };
  nginx: { certificate: Field; certificateKey: Field; clientMaxBodySize: Field } | null;
  /** Why there is no nginx block, when there is none. */
  nginxNote: string;
  system: { swapSize: Field };
  backup: {
    directory: Field;
    /** The qdrant that runs here and that n8c did not install; the `qdrant` block is then a comment. */
    qdrant: HandQdrant | null;
  };
  /** Why there is no `backup.qdrant`, or what n8c could not do with the one there is; else empty. */
  qdrantNote: string;
  /** Lines for the header: what was found, what n8c does not support, what to do next. */
  notes: string[];
}

type HandQdrant = Record<"unit" | "httpPort" | "storagePath" | "snapshotsPath", Field>;

const found = (value: Value, from: string): Field => ({ state: "found", value, from });
const check = (value: Value, why: string): Field => ({ state: "check", value, why });
const open = (why: string): Field => ({ state: "open", why });

/** The keys of n8n's environment that discover keeps; every other key is dropped unread. */
const KEPT = [
  "N8N_HOST",
  "N8N_PORT",
  "N8N_LISTEN_ADDRESS",
  "N8N_EDITOR_BASE_URL",
  "N8N_WEBHOOK_URL",
  "WEBHOOK_URL",
  "DB_TYPE",
  "DB_POSTGRESDB_HOST",
  "DB_POSTGRESDB_DATABASE",
  "DB_POSTGRESDB_USER",
  "N8N_EMAIL_MODE",
  "N8N_SMTP_HOST",
  "N8N_SMTP_PORT",
  "N8N_SMTP_USER",
  "N8N_SMTP_SENDER",
  "N8N_SMTP_SSL",
  "N8N_USER_FOLDER",
  "HOME",
  "EXECUTIONS_MODE",
  "N8N_CONFIG_FILES",
];
/** Secret keys: discover keeps only whether each is set, directly or as a `_FILE` variable. */
const SECRET = ["N8N_ENCRYPTION_KEY", "DB_POSTGRESDB_PASSWORD", "N8N_SMTP_PASS"];

export interface Env {
  /** KEPT keys: the value and where it was read. */
  values: Map<string, { value: string; from: string }>;
  /** SECRET keys that are set. */
  secrets: Set<string>;
  /** KEPT keys given as `<KEY>_FILE`, which discover does not read. */
  fileKeys: string[];
}

/** The KEPT and SECRET parts of environments, the first source winning (dotenv never overrides). */
function keep(sources: [Map<string, string>, string][]): Env {
  const env: Env = { values: new Map(), secrets: new Set(), fileKeys: [] };
  for (const [vars, from] of sources) {
    for (const key of KEPT) {
      const value = vars.get(key);
      if (value !== undefined && !env.values.has(key)) env.values.set(key, { value, from });
      if (vars.has(`${key}_FILE`) && !env.fileKeys.includes(key)) env.fileKeys.push(key);
    }
    for (const key of SECRET) {
      if (vars.has(key) || vars.has(`${key}_FILE`)) env.secrets.add(key);
    }
  }
  return env;
}

/** Variables of a process that n8n reads; a process has many that are no settings of n8n. */
export const N8N_PREFIX = new RegExp(
  "^(N8N_|DB_|EXECUTIONS_|GENERIC_|WEBHOOK_|QUEUE_|NODE_FUNCTION_|NODES_|CREDENTIALS_|" +
    "WORKFLOWS_|EXTERNAL_|CODE_|LANGCHAIN_|VUE_APP_)",
);
const N8N_EXACT = [
  "TZ",
  "NODE_OPTIONS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
];

/** Whether the value is an address that carries a user or password; a proxy may omit `://`. */
export function hasUserInfo(name: string, value: string): boolean {
  return /:\/\/[^/?#\s]*@/.test(value) || (/^https?_proxy$/i.test(name) && value.includes("@"));
}

interface Extras {
  /** The settings to write, with where each was read. */
  values: Map<string, { value: string; from: string }>;
  /** Names only, of settings whose values may be secrets. */
  secretNames: string[];
  addressNames: string[];
  /** Settings the config would refuse, with why. */
  refused: [string, string][];
}

const noExtras = (): Extras => ({
  values: new Map(),
  secretNames: [],
  addressNames: [],
  refused: [],
});

/**
 * n8n's settings that the env file template does not write: every name of its `.env`, and of
 * its environment those that n8n reads. The environment wins, as it does for n8n.
 */
function extraSettings(
  environ: [Map<string, string>, string],
  dotenv: [Map<string, string>, string],
): Extras {
  const extras = noExtras();
  const names = new Set([
    ...dotenv[0].keys(),
    ...[...environ[0].keys()].filter((n) => N8N_PREFIX.test(n) || N8N_EXACT.includes(n)),
  ]);
  for (const name of [...names].sort()) {
    if (templateSetting(name)) continue;
    const [vars, from] = environ[0].has(name) ? environ : dotenv;
    const value = vars.get(name)!;
    // The whole check of the config, or the template would be one that the config refuses.
    const refused = settingProblem(name, value);
    if (refused) extras.refused.push([name, refused]);
    else if (looksSecret(name)) extras.secretNames.push(name);
    else if (hasUserInfo(name, value)) extras.addressNames.push(name);
    else extras.values.set(name, { value, from });
  }
  return extras;
}

/** The `n8n.env` fields and the header lines about what was left out of them. */
async function extraFields(
  runner: Runner,
  extras: Extras,
  notes: string[],
): Promise<Record<string, Field>> {
  const held = extras.values.size + extras.secretNames.length + extras.addressNames.length > 0
    ? await secretSettingNames(runner)
    : [];
  if (held === null) {
    notes.push(
      `discover could not read ${OPERATOR_SECRETS_PATH}, so check that n8n.env holds none of ` +
        "its secrets.",
    );
  }
  const there = new Set(held);
  const already = [...extras.values.keys(), ...extras.secretNames, ...extras.addressNames]
    .filter((n) => there.has(n)).sort();
  const put = `in ${OPERATOR_SECRETS_PATH} (root, mode 600) under \`n8nEnv\``;
  const secret = extras.secretNames.filter((n) => !there.has(n));
  if (secret.length > 0) {
    notes.push(
      "n8n also has settings whose names look like secrets; discover does not write their " +
        `values. Put each ${put}: ${secret.join(", ")}.`,
    );
  }
  const address = extras.addressNames.filter((n) => !there.has(n));
  if (address.length > 0) {
    notes.push(
      `${address.join(", ")} ${address.length === 1 ? "holds" : "hold"} an address with a user ` +
        `or password, which discover does not write. Put each ${put}.`,
    );
  }
  if (already.length > 0) {
    notes.push(
      `${already.join(", ")} ${already.length === 1 ? "is" : "are"} in ${OPERATOR_SECRETS_PATH} ` +
        `under \`n8nEnv\`, so ${already.length === 1 ? "it is" : "they are"} left out of n8n.env.`,
    );
  }
  for (const [name, why] of extras.refused) {
    notes.push(`${name} is left out of n8n.env: it ${withoutAdvice(why)}.`);
  }
  return Object.fromEntries(
    [...extras.values].filter(([name]) => !there.has(name))
      .map(([name, v]) => [name, found(v.value, v.from)]),
  );
}

/** `name` in folder `dir`, without a double slash when `dir` is `/`. */
function under(dir: string, name: string): string {
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

/** How long each command discover runs may take before it is stopped. */
const COMMAND_TIMEOUT_MS = 10_000;

/** Runs a command with discover's timeout; one that is stopped is named in the notes. */
async function runTimed(
  runner: Runner,
  cmd: string,
  args: string[],
  notes: string[],
): Promise<RunResult> {
  const res = await runner.run(cmd, args, { timeoutMs: COMMAND_TIMEOUT_MS });
  if (res.timedOut) {
    notes.push(
      `\`${[cmd, ...args].join(" ")}\` did not finish within ${COMMAND_TIMEOUT_MS / 1000} ` +
        "seconds and was stopped; discover went on without what it shows.",
    );
  }
  return res;
}

/** The output of a command that ran to the end and exited 0, else null. */
async function output(
  runner: Runner,
  cmd: string,
  args: string[],
  notes: string[],
): Promise<string | null> {
  const res = await runTimed(runner, cmd, args, notes);
  return res.code === 0 && !res.timedOut ? res.stdout : null;
}

async function readText(runner: Runner, path: string): Promise<string | null> {
  try {
    return await runner.readFile(path);
  } catch {
    return null;
  }
}

/** The most discover reads of a file in n8n's folders (`.env`, `package.json`). */
const OWNED_FILE_MAX_BYTES = 1024 * 1024;

/** Why a file in n8n's folders was not read, after its path. */
const NOT_READ: Record<Exclude<FileRead["kind"], "file" | "missing">, string> = {
  "too large": "is larger than 1 MiB",
  "timed out": `could not be read within ${COMMAND_TIMEOUT_MS / 1000} seconds`,
  changed: "changed while discover read it",
  symlink: "is a symbolic link",
  fifo: "is a FIFO",
  device: "is a device",
  socket: "is a socket",
  directory: "is a folder",
  other: "is not a regular file",
};

type OwnedRead = FileRead | { kind: "unreadable"; error: string };

/**
 * A file in a folder that n8n's user may own, where root must not follow a link or open a FIFO
 * or device: read only as a regular file of at most 1 MiB. A read that fails gives the error's
 * name.
 */
export async function readOwnedFile(runner: Runner, path: string): Promise<OwnedRead> {
  try {
    return await runner.readRegularFile(path, OWNED_FILE_MAX_BYTES, {
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
  } catch (e) {
    return { kind: "unreadable", error: e instanceof Error ? e.name : String(e) };
  }
}

/** "main" for the n8n server (`n8n`, `n8n start`), "queue" for a worker or webhook process. */
export function n8nRole(args: string): "main" | "queue" | null {
  const words = args.split(/\s+/);
  const at = words.findIndex((w) => /(^|\/)n8n(\.js)?$/.test(w));
  if (at < 0 || at > 1 || (at === 1 && !/(^|\/)node(js)?$/.test(words[0]))) return null;
  const command = words[at + 1];
  if (command === undefined || command === "start") return "main";
  if (command === "worker" || command === "webhook") return "queue";
  return null;
}

/** How `ss` shows a listener on every interface. */
export const ALL = new Set(["*", "0.0.0.0", "[::]"]);
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Where a listener can be reached from this host: its address, or 127.0.0.1 for all. */
function reachable(address: string): string {
  return ALL.has(address) ? "127.0.0.1" : address;
}

export interface N8nFacts {
  pid: number | null;
  /** How the process runs, for the notes: "the systemd unit n8n.service", "a container", … */
  how: string;
  container: boolean;
  unit: string | null;
  env: Env;
  extras: Extras;
  version: Field;
  /** npm's folder of the running n8n; null when it was not read, or is only a guess. */
  packageDir: string | null;
  /** Every n8n that may be the running one: only guesses when `packageDir` is null. */
  packages: { path: string; version: string }[];
  /** The folders in which discover looks for n8n when nothing names the script that runs. */
  candidates: string[];
  /** The working folder of the process, or null when it could not be read. */
  cwd: string | null;
  port: number;
  portField: Field;
  /** The address n8n listens on as `ss` shows it, or null when not seen. */
  listenAddress: string | null;
  /** n8n's `.env` is there but discover did not read it: a setting it lacks may be set there. */
  envUnread: boolean;
  /** `ps` gave no answer, so whether n8n runs is not known. */
  unseen: boolean;
}

/**
 * Where the n8n process runs: its systemd unit, and whether it is in a container other than the
 * one discover runs in. A container has a PID namespace of its own; a systemd service has not. When
 * the namespaces cannot be read, the cgroup path decides.
 */
export async function placeOf(
  runner: Runner,
  pid: number,
  notes: string[],
): Promise<{ unit: string | null; container: boolean }> {
  const cgroup = unitOfCgroup(await readText(runner, `/proc/${pid}/cgroup`) ?? "");
  const ns = async (proc: string) =>
    (await output(runner, "readlink", [`/proc/${proc}/ns/pid`], notes))?.trim() || null;
  const theirs = await ns(String(pid));
  const ours = await ns("self");
  const container = theirs !== null && ours !== null ? theirs !== ours : cgroup.container;
  return { unit: container ? null : cgroup.unit, container };
}

/**
 * The folder that holds n8n's `.n8n`, as n8n takes it; null when that is the working folder and `cwd`
 * is not known. systemd sets HOME only for a unit with `User=`, and n8n never looks into the passwd
 * file. An empty variable counts as set for n8n, and an empty folder is the working one. The root
 * folder is "", so that a path can follow it.
 */
export function n8nUserFolder(
  get: (name: string) => string | undefined,
  cwd: string | null,
): string | null {
  const folder = (get("N8N_USER_FOLDER") ?? get("HOME")) || cwd;
  return folder === null ? null : folder.replace(/\/+$/, "");
}

/** The words of a command line that name n8n's script with a path. */
const scriptsIn = (line: string) =>
  line.split(/[\s'";&|()]+/).filter((w) => /\/n8n(\.js)?$/.test(w));

const ENV_PREFIX = /^(\S*\/)?env(\s+(-[iS]|--|[A-Za-z_]\w*=\S*))*\s+/;
const SHELL_TEXT = /^(?:\S*\/)?(?:ba|da|z|k)?sh(?:\s+-o\s+\w+|\s+-[a-z]+)*?\s+-[a-z]*c\s+["']?(.*)$/;
const BARE_COMMAND =
  /(^|[;&|({]|\b(then|else|do)\s)\s*((exec|command|nohup|[A-Za-z_]\w*=\S*)\s+)*n8n(?=$|[\s;&|)"'])/;

/**
 * Whether the command line of a unit has `env` or a shell run the bare command `n8n`, which they look up
 * in the PATH they give it. Any other word `n8n` may be a user or an argument; npx and npm look into the
 * project's own folder first, and systemd looks up the program of a unit in a list of its own.
 */
function runsBareN8n(argv: string): boolean {
  const line = argv.replace(ENV_PREFIX, "");
  if (line !== argv && /^n8n(\s|$)/.test(line)) return true;
  return BARE_COMMAND.test(SHELL_TEXT.exec(line)?.[1] ?? "");
}

/**
 * The program `n8n` that the process `pid` finds in its PATH, or null when that is not sure: root may see
 * one that the user of the process cannot reach, and what a PATH without absolute folders means depends
 * on where the process was. Without a PATH each program has another list of its own.
 */
async function n8nInPath(
  runner: Runner,
  pid: number,
  path: string | undefined,
  real: (path: string) => Promise<string | null>,
): Promise<string | null> {
  const stat = (p: string) => runner.stat(p).catch(() => null);
  const user = (await stat(`/proc/${pid}`))?.owner;
  const reachable = async (file: string) => {
    for (let p = file; p !== "/"; p = posix.dirname(p)) {
      const st = await stat(p);
      if (st === null || (user !== "root" && st.owner !== user && !(st.mode & 0o001))) return false;
    }
    return true;
  };
  for (const dir of (path ?? "").split(":")) {
    if (!dir.startsWith("/")) return null;
    const file = posix.join(dir, "n8n");
    const st = await stat(file);
    if (!st?.isFile || !(st.mode & 0o111)) continue;
    const target = await real(file);
    return target !== null && await reachable(file) && await reachable(target) ? file : null;
  }
  return null;
}

/**
 * npm's folder of the n8n whose script the process runs, or null. n8n sets its process title, which
 * replaces the command line in `ps` and in `/proc`, so what started it is asked too: a shell leaves
 * the program's path in `_`, and the unit has it in `ExecStart=`, or a bare `n8n` for the PATH.
 */
async function packageOfScript(
  runner: Runner,
  p: { pid: number; args: string; environ: Map<string, string>; unit: string | null; cwd: string | null },
  candidates: string[],
  notes: string[],
): Promise<{ path: string; version: string } | null> {
  const real = async (path: string) =>
    (await output(runner, "readlink", ["-f", path], notes))?.trim() || null;
  const packageOf = async (script: string) => {
    if (!script.startsWith("/") && p.cwd === null) return null;
    let dir = posix.dirname(await real(posix.resolve(p.cwd ?? "/", script)) ?? "/");
    for (; dir !== "/"; dir = posix.dirname(dir)) {
      const version = await packageVersion(runner, `/proc/${p.pid}/root${dir}/package.json`);
      if (version) return { path: dir, version };
    }
    return null;
  };
  const execStart = async () => {
    if (p.unit === null) return [];
    const shown = await output(runner, "systemctl", ["show", p.unit, "--property=ExecStart"], notes);
    const lines = [...(shown ?? "").matchAll(/argv\[\]=(.*?) ; ignore_errors=/g)].map((m) => m[1]);
    const scripts = lines.flatMap(scriptsIn);
    if (!lines.some(runsBareN8n)) return scripts;
    const inPath = await n8nInPath(runner, p.pid, p.environ.get("PATH"), real);
    // A path beside a bare `n8n` that leads nowhere does not say which of the two is the server.
    return inPath === null ? [] : [...scripts, inPath];
  };
  for (
    const scripts of [() => scriptsIn(p.args), () => scriptsIn(p.environ.get("_") ?? ""), execStart]
  ) {
    const found = new Map<string, string>();
    for (const script of await scripts()) {
      const pkg = await packageOf(script);
      if (pkg) found.set(pkg.path, pkg.version);
    }
    if (found.size !== 1) continue;
    const [[path, version]] = found;
    // A folder behind a link keeps the name by which n8c ctl looks for its own n8n.
    for (const c of candidates) if (await real(c) === path) return { path: c, version };
    return { path, version };
  }
  return null;
}

export async function readN8n(
  runner: Runner,
  procs: Proc[] | null,
  listeners: Listener[],
  notes: string[],
): Promise<N8nFacts> {
  if (procs === null) return await unseenN8n(runner, notes);
  const mains = procs.filter((p) => n8nRole(p.args) === "main");
  const workers = procs.some((p) => n8nRole(p.args) === "queue");
  const queueNote = (env: Env) => {
    const mode = env.values.get("EXECUTIONS_MODE");
    const why = mode?.value === "queue" ? [`EXECUTIONS_MODE is queue in ${mode.from}`] : [];
    if (workers) why.push("worker or webhook processes");
    else if (why.length > 0) why.push("its workers may run on other hosts");
    if (why.length === 0) return;
    notes.push(`n8n runs in queue mode here (${why.join("; ")}); n8c runs n8n as one process.`);
  };
  if (mains.length > 1) {
    notes.push(
      `${mains.length} n8n processes run here (pids ${mains.map((p) => p.pid).join(", ")}); ` +
        `the values below are those of pid ${mains[0].pid}.`,
    );
  }
  const none: Env = { values: new Map(), secrets: new Set(), fileKeys: [] };
  if (mains.length === 0) {
    queueNote(none);
    for (const path of ["/usr/lib/node_modules/n8n", "/usr/local/lib/node_modules/n8n"]) {
      const v = await packageVersion(runner, `${path}/package.json`);
      if (v) {
        notes.push(
          `n8n ${v} is installed in ${path} but does not run; start it and run ` +
            "discover again to read its settings.",
        );
        return facts(null, found(v, `${path}/package.json (n8n is not running)`));
      }
    }
    notes.push(
      "No running n8n was found (no `n8n` or `n8n start` process); start it and run " +
        "discover again, or fill in the n8n values.",
    );
    return facts(null, open("no running n8n was found; put the exact n8n version here"));
  }

  const pid = mains[0].pid;
  const cgroup = await placeOf(runner, pid, notes);
  const cwd = (await output(runner, "readlink", [`/proc/${pid}/cwd`], notes))?.trim() || null;
  const where = cgroup.container ? " in the container" : "";
  const how = cgroup.container
    ? "in a container"
    : cgroup.unit
    ? `as the systemd unit ${cgroup.unit}`
    : `as process ${pid}, outside a systemd service`;
  const environ = parseEnviron(await readText(runner, `/proc/${pid}/environ`) ?? "");
  const dotenvPath = cwd ? under(cwd, ".env") : null;
  const dotenvRead = await readOwnedFile(runner, `/proc/${pid}/cwd/.env`);
  const envUnread = dotenvRead.kind !== "file" && dotenvRead.kind !== "missing";
  if (dotenvRead.kind !== "file" && dotenvRead.kind !== "missing") {
    const why = dotenvRead.kind === "unreadable"
      ? `could not be read (${dotenvRead.error})`
      : NOT_READ[dotenvRead.kind];
    notes.push(
      `${dotenvPath ?? "The .env in n8n's working folder"}${where}, which n8n reads at start, ` +
        `${why}; discover did not read it, so check the values below against it.`,
    );
  }
  const dotenv = parseDotenv(dotenvRead.kind === "file" ? dotenvRead.text : "");
  const sources: [[Map<string, string>, string], [Map<string, string>, string]] = [
    [environ, cgroup.unit ? `the environment of ${cgroup.unit}` : `n8n's environment${where}`],
    [dotenv, `${dotenvPath ?? ".env"}${where}, which n8n reads at start`],
  ];
  const env = keep(sources);
  const extras = extraSettings(...sources);
  queueNote(env);

  // Where nothing names the script: npm's global folder next to node, and its usual places.
  const exe = (await output(runner, "readlink", [`/proc/${pid}/exe`], notes))?.trim()
    .replace(/ \(deleted\)$/, "");
  const prefix = exe ? /^(.*)\/bin\/[^/]+$/.exec(exe)?.[1] : undefined;
  const candidates = [
    ...(prefix !== undefined ? [`${prefix}/lib/node_modules/n8n`] : []),
    "/usr/lib/node_modules/n8n",
    "/usr/local/lib/node_modules/n8n",
    ...(cwd ? [under(cwd, "node_modules/n8n")] : []),
  ].filter((p, i, all) => all.indexOf(p) === i);
  // In a container, links lead to other places than they do here.
  const own = cgroup.container ? null : await packageOfScript(
    runner,
    { pid, args: mains[0].args, environ, unit: cgroup.unit, cwd },
    candidates,
    notes,
  );
  const packages: N8nFacts["packages"] = own ? [own] : [];
  for (const path of own ? [] : candidates) {
    const v = await packageVersion(runner, `/proc/${pid}/root${path}/package.json`);
    if (v) packages.push({ path, version: v });
  }
  const agree = packages.length > 0 && packages.every((p) => p.version === packages[0].version);
  // The n8n that runs may be in none of these folders. adopt takes over no container.
  const sure = agree && (own !== null || cgroup.container);
  const version: Field = sure
    ? found(packages[0].version, `${packages[0].path}/package.json${where}`)
    : agree
    ? check(
      packages[0].version,
      `a guess: neither n8n's command line nor its unit names the script that n8n runs (pid ${pid}), ` +
        `and this is the n8n in ${packages.map((p) => p.path).join(" and ")}; look which n8n it starts`,
    )
    : packages.length > 0
    ? open(
      `n8n runs (pid ${pid}) but discover could not tell which of these it is: ` +
        `${packages.map((p) => `${p.version} in ${p.path}`).join(", ")}; put the exact version of ` +
        "the running n8n here",
    )
    : open(
      `n8n runs (pid ${pid}) but discover read no package.json of n8n in ${candidates.join(", ")}; ` +
        "put the exact n8n version here",
    );

  const portText = env.values.get("N8N_PORT");
  const port = portText && /^\d+$/.test(portText.value) ? Number(portText.value) : 5678;
  const listener = listeners.find((l) => l.port === port && l.pids.includes(pid));
  const portField = listener
    ? found(port, "the port n8n listens on (ss)")
    : portText
    ? found(port, `N8N_PORT in ${portText.from}`)
    : envUnread
    ? check(
      5678,
      "N8N_PORT is not set in n8n's environment, and discover did not read n8n's .env; n8n's " +
        "default is 5678",
    )
    : check(5678, "N8N_PORT is not set, so n8n uses its default 5678");
  return {
    ...facts(pid, version),
    how,
    container: cgroup.container,
    unit: cgroup.unit,
    packageDir: sure ? packages[0].path : null,
    packages,
    candidates,
    cwd,
    env,
    extras,
    port,
    portField,
    listenAddress: listener?.address ?? null,
    envUnread,
    unseen: false,
  };

  function facts(pid: number | null, version: Field): N8nFacts {
    return {
      pid,
      how: "",
      container: false,
      unit: null,
      env: none,
      extras: noExtras(),
      version,
      packageDir: null,
      packages: [],
      candidates: [],
      cwd: null,
      port: 5678,
      portField: check(5678, "n8n's default port"),
      listenAddress: null,
      envUnread: false,
      unseen: false,
    };
  }
}

/** When `ps` gave no answer: whether n8n runs is not known, only whether it is installed. */
async function unseenN8n(runner: Runner, notes: string[]): Promise<N8nFacts> {
  const unseen = "discover could not see whether n8n runs, as `ps` gave no answer";
  let version: Field = open(`${unseen}; put the exact n8n version here`);
  for (const path of ["/usr/lib/node_modules/n8n", "/usr/local/lib/node_modules/n8n"]) {
    const v = await packageVersion(runner, `${path}/package.json`);
    if (v) {
      notes.push(
        `n8n ${v} is installed in ${path}; discover could not see whether it runs, as \`ps\` ` +
          "gave no answer. Run discover again once it does, to read n8n's settings.",
      );
      version = check(v, `${path}/package.json; ${unseen}`);
      break;
    }
  }
  if (version.state === "open") {
    notes.push(`${unseen}; run discover again once it does, or fill in the n8n values.`);
  }
  return {
    pid: null,
    how: "",
    container: false,
    unit: null,
    env: { values: new Map(), secrets: new Set(), fileKeys: [] },
    extras: noExtras(),
    version,
    packageDir: null,
    packages: [],
    candidates: [],
    cwd: null,
    port: 5678,
    portField: check(5678, "n8n's default port"),
    listenAddress: null,
    envUnread: false,
    unseen: true,
  };
}

async function packageVersion(runner: Runner, path: string): Promise<string | null> {
  const read = await readOwnedFile(runner, path);
  if (read.kind !== "file") return null;
  const text = read.text;
  try {
    const pkg = JSON.parse(text);
    return pkg?.name === "n8n" && typeof pkg.version === "string" &&
        EXACT_VERSION.test(pkg.version)
      ? pkg.version
      : null;
  } catch {
    return null;
  }
}

interface NginxFacts {
  block: Draft["nginx"];
  note: string;
  serverName: string | null;
  /** Why the server may not be n8n's, or its values incomplete; empty when it is sure. */
  doubts: string[];
}

/** The host and port of each target of a `proxy_pass` URL, through an upstream when it names one. */
function proxyTargets(conf: NginxConf, proxyPass: string): [string, number][] {
  const m = /^https?:\/\/([^/]+)/.exec(proxyPass);
  if (!m) return [];
  return (conf.upstreams.get(m[1]) ?? [m[1]]).flatMap((target) => {
    const hp = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(target);
    return hp ? [[hp[1], Number(hp[2] ?? 80)] as [string, number]] : [];
  });
}

/**
 * The nginx block from the server that proxies to n8n. Of several, the one with `domain` (from
 * n8n's settings) in its `server_name` wins; otherwise the first with a certificate, and the values
 * are a `check`.
 */
async function readNginx(
  runner: Runner,
  n8n: N8nFacts,
  domain: string | null,
  notes: string[],
): Promise<NginxFacts> {
  const res = await runTimed(runner, "nginx", ["-T"], notes);
  const absent = (note: string): NginxFacts => ({
    block: null,
    note,
    serverName: null,
    doubts: [],
  });
  if (res.timedOut) {
    return absent(
      "`nginx -T` did not finish, so discover could not tell whether nginx proxies to n8n. " +
        "The nginx block is left out; add it by hand if n8c should run nginx for n8n here.",
    );
  }
  if (res.code === 127) {
    return absent(
      "No nginx runs on this host, so the nginx block is left out: n8c then " +
        "installs no nginx and an nginx on another host terminates TLS. To have n8c ctl install " +
        "nginx here, add the nginx block of the example config.",
    );
  }
  if (res.code !== 0) {
    const failed = `\`nginx -T\` failed (exit ${res.code}): nginx's config test did not pass`;
    notes.push(`${failed}; the nginx values were not read.`);
    return absent(
      `${failed}, so discover could not tell whether nginx proxies to n8n. The nginx block is ` +
        "left out; add it by hand if n8c should run nginx for n8n here.",
    );
  }
  if (res.stdout.trim() === "") {
    notes.push(
      "nginx is installed but `nginx -T` printed no config; the nginx values were not " +
        "read.",
    );
    return absent(
      "`nginx -T` printed no config, so the nginx block is left out; add it by hand " +
        "if n8c should run nginx here.",
    );
  }
  const conf = parseNginxConf(res.stdout);
  const hosts = new Set(["127.0.0.1", "localhost", "[::1]", "0.0.0.0"]);
  if (n8n.listenAddress && IPV4.test(n8n.listenAddress)) hosts.add(n8n.listenAddress);
  const proxies = (s: NginxServer) =>
    s.proxyPasses.some((p) =>
      proxyTargets(conf, p).some(([host, port]) => hosts.has(host) && port === n8n.port)
    );
  const servers = conf.servers.filter(proxies);
  const unread = conf.problems.length > 0
    ? `discover could not read all of nginx's config (${conf.problems.join("; ")})`
    : null;
  if (unread && servers.length > 0) {
    notes.push(`${unread}; the nginx values below may be incomplete.`);
  }
  if (servers.length === 0 && unread) {
    notes.push(`${unread}.`);
    return absent(
      `discover could not tell whether an nginx server proxies to n8n on port ${n8n.port}: ` +
        `${conf.problems.join("; ")}. The nginx block is left out; add it by hand if n8c ` +
        "should run nginx for n8n here.",
    );
  }
  const variable = conf.servers.flatMap((s) => s.proxyPasses).find((p) => p.includes("$"));
  if (servers.length === 0 && variable !== undefined) {
    return absent(
      `discover could not tell whether an nginx server proxies to n8n on port ${n8n.port}: ` +
        `proxy_pass ${variable} names its target with a variable. The nginx block is left out; ` +
        "add it by hand if n8c should run nginx for n8n here.",
    );
  }
  if (servers.length === 0) {
    return absent(
      `nginx runs on this host, but none of its servers proxies to n8n on port ` +
        `${n8n.port}; the nginx block is left out. Add it if n8c should run nginx for n8n here.`,
    );
  }
  const named = domain === null
    ? []
    : servers.filter((s) => s.serverNames.some((n) => n.toLowerCase() === domain.toLowerCase()));
  const pool = named.length > 0 ? named : servers;
  const server = pool.find((s) => s.sslCertificate) ?? pool[0];
  const name = named.length > 0
    ? domain
    : server.serverNames.find((n) => valueProblem(["n8n", "domain"], n) === null) ?? null;
  const at = `the nginx server${name ? ` for ${name}` : ""} that proxies to n8n`;
  const taken = `so the first${server.sslCertificate ? " with a certificate" : ""} was taken: ` +
    "check that it is n8n's";
  const unsure = named.length > 0
    ? null
    : domain !== null
    ? `no server that proxies to n8n is named ${domain}, ${taken}`
    : servers.length > 1
    ? `${servers.length} servers proxy to n8n and n8n's settings give no domain, ${taken}`
    : null;
  const doubts = [unsure, unread].filter((d) => d !== null);
  const fromServer = (value: Value, from: string): Field =>
    doubts.length > 0 ? check(value, `${from}; ${doubts.join("; ")}`) : found(value, from);
  const noTls = "the nginx server that proxies to n8n has no ssl_certificate (it serves plain " +
    "http); n8c's nginx needs a certificate and its key: put their absolute paths here";
  const size = server.clientMaxBodySize
    ? fromServer(server.clientMaxBodySize.toLowerCase(), `client_max_body_size of ${at}`)
    : conf.httpClientMaxBodySize
    ? fromServer(
      conf.httpClientMaxBodySize.toLowerCase(),
      "client_max_body_size of nginx's http block",
    )
    : check(
      "16m",
      "nginx sets no client_max_body_size, so its default of 1m applies; 16m is n8c's default",
    );
  notes.push(
    unsure
      ? `nginx proxies to n8n; discover took the server${name ? ` for ${name}` : ""}, which may ` +
        "not be n8n's; n8c writes its own server block from the nginx values below."
      : `nginx proxies to n8n${name ? ` for ${name}` : ""}; n8c writes its own server ` +
        "block from the nginx values below.",
  );
  return {
    block: {
      certificate: server.sslCertificate
        ? fromServer(server.sslCertificate, `ssl_certificate of ${at}`)
        : open(noTls),
      certificateKey: server.sslCertificateKey
        ? fromServer(server.sslCertificateKey, `ssl_certificate_key of ${at}`)
        : open(noTls),
      clientMaxBodySize: size,
    },
    note: "",
    serverName: name,
    doubts,
  };
}

function listenField(n8n: N8nFacts, withNginx: boolean): Field {
  const seen = n8n.listenAddress;
  if (withNginx) {
    return seen === "127.0.0.1" ? found("127.0.0.1", "the address n8n listens on (ss)") : check(
      "127.0.0.1",
      `n8n listens on ${
        seen === null ? "an address discover did not see" : ALL.has(seen) ? "all interfaces" : seen
      } here; with the nginx ` +
        "block n8c keeps n8n on 127.0.0.1, where its nginx proxies to",
    );
  }
  if (seen !== null) {
    if (ALL.has(seen)) {
      return check(
        "0.0.0.0",
        "n8n listens on all interfaces here (ss); install and status warn about 0.0.0.0. Put " +
          "the host's private address here when a proxy on another host reaches n8n",
      );
    }
    if (seen === "[::1]") return check("127.0.0.1", "n8n listens on [::1] here; n8c uses IPv4");
    if (IPV4.test(seen)) return found(seen, "the address n8n listens on (ss)");
    return open(
      `n8n listens on ${seen} here, an IPv6 address; n8c's n8n listens on a ` +
        "literal IPv4 address: put one here",
    );
  }
  const fromEnv = n8n.env.values.get("N8N_LISTEN_ADDRESS");
  if (fromEnv && IPV4.test(fromEnv.value)) {
    return found(fromEnv.value, `N8N_LISTEN_ADDRESS in ${fromEnv.from}`);
  }
  return check(
    "127.0.0.1",
    n8n.container
      ? "n8n runs in a container; the address it is published on was not read"
      : "the address n8n listens on was not seen; 127.0.0.1 keeps n8n on this host only",
  );
}

/**
 * `n8n.domain` from n8n's settings: `N8N_HOST`, else the host of the first URL setting. localhost
 * and IP addresses are skipped; `skipped` says which settings were, for the comment.
 */
function domainFromEnv(n8n: N8nFacts): { field: Field | null; skipped: string[] } {
  const skipped: string[] = [];
  const host = n8n.env.values.get("N8N_HOST");
  if (host && host.value !== "") {
    if (host.value !== "localhost" && !isIPAddress(host.value)) {
      return { field: found(host.value, `N8N_HOST in ${host.from}`), skipped };
    }
    skipped.push(
      `N8N_HOST is ${host.value} in ${host.from}` +
        (host.value === "localhost" ? "" : ", an IP address, not a host name"),
    );
  }
  const addresses: string[] = [];
  let field: Field | null = null;
  for (const key of ["N8N_EDITOR_BASE_URL", "N8N_WEBHOOK_URL", "WEBHOOK_URL"]) {
    const url = n8n.env.values.get(key);
    if (!url || field) continue;
    try {
      const name = new URL(url.value).hostname;
      if (isIPAddress(name)) addresses.push(key);
      else if (name && name !== "localhost") {
        field = found(name, `the host of ${key} in ${url.from}`);
      }
    } catch {
      // not a URL; try the next key
    }
  }
  if (addresses.length > 0) {
    skipped.push(
      addresses.length === 1
        ? `the host of ${addresses[0]} is an IP address`
        : `the hosts of ${addresses.join(" and ")} are IP addresses`,
    );
  }
  return { field, skipped };
}

function domainField(
  fromEnv: { field: Field | null; skipped: string[] },
  nginx: NginxFacts,
): Field {
  const also = fromEnv.skipped.map((s) => `; ${s}`).join("");
  const field = fromEnv.field;
  if (field?.state === "found") return found(field.value, `${field.from}${also}`);
  if (nginx.serverName) {
    const from = `server_name of the nginx server that proxies to n8n${also}`;
    return nginx.doubts.length > 0
      ? check(nginx.serverName, `${from}; ${nginx.doubts.join("; ")}`)
      : found(nginx.serverName, from);
  }
  return open(
    "no domain was found (N8N_HOST, N8N_EDITOR_BASE_URL, N8N_WEBHOOK_URL and WEBHOOK_URL give " +
      `no host name, and no nginx server that proxies to n8n has one${also}); put the host ` +
      "name of n8n's editor URL here",
  );
}

async function memoryFields(
  runner: Runner,
  n8n: N8nFacts,
  notes: string[],
): Promise<{ high: Field; max: Field }> {
  let high: string | null = null;
  let max: string | null = null;
  let now: string | null = null;
  let nowMib: number | null = null;
  let highMib: number | null = null;
  let maxMib: number | null = null;
  const bytes = (text: string | undefined) =>
    /^\d+$/.test(text ?? "") && Number(text) <= Number.MAX_SAFE_INTEGER ? Number(text) : null;
  let shown = true;
  if (n8n.unit) {
    const text = await output(runner, "systemctl", [
      "show",
      n8n.unit,
      "--property=MemoryHigh,MemoryMax,MemoryCurrent",
    ], notes);
    shown = text !== null;
    const props = parseProperties(text ?? "");
    high = sizeOfBytes(bytes(props.MemoryHigh) ?? 0);
    max = sizeOfBytes(bytes(props.MemoryMax) ?? 0);
    if (high) highMib = Math.ceil(bytes(props.MemoryHigh)! / 1048576);
    if (max) maxMib = Math.floor(bytes(props.MemoryMax)! / 1048576);
    const current = bytes(props.MemoryCurrent);
    if (current !== null) {
      nowMib = Math.round(current / 1048576);
      now = `${nowMib} MiB now (MemoryCurrent of ${n8n.unit})`;
    }
  }
  if (now === null && n8n.pid !== null) {
    const rss = /^VmRSS:\s+(\d+) kB$/m.exec(
      await readText(runner, `/proc/${n8n.pid}/status`) ?? "",
    );
    if (rss) {
      nowMib = Math.round(Number(rss[1]) / 1024);
      now = `${nowMib} MiB now (VmRSS of pid ${n8n.pid})`;
    }
  }
  const uses = now ? `; n8n uses ${now}` : "";
  const memTotal = /MemTotal:\s+(\d+)\s+kB/.exec(
    await readText(runner, "/proc/meminfo") ?? "",
  );
  const suggested = memTotal ? memorySuggestion(Number(memTotal[1])) : null;
  const ram = memTotal ? `${Math.round(Number(memTotal[1]) / 1024)} MiB of RAM` : "the RAM";
  const rule = suggested?.uncapped
    ? `: half for MemoryHigh and five eighths for MemoryMax would be ` +
      `${suggested.uncapped.high} and ${suggested.uncapped.max}, capped at ` +
      `${suggested.high} and ${suggested.max} as other services may need the RAM`
    : " (half for MemoryHigh, five eighths for MemoryMax, at most " +
      `${MEMORY_CAP_MIB.high / 1024}G and ${MEMORY_CAP_MIB.max / 1024}G)`;
  const from = (key: string) => `${key} of ${n8n.unit}`;
  const reason = (key: string) =>
    n8n.unit && !shown
      ? `\`systemctl show ${n8n.unit}\` gave no answer, so discover could not read its ${key}`
      : n8n.unit
      ? `${n8n.unit} sets no ${key}`
      : n8n.container
      ? "n8n runs in a container"
      : n8n.unseen
      ? "discover could not see whether n8n runs, as `ps` gave no answer"
      : n8n.pid === null
      ? "no running n8n was found"
      : "n8n runs outside a systemd service";
  const aboveNow = nowMib === null ? 0 : (Math.floor(nowMib / 1024) + 1) * 1024;
  const floored = (size: string, floor: number, why: string) => {
    const mib = Number(size.slice(0, -1)) * (size.endsWith("G") ? 1024 : 1);
    if (mib >= floor) return { size, mib, raised: "" };
    const up = `${Math.ceil(floor / 1024)}G`;
    return { size: up, mib: Math.ceil(floor / 1024) * 1024, raised: `; raised to ${up}, ${why}` };
  };
  const raisedHigh = suggested && floored(suggested.high, aboveNow, "above what n8n uses now");
  const suggestHigh = raisedHigh && max && maxMib !== null && raisedHigh.mib > maxMib
    ? { size: max, mib: maxMib, raised: `; lowered to ${max}, not above MemoryMax (${max})` }
    : raisedHigh;
  const highFloor = highMib ?? suggestHigh?.mib ?? 0;
  const maxNowFloor = aboveNow === 0 ? 0 : aboveNow + 1024;
  const suggestMax = suggested &&
    (highFloor >= maxNowFloor
      ? floored(suggested.max, highFloor, `not below MemoryHigh (${high ?? suggestHigh?.size})`)
      : floored(suggested.max, maxNowFloor, "above what n8n uses now"));
  const suggest = (value: { size: string; raised: string } | null, key: string): Field =>
    value
      ? check(value.size, `${reason(key)}; suggested from ${ram}${rule}${value.raised}${uses}`)
      : open(`put a size such as 2G here (${key} of the n8n service)${uses}`);
  return {
    high: high ? found(high, from("MemoryHigh")) : suggest(suggestHigh, "MemoryHigh"),
    max: max ? found(max, from("MemoryMax")) : suggest(suggestMax, "MemoryMax"),
  };
}

function postgresFields(n8n: N8nFacts, notes: string[]): Draft["postgres"] {
  if (n8n.pid === null) {
    return {
      database: check("n8n", "n8c's default"),
      user: check("n8n_user", "n8c's default"),
    };
  }
  const unread = "discover did not read n8n's .env";
  const dbType = n8n.env.values.get("DB_TYPE")?.value;
  if (dbType === undefined && n8n.envUnread) {
    notes.push(
      `n8n's environment does not set DB_TYPE, and ${unread}, so it could not tell whether n8n ` +
        "uses SQLite or Postgres here; n8c uses Postgres.",
    );
    const why = "discover could not tell which database n8n uses, as it did not read n8n's .env; " +
      "n8c's default name";
    return { database: check("n8n", why), user: check("n8n_user", why) };
  }
  const type = dbType ?? "sqlite";
  if (type !== "postgresdb") {
    notes.push(
      `n8n stores its data in ${type === "sqlite" ? "SQLite" : type} here; n8c uses ` +
        "Postgres. Moving the data from SQLite to Postgres is not something n8c does.",
    );
    const why = "n8n does not use Postgres here; n8c's default name";
    return { database: check("n8n", why), user: check("n8n_user", why) };
  }
  const host = n8n.env.values.get("DB_POSTGRESDB_HOST")?.value ?? "localhost";
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
    notes.push(
      `n8n's Postgres runs on ${host}; n8c installs Postgres on this host and keeps ` +
        "n8n's database there.",
    );
  }
  const field = (key: string, dflt: string): Field => {
    const v = n8n.env.values.get(key);
    return v
      ? found(v.value, `${key} in ${v.from}`)
      : n8n.envUnread
      ? check(dflt, `n8n's default, as ${key} is not set in n8n's environment; ${unread}`)
      : found(dflt, `n8n's default, as ${key} is not set`);
  };
  return {
    database: field("DB_POSTGRESDB_DATABASE", "n8n"),
    user: field("DB_POSTGRESDB_USER", "postgres"),
  };
}

function smtpFields(n8n: N8nFacts, notes: string[]): Pick<Draft["n8n"], "smtp" | "smtpNote"> {
  // As n8n reads it: without spaces and quotes around it, and anything unknown is its default, smtp.
  const mode = n8n.env.values.get("N8N_EMAIL_MODE")?.value.trim().replace(/^(['"])(.*)\1$/, "$2");
  const host = n8n.env.values.get("N8N_SMTP_HOST")?.value || n8n.env.fileKeys.includes("N8N_SMTP_HOST");
  if (mode === "" || (mode !== "smtp" && !host)) {
    return {
      smtp: null,
      smtpNote: n8n.pid === null
        ? "smtp is optional: add the block of the example config to send mail."
        : mode !== "" && n8n.envUnread
        ? "n8n's environment does not set N8N_SMTP_HOST, and discover did not read n8n's .env, so " +
          "the smtp block is left out; add the block of the example config if n8n sends mail over " +
          "SMTP."
        : `n8n sends no mail over SMTP here (${
          mode === "" ? "N8N_EMAIL_MODE is empty" : "N8N_SMTP_HOST is not set"
        }), so the smtp block is left out; add the block of the example config to send mail.`,
    };
  }
  const text = (key: string, what: string): Field => {
    const v = n8n.env.values.get(key);
    return v ? found(v.value, `${key} in ${v.from}`) : open(`${key} is not set; put ${what} here`);
  };
  const port = n8n.env.values.get("N8N_SMTP_PORT");
  const ssl = n8n.env.values.get("N8N_SMTP_SSL");
  notes.push(
    n8n.env.secrets.has("N8N_SMTP_PASS")
      ? "n8n has an SMTP password; discover does not copy it. Put it in " +
        "/etc/n8c/secrets.yaml as `smtpPassword: '…'` (root, mode 600)."
      : "n8n has no SMTP password set; n8c needs one in /etc/n8c/secrets.yaml " +
        "(`smtpPassword: '…'`, root, mode 600).",
  );
  return {
    smtp: {
      host: text("N8N_SMTP_HOST", "the SMTP server's host name"),
      port: port && /^\d+$/.test(port.value)
        ? found(Number(port.value), `N8N_SMTP_PORT in ${port.from}`)
        : open("N8N_SMTP_PORT is not set or not a number; put the SMTP port here (587 or 465)"),
      user: text("N8N_SMTP_USER", "the SMTP user"),
      sender: text("N8N_SMTP_SENDER", "the sender address"),
      ssl: ssl && (ssl.value === "true" || ssl.value === "false")
        ? found(ssl.value === "true", `N8N_SMTP_SSL in ${ssl.from}`)
        : open(
          "N8N_SMTP_SSL is not set, so n8n's default applies; put true for TLS from the " +
            "start (port 465) or false for STARTTLS (port 587)",
        ),
    },
    smtpNote: "",
  };
}

async function encryptionKeyNote(runner: Runner, n8n: N8nFacts, notes: string[]): Promise<void> {
  if (n8n.pid === null) return;
  const carry = "Before an n8c ctl install that is to keep n8n's data, copy that key to " +
    "/etc/n8n/encryption-key on the new host (one line, root, mode 600): install keeps a key " +
    "that is there; without it n8n cannot read its saved credentials.";
  if (n8n.env.secrets.has("N8N_ENCRYPTION_KEY")) {
    notes.push(`n8n's encryption key is set in its environment (N8N_ENCRYPTION_KEY). ${carry}`);
    return;
  }
  const maybeEnv = "n8n's .env, which discover did not read, may set it (N8N_ENCRYPTION_KEY)";
  const folder = n8nUserFolder((name) => n8n.env.values.get(name)?.value, n8n.cwd);
  if (folder === null) {
    notes.push(
      "n8n's encryption key is not set in its environment, and discover could not tell where n8n's " +
        "own config with the key is: neither N8N_USER_FOLDER nor HOME is set, so it is in n8n's " +
        `working folder, which could not be read. ${n8n.envUnread ? `${maybeEnv}. ` : ""}${carry}`,
    );
    return;
  }
  const config = `${folder}/.n8n/config`;
  const at = `${config}${n8n.container ? " in the container" : ""}`;
  let there = false;
  try {
    there = await runner.exists(`/proc/${n8n.pid}/root${config}`);
  } catch (e) {
    const error = e instanceof Error ? e.name : String(e);
    notes.push(
      `discover could not check whether n8n's encryption key is in ${at} (${error}). ${carry}`,
    );
    return;
  }
  if (there && n8n.envUnread) {
    notes.push(
      `n8n's encryption key is not set in its environment. ${maybeEnv}; else it is in ${at} ` +
        `(the encryptionKey value). ${carry}`,
    );
  } else if (there) {
    notes.push(`n8n's encryption key is in ${at} (the encryptionKey value). ${carry}`);
  } else if (n8n.envUnread) {
    notes.push(
      "n8n's encryption key is not set in its environment, and there is no .n8n/config in its " +
        `user folder. ${maybeEnv}. ${carry}`,
    );
  } else {
    notes.push(
      "n8n's encryption key was not found (not in its environment, no .n8n/config in " +
        `its user folder). ${carry}`,
    );
  }
}

/** `backup.directory` of every file that discover writes. */
const BACKUP_DIRECTORY = "/var/backups/n8n";

const UNKNOWN_ARCH = "discover could not tell this host's architecture, as `uname -m` gave no " +
  "answer";

/** Where qdrant's HTTP API answered. */
interface QdrantAnswer {
  host: string;
  port: number;
}

const HAND_FOLDERS = {
  storagePath: "the folder with qdrant's data",
  snapshotsPath: "the folder that qdrant writes its snapshots to",
};

/**
 * `backup.qdrant` for the qdrant that answered. n8c's own, by the state file or the header of its
 * unit, has none: the `qdrant` block is for that one.
 */
async function handQdrantFields(
  runner: Runner,
  procs: Proc[],
  listeners: Listener[],
  http: QdrantAnswer,
  notes: string[],
): Promise<{ block: HandQdrant | null; note: string }> {
  const state = openState(runner);
  if (await state.has("qdrant").catch(() => false)) return { block: null, note: "" };
  const without = (why: string) => ({
    block: null,
    note: `backup.qdrant is left out: ${why}. With it, the data of a qdrant that n8c did not install ` +
      "goes into the backups, but that qdrant must run under a systemd unit of this host.",
  });
  const programs = qdrantPids(procs);
  const holders = listeners.filter((l) => l.port === http.port).flatMap((l) => l.pids);
  const pid = programs.find((p) => holders.includes(p));
  if (pid === undefined) {
    // Docker publishes the port through a process of its own.
    for (const p of programs) {
      if ((await placeOf(runner, p, notes)).container) return without("this qdrant runs in a container");
    }
    return without(`discover could not see which process answers on port ${http.port}`);
  }
  const place = await placeOf(runner, pid, notes);
  if (place.container) return without("this qdrant runs in a container");
  // Below user@<uid>.service is the user's own systemd, whose units n8c does not see.
  const cgroup = await readText(runner, `/proc/${pid}/cgroup`) ?? "";
  const unit = /\/user@\d+\.service(\/|$)/m.test(cgroup) ? null : place.unit;
  if (unit === null) {
    return without(`this qdrant runs as process ${pid}, outside a systemd service`);
  }
  const headers = [qdrantUnit().split("\n")[0], "# Written by n8nctl install; local changes are overwritten."];
  if (
    unit === "qdrant.service" &&
    headers.includes((await readText(runner, `${UNIT_DIR}/${unit}`))?.split("\n")[0] ?? "")
  ) {
    return { block: null, note: "" };
  }

  notes.push(`This qdrant runs as the systemd unit ${unit} (pid ${pid}), which n8c did not install.`);
  const cwd = (await output(runner, "readlink", [`/proc/${pid}/cwd`], notes))?.trim() || null;
  const environ = await readText(runner, `/proc/${pid}/environ`);
  const cmdline = await readText(runner, `/proc/${pid}/cmdline`);
  const folders = await qdrantFolders({
    args: cmdline === null ? null : cmdline.split("\0").slice(1, -1),
    env: environ === null ? null : parseEnviron(environ),
    cwd,
    environment: `the environment of ${unit}`,
    async read(path): Promise<ConfigRead> {
      const at = path.startsWith("/") ? `/proc/${pid}/root${path}` : `/proc/${pid}/cwd/${path}`;
      const read = await readOwnedFile(runner, at);
      if (read.kind === "file") return { text: read.text };
      // qdrant looks for a file, so a folder of that name is no file for it.
      if (read.kind === "missing" || read.kind === "directory") return "missing";
      return {
        problem: read.kind === "unreadable" ? `could not be read (${read.error})` : NOT_READ[read.kind],
      };
    },
  });
  const isFolder = async (path: string) =>
    (await runner.stat(path).catch(() => null))?.isDirectory === true;
  // With PrivateTmp= or BindPaths= a unit has another folder under the name that the host has.
  const isSame = async (path: string) => {
    const args = ["-L", "-c", "%d:%i", path, `/proc/${pid}/root${path}`];
    const [host, own] = (await output(runner, "stat", args, notes))?.trim().split("\n") ?? [];
    return host !== undefined && host === own;
  };
  const folderField = async (
    key: keyof typeof HAND_FOLDERS,
    folder: QdrantFolder,
    inside: string,
    missing: string,
  ): Promise<Field> => {
    const put = `find ${HAND_FOLDERS[key]} and put the absolute path of that folder here`;
    if ("problem" in folder) {
      return open(`discover could not tell ${HAND_FOLDERS[key]}: ${folder.problem}; ${put}`);
    }
    const but = !(await isFolder(`${folder.path}${inside}`))
      ? `it ${missing}`
      : !(await isSame(folder.path))
      ? "its unit gives qdrant another folder under that name"
      : null;
    return but === null
      ? settle(["backup", "qdrant", key], found(folder.path, folder.from))
      : open(`found ${JSON.stringify(folder.path)} (${folder.from}), but ${but}; ${put}`);
  };
  const block: HandQdrant = {
    unit: settle(["backup", "qdrant", "unit"], found(unit, `the systemd unit that runs qdrant (pid ${pid})`)),
    httpPort: http.host === "127.0.0.1" ? found(http.port, HTTP_PORT_FROM) : open(
      `found ${http.port} on ${http.host}, but n8c asks qdrant on 127.0.0.1: have it listen there too, ` +
        "and put the port here",
    ),
    storagePath: await folderField(
      "storagePath",
      folders.storage,
      "/collections",
      "has no folder collections in it, so qdrant keeps its data elsewhere",
    ),
    snapshotsPath: await folderField("snapshotsPath", folders.snapshots, "", "is not a folder"),
  };
  const text = (field: Field) => field.state === "found" ? String(field.value) : undefined;
  const paths = { storagePath: text(block.storagePath), snapshotsPath: text(block.snapshotsPath) };
  for (const [key, why] of handFolderProblems(paths, BACKUP_DIRECTORY)) {
    block[key] = refusedValue(block[key], why);
  }
  return { block, note: await handQdrantNote(runner, block) };
}

/** The processes that run qdrant; its program may have a version in its name. */
function qdrantPids(procs: Proc[]): number[] {
  return procs.filter((p) => /(^|\/)qdrant[^/]*$/.test(p.args.split(/\s+/)[0])).map((p) => p.pid);
}

/** What backup and restore would say to this qdrant, for the comment in the file; empty when they take it. */
async function handQdrantNote(runner: Runner, block: HandQdrant): Promise<string> {
  const { unit, httpPort, storagePath, snapshotsPath } = block;
  if (unit.state !== "found") return "";
  // The checks run commands of their own, and discover waits for none for long.
  const timed: Runner = Object.assign(Object.create(runner), {
    run: ((cmd, args, opts) =>
      runner.run(cmd, args, { timeoutMs: COMMAND_TIMEOUT_MS, ...opts })) as Runner["run"],
  });
  const ctx = { runner: timed, state: openState(timed) };
  const failed: string[] = [];
  const ask = async (command: string, problems: () => Promise<string[]>) => {
    try {
      return await problems();
    } catch (e) {
      failed.push(
        `discover could not check whether \`n8c ctl ${command}\` takes this qdrant (` +
          `${e instanceof Error ? e.message : String(e)}); its --dry-run does.`,
      );
      return [];
    }
  };
  let backup: string[] = [];
  let restore: string[];
  if ([httpPort, storagePath, snapshotsPath].every((f) => f.state === "found")) {
    const value = (f: Field) => f.state === "found" ? f.value : "";
    const q = handQdrant({
      unit: String(unit.value),
      httpPort: Number(value(httpPort)),
      storagePath: String(value(storagePath)),
      snapshotsPath: String(value(snapshotsPath)),
    });
    backup = await ask("backup", () => qdrantBackupProblems(ctx, q));
    restore = await ask("restore", async () => (await qdrantRestoreProblems(ctx, q)).problems);
    restore = restore.filter((p) => !backup.includes(p));
  } else {
    // Without the folders only the unit can be looked at.
    restore = await ask("restore", async () => {
      const problem = await unitRestoreProblem(timed, String(unit.value));
      return problem === null ? [] : [problem];
    });
  }
  const lines: string[] = [];
  if (backup.length > 0) {
    lines.push(
      "`n8c ctl backup` would stop at this qdrant as it is now, so there would be no backup of n8n " +
        `either: ${backup.join("; ")}.`,
    );
  }
  if (restore.length > 0) {
    lines.push(
      "`n8c ctl restore` and `rollback` would refuse this qdrant as it is now: " +
        `${restore.join("; ")}.`,
    );
  }
  return [...lines, ...failed].join(" ");
}

const HTTP_PORT_FROM = "the port that answered as qdrant's HTTP API";

async function qdrantFields(
  runner: Runner,
  procs: Proc[],
  listeners: Listener[],
  arch: string,
  notes: string[],
): Promise<{ fields: Draft["qdrant"]; hand: HandQdrant | null; note: string }> {
  const pids = new Set(qdrantPids(procs));
  const own = listeners.filter((l) => l.pids.some((p) => pids.has(p)))
    .sort((a, b) => a.port - b.port);
  const tries = own.length > 0
    ? own.map((l) => ({ host: reachable(l.address), port: l.port }))
    : [{ host: "127.0.0.1", port: 6333 }];
  let http: { host: string; port: number; version: string } | null = null;
  for (const t of tries) {
    const res = await runner.fetch(`http://${t.host}:${t.port}/`, { timeoutMs: 3000 });
    if (res.status !== 200) continue;
    try {
      const body = JSON.parse(res.body);
      if (typeof body?.version === "string" && EXACT_VERSION.test(body.version)) {
        http = { ...t, version: body.version };
        break;
      }
    } catch {
      // not qdrant's answer; try the next port
    }
  }
  const asset = qdrantAsset(arch);
  const sha = (version: string): Field => {
    const known = QDRANT_SHA256[version]?.[arch];
    if (known) return found(known, `n8c's digest of ${asset} ${version}`);
    if (!asset && arch === "") {
      return open(
        `${UNKNOWN_ARCH}; put the sha256 of qdrant's release for this host here (n8c ` +
          "installs on x86_64 and aarch64)",
      );
    }
    if (!asset) {
      return open(
        `qdrant has no release build for this host's architecture (${arch})` +
          "; n8c installs on x86_64 and aarch64",
      );
    }
    return open(
      `n8c does not know the digest of qdrant ${version}: download ` +
        `${qdrantAssetUrl(version, asset)} and put its sha256 (sha256sum) here`,
    );
  };
  if (!http) {
    notes.push(
      `No qdrant answered on this host; n8c installs qdrant ${QDRANT_DEFAULT_VERSION}.`,
    );
    return {
      fields: {
        version: check(QDRANT_DEFAULT_VERSION, "no qdrant answered here; the version n8c knows"),
        sha256: sha(QDRANT_DEFAULT_VERSION),
        httpPort: check(6333, "qdrant's default"),
        grpcPort: check(6334, "qdrant's default"),
      },
      hand: null,
      note: "",
    };
  }
  const others = own.map((l) => l.port).filter((p) => p !== http!.port);
  const grpc = others.includes(http.port + 1)
    ? http.port + 1
    : others.length === 1
    ? others[0]
    : null;
  const exposed = own.filter((l) => !l.address.startsWith("127.") && l.address !== "[::1]");
  notes.push(
    `qdrant ${http.version} answers on port ${http.port}.` +
      (exposed.length > 0
        ? ` It listens on ${exposed.map((l) => `${l.address}:${l.port}`).join(", ")} here; ` +
          "n8c's qdrant listens on 127.0.0.1 only."
        : ""),
  );
  const hand = await handQdrantFields(runner, procs, listeners, http, notes);
  const ui = await runner.fetch(`http://${http.host}:${http.port}/dashboard/`, { timeoutMs: 3000 });
  if (ui.status === 200) {
    notes.push(
      "qdrant serves its web UI at /dashboard here; to keep one" +
        (hand.block
          ? " on a clean host, uncomment the webUi block with the qdrant block below."
          : ", uncomment the webUi block below."),
    );
  }
  return {
    fields: {
      version: found(http.version, `GET / on qdrant's port ${http.port}`),
      sha256: sha(http.version),
      httpPort: found(http.port, HTTP_PORT_FROM),
      grpcPort: grpc !== null
        ? found(grpc, "qdrant's other listening port (ss)")
        : check(6334, "qdrant's default; its gRPC port was not seen"),
    },
    hand: hand.block,
    note: hand.note,
  };
}

async function systemNotes(runner: Runner, arch: string, notes: string[]): Promise<void> {
  const os = parseOsRelease(await readText(runner, "/etc/os-release") ?? "");
  if (os.ID !== "ubuntu" || !SUPPORTED.includes(os.VERSION_ID)) {
    const name = os.PRETTY_NAME || "an unknown system";
    notes.push(`This host runs ${name}; n8c installs on Ubuntu 22.04 and 24.04.`);
  }
  if (arch === "") {
    notes.push(`${UNKNOWN_ARCH}; n8c installs on x86_64 and aarch64.`);
  } else if (!qdrantAsset(arch)) {
    notes.push(`This host's architecture is ${arch}; n8c installs on x86_64 and aarch64.`);
  }
}

/** A found or check value n8c's schema refuses becomes open, saying what was found. */
function settle(path: string[], field: Field): Field {
  if (field.state === "open") return field;
  const problem = valueProblem(path, field.value);
  return problem === null ? field : refusedValue(field, problem);
}

/** The open field for a value that was found and that the config refuses. */
function refusedValue(field: Field, problem: string): Field {
  if (field.state === "open") return field;
  const source = field.state === "found" ? field.from : field.why;
  return open(
    `found ${JSON.stringify(field.value)} (${source}), which n8c does not take: ` +
      `${problem}`,
  );
}

function settleAll<T extends Record<string, Field>>(path: string[], fields: T): T {
  const out: Record<string, Field> = {};
  for (const [key, field] of Object.entries(fields)) out[key] = settle([...path, key], field);
  return out as T;
}

/** Reads the host and returns the template's values. Never throws for what it cannot read. */
export async function discover(runner: Runner): Promise<Draft> {
  const notes: string[] = [];
  const arch = (await output(runner, "uname", ["-m"], notes))?.trim() ?? "";
  const ps = await runTimed(runner, "ps", ["-eo", "pid=,args="], notes);
  const psText = ps.code === 0 && !ps.timedOut ? ps.stdout : null;
  const procs = psText === null ? null : parsePs(psText);
  const ss = await runTimed(runner, "ss", ["-Htlnp"], notes);
  const ssText = ss.code === 0 && !ss.timedOut ? ss.stdout : null;
  const listeners = ssText === null ? [] : parseSsProcesses(ssText);
  if (psText === null && !ps.timedOut) {
    notes.push(
      "`ps` did not run here, so discover could not see which programs run: install procps and " +
        "run discover again.",
    );
  }
  if (ssText === null && !ss.timedOut) {
    notes.push(
      "`ss` did not run here, so discover could not see which ports are in use: install " +
        "iproute2 and run discover again.",
    );
  }

  const n8n = await readN8n(runner, procs, listeners, notes);
  if (n8n.pid !== null) {
    notes.unshift(
      `n8n${n8n.version.state === "found" ? ` ${n8n.version.value}` : ""} runs ` +
        `${n8n.how} (pid ${n8n.pid}).`,
    );
    if (n8n.container) {
      notes.push(
        "n8c installs n8n with npm under systemd, not in a container; the ports the " +
          "container publishes were not read.",
      );
    }
    if (n8n.env.values.has("N8N_CONFIG_FILES")) {
      notes.push(
        "n8n also reads config files here (N8N_CONFIG_FILES); discover does not read " +
          "them, so check the values below against them.",
      );
    }
    if (n8n.env.fileKeys.length > 0) {
      notes.push(
        `n8n reads ${n8n.env.fileKeys.join(", ")} from files (_FILE variables); ` +
          "discover does not read them.",
      );
    }
  }
  const envDomain = domainFromEnv(n8n);
  const domain = envDomain.field?.state === "found" ? String(envDomain.field.value) : null;
  const nginx = await readNginx(runner, n8n, domain, notes);
  const postgres = postgresFields(n8n, notes);
  await encryptionKeyNote(runner, n8n, notes);
  const smtp = smtpFields(n8n, notes);
  const memory = await memoryFields(runner, n8n, notes);
  const extraEnv = await extraFields(runner, n8n.extras, notes);
  const qdrant = await qdrantFields(runner, procs ?? [], listeners, arch, notes);
  await systemNotes(runner, arch, notes);

  const swapKb = activeSwapKb(await readText(runner, "/proc/swaps") ?? "");
  const swap = swapSizeOfKb(swapKb);
  const dirNote = await runner.exists(BACKUP_DIRECTORY)
    ? `; it exists here, and install takes an existing folder only when it is root:root 700`
    : "";

  return {
    n8n: {
      ...settleAll(["n8n"], {
        version: n8n.version,
        domain: domainField(envDomain, nginx),
        port: n8n.portField,
        listenAddress: listenField(n8n, nginx.block !== null),
        memoryHigh: memory.high,
        memoryMax: memory.max,
      }),
      smtp: smtp.smtp ? settleAll(["n8n", "smtp"], smtp.smtp) : null,
      smtpNote: smtp.smtpNote,
      env: extraEnv,
    },
    postgres: settleAll(["postgres"], postgres),
    qdrant: settleAll(["qdrant"], qdrant.fields),
    qdrantNote: qdrant.note,
    nginx: nginx.block ? settleAll(["nginx"], nginx.block) : null,
    nginxNote: nginx.note,
    system: settleAll(["system"], {
      swapSize: swap === 0
        ? check(0, "no swap is active here; 0 turns the swap step off (the example config has 4G)")
        : found(swap, "the active swap in /proc/swaps"),
    }),
    // `keep` and `schedule` are the operator's to ask for: the template has them commented out.
    backup: {
      ...settleAll(["backup"], {
        directory: check(BACKUP_DIRECTORY, `n8c's default, a folder of its own${dirNote}`),
      }),
      qdrant: qdrant.hand,
    },
    notes,
  };
}

/** The `"FILL IN"` paths of a draft, for the summary line. A block that is a comment has none. */
export function openPaths(draft: Draft): string[] {
  const paths: string[] = [];
  const walk = (value: unknown, path: string[]) => {
    if (value === null || typeof value !== "object") return;
    if ("state" in value) {
      if ((value as Field).state === "open") paths.push(path.join("."));
      return;
    }
    for (const [key, v] of Object.entries(value)) walk(v, [...path, key]);
  };
  for (const key of ["n8n", "postgres", "qdrant", "nginx", "system", "backup"] as const) {
    if (key !== "qdrant" || !draft.backup.qdrant) walk(draft[key], [key]);
  }
  return paths;
}

export interface DiscoverOptions {
  /** Write the template to this path (refused when it exists, atomically) instead of stdout. */
  output?: string;
  version: string;
  now: Date;
}

/**
 * Exit 0 when the template was written; 1 when not root (or `id -u` did not answer) or the output
 * file exists.
 */
export async function runDiscover(
  runner: Runner,
  opts: DiscoverOptions,
  out: (line: string) => void,
): Promise<number> {
  const id = await runner.run("id", ["-u"], { timeoutMs: COMMAND_TIMEOUT_MS });
  if (id.timedOut) {
    out(
      `discover: \`id -u\` did not finish within ${COMMAND_TIMEOUT_MS / 1000} seconds, so ` +
        "discover could not tell whether it runs as root",
    );
    return 1;
  }
  if (id.code !== 0 || id.stdout.trim() !== "0") {
    out(
      "discover must run as root (use sudo): it reads the environment of the running n8n, " +
        "ss -p and nginx -T",
    );
    return 1;
  }
  const exists = () =>
    out(
      `discover: ${opts.output} exists; discover never overwrites a file: remove it or pick ` +
        "another path",
    );
  if (opts.output && await runner.exists(opts.output)) {
    exists();
    return 1;
  }
  const draft = await discover(runner);
  const here = await namesHere(runner);
  const text = here(configTemplate(draft, { version: opts.version, now: opts.now }));
  if (!opts.output) {
    out(text.trimEnd());
    return 0;
  }
  try {
    await runner.createFile(opts.output, text, { mode: 0o600 });
  } catch (e) {
    if (!(e instanceof AlreadyExistsError)) throw e;
    exists();
    return 1;
  }
  const open = openPaths(draft);
  out(
    `wrote ${opts.output}: ` +
      (open.length === 0
        ? "every value was found or has a default to check"
        : `${open.length} value${open.length === 1 ? "" : "s"} to fill in: ${open.join(", ")}`),
  );
  out(`next: fill in every "${FILL_IN}" value and look at every "check" comment in the file`);
  return 0;
}
