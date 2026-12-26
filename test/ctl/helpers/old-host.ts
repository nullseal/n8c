import { FakeRunner } from "../../../src/ctl/core/fake-runner.ts";
import type { FileOptions, RunOptions, RunResult } from "../../../src/ctl/core/runner.ts";
import { EXAMPLE_YAML, freshHost } from "./helpers.ts";

export const UNITS = "/etc/systemd/system";
export const STAMPS = "/var/lib/systemd/timers";

/** The units that `n8c ctl install` of 0.11.0 wrote, byte for byte. */
export const OLD_SERVICE = `# Managed by n8nctl.
[Unit]
Description=n8nctl backup of n8n, Postgres and qdrant

[Service]
Type=oneshot
ExecStart=/usr/local/bin/n8c ctl backup --config /etc/n8nctl/config.yaml
Nice=10
IOSchedulingClass=idle
`;
export const OLD_TIMER = `# Managed by n8nctl.
[Unit]
Description=Scheduled n8nctl backup

[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true

[Install]
WantedBy=timers.target
`;
export const OLD_STATE = `${
  JSON.stringify(
    {
      components: Object.fromEntries(
        ["postgres", "n8n", "qdrant", "nginx", "backupTimer"].map((c) => [c, { installedAt: "2026-12-01T00:00:00Z" }]),
      ),
      folders: { "/var/backups/n8n": { createdAt: "2026-12-01T00:00:00Z" } },
    },
    null,
    2,
  )
}\n`;

export class Killed extends Error {}

const CHANGING = /^(systemctl (daemon-reload|enable|disable|start|stop|restart)|ln |cp |rmdir )/;

/**
 * A host that n8c 0.11.0 installed, as far as the names go: systemd's timers with `Conflicts=`, hard
 * links of their stamps, and a process that can be killed before any change (`killAt`).
 */
export class OldHost extends FakeRunner {
  timers = new Map<string, { enabled: boolean; active: boolean }>();
  /** Files that are one inode. */
  links = new Map<string, string>();
  /** Every change so far, and the number of the one before which the process dies. */
  changes: string[] = [];
  killAt = Infinity;
  dead = false;

  constructor() {
    super();
    const fresh = freshHost();
    for (const [k, v] of fresh.files) if (!k.startsWith("/etc/n8c/")) this.files.set(k, v);
    for (const [k, v] of fresh.responses) this.responses.set(k, v);
    this.on("id -u", { stdout: "0\n" }).on("ss -Htln").on(/^sync /).on(CHANGING)
      .on(/^systemd-analyze calendar /).on(/^getent /, { code: 2 })
      .on(/^systemctl show /, { stdout: "LoadState=not-found\nActiveState=inactive\n" });
    this.files.set("/etc/n8nctl/config.yaml", EXAMPLE_YAML);
    this.files.set("/etc/n8nctl/secrets.yaml", 'smtpPassword: "pw"\n');
    this.fileOptions.set("/etc/n8nctl/secrets.yaml", { mode: 0o600, owner: "root:root" });
    this.dirs.set("/var/lib/n8nctl", { mode: 0o700, owner: "root:root" });
    this.dirs.set("/var/lib/n8nctl/pending", { mode: 0o700, owner: "root:root" });
    this.files.set("/var/lib/n8nctl/state.json", OLD_STATE);
    this.files.set("/var/log/n8nctl/20261201T000000Z-install.log", "old log\n");
    this.dirs.set("/var/backups/n8n", { mode: 0o700, owner: "root:root" });
    this.files.set(`${UNITS}/n8nctl-backup.service`, OLD_SERVICE);
    this.files.set(`${UNITS}/n8nctl-backup.timer`, OLD_TIMER);
    this.files.set(`${STAMPS}/stamp-n8nctl-backup.timer`, "02:30 of today");
    this.files.set("/run/n8nctl.lock", "1");
    this.timers.set("n8nctl-backup.timer", { enabled: true, active: true });
  }

  private change(what: string): void {
    if (this.dead || this.changes.length === this.killAt) {
      this.dead = true;
      throw new Killed("killed");
    }
    this.changes.push(what);
  }

  timer(name: string): { enabled: boolean; active: boolean } {
    return this.timers.get(name) ?? { enabled: false, active: false };
  }

  override async run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const line = [cmd, ...args].join(" ");
    if (CHANGING.test(line)) this.change(line);
    const bad = (stderr: string): RunResult => ({ code: 1, stdout: "", stderr });
    const asked = /^systemctl (is-enabled|is-active) (\S+\.timer)$/.exec(line);
    if (asked) {
      const t = this.timer(asked[2]);
      return asked[1] === "is-enabled"
        ? { code: t.enabled ? 0 : 1, stdout: t.enabled ? "enabled\n" : "disabled\n", stderr: "" }
        : { code: t.active ? 0 : 3, stdout: t.active ? "active\n" : "inactive\n", stderr: "" };
    }
    const set = /^systemctl (enable|disable) --now (\S+\.timer)$/.exec(line);
    if (set) {
      const unit = this.files.get(`${UNITS}/${set[2]}`);
      if (unit === undefined) return bad(`Unit file ${set[2]} does not exist.`);
      const on = set[1] === "enable";
      this.timers.set(set[2], { enabled: on, active: on });
      const other = /^Conflicts=(\S+)$/m.exec(unit)?.[1];
      if (on && other) this.timers.set(other, { ...this.timer(other), active: false });
    }
    if (cmd === "ln") {
      const [from, to] = args;
      if (this.files.has(to)) return bad("File exists");
      this.files.set(to, this.files.get(from)!);
      this.links.set(to, from);
    }
    if (cmd === "cp") {
      const [from, to] = args.slice(-2);
      for (const [k, v] of [...this.files]) if (k.startsWith(`${from}/`)) this.files.set(to + k.slice(from.length), v);
    }
    if (cmd === "rmdir") {
      const dir = args.at(-1)!;
      if ((await this.listDir(dir)).length > 0) return bad("Directory not empty");
      await super.remove(dir);
    }
    return await super.run(cmd, args, opts);
  }

  override async writeFile(path: string, content: string, opts?: FileOptions): Promise<void> {
    this.change(`write ${path}`);
    await super.writeFile(path, content, opts);
  }
  override async mkdir(path: string, opts?: FileOptions): Promise<void> {
    this.change(`mkdir ${path}`);
    await super.mkdir(path, opts);
  }
  override async remove(path: string): Promise<void> {
    this.change(`remove ${path}`);
    await super.remove(path);
  }
  override async rename(from: string, to: string): Promise<void> {
    this.change(`rename ${from} -> ${to}`);
    await super.rename(from, to);
  }

  /** Every path on the host that has the old name in it. */
  oldPaths(): string[] {
    return [...this.files.keys(), ...this.dirs.keys()].filter((p) => p.includes("n8nctl")).sort();
  }
}
