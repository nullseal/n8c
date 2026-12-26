import { type Action, ActionError, type ActionWatch, runActions } from "../core/action.ts";
import { ConfigEditError, setN8nVersion, writeN8nVersion } from "../core/config-edit.ts";
import type { InstallContext } from "../core/context.ts";
import type { UpgradeRecord } from "../core/state.ts";
import type { Step } from "../core/step.ts";
import { compareVersions, n8nTooOld, OLDEST_N8N, parseVersion } from "../core/version.ts";
import {
  installedN8nVersion,
  N8N_PACKAGE_JSON,
  n8nEnvAction,
  N8nNotReady,
  n8nPackageAction,
  npmSpaceNeeds,
} from "../modules/n8n.ts";
import { backupSummary } from "../modules/backup.ts";
import { schemaDumpCheck } from "../modules/postgres.ts";
import { qdrantRestoreWarnings } from "../modules/qdrant-target.ts";
import {
  installedNode,
  nodeUpdateAction,
  readNodeRequirement,
  satisfies,
} from "../modules/system.ts";
import {
  backupActions,
  backupReadiness,
  backupSpaceNeeds,
  restoreNeedsNow,
  isRoot,
  spaceProblems,
} from "./backup.ts";
import { installSteps, preflight as installPreflight } from "./install.ts";
import { startN8nAction, stopN8nAction } from "./restore.ts";
import { runStatus } from "./status.ts";

/** An upgrade or rollback waits this long for n8n: a new version migrates its database first. */
export const LONG_READY_TIMEOUT_MS = 30 * 60_000;

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/** "30 minutes", or seconds below a minute. */
function duration(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} s`;
}

export interface UpgradePlan {
  problems: string[];
  notes: string[];
  /** The installed n8n version, once it is known. */
  from?: string;
  /** Set when the target's Node.js range is known. */
  node?: { range: string; major: number; update: boolean };
}

/**
 * Decision 3 of the phase 4 plan: install's preflight passes and every install step is done,
 * which is to say `install --dry-run` would change nothing. One line per problem.
 */
export async function hostProblems(
  ctx: InstallContext,
  steps: Step[] = installSteps(ctx),
): Promise<string[]> {
  const pre = await installPreflight(ctx);
  if (pre.length > 0) return pre;
  const problems: string[] = [];
  for (const step of steps) {
    try {
      const r = await step.check();
      if (r.state === "needed" && !r.nameOnly) {
        problems.push(`install step "${step.name}" is not done: ${r.reason}`);
      }
    } catch (e) {
      problems.push(`install step "${step.name}": ${message(e)}`);
    }
  }
  if (problems.length > 0) {
    problems.push(
      "the host does not match the config; run `n8c ctl install` first " +
        "(`n8c ctl install --dry-run` shows what it would change)",
    );
  }
  return problems;
}

/**
 * A rollback restores the backup that the upgrade writes, and installs the old n8n again: it needs
 * room for that after the backup is there. One line per file system that lacks it. Never throws.
 */
async function rollbackRoomWarnings(ctx: InstallContext): Promise<string[]> {
  try {
    const needs = [
      ...await backupSpaceNeeds(ctx),
      ...await restoreNeedsNow(ctx),
      ...await npmSpaceNeeds(ctx.runner),
    ];
    return (await spaceProblems(ctx.runner, needs, "the rollback"))
      .map((p) => `the upgrade can run, but a rollback afterwards would not fit: ${p}`);
  } catch {
    return [];
  }
}

/** The problems of `target` against the installed `from` (decision 2). */
function targetProblems(from: string, target: string, allowMajor: boolean): string[] {
  const a = parseVersion(from);
  const b = parseVersion(target);
  if (b === null) return [`${target} is not an exact version like 2.50.16`];
  if (a === null) return [`cannot read the installed n8n version ${JSON.stringify(from)}`];
  const order = compareVersions(b, a);
  if (order === 0) return [`n8n ${target} is installed already`];
  if (order < 0) {
    return [
      `n8n ${target} is older than the installed ${from}; to go back to an earlier version ` +
      "with the data it had, use `n8c ctl rollback`",
    ];
  }
  if (n8nTooOld(target)) return [`n8n ${target} is older than ${OLDEST_N8N}, the oldest n8n that n8c ctl supports`];
  if (b[0] !== a[0] && !allowMajor) {
    return [
      `n8n ${target} is a new major version (${from} is installed); read n8n's release notes ` +
      `for ${b[0]}.0, then run again with --allow-major`,
    ];
  }
  return [];
}

/**
 * Everything that must hold before an upgrade to `target` changes anything (decision 2), in
 * order; a check that needs an earlier one's result is skipped when that one failed. Reads
 * only, apart from the npm registry. `steps` replaces the install steps, for tests only.
 */
export async function upgradePreflight(
  ctx: InstallContext,
  target: string,
  opts: { allowMajor: boolean; steps?: Step[] },
): Promise<UpgradePlan> {
  const { runner, cfg } = ctx;
  if (!(await isRoot(runner))) {
    return { problems: ["upgrade must run as root (use sudo)"], notes: [] };
  }
  try {
    if (!(await ctx.state.has("n8n"))) {
      return { problems: ["n8n was not installed by n8c on this host"], notes: [] };
    }
  } catch (e) {
    return { problems: [message(e)], notes: [] };
  }
  const from = await installedN8nVersion(runner);
  if (from === null) {
    return {
      problems: [
        `cannot read the installed n8n version from ${N8N_PACKAGE_JSON}; ` +
        "run `n8c ctl rollback` to put back the n8n of a backup",
      ],
      notes: [],
    };
  }
  if (cfg.n8n.version !== from) {
    return {
      problems: [
        `n8n.version in ${ctx.configPath} is ${cfg.n8n.version}, but n8n ${from} is ` +
        `installed; set it back to ${from} (upgrade writes the new version there itself)`,
      ],
      notes: [],
      from,
    };
  }

  const problems: string[] = [];
  const notes: string[] = [];
  const plan: UpgradePlan = { problems, notes, from };
  const bad = targetProblems(from, target, opts.allowMajor);
  problems.push(...bad);
  if (bad.length === 0) {
    try {
      const req = await readNodeRequirement(runner, target);
      const cur = await installedNode(runner);
      if (cur === null) {
        problems.push("Node.js is not installed; run `n8c ctl install` first");
      } else if (cur.v[0] !== req.major) {
        problems.push(
          `n8n ${target} needs Node.js ${req.major} (${req.range}), but Node.js ${cur.text} is ` +
            "installed; switching Node.js majors is not supported by this n8c",
        );
      } else {
        const update = !satisfies(cur.v, req.range);
        plan.node = { ...req, update };
        if (update) {
          notes.push(
            `Node.js ${cur.text} does not satisfy ${req.range}: the upgrade brings it to the ` +
              `newest ${req.major}.x first`,
          );
        }
      }
    } catch (e) {
      problems.push(message(e));
    }
  }

  problems.push(...await hostProblems(ctx, opts.steps));
  const ready = await backupReadiness(ctx);
  problems.push(...ready);
  if (ready.length === 0) {
    try {
      await schemaDumpCheck(runner, cfg);
    } catch (e) {
      problems.push(`pg_dump --schema-only as ${cfg.postgres.user} fails: ${message(e)}`);
    }
    try {
      const needs = [...await backupSpaceNeeds(ctx), ...await npmSpaceNeeds(runner)];
      problems.push(...await spaceProblems(runner, needs, "the upgrade"));
    } catch (e) {
      problems.push(`cannot check the free disk: ${message(e)}`);
    }
  }
  try {
    setN8nVersion(await runner.readFile(ctx.configPath), target);
  } catch (e) {
    const why = e instanceof ConfigEditError ? e.message : message(e);
    problems.push(`cannot write n8n.version into ${ctx.configPath}: ${why}`);
  }
  return plan;
}

/** Records how the upgrade ended; a state file that cannot be written does not end the run. */
async function recordResult(ctx: InstallContext, r: UpgradeRecord): Promise<void> {
  try {
    await ctx.state.setLastUpgrade({ ...r, finishedAt: ctx.now().toISOString() });
  } catch (e) {
    ctx.log.error(`could not record the upgrade's result in the state file: ${message(e)}`);
  }
}

/**
 * `n8c ctl upgrade VERSION` (phase 4 plan, decisions 2 to 11): preflight, then stop n8n, back
 * up, record the upgrade, bring Node.js up within its major when needed, install the new n8n
 * in place, write the version into the config, write n8n's env file for the new version when
 * that changes it (across 2.30.0), start n8n and wait up to 30 minutes, and print
 * the status report. A failure prints what changed and, once n8n itself changed, the rollback
 * command; nothing is undone automatically.
 */
export async function runUpgrade(
  ctx: InstallContext,
  target: string,
  opts: {
    allowMajor: boolean;
    dryRun: boolean;
    version: string;
    n8nReadyTimeoutMs?: number;
    watch?: ActionWatch;
    /** For tests: install steps, npm's tries. */
    steps?: Step[];
    npm?: { attempts: number; retryDelayMs: number };
  },
): Promise<number> {
  const { runner, cfg, log } = ctx;
  const plan = await upgradePreflight(ctx, target, opts);
  log.info(`upgrade n8n ${plan.from ?? "(unknown)"} -> ${target}`);
  for (const n of plan.notes) log.info(`NOTE ${n}`);
  if (plan.problems.length > 0) {
    for (const p of plan.problems) log.error(`preflight: ${p}`);
    log.error("upgrade stopped before changing anything");
    return 1;
  }
  log.info("preflight passed");
  for (const w of await rollbackRoomWarnings(ctx)) log.info(`WARN ${w}`);
  for (const w of await qdrantRestoreWarnings(ctx)) log.info(`WARN ${w}`);
  const from = plan.from!;
  const node = plan.node!;

  const backup = await backupActions(ctx, { version: opts.version, n8nRunning: false });
  const record: UpgradeRecord = {
    from,
    to: target,
    backup: backup.name,
    startedAt: ctx.now().toISOString(),
    result: "running",
  };
  const stateAction: Action = {
    name: `state: upgrade ${from} -> ${target}, backup ${backup.name}`,
    run: () => ctx.state.setLastUpgrade(record),
  };
  const nodeAction = node.update ? nodeUpdateAction(ctx, node.major, node.range) : null;
  const packageAction = n8nPackageAction(ctx, target, from, opts.npm);
  // Across 2.30.0 the webhook address changes its variable; install would ask for this next.
  const envAction = n8nEnvAction(ctx, target);
  const actions: Action[] = [
    stopN8nAction(ctx),
    ...backup.actions,
    stateAction,
    ...(nodeAction ? [nodeAction] : []),
    packageAction,
    {
      name: `config: n8n.version ${target} in ${ctx.configPath}`,
      run: () => writeN8nVersion(runner, ctx.configPath, target),
    },
    ...(envAction ? [envAction] : []),
    startN8nAction(ctx, opts.n8nReadyTimeoutMs ?? LONG_READY_TIMEOUT_MS),
  ];

  if (opts.dryRun) {
    log.info(`upgrade plan, backup ${backup.folder} (dry run)`);
    await runActions(actions, { dryRun: true, log });
    log.info("dry run: nothing changed");
    return 0;
  }
  try {
    await runActions(actions, { dryRun: false, log, watch: opts.watch });
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    const recorded = e.done.includes(stateAction);
    const cause = e.cause;
    if (cause instanceof N8nNotReady && cause.kind === "timeout") {
      // Not a failure yet: the record stays "running" until the operator decides.
      log.error(
        `n8n ${target} is installed and still migrating the database: not ready after ` +
          `${duration(opts.n8nReadyTimeoutMs ?? LONG_READY_TIMEOUT_MS)}, and the unit still ` +
          "runs. Follow it with `journalctl -u n8n -f`, run `n8c ctl status` once it is ready, " +
          "and roll back (sudo n8c ctl rollback) only if it does not become ready",
      );
      return 1;
    }
    log.error(`upgrade failed at "${e.action}": ${e.detail}`);
    if (recorded) await recordResult(ctx, { ...record, result: "failed" });

    const restart = async (what: string) => {
      const start = await runner.run("systemctl", ["start", "n8n"]);
      log.error(
        start.code === 0
          ? `${what}; n8n was started again`
          : `${what}, but n8n did not start again: run systemctl start n8n`,
      );
    };
    if (!recorded) {
      // Stopped at the stop, in the backup or at the state record: n8n is as it was.
      await restart("nothing was changed");
      if (backup.manifest.status !== "complete" && await runner.exists(backup.folder)) {
        log.error(`backup incomplete: ${backup.folder}`);
      }
      return 1;
    }
    // An action ran when it finished, or when it threw (a stop by a signal comes before it).
    const ran = (a: Action) => e.done.includes(a) || (e.action === a.name && cause !== undefined);
    const packageUntouched = !e.done.includes(packageAction) &&
      (await installedN8nVersion(runner)) === from;
    if (packageUntouched) {
      const nodeTouched = nodeAction !== null && ran(nodeAction);
      await restart(
        `n8n ${from} is unchanged; what changed: the backup ${backup.name}` +
          (nodeTouched ? " and perhaps Node.js (see node --version)" : ""),
      );
      return 1;
    }
    log.error("changed so far:");
    for (const a of e.done) log.error(`  ${a.name}`);
    if (!e.done.includes(packageAction)) log.error(`  ${packageAction.name} (part of it)`);
    log.error(
      `to go back to n8n ${from} with the data of ${backup.name}, run: sudo n8c ctl rollback`,
    );
    return 1;
  }

  await recordResult(ctx, { ...record, result: "complete" });
  log.info(`backup holds: ${backupSummary(backup.manifest)}`);
  log.info(`upgrade complete: n8n ${target} (was ${from}); backup ${backup.name}`);
  log.info("status:");
  // The config as the run left it: setN8nVersion proved the file now parses to this.
  const after = { ...cfg, n8n: { ...cfg.n8n, version: target } };
  return await runStatus(runner, after, { json: false, now: ctx.now() }, (l) => log.info(l));
}
