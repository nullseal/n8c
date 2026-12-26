import { type Action, ActionError, type ActionWatch, runActions } from "../core/action.ts";
import { ConfigEditError, setN8nVersion, writeN8nVersion } from "../core/config-edit.ts";
import type { InstallContext } from "../core/context.ts";
import { BACKUP_NAME, backupSummary, listBackups, type Manifest, readManifest } from "../modules/backup.ts";
import {
  installedN8nVersion,
  N8N_PACKAGE_JSON,
  n8nPackageAction,
  npmSpaceNeeds,
} from "../modules/n8n.ts";
import {
  installedNode,
  type NodeRequirement,
  pickNodeMajor,
  readNodeRequirement,
  satisfies,
} from "../modules/system.ts";
import { isRoot } from "./backup.ts";
import {
  keptLines,
  newerVersion,
  reportRestoreFailure,
  restoreDataActions,
  restorePreflight,
  restoresQdrant,
  restoreStamp,
  startN8nAction,
  stopAndHoldN8nAction,
} from "./restore.ts";
import { runStatus } from "./status.ts";
import { LONG_READY_TIMEOUT_MS } from "./upgrade.ts";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export interface RollbackPlan {
  problems: string[];
  notes: string[];
  /** The backup to go back to, once it is known. */
  name?: string;
  manifest?: Manifest;
  /** The n8n version installed now; null when it cannot be read. */
  installed?: string | null;
  /** The rollback reinstalls n8n (the installed version differs from the backup's). */
  packageChange?: boolean;
  /** The rollback writes n8n.version into the config. */
  configChange?: boolean;
}

/** `engines.node` of the installed n8n, from its package.json. */
async function installedNodeRequirement(ctx: InstallContext): Promise<NodeRequirement> {
  let range: unknown;
  try {
    range = JSON.parse(await ctx.runner.readFile(N8N_PACKAGE_JSON))?.engines?.node;
  } catch (e) {
    throw new Error(`cannot read engines.node from ${N8N_PACKAGE_JSON}: ${message(e)}`);
  }
  if (typeof range !== "string") {
    throw new Error(`cannot read engines.node from ${N8N_PACKAGE_JSON}: it is missing`);
  }
  return { range, major: pickNodeMajor(range) };
}

async function completeBackups(ctx: InstallContext): Promise<string> {
  const all = await listBackups(ctx.runner, ctx.cfg.backup.directory);
  return all.filter((b) => b.manifest?.status === "complete").map((b) => b.name).join(", ") ||
    "none";
}

/**
 * Everything that must hold before a rollback changes anything (phase 4 plan, decisions 12
 * and 13): the backup (by default the one of the last upgrade) passes restore's preflight
 * against the n8n version it brings back, that version is not newer than the installed one,
 * the installed Node.js suits it, the npm registry has it (only when the package changes),
 * there is disk for the package and the restore, and the config can take the version.
 * Read-only, apart from the npm registry.
 */
export async function rollbackPreflight(
  ctx: InstallContext,
  requested: string | null,
): Promise<RollbackPlan> {
  const { runner, cfg } = ctx;
  const dir = cfg.backup.directory;
  if (!(await isRoot(runner))) {
    return { problems: ["rollback must run as root (use sudo)"], notes: [] };
  }
  let name = requested;
  if (name === null) {
    let last;
    try {
      last = await ctx.state.lastUpgrade();
    } catch (e) {
      return { problems: [message(e)], notes: [] };
    }
    const nameOne = "name the backup to go back to (sudo n8c ctl rollback BACKUP)";
    if (last === null) {
      return {
        problems: [
          `no upgrade is recorded on this host; ${nameOne}; complete backups: ` +
          await completeBackups(ctx),
        ],
        notes: [],
      };
    }
    if (!(await runner.stat(`${dir}/${last.backup}`))?.isDirectory) {
      return {
        problems: [
          `${last.backup}, the backup of the last upgrade (${last.from} -> ${last.to}), is not ` +
          `in ${dir}; ${nameOne}; complete backups: ${await completeBackups(ctx)}`,
        ],
        notes: [],
      };
    }
    name = last.backup;
  }

  // The version to go back to; restorePreflight reports an unreadable manifest.
  let target: string | undefined;
  if (BACKUP_NAME.test(name)) {
    try {
      target = (await readManifest(runner, `${dir}/${name}`)).n8nVersion;
    } catch {
      target = undefined;
    }
  }
  const installed = await installedN8nVersion(runner);
  const packageChange = target !== undefined && installed !== target;
  let extraNeeds: [string, number][] = [];
  if (packageChange) {
    try {
      extraNeeds = await npmSpaceNeeds(runner);
    } catch (e) {
      return { problems: [`cannot check the free disk: ${message(e)}`], notes: [], name };
    }
  }
  const restore = await restorePreflight(ctx, name, {
    dbOnly: false,
    n8nVersion: target,
    extraNeeds,
    what: "the rollback",
  });
  if (!restore.manifest) return { problems: restore.problems, notes: restore.notes, name };
  const manifest = restore.manifest;
  const v = manifest.n8nVersion;
  const problems = [...restore.problems];
  const notes = [
    `${name} was taken at ${manifest.createdAt}: what ` +
    `${restoresQdrant(cfg, manifest) ? "n8n and qdrant" : "n8n"} stored after that is lost`,
    ...restore.notes,
  ];

  if (newerVersion(v, installed)) {
    problems.push(
      `${name} is of n8n ${v}, newer than the installed ${installed}; to move to a newer ` +
        `n8n, run \`n8c ctl upgrade ${v}\``,
    );
  } else {
    try {
      const req = packageChange
        ? await readNodeRequirement(runner, v)
        : await installedNodeRequirement(ctx);
      const cur = await installedNode(runner);
      if (cur === null) {
        problems.push("Node.js is not installed; run `n8c ctl install` first");
      } else if (cur.v[0] !== req.major || !satisfies(cur.v, req.range)) {
        problems.push(
          `n8n ${v} needs Node.js ${req.major} (${req.range}), but Node.js ${cur.text} is ` +
            "installed; a rollback leaves Node.js as it is",
        );
      }
    } catch (e) {
      problems.push(message(e));
    }
  }
  const configChange = cfg.n8n.version !== v;
  if (configChange) {
    try {
      setN8nVersion(await runner.readFile(ctx.configPath), v);
    } catch (e) {
      const why = e instanceof ConfigEditError ? e.message : message(e);
      problems.push(`cannot write n8n.version into ${ctx.configPath}: ${why}`);
    }
  }
  return { problems, notes, name, manifest, installed, packageChange, configChange };
}

/**
 * `n8c ctl rollback [BACKUP]` (phase 4 plan, decisions 12 to 14): preflight, then stop n8n,
 * reinstall the backup's n8n version when it differs, write it into the config, restore the
 * data as `restore` does, start n8n and wait up to 30 minutes, mark the last upgrade as rolled
 * back and print the status report. Nothing is deleted: what is replaced is kept under a
 * `pre_restore` name. A failure prints what `restore` prints.
 */
export async function runRollback(
  ctx: InstallContext,
  requested: string | null,
  opts: {
    dryRun: boolean;
    n8nReadyTimeoutMs?: number;
    watch?: ActionWatch;
    /** For tests: npm's tries. */
    npm?: { attempts: number; retryDelayMs: number };
  },
): Promise<number> {
  const { runner, cfg, log } = ctx;
  const plan = await rollbackPreflight(ctx, requested);
  if (plan.name !== undefined && plan.manifest !== undefined) {
    log.info(`rollback to n8n ${plan.manifest.n8nVersion} from ${plan.name}`);
  }
  for (const n of plan.notes) log.info(`NOTE ${n}`);
  if (plan.problems.length > 0) {
    for (const p of plan.problems) log.error(`preflight: ${p}`);
    log.error("rollback stopped before changing anything");
    return 1;
  }
  log.info("preflight passed");
  const name = plan.name!;
  const manifest = plan.manifest!;
  const v = manifest.n8nVersion;
  const folder = `${cfg.backup.directory}/${name}`;
  const ts = restoreStamp(ctx.now());

  const pkg = plan.packageChange
    ? n8nPackageAction(ctx, v, plan.installed ?? null, opts.npm)
    : null;
  const changes: Action[] = pkg ? [pkg] : [];
  if (plan.configChange) {
    changes.push({
      name: `config: n8n.version ${v} in ${ctx.configPath}`,
      undo: [`# in ${ctx.configPath}, set n8n.version back to ${cfg.n8n.version}`],
      run: () => writeN8nVersion(runner, ctx.configPath, v),
    });
  }
  changes.push(...restoreDataActions(ctx, folder, manifest, ts, { dbOnly: false }));
  const actions: Action[] = [
    stopAndHoldN8nAction(ctx, {
      command: "rollback",
      backup: name,
      ts,
      dbOnly: false,
      qdrant: restoresQdrant(cfg, manifest),
    }, changes),
    ...changes,
    startN8nAction(ctx, opts.n8nReadyTimeoutMs ?? LONG_READY_TIMEOUT_MS),
  ];

  if (opts.dryRun) {
    log.info(`rollback from ${folder} (dry run)`);
    log.info(`backup holds: ${backupSummary(manifest)}`);
    await runActions(actions, { dryRun: true, log });
    log.info("dry run: nothing changed");
    return 0;
  }
  log.info(`rollback from ${folder}`);
  log.info(`backup holds: ${backupSummary(manifest)}`);
  try {
    await runActions(actions, { dryRun: false, log, watch: opts.watch });
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    const changed = [...e.done];
    // npm that fails part-way may leave another package than the one before.
    if (pkg && e.action === pkg.name && (await installedN8nVersion(runner)) !== plan.installed) {
      changed.push(pkg);
    }
    await reportRestoreFailure(ctx, "rollback", e, changed);
    return 1;
  }

  let code = 0;
  try {
    const last = await ctx.state.lastUpgrade();
    if (last !== null && last.backup === name) {
      await ctx.state.setLastUpgrade({ ...last, rolledBackAt: ctx.now().toISOString() });
    }
  } catch (e) {
    log.error(`could not record the rollback in the state file: ${message(e)}`);
    code = 1;
  }
  log.info(`rollback complete: n8n ${v} from ${name}`);
  for (const l of await keptLines(ctx, ts, false)) log.info(l);
  log.info("status:");
  // The config as the run left it: setN8nVersion proved the file now parses to this.
  const after = { ...cfg, n8n: { ...cfg.n8n, version: v } };
  const status = await runStatus(
    runner,
    after,
    { json: false, now: ctx.now() },
    (l) => log.info(l),
  );
  return Math.max(code, status);
}
