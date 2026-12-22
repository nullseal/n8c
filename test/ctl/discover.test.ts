import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes, assertThrows } from "./helpers/assert.ts";
import { discover, n8nRole, openPaths, runDiscover } from "../../src/ctl/commands/discover.ts";
import { ConfigError, FILL_IN, parseConfig } from "../../src/ctl/core/config.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { configTemplate, scalar } from "../../src/ctl/templates/config.ts";
import { nginxVhost } from "../../src/ctl/templates/nginx.ts";
import { NotADirectoryError } from "../../src/ctl/core/errors.ts";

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
function n8nctlHost(): FakeRunner {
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
  r.responses.set("http://127.0.0.1:6333/", { status: 200, body: qdrantRoot("1.18.1") });
  return r;
}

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
  assertEquals(n8nRole("/usr/local/bin/n8nctl status"), null);
  assertEquals(n8nRole("node /usr/lib/node_modules/@nullseal/n8c/dist/cli.js ctl status"), null);
  assertEquals(n8nRole("tail -f /var/log/n8n"), null);
  assertEquals(
    n8nRole("node /usr/lib/node_modules/n8n/node_modules/@n8n/task-runner/dist/start.js"),
    null,
  );
});

test("on a host n8c installed, discover finds every value of its config", async () => {
  const r = n8nctlHost();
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
    backup: { directory: "/var/backups/n8n", keep: 7, schedule: "*-*-* 02:30:00" },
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
    state: "found",
    value: "1.123.4",
    from: "/home/n8n/.nvm/versions/node/v24.11.0/lib/node_modules/n8n/package.json",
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
    "# - n8n 1.123.4 runs as the systemd unit pm2-n8n.service (pid 4242).",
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
  const r = n8nctlHost();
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
  assertEquals(cfg.qdrant.sha256, SUM_X86_64);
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
  const r = n8nctlHost();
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
  const r = n8nctlHost();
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
  const r = n8nctlHost();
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
  const r = n8nctlHost();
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
  for (const r of [n8nctlHost(), foreignHost(), dockerHost(), bareHost()]) {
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
  assertEquals(draft.n8n.version.state, "found");
  assertNoSecret(text);
  assertEquals(draft.postgres.user.state, "open");

  const out: string[] = [];
  const stuck = n8nctlHost();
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
      "n8n's environment does not set N8N_EMAIL_MODE to smtp, and discover did not read n8n's " +
        ".env, so the smtp block is left out; add the block of the example config if n8n sends " +
        "mail over SMTP.",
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
  const r = n8nctlHost();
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
  const r = n8nctlHost();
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
});

test("runDiscover prints the template, or writes it once with a summary", async () => {
  const printed: string[] = [];
  assertEquals(await runDiscover(n8nctlHost(), META, (l) => printed.push(l)), 0);
  assertEquals(printed.length, 1);
  assert(
    printed[0].startsWith("# n8c ctl config, written by `n8c ctl discover` 0.5.0 on 2026-12-21"),
  );
  parseConfig(printed[0]);

  const r = foreignHost();
  const out: string[] = [];
  assertEquals(
    await runDiscover(r, { ...META, output: "/root/n8nctl.yaml" }, (l) => out.push(l)),
    0,
  );
  assertEquals(out, [
    "wrote /root/n8nctl.yaml: 3 values to fill in: n8n.smtp.sender, n8n.smtp.ssl, postgres.user",
    'next: fill in every "FILL IN" value and look at every "check" comment in the file',
  ]);
  assertEquals(r.fileOptions.get("/root/n8nctl.yaml"), { mode: 0o644 });
  assertNoSecret(r.files.get("/root/n8nctl.yaml")!);

  const again: string[] = [];
  assertEquals(
    await runDiscover(r, { ...META, output: "/root/n8nctl.yaml" }, (l) => again.push(l)),
    1,
  );
  assertEquals(again, [
    "discover: /root/n8nctl.yaml exists; discover never overwrites a file: remove it or pick " +
    "another path",
  ]);
});

test("runDiscover's final step refuses a path that appeared, or a dangling link", async () => {
  const r = foreignHost();
  r.kinds.set("/root/n8nctl.yaml", "symlink");
  const out: string[] = [];
  assertEquals(
    await runDiscover(r, { ...META, output: "/root/n8nctl.yaml" }, (l) => out.push(l)),
    1,
  );
  assertEquals(out, [
    "discover: /root/n8nctl.yaml exists; discover never overwrites a file: remove it or pick " +
    "another path",
  ]);
  assertEquals(r.files.has("/root/n8nctl.yaml"), false);
});

test("runDiscover refuses to run without root and reads nothing", async () => {
  const r = n8nctlHost();
  r.on("id -u", { stdout: "1000\n" });
  const out: string[] = [];
  assertEquals(await runDiscover(r, META, (l) => out.push(l)), 1);
  assertStringIncludes(out[0], "discover must run as root (use sudo)");
  assertEquals(r.calls.map((c) => c.line), ["id -u"]);
});
