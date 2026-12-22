import { test } from "node:test";
import { assert, assertEquals } from "./helpers/assert.ts";
import type { Config } from "../../src/ctl/core/config.ts";
import { DEFAULT_CONFIG_PATH } from "../../src/ctl/core/config.ts";
import { N8N_ENV_PATH } from "../../src/ctl/core/db-password.ts";
import { MemoryLogger } from "../../src/ctl/core/log.ts";
import type { FileOptions, RunOptions, RunResult } from "../../src/ctl/core/runner.ts";
import type { Step } from "../../src/ctl/core/step.ts";
import { runRollback } from "../../src/ctl/commands/rollback.ts";
import { runUpgrade } from "../../src/ctl/commands/upgrade.ts";
import { N8N_KEY_PATH, n8nInstallSteps } from "../../src/ctl/modules/n8n.ts";
import { npmVersionUrl } from "../../src/ctl/modules/system.ts";
import { n8nEnv, webhookUrlName } from "../../src/ctl/templates/n8n.ts";
import { exampleConfig } from "./helpers/helpers.ts";
import {
  ctxOn,
  DIR,
  KEY,
  PW,
  registryAnswer,
  SMTP_PW,
  UpgradeHost,
  upToStatus,
  yamlAt,
} from "./helpers/upgrade-host.ts";

// n8n reads N8N_WEBHOOK_URL from 2.30.0 on (n8n PR 33312); before that only WEBHOOK_URL, and it
// builds the webhook address from N8N_PROTOCOL, N8N_HOST and N8N_PORT: https://<domain>:5678/.

const OLD = "2.22.5";
const NEW = "2.49.9";
/** The upgrade's backup: the hosts' clock says 2026-12-13T03:00:00Z. */
const BACKUP = `20261213T030000Z_${OLD}`;
const SECRETS = { dbPassword: PW, encryptionKey: KEY, smtpPassword: SMTP_PW };

function at(version: string, cfg: Config = exampleConfig()): Config {
  return { ...cfg, n8n: { ...cfg.n8n, version } };
}

function names(env: string): string[] {
  return env.split("\n").map((l) => l.split("=")[0]);
}

test("env template: n8n before 2.30.0 gets WEBHOOK_URL, from 2.30.0 N8N_WEBHOOK_URL", () => {
  for (const v of ["2.0.0", OLD, "2.29.11"]) {
    const env = n8nEnv(at(v), SECRETS);
    assert(env.includes("\nWEBHOOK_URL=https://n8n.example.com/\n"), v);
    assertEquals(names(env).includes("N8N_WEBHOOK_URL"), false, v);
  }
  for (const v of ["2.30.0", NEW, "3.0.0"]) {
    const env = n8nEnv(at(v), SECRETS);
    assert(env.includes("\nN8N_WEBHOOK_URL=https://n8n.example.com/\n"), v);
    assertEquals(names(env).includes("WEBHOOK_URL"), false, v);
  }
});

test("env template: only the webhook line differs between the two kinds of n8n", () => {
  const before = n8nEnv(at("2.29.11"), SECRETS).split("\n");
  const after = n8nEnv(at("2.30.0"), SECRETS).split("\n");
  assertEquals(before.length, after.length);
  const differ = before.map((l, i) => [l, after[i]]).filter(([a, b]) => a !== b);
  assertEquals(differ, [
    ["WEBHOOK_URL=https://n8n.example.com/", "N8N_WEBHOOK_URL=https://n8n.example.com/"],
  ]);
});

/**
 * A host that n8c installed with n8n `version`: the env file and the key file as install writes
 * them. It keeps the files of /etc/n8n that each etc-n8n.tar.gz took, so unpacking it puts them
 * back, and it notes the env file as n8n starts.
 */
class WebhookHost extends UpgradeHost {
  envAtStart: (string | undefined)[] = [];
  private archived = new Map<string, [string, string, FileOptions | undefined][]>();

  constructor(version: string) {
    super(version);
    this.files.set(N8N_KEY_PATH, `${KEY}\n`);
    this.fileOptions.set(N8N_KEY_PATH, { mode: 0o600, owner: "root:root" });
    this.files.set(N8N_ENV_PATH, n8nEnv(at(version, ctxOn(this).cfg), SECRETS));
    for (const v of [OLD, NEW]) this.responses.set(npmVersionUrl(v), registryAnswer(v));
  }

  override run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const line = [cmd, ...args].join(" ");
    if (line === "systemctl start n8n") this.envAtStart.push(this.files.get(N8N_ENV_PATH));
    if (cmd === "tar" && args[0] === "-czf" && args[1].endsWith("/etc-n8n.tar.gz")) {
      const kept = [...this.files].filter(([p]) => p.startsWith("/etc/n8n/"));
      this.archived.set(args[1], kept.map(([p, c]) => [p, c, this.fileOptions.get(p)]));
    }
    const res = super.run(cmd, args, opts);
    if (cmd === "tar" && args[0] === "-xzpf" && this.archived.has(args[1])) {
      for (const [p, content, mode] of this.archived.get(args[1])!) {
        this.files.set(p, content);
        if (mode) this.fileOptions.set(p, mode);
      }
    }
    return res;
  }

  /** The install step that writes the env file, checked against the config the host has now. */
  envStep(): Step {
    return n8nInstallSteps(ctxOn(this)).find((s) => s.name === "n8n env file")!;
  }
}

const upgradeTo = (r: UpgradeHost, target: string, log = new MemoryLogger()) =>
  runUpgrade(ctxOn(r, log), target, {
    allowMajor: false,
    dryRun: false,
    version: "0.8.1",
    n8nReadyTimeoutMs: 50,
    npm: { attempts: 1, retryDelayMs: 1 },
    steps: [],
  });

test("an upgrade across 2.30.0 writes the env file for the new n8n before it starts", async () => {
  const r = new WebhookHost(OLD);
  assertEquals(await r.envStep().check(), { state: "done" });
  const log = new MemoryLogger();
  await upgradeTo(r, NEW, log);
  assert(log.lines.includes(`upgrade complete: n8n ${NEW} (was ${OLD}); backup ${BACKUP}`));
  const runs = upToStatus(log.lines).filter((l) => l.startsWith("run"));
  assertEquals(runs.slice(-4), [
    `run   n8n: npm install -g n8n@${NEW}`,
    `run   config: n8n.version ${NEW} in ${DEFAULT_CONFIG_PATH}`,
    `run   n8n env file: N8N_WEBHOOK_URL for n8n ${NEW} in ${N8N_ENV_PATH}`,
    "run   n8n: start and wait until ready",
  ]);
  assertEquals(r.envAtStart, [n8nEnv(at(NEW, ctxOn(r).cfg), SECRETS)]);
  assertEquals(r.fileOptions.get(N8N_ENV_PATH), { mode: 0o600, owner: "root:root" });
  // Nothing is left for install: the next upgrade's preflight passes.
  assertEquals(await r.envStep().check(), { state: "done" });
  assertEquals(r.files.has("/var/lib/n8nctl/pending/n8n-restart"), false);
  for (const l of log.lines) assert(![PW, KEY, SMTP_PW].some((s) => l.includes(s)), l);
});

test("an upgrade that stays on one side of 2.30.0 leaves the env file alone", async () => {
  const r = new WebhookHost(NEW);
  const before = r.files.get(N8N_ENV_PATH);
  const log = new MemoryLogger();
  await upgradeTo(r, "2.50.16", log);
  const done = log.lines.some((l) => l.startsWith("upgrade complete: n8n 2.50.16"));
  assert(done, log.lines.join("\n"));
  assertEquals(log.lines.some((l) => l.includes("n8n env file")), false, log.lines.join("\n"));
  assertEquals(r.files.get(N8N_ENV_PATH), before);
});

test("an upgrade that cannot write the env file points to rollback", async () => {
  const r = new WebhookHost(OLD);
  const write = r.writeFile.bind(r);
  r.writeFile = (path, content, opts) =>
    path === N8N_ENV_PATH
      ? Promise.reject(new Error("no space left on device"))
      : write(path, content, opts);
  const log = new MemoryLogger();
  assertEquals(await upgradeTo(r, NEW, log), 1);
  const env = `n8n env file: N8N_WEBHOOK_URL for n8n ${NEW} in ${N8N_ENV_PATH}`;
  const failed = `ERROR upgrade failed at "${env}": no space left on device`;
  assert(log.lines.includes(failed), log.lines.join("\n"));
  // The env file is written whole or not at all, so the list ends with the config.
  assertEquals(log.lines.slice(-3), [
    `ERROR   n8n: npm install -g n8n@${NEW}`,
    `ERROR   config: n8n.version ${NEW} in ${DEFAULT_CONFIG_PATH}`,
    `ERROR to go back to n8n ${OLD} with the data of ${BACKUP}, run: sudo n8c ctl rollback`,
  ]);
  assert(log.lines.includes("ERROR changed so far:"));
  assertEquals(r.envAtStart, []);
  assertEquals(r.files.get(N8N_ENV_PATH), n8nEnv(at(OLD, ctxOn(r).cfg), SECRETS));
});

test("a rollback of an upgrade across 2.30.0 brings WEBHOOK_URL back with /etc/n8n", async () => {
  const r = await new WebhookHost(OLD).withVerifier();
  await upgradeTo(r, NEW);
  assertEquals(r.installed(), NEW);
  const log = new MemoryLogger();
  await runRollback(ctxOn(r, log), null, {
    dryRun: false,
    n8nReadyTimeoutMs: 50,
    npm: { attempts: 1, retryDelayMs: 1 },
  });
  const done = log.lines.includes(`rollback complete: n8n ${OLD} from ${BACKUP}`);
  assert(done, log.lines.join("\n"));
  assertEquals(r.installed(), OLD);
  assertEquals(r.files.get(DEFAULT_CONFIG_PATH), yamlAt(OLD));
  assertEquals(r.files.get(N8N_ENV_PATH), n8nEnv(at(OLD, ctxOn(r).cfg), SECRETS));
  assertEquals(r.envAtStart.at(-1), r.files.get(N8N_ENV_PATH));
  assertEquals(await r.envStep().check(), { state: "done" });
  assert(r.files.has(`${DIR}/${BACKUP}/manifest.json`));
});

test("a host that 0.8.0 installed with n8n before 2.30.0 needs install first", async () => {
  // 0.8.0 wrote N8N_WEBHOOK_URL for every version.
  const r = new WebhookHost(OLD);
  r.files.set(N8N_ENV_PATH, n8nEnv(at(NEW, ctxOn(r).cfg), SECRETS));
  assertEquals(await r.envStep().check(), { state: "needed", reason: `write ${N8N_ENV_PATH}` });
  const log = new MemoryLogger();
  const code = await runUpgrade(ctxOn(r, log), NEW, {
    allowMajor: false,
    dryRun: true,
    version: "0.8.1",
    steps: [r.envStep()],
  });
  assertEquals(code, 1);
  assert(
    log.lines.includes(
      `ERROR preflight: install step "n8n env file" is not done: write ${N8N_ENV_PATH}`,
    ),
    log.lines.join("\n"),
  );
});

test("an upgrade that cannot render the env file stops before n8n starts", async () => {
  const r = new WebhookHost(OLD);
  // Install's checks refuse this before an upgrade; the upgrade's own write refuses it too.
  r.files.delete(N8N_KEY_PATH);
  const log = new MemoryLogger();
  assertEquals(await upgradeTo(r, NEW, log), 1);
  const env = `n8n env file: N8N_WEBHOOK_URL for n8n ${NEW} in ${N8N_ENV_PATH}`;
  const failed = `ERROR upgrade failed at "${env}": ${N8N_KEY_PATH} is missing`;
  assert(log.lines.includes(failed), log.lines.join("\n"));
  assertEquals(r.envAtStart, []);
});

test("webhookUrlName goes by the version, and takes the current name for anything else", () => {
  assertEquals(webhookUrlName("2.29.11"), "WEBHOOK_URL");
  assertEquals(webhookUrlName("2.30.0"), "N8N_WEBHOOK_URL");
  assertEquals(webhookUrlName("1.123.4"), "WEBHOOK_URL");
  assertEquals(webhookUrlName("latest"), "N8N_WEBHOOK_URL");
});

test("an upgrade's dry run across 2.30.0 lists the env file step and writes nothing", async () => {
  const r = new WebhookHost(OLD);
  const before = r.files.get(N8N_ENV_PATH);
  const log = new MemoryLogger();
  const code = await runUpgrade(ctxOn(r, log), NEW, {
    allowMajor: false,
    dryRun: true,
    version: "0.8.1",
    steps: [],
  });
  assertEquals(code, 0, log.lines.join("\n"));
  const would = log.lines.filter((l) => l.startsWith("would "));
  assertEquals(would.slice(-3), [
    `would config: n8n.version ${NEW} in ${DEFAULT_CONFIG_PATH}`,
    `would n8n env file: N8N_WEBHOOK_URL for n8n ${NEW} in ${N8N_ENV_PATH}`,
    "would n8n: start and wait until ready",
  ]);
  assertEquals(r.files.get(N8N_ENV_PATH), before);
});
