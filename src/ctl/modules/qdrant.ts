import { aptInstall, type AptOptions } from "../core/apt.ts";
import { type CheckItem, item } from "../core/check.ts";
import { type Config, qdrantOf } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { runChecked } from "../core/exec.ts";
import { isOwed, owe, settle } from "../core/pending.ts";
import { onlyNameDiffers } from "../core/places.ts";
import type { FetchResult, FileOptions, FolderOptions, Runner } from "../core/runner.ts";
import { ensureSecretFile, readSecret, secretInEnvFile } from "../core/secrets.ts";
import type { CheckResult, Step } from "../core/step.ts";
import {
  enableAndStart,
  needsReload,
  notLoaded,
  restart,
  UNIT_DIR,
  waitReady,
  writeUnit,
} from "../core/systemd.ts";
import {
  QDRANT_BIN,
  QDRANT_CONFIG_DIR,
  QDRANT_CONFIG_PATH,
  QDRANT_ENV_PATH,
  QDRANT_HOME,
  QDRANT_KEY_PATH,
  QDRANT_SNAPSHOTS,
  QDRANT_STORAGE,
  qdrantConfig,
  qdrantEnv,
  qdrantUnit,
} from "../templates/qdrant.ts";
import { webUiChecks, webUiSteps } from "./qdrant-web-ui.ts";
import { serviceCheck, serviceState, versionCheck } from "./system.ts";
import { NotFoundError } from "../core/errors.ts";

export const QDRANT_UNIT = "qdrant.service";
const UNIT = QDRANT_UNIT;
const RELEASES = "https://github.com/qdrant/qdrant/releases/download";

/**
 * Release asset per `uname -m`: the static musl build on both. The x86_64 gnu build of
 * 1.18.1 needs glibc 2.38, which Ubuntu 22.04 (glibc 2.35) lacks, so it does not start
 * there; aarch64 has only a musl build. `qdrant.sha256` must be the digest of the asset
 * for the host's architecture (decision 7).
 */
const ASSETS: Record<string, string> = {
  x86_64: "qdrant-x86_64-unknown-linux-musl.tar.gz",
  aarch64: "qdrant-aarch64-unknown-linux-musl.tar.gz",
};

/** The release tarball of qdrant for an architecture as `uname -m` names it, or undefined. */
export function qdrantAsset(arch: string): string | undefined {
  return ASSETS[arch];
}

/** Where install downloads a qdrant release tarball. */
export function qdrantAssetUrl(version: string, asset: string): string {
  return `${RELEASES}/v${version}/${asset}`;
}

/**
 * The sha256 of each release tarball n8c knows, by version and architecture: what
 * `discover` writes as `qdrant.sha256`. The example config carries the same digests.
 */
export const QDRANT_SHA256: Record<string, Record<string, string>> = {
  "1.18.1": {
    x86_64: "4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67",
    aarch64: "4220475986fafa389059360955f7998c8e95dfee4ceb13fb820938352d1979be",
  },
};

/** The qdrant version n8c's example config installs, and the one `discover` proposes. */
export const QDRANT_DEFAULT_VERSION = "1.18.1";

export const KEY_FILE: FileOptions = { mode: 0o640, owner: "root:qdrant" };
const ENV_FILE: FileOptions = { mode: 0o600, owner: "root:root" };
const CONFIG_FILE: FileOptions = { mode: 0o640, owner: "root:qdrant" };
// The two folders in QDRANT_HOME stand where the qdrant user can put a link: followed, it would
// hand that user whatever it points at.
const FOLDERS: [string, FolderOptions][] = [
  [QDRANT_CONFIG_DIR, { mode: 0o750, owner: "root:qdrant" }],
  [QDRANT_HOME, { mode: 0o750, owner: "qdrant:qdrant" }],
  [QDRANT_STORAGE, { mode: 0o750, owner: "qdrant:qdrant", noFollow: true }],
  [QDRANT_SNAPSHOTS, { mode: 0o750, owner: "qdrant:qdrant", noFollow: true }],
];

export interface QdrantInstallOptions {
  /** How long the readiness step waits for /readyz. Default 60000. */
  readyTimeoutMs?: number;
  /** Pause between readiness probes. Default 1000. */
  readyIntervalMs?: number;
  /** apt retries, for tests. */
  apt?: AptOptions;
}

const done: CheckResult = { state: "done" };
const needed = (reason: string): CheckResult => ({ state: "needed", reason });

async function readOrNull(runner: Runner, path: string): Promise<string | null> {
  try {
    return await runner.readFile(path);
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
}

/** Null when the path has the mode and owner in `want`; otherwise what is wrong. */
async function wrongMode(runner: Runner, path: string, want: FileOptions): Promise<string | null> {
  const st = await runner.stat(path);
  if (!st) return `${path} is missing`;
  const owner = `${st.owner}:${st.group}`;
  if (st.mode !== want.mode || owner !== want.owner) {
    return `${path} is ${owner} ${st.mode.toString(8)}, want ${want.owner} ${
      want.mode?.toString(8)
    }`;
  }
  return null;
}

/** The version `qdrant --version` reports ("qdrant 1.18.1"), or null. */
async function installedVersion(runner: Runner): Promise<string | null> {
  const res = await runner.run(QDRANT_BIN, ["--version"]);
  if (res.code !== 0) return null;
  return /(\d+\.\d+\.\d+)/.exec(res.stdout)?.[1] ?? "unknown";
}

/** The refusal of an installed qdrant of another version than the config; preflight gives it too. */
export function otherQdrantVersionMessage(installed: string, wanted: string): string {
  return `qdrant ${installed} is installed but the config says ${wanted}; qdrant upgrades are ` +
    `not supported by this version of n8c`;
}

/** The qdrant version installed at QDRANT_BIN, or null when there is none that runs. */
export function installedQdrantVersion(runner: Runner): Promise<string | null> {
  return installedVersion(runner);
}

/**
 * Download the release tarball into a fresh temp folder, check its sha256, unpack
 * it; only then stop a running service and install the binary (root 755).
 */
async function installBinary(ctx: InstallContext, apt: AptOptions): Promise<void> {
  const { runner } = ctx;
  const qdrant = qdrantOf(ctx.cfg);
  const have = await installedVersion(runner);
  if (have !== null && have !== qdrant.version) {
    throw new Error(otherQdrantVersionMessage(have, qdrant.version));
  }
  const arch = (await runChecked(runner, "uname", ["-m"])).stdout.trim();
  const asset = ASSETS[arch];
  if (!asset) {
    throw new Error(
      `qdrant has no release build for architecture ${arch}; n8c supports x86_64 and aarch64`,
    );
  }
  if ((await runner.run("curl", ["--version"])).code !== 0) {
    await aptInstall(runner, ["ca-certificates", "curl"], apt);
  }
  const tmp = (await runChecked(runner, "mktemp", ["-d", "/tmp/n8c-qdrant.XXXXXX"])).stdout
    .trim();
  if (!tmp.startsWith("/tmp/n8c-qdrant.")) throw new Error(`mktemp gave an odd path: ${tmp}`);
  try {
    const tarball = `${tmp}/qdrant.tar.gz`;
    const url = qdrantAssetUrl(qdrant.version, asset);
    await runChecked(
      runner,
      "curl",
      ["-fsSL", "--proto", "=https", "--tlsv1.2", "--retry", "3", "-o", tarball, url],
      { timeoutMs: 15 * 60 * 1000 },
    );
    const sum = (await runChecked(runner, "sha256sum", [tarball])).stdout.trim().split(/\s+/)[0];
    if (sum !== qdrant.sha256) {
      throw new Error(
        `sha256 of ${asset} is ${sum}, but qdrant.sha256 in the config is ${qdrant.sha256}; ` +
          `the download was deleted. qdrant.sha256 must be the checksum of ${asset}, ` +
          `the release tarball for this host's architecture (${arch})`,
      );
    }
    await runChecked(runner, "tar", ["-xzf", tarball, "-C", tmp, "--no-same-owner", "qdrant"]);
    if ((await serviceState(runner, "qdrant")).active) {
      await runChecked(runner, "systemctl", ["stop", "qdrant"]);
    }
    // Recorded before the binary lands, so a half-written one is not foreign next time.
    await ctx.state.record("qdrant", ctx.now());
    await runChecked(runner, "install", [
      "-m",
      "0755",
      "-o",
      "root",
      "-g",
      "root",
      `${tmp}/qdrant`,
      QDRANT_BIN,
    ]);
  } finally {
    await runner.remove(tmp);
  }
}

/**
 * Probe a running qdrant: /readyz answers 200, a protected endpoint refuses a
 * request without the API key and accepts one with it. Null when all holds,
 * otherwise what is wrong. The key travels only in a request header.
 */
async function probeKey(runner: Runner, base: string): Promise<string | null> {
  if (!(await runner.exists(QDRANT_KEY_PATH))) return `${QDRANT_KEY_PATH} is missing`;
  const without = await runner.fetch(`${base}/collections`, { timeoutMs: 5000 });
  if (without.status === 0) return `qdrant does not answer on ${base}`;
  if (without.status === 200) return `qdrant answers ${base}/collections without the API key`;
  const key = await readSecret(runner, QDRANT_KEY_PATH);
  const withKey = await runner.fetch(`${base}/collections`, {
    headers: { "api-key": key },
    timeoutMs: 5000,
  });
  if (withKey.status !== 200) {
    return `qdrant refuses the API key from ${QDRANT_KEY_PATH} (HTTP ${withKey.status})`;
  }
  return null;
}

/**
 * Install steps for qdrant, in order: the release binary for the host
 * architecture, checked against `qdrant.sha256` before unpacking (records
 * `qdrant`; an installed qdrant of another version is refused, as upgrades are
 * not supported yet; one that does not run at all is replaced); system user and group `qdrant`; its folders; the API key
 * `/etc/qdrant/api-key` (generated once, root:qdrant 640, never overwritten; a lost one comes back
 * from the env file); the env file that hands the key to qdrant; the config; the unit; start (or
 * restart when the env file, config or unit changed); readiness and API key
 * enforcement. A changed env file, config or unit records an owed restart
 * (`src/core/pending.ts`) before the write; the service step restarts and
 * settles it, so a run that dies in between is caught by the next one.
 *
 * The API key reaches qdrant as the environment variable
 * QDRANT__SERVICE__API_KEY, which systemd reads from `/etc/qdrant/qdrant.env`
 * (root 600; systemd reads it as root, qdrant itself never needs the file). So
 * the key is never an argument, and `/etc/qdrant/config.yaml` holds no secret.
 *
 * Without the `qdrant` block there are no steps: a qdrant on the host is left alone.
 */
export function qdrantInstallSteps(
  ctx: InstallContext,
  opts: QdrantInstallOptions = {},
): Step[] {
  const { runner, cfg } = ctx;
  const settings = cfg.qdrant;
  if (!settings) return [];
  const base = `http://127.0.0.1:${settings.httpPort}`;
  const version = settings.version;
  /** Before changing a file the running service reads at start: it owes a restart for a new setting. */
  const changing = async (path: string, want: string) => {
    const have = await readOrNull(runner, path);
    if (have !== want && !onlyNameDiffers(have, want)) await owe(runner, "qdrant-restart");
  };
  /** Why a file that differs is written; the old name in its comments costs no restart. */
  const why = (path: string, have: string, want: string, reason: string): CheckResult =>
    onlyNameDiffers(have, want)
      ? {
        state: "needed",
        reason: `only n8c's name in the comments of ${path} changes, so qdrant is not restarted`,
        nameOnly: true,
      }
      : needed(reason);

  const binary: Step = {
    name: `qdrant binary ${version}`,
    async check() {
      const have = await installedVersion(runner);
      if (have === version) return done;
      if (have !== null) throw new Error(otherQdrantVersionMessage(have, version));
      return needed(`${QDRANT_BIN} is missing`);
    },
    apply: () => installBinary(ctx, opts.apt ?? {}),
  };

  const user: Step = {
    name: "qdrant user",
    async check() {
      if ((await runner.run("getent", ["group", "qdrant"])).code !== 0) {
        return needed("group qdrant is missing");
      }
      if ((await runner.run("getent", ["passwd", "qdrant"])).code !== 0) {
        return needed("user qdrant is missing");
      }
      return done;
    },
    async apply() {
      if ((await runner.run("getent", ["group", "qdrant"])).code !== 0) {
        await runChecked(runner, "groupadd", ["--system", "qdrant"]);
      }
      if ((await runner.run("getent", ["passwd", "qdrant"])).code !== 0) {
        await runChecked(runner, "useradd", [
          "--system",
          "--gid",
          "qdrant",
          "--home-dir",
          QDRANT_HOME,
          "--no-create-home",
          "--shell",
          "/usr/sbin/nologin",
          "qdrant",
        ]);
      }
    },
  };

  const folders: Step = {
    name: "qdrant folders",
    async check() {
      for (const [path, want] of FOLDERS) {
        const st = await runner.stat(path);
        if (st && !st.isDirectory) throw new Error(`${path} exists and is not a folder`);
        const wrong = await wrongMode(runner, path, want);
        if (wrong) return needed(wrong);
      }
      return done;
    },
    async apply() {
      for (const [path, want] of FOLDERS) {
        if (await wrongMode(runner, path, want)) await runner.mkdir(path, want);
      }
    },
  };

  /** The key qdrant runs with when the key file is gone: a new one would lock out its clients. */
  const lostKey = async () =>
    await runner.exists(QDRANT_KEY_PATH)
      ? null
      : await secretInEnvFile(runner, QDRANT_ENV_PATH, "QDRANT__SERVICE__API_KEY");

  const apiKey: Step = {
    name: "qdrant API key",
    async check() {
      if (await lostKey() !== null) {
        return needed(`put ${QDRANT_KEY_PATH} back from ${QDRANT_ENV_PATH}`);
      }
      const wrong = await wrongMode(runner, QDRANT_KEY_PATH, KEY_FILE);
      return wrong ? needed(wrong) : done;
    },
    async apply() {
      const lost = await lostKey();
      if (lost !== null) {
        await runner.writeFile(QDRANT_KEY_PATH, `${lost}\n`, KEY_FILE);
        return;
      }
      if (await ensureSecretFile(runner, QDRANT_KEY_PATH, KEY_FILE) === "created") return;
      // An existing key is kept as it is; only its owner and mode are put right.
      if (await wrongMode(runner, QDRANT_KEY_PATH, KEY_FILE)) {
        await runChecked(runner, "chown", [KEY_FILE.owner!, QDRANT_KEY_PATH]);
        await runChecked(runner, "chmod", [KEY_FILE.mode!.toString(8), QDRANT_KEY_PATH]);
      }
    },
  };

  const envFile: Step = {
    name: "qdrant env file",
    async check() {
      if (!(await runner.exists(QDRANT_KEY_PATH))) {
        return needed(`${QDRANT_KEY_PATH} does not exist yet`);
      }
      const want = qdrantEnv(await readSecret(runner, QDRANT_KEY_PATH));
      const have = await readOrNull(runner, QDRANT_ENV_PATH);
      if (have === null) return needed(`${QDRANT_ENV_PATH} is missing`);
      if (have !== want) {
        return why(QDRANT_ENV_PATH, have, want, `${QDRANT_ENV_PATH} does not match ${QDRANT_KEY_PATH}`);
      }
      const wrong = await wrongMode(runner, QDRANT_ENV_PATH, ENV_FILE);
      return wrong ? needed(wrong) : done;
    },
    async apply() {
      const want = qdrantEnv(await readSecret(runner, QDRANT_KEY_PATH));
      await changing(QDRANT_ENV_PATH, want);
      await runner.writeFile(QDRANT_ENV_PATH, want, ENV_FILE);
    },
  };

  const configText = qdrantConfig(settings);
  const config: Step = {
    name: "qdrant config",
    async check() {
      const have = await readOrNull(runner, QDRANT_CONFIG_PATH);
      if (have === null) return needed(`${QDRANT_CONFIG_PATH} is missing`);
      if (have !== configText) {
        return why(QDRANT_CONFIG_PATH, have, configText, `${QDRANT_CONFIG_PATH} differs from the template`);
      }
      const wrong = await wrongMode(runner, QDRANT_CONFIG_PATH, CONFIG_FILE);
      return wrong ? needed(wrong) : done;
    },
    async apply() {
      await changing(QDRANT_CONFIG_PATH, configText);
      await runner.writeFile(QDRANT_CONFIG_PATH, configText, CONFIG_FILE);
    },
  };

  const unitText = qdrantUnit();
  const unit: Step = {
    name: "qdrant unit",
    async check() {
      const have = await readOrNull(runner, `${UNIT_DIR}/${UNIT}`);
      if (have === null) return needed(`${UNIT} is missing`);
      if (have !== unitText) {
        return why(`${UNIT_DIR}/${UNIT}`, have, unitText, `${UNIT} differs from the template`);
      }
      return await needsReload(runner, UNIT) ? needed(notLoaded(UNIT)) : done;
    },
    async apply() {
      await changing(`${UNIT_DIR}/${UNIT}`, unitText);
      await writeUnit(runner, UNIT, unitText);
    },
  };

  const service: Step = {
    name: "qdrant service",
    async check() {
      const s = await serviceState(runner, "qdrant");
      if (!s.active) return needed("qdrant is not running");
      if (!s.enabled) return needed("qdrant is not enabled");
      if (await isOwed(runner, "qdrant-restart")) {
        return needed("a restart is owed: its env file, config or unit changed");
      }
      return done;
    },
    async apply() {
      const s = await serviceState(runner, "qdrant");
      // A stopped service starts with the new files; only a running one needs the restart.
      if (!s.active || !s.enabled) await enableAndStart(runner, "qdrant");
      if (s.active && await isOwed(runner, "qdrant-restart")) await restart(runner, "qdrant");
      await settle(runner, "qdrant-restart");
    },
  };

  const readiness: Step = {
    name: "qdrant readiness",
    async check() {
      const ready = await runner.fetch(`${base}/readyz`, { timeoutMs: 5000 });
      if (ready.status !== 200) {
        return needed(`${base}/readyz answers ${ready.status || "nothing"}`);
      }
      const wrong = await probeKey(runner, base);
      return wrong ? needed(wrong) : done;
    },
    async apply() {
      const timeoutMs = opts.readyTimeoutMs ?? 60_000;
      const ok = await waitReady(
        async () => (await runner.fetch(`${base}/readyz`, { timeoutMs: 5000 })).status === 200,
        { timeoutMs, intervalMs: opts.readyIntervalMs ?? 1000 },
      );
      if (!ok) {
        throw new Error(
          `qdrant did not become ready on ${base}/readyz within ${
            Math.round(timeoutMs / 1000)
          } s; see journalctl -u qdrant`,
        );
      }
      const wrong = await probeKey(runner, base);
      if (wrong) throw new Error(wrong);
    },
  };

  const webUi = settings.webUi;
  if (!webUi) return [binary, user, folders, apiKey, envFile, config, unit, service, readiness];
  const ui = webUiSteps(ctx, webUi, {
    servedTimeoutMs: opts.readyTimeoutMs,
    servedIntervalMs: opts.readyIntervalMs,
    apt: opts.apt,
  });
  return [
    binary,
    user,
    folders,
    apiKey,
    envFile,
    ui.files,
    config,
    unit,
    service,
    readiness,
    ui.served,
  ];
}

/** The line of `status` for an answer of /readyz. */
export function readinessItem(res: FetchResult): CheckItem {
  const detail = res.status === 200
    ? "ready"
    : res.status === 0
    ? "no answer"
    : `HTTP ${res.status}`;
  return item("qdrant readiness", res.status === 200, detail);
}

export async function qdrantChecks(runner: Runner, cfg: Config): Promise<CheckItem[]> {
  const res = await runner.fetch(`http://127.0.0.1:${qdrantOf(cfg).httpPort}/readyz`, {
    timeoutMs: 5000,
  });
  return [
    await versionCheck(runner, "qdrant", "qdrant", ["--version"]),
    await serviceCheck(runner, "qdrant"),
    readinessItem(res),
    ...await webUiChecks(runner, cfg),
  ];
}
