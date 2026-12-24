import { readFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import {
  type Config,
  DEFAULT_CONFIG_PATH,
  parseConfig,
  type QdrantConfig,
} from "../../../src/ctl/core/config.ts";
import type { InstallContext } from "../../../src/ctl/core/context.ts";
import { FakeRunner } from "../../../src/ctl/core/fake-runner.ts";
import { MemoryLogger } from "../../../src/ctl/core/log.ts";
import { OPERATOR_SECRETS_PATH } from "../../../src/ctl/core/secrets.ts";
import { openState } from "../../../src/ctl/core/state.ts";
import { npmVersionUrl } from "../../../src/ctl/modules/system.ts";

/** docs/ctl/example.yaml as it is: `backup.keep` and `backup.schedule` are commented out. */
export const SHIPPED_EXAMPLE_YAML = readFileSync(
  new URL("../../../docs/ctl/example.yaml", import.meta.url),
  "utf8",
);

/** The example config with its two optional backup keys, as an operator uncomments them. */
export const EXAMPLE_YAML = SHIPPED_EXAMPLE_YAML
  .replace("  # keep: 7\n", "  keep: 7\n")
  .replace('  # schedule: "*-*-* 02:30:00"\n', '  schedule: "*-*-* 02:30:00"\n');

export function exampleConfig(): Config & { qdrant: QdrantConfig } {
  const cfg = parseConfig(EXAMPLE_YAML);
  return { ...cfg, qdrant: cfg.qdrant! };
}

type RawConfig = Record<string, Record<string, unknown>>;

/** The example config as YAML text, after `edit` changed its parsed form. */
export function exampleYamlWith(edit: (raw: RawConfig) => void): string {
  const raw = parse(EXAMPLE_YAML) as RawConfig;
  edit(raw);
  return stringify(raw);
}

/** Takes the two optional backup keys out of a parsed config. */
export function withoutBackupDefaults(raw: { backup: Record<string, unknown> }): void {
  delete raw.backup.keep;
  delete raw.backup.schedule;
}

/** The example config without `backup.keep` and `backup.schedule`. */
export function byHandConfig(): Config {
  return parseConfig(SHIPPED_EXAMPLE_YAML);
}

/** The private address of the server in the no-nginx examples. */
export const PRIVATE_IP = "10.0.0.20";

/**
 * The example config without the `nginx` block, n8n listening on `listenAddress`:
 * setup A of the handoff guide, where an nginx on another host proxies to this one.
 */
export function noNginxConfig(listenAddress = PRIVATE_IP): Config {
  return parseConfig(exampleYamlWith((raw) => {
    delete raw.nginx;
    raw.n8n.listenAddress = listenAddress;
  }));
}

/** The example config without its `qdrant` block: n8c leaves any qdrant on the host alone. */
export function noQdrantConfig(): Config {
  return parseConfig(exampleYamlWith((raw) => {
    delete raw.qdrant;
  }));
}

/** A qdrant that the operator installed by hand, as `backup.qdrant` describes it. */
export const HAND_QDRANT = {
  unit: "vector-db.service",
  httpPort: 6333,
  storagePath: "/opt/vector-db/storage",
  snapshotsPath: "/opt/vector-db/snapshots",
};

/** The example config with `backup.qdrant` in place of the `qdrant` block. */
export function handQdrantConfig(): Config {
  return parseConfig(exampleYamlWith((raw) => {
    delete raw.qdrant;
    raw.backup.qdrant = { ...HAND_QDRANT };
  }));
}

/** What `systemctl show` prints of the hand-made unit; `over` replaces properties. */
export function handUnit(over: Record<string, string> = {}): string {
  const argv = "/opt/vector-db/qdrant --config-path /etc/vector-db/config.yaml";
  const p: Record<string, string> = {
    LoadState: "loaded",
    ActiveState: "active",
    MainPID: "77",
    NeedDaemonReload: "no",
    User: "vector",
    Group: "vectors",
    DynamicUser: "no",
    WorkingDirectory: "/srv/vector-db",
    Environment: "",
    PassEnvironment: "",
    RootDirectory: "",
    RootImage: "",
    BindPaths: "",
    ExecStart: `{ path=/opt/vector-db/qdrant ; argv[]=${argv} ; ignore_errors=no ; ` +
      "start_time=[n/a] ; stop_time=[n/a] ; pid=77 ; code=(null) ; status=0/0 }",
    EnvironmentFiles: "/etc/vector-db/env (ignore_errors=no)\n" +
      "EnvironmentFiles=/etc/vector-db/more.env (ignore_errors=yes)",
    ...over,
  };
  return Object.entries(p).map(([k, v]) => `${k}=${v}\n`).join("");
}

/** The hand-made qdrant on `r`: its running unit, its folders and its answers. */
export function addHandQdrant(r: FakeRunner): void {
  const base = `http://127.0.0.1:${HAND_QDRANT.httpPort}`;
  r.on(/^systemctl show vector-db\.service /, { stdout: handUnit() });
  r.files.set(
    "/proc/77/cmdline",
    "/opt/vector-db/qdrant\0--config-path\0/etc/vector-db/config.yaml\0",
  );
  r.dirs.set(HAND_QDRANT.storagePath, { mode: 0o700, owner: "vector:data" });
  r.dirs.set(`${HAND_QDRANT.storagePath}/collections`, {});
  r.dirs.set(HAND_QDRANT.snapshotsPath, { mode: 0o755, owner: "vector:data" });
  r.responses.set(`GET ${base}/`, {
    status: 200,
    body: JSON.stringify({ title: "qdrant - vector search engine", version: "1.18.1" }),
  });
  r.responses.set(`GET ${base}/readyz`, { status: 200, body: "all shards are ready" });
  r.responses.set(`GET ${base}/collections`, {
    status: 200,
    body: JSON.stringify({ result: { collections: [{ name: "docs" }] } }),
  });
}

export const UBUNTU_24 = 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nID=ubuntu\nVERSION_ID="24.04"\n';

/** The npm registry's answer for the example config's n8n version (only the fields used). */
export const N8N_REGISTRY_ANSWER = JSON.stringify({
  name: "n8n",
  version: "2.49.9",
  engines: { node: ">=24.0.0" },
});

/**
 * A fresh, supported host where install preflight passes with the example config:
 * Ubuntu 24.04, root, certificate files and the SMTP secret present, no ports in
 * use, no systemd units, no swap, no users n8n or qdrant, nothing recorded in the
 * state file. The npm registry answers for the pinned n8n version, so every
 * install step's check() can run here (a dry run of the real step lists).
 * Programs without a handler are "not found" (exit 127), as on a bare host.
 */
export function freshHost(): FakeRunner {
  const r = new FakeRunner()
    .on("id -u", { stdout: "0\n" })
    .on("ss -Htln", { stdout: "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n" })
    .on(/^systemctl show /, { stdout: "LoadState=not-found\nActiveState=inactive\n" })
    .on(/^getent (passwd|group) /, { code: 2 });
  r.files.set("/etc/os-release", UBUNTU_24);
  r.files.set("/proc/swaps", "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n");
  r.files.set("/etc/fstab", "UUID=1234-abcd / ext4 defaults 0 1\n");
  // The kernel supports IPv6 (the loopback's ::1), as on a normal server.
  r.files.set("/proc/net/if_inet6", "00000000000000000000000000000001 01 80 10 80       lo\n");
  r.responses.set(npmVersionUrl("2.49.9"), { status: 200, body: N8N_REGISTRY_ANSWER });
  r.files.set("/etc/ssl/certs/example.cert", "cert");
  r.files.set("/etc/ssl/private/example.key", "key");
  r.files.set(OPERATOR_SECRETS_PATH, 'smtpPassword: "pw"\n');
  r.fileOptions.set(OPERATOR_SECRETS_PATH, { mode: 0o600, owner: "root:root" });
  return r;
}

/**
 * An install context on `r` with the example config (or `cfg`), a MemoryLogger and a
 * fixed clock.
 */
export function ctxFor(
  r: FakeRunner,
  log = new MemoryLogger(),
  cfg: Config = exampleConfig(),
): InstallContext {
  return {
    runner: r,
    cfg,
    state: openState(r),
    log,
    now: () => new Date("2026-12-13T03:00:00Z"),
    configPath: DEFAULT_CONFIG_PATH,
  };
}

/** A host where every status check passes with the example config. */
export function healthyRunner(): FakeRunner {
  const r = new FakeRunner();
  r.files.set("/usr/lib/node_modules/n8n/package.json", JSON.stringify({ version: "2.49.9" }));
  r.files.set(
    "/proc/meminfo",
    "MemTotal: 6067200 kB\nMemAvailable: 5000000 kB\nSwapTotal: 4194300 kB\n",
  );
  r.files.set(
    "/var/backups/n8n/20261213T023000Z_2.49.9/manifest.json",
    JSON.stringify({ status: "complete", createdAt: "2026-12-13T02:30:00Z" }),
  );
  r.responses.set("http://127.0.0.1:5678/healthz/readiness", { status: 200, body: "" });
  r.responses.set("http://127.0.0.1:6333/readyz", { status: 200, body: "" });
  r.on(/^systemctl show (n8n|qdrant|nginx) --property=LoadState,ActiveState/, {
    stdout: "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nNRestarts=0\n",
  });
  r.on("systemctl show n8n --property=LoadState,MemoryCurrent,MemoryMax", {
    stdout: "LoadState=loaded\nMemoryCurrent=524288000\nMemoryMax=2621440000\n",
  });
  r.on("pg_isready -q");
  r.on("systemctl is-enabled n8nctl-backup.timer", { stdout: "enabled\n" });
  r.on("node --version", { stdout: "v24.1.0\n" });
  r.on("psql --version", { stdout: "psql (PostgreSQL) 16.4\n" });
  r.on("qdrant --version", { stdout: "qdrant 1.18.1\n" });
  r.on("nginx -v", { stderr: "nginx version: nginx/1.24.0\n" });
  r.on("ss -Htln", {
    stdout: [
      "LISTEN 0 511 127.0.0.1:5678 0.0.0.0:*",
      "LISTEN 0 128 127.0.0.1:6333 0.0.0.0:*",
      "LISTEN 0 128 127.0.0.1:6334 0.0.0.0:*",
      "LISTEN 0 244 127.0.0.1:5432 0.0.0.0:*",
      "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*",
      "LISTEN 0 511 0.0.0.0:443 0.0.0.0:*",
    ].join("\n"),
  });
  r.on("df -Pk /", {
    stdout:
      "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 25000000 2200000 22800000 9% /\n",
  });
  r.on("df -Pi /", {
    stdout:
      "Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/vda1 3200000 120000 3080000 4% /\n",
  });
  return r;
}

/**
 * A healthy host for `noNginxConfig(address)`: n8n listens on `address` only (and answers
 * there; on 127.0.0.1 for 0.0.0.0), there is no nginx and nothing on ports 80 and 443.
 */
export function healthyRunnerNoNginx(address = PRIVATE_IP): FakeRunner {
  const r = healthyRunner();
  r.responses.delete("http://127.0.0.1:5678/healthz/readiness");
  const probe = address === "0.0.0.0" ? "127.0.0.1" : address;
  r.responses.set(`http://${probe}:5678/healthz/readiness`, { status: 200, body: "" });
  r.on("ss -Htln", {
    stdout: [
      `LISTEN 0 511 ${address}:5678 0.0.0.0:*`,
      "LISTEN 0 128 127.0.0.1:6333 0.0.0.0:*",
      "LISTEN 0 128 127.0.0.1:6334 0.0.0.0:*",
      "LISTEN 0 244 127.0.0.1:5432 0.0.0.0:*",
      "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*",
    ].join("\n"),
  });
  return r;
}
