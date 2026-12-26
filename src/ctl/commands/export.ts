/**
 * `n8c ctl export`: a backup of an n8n that somebody installed by hand, in the format of `n8c ctl backup`,
 * so that `n8c ctl restore` takes it on a host that `n8c ctl install` set up. It reads the old host as
 * `adopt` and `discover` do, and changes nothing there but the folder it writes: n8n runs on.
 *
 * A restore puts /etc/n8n and /var/lib/n8n of the backup in place of the host's own, and sets the role's
 * password to the one in the restored env file. So the export holds what those two folders would hold here
 * if n8c ran this n8n: the key file, the env file that `install` would write from the config that
 * `discover` prints, and n8n's `.n8n` folder. No config is asked for, because all of that is known from
 * the running n8n.
 */
import { posix } from "node:path";
import { type Action, ActionError, runActions } from "../core/action.ts";
import { ALL_INTERFACES, DEFAULT_LISTEN_ADDRESS, valueProblem } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { usedKb } from "../core/disk.ts";
import { withoutAdvice } from "../core/extra-env.ts";
import type { Proc } from "../core/host-probe.ts";
import type { Runner } from "../core/runner.ts";
import { OPERATOR_SECRETS_PATH } from "../core/secrets.ts";
import { type BackupFile, backupFolderName, backupSummary, type Manifest } from "../modules/backup.ts";
import { N8N_HOME } from "../modules/n8n.ts";
import { archiveForeignN8nFiles } from "../modules/n8n-backup.ts";
import { type DumpFacts, dumpDatabase, dumpFacts, preRestoreName } from "../modules/postgres.ts";
import { type EnvConfig, n8nEnv } from "../templates/n8n.ts";
import {
  addressChanges,
  dataFolder,
  databasePlaceProblems,
  keyOf,
  modeProblems,
  movePath,
  notKept,
  type Old,
  passwordOf,
  pathsIn,
  readOld,
  real,
  relativeSettings,
  runningProblems,
  type SettingsPlan,
  settingsPlan,
  under,
  userOf,
} from "./adopt-preflight.ts";
import { backupFrame, isRoot, spaceProblems } from "./backup.ts";
import { discover, type Draft, type Field } from "./discover.ts";
import { restoreStamp } from "./restore.ts";

/** The default `backup.directory`, so that a host that is wiped but for this folder has it in place. */
export const DEFAULT_OUTPUT = "/var/backups/n8n";
const DATA = `${N8N_HOME}/.n8n`;
const FILES: BackupFile[] = ["db.dump", "etc-n8n.tar.gz", "var-lib-n8n.tar.gz"];
/** The Postgres that Ubuntu 22.04 and 24.04 have, on which `install` sets up n8n. */
const UBUNTU_POSTGRES = { oldest: 14, newest: 16 };

export interface ExportOptions {
  dryRun: boolean;
  /** Absolute: the folder in which the export makes its own. */
  output: string;
  /** n8c's own version. */
  version: string;
}

/** What export needs of a context: it has no config and no state file. */
type ExportContext = Pick<InstallContext, "runner" | "log" | "now">;

interface ExportPlan {
  found: string[];
  settings: SettingsPlan;
  /** Why settings in `settings.dropped` cannot be kept. */
  refused: string[];
  warnings: string[];
  /** Names of the settings that belong into the secrets file of the new host. */
  secretNames: string[];
  n8nVersion: string;
  /** The database and its role as they are here. */
  source: EnvConfig["postgres"];
  password: string;
  database: DumpFacts;
  /** What the new host's config must say, as far as the export depends on it. */
  cfg: EnvConfig;
  files: { source: string; key: string; env: string };
}

/** The value of a field, unless it is still open. */
const valueOf = (f: Field) => f.state === "open" ? undefined : f.value;

/** `n8n.smtp` from discover's fields; null when one of them is open, as the env file has all or none. */
function smtpOf(smtp: Draft["n8n"]["smtp"]): EnvConfig["n8n"]["smtp"] | null {
  if (smtp === null) return undefined;
  const values = Object.fromEntries(Object.entries(smtp).map(([k, f]) => [k, valueOf(f)]));
  if (Object.values(values).includes(undefined)) return null;
  return values as EnvConfig["n8n"]["smtp"];
}

/** The names under which n8n's database and role are restored: their own when the config takes them. */
function namesFor(source: EnvConfig["postgres"], now: Date): EnvConfig["postgres"] {
  const fits = (key: "database" | "user") => valueProblem(["postgres", key], source[key]) === null;
  let database = fits("database") ? source.database : "n8n";
  try {
    // restore keeps the database that is there under a longer name, which must fit too.
    preRestoreName(database, restoreStamp(now));
  } catch {
    database = "n8n";
  }
  return { database, user: fits("user") ? source.user : "n8n_user" };
}

/** Without doubled slashes, but for those of an address. */
const oneSlash = (text: string) => text.replace(/(?<!:)\/{2,}/g, "/");

/** Settings for the TLS of the old Postgres, whose certificate and rules the new one does not have. */
const DATABASE_TLS = /^DB_POSTGRESDB_SSL(_|$)/;

/** n8n's settings that the env file template does not write, with paths into its old folder moved along. */
function extraOf(
  old: Old,
  folders: string[],
): { all: Record<string, string>; secret: Record<string, string>; moved: string[] } {
  const { values, secretNames, addressNames } = old.facts.extras;
  const all: Record<string, string> = {};
  const moved: string[] = [];
  for (const name of [...values.keys(), ...secretNames, ...addressNames].sort()) {
    if (DATABASE_TLS.test(name)) continue;
    const was = old.settings.get(name)!;
    const next = folders.reduce((text, folder) => movePath(text, folder, DATA), oneSlash(was));
    const moves = next !== oneSlash(was);
    all[name] = moves ? next : was;
    if (moves) moved.push(name);
  }
  const secret = Object.fromEntries(
    [...secretNames, ...addressNames].filter((n) => Object.hasOwn(all, n)).map((n) => [n, all[n]]),
  );
  return { all, secret, moved };
}

/** The symbolic links in n8n's folder that lead nowhere, or elsewhere, on another host. */
async function linksOut(runner: Runner, source: string): Promise<string[]> {
  // n8n writes meanwhile, so a file that find no longer finds is no failure.
  const res = await runner.run("find", [source, "-type", "l", "-printf", "%p\\t%l\\0"]);
  return res.stdout.split("\0").filter((l) => l !== "").flatMap((line) => {
    const tab = line.indexOf("\t");
    const [path, target] = [line.slice(0, tab), line.slice(tab + 1)];
    const stays = !target.startsWith("/") && under(posix.resolve(posix.dirname(path), target), source);
    return stays ? [] : [path];
  });
}

async function outputProblems(runner: Runner, dir: string, source: string | null): Promise<string[]> {
  if (!/^(\/[A-Za-z0-9._-]+)+$/.test(dir)) {
    return [`--output ${JSON.stringify(dir)}: use a folder whose path has only letters, digits, . _ - and /`];
  }
  if (source !== null && under(await real(runner, dir), source)) {
    return [`--output ${dir} is in n8n's own folder, which is exported; use another one`];
  }
  const st = await runner.stat(dir);
  if (st !== null && !st.isDirectory) return [`--output ${dir} is not a folder`];
  // Whoever owns a folder above it, or can write there, could put another folder in its place while root
  // writes. Links are asked for both ways: where they are and where they lead.
  for (let at = dir;; at = posix.dirname(at)) {
    const path = await runner.exists(at) ? await foreignAbove(runner, at) : null;
    if (path !== null) {
      return [
        `--output ${dir}: ${path}, and the export holds secrets; use a folder of root's own, below folders of ` +
        "root's own",
      ];
    }
    if (at === "/") return [];
  }
}

/** Why `dir` or a folder above it, links followed, is not root's alone; null when they all are. */
async function foreignAbove(runner: Runner, dir: string): Promise<string | null> {
  for (let at = await real(runner, dir);; at = posix.dirname(at)) {
    const st = await runner.stat(at);
    if (st !== null && st.owner !== "root") return `${at} belongs to ${st.owner}`;
    if (st !== null && st.mode & 0o022) return `${at} is a folder in which other users can write`;
    if (at === "/") return null;
  }
}

/** Reads the host and decides what the export holds. Read-only. */
async function exportPreflight(
  ctx: ExportContext,
  output: string,
): Promise<{ problems: string[]; plan?: ExportPlan }> {
  const { runner } = ctx;
  if (!(await isRoot(runner))) return { problems: ["export must run as root (use sudo)"] };
  const problems: string[] = [];
  const read = await readOld(runner, "export", problems);
  if (read === null) return { problems };
  const { old } = read;
  const { get, facts } = old;
  modeProblems(old, problems);
  const onPostgres = databasePlaceProblems(old, problems);
  const n8nVersion = runningProblems(old, problems);
  const password = onPostgres ? passwordOf(old, problems) : null;
  const runsAs = await userOf(runner, old.pid);
  const folder = await dataFolder(runner, old, runsAs, problems);
  const key = folder === null ? null : await keyOf(runner, old, folder.source, problems);
  if (folder && runsAs && folder.source !== `${folder.path}/.n8n`) {
    // Its user may have put the link there, and root would hand them what it leads to.
    const owner = (await runner.stat(folder.source))!.owner;
    if (owner !== runsAs.name) {
      problems.push(
        `${folder.path}/.n8n is a link to ${folder.source}, which belongs to ${owner} and not to ` +
          `${runsAs.name}, the user n8n runs as; export takes only n8n's own files`,
      );
    }
  }
  problems.push(...await outputProblems(runner, output, folder?.source ?? null));

  const draft = await discover(runner);
  const domain = valueOf(draft.n8n.domain);
  if (draft.n8n.domain.state === "open") {
    const { why } = draft.n8n.domain;
    problems.push(
      `${why.startsWith("found ") ? `n8n's domain: ${why}` : "no domain of n8n was found"}, and n8c ctl gives ` +
        "n8n the address https://<n8n.domain>/; set N8N_HOST in " +
        "n8n's settings to its host name, restart n8n and run export again",
    );
  }
  const source = {
    database: get("DB_POSTGRESDB_DATABASE") ?? "n8n",
    user: get("DB_POSTGRESDB_USER") ?? "postgres",
  };
  // Only a database in the right place is asked, and only a host that is fine otherwise for its sizes.
  if (problems.length > 0) return { problems };
  const database = await dumpFacts(runner, { postgres: source }, password!);
  problems.push(...database.problems);
  const name = backupFolderName(ctx.now(), n8nVersion!);
  if (await runner.exists(`${output}/${name}`)) problems.push(`${output}/${name} exists already; run export again`);
  if (problems.length > 0) return { problems };
  const { path: userFolder, source: data } = folder!;
  const filesKb = await usedKb(runner, data, true);
  problems.push(...await spaceProblems(runner, [[output, database.sizeKb + filesKb]], "an export"));
  if (problems.length > 0) return { problems };

  const extra = extraOf(old, [...new Set([`${userFolder}/.n8n`, data])].filter((f) => f !== DATA));
  const smtp = smtpOf(draft.n8n.smtp);
  const cfg: EnvConfig = {
    n8n: {
      version: n8nVersion!,
      domain: String(domain),
      port: facts.port,
      listenAddress: String(valueOf(draft.n8n.listenAddress) ?? DEFAULT_LISTEN_ADDRESS),
      env: Object.fromEntries(Object.entries(extra.all).filter(([n]) => !Object.hasOwn(extra.secret, n))),
      ...(smtp ? { smtp } : {}),
    },
    postgres: namesFor(source, ctx.now()),
  };
  const smtpPassword = smtp ? get("N8N_SMTP_PASS") ?? "" : undefined;
  const secrets = { key: key!, password: password!, smtpPassword };
  const env = n8nEnv(cfg, { dbPassword: password!, encryptionKey: key!, smtpPassword, extra: extra.secret });
  const settings = await settingsPlan(runner, cfg, old, userFolder, runsAs!.home, secrets, extra);
  const warnings = [
    ...nameWarnings(source, cfg.postgres),
    ...postgresWarnings(database.version),
    ...addressWarnings(old, cfg),
    ...(smtp === null
      ? ["n8n's SMTP settings are not in the export, as n8n's defaults fill in for some of them; complete " +
        "n8n.smtp in the new host's config, and the last step writes them"]
      : []),
    ...extra.moved.map((n) =>
      `${n} points into ${userFolder}/.n8n here, and into ${DATA} in the export; write it so in the new ` +
      "host's config too"
    ),
    ...serviceWarnings(old),
    ...await outsideWarnings(runner, extra.all),
    ...linkWarnings(await linksOut(runner, data), userFolder),
    ...qdrantWarnings(old.procs),
  ];
  const { refused } = facts.extras;
  const mb = (kb: number) => `${Math.ceil(kb / 1024)} MB`;
  return {
    problems,
    plan: {
      found: [
        `found n8n ${n8nVersion} (pid ${old.pid}), run as the user ${runsAs!.name}, from ${facts.packageDir}`,
        `found n8n's files in ${userFolder}/.n8n${data === `${userFolder}/.n8n` ? "" : `, a link to ${data}`} ` +
        `(${mb(filesKb)})`,
        `found the database ${source.database} (${mb(database.sizeKb)}) in Postgres ${database.version}, with ` +
        `the role ${source.user}`,
      ],
      settings,
      refused: [
        ...notKept(settings.dropped.filter((n) => !refused.some(([name]) => name === n))),
        ...refused.map(([n, why]) => `  ${n} cannot be kept: the config refuses it (${withoutAdvice(why)})`),
      ],
      warnings,
      secretNames: Object.keys(extra.secret).sort(),
      n8nVersion: n8nVersion!,
      source,
      password: password!,
      database,
      cfg,
      files: { source: data, key: key!, env },
    },
  };
}

function nameWarnings(source: EnvConfig["postgres"], next: EnvConfig["postgres"]): string[] {
  const names = [["database", source.database, next.database], ["database user", source.user, next.user]];
  return names.filter(([, was, is]) => was !== is).map(([what, was, is]) =>
    `the ${what} is ${was} here and ${is} in the export, as n8c ctl does not take that name; use ${is} in the ` +
    "new host's config"
  );
}

function postgresWarnings(version: string): string[] {
  const major = Number.parseInt(version, 10);
  if (major <= UBUNTU_POSTGRES.oldest) return [];
  return [
    `the dump is of Postgres ${major}, and restore cannot load it into an older one; install takes the ` +
    "Postgres of its Ubuntu: 14 on 22.04, 16 on 24.04" +
    (major > UBUNTU_POSTGRES.newest
      ? `. Neither fits: give the new host an apt source with Postgres ${major} before the install`
      : ", so use 24.04"),
  ];
}

function addressWarnings(old: Old, { n8n }: EnvConfig): string[] {
  return [
    ...addressChanges(n8n.domain, old).map(({ what, is, name }) =>
      `n8n's ${what} address is ${is} (${name}) here, and https://${n8n.domain}/ in the export: whoever calls ` +
      "the old one must learn the new one"
    ),
    ...([DEFAULT_LISTEN_ADDRESS, ALL_INTERFACES].includes(n8n.listenAddress) ? [] : [
      `n8n listens on ${n8n.listenAddress} here, and the export says so too: on a host with another address ` +
      "n8n does not get ready at the end of the restore; the last step then puts that right",
    ]),
  ];
}

/** Settings that only work with something of the old host's. */
function serviceWarnings({ settings, get }: Old): string[] {
  const tls = [...settings.keys()].filter((n) => DATABASE_TLS.test(n)).sort();
  return [
    ...(tls.length === 0 ? [] : [
      `${tls.join(", ")} ${tls.length === 1 ? "is" : "are"} not in the export: the new host's Postgres has another ` +
      "certificate, and n8n reaches it at 127.0.0.1; take them out of the new host's config and secrets file " +
      "too, or n8n does not start",
    ]),
    ...(get("N8N_RUNNERS_MODE") === "external"
      ? ["N8N_RUNNERS_MODE is external, and the task runners are a program of their own that is not in the " +
        "export: set them up on the new host, or take the setting out of its config"]
      : []),
  ];
}

async function outsideWarnings(runner: Runner, extra: Record<string, string>): Promise<string[]> {
  const paths = (await pathsIn(runner, extra)).filter((p) => !under(p.path, DATA)).map((p) => p.name);
  const names = [...new Set([...paths, ...relativeSettings(extra)])].sort();
  return names.length === 0 ? [] : [
    `${names.join(", ")} ${names.length === 1 ? "names a path" : "name paths"} outside n8n's folder, and what is ` +
    "there is not in the export: copy it yourself, for the user n8n",
  ];
}

function linkWarnings(links: string[], userFolder: string): string[] {
  if (links.length === 0) return [];
  // Quoted: the user n8n chose the names.
  const some = links.slice(0, 5).map((l) => JSON.stringify(l)).join(", ") + (links.length > 5 ? ` and ${links.length - 5} more` : "");
  return [
    `${links.length} symbolic link${links.length === 1 ? "" : "s"} in ${userFolder}/.n8n will not lead to the ` +
    `same place on the new host, and what is there is not in the export: ${some}; copy it yourself`,
  ];
}

function qdrantWarnings(procs: Proc[]): string[] {
  const pids = procs.filter((p) => /(^|\/)qdrant$/.test(p.args.split(/\s+/)[0])).map((p) => p.pid);
  return pids.length === 0 ? [] : [
    `a qdrant runs on this host (pid ${pids.join(", ")}): it is not in the export; move its collections with ` +
    "qdrant's own snapshots",
  ];
}

function planLines({ found, settings, refused, warnings }: ExportPlan): string[] {
  return [
    ...found,
    ...(settings.changed.length === 0
      ? []
      : ["settings that differ in the export (now -> in the export):", ...settings.changed.map((c) => `  ${c}`)]),
    `other settings in the export: ${settings.carried.join(", ") || "none"}`,
    `settings that n8n has now and that are not in the export: ${settings.dropped.join(", ") || "none"}`,
    ...refused,
    "nginx is not in the export",
    ...warnings.map((w) => `WARN ${w}`),
  ];
}

/** What to do with a complete export. */
function nextLines(plan: ExportPlan, folder: string, name: string): string[] {
  const { cfg, secretNames, n8nVersion } = plan;
  const secrets = [
    ...(cfg.n8n.smtp ? [`smtpPassword of ${OPERATOR_SECRETS_PATH}`] : []),
    ...(secretNames.length > 0 ? [`n8nEnv of ${OPERATOR_SECRETS_PATH}: ${secretNames.join(", ")}`] : []),
  ];
  return [
    `${folder} holds n8n's encryption key and its database password: keep it for root only, and delete the ` +
    "copies you no longer need",
    "next (docs/ctl/export.md):",
    "  1. here: sudo n8c ctl discover --output /root/n8c-config.yaml, and complete that config for the new " +
    `host, with n8n.version ${n8nVersion}, postgres.database ${cfg.postgres.database} and postgres.user ` +
    cfg.postgres.user,
    `     keep n8n.port ${cfg.n8n.port} and n8n.listenAddress ${cfg.n8n.listenAddress} until step 5 is done: ` +
    "restore asks n8n there whether it is ready; change them in the config before step 6",
    ...(secrets.length === 0 ? [] : [`     and put on the new host what discover leaves out, in ${secrets.join("; ")}`]),
    "  2. on the clean host, with that config: sudo n8c ctl install",
    `  3. copy ${folder} into the new host's backup.directory, as root:root, the folder 700 and its files 600`,
    "  4. stop n8n on this host before the next step, or both run every active workflow; what n8n wrote here " +
    "since the export is not in it",
    `  5. on the new host: sudo n8c ctl restore ${name}`,
    "  6. on the new host: sudo n8c ctl install once more, which writes n8n's settings from the config where " +
    "the export has others",
  ];
}

function exportActions(
  ctx: ExportContext,
  plan: ExportPlan,
  opts: ExportOptions,
  output: string,
): { name: string; actions: Action[]; manifest: Manifest; made: () => boolean } {
  const { runner } = ctx;
  const started = ctx.now();
  const name = backupFolderName(started, plan.n8nVersion);
  const folder = `${output}/${name}`;
  const manifest: Manifest = {
    formatVersion: 1,
    status: "incomplete",
    createdAt: started.toISOString(),
    n8nctlVersion: opts.version,
    n8nVersion: plan.n8nVersion,
    // The Node.js in root's PATH need not be the one that runs n8n, and that one may be a program of
    // another user, which root must not run to ask.
    nodeVersion: "unknown",
    postgresVersion: plan.database.version,
    qdrantVersion: "none",
    // The name it is restored under: restore compares it with the config.
    database: plan.cfg.postgres.database,
    // As preflight measured it a moment ago, with n8n running.
    databaseBytes: plan.database.sizeKb * 1024,
    n8nRunning: true,
    files: {},
    qdrantCollections: [],
    warnings: [],
  };
  const { begin, finish } = backupFrame(runner, output, name, manifest, FILES, ctx.now);
  let made = false;
  return {
    name,
    manifest,
    made: () => made,
    actions: [
      {
        ...begin,
        async run() {
          if (!(await runner.exists(output))) await runner.mkdir(output, { mode: 0o700, owner: "root:root" });
          if (!(await runner.exists(folder))) made = true;
          await begin.run();
        },
      },
      {
        name: "postgres: db.dump",
        run: () => dumpDatabase(runner, { postgres: plan.source }, `${folder}/db.dump`, plan.password, plan.database.bin),
      },
      {
        name: "n8n files: etc-n8n.tar.gz, var-lib-n8n.tar.gz",
        async run() {
          manifest.warnings.push(...await archiveForeignN8nFiles(runner, folder, plan.files));
        },
      },
      finish,
    ],
  };
}

/**
 * `n8c ctl export`: preflight, then the folder of a backup in `output`. Exit 0 when it is complete or was
 * only planned, 1 otherwise. A failed export is removed: nothing on this host would ever prune it, and it
 * holds secrets. One that was killed keeps its incomplete manifest, which `restore` refuses.
 */
export async function runExport(ctx: ExportContext, opts: ExportOptions): Promise<number> {
  const { runner, log } = ctx;
  const output = posix.normalize(opts.output).replace(/\/$/, "");
  const { problems, plan } = await exportPreflight(ctx, output);
  if (plan === undefined) {
    for (const p of problems) log.error(`preflight: ${p}`);
    log.error("export stopped before writing anything");
    return 1;
  }
  log.info("preflight passed");
  for (const l of planLines(plan)) log.info(l);
  const { name, actions, manifest, made } = exportActions(ctx, plan, opts, output);
  const folder = `${output}/${name}`;
  log.info(`export: ${folder}${opts.dryRun ? " (dry run)" : ""}`);
  try {
    await runActions(actions, { dryRun: opts.dryRun, log });
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    log.error(`export failed at "${e.action}": ${e.detail}`);
    if (made()) {
      try {
        await runner.remove(folder);
        log.error(`${folder} is removed; n8n runs as before`);
      } catch (e2) {
        log.error(
          `could not remove ${folder} (${(e2 as Error).message}): it is incomplete, which restore refuses, and ` +
            "it may hold secrets; delete it",
        );
      }
    }
    return 1;
  }
  if (opts.dryRun) {
    log.info("dry run: nothing written");
    return 0;
  }
  for (const w of manifest.warnings) log.info(`WARN ${w}`);
  const total = Object.values(manifest.files).reduce((n, f) => n + f!.size, 0);
  log.info(`backup holds: ${backupSummary(manifest)}`);
  log.info(`export complete: ${folder}, ${Math.ceil(total / 1048576)} MB; n8n runs as before`);
  for (const l of nextLines(plan, folder, name)) log.info(l);
  return 0;
}
