import type { Action } from "../core/action.ts";
import { type CheckItem, item } from "../core/check.ts";
import { ALL_INTERFACES, type Config } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { DB_PASSWORD_KEY, N8N_ENV_PATH, readDbPassword } from "../core/db-password.ts";
import { usedKb } from "../core/disk.ts";
import { failure, runChecked } from "../core/exec.ts";
import { isOwed, owe, settle } from "../core/pending.ts";
import { onlyNameDiffers } from "../core/places.ts";
import type { FileStat, Runner } from "../core/runner.ts";
import {
  ensureSecretFile,
  inBothFiles,
  OPERATOR_SECRETS_PATH,
  readOperatorSecrets,
  readSecret,
  secretInEnvFile,
} from "../core/secrets.ts";
import type { Step } from "../core/step.ts";
import {
  enableAndStart,
  needsReload,
  notLoaded,
  restart,
  UNIT_DIR,
  waitReady,
  writeUnit,
} from "../core/systemd.ts";
import { n8nEnv, n8nUnit, webhookUrlName } from "../templates/n8n.ts";
import { parseProperties, serviceCheck, versionCheck } from "./system.ts";
import { NotFoundError } from "../core/errors.ts";

/**
 * npm's global prefix with NodeSource's Node.js on Ubuntu. The one place n8c
 * installs n8n: the install steps refuse another prefix, so the paths below,
 * which status and preflight read, are always the ones npm wrote.
 */
export const N8N_NPM_PREFIX = "/usr";
/** Where `npm install -g n8n` puts the package (`<prefix>/lib/node_modules`). */
export const N8N_PACKAGE_JSON = `${N8N_NPM_PREFIX}/lib/node_modules/n8n/package.json`;
/** The link npm makes to n8n's bin (`<prefix>/bin`); the unit's ExecStart. */
export const N8N_BIN = `${N8N_NPM_PREFIX}/bin/n8n`;

/** The installed n8n version, or that of the package.json at `path`; null when missing or unreadable. */
export async function installedN8nVersion(runner: Runner, path = N8N_PACKAGE_JSON): Promise<string | null> {
  try {
    const version = JSON.parse(await runner.readFile(path)).version;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

/**
 * Where n8c asks n8n whether it is ready: its listen address, or 127.0.0.1 when n8n
 * listens on all interfaces (0.0.0.0 includes the loopback).
 */
export function n8nProbeAddress(listenAddress: string): string {
  return listenAddress === ALL_INTERFACES ? "127.0.0.1" : listenAddress;
}

/** Ask n8n on `host` whether it is ready. Older versions have no /healthz/readiness. */
export async function n8nReady(
  runner: Runner,
  port: number,
  host = "127.0.0.1",
): Promise<{ ok: boolean; detail: string }> {
  const base = `http://${host}:${port}`;
  let res = await runner.fetch(`${base}/healthz/readiness`, { timeoutMs: 5000 });
  if (res.status === 404) res = await runner.fetch(`${base}/healthz`, { timeoutMs: 5000 });
  if (res.status === 200) return { ok: true, detail: "ready" };
  return { ok: false, detail: res.status === 0 ? "no answer" : `HTTP ${res.status}` };
}

async function memoryCapCheck(runner: Runner): Promise<CheckItem> {
  const name = "n8n memory cap";
  const res = await runner.run("systemctl", [
    "show",
    "n8n",
    "--property=LoadState,MemoryCurrent,MemoryMax",
  ]);
  if (res.code !== 0) return item(name, false, "not installed");
  const p = parseProperties(res.stdout);
  // systemctl show exits 0 for a unit that does not exist.
  if (p.LoadState !== "loaded") return item(name, false, "not installed");
  const max = Number(p.MemoryMax);
  if (!Number.isFinite(max) || max <= 0) return item(name, false, "no memory cap");
  // "[not set]" when memory accounting is off; Number() of "" would be 0.
  const current = /^\d+$/.test(p.MemoryCurrent ?? "") ? Number(p.MemoryCurrent) : NaN;
  const mb = (bytes: number) => Math.round(bytes / 1048576);
  const used = Number.isFinite(current) ? `${mb(current)} MB` : "unknown";
  return item(name, true, `${used} of ${mb(max)} MB`);
}

export async function n8nChecks(runner: Runner, cfg: Config): Promise<CheckItem[]> {
  const installed = await installedN8nVersion(runner);
  const versionItem = installed === null
    ? item("n8n version", false, "not installed")
    : installed === cfg.n8n.version
    ? item("n8n version", true, installed)
    : item("n8n version", false, `${installed} installed, config says ${cfg.n8n.version}`);
  const ready = await n8nReady(runner, cfg.n8n.port, n8nProbeAddress(cfg.n8n.listenAddress));
  return [
    versionItem,
    await versionCheck(runner, "node", "node", ["--version"]),
    await serviceCheck(runner, "n8n"),
    item("n8n readiness", ready.ok, ready.detail),
    await memoryCapCheck(runner),
  ];
}

export const N8N_HOME = "/var/lib/n8n";
export const N8N_CONFIG_DIR = "/etc/n8n";
export const N8N_KEY_PATH = "/etc/n8n/encryption-key";
/**
 * The encryption key and the env file are root-only: systemd reads the env file as root
 * (EnvironmentFile=) and hands the values to n8n in its environment, and n8c copies
 * the key into the env file. The n8n user never needs to read either file.
 */
const SECRET_FILE = { mode: 0o600, owner: "root:root" };
const UNIT = "n8n.service";

/** npm runs as root with root's own HOME (cache, settings) and no network chatter. */
const NPM_ENV: Record<string, string> = {
  HOME: "/root",
  npm_config_update_notifier: "false",
  npm_config_fund: "false",
  npm_config_audit: "false",
};

/** mktemp template for npm's cache during the n8n install. */
const NPM_CACHE_TEMPLATE = "/var/tmp/n8c-npm.XXXXXX";

/** Knobs for tests; the defaults suit a real host. */
export interface N8nInstallOptions {
  /** How long to wait for n8n to become ready. The first start runs DB migrations. */
  readyTimeoutMs?: number;
  readyIntervalMs?: number;
  npmAttempts?: number;
  npmRetryDelayMs?: number;
}

const NOT_FOUND = 127;

/**
 * True when npm is installed and its global prefix is N8N_NPM_PREFIX; false when
 * npm is not installed yet. Another prefix (an npmrc `prefix`, a Node.js not from
 * NodeSource) is an error: n8n would land where status and preflight do not look.
 */
export async function npmReady(runner: Runner): Promise<boolean> {
  const args = ["prefix", "-g"];
  // Checks and dry runs ask this too: without it npm writes a log file in root's home each time.
  const env = { ...NPM_ENV, npm_config_logs_max: "0" };
  const res = await runner.run("npm", args, { env });
  if (res.code === NOT_FOUND) return false;
  if (res.code !== 0) throw new Error(failure("npm", args, res));
  const prefix = res.stdout.trim().replace(/\/+$/, "");
  if (prefix !== N8N_NPM_PREFIX) {
    throw new Error(
      `npm's global prefix is ${JSON.stringify(prefix).slice(1, -1)}, but n8c expects ` +
        `${N8N_NPM_PREFIX} (Node.js from NodeSource without a prefix setting in an npmrc)`,
    );
  }
  return true;
}

async function requireNpm(runner: Runner): Promise<void> {
  if (!(await npmReady(runner))) {
    throw new Error("npm not found: Node.js must be installed before n8n (the node step)");
  }
}

async function installedVersion(runner: Runner): Promise<string | null> {
  let text: string;
  try {
    text = await runner.readFile(N8N_PACKAGE_JSON);
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
  try {
    const version = JSON.parse(text).version;
    if (typeof version === "string") return version;
  } catch {
    // Reported below.
  }
  throw new Error(`${N8N_PACKAGE_JSON} has no version`);
}

/** The refusal of an installed n8n of another version than the config; preflight gives it too. */
export function otherVersionMessage(installed: string, wanted: string): string {
  return `n8n ${installed} is installed but the config says ${wanted}; install never changes ` +
    `the n8n version: use \`n8c ctl upgrade\``;
}

function refuseOtherVersion(installed: string, wanted: string): Error {
  return new Error(otherVersionMessage(installed, wanted));
}

async function unitProps(runner: Runner): Promise<Record<string, string>> {
  const res = await runner.run("systemctl", [
    "show",
    "n8n",
    "--property=LoadState,ActiveState,SubState,UnitFileState,NRestarts",
  ]);
  return res.code === 0 ? parseProperties(res.stdout) : {};
}

const running = (p: Record<string, string>) =>
  p.ActiveState === "active" || p.ActiveState === "activating";

function sameOwnerMode(
  st: FileStat | null,
  mode: number,
  owner: string,
  group: string,
  dir: boolean,
): boolean {
  return st !== null && st.isDirectory === dir && st.isFile === !dir && st.mode === mode &&
    st.owner === owner && st.group === group;
}

/** getent: 0 found, 2 not found. */
async function getent(runner: Runner, db: string, key: string): Promise<string | null> {
  const res = await runner.run("getent", [db, key]);
  if (res.code === 0) return res.stdout.trim();
  if (res.code === 2) return null;
  throw new Error(failure("getent", [db, key], res));
}

function userStep(ctx: InstallContext): Step {
  const { runner } = ctx;
  const look = async () => {
    const group = await getent(runner, "group", "n8n");
    const user = await getent(runner, "passwd", "n8n");
    if (user !== null) {
      const home = user.split(":")[5];
      if (home !== N8N_HOME) {
        throw new Error(`user n8n exists with home ${home}, expected ${N8N_HOME}`);
      }
    }
    return { group: group !== null, user: user !== null };
  };
  return {
    name: "n8n user",
    async check() {
      const { group, user } = await look();
      if (group && user) return { state: "done" };
      return { state: "needed", reason: `create system ${user ? "group" : "user"} n8n` };
    },
    async apply() {
      const { group, user } = await look();
      if (!group) await runChecked(runner, "groupadd", ["--system", "n8n"]);
      if (!user) {
        await runChecked(runner, "useradd", [
          "--system",
          "--gid",
          "n8n",
          "--home-dir",
          N8N_HOME,
          "--no-create-home",
          "--shell",
          "/usr/sbin/nologin",
          "n8n",
        ]);
      }
    },
  };
}

const FOLDERS = [
  { path: N8N_CONFIG_DIR, owner: "root", group: "n8n" },
  { path: N8N_HOME, owner: "n8n", group: "n8n" },
];

function foldersStep(ctx: InstallContext): Step {
  const { runner } = ctx;
  return {
    name: "n8n folders",
    async check() {
      for (const f of FOLDERS) {
        if (!sameOwnerMode(await runner.stat(f.path), 0o750, f.owner, f.group, true)) {
          return { state: "needed", reason: `${f.path} as ${f.owner}:${f.group} 750` };
        }
      }
      return { state: "done" };
    },
    async apply() {
      for (const f of FOLDERS) {
        await runner.mkdir(f.path, { mode: 0o750, owner: `${f.owner}:${f.group}` });
      }
    },
  };
}

function packageStep(ctx: InstallContext, opts: Required<N8nInstallOptions>): Step {
  const { runner, cfg } = ctx;
  const wanted = cfg.n8n.version;
  return {
    name: "n8n package",
    async check() {
      if (!(await npmReady(runner))) {
        return { state: "needed", reason: `npm install -g n8n@${wanted} (npm not found yet)` };
      }
      const installed = await installedVersion(runner);
      if (installed === null) return { state: "needed", reason: `npm install -g n8n@${wanted}` };
      if (installed !== wanted) throw refuseOtherVersion(installed, wanted);
      if (!(await ctx.state.has("n8n"))) {
        return { state: "needed", reason: "record n8n in the state file" };
      }
      return { state: "done" };
    },
    async apply() {
      await requireNpm(runner);
      const installed = await installedVersion(runner);
      if (installed !== null && installed !== wanted) throw refuseOtherVersion(installed, wanted);
      // Recorded first: preflight found no n8n, and an npm run that fails halfway may
      // leave a package.json behind that the next preflight must not take as foreign.
      await ctx.state.record("n8n", ctx.now());
      if (installed === null) {
        await npmInstallN8n(ctx, wanted, {
          attempts: opts.npmAttempts,
          retryDelayMs: opts.npmRetryDelayMs,
        });
      }
    },
  };
}

/**
 * `npm install -g n8n@<version>` under umask 022 (the n8n user must read the package), with
 * npm's download cache (over 1 GB) in a temporary folder under /var/tmp that is removed
 * afterwards, up to `attempts` tries of 30 minutes each. Then the package must be that version
 * and N8N_BIN must exist. Over an installed n8n it replaces it in place, newer or older; when
 * npm fails before it starts, the old package stays (phase 4 plan, facts).
 */
export async function npmInstallN8n(
  ctx: InstallContext,
  version: string,
  opts: { attempts: number; retryDelayMs: number },
): Promise<void> {
  const { runner } = ctx;
  await requireNpm(runner);
  const args = ["-c", 'umask 022 && exec "$@"', "sh", "npm", "install", "-g", `n8n@${version}`];
  const cache = (await runChecked(runner, "mktemp", ["-d", NPM_CACHE_TEMPLATE])).stdout.trim();
  if (!cache.startsWith(NPM_CACHE_TEMPLATE.replace(/X+$/, ""))) {
    throw new Error(`mktemp gave an odd path: ${cache}`);
  }
  try {
    const env = { ...NPM_ENV, npm_config_cache: cache };
    for (let attempt = 1;; attempt++) {
      const res = await runner.run("sh", args, { env, timeoutMs: 30 * 60_000 });
      if (res.code === 0 && !res.timedOut) break;
      if (attempt >= opts.attempts) {
        throw new Error(failure("sh", args, res, ` (attempt ${attempt})`));
      }
      ctx.log.info(`npm install failed (attempt ${attempt}), retrying`);
      await new Promise((r) => setTimeout(r, opts.retryDelayMs));
    }
  } finally {
    await runner.remove(cache);
  }
  const installed = await installedVersion(runner);
  if (installed !== version) {
    throw new Error(`npm installed n8n ${installed ?? "nothing"}, expected ${version}`);
  }
  if (!(await runner.exists(N8N_BIN))) {
    throw new Error(`n8n installed but ${N8N_BIN} is missing`);
  }
}

/** The folder npm installs n8n into. */
export const N8N_PACKAGE_DIR = `${N8N_NPM_PREFIX}/lib/node_modules/n8n`;
const MB = 1024;

/**
 * The disk an `npm install -g n8n@<version>` over the installed n8n needs, in kB per path, for
 * `spaceProblems` (phase 4 plan, decision 7): room for a second copy of the package (as big as
 * the installed one, 3 GB when there is none) plus 512 MB, and 1536 MB for npm's cache.
 */
export async function npmSpaceNeeds(runner: Runner): Promise<[string, number][]> {
  const pkg = await usedKb(runner, N8N_PACKAGE_DIR);
  return [
    [`${N8N_NPM_PREFIX}/lib/node_modules`, (pkg > 0 ? pkg : 3072 * MB) + 512 * MB],
    ["/var/tmp", 1536 * MB],
  ];
}

/** The shell line an operator runs to put n8n `version` back by hand. */
export function npmInstallLine(version: string): string {
  return `sh -c 'umask 022 && npm install -g n8n@${version}'`;
}

/**
 * Replaces the installed n8n with `version` (npmInstallN8n). Its undo line reinstalls
 * `previous`, when that is known.
 */
export function n8nPackageAction(
  ctx: InstallContext,
  version: string,
  previous: string | null,
  opts: { attempts: number; retryDelayMs: number } = { attempts: 3, retryDelayMs: 10_000 },
): Action {
  return {
    name: `n8n: npm install -g n8n@${version}`,
    undo: previous === null ? [] : [npmInstallLine(previous)],
    run: () => npmInstallN8n(ctx, version, opts),
  };
}

/**
 * The encryption key in the env file, as `n8nEnv` wrote it, or null. When the key file is gone
 * this is the key n8n's credentials are encrypted with; a new one could not read them.
 */
function keyInEnvFile(runner: Runner): Promise<string | null> {
  return secretInEnvFile(runner, N8N_ENV_PATH, "N8N_ENCRYPTION_KEY");
}

/**
 * What systemd changes in `key` when it reads it from its unquoted line in the env file (seen on 249
 * and 255): it drops backslashes and a quote at the start, and a line break ends the value. Every
 * other character arrives as written.
 */
export function changedBySystemd(key: string): string[] {
  return [
    ...(key.includes("\\") ? ["a backslash"] : []),
    ...(/^['"]/.test(key) ? ["a quote at its start"] : []),
    ...(/[\r\n]/.test(key) ? ["a line break"] : []),
  ];
}

/**
 * Whether the encryption key file holds a key that would reach n8n changed. `problem`: n8n does not
 * run with it yet, so install must stop. `warning`: the env file has it already; n8n keeps the key it
 * first got in its own config and refuses another, so nothing may be changed. Null when all is well.
 * Neither text shows the key.
 */
export async function encryptionKeyTrouble(
  runner: Runner,
): Promise<{ problem: string } | { warning: string } | null> {
  if (!(await runner.exists(N8N_KEY_PATH))) return null;
  const key = (await runner.readFile(N8N_KEY_PATH)).trim();
  const found = changedBySystemd(key);
  if (found.length === 0) return null;
  const what = [found.slice(0, -1).join(", "), found.at(-1)].filter((w) => w).join(" and ");
  const env = await runner.exists(N8N_ENV_PATH) ? await runner.readFile(N8N_ENV_PATH) : "";
  if (env.includes(`\nN8N_ENCRYPTION_KEY=${key}\n`)) {
    return {
      warning: `${N8N_KEY_PATH} holds ${what}, which systemd changes on the way to n8n: n8n runs ` +
        "with another key than the file holds and cannot read credentials saved with the file's. " +
        "Install leaves both as they are, because n8n does not start with another key than its " +
        `first; the key it uses is encryptionKey in ${N8N_HOME}/.n8n/config`,
    };
  }
  return {
    problem: `${N8N_KEY_PATH} holds ${what}, which systemd would change on the way to n8n: n8n ` +
      "would run with another key and could not read the credentials saved with this one. Delete " +
      "the file, so that install makes a new key, and move the credentials with n8n's own export " +
      "and import (docs/ctl/discover.md, section 4)",
  };
}

function keyStep(ctx: InstallContext): Step {
  const { runner } = ctx;
  return {
    name: "n8n encryption key",
    async check() {
      const st = await runner.stat(N8N_KEY_PATH);
      if (st === null) {
        const reason = await keyInEnvFile(runner) === null
          ? `generate ${N8N_KEY_PATH}`
          : `put ${N8N_KEY_PATH} back from ${N8N_ENV_PATH}`;
        return { state: "needed", reason };
      }
      if (!sameOwnerMode(st, 0o600, "root", "root", false)) {
        return { state: "needed", reason: `set ${N8N_KEY_PATH} to root:root 600` };
      }
      return { state: "done" };
    },
    async apply() {
      const lost = await runner.exists(N8N_KEY_PATH) ? null : await keyInEnvFile(runner);
      if (lost !== null) {
        await runner.writeFile(N8N_KEY_PATH, `${lost}\n`, SECRET_FILE);
        return;
      }
      const how = await ensureSecretFile(runner, N8N_KEY_PATH, SECRET_FILE);
      if (how === "kept") {
        // Never rewrite an existing key; only fix its owner and mode.
        await runChecked(runner, "chown", ["root:root", N8N_KEY_PATH]);
        await runChecked(runner, "chmod", ["600", N8N_KEY_PATH]);
      }
    },
  };
}

/**
 * The env file content for `cfg` (the config's, or for an upgrade the config with the new
 * n8n.version), or a reason it cannot be rendered yet. Never log the content.
 */
async function renderEnv(
  ctx: InstallContext,
  cfg: Config = ctx.cfg,
): Promise<{ content: string } | { missing: string }> {
  const { runner } = ctx;
  const dbPassword = await readDbPassword(runner);
  if (dbPassword === null) {
    return { missing: `${N8N_ENV_PATH} has no ${DB_PASSWORD_KEY} (the postgres step makes it)` };
  }
  if (!(await runner.exists(N8N_KEY_PATH))) return { missing: `${N8N_KEY_PATH} is missing` };
  const encryptionKey = await readSecret(runner, N8N_KEY_PATH);
  const secrets = await readOperatorSecrets(runner);
  const { smtpPassword, n8nEnv: extra } = secrets;
  if (cfg.n8n.smtp && smtpPassword === undefined) {
    return { missing: `n8n.smtp is set but ${OPERATOR_SECRETS_PATH} has no smtpPassword` };
  }
  const both = inBothFiles(cfg.n8n.env, secrets);
  if (both) return { missing: both };
  return { content: n8nEnv(cfg, { dbPassword, encryptionKey, smtpPassword, extra }) };
}

/**
 * For an upgrade to n8n `version`: write the env file as install would for that version, when that
 * differs from the file for the installed one (the webhook variable, see `webhookUrlName`). Null
 * when the file stays as it is. n8n must be stopped: the start that follows reads the file, so no
 * restart is owed. The write replaces the file whole or not at all.
 */
export function n8nEnvAction(ctx: InstallContext, version: string): Action | null {
  const target: Config = { ...ctx.cfg, n8n: { ...ctx.cfg.n8n, version } };
  const probe = { dbPassword: "-", encryptionKey: "-", smtpPassword: "-" };
  if (n8nEnv(target, probe) === n8nEnv(ctx.cfg, probe)) return null;
  return {
    name: `n8n env file: ${webhookUrlName(version)} for n8n ${version} in ${N8N_ENV_PATH}`,
    async run() {
      const r = await renderEnv(ctx, target);
      if ("missing" in r) throw new Error(r.missing);
      await ctx.runner.writeFile(N8N_ENV_PATH, r.content, SECRET_FILE);
    },
  };
}

function envStep(ctx: InstallContext): Step {
  const { runner } = ctx;
  return {
    name: "n8n env file",
    async check() {
      const r = await renderEnv(ctx);
      if ("missing" in r) {
        return { state: "needed", reason: `write ${N8N_ENV_PATH} (${r.missing})` };
      }
      const current = await runner.readFile(N8N_ENV_PATH).catch(() => null);
      if (current !== r.content) {
        if (!onlyNameDiffers(current, r.content)) return { state: "needed", reason: `write ${N8N_ENV_PATH}` };
        return {
          state: "needed",
          reason: `write ${N8N_ENV_PATH}: only n8c's name in its comments changes, so n8n is not restarted`,
          nameOnly: true,
        };
      }
      if (!sameOwnerMode(await runner.stat(N8N_ENV_PATH), 0o600, "root", "root", false)) {
        return { state: "needed", reason: `set ${N8N_ENV_PATH} to root:root 600` };
      }
      return { state: "done" };
    },
    async apply() {
      const r = await renderEnv(ctx);
      if ("missing" in r) throw new Error(r.missing);
      // A running n8n reads the env file only at start: the service step restarts it.
      const current = await runner.readFile(N8N_ENV_PATH).catch(() => null);
      if (current !== r.content && !onlyNameDiffers(current, r.content)) {
        await owe(runner, "n8n-restart");
      }
      await runner.writeFile(N8N_ENV_PATH, r.content, SECRET_FILE);
    },
  };
}

function unitStep(ctx: InstallContext): Step {
  const { runner, cfg } = ctx;
  const path = `${UNIT_DIR}/${UNIT}`;
  return {
    name: "n8n unit",
    async check() {
      if (!(await npmReady(runner))) {
        return { state: "needed", reason: `write ${path} (npm not found yet)` };
      }
      const current = await runner.readFile(path).catch(() => null);
      if (current !== n8nUnit(cfg, N8N_BIN)) {
        return { state: "needed", reason: `write ${path}` };
      }
      if (await needsReload(runner, UNIT)) return { state: "needed", reason: notLoaded(UNIT) };
      return { state: "done" };
    },
    async apply() {
      await requireNpm(runner);
      if (!(await runner.exists(N8N_BIN))) throw new Error(`${N8N_BIN} is missing`);
      const content = n8nUnit(cfg, N8N_BIN);
      if ((await runner.readFile(path).catch(() => null)) !== content) {
        await owe(runner, "n8n-restart");
      }
      await writeUnit(runner, UNIT, content);
    },
  };
}

function serviceStep(ctx: InstallContext): Step {
  const { runner } = ctx;
  return {
    name: "n8n service",
    async check() {
      const p = await unitProps(runner);
      if (p.UnitFileState !== "enabled" || !running(p)) {
        return { state: "needed", reason: "enable and start n8n" };
      }
      if (await isOwed(runner, "n8n-restart")) {
        return { state: "needed", reason: "restart n8n: its env file or unit changed" };
      }
      return { state: "done" };
    },
    async apply() {
      const p = await unitProps(runner);
      // A stopped n8n starts with the new files; only a running one needs the restart.
      if (running(p) && await isOwed(runner, "n8n-restart")) await restart(runner, UNIT);
      if (p.UnitFileState !== "enabled" || !running(p)) await enableAndStart(runner, UNIT);
      await settle(runner, "n8n-restart");
    },
  };
}

function readinessStep(ctx: InstallContext, opts: Required<N8nInstallOptions>): Step {
  const { runner, cfg } = ctx;
  const port = cfg.n8n.port;
  const host = n8nProbeAddress(cfg.n8n.listenAddress);
  return {
    name: "n8n readiness",
    async check() {
      const r = await n8nReady(runner, port, host);
      if (r.ok) return { state: "done" };
      return { state: "needed", reason: `wait for n8n on ${host}:${port} (${r.detail})` };
    },
    async apply() {
      await waitForN8n(ctx, opts);
    },
  };
}

/** How a wait for n8n ended without n8n being ready. */
export type NotReadyKind = "failed" | "stopped" | "restarting" | "timeout";

export class N8nNotReady extends Error {
  readonly kind: NotReadyKind;
  constructor(kind: NotReadyKind, message: string) {
    super(message);
    this.kind = kind;
    this.name = "N8nNotReady";
  }
}

/**
 * Wait until n8n answers its readiness endpoint (`/healthz/readiness`, `/healthz` on 404).
 * Stops early when the unit failed or stopped, or when it restarted `maxRestarts` times
 * (default 3; systemd counts the restarts from the last manual start). A timeout while the unit
 * is still active means n8n is still starting, which after a new version means migrating its
 * database. Throws N8nNotReady with the kind.
 */
export async function waitForN8n(
  ctx: InstallContext,
  opts: { readyTimeoutMs: number; readyIntervalMs: number; maxRestarts?: number },
): Promise<void> {
  const { runner, cfg } = ctx;
  const port = cfg.n8n.port;
  const host = n8nProbeAddress(cfg.n8n.listenAddress);
  const maxRestarts = opts.maxRestarts ?? 3;
  let ready = false;
  let props: Record<string, string> = {};
  const restarts = () => Number(props.NRestarts) || 0;
  await waitReady(async () => {
    if ((await n8nReady(runner, port, host)).ok) return ready = true;
    props = await unitProps(runner);
    return props.ActiveState === "failed" || props.ActiveState === "inactive" ||
      restarts() >= maxRestarts;
  }, { timeoutMs: opts.readyTimeoutMs, intervalMs: opts.readyIntervalMs });
  if (ready) return;
  const logs = "see `journalctl -u n8n`";
  const secs = Math.round(opts.readyTimeoutMs / 1000);
  if (props.ActiveState === "failed") {
    throw new N8nNotReady("failed", `n8n.service failed; ${logs}`);
  }
  if (props.ActiveState === "inactive") {
    throw new N8nNotReady("stopped", `n8n.service stopped; ${logs}`);
  }
  if (restarts() >= maxRestarts) {
    throw new N8nNotReady(
      "restarting",
      `n8n keeps restarting (${restarts()} restarts) without becoming ready; ${logs}`,
    );
  }
  if (props.SubState === "auto-restart" || restarts() > 0) {
    throw new N8nNotReady(
      "restarting",
      `n8n is not ready after ${secs} s and keeps restarting (${props.NRestarts ?? "?"} ` +
        `restarts); ${logs}`,
    );
  }
  throw new N8nNotReady(
    "timeout",
    `n8n is still starting: not ready after ${secs} s (the first start runs database ` +
      `migrations, which can take a while); the unit is ${props.ActiveState ?? "unknown"}. ` +
      `Follow it with \`journalctl -u n8n -f\` and run install again once it is ready`,
  );
}

/**
 * Install steps for n8n, in order: system user and group `n8n`; `/etc/n8n`
 * (root:n8n 750) and `/var/lib/n8n` (n8n:n8n 750); `npm install -g
 * n8n@<n8n.version>` (refuses when another version is installed: that is
 * `upgrade`'s job; records `n8n` in the state file); the encryption key
 * (root:root 600, never overwritten); the env file (root:root 600) from
 * `src/templates/n8n.ts`; the unit with `ExecStart` = N8N_BIN (npm's global
 * prefix must be N8N_NPM_PREFIX, so status and preflight find what npm installed);
 * enable and start; readiness. A changed env file or unit records an owed
 * restart (`src/core/pending.ts`) before the write; the service step restarts a
 * running n8n and settles it, so a run that dies in between is caught next time.
 * Node.js and the database password (postgres step) must exist when applying.
 */
export function n8nInstallSteps(ctx: InstallContext, options: N8nInstallOptions = {}): Step[] {
  const opts: Required<N8nInstallOptions> = {
    readyTimeoutMs: 15 * 60_000,
    readyIntervalMs: 5000,
    npmAttempts: 3,
    npmRetryDelayMs: 10_000,
    ...options,
  };
  return [
    userStep(ctx),
    foldersStep(ctx),
    packageStep(ctx, opts),
    keyStep(ctx),
    envStep(ctx),
    unitStep(ctx),
    serviceStep(ctx),
    readinessStep(ctx, opts),
  ];
}
