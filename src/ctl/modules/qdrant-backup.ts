import { type Action, putBackLines } from "../core/action.ts";
import type { Config } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { LONG_TIMEOUT_MS, sha256File } from "../core/disk.ts";
import { runChecked } from "../core/exec.ts";
import type { FetchResult, Runner } from "../core/runner.ts";
import { waitReady } from "../core/systemd.ts";
import { qdrantApi, qdrantReadyz, type QdrantTarget, qdrantTarget } from "./qdrant-target.ts";

/** The transient unit that loads a full snapshot into an empty storage folder. */
export const RESTORE_UNIT = "n8nctl-qdrant-restore";

/** The config's qdrant, for the code that only runs with one. */
function targetOf(cfg: Config): QdrantTarget {
  const q = qdrantTarget(cfg);
  if (!q) throw new Error("the config has no qdrant block");
  return q;
}

function refused(what: string, res: FetchResult): Error {
  return new Error(
    res.status === 0
      ? `qdrant does not answer (${what})`
      : `qdrant answers HTTP ${res.status} to ${what}`,
  );
}

/** The names of the collections of the config's qdrant, sorted. */
export const qdrantCollections = (runner: Runner, cfg: Config): Promise<string[]> =>
  collectionsOf(runner, targetOf(cfg));

export async function collectionsOf(runner: Runner, q: QdrantTarget): Promise<string[]> {
  const res = await qdrantApi(runner, q, "GET", "/collections");
  if (res.status !== 200) throw refused("GET /collections", res);
  const names = (JSON.parse(res.body)?.result?.collections ?? []).map(
    (c: { name?: unknown }) => String(c.name),
  );
  return names.sort();
}

const SNAPSHOT_NAME = /^full-snapshot-([0-9-]+)\.snapshot$/;
/** The time in the name of the checksum file of a collection's snapshot. */
const CHECKSUM_STAMP = /-(\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2})\.snapshot\.checksum$/;

/** `takeSnapshot` of the config's qdrant. */
export const snapshotQdrant = (
  runner: Runner,
  cfg: Config,
  file: string,
): Promise<{ collections: string[] }> => takeSnapshot(runner, targetOf(cfg), file);

/**
 * A full snapshot of every collection, taken through the API, moved into `file` (root:root 600)
 * and checked against the sha256 qdrant reports. A failure after qdrant wrote the snapshot asks
 * qdrant to delete it, so nothing is left in its snapshots folder. The small checksum files qdrant
 * leaves beside the full snapshot and the per-collection ones are removed too.
 */
export async function takeSnapshot(
  runner: Runner,
  q: QdrantTarget,
  file: string,
): Promise<{ collections: string[] }> {
  const collections = await collectionsOf(runner, q);
  const res = await qdrantApi(runner, q, "POST", "/snapshots?wait=true", LONG_TIMEOUT_MS);
  if (res.status !== 200) throw refused("POST /snapshots", res);
  const { name, checksum } = JSON.parse(res.body)?.result ?? {};
  const stamp = SNAPSHOT_NAME.exec(String(name))?.[1];
  if (stamp === undefined) throw new Error(`qdrant gave an unexpected snapshot name ${name}`);
  try {
    if (q.foreign && !(await runner.exists(`${q.snapshots}/${name}`))) {
      throw new Error(`qdrant wrote ${name}, but it is not in ${q.snapshots}; ${q.wrongSnapshots}`);
    }
    await runChecked(runner, "mv", [`${q.snapshots}/${name}`, file], {
      timeoutMs: LONG_TIMEOUT_MS,
    });
    await runChecked(runner, "chmod", ["600", file]);
    await runChecked(runner, "chown", ["root:root", file]);
    const sum = await sha256File(runner, file);
    if (sum !== checksum) {
      throw new Error(`qdrant.snapshot has sha256 ${sum}, qdrant reported ${checksum}`);
    }
  } catch (e) {
    await qdrantApi(runner, q, "DELETE", `/snapshots/${name}`).catch(() => {});
    throw e;
  } finally {
    await runner.remove(`${q.snapshots}/${name}.checksum`).catch(() => {});
    await removeChecksumFiles(runner, q.snapshots, collections, stamp);
  }
  return { collections };
}

async function removeChecksumFiles(
  runner: Runner,
  snapshots: string,
  collections: string[],
  stamp: string,
): Promise<void> {
  for (const c of collections) {
    const dir = `${snapshots}/${c}`;
    for (const n of await runner.listDir(dir).catch(() => [] as string[])) {
      // qdrant names a collection's snapshot when it writes it, which for a large collection is
      // well after it named the full one: every checksum file from `stamp` on is of this run. The
      // stamps sort as text.
      const at = n.startsWith(`${c}-`) ? CHECKSUM_STAMP.exec(n)?.[1] : undefined;
      if (at !== undefined && at >= stamp) await runner.remove(`${dir}/${n}`).catch(() => {});
    }
  }
}

export interface QdrantRestoreTimings {
  /** How long the load and the start may take. Default 10 minutes. */
  timeoutMs?: number;
  intervalMs?: number;
}

const sameList = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

const listed = (have: string[], want: string[]) =>
  `lists ${have.join(", ") || "no collections"}, want ${want.join(", ") || "none"}`;

/** Stops a transient unit and forgets it, so that its name is free again. */
export async function stopTransient(runner: Runner, unit: string): Promise<void> {
  await runner.run("systemctl", ["stop", unit]);
  await runner.run("systemctl", ["reset-failed", unit]);
}

/** The shell lines for what a kill in the middle of `loadSnapshot` leaves. */
const loadLeftovers = (copy: string) => [
  // A pattern, so that a unit that is not there is no error.
  `systemctl stop '${RESTORE_UNIT}*'; systemctl reset-failed '${RESTORE_UNIT}*'`,
  `rm -f ${copy}`,
];

/**
 * Loads the full snapshot `file` into the empty storage of `q`, whose own unit is stopped: a transient unit
 * runs qdrant with `--storage-snapshot` until it lists exactly the collections in `want` (sorted). qdrant's
 * user cannot read the backup folder, so it reads `copy`, a path in its snapshots folder.
 */
export async function loadSnapshot(
  runner: Runner,
  q: QdrantTarget,
  file: string,
  want: string[],
  copy: string,
  t: { timeoutMs: number; intervalMs: number },
): Promise<void> {
  await runChecked(runner, "cp", [file, copy], { timeoutMs: LONG_TIMEOUT_MS });
  try {
    const loader = await q.loader(runner);
    await runChecked(runner, "chown", [loader.owner, copy]);
    await runChecked(runner, "chmod", ["600", copy]);
    await runChecked(runner, "systemd-run", [
      `--unit=${RESTORE_UNIT}`,
      ...loader.args,
      "--storage-snapshot",
      copy,
    ]);
    let have: string[] = [];
    let failed = false;
    const loaded = await waitReady(async () => {
      if ((await qdrantReadyz(runner, q)).status !== 200) {
        // It ended by itself: waiting longer brings nothing.
        failed = await hasFailed(runner, RESTORE_UNIT);
        return failed;
      }
      have = await collectionsOf(runner, q);
      return sameList(have, want);
    }, t);
    if (failed) throw new Error(`the qdrant that loads the snapshot failed; see journalctl -u ${RESTORE_UNIT}`);
    if (!loaded) {
      throw new Error(
        `qdrant did not load the snapshot within ${Math.round(t.timeoutMs / 1000)} s: it ` +
          `${listed(have, want)}; see journalctl -u ${RESTORE_UNIT}`,
      );
    }
  } finally {
    await stopTransient(runner, RESTORE_UNIT);
    await runner.remove(copy).catch(() => {});
  }
}

/** Whether a unit ended with an error. */
export async function hasFailed(runner: Runner, unit: string): Promise<boolean> {
  const { stdout } = await runner.run("systemctl", ["show", unit, "--property=ActiveState"]);
  return stdout.trim() === "ActiveState=failed";
}

/**
 * The qdrant part of `restore`: stop qdrant; rename the storage folder aside and start from an
 * empty one; load the full snapshot through a transient unit that runs qdrant with
 * `--storage-snapshot` (as qdrant's user, which cannot read the backup folder, so from a copy
 * in its snapshots folder) until it lists exactly `collections`; stop it; start qdrant.
 * qdrant's own unit is never edited.
 */
export function restoreQdrantActions(
  ctx: InstallContext,
  file: string,
  collections: string[],
  ts: string,
  timings: QdrantRestoreTimings = {},
): Action[] {
  const { runner, cfg } = ctx;
  const t = { timeoutMs: 10 * 60_000, intervalMs: 1000, ...timings };
  const q = targetOf(cfg);
  const { label, unit, storage } = q;
  const aside = `${storage}.pre-restore-${ts}`;
  const copy = `${q.snapshots}/n8nctl-restore-${ts}.snapshot`;
  const ready = async () => (await qdrantReadyz(runner, q)).status === 200;
  const want = [...collections].sort();

  const keepStorage: Action = {
    name: `${label}: keep ${storage} as ${aside}, start from an empty one`,
    undo: putBackLines(storage, aside),
    async run() {
      const folder = await q.newStorage(runner);
      await runner.rename(storage, aside);
      try {
        await runner.mkdir(storage, folder);
      } catch (e) {
        const why = (e as Error).message;
        try {
          if (await runner.exists(storage)) await runner.remove(storage);
          await runner.rename(aside, storage);
        } catch (e2) {
          keepStorage.leftChanged = true;
          throw new Error(
            `${why}; then could not put ${storage} back (${(e2 as Error).message}): it is ` +
              `kept as ${aside}`,
          );
        }
        throw new Error(`${why}; ${storage} is as it was`);
      }
    },
  };

  return [
    {
      name: `${label}: stop`,
      undo: [`systemctl start ${unit}`],
      leftChanged: true, // a stop that fails may still have stopped it
      run: async () => void await runChecked(runner, "systemctl", ["stop", unit]),
    },
    keepStorage,
    {
      name: `${label}: load qdrant.snapshot`,
      undoIfKilled: loadLeftovers(copy),
      run: () => loadSnapshot(runner, q, file, want, copy, t),
    },
    {
      name: `${label}: start`,
      // The storage must not be replaced under a running qdrant.
      undo: [`systemctl stop ${unit}`],
      leftChanged: true,
      async run() {
        await runChecked(runner, "systemctl", ["start", unit]);
        let have: string[] | null = null;
        const started = await waitReady(async () => {
          if (!(await ready())) return false;
          // n8c's own unit and loader read the same config; the operator's could differ in a setting.
          if (!q.foreign) return true;
          have = await qdrantCollections(runner, cfg);
          return sameList(have, want);
        }, t);
        if (started) return;
        throw new Error(
          have === null
            ? `${label} did not become ready after the restore; see journalctl -u ${unit}`
            : `${label} runs, but ${listed(have, want)}: it does not use ${storage} as the qdrant ` +
              `that loaded the snapshot did; see journalctl -u ${unit}`,
        );
      },
    },
  ];
}
