import { type CheckItem, item } from "../core/check.ts";
import { ALL_INTERFACES, type Config } from "../core/config.ts";
import { adoptionLines } from "../core/adoption.ts";
import { logPlace } from "../core/places.ts";
import type { Runner } from "../core/runner.ts";
import { hasUnfinished } from "../core/unfinished.ts";
import { backupChecks } from "../modules/backup.ts";
import { n8nChecks } from "../modules/n8n.ts";
import { nginxChecks } from "../modules/nginx.ts";
import { postgresChecks } from "../modules/postgres.ts";
import { qdrantChecks } from "../modules/qdrant.ts";
import { handQdrantChecks } from "../modules/qdrant-target.ts";
import { oldNames } from "./rename.ts";
import { portChecks, type PortSpec, resourceChecks } from "../modules/system.ts";

/** Run one group of checks; an unexpected error becomes one failed item for the group. */
async function group(name: string, checks: () => Promise<CheckItem[]>): Promise<CheckItem[]> {
  try {
    return await checks();
  } catch (e) {
    return [item(name, false, `cannot check: ${e instanceof Error ? e.message : String(e)}`)];
  }
}

/**
 * Every check of the host, in report order. Read-only. Without the `nginx` block there are
 * no nginx checks and no checks of ports 80 and 443: an nginx on another host is in front.
 * Without the `qdrant` block there are no qdrant checks and no checks of its ports;
 * `backup.qdrant` adds whether that qdrant runs, is ready and can be restored.
 */
export async function collectStatus(runner: Runner, cfg: Config, now: Date): Promise<CheckItem[]> {
  const ports: PortSpec[] = [
    { port: cfg.n8n.port, label: "n8n", loopbackOnly: true, address: cfg.n8n.listenAddress },
    ...(cfg.qdrant
      ? [
        { port: cfg.qdrant.httpPort, label: "qdrant http", loopbackOnly: true },
        { port: cfg.qdrant.grpcPort, label: "qdrant grpc", loopbackOnly: true },
      ]
      : []),
    { port: 5432, label: "postgres", loopbackOnly: true },
  ];
  if (cfg.nginx) {
    ports.push(
      { port: 80, label: "http", loopbackOnly: false },
      { port: 443, label: "https", loopbackOnly: false },
    );
  }
  return [
    // Only when there is one, so the report of a normal host stays as it is.
    ...await group("unfinished restore", async () =>
      await hasUnfinished(runner)
        ? [item(
          "unfinished restore",
          false,
          "n8n is kept from starting; `sudo n8c ctl install --dry-run` says what to do",
        )]
        : []),
    ...await group("unfinished adopt", async () => {
      // The words of the commands that refuse over it.
      const lines = await adoptionLines(runner, cfg.backup.directory);
      return lines === null ? [] : [item("unfinished adopt", false, lines[0])];
    }),
    // A warning: install puts it right, and everything works until then.
    ...await group("old names", async () => {
      const old = await oldNames(runner);
      if (old.length === 0) return [];
      const both = (await logPlace(runner)).both;
      const next = `${old.join(", ")}; the next \`sudo n8c ctl install\` renames them to n8c's`;
      return [{ ...item("old names", false, both ?? next), warning: true }];
    }),
    ...await group("n8n", () => n8nChecks(runner, cfg)),
    ...await group("postgres", () => postgresChecks(runner)),
    ...(cfg.qdrant ? await group("qdrant", () => qdrantChecks(runner, cfg)) : []),
    ...(cfg.backup.qdrant
      ? await group("qdrant", () => handQdrantChecks(runner, cfg))
      : []),
    ...(cfg.nginx ? await group("nginx", () => nginxChecks(runner)) : []),
    ...await group("ports", () => portChecks(runner, ports)),
    ...await group("resources", () => resourceChecks(runner, cfg.system.swapSize !== 0)),
    ...await group("backup", () => backupChecks(runner, cfg, now)),
  ];
}

/** What the config allows but an operator should know: printed as WARN, never a failure. */
export function configWarnings(cfg: Config): string[] {
  return cfg.n8n.listenAddress === ALL_INTERFACES
    ? [`n8n listens on all interfaces (n8n.listenAddress is ${ALL_INTERFACES})`]
    : [];
}

/**
 * Right after install the backup timer has never run, so "no backups" is
 * expected there: install's final report shows it as a warning. Any other
 * backup problem, and "no backups" in a plain `status`, is a failure.
 */
function noBackupYet(c: CheckItem): boolean {
  return c.name === "newest backup" && c.detail === "no backups";
}

/**
 * Print the report. Returns the exit code: 0 when every check passed, else 1.
 * `afterInstall` is install's final report (see `noBackupYet`).
 */
export async function runStatus(
  runner: Runner,
  cfg: Config,
  opts: { json: boolean; now: Date; afterInstall?: boolean },
  out: (line: string) => void,
): Promise<number> {
  const checks = await collectStatus(runner, cfg, opts.now);
  const early = (c: CheckItem) => opts.afterInstall === true && noBackupYet(c);
  const warn = (c: CheckItem) => !c.ok && (c.warning === true || early(c));
  const failed = checks.filter((c) => !c.ok && !warn(c)).length;
  const notes = configWarnings(cfg);
  const warnings = checks.filter(warn).length + notes.length;
  if (opts.json) {
    out(JSON.stringify({ ok: failed === 0, checks, warnings: notes }, null, 2));
  } else {
    for (const c of checks) {
      const detail = !c.ok && early(c) ? "no backups yet; the backup timer has not run" : c.detail;
      out(`${warn(c) ? "WARN" : c.ok ? "OK  " : "FAIL"} ${c.name.padEnd(26)} ${detail}`);
    }
    for (const n of notes) out(`WARN ${"n8n listen address".padEnd(26)} ${n}`);
    const note = warnings > 0 ? `, ${warnings} warning${warnings > 1 ? "s" : ""}` : "";
    out(failed === 0 ? `all checks passed${note}` : `${failed} of ${checks.length} checks failed`);
  }
  return failed === 0 ? 0 : 1;
}
