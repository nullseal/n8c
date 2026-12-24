import type { ActionWatch } from "../../../src/ctl/core/action.ts";
import { type Config, DEFAULT_CONFIG_PATH, parseConfig } from "../../../src/ctl/core/config.ts";
import type { InstallContext } from "../../../src/ctl/core/context.ts";
import { FakeRunner } from "../../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../../src/ctl/core/log.ts";
import type { FetchOptions, FetchResult, RunOptions, RunResult } from "../../../src/ctl/core/runner.ts";
import { OPERATOR_SECRETS_PATH } from "../../../src/ctl/core/secrets.ts";
import { STATE_PATH, type UpgradeRecord } from "../../../src/ctl/core/state.ts";
import { scramVerifier } from "../../../src/ctl/modules/postgres.ts";
import { npmVersionUrl } from "../../../src/ctl/modules/system.ts";
import { QDRANT_KEY_PATH, QDRANT_SNAPSHOTS, QDRANT_STORAGE } from "../../../src/ctl/templates/qdrant.ts";
import { ctxFor, EXAMPLE_YAML, UBUNTU_24 } from "./helpers.ts";

export const FROM = "2.49.9";
export const TO = "2.50.16";
export const DIR = "/var/backups/n8n";
export const PW = "c0ffee".repeat(8);
export const KEY = "5ec2e7".repeat(10);
export const SMTP_PW = "5m7p".repeat(6);
export const SUM = "a".repeat(64);
export const PKG = "/usr/lib/node_modules/n8n/package.json";
export const BIN = "/usr/bin/n8n";
export const READY = "http://127.0.0.1:5678/healthz/readiness";
export const NPM_CACHE = "/var/tmp/n8nctl-npm.Ab12Cd";
export const SNAP = "full-snapshot-2026-12-13-03-00-00.snapshot";
/** The example config without its nginx block, comments and all, as a host of setup A has it. */
export const YAML = EXAMPLE_YAML.replace(/^nginx:\n(?:(?: .*)?\n)*/m, "");
/** YAML without its qdrant block too, up to the comment of the next block. */
export const YAML_NO_QDRANT = YAML.replace(/^qdrant:\n(?:(?: .*)?\n)*/m, "");
export const DF = (availKb: number) =>
  `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 25000000 1 ${availKb} 9% /\n`;

/** YAML with n8n.version set to `version` (the line of the example config). */
export function yamlAt(version: string, yaml = YAML): string {
  return yaml.replace(/^( {2}version: )\d+\.\d+\.\d+/m, `$1${version}`);
}

/** The npm registry's answer for n8n `version` with `engines.node` = `node`. */
export function registryAnswer(version: string, node = ">=24.0.0"): FetchResult {
  return { status: 200, body: JSON.stringify({ name: "n8n", version, engines: { node } }) };
}

/** A complete backup manifest of n8n `n8nVersion`. */
export function manifestOf(n8nVersion: string, over: Record<string, unknown> = {}): string {
  const files = ["db.dump", "etc-n8n.tar.gz", "var-lib-n8n.tar.gz", "qdrant.snapshot"];
  return JSON.stringify({
    formatVersion: 1,
    status: "complete",
    createdAt: "2026-12-12T02:30:00Z",
    n8nctlVersion: "0.4.0",
    n8nVersion,
    nodeVersion: "24.1.0",
    postgresVersion: "16.4",
    qdrantVersion: "1.18.1",
    database: "n8n",
    n8nRunning: false,
    files: Object.fromEntries(files.map((f) => [f, { size: f.length, sha256: SUM }])),
    qdrantCollections: ["docs"],
    warnings: [],
    ...over,
  });
}

/**
 * A host that n8c installed with YAML (no nginx block), n8n `installed` running and ready.
 * It plays the effect of what upgrade and rollback run: npm installs the version asked (or
 * `npmInstalls`), apt brings `aptNode`, pg_dump and tar write their files, unpacking
 * etc-n8n.tar.gz brings back the env file, and n8n answers ready unless `ready` is false.
 */
export class UpgradeHost extends FakeRunner {
  /** What `node --version` prints; null: there is no Node.js. */
  node: string | null = "v24.1.0";
  /** What `apt-get install nodejs` brings; null makes apt fail. */
  aptNode: string | null = "v24.11.1";
  /** What npm installs; undefined: the version asked; null: npm fails and changes nothing. */
  npmInstalls: string | null | undefined = undefined;
  /** engines.node of what npm installs. */
  npmEngines = ">=24.0.0";
  ready = true;
  n8nState = "active";
  nRestarts = 0;

  constructor(installed = FROM, yaml = yamlAt(installed)) {
    super();
    this.files.set("/etc/os-release", UBUNTU_24);
    this.files.set(DEFAULT_CONFIG_PATH, yaml);
    this.fileOptions.set(DEFAULT_CONFIG_PATH, { mode: 0o640, owner: "root:adm" });
    this.files.set(OPERATOR_SECRETS_PATH, `smtpPassword: "${SMTP_PW}"\n`);
    this.fileOptions.set(OPERATOR_SECRETS_PATH, { mode: 0o600, owner: "root:root" });
    this.files.set(
      STATE_PATH,
      JSON.stringify({
        components: Object.fromEntries(
          ["swap", "postgres", "node", "n8n", "qdrant", "backupTimer"].map((c) => [
            c,
            { installedAt: "2026-12-01T00:00:00Z" },
          ]),
        ),
      }),
    );
    this.files.set("/etc/n8n/n8n.env", `DB_POSTGRESDB_PASSWORD=${PW}\n`);
    this.fileOptions.set("/etc/n8n/n8n.env", { mode: 0o600, owner: "root:root" });
    this.files.set("/var/lib/n8n/config", "{}");
    this.files.set(PKG, JSON.stringify({ version: installed, engines: { node: ">=24.0.0" } }));
    this.files.set(BIN, "link");
    this.files.set(QDRANT_KEY_PATH, KEY);
    this.dirs.set(QDRANT_STORAGE, { mode: 0o750, owner: "qdrant:qdrant" });
    this.dirs.set(DIR, { mode: 0o700, owner: "root:root" });
    this.on("id -u", { stdout: "0\n" }).on("pg_isready -q")
      .on("ss -Htln", {
        stdout: [
          "LISTEN 0 511 127.0.0.1:5678 0.0.0.0:*",
          "LISTEN 0 128 127.0.0.1:6333 0.0.0.0:*",
          "LISTEN 0 128 127.0.0.1:6334 0.0.0.0:*",
          "LISTEN 0 244 127.0.0.1:5432 0.0.0.0:*",
          "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*",
        ].join("\n"),
      })
      .on(/^(systemctl|systemd-run|cp|chmod|chown|tar|mv|pg_dump|pg_restore|sh|apt-get|sync|rmdir) /)
      .on(/^psql /)
      .on(/^psql .*pg_database_size/, { stdout: "8000000\n" })
      .on(/^psql .*SELECT 1 FROM pg_database WHERE datname = /, { stdout: "1\n" })
      .on(/^psql .*SHOW server_version/, { stdout: "16.4\n" })
      .on(/^du -sk /, { stdout: "1000\tx\n" })
      .on(/^df -Pk /, { stdout: DF(20_000_000) })
      .on("/usr/local/bin/qdrant --version", { stdout: "qdrant 1.18.1\n" })
      .on("systemctl is-active n8n", { stdout: "active\n" })
      .on("npm prefix -g", { stdout: "/usr\n" })
      .on(/^mktemp -d \/var\/tmp\/n8nctl-npm\.XXXXXX$/, { stdout: `${NPM_CACHE}\n` })
      .on(/^sha256sum /, { stdout: `${SUM}  f\n` });
    const qdrant = "http://127.0.0.1:6333";
    this.responses.set(`GET ${qdrant}/readyz`, { status: 200, body: "" });
    this.responses.set(`GET ${qdrant}/collections`, {
      status: 200,
      body: JSON.stringify({ result: { collections: [{ name: "docs" }] } }),
    });
    this.responses.set(`POST ${qdrant}/snapshots?wait=true`, {
      status: 200,
      body: JSON.stringify({ result: { name: SNAP, size: 1, checksum: SUM } }),
    });
    this.responses.set(npmVersionUrl(FROM), registryAnswer(FROM));
    this.responses.set(npmVersionUrl(TO), registryAnswer(TO));
  }

  /** The role password's verifier, so restore's password step finds it in place. */
  async withVerifier(): Promise<this> {
    this.on(/^psql .*FROM pg_authid/, { stdout: `1 0 ${await scramVerifier(PW)}\n` });
    return this;
  }

  override fetch(url: string, opts?: FetchOptions): Promise<FetchResult> {
    if (url === READY) {
      this.fetchLog.push({ method: opts?.method ?? "GET", url, opts: opts ?? {} });
      return Promise.resolve(this.ready ? { status: 200, body: "" } : { status: 503, body: "" });
    }
    return super.fetch(url, opts);
  }

  override run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const line = [cmd, ...args].join(" ");
    const recorded = (res: Partial<RunResult>): Promise<RunResult> => {
      super.run(cmd, args, opts);
      return Promise.resolve({ code: 0, stdout: "", stderr: "", ...res });
    };
    const out = (p: string) => this.files.set(p, `${cmd} output`);
    if (line === "node --version") {
      return recorded(
        this.node === null
          ? { code: 127, stderr: "node: command not found" }
          : { stdout: `${this.node}\n` },
      );
    }
    if (cmd === "apt-get" && args.includes("install")) {
      if (this.aptNode === null) return recorded({ code: 100, stderr: "E: broken" });
      this.node = this.aptNode;
    }
    if (cmd === "sh" && args.includes("install")) {
      if (this.npmInstalls === null) return recorded({ code: 1, stderr: "npm ERR! network" });
      const asked = args.at(-1)!.replace(/^n8n@/, "");
      this.files.set(
        PKG,
        JSON.stringify({ version: this.npmInstalls ?? asked, engines: { node: this.npmEngines } }),
      );
    }
    if (cmd === "pg_dump") {
      const f = args[args.indexOf("-f") + 1];
      if (f !== "/dev/null") out(f);
    }
    if (line.startsWith("tar -czf")) out(args[1]);
    if (cmd === "mv" && args[0].startsWith(QDRANT_SNAPSHOTS)) out(args[1]);
    if (cmd === "tar" && args[0] === "-xzpf" && args[1].endsWith("/etc-n8n.tar.gz")) {
      this.files.set("/etc/n8n/n8n.env", `DB_POSTGRESDB_PASSWORD=${PW}\n`);
    }
    if (line.startsWith("systemctl show n8n --property=LoadState,ActiveState,SubState")) {
      return recorded({
        stdout: `LoadState=loaded\nActiveState=${this.n8nState}\nSubState=running\n` +
          `UnitFileState=enabled\nNRestarts=${this.nRestarts}\n`,
      });
    }
    return super.run(cmd, args, opts);
  }

  /** As `install` leaves the host without `backup.schedule` and `backup.keep`. */
  byHand(): this {
    this.files.set(
      DEFAULT_CONFIG_PATH,
      this.files.get(DEFAULT_CONFIG_PATH)!.replace(/^ {2}(keep|schedule): .*\n/gm, ""),
    );
    const s = JSON.parse(this.files.get(STATE_PATH)!);
    delete s.components.backupTimer;
    this.files.set(STATE_PATH, JSON.stringify(s));
    return this;
  }

  /** The state file's lastUpgrade. */
  lastUpgrade(): UpgradeRecord | undefined {
    return JSON.parse(this.files.get(STATE_PATH)!).lastUpgrade;
  }

  setLastUpgrade(r: UpgradeRecord): void {
    const s = JSON.parse(this.files.get(STATE_PATH)!);
    this.files.set(STATE_PATH, JSON.stringify({ ...s, lastUpgrade: r }));
  }

  installed(): string {
    return JSON.parse(this.files.get(PKG)!).version;
  }

  /** Every write or change: what a run that changed nothing does not do. */
  changes(): string[] {
    return this.calls.map((c) => c.line).filter((l) =>
      /^(systemctl (stop|start|restart)|apt-get|sh -c|pg_restore |tar -x|mv |cp )/.test(l)
    );
  }
}

/** A context on `r` whose config is the host's config file. */
export function ctxOn(r: UpgradeHost, log = new MemoryLogger()): InstallContext {
  const cfg: Config = parseConfig(r.files.get(DEFAULT_CONFIG_PATH)!);
  return ctxFor(r, log, cfg);
}

/** A watch that plays a signal arriving while `action` runs. */
export function signalDuring(action: string, signal = "SIGTERM"): ActionWatch {
  let stop: string | null = null;
  return {
    starting(name) {
      if (name === action) stop = signal;
    },
    stopRequested: () => stop,
  };
}

/** The lines before the status report. */
export const upToStatus = (lines: string[]) => {
  const at = lines.indexOf("status:");
  return at < 0 ? lines : lines.slice(0, at);
};
