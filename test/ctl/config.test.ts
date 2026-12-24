import { test } from "node:test";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "./helpers/assert.ts";
import {
  ConfigError,
  FILL_IN,
  isIPAddress,
  loadConfig,
  parseConfig,
  valueProblem,
} from "../../src/ctl/core/config.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import {
  byHandConfig,
  EXAMPLE_YAML,
  exampleConfig,
  exampleYamlWith,
  HAND_QDRANT,
  handQdrantConfig,
  noNginxConfig,
  noQdrantConfig,
} from "./helpers/helpers.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";
import { n8nEnv } from "../../src/ctl/templates/n8n.ts";

function problems(text: string): string[] {
  return assertThrows(() => parseConfig(text), ConfigError).problems;
}

test("the example config is valid", () => {
  const cfg = exampleConfig();
  assertEquals(cfg.n8n.version, "2.49.9");
  assertEquals(cfg.qdrant.httpPort, 6333);
  assertEquals(cfg.system.swapSize, "4G");
  assertEquals(cfg.backup.keep, 7);
});

test("backup.keep and backup.schedule are optional and get no default; the folder is required", () => {
  // The example config as it ships: both are commented out.
  assertEquals(byHandConfig().backup, { directory: "/var/backups/n8n" });
  const p = problems(exampleYamlWith((raw) => {
    delete raw.backup.directory;
  }));
  assertEquals(p.length, 1);
  assert(p[0].startsWith("backup.directory:"), p[0]);
});

test("defaults are filled in", () => {
  const text = EXAMPLE_YAML.replace("  port: 5678\n", "").replace("  httpPort: 6333\n", "");
  const cfg = parseConfig(text);
  assertEquals(cfg.n8n.port, 5678);
  assertEquals(cfg.qdrant!.httpPort, 6333);
});

test("smtp is optional and swapSize may be 0", () => {
  const text = EXAMPLE_YAML
    .replace(/ {2}smtp:[\s\S]*?ssl: false\n/, "")
    .replace("swapSize: 4G", "swapSize: 0");
  const cfg = parseConfig(text);
  assertEquals(cfg.n8n.smtp, undefined);
  assertEquals(cfg.system.swapSize, 0);
});

test("latest is rejected and the message names the key", () => {
  const p = problems(EXAMPLE_YAML.replace("version: 2.49.9", "version: latest"));
  assertEquals(p, ["n8n.version: must be an exact version like 2.49.9"]);
});

test("an unknown key is rejected and named", () => {
  const p = problems(EXAMPLE_YAML.replace("  keep: 7", "  keep: 7\n  keeep: 9"));
  assertEquals(p.length, 1);
  assert(p[0].startsWith("backup:"));
  assert(p[0].includes("keeep"));
});

test("a missing section is reported", () => {
  const p = problems("n8n:\n  version: 2.49.9\n");
  assert(p.some((line) => line.startsWith("postgres:")));
});

test("a YAML syntax error never repeats the file content", () => {
  const p = problems("n8n: [unclosed\nsmtpPassword: hunter2\n");
  assertEquals(p.length, 1);
  assert(p[0].startsWith("not valid YAML"));
  assert(!p.join(" ").includes("hunter2"));
});

test("loadConfig reads through the runner and reports a missing file", async () => {
  const r = new FakeRunner();
  r.files.set("/etc/n8nctl/config.yaml", EXAMPLE_YAML);
  assertEquals((await loadConfig(r, "/etc/n8nctl/config.yaml")).postgres.database, "n8n");
  const err = await assertRejects(() => loadConfig(r, "/nope.yaml"), ConfigError);
  assertEquals(err.problems, ["config file not found: /nope.yaml"]);
});

test("zero sizes are rejected", () => {
  for (
    const [from, to, key] of [
      ["memoryMax: 2500M", "memoryMax: 0M", "n8n.memoryMax"],
      ["memoryHigh: 2G", "memoryHigh: 0G", "n8n.memoryHigh"],
      ["memoryHigh: 2G", "memoryHigh: 02G", "n8n.memoryHigh"],
      ["swapSize: 4G", "swapSize: 0G", "system.swapSize"],
      ["clientMaxBodySize: 16m", "clientMaxBodySize: 0m", "nginx.clientMaxBodySize"],
    ]
  ) {
    const p = problems(EXAMPLE_YAML.replace(from, to));
    assertEquals(p.length, 1, to);
    assert(p[0].startsWith(`${key}:`), p[0]);
  }
});

test("smtp values and the schedule cannot carry a newline; messages hide the value", () => {
  const cases: [string, string, string][] = [
    ["host: smtp.example.com", 'host: "smtp.example.com\\nN8N_X=leakvalue"', "n8n.smtp.host"],
    ["host: smtp.example.com", 'host: "smtp example leakvalue"', "n8n.smtp.host"],
    ["user: mailer@example.com", 'user: "a\\tleakvalue"', "n8n.smtp.user"],
    ["sender: n8n@example.com", 'sender: "a\\rleakvalue"', "n8n.smtp.sender"],
    [
      'schedule: "*-*-* 02:30:00"',
      'schedule: "daily\\nExecStart=/bin/leakvalue"',
      "backup.schedule",
    ],
  ];
  for (const [from, to, key] of cases) {
    const p = problems(EXAMPLE_YAML.replace(from, to));
    assertEquals(p.length, 1, to);
    assert(p[0].startsWith(`${key}:`), p[0]);
    assert(!p[0].includes("leakvalue"), p[0]);
  }
  assertEquals(
    parseConfig(EXAMPLE_YAML.replace('schedule: "*-*-* 02:30:00"', 'schedule: "Mon *-*-* 02:30"'))
      .backup.schedule,
    "Mon *-*-* 02:30",
  );
});

test("loadConfig reports an unreadable file as a config error", async () => {
  const r = new FakeRunner();
  r.readFile = () => Promise.reject(new PermissionDeniedError("permission denied"));
  const err = await assertRejects(() => loadConfig(r, "/etc/n8nctl/config.yaml"), ConfigError);
  assertEquals(err.problems, ["config file not readable: /etc/n8nctl/config.yaml"]);
});

test("paths and the domain only allow characters that are safe in nginx", () => {
  const cases: [string, string, string, string][] = [
    [
      "certificate: /etc/ssl/certs/example.cert",
      "certificate: /x;}{",
      "nginx.certificate",
      "/x;}{",
    ],
    [
      "certificateKey: /etc/ssl/private/example.key",
      'certificateKey: "/etc/ssl/my key"',
      "nginx.certificateKey",
      "my key",
    ],
    [
      "directory: /var/backups/n8n",
      "directory: /var/backups/n8n;rm",
      "backup.directory",
      "n8n;rm",
    ],
    ["domain: n8n.example.com", "domain: ..-", "n8n.domain", "..-"],
    ["domain: n8n.example.com", "domain: -a.example.com", "n8n.domain", "-a.example"],
    ["domain: n8n.example.com", "domain: localhost", "n8n.domain", "localhost"],
  ];
  for (const [from, to, key, bad] of cases) {
    const p = problems(EXAMPLE_YAML.replace(from, to));
    assertEquals(p.length, 1, to);
    assert(p[0].startsWith(`${key}:`), p[0]);
    assert(!p[0].includes(bad), p[0]);
  }
  const ok = parseConfig(
    EXAMPLE_YAML.replace("domain: n8n.example.com", "domain: n8n.example.org")
      .replace(
        "certificate: /etc/ssl/certs/example.cert",
        "certificate: /etc/ssl/certs/example.org.cert",
      ),
  );
  assertEquals(ok.n8n.domain, "n8n.example.org");
  assertEquals(ok.nginx!.certificate, "/etc/ssl/certs/example.org.cert");
});

test("the domain refuses an IP address, so install and status refuse domain 0.0.0.0", () => {
  for (const address of ["0.0.0.0", "172.31.0.5", "127.1", "999.1.1.1"]) {
    assertEquals(
      problems(EXAMPLE_YAML.replace("domain: n8n.example.com", `domain: "${address}"`)),
      ["n8n.domain: must be a host name, not an IP address"],
      address,
    );
  }
  assertEquals(valueProblem(["n8n", "domain"], "[::1]"), "must be a host name");
  assertEquals(valueProblem(["n8n", "domain"], "n8n.172-31-0-5.example.org"), null);
  assertEquals(valueProblem(["n8n", "domain"], "1.example.org"), null);
});

test("isIPAddress tells IPv4 and IPv6 literals from host names", () => {
  for (const a of ["0.0.0.0", "172.31.0.5", "127.1", "::", "[::]", "::1", "[2001:db8::5]"]) {
    assert(isIPAddress(a), a);
  }
  for (const h of ["n8n.example.org", "localhost", "", "1.example.org", "n8n.example.org:5678"]) {
    assert(!isIPAddress(h), h);
  }
});

test("postgres user and database refuse system and pg_hba keyword names", () => {
  const reserved = [
    "postgres",
    "template0",
    "template1",
    "pg_monitor",
    "pg_x",
    "all",
    "replication",
    "sameuser",
    "samerole",
    "samegroup",
  ];
  for (const key of ["user", "database"] as const) {
    const from = key === "user" ? "user: n8n_user" : "database: n8n";
    for (const name of reserved) {
      const p = problems(EXAMPLE_YAML.replace(from, `${key}: ${name}`));
      assertEquals(p.length, 1, `${key}: ${name}`);
      assert(p[0].startsWith(`postgres.${key}:`), p[0]);
      assert(p[0].includes("reserved"), p[0]);
    }
  }
  const ok = parseConfig(EXAMPLE_YAML.replace("database: n8n", "database: n8n_pg"));
  assertEquals(ok.postgres.database, "n8n_pg");
});

test("backup.directory must be a dedicated folder, not a system one", () => {
  const bad = [
    "/",
    "/var",
    "/var/backups",
    "/home",
    "/root",
    "/tmp",
    "/etc/n8n-backups",
    "/usr/local/backups",
    "/var/backups/",
    "/var/backups/../..",
    "/var/backups/./n8n",
    "/var//backups",
    "/boot/n8n",
    "/proc/n8n",
    "/sys/x",
    "/dev/x",
    "/run/x",
    "/bin/x",
    "/sbin/x",
    "/lib/x",
    "/var/lib",
    "/var/log",
    "/home/ubuntu",
    "/var/lib/n8n",
    "/var/lib/postgresql",
    "/var/lib/qdrant",
    "/var/lib/n8nctl",
    "/var/log/n8nctl",
  ];
  for (const dir of bad) {
    const p = problems(EXAMPLE_YAML.replace("directory: /var/backups/n8n", `directory: "${dir}"`));
    assertEquals(p.length, 1, dir);
    assert(p[0].startsWith("backup.directory:"), p[0]);
  }
  for (
    const dir of ["/var/backups/n8n", "/srv/backups", "/data/n8n/backups", "/home/n8n-backups/x"]
  ) {
    assertEquals(
      parseConfig(EXAMPLE_YAML.replace("directory: /var/backups/n8n", `directory: ${dir}`))
        .backup.directory,
      dir,
    );
  }
});

test("the example config carries the real qdrant digest for x86_64 and names aarch64's", () => {
  // sha256 of qdrant-x86_64-unknown-linux-musl.tar.gz and -aarch64-unknown-linux-musl, v1.18.1.
  assertEquals(exampleConfig().qdrant.version, "1.18.1");
  assertEquals(
    exampleConfig().qdrant.sha256,
    "4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67",
  );
  assert(EXAMPLE_YAML.includes("4220475986fafa389059360955f7998c8e95dfee4ceb13fb820938352d1979be"));
});

test("n8n.listenAddress defaults to 127.0.0.1 and takes a literal IPv4 address", () => {
  assertEquals(exampleConfig().n8n.listenAddress, "127.0.0.1");
  const without = parseConfig(exampleYamlWith((raw) => delete raw.n8n.listenAddress));
  assertEquals(without.n8n.listenAddress, "127.0.0.1");
  for (const a of ["10.0.0.20", "172.31.0.10", "192.168.255.254", "0.0.0.0", "255.255.255.255"]) {
    assertEquals(noNginxConfig(a).n8n.listenAddress, a);
  }
});

test("n8n.listenAddress refuses anything but a literal IPv4 address, without echoing it", () => {
  const bad: unknown[] = [
    "localhost",
    "n8n.example.com",
    "::1",
    "[::1]",
    "::",
    "fd00::20",
    "10.0.0.0/24",
    "10.0.0.20:5678",
    " 10.0.0.20",
    "10.0.0.20 ",
    "10.0.0. 20",
    "10.0.0.20\n",
    "256.0.0.1",
    "10.0.0.300",
    "10.0.0",
    "10.0.0.1.2",
    "010.0.0.1",
    "10.0.0.-1",
    "0x0a.0.0.1",
    "",
    10,
    "*",
  ];
  for (const value of bad) {
    const p = problems(exampleYamlWith((raw) => {
      delete raw.nginx;
      raw.n8n.listenAddress = value;
    }));
    assertEquals(p.length, 1, String(value));
    assert(p[0].startsWith("n8n.listenAddress: "), p[0]);
    if (typeof value === "string" && value.trim().length > 2) {
      assert(!p[0].includes(value.trim()), p[0]);
    }
  }
});

test("the nginx block is optional", () => {
  const cfg = noNginxConfig();
  assertEquals(cfg.nginx, undefined);
  assertEquals(cfg.n8n.listenAddress, "10.0.0.20");
  // Without nginx, the default listen address is fine too.
  const plain = parseConfig(exampleYamlWith((raw) => delete raw.nginx));
  assertEquals(plain.nginx, undefined);
  assertEquals(plain.n8n.listenAddress, "127.0.0.1");
  // A present block still needs its certificate keys.
  const p = problems(exampleYamlWith((raw) => delete raw.nginx.certificate));
  assertEquals(p.length, 1);
  assert(p[0].startsWith("nginx.certificate:"), p[0]);
});

test("nginx on this host needs n8n on 127.0.0.1: another listenAddress is refused", () => {
  for (const a of ["10.0.0.20", "0.0.0.0"]) {
    const p = problems(exampleYamlWith((raw) => raw.n8n.listenAddress = a));
    assertEquals(p, [
      "n8n.listenAddress: must be 127.0.0.1 when the nginx block is set (the nginx on this " +
      "host proxies to n8n on 127.0.0.1); remove the nginx block when an nginx on another " +
      "host proxies to n8n",
    ]);
  }
  const ok = parseConfig(exampleYamlWith((raw) => raw.n8n.listenAddress = "127.0.0.1"));
  assertEquals(ok.nginx?.clientMaxBodySize, "16m");
});

const WEB_UI_SUM = "b2a898ce3a4b59e8e074415369e3c37fa8b245d43bb0757154909bdc150bd839";

test("qdrant.webUi is optional: without it the config parses as in 0.2.1", () => {
  assertEquals(exampleConfig().qdrant.webUi, undefined);
  assertEquals(Object.keys(exampleConfig().qdrant).sort(), [
    "grpcPort",
    "httpPort",
    "sha256",
    "version",
  ]);
});

test("qdrant.webUi takes an exact version and a sha256", () => {
  const cfg = parseConfig(exampleYamlWith((raw) => {
    raw.qdrant.webUi = { version: "0.2.12", sha256: WEB_UI_SUM };
  }));
  assertEquals(cfg.qdrant!.webUi, { version: "0.2.12", sha256: WEB_UI_SUM });
});

test("qdrant.webUi refuses loose versions, bad digests, missing and unknown keys", () => {
  const with_ = (webUi: unknown) =>
    problems(exampleYamlWith((raw) => {
      raw.qdrant.webUi = webUi;
    }));
  assertEquals(with_({ version: "latest", sha256: WEB_UI_SUM }), [
    "qdrant.webUi.version: must be an exact version like 2.49.9",
  ]);
  assertEquals(with_({ version: "v0.2.12", sha256: WEB_UI_SUM }), [
    "qdrant.webUi.version: must be an exact version like 2.49.9",
  ]);
  assertEquals(with_({ version: "0.2.12", sha256: WEB_UI_SUM.toUpperCase() }), [
    "qdrant.webUi.sha256: must be 64 hex characters",
  ]);
  assertEquals(with_({ version: "0.2.12" }).map((p) => p.split(":")[0]), ["qdrant.webUi.sha256"]);
  const unknown = with_({ version: "0.2.12", sha256: WEB_UI_SUM, path: "/opt/ui" });
  assertEquals(unknown.length, 1);
  assert(unknown[0].startsWith("qdrant.webUi:") && unknown[0].includes("path"));
  assertEquals(with_(true).map((p) => p.split(":")[0]), ["qdrant.webUi"]);
});

test("the example config carries the web ui block commented out, with the real digest", () => {
  assertStringIncludes(EXAMPLE_YAML, "  # webUi:\n");
  assertStringIncludes(EXAMPLE_YAML, "  #   version: 0.2.12\n");
  assertStringIncludes(EXAMPLE_YAML, `  #   sha256: ${WEB_UI_SUM}\n`);
  const uncommented = EXAMPLE_YAML.replace("  # webUi:\n", "  webUi:\n")
    .replace("  #   version: 0.2.12\n", "    version: 0.2.12\n")
    .replace(`  #   sha256: ${WEB_UI_SUM}\n`, `    sha256: ${WEB_UI_SUM}\n`);
  assertEquals(parseConfig(uncommented).qdrant!.webUi, { version: "0.2.12", sha256: WEB_UI_SUM });
});

test("a FILL IN value is named as still open, whatever the key's type", () => {
  const text = exampleYamlWith((raw) => {
    raw.n8n.domain = FILL_IN;
    raw.qdrant.httpPort = FILL_IN;
    raw.nginx.certificate = FILL_IN;
  });
  assertEquals(problems(text), [
    "n8n.domain: still FILL IN; put the value in (the comment above it says what)",
    "qdrant.httpPort: still FILL IN; put the value in (the comment above it says what)",
    "nginx.certificate: still FILL IN; put the value in (the comment above it says what)",
  ]);
});

test("valueProblem checks one value against the schema at its path", () => {
  assertEquals(valueProblem(["n8n", "domain"], "n8n.example.com"), null);
  assertEquals(valueProblem(["n8n", "domain"], "localhost"), "must be a host name");
  assertEquals(valueProblem(["n8n", "port"], 5678), null);
  assertEquals(valueProblem(["n8n", "port"], 70000) !== null, true);
  assertEquals(
    valueProblem(["n8n", "listenAddress"], "::"),
    valueProblem(["n8n", "listenAddress"], "x"),
  );
  assertEquals(valueProblem(["n8n", "smtp", "sender"], "n8n@example.com"), null);
  assertEquals(
    valueProblem(["n8n", "smtp", "sender"], "n8n <n8n@example.com>"),
    "must have no spaces or control characters",
  );
  assertStringIncludes(
    valueProblem(["postgres", "user"], "postgres") ?? "",
    "is reserved by Postgres",
  );
  assertEquals(valueProblem(["nginx", "clientMaxBodySize"], "50m"), null);
  assertEquals(valueProblem(["system", "swapSize"], 0), null);
  assertEquals(valueProblem(["system", "swapSize"], "4G"), null);
  assertEquals(valueProblem(["backup", "directory"], "/var/backups/n8n"), null);
  assertEquals(valueProblem(["backup", "directory"], "/var/backups") !== null, true);
  assertThrows(() => valueProblem(["n8n", "nope"], 1), Error, "no config key n8n.nope");
});

test("a merge key merges the anchored map, as n8nctl read it; the block's own keys win", () => {
  const sum = "4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67";
  const written = EXAMPLE_YAML.replace("  # webUi:\n", "  webUi:\n")
    .replace("  #   version: 0.2.12\n", "    version: 0.2.12\n")
    .replace(`  #   sha256: ${WEB_UI_SUM}\n`, `    sha256: ${WEB_UI_SUM}\n`);
  const merged = written
    .replace(
      "  memoryHigh: 2G # systemd MemoryHigh for the n8n service\n" +
        "  memoryMax: 2500M # systemd MemoryMax for the n8n service\n",
      "  <<: [{ memoryHigh: 2G }, { memoryHigh: 1G, memoryMax: 2500M }]\n",
    )
    .replace(
      /^qdrant:\n[\s\S]*?\n\n/m,
      [
        "qdrant:",
        "  <<: &release",
        "    version: 1.18.1",
        `    sha256: ${sum}`,
        "  httpPort: 6333",
        "  grpcPort: 6334",
        "  webUi:",
        "    <<: *release",
        "    version: 0.2.12",
        `    sha256: ${WEB_UI_SUM}`,
        "",
        "",
      ].join("\n"),
    );
  assert(!merged.includes("memoryHigh: 2G #") && merged.includes("<<: *release"), merged);
  const cfg = parseConfig(merged);
  assertEquals(cfg, parseConfig(written));
  assertEquals(cfg.n8n.memoryHigh, "2G");
  assertEquals(cfg.qdrant!.webUi, { version: "0.2.12", sha256: WEB_UI_SUM });

  // A quoted "<<" is a plain key, which the schema refuses; nothing merges.
  assertEquals(problems(merged.replace("  <<: [{", "  '<<': [{")), [
    "n8n.memoryHigh: Required",
    "n8n.memoryMax: Required",
    "n8n: Unrecognized key(s) in object: '<<'",
  ]);
});

test("a merge of something else than a map, or an alias of no anchor, is not valid YAML", () => {
  assertEquals(problems(EXAMPLE_YAML.replace("  port: 5678\n", "  <<: leakvalue\n")), [
    "not valid YAML",
  ]);
  assertEquals(problems(EXAMPLE_YAML.replace("port: 5678", "port: *leakvalue")), [
    "not valid YAML",
  ]);
});

test("a file that is not a mapping is refused at (root)", () => {
  assertEquals(problems(""), ["(root): Expected object, received null"]);
  assertEquals(problems("- n8n\n"), ["(root): Expected object, received array"]);
});

test("isIPAddress is false for what a URL refuses as an address", () => {
  for (const h of [":::", "[1:2]", "999999999999", "1..2"]) assert(!isIPAddress(h), h);
});

test("valueProblem refuses a path that goes on past a value", () => {
  assertThrows(
    () => valueProblem(["n8n", "version", "major"], 2),
    Error,
    "no config key n8n.version.major",
  );
});

test("an alias of an anchor around it is a config error, not a crash", () => {
  assertEquals(problems(EXAMPLE_YAML.replace("n8n:\n", "n8n: &self\n").replace(
    "  port: 5678",
    "  again: *self\n  port: 5678",
  )), ["n8n: Unrecognized key(s) in object: 'again'"]);
  // The smtp block is the n8n block itself: its keys are checked once, as smtp's.
  const smtpIsN8n = problems(
    EXAMPLE_YAML.replace("n8n:\n", "n8n: &self\n").replace(/  smtp:.*\n(    .*\n)+/, "  smtp: *self\n"),
  );
  assertEquals(smtpIsN8n.includes("n8n.smtp.host: Required"), true, smtpIsN8n.join("\n"));
  // A FILL IN beside the cycle is still found and named.
  assertEquals(problems(
    EXAMPLE_YAML.replace("n8n:\n", "n8n: &self\n").replace("  port: 5678", "  again: *self\n  port: 5678")
      .replace("domain: n8n.example.com", 'domain: "FILL IN"'),
  ), ["n8n.domain: still FILL IN; put the value in (the comment above it says what)"]);
});

/** The problems of the example config with `n8n.env` set to the YAML mapping `lines`. */
function envProblems(...entries: string[]): string[] {
  return problems(withEnv(...entries));
}

function withEnv(...entries: string[]): string {
  return EXAMPLE_YAML.replace(
    "\n  port: 5678\n",
    `\n  port: 5678\n  env:\n${entries.map((e) => `    ${e}\n`).join("")}`,
  );
}

test("n8n.env takes names with string values, and a config without it has none", () => {
  assertEquals(exampleConfig().n8n.env, undefined);
  const cfg = parseConfig(withEnv(
    "GENERIC_TIMEZONE: Europe/Berlin",
    'EXECUTIONS_DATA_PRUNE: "true"',
    "_x1: ''",
    `N8N_BANNER: "two\\nlines\\t\\x01 \\"quoted\\" $HOME"`,
  ));
  assertEquals(cfg.n8n.env, {
    GENERIC_TIMEZONE: "Europe/Berlin",
    EXECUTIONS_DATA_PRUNE: "true",
    _x1: "",
    N8N_BANNER: 'two\nlines\t\u0001 "quoted" $HOME',
  });
});

test("n8n.env that is not a mapping is refused", () => {
  const p = problems(EXAMPLE_YAML.replace("\n  port: 5678\n", "\n  env: [A, B]\n"));
  assertEquals(p, ["n8n.env: must be a mapping of NAME: 'value' lines"]);
});

test("n8n.env: a name is letters, digits and _, not starting with a digit", () => {
  assertEquals(envProblems("1X: a", "A-B: b", "A.B: c"), [
    "n8n.env.1X: is not a setting name: letters, digits and _, not starting with a digit",
    "n8n.env.A-B: is not a setting name: letters, digits and _, not starting with a digit",
    "n8n.env.A.B: is not a setting name: letters, digits and _, not starting with a digit",
  ]);
});

test("n8n.env: a number or boolean is refused, to be put in quotes", () => {
  const why = "must be a string; put it in quotes (YAML would otherwise change how it is written)";
  assertEquals(envProblems("A: 1.50", "B: true", "C:"), [
    `n8n.env.A: ${why}`,
    `n8n.env.B: ${why}`,
    `n8n.env.C: ${why}`,
  ]);
});

test("n8n.env: a name the env file template writes itself is refused and says what sets it", () => {
  assertEquals(
    envProblems(
      'N8N_PORT: "5678"',
      "NODE_ENV: development",
      "WEBHOOK_URL: https://n8n.example.com/",
      "N8N_WEBHOOK_URL: https://n8n.example.com/",
      "N8N_SMTP_PASS: x",
      "N8N_HOST_FILE: /etc/host",
    ),
    [
      "n8n.env.N8N_PORT: n8c ctl writes N8N_PORT itself; set n8n.port",
      "n8n.env.NODE_ENV: n8c ctl writes NODE_ENV itself; remove it",
      "n8n.env.WEBHOOK_URL: n8c ctl writes WEBHOOK_URL itself; set n8n.domain",
      "n8n.env.N8N_WEBHOOK_URL: n8c ctl writes N8N_WEBHOOK_URL itself; set n8n.domain",
      "n8n.env.N8N_SMTP_PASS: n8c ctl writes N8N_SMTP_PASS itself; set smtpPassword in " +
      "/etc/n8nctl/secrets.yaml",
      "n8n.env.N8N_HOST_FILE: n8c ctl writes N8N_HOST itself, and N8N_HOST_FILE would set it a " +
      "second time; set n8n.domain",
    ],
  );
});

test("n8n.env: every name the template can write is refused", () => {
  const probe = { dbPassword: "-", encryptionKey: "-", smtpPassword: "-" };
  const names = new Set<string>();
  for (const version of ["2.29.9", "2.49.9"]) {
    const cfg = exampleConfig();
    cfg.n8n.version = version;
    for (const m of n8nEnv(cfg, probe).matchAll(/^([A-Za-z0-9_]+)=/gm)) names.add(m[1]);
  }
  assert(names.size > 20);
  for (const name of names) {
    const p = envProblems(`${name}: x`);
    assertStringIncludes(p[0], `n8c ctl writes ${name} itself`);
  }
});

test("n8n.env: a name that looks like a secret goes into secrets.yaml, and no value shows", () => {
  const names = [
    "A_PASSWORD",
    "A_PASS",
    "A_PASSPHRASE",
    "A_SECRET_B",
    "a_token",
    "Key",
    "CREDENTIALS_OVERWRITE_DATA",
    // Written as one word with what it belongs to.
    "PGPASSWORD",
    "DB_PASSWD",
    "A_PWD",
    "X_APIKEY",
    "A_AUTHTOKEN",
    "CLIENTSECRET_B",
    // Plurals.
    "OPENAI_API_KEYS",
    "A_TOKENS",
    "A_SECRETS",
    "A_PASSWORDS",
    "TOKENS_PER_MINUTE",
    // A part that ends with KEY or PASS.
    "AWS_SECRETKEY",
    "PRIVATEKEY",
    "SMTPPASS",
    "MONKEY",
    "GOOGLE_CREDENTIAL",
    "N8N_LICENSE_CERT",
    "N8N_OTEL_EXPORTER_OTLP_HEADERS",
    "OTEL_EXPORTER_OTLP_HEADERS",
  ];
  const p = envProblems(...names.map((n) => `${n}: MARKER-value`));
  assertEquals(
    p,
    names.map((n) =>
      `n8n.env.${n}: looks like a secret, and the config holds none; put it in ` +
      "/etc/n8nctl/secrets.yaml under n8nEnv"
    ),
  );
  // A part, not a piece of a word.
  // A part or its end, not any piece of a word.
  parseConfig(withEnv(
    "KEYCLOAK_URL: a",
    "N8N_PASSTHROUGH: b",
    "N8N_FORWARD_AUTH_HEADER: c",
    "N8N_CERTIFIED: d",
  ));
});

/** The names that n8c ctl cannot run n8n with, and what the refusal says of each. */
const UNSUPPORTED_NAMES: [string, string][] = [
  [
    "N8N_ENDPOINT_HEALTH",
    "would rename /healthz, where n8c ctl asks n8n whether it is ready; remove it",
  ],
  [
    "N8N_CONFIG_FILES",
    "would have n8n read settings from files that n8c ctl does not read; remove it, and set " +
    "what those files hold here",
  ],
  ...["N8N_SSL_KEY", "N8N_SSL_CERT"].map((n): [string, string] => [
    n,
    "would have n8n serve TLS itself, and n8c ctl and its proxy speak plain http to n8n; " +
    "remove it, and let the proxy end TLS",
  ]),
];

test("n8n.env: a setting n8c ctl cannot run n8n with is refused by its name", () => {
  for (const [name, why] of UNSUPPORTED_NAMES) {
    for (const n of [name, `${name}_FILE`]) {
      // Also a name that looks like a secret: secrets.yaml would refuse it just the same.
      assertEquals(envProblems(`${n}: MARKER`), [`n8n.env.${n}: ${why}`]);
    }
  }
  for (const n of ["EXECUTIONS_MODE_FILE", "N8N_PATH_FILE"]) {
    assertEquals(envProblems(`${n}: MARKER`), [
      `n8n.env.${n}: would have n8n read ${n.slice(0, -5)} from a file, which n8c ctl does not ` +
      "check; remove it",
    ]);
  }
});

test("n8n.env: queue mode and a path prefix are refused, read as n8n reads a value", () => {
  for (const value of ["queue", " queue ", "'queue'", '"queue"']) {
    assertEquals(envProblems(`EXECUTIONS_MODE: ${JSON.stringify(value)}`), [
      "n8n.env.EXECUTIONS_MODE: would put n8n in queue mode: n8c ctl runs n8n as one process, " +
      "and queued executions would not run; remove it",
    ]);
  }
  for (const value of ["/MARKER/", "", "'/n8n'"]) {
    assertEquals(envProblems(`N8N_PATH: ${JSON.stringify(value)}`), [
      "n8n.env.N8N_PATH: would serve n8n under a path, and n8c ctl gives n8n its address " +
      "without one; remove it",
    ]);
  }
  parseConfig(withEnv("EXECUTIONS_MODE: regular", "N8N_PATH: /"));
});

test("n8n.env: a value that would not reach n8n as written is refused, naming the character", () => {
  const p = envProblems('A: "MARKER\\0"', 'B: "MARKER\\uFFFE"', 'C: "MARKER\\uD800"');
  assertEquals(p, [
    "n8n.env.A: holds a NUL character, which systemd cannot pass to n8n",
    "n8n.env.B: holds the character U+FFFE, with which systemd does not read the env file",
    "n8n.env.C: holds the character U+D800, with which systemd does not read the env file",
  ]);
});

test("the qdrant block is optional; its webUi needs the block, and a block needs its keys", () => {
  assertEquals(noQdrantConfig().qdrant, undefined);
  const p = problems(exampleYamlWith((raw) => {
    raw.qdrant = { webUi: { version: "0.2.12", sha256: "a".repeat(64) } };
  }));
  assertEquals(p, ["qdrant.version: Required", "qdrant.sha256: Required"]);
  // The keys are still checked one by one, as discover does.
  assertEquals(valueProblem(["qdrant", "httpPort"], 6333), null);
});

/** The problems of the example config with `backup.qdrant` changed by `over`. */
function handProblems(over: Record<string, unknown>, keepBlock = false): string[] {
  return problems(exampleYamlWith((raw) => {
    if (!keepBlock) delete raw.qdrant;
    raw.backup.qdrant = { ...HAND_QDRANT, ...over };
  }));
}

test("backup.qdrant describes a qdrant that n8c did not install", () => {
  assertEquals(handQdrantConfig().backup.qdrant, HAND_QDRANT);
  assertEquals(exampleConfig().backup.qdrant, undefined);
  const text = exampleYamlWith((raw) => {
    delete raw.qdrant;
    raw.backup.qdrant = { ...HAND_QDRANT, httpPort: undefined, unit: "vector@1.service" };
  });
  assertEquals(parseConfig(text).backup.qdrant!.httpPort, 6333);
});

test("backup.qdrant refuses unknown keys, odd unit names and paths that are not plain", () => {
  assert(handProblems({ version: "1.18.1" })[0].startsWith("backup.qdrant: Unrecognized key"));
  for (const unit of ["vector-db", "vector-db.timer", "-x.service", "a b.service", "a;b.service", ".service"]) {
    assertEquals(handProblems({ unit }), [
      "backup.qdrant.unit: must be the name of a systemd unit that ends in .service",
    ], unit);
  }
  for (const key of ["storagePath", "snapshotsPath"]) {
    for (const path of ["storage", "/opt/x y"]) {
      assertEquals(handProblems({ [key]: path }), [
        `backup.qdrant.${key}: must be an absolute path of letters, digits, . _ - /`,
      ], path);
    }
    for (const path of ["/opt/q/", "/opt//q", "/opt/../q"]) {
      assertEquals(handProblems({ [key]: path }), [
        `backup.qdrant.${key}: must be a plain absolute path: no trailing /, //, . or ..`,
      ], path);
    }
  }
});

test("backup.qdrant and the qdrant block exclude each other", () => {
  assertEquals(handProblems({}, true), [
    "backup.qdrant: cannot stand beside the qdrant block, which means that n8c installs qdrant and " +
    "backs it up; keep the one that is true for this host: to have adopt take that qdrant over, keep the " +
    "qdrant block and delete backup.qdrant",
  ]);
});

test("backup.qdrant refuses folders that a backup or restore would move along with something else", () => {
  assertEquals(handProblems({ snapshotsPath: `${HAND_QDRANT.storagePath}/snapshots` }), [
    "backup.qdrant.snapshotsPath: must not be in storagePath, which a restore replaces",
  ]);
  assertEquals(handProblems({ snapshotsPath: HAND_QDRANT.storagePath }).length, 1);
  for (const [path, tree] of [
    ["/var/lib/n8n/qdrant", "/var/lib/n8n"],
    ["/etc/n8n", "/etc/n8n"],
    ["/var/backups/n8n/qdrant", "/var/backups/n8n"],
    ["/var/backups", "/var/backups/n8n"],
  ]) {
    assertEquals(handProblems({ storagePath: path }), [
      `backup.qdrant.storagePath: must not be, hold or be in ${tree}`,
    ]);
  }
  // Where a qdrant that was installed by hand may well be.
  const ok = exampleYamlWith((raw) => {
    delete raw.qdrant;
    raw.backup.qdrant = {
      ...HAND_QDRANT,
      storagePath: "/var/lib/qdrant/storage",
      snapshotsPath: "/var/lib/qdrant/snapshots",
    };
  });
  assertEquals(parseConfig(ok).backup.qdrant!.storagePath, "/var/lib/qdrant/storage");
});
