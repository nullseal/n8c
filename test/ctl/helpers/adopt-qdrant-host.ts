import { createHash } from "node:crypto";
import { assert, assertEquals } from "./assert.ts";
import { AdoptHost, adoptYaml, ctl, type HostOptions } from "./adopt-host.ts";
import { DEFAULT_CONFIG_PATH } from "../../../src/ctl/core/config.ts";
import type { FetchOptions, FetchResult, RunOptions, RunResult } from "../../../src/ctl/core/runner.ts";
import { QDRANT_SHA256 } from "../../../src/ctl/modules/qdrant.ts";

export const QKEY = "Vector-key-MARKER5";
export const OLD_UNIT = "vector-db.service";
export const OLD_UNIT_PATH = `/etc/systemd/system/${OLD_UNIT}`;
export const OLD_STORAGE = "/srv/vector-db/storage";
export const OLD_SNAPSHOTS = "/srv/vector-db/snapshots";
export const NEW_UNIT_PATH = "/etc/systemd/system/qdrant.service";
export const NEW_STORAGE = "/var/lib/qdrant/storage";
export const QMARK = "/var/lib/n8nctl/pending/adopt-qdrant";
export const QCOPY = "/var/backups/n8n/adopt-qdrant-20261213T030000Z";
const DATA = "/collections/docs/data";
const TMP = "/tmp/n8nctl-qdrant.Ab12Cd";

export const qdrantBlock = (over: Record<string, unknown> = {}) => ({
  version: "1.18.1",
  sha256: QDRANT_SHA256["1.18.1"].x86_64,
  httpPort: 6333,
  grpcPort: 6334,
  ...over,
});

/** The config of adopt-host.ts with a `qdrant` block. */
export const qdrantYaml = (over: Record<string, unknown> = {}) =>
  adoptYaml((raw) => void (raw.qdrant = qdrantBlock(over)));

/** One qdrant that runs: where its data and snapshots are, and what it takes for its key. */
interface Running {
  unit: string;
  pid: number;
  http: number;
  grpc: number;
  storage: string;
  snapshots: string;
  key: string | null;
  version: string;
}

/**
 * The hand-made n8n host with a qdrant installed by hand beside it. The data of a qdrant is a file in its
 * storage folder, a snapshot is a file with that text, and a load writes it into the storage: so a test
 * sees which data a qdrant has. `violations` also gets what must never happen to a qdrant.
 */
export class QdrantAdoptHost extends AdoptHost {
  /** The key the old qdrant runs with; null for none. */
  oldKey: string | null = QKEY;
  oldVersion = "1.18.1";
  /** The address the old qdrant listens on. */
  oldAddress = "127.0.0.1";
  oldPorts = [6333, 6334];
  oldArgs = "--config-path /etc/vector-db/config.yaml";
  /** Properties of the old unit that differ. */
  unitProps = new Map<string, string>();
  pidNamespace = "pid:[4026531836]";
  /** The version inside the release, and the one at /usr/local/bin/qdrant. */
  binary: string | null = null;
  /** A write that a client makes at the last moment before the old unit stops. */
  lateWrite: string | null = null;
  /** Which qdrant starts and then fails at once. */
  fails = new Set<"old" | "ctl" | "source" | "load">();
  transients = new Map<string, Running | "failed">();
  diskKb = 12288;
  duCode = 0;
  freeKb = 20_000_000;
  collections = ["docs"];
  /** Restarts by systemd that a qdrant which fails goes through, instead of ending `failed`. */
  restartsForEver = false;
  /** What a call to the API gets instead of its answer, by path. */
  answers = new Map<string, FetchResult>();
  /** Another file system for this folder. */
  ownDisk: string | null = null;

  addQdrant(): this {
    this.files.set(OLD_UNIT_PATH, `[Service]\nEnvironmentFile=/etc/vector-db/env\nExecStart=/opt/vector-db/qdrant ${this.oldArgs}\nWorkingDirectory=/srv/vector-db\n`);
    this.fileOptions.set(OLD_UNIT_PATH, { mode: 0o644, owner: "root:root" });
    this.files.set("/etc/vector-db/config.yaml", "service:\n  host: 127.0.0.1\n");
    this.files.set("/etc/vector-db/env", this.oldKey === null ? "" : `QDRANT__SERVICE__API_KEY=${this.oldKey}\n`);
    this.files.set("/opt/vector-db/qdrant", "binary");
    this.files.set(OLD_STORAGE + DATA, "one point");
    this.dirs.set(OLD_SNAPSHOTS, {});
    this.dirs.set("/run", {});
    this.units.set(OLD_UNIT, { active: true, enabled: true });
    this.setQdrantEnviron(this.oldKey === null ? {} : { QDRANT__SERVICE__API_KEY: this.oldKey });
    this.files.set("/proc/77/cmdline", `/opt/vector-db/qdrant\0${this.oldArgs.split(" ").join("\0")}\0`);
    return this;
  }

  setQdrantEnviron(vars: Record<string, string>): void {
    this.files.set("/proc/77/environ", Object.entries({ LANG: "C.UTF-8", ...vars }).map(([k, v]) => `${k}=${v}\0`).join(""));
  }

  /** Called when n8n's part has finished, before qdrant's begins. */
  adoptedN8n: () => void = () => {};
  override remove(path: string): Promise<void> {
    if (path.endsWith("/pending/adopt")) this.adoptedN8n();
    return super.remove(path);
  }

  private old(): Running {
    return { unit: OLD_UNIT, pid: 77, http: this.oldPorts[0], grpc: this.oldPorts[1], storage: OLD_STORAGE, snapshots: OLD_SNAPSHOTS, key: this.oldKey, version: this.oldVersion };
  }

  private own(unit = "qdrant.service"): Running {
    const cfg = this.files.get("/etc/qdrant/config.yaml") ?? "";
    const at = (name: string) => new RegExp(`^ +${name}: (\\S+)$`, "m").exec(cfg)?.[1] ?? "";
    const key = /^QDRANT__SERVICE__API_KEY=(.+)$/m.exec(this.files.get("/etc/qdrant/qdrant.env") ?? "")?.[1] ?? null;
    if (key === null) this.violations.push(`${unit} started without an API key`);
    return { unit, pid: 78, http: Number(at("http_port")), grpc: Number(at("grpc_port")), storage: at("storage_path"), snapshots: at("snapshots_path"), key, version: this.binary ?? "none" };
  }

  /** Every qdrant that runs now. */
  qdrants(): Running[] {
    return [
      ...(this.units.get(OLD_UNIT)?.active ? [this.old()] : []),
      ...(this.units.get("qdrant.service")?.active ? [this.own()] : []),
      ...[...this.transients.values()].filter((t) => t !== "failed"),
    ];
  }

  /** The points that a client finds on `port` with `key`: what it stored, or why it cannot see it. */
  ask(port = 6333, key: string | null = QKEY): string {
    const q = this.qdrants().find((r) => r.http === port);
    if (!q) return "refused";
    if (q.key !== null && q.key !== key) return "HTTP 401";
    return this.files.get(q.storage + DATA) ?? "no data";
  }

  /** What a client stores in the qdrant on 6333. */
  store(text: string): void {
    const q = this.qdrants().find((r) => r.http === 6333)!;
    this.files.set(q.storage + DATA, text);
  }

  private startQdrant(q: Running, who: "old" | "ctl" | "source" | "load"): boolean {
    for (const other of this.qdrants()) {
      if (other.unit === q.unit) continue;
      if ([other.http, other.grpc].some((p) => p === q.http || p === q.grpc)) this.violations.push(`${q.unit} started on a port of ${other.unit}`);
      if (other.storage === q.storage) this.violations.push(`${q.unit} started on the storage of ${other.unit}`);
    }
    return !this.fails.has(who);
  }

  protected override listeners(): string {
    return super.listeners() + this.qdrants().flatMap((q) =>
      [q.http, q.grpc].filter((p) => p > 0).map((p) => `LISTEN 0 1024 ${q.unit === OLD_UNIT ? this.oldAddress : "127.0.0.1"}:${p} 0.0.0.0:* users:(("qdrant",pid=${q.pid},fd=20))\n`)
    ).join("");
  }

  override readFile(path: string): Promise<string> {
    const m = /^\/proc\/7([789])\/cgroup$/.exec(path);
    if (m && !this.files.has(path)) {
      const q = this.qdrants().find((r) => r.pid === Number(`7${m[1]}`));
      return q ? Promise.resolve(`0::/system.slice/${q.unit}\n`) : Promise.reject(new Error("no such process"));
    }
    return super.readFile(path);
  }

  protected override play(cmd: string, args: string[], line: string, opts: RunOptions): Partial<RunResult> {
    const last = args.at(-1)!;
    switch (cmd) {
      case "ps": {
        const res = super.play(cmd, args, line, opts);
        if (args.includes("-u")) return res;
        const program = (q: Running) => q.unit === OLD_UNIT ? `/opt/vector-db/qdrant ${this.oldArgs}` : "/usr/local/bin/qdrant --config-path /etc/qdrant/config.yaml";
        return { stdout: res.stdout + this.qdrants().map((q) => `     ${q.pid} ${program(q)}\n`).join("") };
      }
      case "readlink":
        if (last === "/proc/77/cwd") return { stdout: "/srv/vector-db\n" };
        if (last === "/proc/77/exe") return { stdout: `${this.unitProps.get("exe") ?? "/opt/vector-db/qdrant"}\n` };
        if (last === "/proc/77/ns/pid") return { stdout: `${this.pidNamespace}\n` };
        return super.play(cmd, args, line, opts);
      case "uname":
        return { stdout: "x86_64\n" };
      case "du":
        // As du: a link counts for itself without -L, and a file that goes meanwhile gives exit 1.
        if (last === OLD_STORAGE) return { code: this.duCode, stdout: `${args[0].includes("L") ? this.diskKb : 0}\tx\n` };
        return super.play(cmd, args, line, opts);
      case "df":
        return { stdout: `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 25000000 1 ${last === this.ownDisk ? "1000 9% /srv" : `${this.freeKb} 9% /`}\n` };
      case "mktemp":
        if (last.startsWith("/tmp/n8nctl-qdrant.")) return { stdout: `${TMP}\n` };
        return super.play(cmd, args, line, opts);
      case "curl":
        return {};
      case "tar":
        if (args[0] === "-czf") this.files.set(args[1], "tar");
        return {};
      case "install":
        this.binary = "1.18.1";
        this.files.set(last, "binary");
        return {};
      case "/usr/local/bin/qdrant":
      case "qdrant":
        return this.binary === null ? { code: 127 } : { stdout: `qdrant ${this.binary}\n` };
      case "sha256sum": {
        const sum = last === `${TMP}/qdrant.tar.gz` ? QDRANT_SHA256["1.18.1"].x86_64 : this.sum(this.files.get(last) ?? "");
        return { stdout: `${sum}  ${last}\n` };
      }
      case "mv":
        this.files.set(last, this.files.get(args[0])!);
        this.files.delete(args[0]);
        return {};
      case "cp":
        if (this.files.has(args[0])) {
          this.files.set(last, this.files.get(args[0])!);
          return {};
        }
        return super.play(cmd, args, line, opts);
      case "systemd-run":
        return this.transient(args);
      case "systemctl": {
        const name = args.find((a, i) => i > 0 && !a.startsWith("--")) ?? "";
        const unit = name.includes(".") ? name : `${name}.service`;
        if (/^(qdrant|vector-db|n8nctl-qdrant-(source|restore))\.service$/.test(unit)) return this.qdrantctl(args, unit);
        return super.play(cmd, args, line, opts);
      }
    }
    return super.play(cmd, args, line, opts);
  }

  private sum = (text: string) => createHash("sha256").update(text).digest("hex");

  /** `systemd-run`: the source runs on the old storage, the loader on n8c's. */
  private transient(args: string[]): Partial<RunResult> {
    const unit = `${args.find((a) => a.startsWith("--unit="))!.slice(7)}.service`;
    if (this.transients.has(unit)) return { code: 1, stderr: `Unit ${unit} was already loaded` };
    const ports = () => {
      const text = this.files.get(envs.at(-1)!) ?? "";
      const get = (n: string) => Number(new RegExp(`^QDRANT__SERVICE__${n}=(\\d+)$`, "m").exec(text)?.[1]);
      assert(text.includes("QDRANT__SERVICE__HOST=127.0.0.1\n"), `${unit} listens on loopback only`);
      return { http: get("HTTP_PORT"), grpc: get("GRPC_PORT") };
    };
    const envs = args.filter((a) => a.startsWith("--property=EnvironmentFile=")).map((a) => a.split("=")[2].replace(/^-/, ""));
    if (unit.includes("source")) {
      const q = { ...this.old(), unit, pid: 79, ...ports() };
      this.transients.set(unit, this.startQdrant(q, "source") ? q : "failed");
      return {};
    }
    const q = { ...this.own(unit), ...(envs.length > 1 ? ports() : {}) };
    if (this.files.has(q.storage + DATA)) this.violations.push("a snapshot is loaded over data");
    if (!this.startQdrant(q, "load")) {
      this.transients.set(unit, "failed");
      return {};
    }
    this.transients.set(unit, q);
    this.files.set(q.storage + DATA, this.files.get(args.at(-1)!)!);
    return {};
  }

  private qdrantctl(args: string[], unit: string): Partial<RunResult> {
    const u = this.units.get(unit);
    const file = this.files.has(`/etc/systemd/system/${unit}`);
    const start = (): Partial<RunResult> => {
      if (!file) return { code: 5, stderr: `Unit ${unit} not found.` };
      const old = unit === OLD_UNIT;
      const runs = u?.active || this.startQdrant(old ? this.old() : this.own(), old ? "old" : "ctl");
      this.units.set(unit, { active: runs, enabled: this.units.get(unit)?.enabled ?? false });
      if (!runs && !this.restartsForEver) this.failed.add(unit);
      return {};
    };
    const stop = () => {
      if (unit === OLD_UNIT && u?.active && this.lateWrite !== null) this.store(this.lateWrite);
      if (u) u.active = false;
      this.transients.delete(unit);
    };
    switch (args[0]) {
      case "show": {
        const t = this.transients.get(unit);
        const all: Record<string, string> = {
          LoadState: file || t ? "loaded" : "not-found",
          ActiveState: u?.active || (t && t !== "failed") ? "active" : this.failed.has(unit) || t === "failed" ? "failed" : "inactive",
          UnitFileState: file ? (u?.enabled ? "enabled" : "disabled") : "",
          NRestarts: this.restartsForEver && !u?.active ? "3" : "0",
          NeedDaemonReload: "no",
          MainPID: u?.active ? "77" : "0",
          FragmentPath: file ? `/etc/systemd/system/${unit}` : "",
          DropInPaths: "",
          TimeoutStopUSec: "1min 30s",
          TimeoutStartUSec: "1min 30s",
          User: "",
          Group: "",
          DynamicUser: "no",
          WorkingDirectory: "/srv/vector-db",
          Environment: "",
          ExecStart: `{ path=/opt/vector-db/qdrant ; argv[]=/opt/vector-db/qdrant ${this.oldArgs} ; ignore_errors=no ; pid=77 }`,
          EnvironmentFiles: "/etc/vector-db/env (ignore_errors=no)",
          ...(unit === OLD_UNIT ? Object.fromEntries(this.unitProps) : {}),
        };
        const asked = args.find((a) => a.startsWith("--property="))!.slice(11).split(",");
        return { stdout: asked.filter((k) => k in all).map((k) => `${k}=${all[k]}\n`).join("") };
      }
      case "stop":
        if (!file && !this.transients.has(unit)) return { code: 5, stderr: `Unit ${unit} not loaded.` };
        stop();
        return {};
      case "disable":
        if (!file) return { code: 1, stderr: `Unit ${unit} does not exist` };
        if (u) u.enabled = false;
        if (args.includes("--now")) stop();
        return {};
      case "enable":
        this.units.set(unit, { active: u?.active ?? false, enabled: true });
        return args.includes("--now") ? start() : {};
      case "start":
        return start();
      case "restart":
        stop();
        return start();
      case "reset-failed":
        this.failed.delete(unit);
        if (this.transients.get(unit) === "failed") this.transients.delete(unit);
        return {};
      case "is-active":
        return u?.active ? { stdout: "active\n" } : { code: 3, stdout: "inactive\n" };
    }
    return { code: 1, stderr: `systemctl ${args[0]}?` };
  }

  override fetch(url: string, opts: FetchOptions = {}): Promise<FetchResult> {
    const at = new URL(url);
    const q = this.qdrants().find((r) => String(r.http) === at.port);
    if (!q) return super.fetch(url, opts);
    const given = this.answers.get(at.pathname);
    if (given) return Promise.resolve(given);
    const ok = (result: unknown) => Promise.resolve({ status: 200, body: JSON.stringify({ result }) });
    if (at.pathname === "/") return Promise.resolve({ status: 200, body: JSON.stringify({ title: "qdrant", version: q.version }) });
    if (at.pathname === "/readyz") return ok("");
    if (q.key !== null && opts.headers?.["api-key"] !== q.key) return Promise.resolve({ status: 401, body: "Must provide an API key" });
    if (at.pathname === "/collections") return ok({ collections: this.files.has(q.storage + DATA) ? this.collections.map((name) => ({ name })) : [] });
    if (at.pathname === "/snapshots" && opts.method === "POST") {
      const refused = this.change(`snapshot by ${q.unit}`);
      if (refused) return refused.catch(() => ({ status: 500, body: "" }));
      const name = "full-snapshot-2026-12-13-03-00-00.snapshot";
      const text = this.files.get(q.storage + DATA)!;
      this.files.set(`${q.snapshots}/${name}`, text);
      return ok({ name, checksum: this.sum(text) });
    }
    return ok(true);
  }
}

/** The host of both installs by hand; `yaml` is the config, by default with the `qdrant` block. */
export async function bothByHand(o: HostOptions = {}, set: (h: QdrantAdoptHost) => void = () => {}) {
  const h = new QdrantAdoptHost({ yaml: qdrantYaml(), ...o });
  await h.withRole();
  h.files.set("/proc/812/status", `Name:\tnode\nUid:\t${h.users.get(h.oldUser)!.uid}\t1\t1\t1\n`);
  h.passwd();
  set(h);
  return h.addQdrant();
}

/** A host whose n8n is n8c's since an earlier adopt, as after 0.9.0, with the qdrant still by hand. */
export async function managedHost(set: (h: QdrantAdoptHost) => void = () => {}): Promise<QdrantAdoptHost> {
  const h = await bothByHand({ yaml: adoptYaml() }, set);
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 0, lines.join("\n"));
  h.files.set(DEFAULT_CONFIG_PATH, qdrantYaml());
  h.changes = [];
  h.calls = [];
  return h;
}

/** qdrant is n8c's: the same data for the same clients, and nothing of the old one was changed. */
export function assertTaken(h: QdrantAdoptHost, data = "one point", what = "", key: string | null = QKEY): void {
  assertEquals(h.violations, [], what);
  assertEquals(h.units.get("qdrant.service"), { active: true, enabled: true }, what);
  assertEquals(h.units.get(OLD_UNIT), { active: false, enabled: false }, what);
  assertEquals(h.ask(6333, key), data, what);
  assertEquals([...h.transients.keys()], [], what);
  assert(!h.files.has(QMARK), `${what}: the mark is gone`);
  assert(h.files.has(OLD_UNIT_PATH) && h.files.has(OLD_STORAGE + DATA), `${what}: the old files stay`);
  assert(h.state().components.qdrant && h.state().qdrantAdoption.finishedAt, what);
}

/** The old qdrant runs as before, and nothing says that n8c installed one. */
export function assertOldQdrant(h: QdrantAdoptHost, data = "one point", what = ""): void {
  assertEquals(h.violations, [], what);
  assertEquals(h.units.get(OLD_UNIT), { active: true, enabled: true }, what);
  assert(!h.units.get("qdrant.service")?.active, `${what}: n8c's qdrant is down`);
  assertEquals(h.ask(6333, h.oldKey), data, what);
  assertEquals([...h.transients.keys()], [], what);
  assert(!h.files.has(QMARK), `${what}: the mark is gone`);
  assert(!h.files.has(NEW_UNIT_PATH), `${what}: n8c's unit is gone`);
  assertEquals([h.state().components.qdrant, h.state().qdrantAdoption], [undefined, undefined], what);
  assert(h.state().components.n8n, `${what}: n8n stays n8c's`);
}
