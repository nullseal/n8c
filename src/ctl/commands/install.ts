import { ALL_INTERFACES } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { failure } from "../core/exec.ts";
import { inPlace } from "../core/places.ts";
import { inBothFiles, OPERATOR_SECRETS_PATH, readOperatorSecrets } from "../core/secrets.ts";
import type { Component } from "../core/state.ts";
import { n8nTooOld, OLDEST_N8N } from "../core/version.ts";
import { runSteps, type Step, StepError } from "../core/step.ts";
import { backupDirectoryCheck, backupTimerInstallSteps } from "../modules/backup.ts";
import {
  encryptionKeyTrouble,
  installedN8nVersion,
  N8N_PACKAGE_JSON,
  n8nInstallSteps,
  otherVersionMessage,
} from "../modules/n8n.ts";
import { foreignVhostProblem, nginxInstallSteps } from "../modules/nginx.ts";
import { postgresInstallSteps } from "../modules/postgres.ts";
import {
  installedQdrantVersion,
  otherQdrantVersionMessage,
  qdrantInstallSteps,
} from "../modules/qdrant.ts";
import {
  nodeMajorProblem,
  parseListeners,
  serviceState,
  systemInstallSteps,
} from "../modules/system.ts";
import { renameProblems, renameSteps } from "./rename.ts";
import { runStatus } from "./status.ts";

export const SUPPORTED = ["22.04", "24.04"];

/**
 * Every install step in spec order: system (swap, Node.js), postgres, n8n, qdrant (only with
 * the `qdrant` block), nginx (only with the `nginx` block), backups (the timer only with
 * `backup.schedule`).
 */
export function installSteps(ctx: InstallContext): Step[] {
  return [
    ...systemInstallSteps(ctx),
    ...postgresInstallSteps(ctx),
    ...n8nInstallSteps(ctx),
    ...qdrantInstallSteps(ctx),
    ...nginxInstallSteps(ctx),
    ...backupTimerInstallSteps(ctx),
  ];
}

export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
  return out;
}

async function osProblem(ctx: InstallContext): Promise<string | null> {
  const want = "n8c supports Ubuntu 22.04 and 24.04";
  let os: Record<string, string>;
  try {
    os = parseOsRelease(await ctx.runner.readFile("/etc/os-release"));
  } catch {
    return `unsupported system: cannot read /etc/os-release; ${want}`;
  }
  if (os.ID === "ubuntu" && SUPPORTED.includes(os.VERSION_ID)) return null;
  const name = os.PRETTY_NAME || `${os.ID ?? "unknown"} ${os.VERSION_ID ?? ""}`.trim();
  return `unsupported system: ${name}; ${want}`;
}

async function isRoot(ctx: InstallContext): Promise<boolean> {
  const res = await ctx.runner.run("id", ["-u"]);
  return res.code === 0 && res.stdout.trim() === "0";
}

async function certificateProblems(ctx: InstallContext): Promise<string[]> {
  const nginx = ctx.cfg.nginx;
  if (!nginx) return [];
  const problems: string[] = [];
  const files: [string, string][] = [
    ["nginx.certificate", nginx.certificate],
    ["nginx.certificateKey", nginx.certificateKey],
  ];
  for (const [key, path] of files) {
    if (!(await ctx.runner.stat(path))?.isFile) problems.push(`${key} not found: ${path}`);
  }
  return problems;
}

async function secretsProblems(ctx: InstallContext): Promise<string[]> {
  const path = await inPlace(ctx.runner, OPERATOR_SECRETS_PATH);
  const smtp = ctx.cfg.n8n.smtp !== undefined;
  const st = await ctx.runner.stat(path);
  const exposed = st && (st.owner !== "root" || (st.mode & 0o077) !== 0)
    ? `${path} must be owned by root with mode 600 (chown root:root ${path}; chmod 600 ${path})`
    : null;
  if (smtp && exposed) return [exposed];
  let secrets;
  try {
    secrets = await readOperatorSecrets(ctx.runner, path);
  } catch (e) {
    return [e instanceof Error ? e.message : String(e)];
  }
  // Without smtp the file matters only for the other secrets it holds.
  if (exposed && (secrets.n8nEnv || secrets.qdrantApiKey)) return [exposed];
  const both = inBothFiles(ctx.cfg.n8n.env, secrets, path);
  if (both) return [both];
  if (!smtp || secrets.smtpPassword) return [];
  return [
    `n8n.smtp is set but ${path} has no smtpPassword; create it as root with mode 600 ` +
    `(sudo install -m 600 /dev/null ${path}; sudoedit ${path}) holding the line: ` +
    `smtpPassword: "<the SMTP password>"`,
  ];
}

/** How to tell that a component is on the host, whoever installed it. */
interface Presence {
  component: Component;
  unit: string;
  paths: (ctx: InstallContext) => Promise<string[]>;
}

const fixed = (...paths: string[]) => () => Promise.resolve(paths);

const PRESENCE: Presence[] = [
  {
    component: "postgres",
    unit: "postgresql",
    // The server binary; postgresql-client alone puts only client tools there.
    paths: async (ctx) =>
      (await ctx.runner.listDir("/usr/lib/postgresql")).map((v) =>
        `/usr/lib/postgresql/${v}/bin/postgres`
      ),
  },
  { component: "n8n", unit: "n8n", paths: fixed(N8N_PACKAGE_JSON, "/usr/local/bin/n8n") },
  { component: "qdrant", unit: "qdrant", paths: fixed("/usr/local/bin/qdrant") },
  { component: "nginx", unit: "nginx", paths: fixed("/usr/sbin/nginx") },
];

async function foundAt(ctx: InstallContext, p: Presence): Promise<string | null> {
  if ((await serviceState(ctx.runner, p.unit)).installed) return `${p.unit}.service`;
  for (const path of await p.paths(ctx)) {
    if (await ctx.runner.exists(path)) return path;
  }
  return null;
}

/**
 * Decision 1: never take over ports or software that n8c did not install. Without the
 * `nginx` block, ports 80 and 443 and an nginx on the host are none of install's business;
 * without the `qdrant` block, neither are a qdrant and its ports.
 */
async function foreignStateProblems(ctx: InstallContext): Promise<string[]> {
  const withNginx = ctx.cfg.nginx !== undefined;
  const qdrant = ctx.cfg.qdrant;
  const owned = new Map<Component, boolean>();
  try {
    for (const c of ["postgres", "n8n", "qdrant", "nginx"] as const) {
      owned.set(c, await ctx.state.has(c));
    }
  } catch (e) {
    return [`cannot check what n8c installed: ${e instanceof Error ? e.message : String(e)}`];
  }
  const problems: string[] = [];

  const ports: [number, Component][] = [
    [ctx.cfg.n8n.port, "n8n"],
    ...(qdrant ? [[qdrant.httpPort, "qdrant"], [qdrant.grpcPort, "qdrant"]] : []) as [
      number,
      Component,
    ][],
    [5432, "postgres"],
    ...(withNginx ? [[80, "nginx"], [443, "nginx"]] as [number, Component][] : []),
  ];
  const ss = await ctx.runner.run("ss", ["-Htln"]);
  if (ss.code !== 0) {
    problems.push(`cannot check ports in use: ${failure("ss", ["-Htln"], ss)}`);
  } else {
    const listening = parseListeners(ss.stdout);
    for (const [port, c] of ports) {
      if (listening.has(port) && !owned.get(c)) {
        problems.push(`port ${port} (${c}) is in use, but n8c did not install ${c}`);
      }
    }
  }

  for (const p of PRESENCE) {
    if (owned.get(p.component)) continue;
    if (p.component === "nginx" && !withNginx) continue;
    if (p.component === "qdrant" && !qdrant) continue;
    const at = await foundAt(ctx, p);
    if (at === null) continue;
    if (p.component === "n8n") {
      const v = await installedN8nVersion(ctx.runner);
      problems.push(
        `n8n${v ? ` ${v}` : ""} is already on this host (${at}), but n8c did not install ` +
          `it; install never replaces or changes the version of an existing n8n (that is ` +
          "`n8c ctl upgrade`, for an n8n that n8c installed)",
      );
      continue;
    }
    problems.push(`${p.component} is already on this host (${at}), but n8c did not install it`);
  }

  // The same refusals the steps give, here so that install stops before changing anything.
  if (owned.get("n8n")) {
    const v = await installedN8nVersion(ctx.runner);
    if (v !== null && v !== ctx.cfg.n8n.version) {
      problems.push(otherVersionMessage(v, ctx.cfg.n8n.version));
    }
  }
  if (qdrant && owned.get("qdrant")) {
    const v = await installedQdrantVersion(ctx.runner);
    if (v !== null && v !== qdrant.version) {
      problems.push(otherQdrantVersionMessage(v, qdrant.version));
    }
  }
  try {
    const node = await nodeMajorProblem(ctx.runner, ctx.cfg.n8n.version);
    if (node) problems.push(node);
  } catch (e) {
    problems.push(e instanceof Error ? e.message : String(e));
  }
  const vhost = withNginx ? await foreignVhostProblem(ctx.runner) : null;
  if (vhost) problems.push(vhost);
  try {
    await backupDirectoryCheck(ctx);
  } catch (e) {
    problems.push(e instanceof Error ? e.message : String(e));
  }
  return problems;
}

/**
 * Everything that must hold before install changes anything. Returns one line
 * per problem; empty means go. Read-only. When not root, it stops there,
 * because the other checks need to read root-only files.
 */
export async function preflight(ctx: InstallContext): Promise<string[]> {
  const problems: string[] = [];
  const os = await osProblem(ctx);
  if (os) problems.push(os);
  if (!(await isRoot(ctx))) return [...problems, "install must run as root (use sudo)"];
  problems.push(...await certificateProblems(ctx));
  problems.push(...await secretsProblems(ctx));
  const key = await encryptionKeyTrouble(ctx.runner);
  if (key && "problem" in key) problems.push(key.problem);
  problems.push(...await foreignStateProblems(ctx));
  return problems;
}

/** An n8n older than the oldest one n8c ctl supports: in the config, or installed in that version. */
export async function versionProblems(ctx: InstallContext): Promise<string[]> {
  const wanted = ctx.cfg.n8n.version;
  if (!n8nTooOld(wanted)) return [];
  const supports = `n8c ctl supports n8n ${OLDEST_N8N} and later`;
  if (await installedN8nVersion(ctx.runner) === wanted) {
    return [
      `n8n ${wanted} is installed, and ${supports}; move it on with \`n8c ctl upgrade <version>\`, ` +
      `to ${OLDEST_N8N} or a later version`,
    ];
  }
  return [`n8n.version in ${ctx.configPath} is ${wanted}, and ${supports}; set it to ${OLDEST_N8N} or a later version`];
}

/**
 * Preflight, then the rename of what 0.11.0 left (`rename.ts`), the install steps, then the status report. Returns the exit
 * code: 0 done (or the dry run planned), 1 preflight, a step or status failed.
 * `steps` replaces the module steps, for tests only.
 */
export async function runInstall(
  ctx: InstallContext,
  opts: { dryRun: boolean; steps?: Step[] },
): Promise<number> {
  const { log } = ctx;
  const problems = [
    ...await preflight(ctx),
    ...await versionProblems(ctx),
    ...await renameProblems(ctx),
  ];
  if (problems.length > 0) {
    for (const p of problems) log.error(`preflight: ${p}`);
    log.error("install stopped before changing anything");
    return 1;
  }
  log.info("preflight passed");
  const key = await encryptionKeyTrouble(ctx.runner);
  if (key && "warning" in key) log.info(`WARN ${key.warning}`);
  if (ctx.cfg.n8n.listenAddress === ALL_INTERFACES) {
    log.info(
      `WARN n8n listens on all interfaces (n8n.listenAddress is ${ALL_INTERFACES}): anyone who ` +
        `can reach port ${ctx.cfg.n8n.port} talks to n8n without TLS; restrict that port with ` +
        "the host firewall",
    );
  }
  // Preflight read the state file already, so this cannot fail here.
  if (!ctx.cfg.qdrant && await ctx.state.has("qdrant")) {
    log.info(
      "note: n8c installed qdrant on this host earlier, but the config has no qdrant block; " +
        "install leaves qdrant, its data and its unit as they are (it never removes them) and " +
        "status and backup no longer cover it",
    );
  }
  if (!ctx.cfg.nginx && await ctx.state.has("nginx")) {
    log.info(
      "note: n8c installed nginx on this host earlier, but the config has no nginx block; " +
        "install leaves nginx and its n8n vhost as they are (it never removes them) and status " +
        "no longer checks them",
    );
  }

  let reports;
  try {
    const steps = [...await renameSteps(ctx), ...(opts.steps ?? installSteps(ctx))];
    reports = await runSteps(steps, { dryRun: opts.dryRun, log });
  } catch (e) {
    if (!(e instanceof StepError)) throw e;
    const detail = e.message.slice(e.step.length + 2);
    log.error(`install failed at step "${e.step}": ${detail}`);
    return 1;
  }
  const count = (o: string) => reports.filter((r) => r.outcome === o).length;
  if (opts.dryRun) {
    log.info(
      `dry run: ${count("would-apply")} steps would run, ${count("skipped")} already done`,
    );
    return 0;
  }
  log.info(`install: ${count("applied")} steps applied, ${count("skipped")} already done`);
  log.info("status:");
  const code = await runStatus(
    ctx.runner,
    ctx.cfg,
    { json: false, now: ctx.now(), afterInstall: true },
    (line) => log.info(line),
  );
  if (code !== 0) log.error("install finished, but the status report has failures");
  return code;
}
