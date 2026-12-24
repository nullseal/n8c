import { FakeRunner } from "../../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../../src/ctl/core/log.ts";
import type { FetchOptions, FetchResult, RunOptions, RunResult } from "../../../src/ctl/core/runner.ts";
import { runSteps, type Step } from "../../../src/ctl/core/step.ts";
import { qdrantInstallSteps } from "../../../src/ctl/modules/qdrant.ts";
import {
  QDRANT_BIN,
  QDRANT_CONFIG_PATH,
  QDRANT_KEY_PATH,
  QDRANT_WEB_UI_ROOT,
} from "../../../src/ctl/templates/qdrant.ts";
import { ctxFor } from "./helpers.ts";

export const TMP = "/tmp/n8nctl-qdrant.Ab12Cd";
export const TARBALL = `${TMP}/qdrant.tar.gz`;
export const UNIT_PATH = "/etc/systemd/system/qdrant.service";
// sha256 digests GitHub reports for the v1.18.1 release assets.
export const SUM_AARCH64 = "4220475986fafa389059360955f7998c8e95dfee4ceb13fb820938352d1979be";
export const SUM_X86_64 = "4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67";
export const BASE = "https://github.com/qdrant/qdrant/releases/download/v1.18.1";

// The web ui: sha256 of dist-qdrant.zip of qdrant-web-ui v0.2.12 (GitHub's digest, and the
// hash of a real download).
export const WEB_UI_SUM = "b2a898ce3a4b59e8e074415369e3c37fa8b245d43bb0757154909bdc150bd839";
export const WEB_UI_TMP = "/tmp/n8nctl-qdrant-web-ui.Zx98Yw";
export const WEB_UI_ZIP = `${WEB_UI_TMP}/dist-qdrant.zip`;
export const STAGING = `${QDRANT_WEB_UI_ROOT}/.n8nctl-unpack.Qw34Er`;
export const WEB_UI_URL =
  "https://github.com/qdrant/qdrant-web-ui/releases/download/v0.2.12/dist-qdrant.zip";

/** One entry of the zip as `unzip -Z` shows it: its type letter ("-", "d", "l", ...) and name. */
export interface ZipEntry {
  type: string;
  name: string;
}

/** The layout of the real dist-qdrant.zip, shortened. */
export function realEntries(): ZipEntry[] {
  return [
    { type: "d", name: "dist/" },
    { type: "-", name: "dist/index.html" },
    { type: "-", name: "dist/favicon.ico" },
    { type: "-", name: "dist/openapi.json" },
    { type: "d", name: "dist/assets/" },
    { type: "-", name: "dist/assets/index-Ab12.js" },
  ];
}

/**
 * A fake host that behaves like Ubuntu for the commands the qdrant steps run:
 * installing the binary changes what `qdrant --version` says, useradd creates
 * the user, systemctl changes the service state, and the HTTP API answers only
 * while the service runs and enforces the API key from the key file. A started
 * qdrant serves the web ui at /dashboard when its config names a static folder
 * that holds an index.html at start, as the real one does.
 */
export class QdrantHost extends FakeRunner {
  arch = "aarch64";
  /** What `qdrant --version` reports; null when the binary is missing. */
  version: string | null = null;
  /** The version inside the downloaded tarball. */
  releaseVersion = "1.18.1";
  /** sha256 of the downloaded tarball. */
  downloadedSum = SUM_AARCH64;
  users = new Set<string>();
  groups = new Set<string>();
  active = false;
  enabled = false;
  /** False: the HTTP API never answers. */
  answers = true;
  /** False: qdrant ignores the API key (as if it never reached it). */
  enforcesKey = true;
  /** Requests a just (re)started qdrant leaves unanswered, as the real one does while it loads. */
  warming = 0;
  fetches: { url: string; headers: Record<string, string> }[] = [];
  /** Starts and restarts of qdrant. */
  starts = 0;

  /** False: `unzip -v` fails, as on a host without unzip. */
  haveUnzip = true;
  /** sha256 of the downloaded web ui zip. */
  webUiSum = WEB_UI_SUM;
  /** The entries of the downloaded web ui zip. */
  webUiEntries: ZipEntry[] = realEntries();
  /** Lines `find` reports after the unzip (special files found in the unpacked tree). */
  specialFiles: string[] = [];
  /** True: the extracting unzip fails halfway, leaving some files. */
  unzipFails = false;
  /** The static folder the running qdrant read from its config at start, or null. */
  servedDir: string | null = null;

  override run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const line = [cmd, ...args].join(" ");
    this.calls.push({ cmd, args, opts, line });
    return Promise.resolve({ code: 0, stdout: "", stderr: "", ...this.answer(line) });
  }

  /** What a starting qdrant takes from its config: the static folder, if it holds the UI. */
  private start(): void {
    this.starts++;
    this.warming = 1;
    const cfg = this.files.get(QDRANT_CONFIG_PATH) ?? "";
    const dir = /^ {2}static_content_dir: (\S+)$/m.exec(cfg)?.[1] ?? null;
    this.servedDir = dir;
  }

  private answer(line: string): Partial<RunResult> {
    if (line === "uname -m") return { stdout: `${this.arch}\n` };
    if (line === `${QDRANT_BIN} --version`) {
      return this.version
        ? { stdout: `qdrant ${this.version}\n` }
        : { code: 127, stderr: `${QDRANT_BIN}: command not found` };
    }
    if (line === "mktemp -d /tmp/n8nctl-qdrant.XXXXXX") {
      this.dirs.set(TMP, { mode: 0o700 });
      return { stdout: `${TMP}\n` };
    }
    if (line === "mktemp -d /tmp/n8nctl-qdrant-web-ui.XXXXXX") {
      this.dirs.set(WEB_UI_TMP, { mode: 0o700 });
      return { stdout: `${WEB_UI_TMP}\n` };
    }
    if (line === `mktemp -d ${QDRANT_WEB_UI_ROOT}/.n8nctl-unpack.XXXXXX`) {
      if (!this.isFolder(QDRANT_WEB_UI_ROOT)) return { code: 1, stderr: "mktemp: failed" };
      this.dirs.set(STAGING, { mode: 0o700 });
      return { stdout: `${STAGING}\n` };
    }
    if (line === "curl --version") return { stdout: "curl 8.5.0\n" };
    if (line.startsWith("curl ") && line.endsWith(WEB_UI_URL)) {
      this.files.set(WEB_UI_ZIP, "zip");
      return {};
    }
    if (line.startsWith("curl ")) {
      this.files.set(TARBALL, "tarball");
      return {};
    }
    if (line === `sha256sum ${TARBALL}`) return { stdout: `${this.downloadedSum}  ${TARBALL}\n` };
    if (line === `sha256sum ${WEB_UI_ZIP}`) {
      return { stdout: `${this.webUiSum}  ${WEB_UI_ZIP}\n` };
    }
    if (line === "unzip -v") {
      return this.haveUnzip
        ? { stdout: "UnZip 6.00 of 20 April 2009, by Debian.\n" }
        : { code: 127, stderr: "unzip: command not found" };
    }
    if (line === `unzip -Z1 ${WEB_UI_ZIP}`) {
      return { stdout: this.webUiEntries.map((e) => `${e.name}\n`).join("") };
    }
    if (line === `unzip -Z ${WEB_UI_ZIP}`) {
      const n = this.webUiEntries.length;
      return {
        stdout: [
          `Archive:  ${WEB_UI_ZIP}`,
          `Zip file size: 6914312 bytes, number of entries: ${n}`,
          ...this.webUiEntries.map((e) =>
            `${e.type}rw-r--r--  3.0 unx      120 tx defN 26-May-21 13:49 ${e.name}`
          ),
          `${n} files, 16847517 bytes uncompressed, 6872600 bytes compressed:  59.2%`,
        ].map((l) => `${l}\n`).join(""),
      };
    }
    if (line === `unzip -q -o ${WEB_UI_ZIP} -d ${STAGING}`) {
      const files = this.webUiEntries.filter((e) => e.type === "-");
      for (const [i, e] of files.entries()) {
        if (this.unzipFails && i >= 2) return { code: 50, stderr: "error: disk full" };
        this.files.set(`${STAGING}/${e.name}`, `content of ${e.name}`);
      }
      return {};
    }
    if (line === `find ${STAGING} ! -type f ! -type d`) {
      return { stdout: this.specialFiles.map((f) => `${f}\n`).join("") };
    }
    if (line.startsWith("tar ")) {
      this.files.set(`${TMP}/qdrant`, "binary");
      return {};
    }
    if (line.startsWith("install ")) {
      this.version = this.releaseVersion;
      return {};
    }
    if (line === "getent passwd qdrant") return { code: this.users.has("qdrant") ? 0 : 2 };
    if (line === "getent group qdrant") return { code: this.groups.has("qdrant") ? 0 : 2 };
    if (line === "groupadd --system qdrant") {
      this.groups.add("qdrant");
      return {};
    }
    if (line.startsWith("useradd ")) {
      this.users.add("qdrant");
      return {};
    }
    if (line.startsWith("systemctl show qdrant ")) {
      const loaded = this.files.has(UNIT_PATH);
      return {
        stdout: `LoadState=${loaded ? "loaded" : "not-found"}\nActiveState=${
          this.active ? "active" : "inactive"
        }\nUnitFileState=${this.enabled ? "enabled" : "disabled"}\nNRestarts=0\n`,
      };
    }
    if (line === "systemctl daemon-reload") return {};
    if (line === "systemctl enable --now qdrant") {
      if (!this.active) this.start();
      this.active = this.enabled = true;
      return {};
    }
    if (line === "systemctl restart qdrant") {
      this.active = true;
      this.start();
      return {};
    }
    if (line === "systemctl stop qdrant") {
      this.active = false;
      return {};
    }
    if (line.startsWith("chmod ") || line.startsWith("chown ")) return {};
    return { code: 127, stderr: `${line.split(" ")[0]}: command not found` };
  }

  private isFolder(path: string): boolean {
    const prefix = `${path}/`;
    return this.dirs.has(path) ||
      [...this.files.keys(), ...this.dirs.keys()].some((k) => k.startsWith(prefix));
  }

  override fetch(url: string, opts: FetchOptions = {}): Promise<FetchResult> {
    const headers = opts.headers ?? {};
    this.fetches.push({ url, headers });
    if (!this.active || !this.answers || this.warming-- > 0) {
      return Promise.resolve({ status: 0, body: "refused" });
    }
    if (url.endsWith("/readyz")) {
      return Promise.resolve({ status: 200, body: "all shards are ready" });
    }
    const path = new URL(url).pathname;
    // qdrant whitelists /dashboard from the API key only when the static folder existed at start.
    const ui = this.servedDir !== null && this.isFolder(this.servedDir);
    if (ui && (path === "/dashboard" || path.startsWith("/dashboard/"))) {
      const file = path.replace(/^\/dashboard\/?/, "") || "index.html";
      const body = this.files.get(`${this.servedDir}/${file}`);
      return Promise.resolve(
        body === undefined ? { status: 404, body: "" } : { status: 200, body },
      );
    }
    const key = this.files.get(QDRANT_KEY_PATH)?.trim();
    if (this.enforcesKey && headers["api-key"] !== key) {
      return Promise.resolve({
        status: 401,
        body: "Must provide an API key or an Authorization bearer token",
      });
    }
    return Promise.resolve({ status: 200, body: '{"result":{"collections":[]},"status":"ok"}' });
  }
}

/** The web ui block of the config, as `qdrant.webUi`. */
export const WEB_UI = { version: "0.2.12", sha256: WEB_UI_SUM };

/** The qdrant steps for `r` with the example config; `webUi` adds the block. */
export function stepsFor(
  r: QdrantHost,
  log = new MemoryLogger(),
  webUi?: { version: string; sha256: string },
): Step[] {
  const ctx = ctxFor(r, log);
  ctx.cfg.qdrant!.sha256 = SUM_AARCH64;
  if (webUi) ctx.cfg.qdrant!.webUi = { ...webUi };
  return qdrantInstallSteps(ctx, { readyTimeoutMs: 30, readyIntervalMs: 5 });
}

/** A host with qdrant fully installed by n8c and running (with the web ui when given). */
export async function installedHost(
  webUi?: { version: string; sha256: string },
): Promise<QdrantHost> {
  const r = new QdrantHost();
  r.files.set("/etc/os-release", "ID=ubuntu\n");
  await runSteps(stepsFor(r, new MemoryLogger(), webUi), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  r.calls = [];
  r.fetches = [];
  r.starts = 0;
  return r;
}

export function step(steps: Step[], name: string): Step {
  const s = steps.find((x) => x.name === name);
  if (!s) throw new Error(`no step ${name}; have ${steps.map((x) => x.name).join(", ")}`);
  return s;
}

export function lines(r: FakeRunner): string[] {
  return r.calls.map((c) => c.line);
}
