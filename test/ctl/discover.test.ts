import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes, assertThrows } from "./helpers/assert.ts";
import { discover, n8nRole, openPaths, runDiscover } from "../../src/ctl/commands/discover.ts";
import { ConfigError, FILL_IN, parseConfig } from "../../src/ctl/core/config.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { configTemplate, scalar } from "../../src/ctl/templates/config.ts";
import { nginxVhost } from "../../src/ctl/templates/nginx.ts";
import { NotADirectoryError } from "../../src/ctl/core/errors.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import { qdrantUnit } from "../../src/ctl/templates/qdrant.ts";
import { HAND_QDRANT, handUnit } from "./helpers/helpers.ts";

const NOW = new Date("2026-12-21T10:00:00Z");
const META = { version: "0.5.0", now: NOW };
const SECRETS = ["db-pass-SECRET", "enc-key-SECRET", "smtp-pass-SECRET"];
const SUM_X86_64 = "4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67";

const lines = (...l: string[]) => `${l.join("\n")}\n`;
const environ = (vars: Record<string, string>) =>
  Object.entries(vars).map(([k, v]) => `${k}=${v}\0`).join("");
const listen = (address: string, port: number, pid: number, name = "node") =>
  `LISTEN 0      511      ${address}:${port}      0.0.0.0:*    users:(("${name}",pid=${pid},fd=20))`;
const qdrantRoot = (version: string) =>
  JSON.stringify({ title: "qdrant - vector search engine", version, commit: "0" });

/** `systemctl show --property=ExecStart`, as systemd prints it. */
const execStart = (argv: string) => ({
  stdout: `ExecStart={ path=${argv.split(" ")[0]} ; argv[]=${argv} ; ignore_errors=no ; start_time=[n/a] ; pid=812 }\n`,
});

/** A host with nothing on it but Ubuntu: discover finds no n8n, nginx or qdrant. */
function bareHost(): FakeRunner {
  const r = new FakeRunner();
  r.on("id -u", { stdout: "0\n" });
  r.on("uname -m", { stdout: "x86_64\n" });
  r.on("ps -eo pid=,args=", { stdout: lines("      1 /sbin/init", "    400 /usr/sbin/sshd -D") });
  r.on("ss -Htlnp", { stdout: lines(listen("0.0.0.0", 22, 400, "sshd")) });
  r.files.set(
    "/etc/os-release",
    lines('PRETTY_NAME="Ubuntu 24.04.1 LTS"', "ID=ubuntu", 'VERSION_ID="24.04"'),
  );
  r.files.set("/proc/meminfo", lines("MemTotal:        4194304 kB", "MemFree:   1000 kB"));
  r.files.set("/proc/swaps", lines("Filename\tType\tSize\tUsed\tPriority"));
  return r;
}

/** A host as n8c installs it with the example config (smtp, nginx, qdrant, no swap). */
function ctlHost(): FakeRunner {
  const r = bareHost();
  r.on("ps -eo pid=,args=", {
    stdout: lines(
      "      1 /sbin/init",
      "     30 nginx: master process /usr/sbin/nginx -g daemon on; master_process on;",
      "    812 n8n start",
      "    830 node /usr/lib/node_modules/n8n/node_modules/@n8n/task-runner/dist/start.js",
      "   1020 /usr/local/bin/qdrant --config-path /etc/qdrant/config.yaml",
    ),
  });
  r.on("ss -Htlnp", {
    stdout: lines(
      listen("127.0.0.1", 5678, 812),
      listen("127.0.0.1", 5679, 812),
      listen("127.0.0.1", 6333, 1020, "qdrant"),
      listen("127.0.0.1", 6334, 1020, "qdrant"),
      listen("0.0.0.0", 80, 30, "nginx"),
      listen("0.0.0.0", 443, 30, "nginx"),
    ),
  });
  r.files.set("/proc/812/cgroup", "0::/system.slice/n8n.service\n");
  r.on("readlink /proc/812/cwd", { stdout: "/\n" });
  r.on("readlink /proc/812/exe", { stdout: "/usr/bin/node\n" });
  r.files.set(
    "/proc/812/environ",
    environ({
      LANG: "C.UTF-8",
      N8N_USER_FOLDER: "/var/lib/n8n",
      N8N_ENCRYPTION_KEY: "enc-key-SECRET",
      DB_TYPE: "postgresdb",
      DB_POSTGRESDB_HOST: "127.0.0.1",
      DB_POSTGRESDB_PORT: "5432",
      DB_POSTGRESDB_DATABASE: "n8n",
      DB_POSTGRESDB_USER: "n8n_user",
      DB_POSTGRESDB_PASSWORD: "db-pass-SECRET",
      N8N_HOST: "n8n.example.com",
      N8N_LISTEN_ADDRESS: "127.0.0.1",
      N8N_PORT: "5678",
      N8N_PROTOCOL: "https",
      N8N_EDITOR_BASE_URL: "https://n8n.example.com/",
      N8N_EMAIL_MODE: "smtp",
      N8N_SMTP_HOST: "smtp.example.com",
      N8N_SMTP_PORT: "587",
      N8N_SMTP_USER: "mailer@example.com",
      N8N_SMTP_PASS: "smtp-pass-SECRET",
      N8N_SMTP_SENDER: "n8n@example.com",
      N8N_SMTP_SSL: "false",
    }),
  );
  r.files.set(
    "/proc/812/root/usr/lib/node_modules/n8n/package.json",
    JSON.stringify({ name: "n8n", version: "2.49.9" }),
  );
  r.on("systemctl show n8n.service --property=ExecStart", execStart("/usr/bin/n8n start"));
  r.on("readlink -f /usr/bin/n8n", { stdout: "/usr/lib/node_modules/n8n/bin/n8n\n" });
  r.on("systemctl show n8n.service --property=MemoryHigh,MemoryMax,MemoryCurrent", {
    stdout: lines("MemoryHigh=2147483648", "MemoryMax=2621440000", "MemoryCurrent=524288000"),
  });
  r.on("nginx -T", {
    stdout: "# configuration file /etc/nginx/sites-enabled/n8n:\n" + nginxVhost({
      domain: "n8n.example.com",
      port: 5678,
      certificate: "/etc/ssl/certs/example.cert",
      certificateKey: "/etc/ssl/private/example.key",
      clientMaxBodySize: "16m",
      ipv6: true,
    }),
  });
  r.files.set("/proc/1020/cgroup", "0::/system.slice/qdrant.service\n");
  r.files.set("/etc/systemd/system/qdrant.service", qdrantUnit());
  r.files.set(
    STATE_PATH,
    JSON.stringify({ components: { n8n: { installedAt: "x" }, qdrant: { installedAt: "x" } } }),
  );
  r.responses.set("http://127.0.0.1:6333/", { status: 200, body: qdrantRoot("1.18.1") });
  return r;
}

const QDRANT_KEY = "qdrant-key-SECRET";

/**
 * An n8n under systemd, and beside it a qdrant that the operator installed: vector-db.service, its
 * config in /etc/vector-db, its folders relative to its working folder /srv/vector-db.
 */
function handQdrantHost(over: {
  config?: string | null;
  env?: Record<string, string>;
  args?: string[];
  unit?: Record<string, string>;
} = {}): FakeRunner {
  const r = ctlHost();
  const argv = ["/opt/vector-db/qdrant", ...over.args ?? ["--config-path", "/etc/vector-db/config.yaml"]];
  r.files.delete(STATE_PATH);
  r.files.delete("/etc/systemd/system/qdrant.service");
  r.on("ps -eo pid=,args=", { stdout: lines("    812 n8n start", `     77 ${argv.join(" ")}`) });
  r.on("ss -Htlnp", {
    stdout: lines(
      listen("127.0.0.1", 5678, 812),
      listen("127.0.0.1", 6333, 77, "qdrant"),
      listen("127.0.0.1", 6334, 77, "qdrant"),
    ),
  });
  r.files.set("/proc/77/cgroup", "0::/system.slice/vector-db.service\n");
  r.on("readlink /proc/77/cwd", { stdout: "/srv/vector-db\n" });
  r.files.set("/proc/77/cmdline", argv.map((a) => `${a}\0`).join(""));
  r.files.set(
    "/proc/77/environ",
    environ({ QDRANT__SERVICE__API_KEY: QDRANT_KEY, ...over.env }),
  );
  const config = over.config === undefined
    ? "storage:\n  storage_path: ./data\n  snapshots_path: /srv/snapshots\nservice:\n" +
      `  api_key: ${QDRANT_KEY}\n`
    : over.config;
  if (config !== null) r.files.set("/proc/77/root/etc/vector-db/config.yaml", config);
  for (const at of ["/srv/vector-db/data", "/srv/vector-db/storage", "/srv/other"]) {
    r.dirs.set(`${at}/collections`, {});
  }
  for (const at of ["/srv/snapshots", "/srv/vector-db/snapshots", "/srv/other-snapshots"]) {
    r.dirs.set(at, {});
  }
  const start = `{ path=${argv[0]} ; argv[]=${argv.join(" ")} ; ignore_errors=no ; pid=77 }`;
  r.on(/^systemctl show vector-db\.service /, { stdout: handUnit({ ExecStart: start, ...over.unit }) });
  // qdrant sees the host's own folders.
  r.on(/^stat -L -c %d:%i /, { stdout: "64768:11\n64768:11\n" });
  r.on(/^df -Pk /, {
    stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 9 1 8 9% /\n",
  });
  r.responses.set("http://127.0.0.1:6333/readyz", { status: 200, body: "ready" });
  r.responses.set("http://127.0.0.1:6333/collections", { status: 200, body: "{}" });
  return r;
}

/** The two folders discover wrote, after a look at the host with these settings. */
async function handFolders(r: FakeRunner) {
  const hand = (await discover(r)).backup.qdrant!;
  return [hand.storagePath, hand.snapshotsPath];
}

/** The comment lines as running text. */
const prose = (text: string) => text.replace(/^[ #]*#/gm, "").replace(/\s+/g, " ");

/** n8n set up by hand: pm2 under systemd, node from nvm, a .env file, nginx with an upstream. */
function foreignHost(): FakeRunner {
  const r = bareHost();
  r.files.set(
    "/etc/os-release",
    lines('PRETTY_NAME="Ubuntu 22.04.5 LTS"', "ID=ubuntu", 'VERSION_ID="22.04"'),
  );
  r.on("ps -eo pid=,args=", {
    stdout: lines(
      "      1 /sbin/init",
      "     40 nginx: master process /usr/sbin/nginx",
      "   4100 PM2 v5.4.2: God Daemon (/home/n8n/.pm2)",
      "   4242 n8n",
    ),
  });
  r.on("ss -Htlnp", {
    stdout: lines(
      `LISTEN 0      511                *:5678             *:*    users:(("n8n",pid=4242,fd=21))`,
      listen("0.0.0.0", 443, 40, "nginx"),
    ),
  });
  r.files.set("/proc/4242/cgroup", "0::/system.slice/pm2-n8n.service\n");
  r.on("readlink /proc/4242/cwd", { stdout: "/home/n8n/app\n" });
  r.on("readlink /proc/4242/exe", { stdout: "/home/n8n/.nvm/versions/node/v24.11.0/bin/node\n" });
  r.files.set("/proc/4242/environ", environ({ HOME: "/home/n8n", PM2_HOME: "/home/n8n/.pm2" }));
  r.files.set(
    "/proc/4242/cwd/.env",
    lines(
      "# n8n settings",
      "DB_TYPE=postgresdb",
      "DB_POSTGRESDB_PASSWORD=db-pass-SECRET",
      "WEBHOOK_URL=https://n8n.foreign.example/",
      "N8N_EMAIL_MODE=smtp",
      "N8N_SMTP_HOST=smtp.foreign.example",
      "N8N_SMTP_PORT=465",
      "N8N_SMTP_USER=n8n",
      "N8N_SMTP_PASS='smtp-pass-SECRET'",
      'N8N_SMTP_SENDER="n8n <n8n@foreign.example>"',
    ),
  );
  r.files.set(
    "/proc/4242/root/home/n8n/.nvm/versions/node/v24.11.0/lib/node_modules/n8n/package.json",
    JSON.stringify({ name: "n8n", version: "1.123.4" }),
  );
  r.files.set("/proc/4242/root/home/n8n/.n8n/config", '{"encryptionKey":"enc-key-SECRET"}');
  r.on("systemctl show pm2-n8n.service --property=MemoryHigh,MemoryMax,MemoryCurrent", {
    stdout: lines("MemoryHigh=infinity", "MemoryMax=infinity", "MemoryCurrent=641728512"),
  });
  r.on("nginx -T", {
    stdout: lines(
      "# configuration file /etc/nginx/nginx.conf:",
      "http { client_max_body_size 50M; include /etc/nginx/sites-enabled/*; }",
      "# configuration file /etc/nginx/sites-enabled/n8n:",
      "upstream n8n { server localhost:5678; }",
      "server { listen 80; server_name n8n.foreign.example; return 301 https://$host$request_uri; }",
      "server {",
      "  listen 443 ssl;",
      "  server_name n8n.foreign.example;",
      "  ssl_certificate /etc/letsencrypt/live/n8n.foreign.example/fullchain.pem;",
      "  ssl_certificate_key /etc/letsencrypt/live/n8n.foreign.example/privkey.pem;",
      "  location / { proxy_pass http://n8n; }",
      "}",
    ),
  });
  r.files.set(
    "/proc/swaps",
    lines("Filename\tType\tSize\tUsed\tPriority", "/swap.img       file    4194300 0 -2"),
  );
  return r;
}

/** n8n in Docker on SQLite, qdrant 1.17.0 published on 6333, no nginx. */
function dockerHost(): FakeRunner {
  const r = bareHost();
  r.on("ps -eo pid=,args=", {
    stdout: lines(
      "      1 /sbin/init",
      "    990 /usr/bin/docker-proxy -proto tcp -host-ip 0.0.0.0 -host-port 5678",
      "   5001 n8n",
      "   5100 ./qdrant",
    ),
  });
  r.on("ss -Htlnp", {
    stdout: lines(
      listen("0.0.0.0", 5678, 990, "docker-proxy"),
      listen("0.0.0.0", 6333, 991, "docker-proxy"),
    ),
  });
  r.files.set("/proc/5001/cgroup", "0::/system.slice/docker-3f2a9c.scope\n");
  r.on("readlink /proc/5001/cwd", { stdout: "/home/node\n" });
  r.on("readlink /proc/5001/exe", { stdout: "/usr/local/bin/node\n" });
  r.files.set(
    "/proc/5001/environ",
    environ({ N8N_HOST: "localhost", N8N_PORT: "5678", HOME: "/home/node", NODE_VERSION: "24" }),
  );
  r.files.set(
    "/proc/5001/root/usr/local/lib/node_modules/n8n/package.json",
    JSON.stringify({ name: "n8n", version: "2.50.16" }),
  );
  r.files.set("/proc/5001/root/home/node/.n8n/config", '{"encryptionKey":"enc-key-SECRET"}');
  r.responses.set("http://127.0.0.1:6333/", { status: 200, body: qdrantRoot("1.17.0") });
  r.responses.set("http://127.0.0.1:6333/dashboard/", { status: 200, body: "<html>" });
  return r;
}

/** Every "FILL IN" replaced by a value n8c takes, by key. */
function fillIn(text: string): string {
  const values: Record<string, string> = {
    version: "2.49.9",
    domain: "n8n.example.com",
    user: "n8n_user",
    sender: "n8n@example.com",
    ssl: "true",
    sha256: `"${SUM_X86_64}"`,
    certificate: "/etc/ssl/certs/example.cert",
  };
  return text.replace(
    new RegExp(`^(\\s*)(\\w+): "${FILL_IN}"$`, "gm"),
    (_m, indent, key) => `${indent}${key}: ${values[key] ?? "FILL-ME"}`,
  );
}

function assertNoSecret(text: string): void {
  for (const s of SECRETS) assert(!text.includes(s), `${s} leaked`);
}

test("n8nRole tells the n8n server from workers, tools and n8c", () => {
  assertEquals(n8nRole("n8n start"), "main");
  assertEquals(n8nRole("n8n"), "main");
  assertEquals(n8nRole("node /usr/bin/n8n start"), "main");
  assertEquals(n8nRole("/usr/local/bin/node /usr/local/bin/n8n"), "main");
  assertEquals(n8nRole("n8n worker --concurrency=5"), "queue");
  assertEquals(n8nRole("n8n webhook"), "queue");
  assertEquals(n8nRole("n8n export:workflow --all"), null);
  assertEquals(n8nRole("/usr/local/bin/n8c ctl status"), null);
  assertEquals(n8nRole("/usr/local/bin/n8c ctl status"), null);
  assertEquals(n8nRole("node /usr/lib/node_modules/@nullseal/n8c/dist/cli.js ctl status"), null);
  assertEquals(n8nRole("tail -f /var/log/n8n"), null);
  assertEquals(
    n8nRole("node /usr/lib/node_modules/n8n/node_modules/@n8n/task-runner/dist/start.js"),
    null,
  );
});

test("on a host n8c installed, discover finds every value of its config", async () => {
  const r = ctlHost();
  const draft = await discover(r);
  assertEquals(openPaths(draft), []);
  const text = configTemplate(draft, META);
  assertNoSecret(text);
  assertNoSecret(JSON.stringify(draft));
  assertEquals(parseConfig(text), {
    n8n: {
      version: "2.49.9",
      domain: "n8n.example.com",
      port: 5678,
      listenAddress: "127.0.0.1",
      memoryHigh: "2G",
      memoryMax: "2500M",
      smtp: {
        host: "smtp.example.com",
        port: 587,
        user: "mailer@example.com",
        sender: "n8n@example.com",
        ssl: false,
      },
    },
    postgres: { database: "n8n", user: "n8n_user" },
    qdrant: { version: "1.18.1", sha256: SUM_X86_64, httpPort: 6333, grpcPort: 6334 },
    nginx: {
      certificate: "/etc/ssl/certs/example.cert",
      certificateKey: "/etc/ssl/private/example.key",
      clientMaxBodySize: "16m",
    },
    system: { swapSize: 0 },
    backup: { directory: "/var/backups/n8n" },
  });
  assertStringIncludes(text, "# - n8n 2.49.9 runs as the systemd unit n8n.service (pid 812).\n");
  assertStringIncludes(
    text,
    "  # from /usr/lib/node_modules/n8n/package.json\n  version: 2.49.9\n",
  );
  assertStringIncludes(text, "  # from MemoryHigh of n8n.service\n  memoryHigh: 2G\n");
  assertStringIncludes(text, "N8N_ENCRYPTION_KEY");
  assertStringIncludes(text, "copy that key to /etc/n8n/encryption-key");
  // Read-only: only reads, never a write, and n8n and qdrant are asked nothing but GET /.
  assertEquals(r.fileOptions.size, 0);
  assertEquals(
    r.calls.map((c) => c.cmd).filter((c) =>
      !["uname", "ps", "ss", "readlink", "systemctl", "nginx"].includes(c)
    ),
    [],
  );
  assert(r.calls.every((c) => c.cmd !== "systemctl" || c.args[0] === "show"));
});

test("a stack set up by hand: .env, nvm, pm2, an nginx upstream; refused values are open", async () => {
  const draft = await discover(foreignHost());
  assertEquals(openPaths(draft), ["n8n.smtp.sender", "n8n.smtp.ssl", "postgres.user"]);
  assertEquals(draft.n8n.version, {
    // pm2 is what the unit runs, and n8n's title hides its command line.
    state: "check",
    value: "1.123.4",
    why: "a guess: neither n8n's command line nor its unit names the script that n8n runs (pid 4242), and " +
      "this is the n8n in /home/n8n/.nvm/versions/node/v24.11.0/lib/node_modules/n8n; look which n8n it starts",
  });
  assertEquals(draft.n8n.domain, {
    state: "found",
    value: "n8n.foreign.example",
    from: "the host of WEBHOOK_URL in /home/n8n/app/.env, which n8n reads at start",
  });
  // A local nginx proxies to n8n, so n8n goes to 127.0.0.1 (it listened on all interfaces).
  assertEquals(draft.n8n.listenAddress.state, "check");
  assertEquals((draft.n8n.listenAddress as { value: string }).value, "127.0.0.1");
  assertEquals(draft.n8n.memoryHigh, {
    state: "check",
    value: "2G",
    why: "pm2-n8n.service sets no MemoryHigh; suggested from 4096 MiB of RAM (half for " +
      "MemoryHigh, five eighths for MemoryMax, at most 4G and 5G); n8n uses 612 MiB now " +
      "(MemoryCurrent of pm2-n8n.service)",
  });
  assertStringIncludes(JSON.stringify(draft.postgres.user), "is reserved by Postgres");
  assertStringIncludes(
    JSON.stringify(draft.postgres.user),
    "n8n's default, as DB_POSTGRESDB_USER is not set",
  );
  assertEquals(draft.postgres.database, {
    state: "found",
    value: "n8n",
    from: "n8n's default, as DB_POSTGRESDB_DATABASE is not set",
  });
  assertEquals(draft.nginx?.certificate, {
    state: "found",
    value: "/etc/letsencrypt/live/n8n.foreign.example/fullchain.pem",
    from: "ssl_certificate of the nginx server for n8n.foreign.example that proxies to n8n",
  });
  assertEquals(draft.nginx?.clientMaxBodySize, {
    state: "found",
    value: "50m",
    from: "client_max_body_size of nginx's http block",
  });
  assertEquals(draft.system.swapSize, {
    state: "found",
    value: "4G",
    from: "the active swap in /proc/swaps",
  });
  assertEquals(draft.qdrant.version.state, "check");

  const text = configTemplate(draft, META);
  assertNoSecret(text);
  assertNoSecret(JSON.stringify(draft));
  assertStringIncludes(
    text,
    "# - n8n runs as the systemd unit pm2-n8n.service (pid 4242).",
  );
  assertStringIncludes(text, "n8n's encryption key is in /home/n8n/.n8n/config (the encryptionKey");
  assertStringIncludes(text, "n8n has an SMTP password; discover does not copy it.");
  assertStringIncludes(text, "No qdrant answered on this host; n8c installs qdrant 1.18.1.");
  assertEquals(assertThrows(() => parseConfig(text), ConfigError).problems, [
    "n8n.smtp.sender: still FILL IN; put the value in (the comment above it says what)",
    "n8n.smtp.ssl: still FILL IN; put the value in (the comment above it says what)",
    "postgres.user: still FILL IN; put the value in (the comment above it says what)",
  ]);
  const filled = parseConfig(fillIn(text));
  assertEquals(filled.postgres.user, "n8n_user");
  assertEquals(filled.n8n.listenAddress, "127.0.0.1");
});

test("n8n in a container on SQLite: what the process shows is read, the rest noted", async () => {
  const draft = await discover(dockerHost());
  assertEquals(openPaths(draft), ["n8n.domain", "qdrant.sha256"]);
  assertEquals(draft.n8n.version, {
    state: "found",
    value: "2.50.16",
    from: "/usr/local/lib/node_modules/n8n/package.json in the container",
  });
  assertEquals(draft.n8n.port, {
    state: "found",
    value: 5678,
    from: "N8N_PORT in n8n's environment in the container",
  });
  assertEquals(draft.n8n.listenAddress, {
    state: "check",
    value: "127.0.0.1",
    why: "n8n runs in a container; the address it is published on was not read",
  });
  assertEquals(draft.postgres.user.state, "check");
  assertEquals(draft.nginx, null);
  assertEquals(draft.qdrant.version, {
    state: "found",
    value: "1.17.0",
    from: "GET / on qdrant's port 6333",
  });
  assertStringIncludes(
    JSON.stringify(draft.qdrant.sha256),
    "https://github.com/qdrant/qdrant/releases/download/v1.17.0/" +
      "qdrant-x86_64-unknown-linux-musl.tar.gz",
  );
  const text = configTemplate(draft, META);
  assertNoSecret(text);
  assertStringIncludes(text, "n8n stores its data in SQLite here");
  assertStringIncludes(text, "n8c installs n8n with npm under systemd, not in a container");
  assertStringIncludes(text, "/home/node/.n8n/config in the container");
  assertStringIncludes(text, "qdrant serves its web UI at /dashboard here");
  assertStringIncludes(text, "# No nginx runs on this host, so the nginx block is left out");
  assertStringIncludes(text, "  # n8n sends no mail over SMTP here");
  assertEquals(parseConfig(fillIn(text)).n8n.smtp, undefined);
});

test("a container that boots systemd: n8n's unit, not a container of its own", async () => {
  // The e2e hosts: systemd in a container that shares the host's cgroup namespace.
  const r = ctlHost();
  r.files.set("/proc/812/cgroup", "0::/docker/3f2a/system.slice/n8n.service\n");
  r.on("readlink /proc/812/ns/pid", { stdout: "pid:[4026532561]\n" });
  r.on("readlink /proc/self/ns/pid", { stdout: "pid:[4026532561]\n" });
  const draft = await discover(r);
  assertEquals(openPaths(draft), []);
  const text = configTemplate(draft, META);
  assertStringIncludes(text, "# - n8n 2.49.9 runs as the systemd unit n8n.service (pid 812).\n");
  assertStringIncludes(text, "  # from MemoryHigh of n8n.service\n  memoryHigh: 2G\n");

  // Another PID namespace is a container, whatever the cgroup path says.
  r.files.set("/proc/812/cgroup", "0::/\n");
  r.on("readlink /proc/812/ns/pid", { stdout: "pid:[4026532999]\n" });
  assertStringIncludes(
    configTemplate(await discover(r), META),
    "# - n8n 2.49.9 runs in a container (pid 812).\n",
  );
});

test("a host with no n8n: the n8n version and domain are open, the rest has defaults", async () => {
  const draft = await discover(bareHost());
  assertEquals(openPaths(draft), ["n8n.version", "n8n.domain"]);
  const text = configTemplate(draft, META);
  assertStringIncludes(text, "No running n8n was found");
  const cfg = parseConfig(fillIn(text));
  assertEquals(cfg.qdrant!.sha256, SUM_X86_64);
  assertEquals([cfg.n8n.memoryHigh, cfg.n8n.memoryMax], ["2G", "2560M"]);
  assertEquals(cfg.nginx, undefined);
  assert(!text.includes("did not run here"));
});

test("a host without ps or ss says so instead of only finding no n8n", async () => {
  const r = new FakeRunner();
  r.on("id -u", { stdout: "0\n" });
  r.on("uname -m", { stdout: "x86_64\n" });
  r.files.set("/proc/meminfo", lines("MemTotal:        4194304 kB"));
  const draft = await discover(r);
  const text = configTemplate(draft, META);
  assertStringIncludes(text, "`ps` did not run here, so discover could not see which programs run");
  assertStringIncludes(text, "`ss` did not run here, so discover could not see which ports");
  assertStringIncludes(
    draft.notes.join("\n"),
    "discover could not see whether n8n runs, as `ps` gave no answer; run discover again once it " +
      "does, or fill in the n8n values.",
  );
  assert(!text.includes("No running n8n was found"));
});

test("an IPv6 listen address and an unsupported system are named, not guessed", async () => {
  const r = ctlHost();
  r.on("nginx -T", { code: 127 });
  r.on("ss -Htlnp", { stdout: lines(listen("[2001:db8::5]", 5678, 812)) });
  r.on("uname -m", { stdout: "riscv64\n" });
  r.files.set("/etc/os-release", lines('PRETTY_NAME="Debian GNU/Linux 12"', "ID=debian"));
  const draft = await discover(r);
  assertEquals(openPaths(draft), ["n8n.listenAddress", "qdrant.sha256"]);
  const text = configTemplate(draft, META);
  assertStringIncludes(text, "an IPv6 address");
  assertStringIncludes(text, "This host runs Debian GNU/Linux 12; n8c installs on Ubuntu");
  assertStringIncludes(text, "This host's architecture is riscv64");
});

test("queue mode, several n8n processes and _FILE variables are noted", async () => {
  const r = ctlHost();
  r.on("ps -eo pid=,args=", {
    stdout: lines("    812 n8n start", "    813 n8n start", "    900 n8n worker"),
  });
  r.files.set(
    "/proc/812/environ",
    environ({ DB_TYPE: "postgresdb", DB_POSTGRESDB_USER_FILE: "/run/secrets/user" }),
  );
  const text = configTemplate(await discover(r), META);
  assertStringIncludes(text, "n8n runs in queue mode here");
  assertStringIncludes(text, "2 n8n processes run here (pids 812, 813)");
  assertStringIncludes(text, "n8n reads DB_POSTGRESDB_USER from files (_FILE variables)");
});

test("on a large shared host the memory suggestion is capped, next to n8n's use now", async () => {
  const r = foreignHost();
  r.files.set("/proc/meminfo", lines("MemTotal:       33554432 kB"));
  const draft = await discover(r);
  assertEquals(draft.n8n.memoryHigh, {
    state: "check",
    value: "4G",
    why: "pm2-n8n.service sets no MemoryHigh; suggested from 32768 MiB of RAM: half for " +
      "MemoryHigh and five eighths for MemoryMax would be 16G and 20G, capped at 4G and 5G as " +
      "other services may need the RAM; n8n uses 612 MiB now (MemoryCurrent of pm2-n8n.service)",
  });
  assertEquals((draft.n8n.memoryMax as { value: string }).value, "5G");

  r.on("systemctl show pm2-n8n.service --property=MemoryHigh,MemoryMax,MemoryCurrent", {
    stdout: lines("MemoryHigh=infinity", "MemoryMax=infinity", "MemoryCurrent=[not set]"),
  });
  r.files.set("/proc/4242/status", lines("Name:\tnode", "VmRSS:\t  307200 kB", "Threads:\t11"));
  assertStringIncludes(
    JSON.stringify((await discover(r)).n8n.memoryMax),
    "n8n uses 300 MiB now (VmRSS of pid 4242)",
  );

  const d = dockerHost();
  d.files.set("/proc/5001/status", lines("VmRSS:\t  524288 kB"));
  d.files.delete("/proc/meminfo");
  assertEquals((await discover(d)).n8n.memoryHigh, {
    state: "open",
    why: "put a size such as 2G here (MemoryHigh of the n8n service); n8n uses 512 MiB now " +
      "(VmRSS of pid 5001)",
  });
});

test("the memory suggestion is never below n8n's use now or the unit's MemoryHigh", async () => {
  const r = foreignHost();
  r.files.set("/proc/meminfo", lines("MemTotal:       33554432 kB"));
  const show = "systemctl show pm2-n8n.service --property=MemoryHigh,MemoryMax,MemoryCurrent";
  r.on(show, {
    stdout: lines("MemoryHigh=8589934592", "MemoryMax=infinity", "MemoryCurrent=6442450944"),
  });
  let draft = await discover(r);
  assertEquals(draft.n8n.memoryHigh, {
    state: "found",
    value: "8G",
    from: "MemoryHigh of pm2-n8n.service",
  });
  assertEquals(draft.n8n.memoryMax, {
    state: "check",
    value: "8G",
    why: "pm2-n8n.service sets no MemoryMax; suggested from 32768 MiB of RAM: half for " +
      "MemoryHigh and five eighths for MemoryMax would be 16G and 20G, capped at 4G and 5G as " +
      "other services may need the RAM; raised to 8G, not below MemoryHigh (8G); n8n uses " +
      "6144 MiB now (MemoryCurrent of pm2-n8n.service)",
  });

  r.on(show, {
    stdout: lines("MemoryHigh=infinity", "MemoryMax=infinity", "MemoryCurrent=4831838208"),
  });
  draft = await discover(r);
  assertEquals(draft.n8n.memoryHigh, {
    state: "check",
    value: "5G",
    why: "pm2-n8n.service sets no MemoryHigh; suggested from 32768 MiB of RAM: half for " +
      "MemoryHigh and five eighths for MemoryMax would be 16G and 20G, capped at 4G and 5G as " +
      "other services may need the RAM; raised to 5G, above what n8n uses now; n8n uses " +
      "4608 MiB now (MemoryCurrent of pm2-n8n.service)",
  });
  assertEquals((draft.n8n.memoryMax as { value: string }).value, "6G");

  r.on(show, {
    stdout: lines("MemoryHigh=infinity", "MemoryMax=infinity", "MemoryCurrent=5368709120"),
  });
  draft = await discover(r);
  assertEquals((draft.n8n.memoryHigh as { value: string }).value, "6G");
  assertStringIncludes(
    (draft.n8n.memoryMax as { why: string }).why,
    "; raised to 7G, above what n8n uses now; n8n uses 5120 MiB now",
  );

  r.on(show, {
    stdout: lines("MemoryHigh=infinity", "MemoryMax=2147483648", "MemoryCurrent=641728512"),
  });
  draft = await discover(r);
  assertEquals(draft.n8n.memoryMax, {
    state: "found",
    value: "2G",
    from: "MemoryMax of pm2-n8n.service",
  });
  assertEquals(draft.n8n.memoryHigh.state, "check");
  assertEquals((draft.n8n.memoryHigh as { value: string }).value, "2G");
  assertStringIncludes(
    (draft.n8n.memoryHigh as { why: string }).why,
    "capped at 4G and 5G as other services may need the RAM; lowered to 2G, not above MemoryMax " +
      "(2G); n8n uses 612 MiB now",
  );
});

test("of the nginx servers that proxy to n8n, the one named for the domain wins", async () => {
  const two = (first: string, second: string) =>
    lines(
      "# configuration file /etc/nginx/nginx.conf:",
      "http { include /etc/nginx/sites-enabled/*; }",
      "# configuration file /etc/nginx/sites-enabled/sites:",
      `server { listen 443 ssl; server_name ${first}; ssl_certificate /etc/ssl/a.pem;`,
      "  ssl_certificate_key /etc/ssl/a.key; client_max_body_size 8m;",
      "  location / { proxy_pass http://127.0.0.1:5678; } }",
      `server { listen 443 ssl; server_name ${second}; ssl_certificate /etc/ssl/b.pem;`,
      "  ssl_certificate_key /etc/ssl/b.key; client_max_body_size 32m;",
      "  location / { proxy_pass http://127.0.0.1:5678; } }",
    );
  const r = ctlHost();
  r.on("nginx -T", { stdout: two("tools.example.org", "www.example.org N8N.example.com") });
  let draft = await discover(r);
  assertEquals(draft.nginx, {
    certificate: {
      state: "found",
      value: "/etc/ssl/b.pem",
      from: "ssl_certificate of the nginx server for n8n.example.com that proxies to n8n",
    },
    certificateKey: {
      state: "found",
      value: "/etc/ssl/b.key",
      from: "ssl_certificate_key of the nginx server for n8n.example.com that proxies to n8n",
    },
    clientMaxBodySize: {
      state: "found",
      value: "32m",
      from: "client_max_body_size of the nginx server for n8n.example.com that proxies to n8n",
    },
  });

  r.on("nginx -T", { stdout: two("tools.example.org", "www.example.org") });
  draft = await discover(r);
  assertEquals(draft.nginx?.certificate, {
    state: "check",
    value: "/etc/ssl/a.pem",
    why: "ssl_certificate of the nginx server for tools.example.org that proxies to n8n; no " +
      "server that proxies to n8n is named n8n.example.com, so the first with a certificate " +
      "was taken: check that it is n8n's",
  });
  assertEquals(draft.nginx?.clientMaxBodySize.state, "check");
  assertEquals((draft.n8n.domain as { value: string }).value, "n8n.example.com");

  r.files.set("/proc/812/environ", environ({ DB_TYPE: "postgresdb", DB_POSTGRESDB_USER: "x" }));
  draft = await discover(r);
  assertEquals(draft.nginx?.certificateKey, {
    state: "check",
    value: "/etc/ssl/a.key",
    why: "ssl_certificate_key of the nginx server for tools.example.org that proxies to n8n; 2 " +
      "servers proxy to n8n and n8n's settings give no domain, so the first with a certificate " +
      "was taken: check that it is n8n's",
  });
  assertEquals(draft.n8n.domain, {
    state: "check",
    value: "tools.example.org",
    why: "server_name of the nginx server that proxies to n8n; 2 servers proxy to n8n and n8n's " +
      "settings give no domain, so the first with a certificate was taken: check that it is n8n's",
  });
  assert(
    draft.notes.includes(
      "nginx proxies to n8n; discover took the server for tools.example.org, which may not be " +
        "n8n's; n8c writes its own server block from the nginx values below.",
    ),
  );

  r.on("nginx -T", {
    stdout: lines(
      "server { listen 443 ssl; server_name only.example.org; ssl_certificate /etc/ssl/o.pem;",
      "  ssl_certificate_key /etc/ssl/o.key; location / { proxy_pass http://127.0.0.1:5678; } }",
    ),
  });
  draft = await discover(r);
  assertEquals(draft.nginx?.certificate.state, "found");
  assertEquals(draft.n8n.domain, {
    state: "found",
    value: "only.example.org",
    from: "server_name of the nginx server that proxies to n8n",
  });

  r.on("nginx -T", {
    stdout: lines(
      "# configuration file /etc/nginx/nginx.conf:",
      "http { include /etc/nginx/gone.conf;",
      "server { listen 443 ssl; server_name only.example.org; ssl_certificate /etc/ssl/o.pem;",
      "  ssl_certificate_key /etc/ssl/o.key; location / { proxy_pass http://127.0.0.1:5678; } } }",
    ),
  });
  assertEquals((await discover(r)).n8n.domain, {
    state: "check",
    value: "only.example.org",
    why: "server_name of the nginx server that proxies to n8n; discover could not read all of " +
      "nginx's config (include /etc/nginx/gone.conf names no file that nginx -T printed)",
  });
});

test("a proxy_pass in an included snippet is found; what nginx -T hides is could not tell", async () => {
  const r = foreignHost();
  const site = (lua: string) =>
    lines(
      "# configuration file /etc/nginx/nginx.conf:",
      "http { client_max_body_size 50M; include /etc/nginx/sites-enabled/*; }",
      "# configuration file /etc/nginx/sites-enabled/n8n:",
      "server {",
      "  listen 443 ssl;",
      "  server_name n8n.foreign.example;",
      "  ssl_certificate /etc/ssl/n8n.pem;",
      "  ssl_certificate_key /etc/ssl/n8n.key;",
      "  include snippets/n8n-proxy.conf;",
      "}",
      "# configuration file /etc/nginx/snippets/n8n-proxy.conf:",
      "client_max_body_size 64m;",
      `location / { proxy_pass http://n8n; ${lua}}`,
      "# configuration file /etc/nginx/sites-enabled/other:",
      "upstream n8n { server localhost:5678; }",
      "server { listen 80; server_name other.example; include snippets/upload.conf; }",
      "# configuration file /etc/nginx/snippets/upload.conf:",
      "client_max_body_size 1g;",
    );
  r.on("nginx -T", { stdout: site("") });
  let draft = await discover(r);
  assertEquals(draft.nginx?.clientMaxBodySize, {
    state: "found",
    value: "64m",
    from: "client_max_body_size of the nginx server for n8n.foreign.example that proxies to n8n",
  });
  assertEquals(draft.nginx?.certificate.state, "found");
  assert(!draft.notes.some((n) => n.includes("could not read all of nginx")));

  r.on("nginx -T", { stdout: site("access_by_lua_block { local s = [[ ") });
  draft = await discover(r);
  assertEquals(draft.nginx?.certificate, {
    state: "check",
    value: "/etc/ssl/n8n.pem",
    why: "ssl_certificate of the nginx server for n8n.foreign.example that proxies to n8n; " +
      "discover could not read all of nginx's config (/etc/nginx/snippets/n8n-proxy.conf has a " +
      "*_by_lua_block that does not end)",
  });
  assertStringIncludes(
    draft.notes.join("\n"),
    "discover could not read all of nginx's config (/etc/nginx/snippets/n8n-proxy.conf has a " +
      "*_by_lua_block that does not end); the nginx values below may be incomplete.",
  );

  r.on("nginx -T", {
    stdout: lines(
      "# configuration file /etc/nginx/nginx.conf:",
      "http { include /etc/nginx/n8n.conf; }",
    ),
  });
  draft = await discover(r);
  assertEquals(draft.nginx, null);
  assertEquals(
    draft.nginxNote,
    "discover could not tell whether an nginx server proxies to n8n on port 5678: include " +
      "/etc/nginx/n8n.conf names no file that nginx -T printed. The nginx block is left out; " +
      "add it by hand if n8c should run nginx for n8n here.",
  );

  r.on("nginx -T", { code: 1, stdout: "", stderr: "nginx: configuration file test failed" });
  draft = await discover(r);
  assertEquals(draft.nginx, null);
  assertStringIncludes(draft.nginxNote, "`nginx -T` failed (exit 1)");
  assertStringIncludes(draft.notes.join("\n"), "`nginx -T` failed (exit 1)");
});

test("a command that gave no answer is not read as an absence", async () => {
  const r = bareHost();
  r.on("ps -eo pid=,args=", { code: 143, timedOut: true });
  r.files.set(
    "/usr/lib/node_modules/n8n/package.json",
    JSON.stringify({ name: "n8n", version: "1.123.4" }),
  );
  let draft = await discover(r);
  assertEquals(draft.n8n.version, {
    state: "check",
    value: "1.123.4",
    why: "/usr/lib/node_modules/n8n/package.json; discover could not see whether n8n runs, as " +
      "`ps` gave no answer",
  });
  assertStringIncludes(
    draft.notes.join("\n"),
    "n8n 1.123.4 is installed in /usr/lib/node_modules/n8n; discover could not see whether it " +
      "runs, as `ps` gave no answer. Run discover again once it does, to read n8n's settings.",
  );
  assert(!draft.notes.some((n) => n.includes("does not run")));
  assertStringIncludes(
    (draft.n8n.memoryHigh as { why: string }).why,
    "discover could not see whether n8n runs, as `ps` gave no answer; suggested from",
  );
  assert(!JSON.stringify(draft).includes("no running n8n"));

  const unit = foreignHost();
  unit.on("systemctl show pm2-n8n.service --property=MemoryHigh,MemoryMax,MemoryCurrent", {
    code: 143,
    timedOut: true,
  });
  unit.on("uname -m", { code: 143, timedOut: true });
  draft = await discover(unit);
  assertEquals(draft.n8n.memoryHigh.state, "check");
  assertStringIncludes(
    (draft.n8n.memoryHigh as { why: string }).why,
    "`systemctl show pm2-n8n.service` gave no answer, so discover could not read its MemoryHigh; " +
      "suggested from",
  );
  assertEquals(draft.qdrant.sha256, {
    state: "open",
    why:
      "discover could not tell this host's architecture, as `uname -m` gave no answer; put the " +
      "sha256 of qdrant's release for this host here (n8c installs on x86_64 and aarch64)",
  });
  assertStringIncludes(
    draft.notes.join("\n"),
    "discover could not tell this host's architecture, as `uname -m` gave no answer; n8c " +
      "installs on x86_64 and aarch64.",
  );
  assert(!draft.notes.some((n) => n.includes("architecture is unknown")));
});

test("a proxy_pass to a variable is could not tell, not no proxy", async () => {
  const r = ctlHost();
  r.on("nginx -T", {
    stdout: lines(
      "# configuration file /etc/nginx/nginx.conf:",
      "http { server { listen 443 ssl; server_name n8n.example.org;",
      "  set $backend 127.0.0.1:5678; location / { proxy_pass http://$backend; } } }",
    ),
  });
  const draft = await discover(r);
  assertEquals(draft.nginx, null);
  assertEquals(
    draft.nginxNote,
    "discover could not tell whether an nginx server proxies to n8n on port 5678: proxy_pass " +
      "http://$backend names its target with a variable. The nginx block is left out; add it by " +
      "hand if n8c should run nginx for n8n here.",
  );
});

test("every command discover runs has a timeout", async () => {
  for (const r of [ctlHost(), foreignHost(), dockerHost(), bareHost()]) {
    assertEquals(await runDiscover(r, META, () => {}), 0);
    assert(r.calls.length > 3);
    assertEquals(r.calls.filter((c) => c.opts.timeoutMs !== 10_000).map((c) => c.line), []);
  }
});

test("a command that times out is named, and discover goes on without it", async () => {
  const r = foreignHost();
  r.on("nginx -T", { code: 143, timedOut: true, stdout: "http { server { listen 443;" });
  r.on("ss -Htlnp", { code: 0, timedOut: true, stdout: "" });
  r.on("readlink /proc/4242/cwd", { code: 143, timedOut: true });
  const draft = await discover(r);
  const text = configTemplate(draft, META);
  for (const line of ["nginx -T", "ss -Htlnp", "readlink /proc/4242/cwd"]) {
    assertStringIncludes(
      draft.notes.join("\n"),
      `\`${line}\` did not finish within 10 seconds and was stopped; discover went on without ` +
        "what it shows.",
    );
  }
  assert(!text.includes("`ss` did not run here"));
  assertEquals(draft.nginx, null);
  assertStringIncludes(draft.nginxNote, "discover could not tell whether nginx proxies to n8n");
  assertEquals(draft.n8n.version.state, "check");
  assertNoSecret(text);
  assertEquals(draft.postgres.user.state, "open");

  const out: string[] = [];
  const stuck = ctlHost();
  stuck.on("id -u", { code: 143, timedOut: true });
  assertEquals(await runDiscover(stuck, META, (l) => out.push(l)), 1);
  assertEquals(out, [
    "discover: `id -u` did not finish within 10 seconds, so discover could not tell whether it " +
    "runs as root",
  ]);
  assertEquals(stuck.calls.map((c) => c.line), ["id -u"]);
});

test("the .env is read only as a regular file of at most 1 MiB", async () => {
  const notRead = async (r: FakeRunner, what: string) => {
    const draft = await discover(r);
    assertStringIncludes(
      draft.notes.join("\n"),
      `/home/n8n/app/.env, which n8n reads at start, ${what}; discover did not read it, so ` +
        "check the values below against it.",
    );
    assertEquals(draft.n8n.smtp, null);
    assertEquals(draft.postgres.user, {
      state: "check",
      value: "n8n_user",
      why: "discover could not tell which database n8n uses, as it did not read n8n's .env; " +
        "n8c's default name",
    });
    const notes = draft.notes.join("\n");
    assertStringIncludes(
      notes,
      "n8n's environment does not set DB_TYPE, and discover did not read n8n's .env, so it could " +
        "not tell whether n8n uses SQLite or Postgres here; n8c uses Postgres.",
    );
    assertStringIncludes(
      draft.n8n.smtpNote,
      "n8n's environment does not set N8N_SMTP_HOST, and discover did not read n8n's .env, so the " +
        "smtp block is left out; add the block of the example config if n8n sends mail over SMTP.",
    );
    assertStringIncludes(
      notes,
      "n8n's encryption key is not set in its environment. n8n's .env, which discover did not " +
        "read, may set it (N8N_ENCRYPTION_KEY); else it is in /home/n8n/.n8n/config (the " +
        "encryptionKey value).",
    );
    assert(!notes.includes("stores its data in SQLite"));
    assert(!draft.n8n.smtpNote.includes("sends no mail"));
    assertNoSecret(configTemplate(draft, META));
  };
  for (
    const [kind, what] of [
      ["symlink", "is a symbolic link"],
      ["fifo", "is a FIFO"],
      ["device", "is a device"],
      ["directory", "is a folder"],
      ["changed", "changed while discover read it"],
      ["timed out", "could not be read within 10 seconds"],
    ] as const
  ) {
    const r = foreignHost();
    r.kinds.set("/proc/4242/cwd/.env", kind);
    await notRead(r, what);
  }
  const big = foreignHost();
  big.files.set(
    "/proc/4242/cwd/.env",
    big.files.get("/proc/4242/cwd/.env")! + `# ${"x".repeat(1024 * 1024)}\n`,
  );
  await notRead(big, "is larger than 1 MiB");
  const denied = foreignHost();
  denied.denied.add("/proc/4242/cwd/.env");
  await notRead(denied, "could not be read (PermissionDenied)");
  denied.on("ss -Htlnp", { stdout: "" });
  assertEquals((await discover(denied)).n8n.port, {
    state: "check",
    value: 5678,
    why: "N8N_PORT is not set in n8n's environment, and discover did not read n8n's .env; n8n's " +
      "default is 5678",
  });

  const pkg = foreignHost();
  pkg.kinds.set(
    "/proc/4242/root/home/n8n/.nvm/versions/node/v24.11.0/lib/node_modules/n8n/package.json",
    "symlink",
  );
  assertEquals((await discover(pkg)).n8n.version.state, "open");
});

test("a user folder discover cannot look into does not stop discover", async () => {
  const r = foreignHost();
  const exists = r.exists.bind(r);
  r.exists = (path: string) =>
    path.includes("/.n8n/") ? Promise.reject(new NotADirectoryError(path)) : exists(path);
  const draft = await discover(r);
  assertStringIncludes(
    draft.notes.join("\n"),
    "discover could not check whether n8n's encryption key is in /home/n8n/.n8n/config " +
      "(NotADirectory).",
  );
});

test("EXECUTIONS_MODE=queue gives the queue-mode note, with or without a worker here", async () => {
  const r = ctlHost();
  r.files.set(
    "/proc/812/environ",
    environ({ DB_TYPE: "postgresdb", DB_POSTGRESDB_USER: "n8n_user", EXECUTIONS_MODE: "queue" }),
  );
  const queueNotes = async () =>
    (await discover(r)).notes.filter((n) => n.startsWith("n8n runs in queue mode here"));
  assertEquals(await queueNotes(), [
    "n8n runs in queue mode here (EXECUTIONS_MODE is queue in the environment of " +
    "n8n.service; its workers may run on other hosts); n8c runs n8n as one process.",
  ]);

  r.on("ps -eo pid=,args=", { stdout: lines("    812 n8n start", "    900 n8n worker") });
  assertEquals(await queueNotes(), [
    "n8n runs in queue mode here (EXECUTIONS_MODE is queue in the environment of " +
    "n8n.service; worker or webhook processes); n8c runs n8n as one process.",
  ]);

  r.files.set("/proc/812/environ", environ({ EXECUTIONS_MODE: "regular" }));
  assertEquals(await queueNotes(), [
    "n8n runs in queue mode here (worker or webhook processes); n8c runs n8n as one process.",
  ]);
  r.on("ps -eo pid=,args=", { stdout: lines("    812 n8n start") });
  assertEquals(await queueNotes(), []);
});

test("an N8N_HOST that is an IP address is not the domain; the comment says so", async () => {
  const r = ctlHost();
  const env = (vars: Record<string, string>) =>
    r.files.set(
      "/proc/812/environ",
      environ({ DB_TYPE: "postgresdb", DB_POSTGRESDB_USER: "n8n_user", ...vars }),
    );
  env({ N8N_HOST: "0.0.0.0", N8N_EDITOR_BASE_URL: "https://n8n.example.org/" });
  assertEquals((await discover(r)).n8n.domain, {
    state: "found",
    value: "n8n.example.org",
    from: "the host of N8N_EDITOR_BASE_URL in the environment of n8n.service; N8N_HOST is " +
      "0.0.0.0 in the environment of n8n.service, an IP address, not a host name",
  });

  env({ N8N_HOST: "::", WEBHOOK_URL: "http://172.31.0.5:5678/", N8N_WEBHOOK_URL: "http://[::1]/" });
  assertEquals((await discover(r)).n8n.domain, {
    state: "found",
    value: "n8n.example.com",
    from: "server_name of the nginx server that proxies to n8n; N8N_HOST is :: in the " +
      "environment of n8n.service, an IP address, not a host name; the hosts of " +
      "N8N_WEBHOOK_URL and WEBHOOK_URL are IP addresses",
  });

  r.on("nginx -T", {
    stdout: lines(
      "server { listen 80; server_name 172.31.0.5; location / { proxy_pass http://127.0.0.1:5678; } }",
    ),
  });
  env({ N8N_HOST: "172.31.0.5" });
  const draft = await discover(r);
  assertEquals(draft.n8n.domain.state, "open");
  assertStringIncludes(
    JSON.stringify(draft.n8n.domain),
    "N8N_HOST is 172.31.0.5 in the environment of n8n.service, an IP address, not a host name",
  );
  assert(!configTemplate(draft, META).includes("domain: 172.31.0.5"));

  r.on("nginx -T", { code: 127 });
  env({ N8N_HOST: "localhost", N8N_EDITOR_BASE_URL: "https://n8n.example.org/" });
  assertEquals((await discover(r)).n8n.domain, {
    state: "found",
    value: "n8n.example.org",
    from: "the host of N8N_EDITOR_BASE_URL in the environment of n8n.service; N8N_HOST is " +
      "localhost in the environment of n8n.service",
  });
});

test("scalar quotes what YAML would read as something else", () => {
  assertEquals(scalar("2.49.9"), "2.49.9");
  assertEquals(scalar("/etc/ssl/certs/x.pem"), "/etc/ssl/certs/x.pem");
  assertEquals(scalar("mailer@example.com"), "mailer@example.com");
  assertEquals(scalar("*-*-* 02:30:00"), '"*-*-* 02:30:00"');
  assertEquals(scalar("1234"), '"1234"');
  assertEquals(scalar("true"), '"true"');
  assertEquals(scalar("@at"), '"@at"');
  assertEquals(scalar("n8n <n8n@x.com>"), '"n8n <n8n@x.com>"');
  assertEquals(scalar(5678), "5678");
  assertEquals(scalar(false), "false");
  // YAML cannot read these plain at all, so they are quoted too.
  assertEquals(scalar("a:"), '"a:"');
  assertEquals(scalar("-"), '"-"');
});

test("runDiscover prints the template, or writes it once with a summary", async () => {
  const printed: string[] = [];
  assertEquals(await runDiscover(ctlHost(), META, (l) => printed.push(l)), 0);
  assertEquals(printed.length, 1);
  assert(
    printed[0].startsWith("# n8c ctl config, written by `n8c ctl discover` 0.5.0 on 2026-12-21"),
  );
  parseConfig(printed[0]);

  const r = foreignHost();
  const out: string[] = [];
  assertEquals(
    await runDiscover(r, { ...META, output: "/root/found.yaml" }, (l) => out.push(l)),
    0,
  );
  assertEquals(out, [
    "wrote /root/found.yaml: 3 values to fill in: n8n.smtp.sender, n8n.smtp.ssl, postgres.user",
    'next: fill in every "FILL IN" value and look at every "check" comment in the file',
  ]);
  assertEquals(r.fileOptions.get("/root/found.yaml"), { mode: 0o600 });
  assertNoSecret(r.files.get("/root/found.yaml")!);

  const again: string[] = [];
  assertEquals(
    await runDiscover(r, { ...META, output: "/root/found.yaml" }, (l) => again.push(l)),
    1,
  );
  assertEquals(again, [
    "discover: /root/found.yaml exists; discover never overwrites a file: remove it or pick " +
    "another path",
  ]);
});

test("runDiscover's final step refuses a path that appeared, or a dangling link", async () => {
  const r = foreignHost();
  r.kinds.set("/root/found.yaml", "symlink");
  const out: string[] = [];
  assertEquals(
    await runDiscover(r, { ...META, output: "/root/found.yaml" }, (l) => out.push(l)),
    1,
  );
  assertEquals(out, [
    "discover: /root/found.yaml exists; discover never overwrites a file: remove it or pick " +
    "another path",
  ]);
  assertEquals(r.files.has("/root/found.yaml"), false);
});

test("runDiscover refuses to run without root and reads nothing", async () => {
  const r = ctlHost();
  r.on("id -u", { stdout: "1000\n" });
  const out: string[] = [];
  assertEquals(await runDiscover(r, META, (l) => out.push(l)), 1);
  assertStringIncludes(out[0], "discover must run as root (use sudo)");
  assertEquals(r.calls.map((c) => c.line), ["id -u"]);
});

test("an n8n that is installed but does not run gives its version and the note to start it", async () => {
  const r = bareHost();
  r.files.set(
    "/usr/local/lib/node_modules/n8n/package.json",
    JSON.stringify({ name: "n8n", version: "1.123.4" }),
  );
  const draft = await discover(r);
  assertEquals(draft.n8n.version, {
    state: "found",
    value: "1.123.4",
    from: "/usr/local/lib/node_modules/n8n/package.json (n8n is not running)",
  });
  assertStringIncludes(
    draft.notes.join("\n"),
    "n8n 1.123.4 is installed in /usr/local/lib/node_modules/n8n but does not run; start it and " +
      "run discover again to read its settings.",
  );
});

test("an nginx that prints no config, or proxies elsewhere, leaves the nginx block out", async () => {
  const r = ctlHost();
  r.on("nginx -T", { stdout: "\n" });
  let draft = await discover(r);
  assertEquals(draft.nginx, null);
  assertEquals(
    draft.nginxNote,
    "`nginx -T` printed no config, so the nginx block is left out; add it by hand if n8c " +
      "should run nginx here.",
  );
  assertStringIncludes(draft.notes.join("\n"), "nginx is installed but `nginx -T` printed no config");

  r.on("nginx -T", {
    stdout: lines(
      "# configuration file /etc/nginx/nginx.conf:",
      "http {",
      "  server { listen 80; server_name a.example.org; location / { proxy_pass 127.0.0.1:5678; } }",
      "  server { listen 81; location / { proxy_pass http://127.0.0.1:3000; } }",
      "  server { listen 82; location / { proxy_pass http://[::1]:5678/; } }",
      "  server { listen 83; location / { proxy_pass http://_:x; } }",
      "}",
    ),
  });
  draft = await discover(r);
  assertEquals(draft.nginx !== null, true);
  r.on("nginx -T", {
    stdout: lines(
      "# configuration file /etc/nginx/nginx.conf:",
      "http {",
      "  server { listen 80; location / { proxy_pass 127.0.0.1:5678; } }",
      "  server { listen 81; location / { proxy_pass http://127.0.0.1:3000; } }",
      "  server { listen 83; location / { proxy_pass http://_:x; } }",
      "}",
    ),
  });
  draft = await discover(r);
  assertEquals(draft.nginx, null);
  assertEquals(
    draft.nginxNote,
    "nginx runs on this host, but none of its servers proxies to n8n on port 5678; the nginx " +
      "block is left out. Add it if n8c should run nginx for n8n here.",
  );
});

test("without nginx, an address ss did not see comes from N8N_LISTEN_ADDRESS", async () => {
  const r = ctlHost();
  r.on("nginx -T", { code: 127 });
  r.on("ss -Htlnp", { stdout: lines(listen("127.0.0.1", 6333, 1020, "qdrant")) });
  r.files.set(
    "/proc/812/environ",
    environ({ N8N_HOST: "n8n.example.com", N8N_LISTEN_ADDRESS: "10.0.0.5" }),
  );
  let draft = await discover(r);
  assertEquals(draft.n8n.listenAddress, {
    state: "found",
    value: "10.0.0.5",
    from: "N8N_LISTEN_ADDRESS in the environment of n8n.service",
  });
  r.files.set("/proc/812/environ", environ({ N8N_HOST: "n8n.example.com" }));
  draft = await discover(r);
  assertEquals(draft.n8n.listenAddress, {
    state: "check",
    value: "127.0.0.1",
    why: "the address n8n listens on was not seen; 127.0.0.1 keeps n8n on this host only",
  });
});

test("two URL settings with IP addresses are both named as skipped", async () => {
  const r = ctlHost();
  r.files.set(
    "/proc/812/environ",
    environ({
      N8N_EDITOR_BASE_URL: "https://192.0.2.10/",
      WEBHOOK_URL: "https://192.0.2.11/",
      N8N_WEBHOOK_URL: "not a url",
    }),
  );
  r.on("nginx -T", { code: 127 });
  const draft = await discover(r);
  assertEquals(draft.n8n.domain.state, "open");
  assertStringIncludes(
    JSON.stringify(draft.n8n.domain),
    "the hosts of N8N_EDITOR_BASE_URL and WEBHOOK_URL are IP addresses",
  );
});

test("a Postgres on another host is noted; n8c keeps the database on this one", async () => {
  const r = ctlHost();
  r.files.set(
    "/proc/812/environ",
    environ({ DB_TYPE: "postgresdb", DB_POSTGRESDB_HOST: "db.example.com", N8N_HOST: "n8n.example.com" }),
  );
  const draft = await discover(r);
  assertStringIncludes(
    draft.notes.join("\n"),
    "n8n's Postgres runs on db.example.com; n8c installs Postgres on this host and keeps n8n's " +
      "database there.",
  );
  assertEquals(draft.postgres.database, {
    state: "found",
    value: "n8n",
    from: "n8n's default, as DB_POSTGRESDB_DATABASE is not set",
  });
});

test("an encryption key folder discover may not look into is named, and the note goes on", async () => {
  const r = ctlHost();
  r.files.set("/proc/812/environ", environ({ N8N_HOST: "n8n.example.com", HOME: "/home/n8n" }));
  const exists = r.exists.bind(r);
  r.exists = (p) =>
    p.startsWith("/proc/812/root/") ? Promise.reject(new Error("no access")) : exists(p);
  const draft = await discover(r);
  assertStringIncludes(
    draft.notes.join("\n"),
    "discover could not check whether n8n's encryption key is in /home/n8n/.n8n/config (Error). " +
      "Before an n8c ctl install",
  );
});

test("a port that answers 200 but not as qdrant is skipped; an exposed qdrant is noted", async () => {
  const r = ctlHost();
  r.on("ss -Htlnp", {
    stdout: lines(
      listen("127.0.0.1", 5678, 812),
      listen("0.0.0.0", 6333, 1020, "qdrant"),
      listen("0.0.0.0", 6334, 1020, "qdrant"),
      listen("127.0.0.1", 6000, 1020, "qdrant"),
    ),
  });
  r.responses.set("http://127.0.0.1:6000/", { status: 200, body: "<html>not json" });
  const draft = await discover(r);
  assertEquals(draft.qdrant.httpPort, {
    state: "found",
    value: 6333,
    from: "the port that answered as qdrant's HTTP API",
  });
  assertStringIncludes(
    draft.notes.join("\n"),
    "qdrant 1.18.1 answers on port 6333. It listens on 0.0.0.0:6333, 0.0.0.0:6334 here; n8c's " +
      "qdrant listens on 127.0.0.1 only.",
  );
});

test("N8N_CONFIG_FILES is noted: discover does not read those files", async () => {
  const r = ctlHost();
  r.files.set(
    "/proc/812/environ",
    environ({ N8N_HOST: "n8n.example.com", N8N_CONFIG_FILES: "/etc/n8n/config.json" }),
  );
  const draft = await discover(r);
  assertStringIncludes(
    draft.notes.join("\n"),
    "n8n also reads config files here (N8N_CONFIG_FILES); discover does not read them",
  );
});

/** n8n started by hand: no unit, no cgroup or environ to read, no working folder, node in /opt. */
function bareProcessHost(): FakeRunner {
  const r = bareHost();
  r.on("ps -eo pid=,args=", { stdout: lines("      1 /sbin/init", "   7000 n8n") });
  r.on("ss -Htlnp", { stdout: lines(listen("127.0.0.1", 5678, 7000)) });
  r.on("readlink /proc/7000/exe", { stdout: "node\n" });
  return r;
}

test("n8n outside systemd with nothing of its own to read: every source is named as missing", async () => {
  const r = bareProcessHost();
  r.denied.add("/proc/7000/cwd/.env");
  let draft = await discover(r);
  const notes = draft.notes.join("\n");
  assertStringIncludes(notes, "runs as process 7000, outside a systemd service");
  assertStringIncludes(
    notes,
    "The .env in n8n's working folder, which n8n reads at start, could not be read " +
      "(PermissionDenied); discover did not read it",
  );
  assertStringIncludes(
    notes,
    "n8n's encryption key is not set in its environment, and discover could not tell where n8n's " +
      "own config with the key is: neither N8N_USER_FOLDER nor HOME is set, so it is in n8n's " +
      "working folder, which could not be read. n8n's .env, which discover did not read, may set " +
      "it (N8N_ENCRYPTION_KEY).",
  );
  assertStringIncludes(
    (draft.n8n.memoryHigh as { why: string }).why,
    "n8n runs outside a systemd service",
  );
  assertEquals(draft.n8n.version.state, "open");

  r.files.set("/proc/7000/environ", environ({ HOME: "/home/n8n" }));
  assertStringIncludes(
    (await discover(r)).notes.join("\n"),
    "n8n's encryption key is not set in its environment, and there is no .n8n/config in its " +
      "user folder. n8n's .env, which discover did not read, may set it (N8N_ENCRYPTION_KEY).",
  );

  // What a read throws that is not an Error is named as it is.
  r.denied.clear();
  r.files.set("/proc/7000/environ", environ({ DB_TYPE: "postgresdb", HOME: "/home/n8n" }));
  const read = r.readRegularFile.bind(r);
  r.readRegularFile = (p: string, max: number) =>
    p === "/proc/7000/cwd/.env" ? Promise.reject("refused") : read(p, max);
  const exists = r.exists.bind(r);
  r.exists = (p) => p.includes("/.n8n/") ? Promise.reject("gone") : exists(p);
  draft = await discover(r);
  assertStringIncludes(draft.notes.join("\n"), "could not be read (refused); discover did not");
  assertStringIncludes(
    draft.notes.join("\n"),
    "discover could not check whether n8n's encryption key is in /home/n8n/.n8n/config (gone).",
  );
  assertEquals(draft.postgres.database, {
    state: "check",
    value: "n8n",
    why: "n8n's default, as DB_POSTGRESDB_DATABASE is not set in n8n's environment; " +
      "discover did not read n8n's .env",
  });
});

test("a package.json that is not n8n's at an exact version gives no version", async () => {
  for (const text of ["{", JSON.stringify({ name: "n8n", version: "2.x" }), "null"]) {
    const r = bareHost();
    r.files.set("/usr/lib/node_modules/n8n/package.json", text);
    assertEquals((await discover(r)).n8n.version.state, "open");
  }
});

test("the listen address n8c takes: with nginx always 127.0.0.1, without it IPv4 only", async () => {
  const why = async (r: FakeRunner) => JSON.stringify((await discover(r)).n8n.listenAddress);
  const r = ctlHost();
  r.on("ss -Htlnp", { stdout: lines(listen("10.0.0.5", 5678, 812)) });
  assertStringIncludes(await why(r), "n8n listens on 10.0.0.5 here; with the nginx block");
  r.on("ss -Htlnp", { stdout: "" });
  assertStringIncludes(await why(r), "n8n listens on an address discover did not see here");
  r.on("nginx -T", { code: 127 });
  r.on("ss -Htlnp", { stdout: lines(listen("[::1]", 5678, 812)) });
  assertStringIncludes(await why(r), "n8n listens on [::1] here; n8c uses IPv4");
});

test("one URL setting with an IP address is named as skipped", async () => {
  const r = ctlHost();
  r.files.set("/proc/812/environ", environ({ WEBHOOK_URL: "https://192.0.2.11/" }));
  assertStringIncludes(
    JSON.stringify((await discover(r)).n8n.domain),
    "the host of WEBHOOK_URL is an IP address",
  );
});

test("another database than SQLite or Postgres is named as it is set", async () => {
  const r = ctlHost();
  r.files.set("/proc/812/environ", environ({ DB_TYPE: "mysqldb" }));
  assertStringIncludes(
    (await discover(r)).notes.join("\n"),
    "n8n stores its data in mysqldb here; n8c uses Postgres.",
  );
});

test("smtp without a password, a port or a host is open where it lacks a value", async () => {
  const r = ctlHost();
  r.files.set(
    "/proc/812/environ",
    environ({ N8N_EMAIL_MODE: "smtp", N8N_SMTP_PORT: "submission", N8N_SMTP_SSL: "yes" }),
  );
  const draft = await discover(r);
  assertStringIncludes(draft.notes.join("\n"), "n8n has no SMTP password set; n8c needs one");
  assertEquals(draft.n8n.smtp?.host, {
    state: "open",
    why: "N8N_SMTP_HOST is not set; put the SMTP server's host name here",
  });
  assertEquals(draft.n8n.smtp?.port.state, "open");
  assertEquals(draft.n8n.smtp?.ssl.state, "open");
  // Neither N8N_USER_FOLDER nor HOME: n8n keeps its files in its working folder, which is /.
  assertStringIncludes(
    draft.notes.join("\n"),
    "n8n's encryption key was not found (not in its environment, no .n8n/config in its user folder).",
  );
});

test("qdrant's gRPC port is the one other port, or the default when it cannot tell", async () => {
  const r = ctlHost();
  r.on("ss -Htlnp", {
    stdout: lines(listen("127.0.0.1", 5678, 812), listen("127.0.0.1", 6333, 1020, "qdrant"),
      listen("127.0.0.1", 7000, 1020, "qdrant")),
  });
  assertEquals((await discover(r)).qdrant.grpcPort, {
    state: "found",
    value: 7000,
    from: "qdrant's other listening port (ss)",
  });
  r.on("ss -Htlnp", {
    stdout: lines(listen("127.0.0.1", 5678, 812), listen("127.0.0.1", 6333, 1020, "qdrant"),
      listen("127.0.0.1", 7000, 1020, "qdrant"), listen("127.0.0.1", 7001, 1020, "qdrant")),
  });
  assertEquals((await discover(r)).qdrant.grpcPort.state, "check");
});

test("an existing backup folder is noted with what install takes", async () => {
  const r = bareHost();
  r.dirs.set("/var/backups/n8n", {});
  assertStringIncludes(
    JSON.stringify((await discover(r)).backup),
    "it exists here, and install takes an existing folder only when it is root:root 700",
  );
});

test("runDiscover's summary: every value found, or one to fill in; a failed write propagates", async () => {
  const out: string[] = [];
  const r = ctlHost();
  assertEquals(await runDiscover(r, { ...META, output: "/root/a.yaml" }, (l) => out.push(l)), 0);
  assertEquals(out[0], "wrote /root/a.yaml: every value was found or has a default to check");

  const one = ctlHost();
  one.files.set("/proc/812/environ", environ({ N8N_HOST: "192.0.2.1" }));
  one.on("nginx -T", { code: 127 });
  out.length = 0;
  assertEquals(await runDiscover(one, { ...META, output: "/root/b.yaml" }, (l) => out.push(l)), 0);
  assertEquals(out[0], "wrote /root/b.yaml: 1 value to fill in: n8n.domain");

  const broken = ctlHost();
  broken.createFile = () => Promise.reject(new Error("disk full"));
  let thrown: unknown;
  try {
    await runDiscover(broken, { ...META, output: "/root/c.yaml" }, () => {});
  } catch (e) {
    thrown = e;
  }
  assertEquals((thrown as Error).message, "disk full");
});

test("N8N_USER_FOLDER is where the key is looked for; an exe readlink cannot name is skipped", async () => {
  const r = bareProcessHost();
  r.on("readlink /proc/7000/exe", { code: 1 });
  r.files.set("/proc/7000/environ", environ({ N8N_USER_FOLDER: "/srv/n8n/", HOME: "/home/n8n" }));
  r.files.set("/proc/7000/root/srv/n8n/.n8n/config", '{"encryptionKey":"enc-key-SECRET"}');
  const draft = await discover(r);
  assertStringIncludes(
    draft.notes.join("\n"),
    "n8n's encryption key is in /srv/n8n/.n8n/config (the encryptionKey value).",
  );
  assertStringIncludes(
    JSON.stringify(draft.n8n.version),
    "discover read no package.json of n8n in /usr/lib/node_modules/n8n, " +
      "/usr/local/lib/node_modules/n8n;",
  );
  assertNoSecret(configTemplate(draft, META));
});

// Extra settings (n8n.env).

/** foreignHost with settings the env file template does not write, in .env and the environment. */
function extrasHost(): FakeRunner {
  const r = foreignHost();
  r.files.set(
    "/proc/4242/environ",
    environ({
      HOME: "/home/n8n",
      PATH: "/usr/bin",
      PM2_HOME: "/home/n8n/.pm2",
      NODE_VERSION: "24",
      TZ: "Europe/Berlin",
      https_proxy: "http://proxy.example.com:3128",
      N8N_PAYLOAD_SIZE_MAX: "64",
      EXECUTIONS_DATA_PRUNE: "true",
      QUEUE_BULL_REDIS_PASSWORD: "MARKER-redis",
      N8N_PORT: "5678",
    }),
  );
  r.files.set(
    "/proc/4242/cwd/.env",
    r.files.get("/proc/4242/cwd/.env")! + lines(
      "GENERIC_TIMEZONE=UTC",
      "TZ=UTC",
      "MY_FLAG=1.50",
      'MY_BANNER="two\\nlines $x"',
      "N8N_LICENSE_ACTIVATION_KEY=MARKER-license",
      "my_token='MARKER-token'",
      'N8N_CUSTOM_PEM_SECRET="-----BEGIN',
      "MARKERbase64==",
      '-----END"',
      "DB_POSTGRESDB_HOST_FILE=/run/host",
    ),
  );
  return r;
}

const ENV_FROM = "the environment of pm2-n8n.service";
const DOTENV_FROM = "/home/n8n/app/.env, which n8n reads at start";

test("discover writes the extra settings as n8n.env, each with where it came from", async () => {
  const draft = await discover(extrasHost());
  const text = configTemplate(draft, META);
  assert(!text.includes("MARKER") && !JSON.stringify(draft).includes("MARKER"), "a secret leaked");
  assertNoSecret(text);
  const cfg = parseConfig(fillIn(text));
  assertEquals(cfg.n8n.env, {
    EXECUTIONS_DATA_PRUNE: "true",
    GENERIC_TIMEZONE: "UTC",
    MY_BANNER: "two\nlines $x",
    MY_FLAG: "1.50",
    N8N_PAYLOAD_SIZE_MAX: "64",
    TZ: "Europe/Berlin",
    https_proxy: "http://proxy.example.com:3128",
  });
  assertStringIncludes(text, `  env:\n    # from ${ENV_FROM}\n    EXECUTIONS_DATA_PRUNE: "true"\n`);
  assertStringIncludes(text, `    # from ${DOTENV_FROM}\n    GENERIC_TIMEZONE: UTC\n`);
  assertStringIncludes(text, `    # from ${ENV_FROM}\n    TZ: Europe/Berlin\n`);
  const header = text.slice(0, text.indexOf("\nn8n:\n")).replace(/\n# +/g, " ");
  assertStringIncludes(
    header,
    "n8n also has settings whose names look like secrets; discover does not write their values. " +
      "Put each in /etc/n8c/secrets.yaml (root, mode 600) under `n8nEnv`: " +
      "N8N_CUSTOM_PEM_SECRET, N8N_LICENSE_ACTIVATION_KEY, QUEUE_BULL_REDIS_PASSWORD, my_token.",
  );
});

test("discover leaves out what the config would refuse, and says why", async () => {
  const r = extrasHost();
  r.files.set(
    "/proc/4242/cwd/.env",
    r.files.get("/proc/4242/cwd/.env")! + lines("BAD_CHAR=MARKER\uFFFE", "my.setting=MARKER"),
  );
  r.files.set(
    "/proc/4242/environ",
    r.files.get("/proc/4242/environ")! +
      environ({
        HTTP_PROXY: "user:MARKER@proxy.example.com:3128",
        N8N_X_URL: "redis://:MARKER@h",
        N8N_PATH: "/flows/",
        N8N_ENDPOINT_HEALTH: "health",
      }),
  );
  const draft = await discover(r);
  const text = configTemplate(draft, META);
  assert(!text.includes("MARKER") && !JSON.stringify(draft).includes("MARKER"), "a secret leaked");
  const env = parseConfig(fillIn(text)).n8n.env!;
  for (const name of ["BAD_CHAR", "my.setting", "HTTP_PROXY", "N8N_X_URL", "N8N_PATH", "N8N_ENDPOINT_HEALTH"]) {
    assert(!(name in env), name);
  }
  const header = text.slice(0, text.indexOf("\nn8n:\n")).replace(/\n# +/g, " ");
  // Without the reason's advice for a config: the setting is in none yet.
  assertStringIncludes(
    header,
    "N8N_PATH is left out of n8n.env: it would serve n8n under a path, and n8c ctl gives n8n its " +
      "address without one.",
  );
  assertStringIncludes(
    header,
    "N8N_ENDPOINT_HEALTH is left out of n8n.env: it would rename /healthz, where n8c ctl asks n8n " +
      "whether it is ready.",
  );
  assertStringIncludes(
    header,
    "BAD_CHAR is left out of n8n.env: it holds the character U+FFFE, with which systemd does not " +
      "read the env file.",
  );
  assertStringIncludes(
    header,
    "my.setting is left out of n8n.env: it is not a setting name: letters, digits and _, not " +
      "starting with a digit.",
  );
  assertStringIncludes(
    header,
    "HTTP_PROXY, N8N_X_URL hold an address with a user or password, which discover does not " +
      "write. Put each in /etc/n8c/secrets.yaml (root, mode 600) under `n8nEnv`.",
  );
});

test("discover writes no value of a name that is under n8nEnv already", async () => {
  const r = extrasHost();
  r.files.set("/etc/n8c/secrets.yaml", "n8nEnv:\n  MY_FLAG: MARKER\n  MY_BANNER: MARKER\n");
  const text = configTemplate(await discover(r), META);
  const env = parseConfig(fillIn(text)).n8n.env!;
  assert(!("MY_FLAG" in env) && !("MY_BANNER" in env));
  assertStringIncludes(
    text.replace(/\n# +/g, " "),
    "MY_BANNER, MY_FLAG are in /etc/n8c/secrets.yaml under `n8nEnv`, so they are left out of " +
      "n8n.env.",
  );

  r.files.set("/etc/n8c/secrets.yaml", "n8nEnv: [MARKER\n");
  const broken = configTemplate(await discover(r), META);
  assert(!broken.includes("MARKER"));
  assertStringIncludes(
    broken.replace(/\n# +/g, " "),
    "discover could not read /etc/n8c/secrets.yaml, so check that n8n.env holds none of its " +
      "secrets.",
  );
});

test("discover writes no n8n.env block on a host without extra settings", async () => {
  for (const host of [ctlHost, foreignHost, dockerHost, bareHost]) {
    const text = configTemplate(await discover(host()), META);
    assert(!/^ {2}env:$/m.test(text));
    assert(!text.includes("n8nEnv") && !text.includes("n8n.env"));
  }
});

test("the template says above the qdrant block that deleting it leaves qdrant alone", async () => {
  const text = configTemplate(await discover(ctlHost()), META);
  const above = text.slice(0, text.indexOf("\nqdrant:\n")).split("\n\n").at(-1)!;
  assertEquals(
    above.split("\n").map((l) => l.replace(/^# /, "")).join(" "),
    "Delete the qdrant block to leave qdrant alone: n8c then neither installs, checks nor " +
      "backs up a qdrant.",
  );
});

test("without N8N_USER_FOLDER and HOME the key is in n8n's working folder", async () => {
  const r = ctlHost();
  r.files.set("/proc/812/environ", environ({ DB_TYPE: "postgresdb" }));
  r.files.set("/proc/812/root/.n8n/config", '{"encryptionKey":"enc-key-SECRET"}');
  const notes = async () => (await discover(r)).notes.join("\n");
  assertStringIncludes(await notes(), "n8n's encryption key is in /.n8n/config (the encryptionKey value).");
  r.on("readlink /proc/812/cwd", { code: 1 });
  assertStringIncludes(
    await notes(),
    "n8n's encryption key is not set in its environment, and discover could not tell where n8n's " +
      "own config with the key is: neither N8N_USER_FOLDER nor HOME is set, so it is in n8n's " +
      "working folder, which could not be read. Before an n8c ctl install",
  );
});

/** The n8n of ctlHost, run from /usr/local by a node in /usr/bin, beside an unused one there. */
function twoPackages(): FakeRunner {
  const r = ctlHost();
  r.files.set("/proc/812/root/usr/local/lib/node_modules/n8n/package.json", JSON.stringify({ name: "n8n", version: "2.50.16" }));
  r.on("readlink -f /usr/local/bin/n8n", { stdout: "/usr/local/lib/node_modules/n8n/bin/n8n\n" });
  r.on("systemctl show n8n.service --property=ExecStart", execStart("/opt/run"));
  return r;
}

test("the running n8n's package is the one that holds the script it runs", async () => {
  const from = "/usr/local/lib/node_modules/n8n/package.json";
  const want = { state: "found" as const, value: "2.50.16", from };
  const unit = (argv: string) => (r: FakeRunner) =>
    void r.on("systemctl show n8n.service --property=ExecStart", execStart(argv));
  const ps = (args: string) => (r: FakeRunner) =>
    void r.on("ps -eo pid=,args=", { stdout: lines(`    812 ${args}`) });
  const env = (value: string) => (r: FakeRunner) =>
    void r.files.set("/proc/812/environ", environ({ _: value }));
  const cases: [string, (r: FakeRunner) => void][] = [
    ["its command line", ps("node /usr/local/bin/n8n start")],
    ["its command line, a script of its own", ps("/usr/local/bin/n8n start")],
    ["the shell that started it", env("/usr/local/bin/n8n")],
    ["its unit", unit("/usr/local/bin/n8n start")],
    ["its unit, through node", unit("/usr/bin/node --max-old-space-size=4096 /usr/local/bin/n8n start")],
    ["its unit, through a shell", unit("/bin/bash -lc exec '/usr/local/bin/n8n' start")],
    ["a path from its working folder", (r) => {
      ps("node ./bin/n8n start")(r);
      r.on("readlink /proc/812/cwd", { stdout: "/usr/local\n" });
    }],
  ];
  for (const [name, setup] of cases) {
    const r = twoPackages();
    setup(r);
    assertEquals((await discover(r)).n8n.version, want, name);
  }
});

test("packages of n8n in two versions, and nothing that shows which one runs: the version is open", async () => {
  const open = async (setup: (r: FakeRunner) => void) => {
    const r = twoPackages();
    setup(r);
    const { version } = (await discover(r)).n8n;
    assertEquals(version.state, "open");
    assertStringIncludes(
      JSON.stringify(version),
      "discover could not tell which of these it is: 2.49.9 in /usr/lib/node_modules/n8n, 2.50.16 in " +
        "/usr/local/lib/node_modules/n8n;",
    );
  };
  await open(() => {});
  // A script that is no part of a package, and a unit that names two.
  await open((r) =>
    void r.on("systemctl show n8n.service --property=ExecStart", { stdout: "ExecStart={ path=/opt/n8n ; argv[]=/opt/n8n ; ignore_errors=no }\n" })
      .on("readlink -f /opt/n8n", { stdout: "/opt/n8n\n" })
  );
  await open((r) =>
    void r.on("systemctl show n8n.service --property=ExecStart", { stdout: "ExecStart={ path=/bin/sh ; argv[]=/bin/sh -c /usr/bin/n8n || /usr/local/bin/n8n ; ignore_errors=no }\n" })
      .on("readlink -f /usr/bin/n8n", { stdout: "/usr/lib/node_modules/n8n/bin/n8n\n" })
  );
  // The same version twice is a guess all the same.
  const same = twoPackages();
  same.files.set("/proc/812/root/usr/local/lib/node_modules/n8n/package.json", JSON.stringify({ name: "n8n", version: "2.49.9" }));
  assertEquals((await discover(same)).n8n.version.state, "check");
});

test("a bare n8n in ExecStart= is looked up in the PATH of the process", async () => {
  const PATH = "/nowhere:/opt/tools:/usr/local/bin:/usr/bin";
  const host = (argv: string, vars: Record<string, string> = { PATH }) => {
    const r = twoPackages();
    r.on("systemctl show n8n.service --property=ExecStart", execStart(argv));
    r.files.set("/proc/812/environ", environ(vars));
    for (const p of ["/usr/local/bin/n8n", "/usr/bin/n8n"]) {
      r.files.set(p, "a link");
      r.fileOptions.set(p, { mode: 0o755, owner: "root:root" });
    }
    r.files.set("/usr/local/lib/node_modules/n8n/bin/n8n", "x");
    r.fileOptions.set("/usr/local/lib/node_modules/n8n/bin/n8n", { mode: 0o755 });
    // Neither a folder nor a file that is no program is run.
    r.files.set("/opt/tools/n8n/notes", "x");
    return r;
  };
  const version = async (r: FakeRunner) => (await discover(r)).n8n.version;
  const usrLocal = { state: "found" as const, value: "2.50.16", from: "/usr/local/lib/node_modules/n8n/package.json" };
  for (const argv of [
    "/usr/bin/env n8n start",
    "/usr/bin/env -S N8N_PORT=5678 n8n start",
    "/bin/sh -c exec n8n start",
    "/bin/bash -lc . /opt/nvm.sh && cd /srv/n8n; TZ=UTC n8n start",
    "/bin/bash -o pipefail -c n8n start",
    "/usr/bin/env bash -c n8n",
  ]) assertEquals(await version(host(argv)), usrLocal, argv);

  // Where the word is no command of a shell or env, or another PATH may have been used, nothing is known.
  for (const argv of [
    "/usr/bin/npx n8n start",
    "/bin/sh -c exec npx n8n start",
    "/bin/sh /opt/start.sh n8n",
    "/usr/bin/sudo -u n8n /opt/start.sh",
    "/usr/bin/env -u n8n /opt/start.sh",
    "n8n start",
    "/bin/sh -c /usr/bin/n8n export:workflow --all; n8n start",
  ]) assertEquals((await version(host(argv))).state, "open", argv);
  const env = "/usr/bin/env n8n start";
  assertEquals((await version(host(env, {}))).state, "open", "no PATH");
  assertEquals((await version(host(env, { PATH: `:${PATH}` }))).state, "open", "a relative folder");
  assertEquals((await version(host(env, { PATH: "/nowhere" }))).state, "open", "no hit");
  // A path beside a bare word that leads nowhere does not decide either.
  assertEquals((await version(host("/bin/sh -c /usr/bin/n8n audit; n8n start", { PATH: "/nowhere" }))).state, "open");

  // Root sees a program that n8n's user cannot reach: the shell went on to the next folder.
  const closed = host(env);
  closed.dirs.set("/proc/812", { mode: 0o555, owner: "node:node" });
  assertEquals(await version(closed), usrLocal);
  closed.dirs.set("/usr/local", { mode: 0o700, owner: "root:root" });
  assertEquals((await version(closed)).state, "open");
  closed.dirs.set("/usr/local", { mode: 0o700, owner: "node:node" });
  assertEquals(await version(closed), usrLocal);
});

test("a package that nothing names as the running one is a check, not found", async () => {
  const r = ctlHost();
  r.on("systemctl show n8n.service --property=ExecStart", execStart("/bin/sh /opt/n8n/start.sh"));
  const draft = await discover(r);
  assertEquals(draft.n8n.version, {
    state: "check",
    value: "2.49.9",
    why: "a guess: neither n8n's command line nor its unit names the script that n8n runs (pid 812), and " +
      "this is the n8n in /usr/lib/node_modules/n8n; look which n8n it starts",
  });
});

test("a package folder behind a link keeps the name n8c ctl knows it by", async () => {
  const r = ctlHost();
  r.on("ps -eo pid=,args=", { stdout: lines("    812 node /usr/bin/n8n start") });
  r.on("readlink -f /usr/bin/n8n", { stdout: "/data/node_modules/n8n/bin/n8n\n" });
  r.on("readlink -f /usr/lib/node_modules/n8n", { stdout: "/data/node_modules/n8n\n" });
  r.files.set("/proc/812/root/data/node_modules/n8n/package.json", JSON.stringify({ name: "n8n", version: "2.49.9" }));
  assertEquals((await discover(r)).n8n.version, {
    state: "found",
    value: "2.49.9",
    from: "/usr/lib/node_modules/n8n/package.json",
  });
});

test("n8n sends mail when N8N_SMTP_HOST is set, unless N8N_EMAIL_MODE is empty", async () => {
  const smtp = async (vars: Record<string, string>) => {
    const r = ctlHost();
    r.files.set("/proc/812/environ", environ(vars));
    return (await discover(r)).n8n;
  };
  const host = { N8N_SMTP_HOST: "smtp.example.com" };
  // n8n takes its default, smtp, for a value it does not know too.
  for (const mode of [{}, { N8N_EMAIL_MODE: "SMTP" }, { N8N_EMAIL_MODE: ' "smtp" ' }] as Record<string, string>[]) {
    assertEquals((await smtp({ ...host, ...mode })).smtp?.host, {
      state: "found",
      value: "smtp.example.com",
      from: "N8N_SMTP_HOST in the environment of n8n.service",
    });
  }
  assertEquals((await smtp({ N8N_SMTP_HOST_FILE: "/run/host" })).smtp?.host.state, "open");
  const off = await smtp({ ...host, N8N_EMAIL_MODE: "" });
  assertEquals(off.smtp, null);
  assertStringIncludes(off.smtpNote, "n8n sends no mail over SMTP here (N8N_EMAIL_MODE is empty)");
  const none = await smtp({});
  assertEquals(none.smtp, null);
  assertStringIncludes(none.smtpNote, "n8n sends no mail over SMTP here (N8N_SMTP_HOST is not set)");
});

// --- backup.qdrant: a qdrant that n8c did not install -----------------------------------------------

test("a qdrant that n8c did not install is offered as backup.qdrant, and its own block is a comment", async () => {
  const r = handQdrantHost();
  const draft = await discover(r);
  assertEquals(draft.backup.qdrant, {
    unit: { state: "found", value: "vector-db.service", from: "the systemd unit that runs qdrant (pid 77)" },
    httpPort: { state: "found", value: 6333, from: "the port that answered as qdrant's HTTP API" },
    storagePath: {
      state: "found",
      value: "/srv/vector-db/data",
      from: "storage.storage_path in /etc/vector-db/config.yaml: ./data in the working folder /srv/vector-db",
    },
    snapshotsPath: {
      state: "found",
      value: "/srv/snapshots",
      from: "storage.snapshots_path in /etc/vector-db/config.yaml",
    },
  });
  assertEquals(draft.qdrantNote, "");
  assertEquals(openPaths(draft), []);
  const text = configTemplate(draft, META);
  const cfg = parseConfig(text);
  assertEquals(cfg.qdrant, undefined);
  assertEquals(cfg.backup.qdrant, {
    unit: "vector-db.service",
    httpPort: 6333,
    storagePath: "/srv/vector-db/data",
    snapshotsPath: "/srv/snapshots",
  });
  assertStringIncludes(
    prose(text),
    "qdrant 1.18.1 answers on port 6333. - This qdrant runs as the systemd unit vector-db.service (pid 77), which n8c did not install.",
  );
});

test("with backup.qdrant discover stays read-only, and a qdrant key shows up nowhere", async () => {
  const r = handQdrantHost();
  const draft = await discover(r);
  assert(!configTemplate(draft, META).includes(QDRANT_KEY));
  assert(!JSON.stringify(draft).includes(QDRANT_KEY));
  assertEquals(r.fileOptions.size, 0);
  assert(r.calls.every((c) => ["uname", "ps", "ss", "readlink", "systemctl", "nginx", "df", "stat"].includes(c.cmd)));
  assert(r.calls.every((c) => c.cmd !== "systemctl" || c.args[0] === "show"));
  assert(r.calls.every((c) => c.opts.timeoutMs === 10_000), "a command without a timeout");
  assert(r.fetchLog.every((f) => f.method === "GET"));
});

test("a qdrant that n8c installed is written as before: by the state file, or by its unit's header", async () => {
  const without = (path: string) => {
    const r = ctlHost();
    r.files.delete(path);
    return r;
  };
  const before = configTemplate(await discover(ctlHost()), META);
  assert(!before.includes("backup.qdrant"), before);
  for (const path of [STATE_PATH, "/etc/systemd/system/qdrant.service"]) {
    const draft = await discover(without(path));
    assertEquals(draft.backup.qdrant, null);
    assertEquals(configTemplate(draft, META), before);
  }
  // The unit that 0.11.0 wrote is n8c's as well.
  const old = without(STATE_PATH);
  old.files.set("/etc/systemd/system/qdrant.service", qdrantUnit().replace("by n8c ctl install", "by n8nctl install"));
  assertEquals((await discover(old)).backup.qdrant, null);
  // A qdrant.service of the operator's own is theirs.
  const r = without(STATE_PATH);
  r.files.set("/etc/systemd/system/qdrant.service", "[Service]\nExecStart=/usr/local/bin/qdrant\n");
  assertEquals((await discover(r)).backup.qdrant!.unit.state, "found");
});

test("qdrant's folders: the environment wins over --config-path, that over the files of the working folder", async () => {
  const at = "/proc/77/cwd/config";
  const yaml = (n: string) => `storage:\n  storage_path: /srv/${n}\n`;
  const r = handQdrantHost({ config: "log_level: INFO\n" });
  const storage = async () => {
    const [field] = await handFolders(r);
    return field.state === "found" ? [field.value, field.from] : field;
  };
  for (const n of ["main", "dev", "local", "path", "env"]) r.dirs.set(`/srv/${n}/collections`, {});
  assertEquals(await storage(), [
    "/srv/vector-db/storage",
    "qdrant's default: ./storage in the working folder /srv/vector-db",
  ]);
  r.files.set(`${at}/config.yaml`, yaml("main"));
  assertEquals(await storage(), ["/srv/main", "storage.storage_path in /srv/vector-db/config/config.yaml"]);
  // production.yaml is read only with RUN_MODE=production; without RUN_MODE it is development.yaml.
  r.files.set(`${at}/production.yaml`, yaml("prod"));
  assertEquals((await storage() as string[])[0], "/srv/main");
  r.files.set(`${at}/development.yml`, yaml("dev"));
  assertEquals(await storage(), ["/srv/dev", "storage.storage_path in /srv/vector-db/config/development.yml"]);
  r.files.set(`${at}/local.yaml`, yaml("local"));
  assertEquals((await storage() as string[])[0], "/srv/local");
  r.files.set("/proc/77/root/etc/vector-db/config.yaml", yaml("path"));
  assertEquals((await storage() as string[])[0], "/srv/path");
  r.files.set("/proc/77/environ", environ({ qdrant__storage__STORAGE_PATH: "/srv/env" }));
  assertEquals(await storage(), [
    "/srv/env",
    "qdrant__storage__STORAGE_PATH in the environment of vector-db.service",
  ]);
});

test("qdrant's folders: RUN_MODE names the second file, and an empty one names none", async () => {
  const r = handQdrantHost({ config: null, args: [], env: { RUN_MODE: "production" } });
  r.files.set("/proc/77/cwd/config/production.yaml", "storage: { storage_path: /srv/other }\n");
  assertEquals((await handFolders(r))[0].state, "found");
  assertEquals((await discover(r)).backup.qdrant!.storagePath, {
    state: "found",
    value: "/srv/other",
    from: "storage.storage_path in /srv/vector-db/config/production.yaml",
  });
  r.files.set("/proc/77/environ", environ({ RUN_MODE: "" }));
  r.files.set("/proc/77/cwd/config/development.yaml", "storage: { storage_path: /srv/other }\n");
  assertStringIncludes(JSON.stringify((await handFolders(r))[0]), "qdrant's default: ./storage");
});

test("qdrant's folders: --config-path as qdrant takes it", async () => {
  const yaml = "storage: { storage_path: /srv/other, snapshots_path: /srv/other-snapshots }\n";
  // Joined with =, relative to the working folder, and without the extension.
  for (const args of [["--config-path=my.yaml"], ["--config-path", "my"], ["--config-path", "./my.yaml"]]) {
    const r = handQdrantHost({ config: null, args });
    r.files.set("/proc/77/cwd/my.yaml", yaml);
    r.files.set("/proc/77/cwd/./my.yaml", yaml);
    assertEquals((await handFolders(r)).map((f) => f.state === "found" && f.value), [
      "/srv/other",
      "/srv/other-snapshots",
    ]);
  }
  // qdrant takes a file of another kind for no file, and starts with what is left.
  const r = handQdrantHost({ config: null, args: ["--config-path", "/etc/vector-db/qdrant.conf"] });
  r.files.set("/proc/77/root/etc/vector-db/qdrant.conf", yaml);
  assertEquals((await handFolders(r)).map((f) => f.state === "found" && f.value), [
    "/srv/vector-db/storage",
    "/srv/vector-db/snapshots",
  ]);
});

test("a folder of qdrant that discover cannot establish is an open field that says why", async () => {
  const open = async (r: FakeRunner, storage: string | null, snapshots: string | null) => {
    const fields = await handFolders(r);
    for (const [i, want] of [storage, snapshots].entries()) {
      if (want === null) assertEquals(fields[i].state, "found");
      else {
        assertEquals(fields[i].state, "open", want);
        assertStringIncludes((fields[i] as { why: string }).why, want);
        assertStringIncludes((fields[i] as { why: string }).why, "put the absolute path of that folder here");
      }
    }
    assert(!JSON.stringify(fields).includes(QDRANT_KEY));
  };
  const CONFIG = "/etc/vector-db/config.yaml";
  const config = (text: string) => handQdrantHost({ config: text });
  await open(handQdrantHost({ config: null }), `${CONFIG}, its --config-path, is not there`, "is not there");
  await open(config(`storage: [ ${QDRANT_KEY}\n`), `${CONFIG} is not valid YAML`, "is not valid YAML");
  await open(config("storage:\n"), `storage in ${CONFIG} is not a block`, "is not a block");
  await open(config("- a\n"), `${CONFIG} is not a list of settings`, "is not a list of settings");
  await open(
    config("storage:\n  storage_path: 12\n  snapshots_path: ''\n"),
    `storage.storage_path in ${CONFIG} is not text`,
    `storage.snapshots_path in ${CONFIG} is empty`,
  );
  await open(config("storage.storage_path: /srv/other\n"), "a name with a dot", "a name with a dot");
  const link = handQdrantHost();
  link.kinds.set(`/proc/77/root${CONFIG}`, "symlink");
  await open(link, `${CONFIG} is a symbolic link`, "is a symbolic link");
  const denied = handQdrantHost();
  denied.denied.add(`/proc/77/root${CONFIG}`);
  await open(denied, `${CONFIG} could not be read (PermissionDenied)`, "could not be read");
  // The environment decides, whatever the file is.
  await open(
    handQdrantHost({ config: "storage:\n", env: { QDRANT__STORAGE__STORAGE_PATH: "/srv/other" } }),
    null,
    "is not a block",
  );
  const noEnv = handQdrantHost();
  noEnv.files.delete("/proc/77/environ");
  await open(noEnv, "its environment could not be read", "its environment could not be read");
  const noArgs = handQdrantHost();
  noArgs.files.delete("/proc/77/cmdline");
  await open(noArgs, "its command line could not be read", "its command line could not be read");
  const noCwd = handQdrantHost();
  noCwd.on("readlink /proc/77/cwd", { code: 1 });
  await open(noCwd, "its working folder could not be read", null);
  await open(
    config("storage: { storage_path: /srv/none, snapshots_path: /srv/gone }\n"),
    'found "/srv/none" (storage.storage_path in /etc/vector-db/config.yaml), but it has no folder collections',
    'found "/srv/gone" (storage.snapshots_path in /etc/vector-db/config.yaml), but it is not a folder',
  );
  await open(
    handQdrantHost({ env: { QDRANT__STORAGE__SNAPSHOTS_CONFIG__SNAPSHOTS_STORAGE: "s3" } }),
    null,
    "it keeps its snapshots in S3",
  );
});

test("values of backup.qdrant that the config refuses are open fields with the reason", async () => {
  const r = handQdrantHost({
    config: "storage: { storage_path: ./data, snapshots_path: ./data/snapshots }\n",
  });
  r.dirs.set("/srv/vector-db/data/snapshots", {});
  const [storage, snapshots] = await handFolders(r);
  assertEquals(storage.state, "found");
  assertEquals(snapshots.state, "open");
  assertStringIncludes(
    (snapshots as { why: string }).why,
    'which n8c does not take: must not be in storagePath, which a restore replaces',
  );
  assertEquals(openPaths(await discover(r)), ["backup.qdrant.snapshotsPath"]);

  const spaced = handQdrantHost({ config: "storage: { storage_path: '/srv/my data' }\n" });
  spaced.dirs.set("/srv/my data/collections", {});
  assertStringIncludes(JSON.stringify((await handFolders(spaced))[0]), "which n8c does not take: must be an absolute");

  const escaped = handQdrantHost();
  escaped.files.set("/proc/77/cgroup", "0::/system.slice/vector\\x2ddb.service\n");
  escaped.on(/^systemctl show vector\\x2ddb\.service /, { stdout: handUnit() });
  const draft = await discover(escaped);
  assertEquals(draft.backup.qdrant!.unit.state, "open");
  assertEquals(draft.qdrantNote, "");
});

test("a qdrant that does not answer on 127.0.0.1 leaves backup.qdrant.httpPort open", async () => {
  const r = handQdrantHost();
  r.on("ss -Htlnp", { stdout: lines(listen("192.0.2.5", 6333, 77, "qdrant")) });
  r.responses.clear();
  r.responses.set("http://192.0.2.5:6333/", { status: 200, body: qdrantRoot("1.18.1") });
  const { httpPort } = (await discover(r)).backup.qdrant!;
  assertEquals(httpPort.state, "open");
  assertStringIncludes((httpPort as { why: string }).why, "found 6333 on 192.0.2.5, but n8c asks qdrant on 127.0.0.1");
});

test("a unit that restore would refuse is offered with the reason in a comment", async () => {
  const draft = await discover(handQdrantHost({ unit: { Environment: `K=${QDRANT_KEY}` } }));
  const reason = "`n8c ctl restore` and `rollback` would refuse this qdrant as it is now: vector-db.service " +
    "cannot be restored: it sets Environment=, which may hold a secret and would show on a command line";
  assertStringIncludes(draft.qdrantNote, reason);
  assert(!draft.qdrantNote.includes("`n8c ctl backup` would stop"), draft.qdrantNote);
  const text = configTemplate(draft, META);
  assertStringIncludes(prose(text), reason);
  assert(!text.includes(QDRANT_KEY));
  parseConfig(text);
  // Also when a folder is open, so that only the unit can be looked at.
  const open = await discover(handQdrantHost({ config: null, unit: { DynamicUser: "yes" } }));
  assertStringIncludes(open.qdrantNote, "it has DynamicUser=");
  assert(!open.qdrantNote.includes("is not a folder"), open.qdrantNote);
});

test("a qdrant that needs a key says where it goes, as the backup would stop too", async () => {
  const r = handQdrantHost();
  r.responses.set("http://127.0.0.1:6333/collections", { status: 401, body: "" });
  const note = (await discover(r)).qdrantNote;
  assertStringIncludes(
    note,
    "`n8c ctl backup` would stop at this qdrant as it is now, so there would be no backup of n8n " +
      "either: qdrant (vector-db.service) answers HTTP 401 to GET /collections; its API key goes into " +
      "/etc/n8c/secrets.yaml as qdrantApiKey",
  );
  // The same reason is not told twice.
  assertEquals(note.split("HTTP 401").length, 2);
});

test("when the checks of the unit fail, the comment says that they did", async () => {
  const r = handQdrantHost();
  r.on(/^systemctl show vector-db\.service /, { code: 1, stderr: "no bus" });
  const note = (await discover(r)).qdrantNote;
  assertStringIncludes(note, "discover could not check whether `n8c ctl restore` takes this qdrant (");
  assertStringIncludes(note, "no bus");
  const state = handQdrantHost();
  state.files.set(STATE_PATH, "{");
  const draft = await discover(state);
  assertEquals(draft.backup.qdrant!.unit.state, "found");
  assertStringIncludes(draft.qdrantNote, "is not valid JSON");
});

test("a qdrant outside systemd gets no backup.qdrant, and a comment says why", async () => {
  const left = async (r: FakeRunner, why: string) => {
    const draft = await discover(r);
    assertEquals(draft.backup.qdrant, null);
    const text = configTemplate(draft, META);
    assertStringIncludes(prose(text), `backup.qdrant is left out: ${why}`);
    assertEquals(parseConfig(fillIn(text)).qdrant!.httpPort, 6333);
    assertEquals(parseConfig(fillIn(text)).backup.qdrant, undefined);
  };
  const shell = handQdrantHost();
  shell.files.set("/proc/77/cgroup", "0::/user.slice/user-1000.slice/session-3.scope\n");
  await left(shell, "this qdrant runs as process 77, outside a systemd service");
  // tmux and `systemctl --user` run below the user's own systemd, which n8c does not ask.
  for (const below of ["tmux-spawn-1.scope", "app.slice/vector-db.service"]) {
    shell.files.set("/proc/77/cgroup", `0::/user.slice/user-1000.slice/user@1000.service/${below}\n`);
    await left(shell, "this qdrant runs as process 77, outside a systemd service");
  }
  const hostNetwork = handQdrantHost();
  hostNetwork.files.set("/proc/77/cgroup", "0::/system.slice/docker-3f2a9c.scope\n");
  await left(hostNetwork, "this qdrant runs in a container");
  const published = dockerHost();
  published.files.set("/proc/5100/cgroup", "0::/system.slice/docker-77aa.scope\n");
  await left(published, "this qdrant runs in a container");
  const unseen = bareHost();
  unseen.responses.set("http://127.0.0.1:6333/", { status: 200, body: qdrantRoot("1.18.1") });
  await left(unseen, "discover could not see which process answers on port 6333");
});

test("a qdrant program with a version in its name is found by the port it holds", async () => {
  const r = handQdrantHost();
  r.on("ps -eo pid=,args=", { stdout: lines("     77 /opt/vector-db/qdrant-1.18.1") });
  assertEquals((await discover(r)).backup.qdrant!.unit.state, "found");
  // Also on another port than 6333, which discover asks without a process to go by.
  r.on("ss -Htlnp", { stdout: lines(listen("127.0.0.1", 6433, 77, "qdrant-1.18.1")) });
  r.responses.clear();
  r.responses.set("http://127.0.0.1:6433/", { status: 200, body: qdrantRoot("1.18.1") });
  assertEquals((await discover(r)).backup.qdrant!.httpPort, {
    state: "found",
    value: 6433,
    from: "the port that answered as qdrant's HTTP API",
  });
});

test("a folder that qdrant sees another one under is an open field", async () => {
  // PrivateTmp= and BindPaths= give a unit another folder under the name that the host has.
  for (const other of [{ stdout: "64768:11\n64768:12\n" }, { code: 1 }]) {
    const r = handQdrantHost();
    r.on("stat -L -c %d:%i /srv/snapshots /proc/77/root/srv/snapshots", other);
    const [storage, snapshots] = await handFolders(r);
    assertEquals(storage.state, "found");
    assertStringIncludes(
      (snapshots as { why: string }).why,
      "but its unit gives qdrant another folder under that name",
    );
  }
});

test("a config file that is not read may keep the snapshots in S3, so their folder is open", async () => {
  const r = handQdrantHost({
    env: {
      QDRANT__STORAGE__STORAGE_PATH: "/srv/other",
      QDRANT__STORAGE__SNAPSHOTS_PATH: "/srv/other-snapshots",
    },
  });
  r.kinds.set("/proc/77/root/etc/vector-db/config.yaml", "symlink");
  const [storage, snapshots] = await handFolders(r);
  assertEquals(storage.state, "found");
  assertStringIncludes((snapshots as { why: string }).why, "config.yaml is a symbolic link");
});

test("a check of restore that fails does not hide what backup says", async () => {
  const r = handQdrantHost();
  r.responses.set("http://127.0.0.1:6333/collections", { status: 401, body: "" });
  r.on(/^df -Pk /, { code: 1, stderr: "stale" });
  const note = (await discover(r)).qdrantNote;
  assertStringIncludes(note, "its API key goes into /etc/n8c/secrets.yaml as qdrantApiKey.");
  assertStringIncludes(note, "discover could not check whether `n8c ctl restore` takes this qdrant (");
});

test("without a running qdrant the file says nothing about backup.qdrant", async () => {
  const draft = await discover(bareHost());
  assertEquals([draft.backup.qdrant, draft.qdrantNote], [null, ""]);
  assert(!configTemplate(draft, META).includes("backup.qdrant"));
});

test("the web UI of a qdrant that n8c did not install is noted for a clean host only", async () => {
  const r = handQdrantHost();
  r.responses.set("http://127.0.0.1:6333/dashboard/", { status: 200, body: "<html>" });
  assertStringIncludes(
    prose(configTemplate(await discover(r), META)),
    "to keep one on a clean host, uncomment the webUi block with the qdrant block",
  );
});

test("discover on a host that has the old names sends nobody to the new folders", async () => {
  const r = ctlHost();
  r.files.set("/etc/n8nctl/config.yaml", "x");
  const lines: string[] = [];
  assertEquals(await runDiscover(r, META, (l) => lines.push(l)), 0);
  assertStringIncludes(lines.join("\n").replaceAll(/\n# +/g, " "), "/etc/n8nctl/config.yaml on the host");
  assert(!lines.join("\n").includes("/etc/n8c/"));
});
