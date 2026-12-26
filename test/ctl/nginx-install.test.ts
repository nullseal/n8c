import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "./helpers/assert.ts";
import { PermissionDeniedError } from "../../src/ctl/core/errors.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import type { RunOptions, RunResult } from "../../src/ctl/core/runner.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import { runSteps, type Step } from "../../src/ctl/core/step.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import {
  foreignVhostProblem,
  IPV6_PROBE,
  NGINX_DEFAULT_LINK,
  NGINX_VHOST,
  NGINX_VHOST_LINK,
  nginxChecks,
  nginxInstallSteps,
} from "../../src/ctl/modules/nginx.ts";
import { nginxVhost } from "../../src/ctl/templates/nginx.ts";
import { ctxFor, freshHost, noNginxConfig } from "./helpers/helpers.ts";

/** nginx 1.24 on Ubuntu 24.04, `nginx -t` with a missing certificate (captured from a real run). */
const NGINX_T_FAILED = "2026/12/13 07:18:14 [emerg] 2108#2108: cannot load certificate " +
  '"/etc/ssl/certs/missing.crt": BIO_new_file() failed\n' +
  "nginx: configuration file /etc/nginx/nginx.conf test failed\n";
const NGINX_T_OK = "nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\n" +
  "nginx: configuration file /etc/nginx/nginx.conf test is successful\n";

/** `nginx -t` on a kernel without IPv6 and a `listen [::]:80` (captured from a real run). */
const NGINX_T_NO_IPV6 = "nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\n" +
  "nginx: [emerg] socket() [::]:80 failed (97: Address family not supported by protocol)\n" +
  "nginx: configuration file /etc/nginx/nginx.conf test failed\n";

/**
 * A FakeRunner that also models symlinks made with `ln -s`, read with `readlink`
 * and removed with `rm -f`, and the nginx package and service state, so whole
 * install runs can be replayed. As on a real server, the package starts nginx with
 * its default site; without IPv6 (no IPV6_PROBE) an enabled `[::]` listen line makes
 * that start and `nginx -t` fail, and dpkg leaves the package half-configured.
 */
class NginxHost extends FakeRunner {
  links = new Map<string, string>();
  installed = false;
  halfConfigured = false;
  active = false;
  enabled = false;
  /** The package's start of nginx fails for another reason (port 80 taken, say). */
  startFails = false;
  /** Ubuntu 22.04: nginx is a meta package, nginx-core starts nginx and is the half-configured one. */
  jammy = false;
  nginxTest: Partial<RunResult> = { code: 0, stderr: NGINX_T_OK };

  /** An enabled site listens on [::] and the kernel cannot. */
  private ipv6Refused(): boolean {
    if (this.files.has(IPV6_PROBE)) return false;
    const vhostOn = this.links.get(NGINX_VHOST_LINK) === NGINX_VHOST &&
      (this.files.get(NGINX_VHOST) ?? "").includes("[::]");
    return this.links.has(NGINX_DEFAULT_LINK) || vhostOn;
  }

  override run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const line = [cmd, ...args].join(" ");
    const ok = (stdout = "") => {
      this.calls.push({ cmd, args, opts, line });
      return Promise.resolve({ code: 0, stdout, stderr: "" });
    };
    if (cmd === "readlink") {
      this.calls.push({ cmd, args, opts, line });
      const t = this.links.get(args[0]);
      return Promise.resolve(
        t === undefined ? { code: 1, stdout: "", stderr: "" } : {
          code: 0,
          stdout: `${t}\n`,
          stderr: "",
        },
      );
    }
    if (cmd === "ln" && args[0] === "-s") {
      this.links.set(args[2], args[1]);
      return ok();
    }
    if (cmd === "rm" && args[0] === "-f") {
      this.links.delete(args[1]);
      return ok();
    }
    if (line === "dpkg-query -W -f=${Status} nginx") {
      return ok(
        this.installed
          ? "install ok installed"
          : this.halfConfigured
          ? `install ok ${this.jammy ? "unpacked" : "half-configured"}`
          : "",
      );
    }
    if (line === "apt-get -q -o DPkg::Lock::Timeout=600 install -y nginx") {
      // Ubuntu's package links the default site on its first install, enables nginx and
      // starts it; when the start fails, dpkg leaves nginx half-configured.
      if (!this.installed && !this.halfConfigured) {
        this.links.set(NGINX_DEFAULT_LINK, "/etc/nginx/sites-available/default");
      }
      this.enabled = true;
      if (this.startFails || this.ipv6Refused()) {
        this.calls.push({ cmd, args, opts, line });
        this.halfConfigured = true;
        return Promise.resolve({
          code: 100,
          stdout: "",
          stderr: "E: Sub-process /usr/bin/dpkg returned an error code (1)\n",
        });
      }
      this.installed = this.active = true;
      this.halfConfigured = false;
      return ok();
    }
    if (line === "nginx -t") {
      this.calls.push({ cmd, args, opts, line });
      if (this.ipv6Refused()) {
        return Promise.resolve({ code: 1, stdout: "", stderr: NGINX_T_NO_IPV6 });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "", ...this.nginxTest });
    }
    if (line === "systemctl enable --now nginx") {
      this.active = this.enabled = true;
      return ok();
    }
    if (line === "systemctl show nginx --property=LoadState,ActiveState,UnitFileState,NRestarts") {
      return ok(
        `LoadState=${this.installed ? "loaded" : "not-found"}\nActiveState=${
          this.active ? "active" : "inactive"
        }\nUnitFileState=${this.enabled ? "enabled" : "disabled"}\nNRestarts=0\n`,
      );
    }
    return super.run(cmd, args, opts);
  }
}

function host(): NginxHost {
  const fresh = freshHost();
  const r = new NginxHost();
  for (const [k, v] of fresh.files) r.files.set(k, v);
  for (const [k, v] of fresh.fileOptions) r.fileOptions.set(k, v);
  r.on(/^apt-get -q -o DPkg::Lock::Timeout=600 update$/).on("systemctl reload nginx");
  return r;
}

/** An installed, running nginx with our vhost, as left by a successful install. */
async function installed(): Promise<NginxHost> {
  const r = host();
  await runSteps(nginxInstallSteps(ctxFor(r)), { dryRun: false, log: new MemoryLogger() });
  r.calls = [];
  return r;
}

const ctxVhost = () => {
  const cfg = ctxFor(new FakeRunner()).cfg;
  return nginxVhost({
    domain: cfg.n8n.domain,
    port: cfg.n8n.port,
    certificate: cfg.nginx!.certificate,
    certificateKey: cfg.nginx!.certificateKey,
    clientMaxBodySize: cfg.nginx!.clientMaxBodySize,
    ipv6: true,
  });
};

function step(steps: Step[], name: string): Step {
  const s = steps.find((x) => x.name === name);
  assert(s, `no step ${name}`);
  return s;
}

const lines = (r: FakeRunner) => r.calls.map((c) => c.line);

/** apt's three tries without the pauses between them. */
const NO_WAIT = { retryDelayMs: 0 };

test("nginx vhost template renders the example config exactly", () => {
  assertEquals(
    nginxVhost({
      domain: "n8n.example.com",
      port: 5678,
      certificate: "/etc/ssl/certs/example.cert",
      certificateKey: "/etc/ssl/private/example.key",
      clientMaxBodySize: "16m",
      ipv6: true,
    }),
    `# Managed by n8c ctl; changes here are overwritten by the next install.
map $http_upgrade $n8n_connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    listen [::]:80;
    server_name n8n.example.com;
    server_tokens off;

    access_log /var/log/nginx/n8n_access.log;
    error_log /var/log/nginx/n8n_error.log;

    return 301 https://n8n.example.com$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name n8n.example.com;
    server_tokens off;

    ssl_certificate /etc/ssl/certs/example.cert;
    ssl_certificate_key /etc/ssl/private/example.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:n8n_ssl:10m;
    ssl_session_timeout 1d;
    ssl_session_tickets off;

    add_header Strict-Transport-Security "max-age=63072000" always;

    access_log /var/log/nginx/n8n_access.log;
    error_log /var/log/nginx/n8n_error.log;

    client_max_body_size 16m;

    location / {
        proxy_pass http://127.0.0.1:5678;
        proxy_http_version 1.1;

        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $n8n_connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Websockets and server-sent events stay open; do not buffer or cut them.
        proxy_buffering off;
        proxy_cache off;
        proxy_redirect off;
        proxy_connect_timeout 60s;
        proxy_send_timeout 3600s;
        proxy_read_timeout 3600s;
    }
}
`,
  );
});

test("nginx vhost template without IPv6 lacks only the two [::] lines", () => {
  const values = {
    domain: "n8n.example.com",
    port: 5678,
    certificate: "/etc/ssl/certs/example.cert",
    certificateKey: "/etc/ssl/private/example.key",
    clientMaxBodySize: "16m",
  };
  const withV6 = nginxVhost({ ...values, ipv6: true }).split("\n");
  assertEquals(withV6.filter((l) => l.includes("[::]")), [
    "    listen [::]:80;",
    "    listen [::]:443 ssl http2;",
  ]);
  assertEquals(
    nginxVhost({ ...values, ipv6: false }),
    withV6.filter((l) => !l.includes("[::]")).join("\n"),
  );
});

test("nginx install on a fresh host: every step needed, in order", async () => {
  const r = host();
  const log = new MemoryLogger();
  const reports = await runSteps(nginxInstallSteps(ctxFor(r)), { dryRun: true, log });
  assertEquals(reports.map((x) => [x.name, x.outcome, x.reason]), [
    ["install nginx", "would-apply", "nginx is not installed"],
    // No default site yet: the package that brings it is not installed.
    ["nginx default site off", "skipped", undefined],
    ["nginx vhost n8n", "would-apply", `${NGINX_VHOST} is missing`],
    ["nginx running", "would-apply", "nginx is not active, not enabled"],
  ]);
  // A dry run changes nothing.
  assertEquals(r.files.has(NGINX_VHOST), false);
  assertEquals(r.links.size, 0);
  assertEquals(r.installed, false);
});

test("nginx install applies everything, records nginx, tests before reload", async () => {
  const r = host();
  const ctx = ctxFor(r);
  const reports = await runSteps(nginxInstallSteps(ctx), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(reports.map((x) => [x.name, x.outcome]), [
    ["install nginx", "applied"],
    ["nginx default site off", "applied"],
    ["nginx vhost n8n", "applied"],
    ["nginx running", "applied"],
  ]);
  assertEquals(r.files.get(NGINX_VHOST), ctxVhost());
  assertEquals(r.fileOptions.get(NGINX_VHOST), { mode: 0o644, owner: "root:root" });
  assertEquals(r.links.get(NGINX_VHOST_LINK), NGINX_VHOST);
  assertEquals(r.links.has(NGINX_DEFAULT_LINK), false);
  assertEquals(await ctx.state.has("nginx"), true);
  assertEquals(
    JSON.parse(r.files.get(STATE_PATH)!).components.nginx.installedAt,
    "2026-12-13T03:00:00.000Z",
  );

  const changes = lines(r).filter((l) =>
    /^(apt-get -q -o \S+ install|ln |rm |nginx -t|systemctl (enable|reload))/.test(l)
  );
  assertEquals(changes, [
    "apt-get -q -o DPkg::Lock::Timeout=600 install -y nginx",
    `rm -f ${NGINX_DEFAULT_LINK}`,
    `ln -s ${NGINX_VHOST} ${NGINX_VHOST_LINK}`,
    "nginx -t",
    "nginx -t",
    "systemctl enable --now nginx",
    "systemctl reload nginx",
  ]);
});

test("nginx install records nginx right after apt, even if a later step fails", async () => {
  const r = host();
  r.nginxTest = { code: 1, stderr: NGINX_T_FAILED };
  const ctx = ctxFor(r);
  await assertRejects(() =>
    runSteps(nginxInstallSteps(ctx), { dryRun: false, log: new MemoryLogger() })
  );
  assertEquals(await ctx.state.has("nginx"), true);
});

test("nginx is recorded before apt runs, so a failed apt-get is not foreign next time", async () => {
  const r = host();
  const run = r.run.bind(r);
  r.run = (cmd, args, o) =>
    cmd === "apt-get" && args.includes("install")
      ? Promise.resolve({ code: 100, stdout: "", stderr: "E: x" })
      : run(cmd, args, o);
  const ctx = ctxFor(r);
  const s = step(nginxInstallSteps(ctx, { apt: { retryDelayMs: 0 } }), "install nginx");
  await assertRejects(() => s.apply(), Error, "exited 100 after 3 attempts");
  assertEquals(await ctx.state.has("nginx"), true);
});

test("nginx install a second time applies nothing", async () => {
  const r = await installed();
  const reports = await runSteps(nginxInstallSteps(ctxFor(r)), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(reports.every((x) => x.outcome === "skipped"), true);
  assertEquals(
    lines(r).filter((l) => /^(apt-get|ln|rm|nginx -t|systemctl (enable|reload))/.test(l)),
    [],
  );
});

test("nginx package step: done only when installed and recorded", async () => {
  const r = host();
  const s = step(nginxInstallSteps(ctxFor(r)), "install nginx");
  assertEquals(await s.check(), { state: "needed", reason: "nginx is not installed" });
  r.installed = true;
  assertEquals(await s.check(), {
    state: "needed",
    reason: "nginx is not recorded in the state file",
  });
  await s.apply();
  assertEquals(lines(r).some((l) => l.startsWith("apt-get")), false);
  assertEquals(await s.check(), { state: "done" });
});

test("a config change rewrites the vhost, tests it and reloads nginx", async () => {
  const r = await installed();
  const ctx = ctxFor(r);
  ctx.cfg.nginx!.clientMaxBodySize = "64m";
  const steps = nginxInstallSteps(ctx);
  assertEquals(await step(steps, "nginx vhost n8n").check(), {
    state: "needed",
    reason: `${NGINX_VHOST} differs from the config`,
  });
  const reports = await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertEquals(reports.map((x) => [x.name, x.outcome]), [
    ["install nginx", "skipped"],
    ["nginx default site off", "skipped"],
    ["nginx vhost n8n", "applied"],
    ["nginx running", "applied"],
  ]);
  assert(r.files.get(NGINX_VHOST)!.includes("client_max_body_size 64m;"));
  assertEquals(lines(r).filter((l) => /^(ln|nginx -t|systemctl (enable|reload))/.test(l)), [
    "nginx -t",
    "nginx -t",
    "systemctl enable --now nginx",
    "systemctl reload nginx",
  ]);
});

/** An nginx installed on a kernel without IPv6 (booted with `ipv6.disable=1`, or this sandbox). */
async function installedWithoutIpv6(): Promise<NginxHost> {
  const r = host();
  r.files.delete(IPV6_PROBE);
  await runSteps(nginxInstallSteps(ctxFor(r), { apt: NO_WAIT }), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  r.calls = [];
  return r;
}

test("on a kernel without IPv6 the vhost has no [::] lines; a second run applies nothing", async () => {
  const r = await installedWithoutIpv6();
  const vhost = r.files.get(NGINX_VHOST)!;
  assert(vhost.includes("    listen 80;\n"));
  assert(vhost.includes("    listen 443 ssl http2;\n"));
  assert(!vhost.includes("[::]"));
  const reports = await runSteps(nginxInstallSteps(ctxFor(r)), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(reports.every((x) => x.outcome === "skipped"), true);
  assertEquals(lines(r).filter((l) => /^(nginx -t|systemctl reload)/.test(l)), []);
});

test("a kernel that gains IPv6 gets the [::] lines and a reload on the next run", async () => {
  const r = await installedWithoutIpv6();
  r.files.set(IPV6_PROBE, "00000000000000000000000000000001 01 80 10 80       lo\n");
  const steps = nginxInstallSteps(ctxFor(r));
  assertEquals(await step(steps, "nginx vhost n8n").check(), {
    state: "needed",
    reason: `${NGINX_VHOST} differs from the config`,
  });
  await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertEquals(r.files.get(NGINX_VHOST), ctxVhost());
  assertEquals(lines(r).filter((l) => /^(nginx -t|systemctl reload)/.test(l)), [
    "nginx -t",
    "nginx -t",
    "systemctl reload nginx",
  ]);
});

const APT_INSTALL = "apt-get -q -o DPkg::Lock::Timeout=600 install -y nginx";

test("without IPv6 the package's failed start is finished without the default site", async () => {
  const fresh = host();
  fresh.files.delete(IPV6_PROBE);
  const reports = await runSteps(nginxInstallSteps(ctxFor(fresh), { apt: NO_WAIT }), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(reports.map((x) => [x.name, x.outcome]), [
    ["install nginx", "applied"],
    // The install step took the default site out already.
    ["nginx default site off", "skipped"],
    ["nginx vhost n8n", "applied"],
    ["nginx running", "applied"],
  ]);
  assertEquals(
    lines(fresh).filter((l) => l === APT_INSTALL || /^(rm |nginx -t|systemctl reload)/.test(l)),
    [
      // apt's three tries all fail at the package's start of nginx ...
      APT_INSTALL,
      APT_INSTALL,
      APT_INSTALL,
      // ... so the default site goes and apt finishes the setup.
      `rm -f ${NGINX_DEFAULT_LINK}`,
      APT_INSTALL,
      "nginx -t",
      "nginx -t",
      "systemctl reload nginx",
    ],
  );
  assertEquals([fresh.installed, fresh.active], [true, true]);
  assertEquals(fresh.links.has(NGINX_DEFAULT_LINK), false);
});

test("on 22.04 (nginx unpacked, nginx-core half-configured) the failed start is finished too", async () => {
  const r = host();
  r.files.delete(IPV6_PROBE);
  r.jammy = true;
  await runSteps(nginxInstallSteps(ctxFor(r), { apt: NO_WAIT }), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(lines(r).filter((l) => l === APT_INSTALL).length, 4);
  assertEquals([r.installed, r.active, r.links.has(NGINX_DEFAULT_LINK)], [true, true, false]);
});

test("with IPv6 a failed start of the nginx package is reported, not worked around", async () => {
  const r = host();
  r.startFails = true;
  await assertRejects(
    () =>
      runSteps(nginxInstallSteps(ctxFor(r), { apt: NO_WAIT }), {
        dryRun: false,
        log: new MemoryLogger(),
      }),
    Error,
    "dpkg returned an error code",
  );
  assertEquals(lines(r).filter((l) => l === APT_INSTALL).length, 3);
  assertEquals(lines(r).some((l) => l.startsWith("rm ")), false);
  assertEquals(r.links.has(NGINX_DEFAULT_LINK), true);
});

test("without IPv6 an installed package's default site goes before the vhost is tested", async () => {
  // As when the package's start was held back (a policy-rc.d): installed, default site on.
  const r = host();
  r.files.delete(IPV6_PROBE);
  r.installed = r.enabled = true;
  r.links.set(NGINX_DEFAULT_LINK, "/etc/nginx/sites-available/default");
  const reports = await runSteps(nginxInstallSteps(ctxFor(r)), {
    dryRun: false,
    log: new MemoryLogger(),
  });
  assertEquals(reports.map((x) => [x.name, x.outcome]), [
    ["install nginx", "applied"],
    ["nginx default site off", "applied"],
    ["nginx vhost n8n", "applied"],
    ["nginx running", "applied"],
  ]);
  assertEquals(lines(r).filter((l) => l === APT_INSTALL), []);
  assertEquals(r.active, true);
});

test("a missing link is recreated even when the vhost is current", async () => {
  const r = await installed();
  r.links.delete(NGINX_VHOST_LINK);
  const s = step(nginxInstallSteps(ctxFor(r)), "nginx vhost n8n");
  assertEquals(await s.check(), { state: "needed", reason: `${NGINX_VHOST_LINK} is missing` });
  await s.apply();
  assertEquals(r.links.get(NGINX_VHOST_LINK), NGINX_VHOST);
  assertEquals(await s.check(), { state: "done" });
});

test("a failed nginx -t restores the previous vhost and does not reload", async () => {
  const r = await installed();
  const before = r.files.get(NGINX_VHOST);
  const ctx = ctxFor(r);
  ctx.cfg.nginx!.certificate = "/etc/ssl/certs/missing.crt";
  r.nginxTest = { code: 1, stderr: NGINX_T_FAILED };
  const err = await assertRejects(() =>
    runSteps(nginxInstallSteps(ctx), { dryRun: false, log: new MemoryLogger() })
  );
  assertEquals(
    (err as Error).message,
    "nginx vhost n8n: nginx -t exited 1: 2026/12/13 07:18:14 [emerg] 2108#2108: cannot load " +
      'certificate "/etc/ssl/certs/missing.crt": BIO_new_file() failed | ' +
      "nginx: configuration file /etc/nginx/nginx.conf test failed (restored the previous vhost)",
  );
  assertEquals(r.files.get(NGINX_VHOST), before);
  assertEquals(r.links.get(NGINX_VHOST_LINK), NGINX_VHOST);
  assertEquals(lines(r).some((l) => l.startsWith("systemctl reload")), false);
});

test("a failed nginx -t on a first install removes our vhost and link", async () => {
  const r = host();
  r.installed = r.active = r.enabled = true;
  r.nginxTest = { code: 1, stderr: NGINX_T_FAILED };
  const s = step(nginxInstallSteps(ctxFor(r)), "nginx vhost n8n");
  await assertRejects(() => s.apply(), Error, "(removed the new vhost)");
  assertEquals(r.files.has(NGINX_VHOST), false);
  assertEquals(r.links.has(NGINX_VHOST_LINK), false);
  const order = lines(r).filter((l) => /^(ln|rm|nginx)/.test(l));
  assertEquals(order, [
    `ln -s ${NGINX_VHOST} ${NGINX_VHOST_LINK}`,
    "nginx -t",
    `rm -f ${NGINX_VHOST_LINK}`,
  ]);
});

test("a foreign sites-enabled/n8n is refused, never replaced", async () => {
  for (const seed of ["file", "link"] as const) {
    const r = host();
    r.installed = r.active = r.enabled = true;
    if (seed === "file") r.files.set(NGINX_VHOST_LINK, "server {}\n");
    else r.links.set(NGINX_VHOST_LINK, "/etc/nginx/sites-available/other");
    const s = step(nginxInstallSteps(ctxFor(r)), "nginx vhost n8n");
    const c = await s.check();
    assertEquals(c.state, "needed");
    assert(c.state === "needed" && c.reason.includes("is not n8c's link"));
    await assertRejects(
      () => s.apply(),
      Error,
      `${NGINX_VHOST_LINK} exists and is not n8c's link to ${NGINX_VHOST}`,
    );
    assertEquals(r.files.has(NGINX_VHOST), false);
    assertEquals(lines(r).some((l) => /^(ln|rm|nginx -t)/.test(l)), false);
    if (seed === "file") assertEquals(r.files.get(NGINX_VHOST_LINK), "server {}\n");
    else assertEquals(r.links.get(NGINX_VHOST_LINK), "/etc/nginx/sites-available/other");
  }
});

test("default site step: needed while the distro link is there", async () => {
  const r = await installed();
  const s = step(nginxInstallSteps(ctxFor(r)), "nginx default site off");
  assertEquals(await s.check(), { state: "done" });
  r.links.set(NGINX_DEFAULT_LINK, "/etc/nginx/sites-available/default");
  assertEquals(await s.check(), { state: "needed", reason: `${NGINX_DEFAULT_LINK} is enabled` });
  await s.apply();
  assertEquals(await s.check(), { state: "done" });
});

test("nginx running step starts a stopped nginx without a reload", async () => {
  const r = await installed();
  r.active = false;
  const s = step(nginxInstallSteps(ctxFor(r)), "nginx running");
  assertEquals(await s.check(), { state: "needed", reason: "nginx is not active, enabled" });
  await s.apply();
  assertEquals(lines(r).filter((l) => /^(nginx -t|systemctl (enable|reload))/.test(l)), [
    "nginx -t",
    "systemctl enable --now nginx",
  ]);
  assertEquals(await s.check(), { state: "done" });
});

test("nginx running step refuses to start a config nginx -t rejects", async () => {
  const r = await installed();
  r.active = false;
  r.nginxTest = { code: 1, stderr: NGINX_T_FAILED };
  const s = step(nginxInstallSteps(ctxFor(r)), "nginx running");
  await assertRejects(() => s.apply(), Error, "nginx -t exited 1");
  assertEquals(lines(r).some((l) => l.startsWith("systemctl enable")), false);
});

test("a run that dies between a vhost change and the reload leaves the reload owed", async () => {
  const r = await installed();
  const ctx = ctxFor(r);
  ctx.cfg.nginx!.clientMaxBodySize = "64m";
  // The first run writes and tests the new vhost, then dies before the reload.
  await step(nginxInstallSteps(ctx), "nginx vhost n8n").apply();
  assert(!lines(r).includes("systemctl reload nginx"));

  const steps = nginxInstallSteps(ctx);
  assertEquals(await step(steps, "nginx vhost n8n").check(), { state: "done" });
  assertEquals(await step(steps, "nginx running").check(), {
    state: "needed",
    reason: "a reload is owed: the nginx config changed",
  });
  const reports = await runSteps(steps, { dryRun: false, log: new MemoryLogger() });
  assertEquals(reports.map((x) => x.outcome), ["skipped", "skipped", "skipped", "applied"]);
  assert(lines(r).includes("systemctl reload nginx"));

  r.calls = [];
  const again = await runSteps(nginxInstallSteps(ctx), { dryRun: false, log: new MemoryLogger() });
  assertEquals(again.map((x) => x.outcome), ["skipped", "skipped", "skipped", "skipped"]);
  assert(!lines(r).includes("systemctl reload nginx"));
});

test("without the nginx block there are no nginx steps", () => {
  assertEquals(nginxInstallSteps(ctxFor(host(), new MemoryLogger(), noNginxConfig())), []);
});

test("without IPv6 a failed download is reported, not worked around", async () => {
  // apt fails before dpkg touches nginx: not installed, so not the IPv6 start failure.
  const r = host();
  r.files.delete(IPV6_PROBE);
  const run = r.run.bind(r);
  r.run = (cmd, args, o) => {
    const line = [cmd, ...args].join(" ");
    if (line !== APT_INSTALL) return run(cmd, args, o);
    r.calls.push({ cmd, args, opts: o ?? {}, line });
    return Promise.resolve({ code: 100, stdout: "", stderr: "E: Failed to fetch nginx\n" });
  };
  await assertRejects(
    () => step(nginxInstallSteps(ctxFor(r), { apt: NO_WAIT }), "install nginx").apply(),
    Error,
    "E: Failed to fetch nginx",
  );
  assertEquals(lines(r).filter((l) => l === APT_INSTALL).length, 3);
  assert(lines(r).includes("dpkg-query -W -f=${Status} nginx"));
  assertEquals(lines(r).some((l) => l.startsWith("rm ")), false);
});

test("vhost step: a vhost file it may not read is an error, not a missing vhost", async () => {
  const r = await installed();
  r.denied.add(NGINX_VHOST);
  await assertRejects(
    () => step(nginxInstallSteps(ctxFor(r)), "nginx vhost n8n").check(),
    PermissionDeniedError,
    "permission denied",
  );
});

test("a failed nginx -t with a missing link puts the vhost back and removes the new link", async () => {
  const r = await installed();
  const before = r.files.get(NGINX_VHOST);
  r.links.delete(NGINX_VHOST_LINK);
  const ctx = ctxFor(r);
  ctx.cfg.nginx!.certificate = "/etc/ssl/certs/missing.crt";
  r.nginxTest = { code: 1, stderr: NGINX_T_FAILED };
  await assertRejects(
    () => step(nginxInstallSteps(ctx), "nginx vhost n8n").apply(),
    Error,
    "(restored the previous vhost)",
  );
  assertEquals(r.files.get(NGINX_VHOST), before);
  assertEquals(r.links.has(NGINX_VHOST_LINK), false);
  assertEquals(lines(r).filter((l) => /^(ln|rm|nginx)/.test(l)), [
    `ln -s ${NGINX_VHOST} ${NGINX_VHOST_LINK}`,
    "nginx -t",
    `rm -f ${NGINX_VHOST_LINK}`,
  ]);
});

test("nginx running step: an active nginx that is not enabled is needed", async () => {
  const r = await installed();
  r.enabled = false;
  const s = step(nginxInstallSteps(ctxFor(r)), "nginx running");
  assertEquals(await s.check(), { state: "needed", reason: "nginx is active, not enabled" });
  await s.apply();
  assertEquals(await s.check(), { state: "done" });
});

test("foreignVhostProblem: only a sites-enabled/n8n that is not n8c's link is a problem", async () => {
  const r = host();
  assertEquals(await foreignVhostProblem(r), null);
  r.links.set(NGINX_VHOST_LINK, NGINX_VHOST);
  assertEquals(await foreignVhostProblem(r), null);
  r.links.set(NGINX_VHOST_LINK, "/etc/nginx/sites-available/other");
  assertEquals(
    await foreignVhostProblem(r),
    `${NGINX_VHOST_LINK} exists and is not n8c's link to ${NGINX_VHOST}; n8c will not replace it`,
  );
});

test("nginxChecks: the version from nginx -v and the service state", async () => {
  const r = await installed();
  r.on("nginx -v", { stderr: "nginx version: nginx/1.24.0 (Ubuntu)\n" });
  assertEquals(await nginxChecks(r), [
    { name: "nginx version", ok: true, detail: "nginx version: nginx/1.24.0 (Ubuntu)" },
    { name: "service nginx", ok: true, detail: "active, enabled, 0 restarts" },
  ]);
});

test("the vhost of 0.11.0 gets the new name in its comment, and nginx one reload", async () => {
  const path = "/etc/nginx/sites-available/n8n";
  const r = await installed();
  const want = r.files.get(path)!;
  r.files.set(path, want.replace("# Managed by n8c ctl;", "# Managed by n8nctl;"));
  assertEquals(await step(nginxInstallSteps(ctxFor(r)), "nginx vhost n8n").check(), {
    state: "needed",
    reason: `only n8c's name in the comments of ${path} changes; nginx is reloaded`,
    nameOnly: true,
  });
  const reports = await runSteps(nginxInstallSteps(ctxFor(r)), { dryRun: false, log: new MemoryLogger() });
  assertEquals(reports.filter((x) => x.outcome === "applied").map((x) => x.name), ["nginx vhost n8n", "nginx running"]);
  assertEquals(r.files.get(path), want);
  assertEquals(lines(r).filter((l) => /^systemctl (reload|restart) nginx/.test(l)), ["systemctl reload nginx"]);
});
