import { createHash } from "node:crypto";
import { assert, assertEquals, assertStringIncludes } from "./assert.ts";
import { main } from "../../../src/ctl/main.ts";
import type { ActionWatch } from "../../../src/ctl/core/action.ts";
import { DEFAULT_CONFIG_PATH } from "../../../src/ctl/core/config.ts";
import { FakeRunner } from "../../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../../src/ctl/core/log.ts";
import type { FetchOptions, FetchResult, FileOptions, RunOptions, RunResult } from "../../../src/ctl/core/runner.ts";
import { OPERATOR_SECRETS_PATH } from "../../../src/ctl/core/secrets.ts";
import { STATE_PATH } from "../../../src/ctl/core/state.ts";
import { scramVerifier } from "../../../src/ctl/modules/postgres.ts";
import { npmVersionUrl } from "../../../src/ctl/modules/system.ts";
import { exampleYamlWith, N8N_REGISTRY_ANSWER, UBUNTU_24 } from "./helpers.ts";

export const PW = "Db-pass-MARKER1";
export const KEY = "Enc-key-MARKER2";
export const EXTRA_SECRET = "Extra-value-MARKER3";
export const OLD_SECRET = "Old-token-MARKER4";
/** What the old unit's settings file holds. */
export const ENV_FILE = `DB_POSTGRESDB_PASSWORD=${PW}\nN8N_ENCRYPTION_KEY=${KEY}\n`;
export const SECRETS = [PW, KEY, EXTRA_SECRET, OLD_SECRET];
export const VERSION = "2.49.9";
export const CTL_UNIT = "/etc/systemd/system/n8n.service";
export const HBA = "/etc/postgresql/16/main/pg_hba.conf";
export const MARK = "/var/lib/n8nctl/pending/adopt";
export const COPY = "/var/backups/n8n/adopt-20261213T030000Z";
export const CTL_PKG = "/usr/lib/node_modules/n8n";
const ROOT = { mode: 0o644, owner: "root:root" };

/** The config of a typical adoption: no qdrant, no nginx, no smtp, no swap step. */
export const adoptYaml = (edit: (raw: Record<string, any>) => void = () => {}) =>
  exampleYamlWith((raw) => {
    delete raw.qdrant;
    delete raw.nginx;
    delete raw.n8n.smtp;
    raw.n8n.env = { GENERIC_TIMEZONE: "Europe/Berlin" };
    raw.system.swapSize = 0;
    edit(raw as Record<string, any>);
  });

export interface HostOptions {
  unit?: string;
  /** The system user the old n8n runs as, with its home. */
  user?: string;
  home?: string;
  /** npm's folder of the old n8n. */
  pkg?: string;
  /** Whether `.env` in the working folder holds the settings, rather than the unit. */
  dotenv?: boolean;
  env?: Record<string, string | undefined>;
  dropIn?: boolean;
  yaml?: string;
  /** `EnvironmentFile=` of the unit, which then holds the settings. */
  envFile?: string;
  /** n8n's working folder. Default /srv/n8n. */
  cwd?: string;
  contrib?: boolean;
  /** NodeSource's own source file, as its setup script writes it. */
  nodeSource?: boolean;
  createdb?: boolean;
  /** The unit has no `User=`, so systemd gives n8n no HOME and its files are in the working folder. */
  noHome?: boolean;
  /** `ExecStart=` of the unit. Default: the script of `pkg` with its full path. */
  execStart?: string;
  /** The Node.js that runs n8n. Default: the one beside `pkg`. */
  exe?: string;
}

/** The host measured in the end-to-end container: n8n 2.49.9 installed as n8n's own guides say. */
export const MEASURED: HostOptions = {
  unit: "n8n.service",
  user: "n8n",
  cwd: "/",
  envFile: "/etc/default/n8n",
  contrib: false,
  nodeSource: true,
  createdb: true,
  env: { N8N_LISTEN_ADDRESS: undefined, N8N_PROTOCOL: "https", N8N_METRICS: undefined, MY_SERVICE_TOKEN: undefined, N8N_RUNNERS_AUTH_TOKEN: OLD_SECRET },
};
export const NODESOURCE_OWN = "/etc/apt/sources.list.d/nodesource.sources";

interface Unit {
  active: boolean;
  enabled: boolean;
}

/** Thrown by every call once the host "lost power" (see `dieAt`). */
export class Killed extends Error {}

/**
 * A host where n8n was installed by hand, played as far as adopt can change it: units that start and
 * stop, users with homes, a role and a database, files that `cp` copies. `violations` collects what
 * must never happen, whatever adopt does: two n8n on one database, an n8n without its data.
 */
export class AdoptHost extends FakeRunner {
  units = new Map<string, Unit>();
  users = new Map<string, { uid: number; home: string }>([["root", { uid: 0, home: "/root" }]]);
  groups = new Set(["root"]);
  violations: string[] = [];
  /** Every call that changes the host, in order. */
  changes: string[] = [];
  /** The changing call (from 1) after which nothing works any more. */
  dieAt = Infinity;
  /** Changing calls that match fail. */
  failing: RegExp | null = null;
  failTimes = Infinity;
  oldUnit: string;
  oldUser: string;
  oldHome: string;
  envFile: string | undefined;
  env: Record<string, string>;
  pkg: string;
  role = { login: 1, superuser: 0, createdb: 0, createrole: 0, replication: 0, verifier: "" };
  dbOwner = "n8n_user";
  /** What the role may do on the database while another role owns it: CONNECT, CREATE, TEMPORARY. */
  dbRights = "1 1 1";
  /** Relations of the database that another role owns. */
  foreignTables = "";
  otherSessions = "";
  schemaUsable = true;
  /** Units in the state `failed`: a stop and a disable leave it, only a start takes it away. */
  failed = new Set<string>();
  /** Units that crashed so often that systemd refuses to start them until `reset-failed`. */
  tooOften = new Set<string>();
  /** Units that end `failed` when they are stopped, as one whose program exits with an error does. */
  failsOnStop = new Set<string>();
  /** Which n8n starts and then fails at once. */
  crashes = new Set<"old" | "ctl">();
  /** The time limit that each `systemctl` line had last. */
  limits = new Map<string, number | undefined>();
  /** Programs that ran without a time limit after the first stop of an n8n. */
  unlimited: string[] = [];
  private span = false;
  /** The changing program (from 1, counted as every change) that does its work and reports a timeout. */
  lateAt = 0;
  /** Unit files and drop-ins as systemd read them last; null until the first run looks. */
  private known: Map<string, string> | null = null;
  /** What each unit that was started runs: its file may have changed since. */
  private runs = new Map<string, "old" | "ctl">();
  /** What `/etc/systemd/system/default.target` stands for. */
  defaultTarget = "graphical.target";
  options: HostOptions;
  node: string | null = "v24.1.0";
  npmPrefix: string | null = "/usr";
  installed = ["postgresql", "postgresql-contrib"];
  /** Whether an n8n that starts gets ready, by unit. */
  ready = { ctl: true, old: true };
  psExtra = "";
  /** From the first change that matches, everything that needs disk space fails. */
  fullFrom: RegExp | number | null = null;
  private full = false;
  /** The calls of `systemctl show` so far, and which of them (from 1) get no answer from systemd. */
  showCount = 0;
  unanswered: (i: number) => boolean = () => false;
  /** How often a look at the ports still misses an old n8n that has just started. */
  slowStart = 0;
  private notYet = 0;
  /** More lines of `ss`. */
  otherListeners = "";
  /** More properties of `systemctl show` of the old unit. */
  shows = new Map<string, string>();
  cwd: string;
  listen = "127.0.0.1";
  now = new Date("2026-12-13T03:00:00Z");

  constructor(o: HostOptions = {}) {
    super();
    this.options = o;
    this.oldUnit = o.unit ?? "n8n-hand.service";
    this.oldUser = o.user ?? "node";
    const home = o.home ?? `/home/${this.oldUser}`;
    this.oldHome = home;
    this.pkg = o.pkg ?? CTL_PKG;
    this.cwd = o.cwd ?? "/srv/n8n";
    this.envFile = o.envFile;
    if (o.env && "N8N_LISTEN_ADDRESS" in o.env) this.listen = "*";
    if (o.contrib === false) this.installed = ["postgresql", "postgresql-16"];
    if (o.nodeSource) this.files.set(NODESOURCE_OWN, "Types: deb\nURIs: https://deb.nodesource.com/node_24.x\nSigned-By: /usr/share/keyrings/nodesource.gpg\n");
    if (o.createdb) this.role.createdb = 1;
    if (o.envFile) this.shows.set("EnvironmentFiles", `${o.envFile} (ignore_errors=no)`);
    if (o.envFile) this.files.set(o.envFile, ENV_FILE);
    if (this.oldUser !== "root") {
      this.users.set(this.oldUser, { uid: 1001, home });
      this.groups.add(this.oldUser);
    }
    this.env = Object.fromEntries(
      Object.entries({
        N8N_ENCRYPTION_KEY: KEY,
        DB_TYPE: "postgresdb",
        DB_POSTGRESDB_HOST: "localhost",
        DB_POSTGRESDB_DATABASE: "n8n",
        DB_POSTGRESDB_USER: "n8n_user",
        DB_POSTGRESDB_PASSWORD: PW,
        N8N_HOST: "n8n.example.com",
        WEBHOOK_URL: "https://n8n.example.com/",
        N8N_LISTEN_ADDRESS: "127.0.0.1",
        GENERIC_TIMEZONE: "Europe/Berlin",
        N8N_LICENSE_ACTIVATION_KEY: EXTRA_SECRET,
        N8N_METRICS: "true",
        MY_SERVICE_TOKEN: OLD_SECRET,
        ...o.env,
      }).filter(([, v]) => v !== undefined),
    ) as Record<string, string>;
    this.files.set("/etc/os-release", UBUNTU_24);
    this.files.set("/proc/swaps", "Filename\tType\tSize\tUsed\tPriority\n");
    this.files.set("/etc/fstab", "");
    this.files.set("/proc/net/if_inet6", "x");
    this.files.set("/proc/meminfo", "MemTotal: 6067200 kB\nMemAvailable: 5000000 kB\nSwapTotal: 0 kB\n");
    this.files.set(DEFAULT_CONFIG_PATH, o.yaml ?? adoptYaml());
    this.files.set(OPERATOR_SECRETS_PATH, `n8nEnv:\n  N8N_LICENSE_ACTIVATION_KEY: "${EXTRA_SECRET}"\n`);
    this.fileOptions.set(OPERATOR_SECRETS_PATH, { mode: 0o600, owner: "root:root" });
    this.files.set(HBA, "local all all peer\nhost all all 127.0.0.1/32 scram-sha-256\n");
    this.fileOptions.set(HBA, { mode: 0o640, owner: "postgres:postgres" });
    this.files.set(`${this.pkg}/package.json`, JSON.stringify({ name: "n8n", version: VERSION }));
    if (this.pkg === CTL_PKG) this.files.set("/usr/bin/n8n", "link");
    this.responses.set(npmVersionUrl(VERSION), { status: 200, body: N8N_REGISTRY_ANSWER });
    this.files.set(`/etc/systemd/system/${this.oldUnit}`, this.oldUnitText());
    this.fileOptions.set(`/etc/systemd/system/${this.oldUnit}`, ROOT);
    if (o.dropIn) {
      this.files.set(this.oldDropIn(), "[Service]\nMemoryMax=1G\n");
      this.fileOptions.set(this.oldDropIn(), ROOT);
    }
    this.units.set(this.oldUnit, { active: true, enabled: true });
    this.units.set("postgresql.service", { active: true, enabled: true });
    this.files.set(this.wants(), "a link");
    const data = `${this.userFolder()}/.n8n`;
    this.files.set(`${data}/config`, JSON.stringify({ encryptionKey: KEY }));
    this.files.set(`${data}/binaryData/1`, "old file");
    for (const f of ["config", "binaryData/1"]) {
      this.fileOptions.set(`${data}/${f}`, { mode: 0o600, owner: `${this.oldUser}:${this.oldUser}` });
    }
    if (o.dotenv) {
      const text = Object.entries(this.env).map(([k, v]) => `${k}=${v}`).join("\n");
      this.files.set("/srv/n8n/.env", `${text}\n`);
    }
    if (!o.dotenv) this.setEnviron();
    else this.setEnviron({});
  }

  /** The same host once more, with everything that happened to it so far; faults are not taken over. */
  clone(): AdoptHost {
    const h = new AdoptHost(this.options);
    h.files = new Map(this.files);
    h.fileOptions = new Map(this.fileOptions);
    h.dirs = new Map([...this.dirs].map(([k, v]) => [k, { ...v }]));
    h.units = new Map([...this.units].map(([k, v]) => [k, { ...v }]));
    h.users = new Map([...this.users].map(([k, v]) => [k, { ...v }]));
    h.groups = new Set(this.groups);
    h.failed = new Set(this.failed);
    h.crashes = new Set(this.crashes);
    h.tooOften = new Set(this.tooOften);
    h.installed = [...this.installed];
    h.violations = [...this.violations];
    h.known = this.known && new Map(this.known);
    h.runs = new Map(this.runs);
    h.role = { ...this.role };
    h.dbOwner = this.dbOwner;
    h.dbRights = this.dbRights;
    h.now = this.now;
    return h;
  }

  async withRole(over: Partial<AdoptHost["role"]> = {}): Promise<this> {
    this.role = { ...this.role, verifier: await scramVerifier(PW), ...over };
    return this;
  }

  md5(): string {
    return `md5${createHash("md5").update(`${PW}n8n_user`).digest("hex")}`;
  }

  oldDropIn(): string {
    return `/etc/systemd/system/${this.oldUnit}.d/10-memory.conf`;
  }

  private wants(unit = this.oldUnit): string {
    return `/etc/systemd/system/multi-user.target.wants/${unit}`;
  }

  /** The folder the old n8n would use if it started now. */
  private startFolder(): string {
    const over = this.known!.get(`/run/systemd/system/${this.oldUnit}.d/n8c-adopt-home.conf`);
    return this.env.N8N_USER_FOLDER ?? /"HOME=(.*)"/.exec(over ?? "")?.[1] ?? this.userFolder();
  }

  oldUnitText(): string {
    const user = this.options.noHome ? "" : `User=${this.oldUser}\n`;
    return `[Unit]\nDescription=n8n by hand\n[Service]\n${user}ExecStart=${this.options.execStart ?? `${this.pkg}/bin/n8n start`}\n` +
      `WorkingDirectory=${this.cwd}\n[Install]\nWantedBy=multi-user.target\n`;
  }

  userFolder(): string {
    if (this.options.noHome) return this.env.N8N_USER_FOLDER ?? this.cwd.replace(/\/$/, "");
    return this.env.N8N_USER_FOLDER ?? this.users.get(this.oldUser)!.home;
  }

  /** The process environment, as systemd gives it. */
  setEnviron(vars: Record<string, string> = this.env): void {
    const home = this.options.noHome ? {} : { HOME: this.users.get(this.oldUser)!.home };
    const all = { LANG: "C.UTF-8", ...home, ...vars };
    this.files.set("/proc/812/environ", Object.entries(all).map(([k, v]) => `${k}=${v}\0`).join(""));
  }

  /** The unit that runs n8n now: "old", "ctl" or null. */
  running(): "old" | "ctl" | null {
    if (this.oldUnit !== "n8n.service" && this.units.get(this.oldUnit)?.active) return "old";
    if (!this.units.get("n8n.service")?.active) return null;
    return this.runs.get("n8n.service") ?? "old";
  }

  /** systemd reads its files: `daemon-reload`, and the reload at the end of an enable or a disable. */
  reload(): void {
    this.known = new Map([...this.files].filter(([p]) => /^\/(etc|lib|run)\/systemd\/system\//.test(p)));
  }

  private loaded(unit: string): "old" | "ctl" | null {
    if (this.known === null) this.reload();
    const text = this.known!.get(`/etc/systemd/system/${unit}`) ??
      this.known!.get(`/lib/systemd/system/${unit}`);
    if (text === undefined) return null;
    return text.includes("Description=n8n workflow automation") ? "ctl" : "old";
  }

  private start(name: string): Partial<RunResult> {
    const unit = name.includes(".") ? name : `${name}.service`;
    if (unit.endsWith(".timer") || unit === "postgresql.service") {
      this.units.set(unit, { active: true, enabled: this.units.get(unit)?.enabled ?? false });
      return {};
    }
    const what = this.loaded(unit);
    if (what === "old" && this.envFile !== undefined && !this.files.has(this.envFile)) {
      return { code: 1, stderr: "Job failed because of unavailable resources" };
    }
    if (this.tooOften.has(unit)) {
      this.failed.add(unit);
      return { code: 1, stderr: `${unit}: Start request repeated too quickly.` };
    }
    if (what === null) return { code: 5, stderr: `Unit ${unit} not found.` };
    const before = this.running();
    if (before !== null && !(this.units.get(unit)?.active)) this.violations.push(`started ${unit} beside ${before}`);
    const folder = what === "ctl" ? "/var/lib/n8n" : this.startFolder();
    if (what === "old" && this.env.N8N_USER_FOLDER === undefined && folder !== (this.options.noHome ? this.userFolder() : this.oldHome)) this.violations.push(`the old n8n started with the home ${folder}`);
    if (!this.files.has(`${folder}/.n8n/config`)) this.violations.push(`${unit} started without ${folder}/.n8n`);
    if (this.dirs.has(`${folder}/.n8n.adopting`) && what === "ctl") this.violations.push("half a copy is there");
    if (what === "ctl") {
      const env = this.files.get("/etc/n8n/n8n.env") ?? "";
      if (!env.includes(`N8N_ENCRYPTION_KEY=${KEY}\n`)) this.violations.push("ctl's n8n started with another key");
      if (!env.includes(`DB_POSTGRESDB_PASSWORD=${PW}\n`)) this.violations.push("ctl's n8n has another password");
      if (this.known!.has(this.oldDropIn()) && this.oldUnit === "n8n.service") {
        this.violations.push("the old drop-in changes ctl's unit");
      }
    }
    this.failed.delete(unit);
    if (what === "old") this.notYet = this.slowStart;
    if (!this.units.get(unit)?.active) this.runs.set(unit, what);
    this.units.set(unit, { active: true, enabled: this.units.get(unit)?.enabled ?? false });
    if (this.crashes.has(what)) {
      this.units.get(unit)!.active = false;
      this.failed.add(unit);
      this.tooOften.add(unit); // with Restart=on-failure, as n8n's guides have it
    }
    return {};
  }

  /** What is in memory goes, /run included, and every enabled unit starts. */
  reboot(): void {
    for (const p of [...this.files.keys()]) if (p.startsWith("/run/")) this.files.delete(p);
    for (const u of this.units.values()) u.active = false;
    this.failed.clear();
    this.tooOften.clear();
    this.reload();
    for (const [unit, u] of this.units) if (u.enabled) this.start(unit);
  }

  private stop(unit: string): void {
    const u = this.units.get(unit);
    if (u?.active && this.failsOnStop.has(unit)) this.failed.add(unit);
    if (u) u.active = false;
  }

  protected change(line: string): Promise<never> | null {
    if (this.changes.length >= this.dieAt) return Promise.reject(new Killed("killed"));
    this.changes.push(line);
    if (this.failing?.test(line) && this.failTimes-- > 0) return Promise.reject(new Error("the disk is broken"));
    if (this.noSpace(line)) return Promise.reject(new Error("no space left on device"));
    return null;
  }

  /**
   * apt and npm are left out: they are tried again after a pause, all before n8n stops.
   * What needs a free block; a rename, a removal or a change of an owner does not, nor does /run.
   */
  private noSpace(line: string): boolean {
    const from = this.fullFrom;
    if (from !== null && (typeof from === "number" ? this.changes.length >= from : from.test(line))) this.full = true;
    return this.full && from !== null && /^(write|mkdir|usermod|useradd|groupadd|cp|pg_dump) /.test(line) && !line.includes(" /run/");
  }

  private dead(): boolean {
    return this.changes.length >= this.dieAt;
  }

  override readFile(path: string): Promise<string> {
    if (this.dead()) return Promise.reject(new Killed("killed"));
    if (/^\/proc\/8[13][02]\/cgroup$/.test(path) && !this.files.has(path)) {
      const who = this.running();
      return who === null
        ? Promise.reject(new Error("no such process"))
        : Promise.resolve(`0::/system.slice/${who === "ctl" ? "n8n.service" : this.oldUnit}\n`);
    }
    return super.readFile(path);
  }
  override writeFile(path: string, content: string, opts: FileOptions = {}): Promise<void> {
    const refused = this.change(`write ${path}`);
    if (refused) return refused;
    const folder = path.slice(0, path.lastIndexOf("/"));
    const there = this.dirs.has(folder) || [...this.files.keys(), ...this.dirs.keys()].some((p) => p.startsWith(`${folder}/`));
    if (!there) return Promise.reject(new Error(`ENOENT: no such file or directory, open '${path}'`));
    return super.writeFile(path, content, opts);
  }
  override mkdir(path: string, opts: FileOptions = {}): Promise<void> {
    return this.change(`mkdir ${path}`) ?? super.mkdir(path, opts);
  }
  override remove(path: string): Promise<void> {
    return this.change(`remove ${path}`) ?? super.remove(path);
  }
  override rename(from: string, to: string): Promise<void> {
    return this.change(`rename ${from} ${to}`) ?? super.rename(from, to);
  }
  override readRegularFile(path: string, max: number) {
    return super.readRegularFile(path.replace(/^\/proc\/812\/cwd\//, this.cwd === "/" ? "/" : `${this.cwd}/`).replace(/^\/proc\/812\/root/, ""), max);
  }

  override fetch(url: string, opts?: FetchOptions): Promise<FetchResult> {
    if (url === "http://127.0.0.1:5678/healthz/readiness") {
      const who = this.running();
      return Promise.resolve(who && this.ready[who] ? { status: 200, body: "" } : { status: 0, body: "refused" });
    }
    return super.fetch(url, opts);
  }

  private static READS =
    /^(id|ss|ps|getent|readlink|du|df|dpkg-query|apt-get install -s|node|psql .*(SELECT|SHOW)|npm prefix|pg_isready|pg_restore -l|systemd-analyze|systemctl (show|is-active|is-enabled)|uname|\S+ --version$)( |$)/;

  override async run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const line = [cmd, ...args].join(" ");
    if (this.dead()) throw new Killed("killed");
    if (/^systemctl stop /.test(line)) this.span = true;
    if (this.span && !opts.timeoutMs) this.unlimited.push(line);
    if (/^systemctl show /.test(line) && this.unanswered(++this.showCount)) {
      return { code: 1, stdout: "", stderr: "Failed to connect to bus" };
    }
    const given = await super.run(cmd, args, opts);
    if (given.code !== 127) return given;
    const reads = AdoptHost.READS.test(line) || (cmd === "psql" && opts.stdin?.startsWith("BEGIN"));
    if (!reads) {
      if (this.changes.length >= this.dieAt) throw new Killed("killed");
      this.changes.push(line);
      if (this.failing?.test(line) && this.failTimes-- > 0) {
        return { code: 1, stdout: "", stderr: "it failed" };
      }
      if (this.noSpace(line)) return { code: 1, stdout: "", stderr: "no space left on device" };
    }
    // The files as they were before the first change are what systemd knows.
    if (this.known === null) this.reload();
    const res = { code: 0, stdout: "", stderr: "", ...this.play(cmd, args, line, opts) };
    if (cmd === "systemctl") this.limits.set(line, opts.timeoutMs);
    return !reads && this.changes.length === this.lateAt ? { ...res, code: 1, timedOut: true } : res;
  }

  protected listeners(): string {
    const out = ['LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=400,fd=3))',
      'LISTEN 0 244 127.0.0.1:5432 0.0.0.0:* users:(("postgres",pid=500,fd=6))'];
    const who = this.running();
    if (who && this.ready[who] && !(who === "old" && this.notYet-- > 0)) out.push(`LISTEN 0 511 ${who === "ctl" && this.listen === "*" ? "0.0.0.0" : this.listen}:5678 0.0.0.0:* users:(("node",pid=812,fd=20))`);
    return `${out.join("\n")}\n${this.otherListeners}`;
  }

  protected play(cmd: string, args: string[], line: string, opts: RunOptions): Partial<RunResult> {
    const last = args.at(-1)!;
    switch (cmd) {
      case "id":
        return { stdout: "0\n" };
      case "ss":
        return { stdout: this.listeners() };
      case "ps":
        if (args.includes("-u")) return { stdout: `${this.running() ? "    812 n8n start\n    830 n8n task-runner\n" : ""}${this.psExtra}` };
        return { stdout: `      1 /sbin/init\n${this.running() ? "    812 n8n start\n    830 n8n task-runner\n" : ""}${this.psExtra}` };
      case "readlink":
        if (last === "/proc/812/cwd") return { stdout: `${this.cwd}\n` };
        if (last === "/proc/812/exe") return { stdout: `${this.options.exe ?? `${this.pkg.replace(/\/lib\/node_modules\/n8n$/, "")}/bin/node`}\n` };
        if (last.endsWith("/ns/pid")) return { stdout: "pid:[4026531836]\n" };
        if (args[0] === "-f") return { stdout: `${last}\n` };
        return { code: 1 };
      case "getent": {
        const [db, key] = args;
        if (db === "group") return { code: this.groups.has(key) ? 0 : 2 };
        const u = [...this.users].find(([name, v]) => name === key || String(v.uid) === key);
        return u ? { stdout: `${u[0]}:x:${u[1].uid}:${u[1].uid}::${u[1].home}:/bin/sh\n` } : { code: 2 };
      }
      case "groupadd":
        this.groups.add(last);
        return {};
      case "useradd":
        this.users.set(last, { uid: 998, home: args[args.indexOf("--home-dir") + 1] });
        this.passwd();
        return {};
      case "usermod":
        if (this.running() === "ctl" ? last === "n8n" : this.running() === "old" && this.oldUser === last) return { code: 8, stderr: "user n8n is currently used" };
        this.users.get(last)!.home = args[args.indexOf("-d") + 1];
        this.passwd();
        return {};
      case "apt-get":
        if (args.includes("-s")) return { stdout: `Inst ${last} (16+257build1.1)\nConf ${last}\n` };
        if (args.includes("install")) this.installed.push(...args.slice(args.indexOf("-y") + 1));
        return {};
      case "dpkg-query":
        if (last.includes("*")) {
          return { stdout: this.installed.filter((p) => /-\d/.test(p)).map((p) => `${p} install ok installed\n`).join("") };
        }
        return this.installed.includes(last) ? { stdout: "install ok installed" } : { code: 1 };
      case "node":
        return this.node === null ? { code: 127 } : { stdout: `${this.node}\n` };
      case "npm":
        return this.node === null || this.npmPrefix === null ? { code: 127 } : { stdout: `${this.npmPrefix}\n` };
      case "sh":
        this.files.set(`${CTL_PKG}/package.json`, JSON.stringify({ name: "n8n", version: VERSION }));
        this.files.set("/usr/bin/n8n", "link");
        return {};
      case "mktemp":
        return { stdout: "/var/tmp/n8nctl-npm.Ab12Cd\n" };
      case "du":
        return { stdout: "12288\tx\n" };
      case "df":
        return { stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 25000000 1 20000000 9% /\n" };
      case "cp":
        this.copyTree(args.at(-2)!.replace(/\/\.$/, ""), last.replace(/\/$/, ""));
        return {};
      case "chown":
        if (args[0] === "-Rh") {
          for (const p of this.files.keys()) {
            if (p.startsWith(`${last}/`)) this.fileOptions.set(p, { ...this.fileOptions.get(p), owner: args[1] });
          }
        } else if (this.dirs.has(last)) this.dirs.get(last)!.owner = args[0];
        return {};
      case "chmod":
        if (this.dirs.has(last)) this.dirs.get(last)!.mode = parseInt(args[0], 8);
        return {};
      case "pg_dump":
        this.files.set(args[args.indexOf("-f") + 1], "dump");
        return opts.env?.PGPASSWORD === PW ? {} : { code: 1, stderr: "password authentication failed" };
      case "psql":
        return this.sql(args, opts);
      case "systemctl":
        return this.systemctl(args, line);
      case "pg_isready":
      case "pg_restore":
      case "sync":
      case "rmdir":
      case "systemd-analyze":
        return {};
    }
    return { code: 127, stderr: `${cmd}: command not found` };
  }

  /** Users that are in /etc/passwd, not only in a directory service. */
  passwd(): void {
    this.files.set("/etc/passwd", [...this.users].map(([n, u]) => `${n}:x:${u.uid}:${u.uid}::${u.home}:/bin/sh`).join("\n"));
  }

  private copyTree(from: string, to: string): void {
    for (const [p, text] of [...this.files]) {
      if (!p.startsWith(`${from}/`)) continue;
      this.files.set(to + p.slice(from.length), text);
      this.fileOptions.set(to + p.slice(from.length), this.fileOptions.get(p) ?? {});
    }
  }

  private sql(args: string[], opts: RunOptions): Partial<RunResult> {
    if (opts.env?.PGPASSWORD !== undefined) {
      return opts.env.PGPASSWORD === PW ? { stdout: "1\n" } : { code: 2, stderr: "password authentication failed" };
    }
    const q = opts.stdin ?? args.at(-1)!;
    const r = this.role;
    if (/SHOW port/.test(q)) return { stdout: "5432\n" };
    if (/rolcreatedb/.test(q)) {
      if (!q.includes("rolcanlogin")) return { stdout: `${r.superuser} ${r.createdb} ${r.createrole} ${r.replication}\n` };
      if (r.verifier === "") return { stdout: "\n" };
      return { stdout: `${r.login} ${r.superuser} ${r.createdb} ${r.createrole} ${r.replication} ${r.verifier}\n` };
    }
    if (/FROM pg_authid/.test(q)) return { stdout: `${r.login} ${r.superuser} ${r.verifier}\n` };
    if (/ALTER ROLE/.test(q)) {
      const v = /PASSWORD '([^']+)'/.exec(q)![1];
      Object.assign(r, { login: 1, superuser: 0, createdb: 0, createrole: 0, replication: 0, verifier: v });
      return {};
    }
    if (/pg_stat_activity/.test(q)) return { stdout: `${this.otherSessions}\n` };
    if (/aclexplode/.test(q)) return { stdout: this.schemaUsable ? "t\n" : "f\n" };
    if (/relowner/.test(q)) return { stdout: `${this.foreignTables}\n` };
    if (/pg_get_userbyid\(datdba\)/.test(q)) return { stdout: `${this.dbOwner}\n` };
    if (/has_database_privilege/.test(q)) return { stdout: `${this.dbOwner === "n8n_user" ? "1 1 1" : this.dbRights}\n` };
    if (/ALTER DATABASE/.test(q)) this.dbOwner = "n8n_user";
    if (/pg_database_size/.test(q)) return { stdout: "83886080\n" };
    if (/SELECT 1 FROM pg_database/.test(q)) return { stdout: "1\n" };
    if (/has_schema_privilege/.test(q)) {
      if (r.verifier !== "") return { stdout: "t\n" };
      return q.includes("FROM pg_roles") ? { stdout: "\n" } : { code: 1, stderr: 'ERROR:  role "n8n_user" does not exist' };
    }
    if (/SHOW hba_file/.test(q)) return { stdout: `${HBA}\n` };
    if (/pg_hba_file_rules/.test(q)) return { stdout: "0\n" };
    return {};
  }

  private systemctl(args: string[], line: string): Partial<RunResult> {
    const name = args.filter((a) => !a.startsWith("--"))[1] ?? "";
    const unit = name.includes(".") ? name : `${name}.service`;
    const u = this.units.get(unit);
    switch (args[0]) {
      case "daemon-reload":
        this.reload();
        return {};
      case "show": {
        if (args[1] === "default.target") return { stdout: `Id=${this.defaultTarget}\n` };
        const etc = `/etc/systemd/system/${unit}`;
        const lib = `/lib/systemd/system/${unit}`;
        const at = this.files.has(etc) ? etc : this.files.has(lib) ? lib : "";
        const drop = [...this.files.keys()]
          .filter((p) => (p.startsWith(`${etc}.d/`) || p.startsWith(`/run/systemd/system/${unit}.d/`)) && p.endsWith(".conf")).join(" ");
        const old = unit === this.oldUnit && this.loaded(unit) !== "ctl";
        const more = old ? this.shows : new Map<string, string>();
        return {
          stdout: [
            `LoadState=${at ? "loaded" : "not-found"}`,
            `ActiveState=${u?.active ? "active" : this.failed.has(unit) ? "failed" : "inactive"}`,
            `SubState=${u?.active ? "running" : "dead"}`,
            `UnitFileState=${at ? (u?.enabled ? "enabled" : "disabled") : ""}`,
            "NRestarts=0",
            "NeedDaemonReload=no",
            `MainPID=${u?.active ? 812 : 0}`,
            `ExecStart={ path=/x ; argv[]=${/^ExecStart=(.*)$/m.exec(this.files.get(at) ?? "")?.[1] ?? ""} ; ignore_errors=no ; pid=812 }`,
            `FragmentPath=${at}`,
            `DropInPaths=${drop}`,
            "MemoryCurrent=524288000",
            "TimeoutStartUSec=1min 30s",
            "TimeoutStopUSec=1min 30s",
            `MemoryHigh=${old ? "infinity" : "2097152000"}`,
            `MemoryMax=${old ? "infinity" : "2621440000"}`,
            `WantedBy=${this.files.has(this.wants(unit)) ? "multi-user.target" : ""}`,
          ].filter((l) => !more.has(l.split("=")[0])).concat([...more].map(([k, v]) => `${k}=${v}`))
            .filter((l) => line.includes(l.split("=")[0])).join("\n") + "\n",
        };
      }
      case "is-active":
        return u?.active ? { stdout: "active\n" } : { code: 3, stdout: "inactive\n" };
      case "is-enabled":
        return u?.enabled ? { stdout: "enabled\n" } : { code: 1, stdout: "disabled\n" };
      case "stop":
        // A file that systemd has not read yet is no unit for it.
        if (unit === "n8n.service" && !u?.active && this.loaded(unit) === null) {
          return { code: 5, stderr: `Failed to stop ${unit}: Unit ${unit} not loaded.` };
        }
        this.stop(unit);
        return {};
      case "reset-failed":
        this.failed.delete(unit);
        this.tooOften.delete(unit);
        return {};
      case "start":
        return this.start(unit);
      case "restart":
        if (u) u.active = false;
        return this.start(unit);
      case "enable": {
        this.units.set(unit, { active: u?.active ?? false, enabled: true });
        this.files.set(this.wants(unit), "a link");
        if (!u?.enabled) this.reload(); // one that is enabled already changes nothing
        return args.includes("--now") && !u?.active ? this.start(unit) : {};
      }
      case "disable":
        if (u) {
          if (u.enabled) this.reload();
          u.enabled = false;
          this.files.delete(this.wants(unit));
          if (args.includes("--now")) this.stop(unit);
        }
        return {};
    }
    return { code: 1, stderr: `systemctl ${args[0]}?` };
  }

  state(): Record<string, any> {
    return JSON.parse(this.files.get(STATE_PATH) ?? '{"components":{}}');
  }
}

/** A host that passes adopt's preflight. */
export async function adoptHost(o: HostOptions = {}): Promise<AdoptHost> {
  const h = await new AdoptHost(o).withRole();
  h.files.set("/proc/812/status", `Name:\tnode\nUid:\t${h.users.get(h.oldUser)!.uid}\t1\t1\t1\n`);
  h.passwd();
  return h;
}

/** Runs `f` with a clock that jumps over every pause, so that a wait of minutes takes no time. */
async function withoutPauses<T>(f: () => Promise<T>): Promise<T> {
  const { setTimeout: wait } = globalThis;
  const { now } = Date;
  let passed = 0;
  globalThis.setTimeout = ((then: () => void, ms = 0) => {
    passed += ms;
    return setImmediate(then);
  }) as unknown as typeof setTimeout;
  Date.now = () => now() + passed;
  try {
    return await f();
  } finally {
    globalThis.setTimeout = wait;
    Date.now = now;
  }
}

class Log extends MemoryLogger {
  path = "/var/log/n8nctl/x.log";
  private sink: string[];
  constructor(sink: string[]) {
    super();
    this.sink = sink;
  }
  override info(line: string) {
    this.sink.push(line);
  }
  override error(line: string) {
    this.sink.push(`ERROR ${line}`);
  }
  detail(line: string) {
    this.sink.push(`detail ${line}`);
  }
  close() {}
}

/** Runs `n8c ctl <argv>` on the host; `all` also holds the lines only the log file gets. */
export async function ctl(
  h: AdoptHost,
  argv: string[],
  o: { watch?: ActionWatch; answer?: string | null } = {},
): Promise<{ code: number; lines: string[]; all: string[] }> {
  const all: string[] = [];
  const asks = o.answer === undefined && !argv.includes("--dry-run") && !["backup", "status"].includes(argv[0]);
  const code = await withoutPauses(() => main(asks ? [...argv, "--yes"] : argv, {
    runner: h,
    out: (l) => all.push(l),
    now: () => h.now,
    isTerminal: () => o.answer !== undefined,
    readLine: () => Promise.resolve(o.answer ?? null),
    lock: () => Promise.resolve({ release: () => Promise.resolve() }),
    openLog: () => new Log(all),
    guard: () => ({ ...(o.watch ?? { starting: () => {}, stopRequested: () => null }), dispose: () => {} }),
  }));
  assert(!all.some((l) => l.includes("does not take --")), all.join("\n")); // never a usage error for a result
  return { code, lines: all.filter((l) => !/^(detail |log: |if the connection drops)/.test(l)), all };
}

const TIMER = "n8nctl-backup.timer";

export function noSecret(h: AdoptHost, lines: string[]) {
  const said = [...lines, ...h.calls.map((c) => c.line)].join("\n");
  for (const s of SECRETS) assert(!said.includes(s), `a secret shows: ${s}`);
  const kept = [h.files.get(STATE_PATH), h.files.get(MARK), h.files.get(DEFAULT_CONFIG_PATH)];
  for (const [p, t] of h.files) if (p.endsWith("/adopt.json")) kept.push(t);
  for (const s of SECRETS) assert(!kept.join("\n").includes(s), `a record holds ${s}`);
}

/** The host is ctl's: its unit runs n8n on the carried key, password and files. */
export function assertAdopted(h: AdoptHost, what = "") {
  assertEquals(h.running(), "ctl", what);
  assertEquals(h.violations, [], what);
  assertEquals(h.units.get("n8n.service"), { active: true, enabled: true }, what);
  if (h.oldUnit !== "n8n.service") {
    assertEquals(h.units.get(h.oldUnit), { active: false, enabled: false }, what);
    assertEquals(h.files.get(`/etc/systemd/system/${h.oldUnit}`), h.oldUnitText(), what);
  }
  assertEquals(h.files.get("/etc/n8n/encryption-key"), `${KEY}\n`, what);
  assertStringIncludes(h.files.get("/etc/n8n/n8n.env")!, `DB_POSTGRESDB_PASSWORD=${PW}\n`);
  assertEquals(h.files.get("/var/lib/n8n/.n8n/binaryData/1"), "old file", what);
  assertEquals(h.fileOptions.get("/var/lib/n8n/.n8n/binaryData/1")!.owner, "n8n:n8n", what);
  assertEquals(h.users.get("n8n")!.home, "/var/lib/n8n", what);
  assert(!h.files.has(MARK), `${what}: the mark is gone`);
  const { components, adoption } = h.state();
  assert(components.n8n && components.postgres && components.backupTimer, what);
  assertEquals(adoption.unit, h.oldUnit, what);
  assertEquals(h.units.get(TIMER), { active: true, enabled: true }, what);
}

/** The host is the old one again: the same unit file, the same home, the same n8n. */
export function assertBack(h: AdoptHost, home: string, what = "") {
  assertEquals(h.running(), "old", what);
  assertEquals(h.violations, [], what);
  assertEquals(h.units.get(h.oldUnit), { active: true, enabled: true }, what);
  assertEquals(h.files.get(`/etc/systemd/system/${h.oldUnit}`), h.oldUnitText(), what);
  assertEquals(h.users.get(h.oldUser)!.home, home, what);
  assert(!h.files.has(MARK), `${what}: the mark is gone`);
  assertEquals(h.units.get(TIMER)?.enabled ?? false, false, what);
  const { components, adoption } = h.state();
  assertEquals([components.n8n, components.postgres, adoption], [undefined, undefined, undefined], what);
  if (h.oldUnit !== "n8n.service") assert(!h.files.has(CTL_UNIT), `${what}: ctl's unit is gone`);
  assertEquals(h.files.get(`${home}/.n8n/binaryData/1`), "old file", what);
}

export const USER_N8N: HostOptions = { user: "n8n" };
export const MEASURED_HOST: HostOptions = {
  ...MEASURED,
  yaml: adoptYaml((r) => r.n8n.listenAddress = "0.0.0.0"),
};
/** The hosts whose take-over differs. */
export const HOSTS: [string, HostOptions][] = [
  ["a unit of another name", {}],
  ["the unit n8n.service with a drop-in", { unit: "n8n.service", dropIn: true }],
  ["the user n8n with a home of its own", USER_N8N],
  ["n8n.service, the user n8n and an n8n in /usr/local", {
    ...USER_N8N,
    unit: "n8n.service",
    pkg: "/usr/local/lib/node_modules/n8n",
  }],
  ["the user folder /var/lib/n8n", { user: "n8n", home: "/var/lib/n8n" }],
  ["the measured host", MEASURED_HOST],
];

/** The lines to run by hand that a command printed, without their indent. */
export const byHand = (lines: string[]) =>
  lines.filter((l) => l.startsWith("ERROR   ")).map((l) => l.slice("ERROR   ".length));

/**
 * Runs shell lines on the host as an operator would, one after the other, whatever each returns. It knows
 * the few forms that adopt prints, and fails on any other.
 */
export async function shell(h: AdoptHost, lines: string[]): Promise<void> {
  for (const line of lines) {
    const words = line.replace(/;/g, " ; ").split(/\s+/).filter((w) => w !== "");
    let at = 0;
    const next = (word: string) => assertEquals(words[at++], word, line);
    // Each returns whether it succeeded; `run` is false for a part that the shell only reads.
    const list = async (run: boolean, ...ends: string[]): Promise<boolean> => {
      let ok = true;
      while (at < words.length && !ends.includes(words[at])) {
        ok = await andOr(run);
        if (words[at] === ";") at++;
      }
      return ok;
    };
    const andOr = async (run: boolean): Promise<boolean> => {
      let ok = await command(run);
      while (words[at] === "&&" || words[at] === "||") {
        const goes = words[at++] === "&&" ? ok : !ok;
        const res = await command(run && goes);
        if (goes) ok = res;
      }
      return ok;
    };
    const command = async (run: boolean): Promise<boolean> => {
      if (words[at] === "{") {
        at++;
        const ok = await list(run, "}");
        next("}");
        return ok;
      }
      if (words[at] === "if") {
        let open = run;
        let ok = true;
        do {
          at++;
          const yes = await list(open, "then");
          next("then");
          const res = await list(open && yes, "elif", "fi");
          if (open && yes) {
            ok = res;
            open = false;
          }
        } while (words[at] === "elif");
        next("fi");
        return ok;
      }
      const from = at;
      while (at < words.length && ![";", "&&", "||"].includes(words[at])) at++;
      return run ? await program(words.slice(from, at)) : true;
    };
    const there = (p: string) => h.exists(p);
    const program = async ([cmd, ...args]: string[]): Promise<boolean> => {
      const last = args.at(-1)!;
      switch (cmd) {
        case "[": {
          const not = args[0] === "!";
          return (await there(args.at(-2)!)) !== not;
        }
        case "grep":
          assertEquals(args[0], "-qsx", line);
          return (h.files.get(args[2]) ?? "").split("\n").includes(args[1]);
        case "rm":
          if (await there(last)) await h.remove(last);
          return true;
        case "mv":
          if (!(await there(args[1]))) return false;
          await h.rename(args[1], args[2]);
          return true;
        case "cp":
          assertEquals(args[0], "-an", line);
          if (await there(last)) return true;
          await h.writeFile(last, await h.readFile(args[1]), h.fileOptions.get(args[1]));
          return true;
        case "install": {
          const of = (o: string) => args[args.indexOf(o) + 1];
          const opts = { mode: parseInt(of("-m"), 8), owner: `${of("-o")}:${of("-g")}` };
          if (args[0] === "-d") await h.mkdir(last, opts);
          else {
            if (!(await there(args.at(-2)!))) return false;
            if (args[0] === "-D") await h.mkdir(last.slice(0, last.lastIndexOf("/")), { mode: 0o755 });
            await h.writeFile(last, await h.readFile(args.at(-2)!), opts);
          }
          return true;
        }
        case "systemctl":
        case "usermod":
        case "chown":
        case "chmod":
          return (await h.run(cmd, args)).code === 0;
      }
      throw new Error(`${cmd}: not known to this shell, in: ${line}`);
    };
    await list(true);
    assertEquals(at, words.length, line);
  }
}
