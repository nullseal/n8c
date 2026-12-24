import { type CheckItem, item } from "../core/check.ts";
import type { Config } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { freeKb } from "../core/disk.ts";
import { runChecked } from "../core/exec.ts";
import type { FetchOptions, FetchResult, FolderOptions, Runner } from "../core/runner.ts";
import { OPERATOR_SECRETS_PATH, readOperatorSecrets, readSecret } from "../core/secrets.ts";
import {
  QDRANT_BIN,
  QDRANT_CONFIG_PATH,
  QDRANT_ENV_PATH,
  QDRANT_HOME,
  QDRANT_KEY_PATH,
  QDRANT_SNAPSHOTS,
  QDRANT_STORAGE,
} from "../templates/qdrant.ts";
import { installedQdrantVersion, readinessItem } from "./qdrant.ts";
import { parseProperties, serviceState } from "./system.ts";

/** How a transient unit runs qdrant so that it loads a snapshot. */
export interface QdrantLoader {
  /** Who must be able to read the snapshot, in chown form. */
  owner: string;
  /** The `systemd-run` arguments: the unit's properties, the program and its own arguments. */
  args: string[];
}

/**
 * The qdrant that backup and restore work on: n8c's own (the `qdrant` block), or the one that the
 * operator installed (`backup.qdrant`), which nothing but a restore changes.
 */
export interface QdrantTarget {
  /** Its name in action names and messages. */
  label: string;
  /** Its systemd unit, as systemctl takes it. */
  unit: string;
  httpPort: number;
  storage: string;
  snapshots: string;
  /** n8c did not install it, so what the config says about it may be wrong. */
  foreign: boolean;
  /** What to do when a snapshot is not in `snapshots`, for one that is foreign. */
  wrongSnapshots?: string;
  /** The API key, or null when it needs none. */
  key(runner: Runner): Promise<string | null>;
  /** The version of the installed qdrant, or null. */
  version(runner: Runner): Promise<string | null>;
  /** Mode and owner of the empty storage that a restore starts from; asks while the old one stands. */
  newStorage(runner: Runner): Promise<FolderOptions>;
  loader(runner: Runner): Promise<QdrantLoader>;
}

/** The qdrant of the config, or null when it has neither block. */
export function qdrantTarget(cfg: Config): QdrantTarget | null {
  if (cfg.qdrant) return ownQdrant(cfg.qdrant.httpPort);
  return cfg.backup.qdrant ? handQdrant(cfg.backup.qdrant) : null;
}

export function ownQdrant(httpPort: number): QdrantTarget {
  return {
    label: "qdrant",
    unit: "qdrant",
    httpPort,
    storage: QDRANT_STORAGE,
    snapshots: QDRANT_SNAPSHOTS,
    foreign: false,
    key: (runner) => readSecret(runner, QDRANT_KEY_PATH),
    version: installedQdrantVersion,
    newStorage: () => Promise.resolve({ mode: 0o750, owner: "qdrant:qdrant" }),
    loader: () =>
      Promise.resolve({
        owner: "qdrant:qdrant",
        args: [
          "--property=User=qdrant",
          "--property=Group=qdrant",
          `--property=EnvironmentFile=${QDRANT_ENV_PATH}`,
          `--property=WorkingDirectory=${QDRANT_HOME}`,
          QDRANT_BIN,
          "--config-path",
          QDRANT_CONFIG_PATH,
        ],
      }),
  };
}

/** The operator's own qdrant, as `backup.qdrant` describes it. */
export function handQdrant(hand: NonNullable<Config["backup"]["qdrant"]>): QdrantTarget {
  const target: QdrantTarget = {
    label: `qdrant (${hand.unit})`,
    unit: hand.unit,
    httpPort: hand.httpPort,
    storage: hand.storagePath,
    snapshots: hand.snapshotsPath,
    foreign: true,
    wrongSnapshots: "set backup.qdrant.snapshotsPath to the folder that qdrant keeps its snapshots in " +
      "(snapshots_path in its config; a relative one starts at the unit's WorkingDirectory=)",
    key: async (runner) => (await readOperatorSecrets(runner)).qdrantApiKey ?? null,
    async version(runner) {
      // There is no binary of ours to ask; this answer needs no key.
      const res = await runner.fetch(`${baseUrl(target)}/`, { timeoutMs: 5000 });
      try {
        const { version } = JSON.parse(res.body);
        return res.status === 200 && typeof version === "string" ? version : null;
      } catch {
        return null;
      }
    },
    async newStorage(runner) {
      const st = await runner.stat(hand.storagePath);
      if (!st) throw new Error(`${hand.storagePath} is missing`);
      return { mode: st.mode, owner: `${st.owner}:${st.group}` };
    },
    async loader(runner) {
      const unit = await readUnit(runner, hand.unit);
      if ("problem" in unit) throw new Error(unit.problem);
      return unit;
    },
  };
  return target;
}

const baseUrl = (q: QdrantTarget) => `http://127.0.0.1:${q.httpPort}`;

/** A call to the qdrant API, with its key in the `api-key` header. */
export async function qdrantApi(
  runner: Runner,
  q: QdrantTarget,
  method: NonNullable<FetchOptions["method"]>,
  path: string,
  timeoutMs = 30_000,
): Promise<FetchResult> {
  const key = await q.key(runner);
  return await runner.fetch(`${baseUrl(q)}${path}`, {
    method,
    ...(key === null ? {} : { headers: { "api-key": key } }),
    timeoutMs,
  });
}

/** What /readyz answers; it needs no key. */
export function qdrantReadyz(runner: Runner, q: QdrantTarget): Promise<FetchResult> {
  return runner.fetch(`${baseUrl(q)}/readyz`, { timeoutMs: 5000 });
}

/**
 * Settings of a unit that change where qdrant finds its data or how it runs, and that the loader
 * does not carry over. Left out in silence, the snapshot could be loaded into another folder.
 */
const NOT_CARRIED = ["PassEnvironment", "RootDirectory", "RootImage", "BindPaths"];

/**
 * How the operator's unit runs qdrant, as the arguments of `systemd-run`, or why a restore cannot
 * run it like that. Read-only; the unit may be stopped. `what` is what the caller cannot do then.
 */
export async function readUnit(
  runner: Runner,
  unit: string,
  what = "restored",
): Promise<QdrantLoader | { problem: string }> {
  const { stdout } = await runChecked(runner, "systemctl", [
    "show",
    unit,
    "--property=LoadState,MainPID,NeedDaemonReload,User,Group,DynamicUser,WorkingDirectory," +
    `Environment,ExecStart,EnvironmentFiles,${NOT_CARRIED.join(",")}`,
  ]);
  const p = parseProperties(stdout);
  if (p.LoadState !== "loaded") return { problem: noUnit(unit) };
  const cannot = (why: string) => ({ problem: `${unit} cannot be ${what}: ${why}` });
  // The run reloads systemd, and the unit would then start with settings not looked at here.
  if (p.NeedDaemonReload === "yes") {
    return cannot("systemd has not read its current file; run systemctl daemon-reload");
  }
  if (p.DynamicUser === "yes") {
    return cannot("it has DynamicUser=, so its data belongs to a user that only it has");
  }
  if (p.Environment) {
    return cannot(
      "it sets Environment=, which may hold a secret and would show on a command line; move it into " +
        "a file that EnvironmentFile= names",
    );
  }
  const other = NOT_CARRIED.find((k) => p[k]);
  if (other) {
    return cannot(
      `it sets ${other}=, which n8c does not carry over to the qdrant that loads the snapshot`,
    );
  }

  const starts = [...stdout.matchAll(/^ExecStart=\{ path=(.*?) ; argv\[\]=(.*) ; ignore_errors=/gm)];
  const [, program, argv] = starts[0] ?? [];
  if (starts.length !== 1 || !/qdrant[^/]*$/.test(program)) {
    return cannot(
      "its ExecStart= does not run the qdrant program itself, so n8c cannot have it load a snapshot",
    );
  }
  if (argv.includes("$")) return cannot("its ExecStart= has a variable ($)");
  // systemctl shows the arguments joined with spaces; the running process tells where each ends.
  const args = argv.split(" ").slice(1);
  const running = Number(p.MainPID) > 0
    ? await runner.readFile(`/proc/${p.MainPID}/cmdline`).catch(() => null)
    : null;
  const have = running?.split("\0").slice(1, -1);
  if (have && have.join("\0") !== args.join("\0")) {
    return cannot(
      "its running process has other arguments than its ExecStart= shows: an argument with a space " +
        "or a script does that, or a unit that changed since qdrant started",
    );
  }

  const envFiles = [...stdout.matchAll(/^EnvironmentFiles=(\/.*) \(ignore_errors=(yes|no)\)$/gm)]
    .map(([, path, optional]) => `EnvironmentFile=${optional === "yes" ? "-" : ""}${path}`);
  const properties = [
    ...(p.User ? [`User=${p.User}`] : []),
    ...(p.Group ? [`Group=${p.Group}`] : []),
    ...envFiles,
    // systemctl shows the `-` of a folder that may be missing as `!`.
    ...(p.WorkingDirectory
      ? [`WorkingDirectory=${p.WorkingDirectory.replace(/^!/, "-")}`]
      : []),
  ];
  return {
    // Without User= a unit runs as root.
    owner: `${p.User || "root"}${p.Group ? `:${p.Group}` : ""}`,
    args: [...properties.map((x) => `--property=${x}`), program, ...args],
  };
}

/** Why a restore cannot run the qdrant of `unit`, whatever its folders are; null when it can. */
export async function unitRestoreProblem(runner: Runner, unit: string): Promise<string | null> {
  const read = await readUnit(runner, unit);
  return "problem" in read ? read.problem : null;
}

const noUnit = (unit: string) => `there is no unit ${unit} (backup.qdrant.unit) on this host`;

/** Why the folders of `backup.qdrant` cannot be the ones its qdrant uses; one line each. */
async function folderProblems(runner: Runner, q: QdrantTarget): Promise<string[]> {
  const out: string[] = [];
  const isFolder = async (path: string) => (await runner.stat(path))?.isDirectory === true;
  if (!(await isFolder(q.storage))) {
    out.push(`${q.storage} (backup.qdrant.storagePath) is not a folder`);
  } else if (!(await isFolder(`${q.storage}/collections`))) {
    // A restore would set the wrong folder aside.
    out.push(
      `${q.storage} (backup.qdrant.storagePath) has no folder collections in it, so it is not where ` +
        "qdrant keeps its data",
    );
  }
  if (!(await isFolder(q.snapshots))) {
    out.push(`${q.snapshots} (backup.qdrant.snapshotsPath) is not a folder`);
  }
  return out;
}

/** Why the API cannot be used, for a qdrant that is ready; a wrong key would show only half-way. */
async function apiProblems(runner: Runner, q: QdrantTarget): Promise<string[]> {
  let status: number;
  try {
    status = (await qdrantApi(runner, q, "GET", "/collections")).status;
  } catch (e) {
    return [(e as Error).message]; // the secrets file
  }
  if (status === 200) return [];
  const key = status === 401 || status === 403
    ? `; its API key goes into ${OPERATOR_SECRETS_PATH} as qdrantApiKey`
    : "";
  return [`${q.label} answers HTTP ${status} to GET /collections${key}`];
}

const OWN_INSTEAD = "n8c installed qdrant on this host, and that one is backed up through the qdrant " +
  "block; backup.qdrant is for a qdrant that n8c did not install";

/** What the checks of a qdrant need of the context; `discover` has no config yet. */
type CheckContext = Pick<InstallContext, "runner" | "state">;

/** Why `backup.qdrant` is wrong on a host with a qdrant of n8c's; one that adopt took over is named. */
async function ownInstead(ctx: CheckContext, q: QdrantTarget): Promise<string> {
  if ((await ctx.state.qdrantAdoption())?.unit !== q.unit) return OWN_INSTEAD;
  return `n8c ctl adopt took the qdrant of ${q.unit} over; put the qdrant block into the config in place of ` +
    "backup.qdrant, and it is backed up and restored through that";
}

/** What must hold for a backup of `q`, the config's qdrant, if it has one; one line per problem. */
export async function qdrantBackupProblems(
  ctx: CheckContext,
  q: QdrantTarget | null,
): Promise<string[]> {
  const { runner } = ctx;
  if (!q) return [];
  const ready = await qdrantReadyz(runner, q);
  if (!q.foreign) return ready.status === 200 ? [] : ["qdrant is not ready"];
  if (await ctx.state.has("qdrant")) return [await ownInstead(ctx, q)];
  const service = await serviceState(runner, q.unit);
  if (!service.installed) return [noUnit(q.unit)];
  const problems: string[] = [];
  if (!service.active) problems.push(`${q.unit} (backup.qdrant.unit) is not active`);
  if (ready.status !== 200) {
    problems.push(
      `${q.label} is not ready: ${baseUrl(q)}/readyz gives ${
        ready.status === 0 ? "no answer" : `HTTP ${ready.status}`
      }`,
    );
  }
  problems.push(...await folderProblems(runner, q));
  return problems.length > 0 ? problems : await apiProblems(runner, q);
}

/**
 * Why a restore cannot work with the unit and the folders as they are; one line each. Read-only and
 * without a call to qdrant, so backup and status can ask long before there is anything to restore.
 */
async function setupProblems(runner: Runner, q: QdrantTarget): Promise<string[]> {
  const unit = await readUnit(runner, q.unit);
  const problems = "problem" in unit ? [unit.problem] : [];
  const folders = await folderProblems(runner, q);
  problems.push(...folders);
  if (folders.length === 0 && (await freeKb(runner, q.storage)).mount === q.storage) {
    problems.push(
      `${q.storage} (backup.qdrant.storagePath) is a file system of its own, and a restore has to ` +
        "rename the folder; keep qdrant's storage in a folder below the mount point",
    );
  }
  return problems;
}

/**
 * What backup and upgrade warn of: a restore would refuse this qdrant. Never a problem of theirs, so
 * a check that fails is a warning too.
 */
export async function qdrantRestoreWarnings(ctx: InstallContext): Promise<string[]> {
  const q = qdrantTarget(ctx.cfg);
  if (!q?.foreign) return [];
  try {
    return (await setupProblems(ctx.runner, q)).map((p) =>
      `the backup can be taken, but restore would refuse this qdrant: ${p}`
    );
  } catch (e) {
    return [`could not check whether restore would refuse this qdrant: ${(e as Error).message}`];
  }
}

/** The line of `status` for the same: a warning, as the host runs and backs up all the same. */
async function restoreItem(runner: Runner, q: QdrantTarget): Promise<CheckItem> {
  let why: string;
  try {
    why = (await setupProblems(runner, q)).join("; ");
  } catch (e) {
    why = `cannot check: ${(e as Error).message}`;
  }
  const name = "qdrant restore";
  return why
    ? { ...item(name, false, why), warning: true }
    : item(name, true, "the unit and folders allow it");
}

/**
 * What must hold before a restore replaces the data of the operator's qdrant. Nothing is asked of
 * n8c's own, which `install` keeps right. One that does not run is no problem: that may be why it is
 * restored.
 */
export async function qdrantRestoreProblems(
  ctx: CheckContext,
  q: QdrantTarget,
): Promise<{ problems: string[]; notes: string[] }> {
  const { runner } = ctx;
  if (!q.foreign) return { problems: [], notes: [] };
  if (await ctx.state.has("qdrant")) return { problems: [await ownInstead(ctx, q)], notes: [] };
  const problems = await setupProblems(runner, q);
  if (problems.length > 0) return { problems, notes: [] };
  if ((await qdrantReadyz(runner, q)).status === 200) {
    return { problems: await apiProblems(runner, q), notes: [] };
  }
  return {
    problems,
    notes: [`${q.label} does not answer, so its version and its API key were not checked`],
  };
}

/** The checks of `status` for `backup.qdrant`: whether it can be backed up now, and restored. */
export async function handQdrantChecks(runner: Runner, cfg: Config): Promise<CheckItem[]> {
  const q = qdrantTarget(cfg)!;
  const { installed, active } = await serviceState(runner, q.unit);
  return [
    item(
      `service ${q.unit}`,
      active,
      !installed ? "not installed" : active ? "active" : "not active",
    ),
    readinessItem(await qdrantReadyz(runner, q)),
    await restoreItem(runner, q),
  ];
}
