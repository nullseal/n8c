import { type Action, putBackLines } from "../core/action.ts";
import { type Config, qdrantOf } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { LONG_TIMEOUT_MS, sha256File } from "../core/disk.ts";
import { runChecked } from "../core/exec.ts";
import type { FetchOptions, FetchResult, Runner } from "../core/runner.ts";
import { readSecret } from "../core/secrets.ts";
import { waitReady } from "../core/systemd.ts";
import {
  QDRANT_BIN,
  QDRANT_CONFIG_PATH,
  QDRANT_ENV_PATH,
  QDRANT_HOME,
  QDRANT_KEY_PATH,
  QDRANT_SNAPSHOTS,
  QDRANT_STORAGE,
} from "../templates/qdrant.ts";

/** The transient unit that loads a full snapshot into an empty storage folder. */
export const RESTORE_UNIT = "n8nctl-qdrant-restore";

/** A call to the qdrant API with the key from QDRANT_KEY_PATH in the `api-key` header. */
async function api(
  runner: Runner,
  cfg: Config,
  method: NonNullable<FetchOptions["method"]>,
  path: string,
  timeoutMs = 30_000,
): Promise<FetchResult> {
  const key = await readSecret(runner, QDRANT_KEY_PATH);
  return await runner.fetch(`http://127.0.0.1:${qdrantOf(cfg).httpPort}${path}`, {
    method,
    headers: { "api-key": key },
    timeoutMs,
  });
}

function refused(what: string, res: FetchResult): Error {
  return new Error(
    res.status === 0
      ? `qdrant does not answer (${what})`
      : `qdrant answers HTTP ${res.status} to ${what}`,
  );
}

/** The names of qdrant's collections, sorted. */
export async function qdrantCollections(runner: Runner, cfg: Config): Promise<string[]> {
  const res = await api(runner, cfg, "GET", "/collections");
  if (res.status !== 200) throw refused("GET /collections", res);
  const names = (JSON.parse(res.body)?.result?.collections ?? []).map(
    (c: { name?: unknown }) => String(c.name),
  );
  return names.sort();
}

const SNAPSHOT_NAME = /^full-snapshot-([0-9-]+)\.snapshot$/;

/**
 * A full snapshot of every collection, taken through the API, moved into `file` (root:root 600)
 * and checked against the sha256 qdrant reports. A failure after qdrant wrote the snapshot asks
 * qdrant to delete it, so nothing is left in its snapshots folder. The small checksum files qdrant
 * leaves beside the full snapshot and the per-collection ones are removed too.
 */
export async function snapshotQdrant(
  runner: Runner,
  cfg: Config,
  file: string,
): Promise<{ collections: string[] }> {
  const collections = await qdrantCollections(runner, cfg);
  const res = await api(runner, cfg, "POST", "/snapshots?wait=true", LONG_TIMEOUT_MS);
  if (res.status !== 200) throw refused("POST /snapshots", res);
  const { name, checksum } = JSON.parse(res.body)?.result ?? {};
  const stamp = SNAPSHOT_NAME.exec(String(name))?.[1];
  if (stamp === undefined) throw new Error(`qdrant gave an unexpected snapshot name ${name}`);
  try {
    await runChecked(runner, "mv", [`${QDRANT_SNAPSHOTS}/${name}`, file], {
      timeoutMs: LONG_TIMEOUT_MS,
    });
    await runChecked(runner, "chmod", ["600", file]);
    await runChecked(runner, "chown", ["root:root", file]);
    const sum = await sha256File(runner, file);
    if (sum !== checksum) {
      throw new Error(`qdrant.snapshot has sha256 ${sum}, qdrant reported ${checksum}`);
    }
  } catch (e) {
    await api(runner, cfg, "DELETE", `/snapshots/${name}`).catch(() => {});
    throw e;
  } finally {
    await runner.remove(`${QDRANT_SNAPSHOTS}/${name}.checksum`).catch(() => {});
    await removeChecksumFiles(runner, collections, stamp);
  }
  return { collections };
}

async function removeChecksumFiles(
  runner: Runner,
  collections: string[],
  stamp: string,
): Promise<void> {
  for (const c of collections) {
    const dir = `${QDRANT_SNAPSHOTS}/${c}`;
    for (const n of await runner.listDir(dir).catch(() => [] as string[])) {
      if (n.startsWith(`${c}-`) && n.endsWith(`-${stamp}.snapshot.checksum`)) {
        await runner.remove(`${dir}/${n}`).catch(() => {});
      }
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

/**
 * The qdrant part of `restore`: stop qdrant; rename the storage folder aside and start from an
 * empty one; load the full snapshot through a transient unit that runs qdrant with
 * `--storage-snapshot` (as the qdrant user, which cannot read the backup folder, so from a copy
 * in its snapshots folder) until it lists exactly `collections`; stop it; start qdrant.
 * qdrant.service itself is never edited.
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
  const aside = `${QDRANT_STORAGE}.pre-restore-${ts}`;
  const copy = `${QDRANT_SNAPSHOTS}/n8nctl-restore-${ts}.snapshot`;
  const ready = async () =>
    (await runner.fetch(`http://127.0.0.1:${qdrantOf(cfg).httpPort}/readyz`, { timeoutMs: 5000 }))
      .status === 200;
  const want = [...collections].sort();

  const stopTransient = async () => {
    await runner.run("systemctl", ["stop", RESTORE_UNIT]);
    await runner.run("systemctl", ["reset-failed", RESTORE_UNIT]);
  };

  const keepStorage: Action = {
    name: `qdrant: keep ${QDRANT_STORAGE} as ${aside}, start from an empty one`,
    undo: putBackLines(QDRANT_STORAGE, aside),
    async run() {
      await runner.rename(QDRANT_STORAGE, aside);
      try {
        await runner.mkdir(QDRANT_STORAGE, { mode: 0o750, owner: "qdrant:qdrant" });
      } catch (e) {
        const why = (e as Error).message;
        try {
          if (await runner.exists(QDRANT_STORAGE)) await runner.remove(QDRANT_STORAGE);
          await runner.rename(aside, QDRANT_STORAGE);
        } catch (e2) {
          keepStorage.leftChanged = true;
          throw new Error(
            `${why}; then could not put ${QDRANT_STORAGE} back (${(e2 as Error).message}): it is ` +
              `kept as ${aside}`,
          );
        }
        throw new Error(`${why}; ${QDRANT_STORAGE} is as it was`);
      }
    },
  };

  return [
    {
      name: "qdrant: stop",
      undo: ["systemctl start qdrant"],
      leftChanged: true, // a stop that fails may still have stopped it
      run: async () => void await runChecked(runner, "systemctl", ["stop", "qdrant"]),
    },
    keepStorage,
    {
      name: "qdrant: load qdrant.snapshot",
      // A pattern, so that a unit that is not there is no error.
      undoIfKilled: [
        `systemctl stop '${RESTORE_UNIT}*'; systemctl reset-failed '${RESTORE_UNIT}*'`,
        `rm -f ${copy}`,
      ],
      async run() {
        await runChecked(runner, "cp", [file, copy], { timeoutMs: LONG_TIMEOUT_MS });
        try {
          await runChecked(runner, "chown", ["qdrant:qdrant", copy]);
          await runChecked(runner, "chmod", ["600", copy]);
          await runChecked(runner, "systemd-run", [
            `--unit=${RESTORE_UNIT}`,
            "--property=User=qdrant",
            "--property=Group=qdrant",
            `--property=EnvironmentFile=${QDRANT_ENV_PATH}`,
            `--property=WorkingDirectory=${QDRANT_HOME}`,
            QDRANT_BIN,
            "--config-path",
            QDRANT_CONFIG_PATH,
            "--storage-snapshot",
            copy,
          ]);
          let have: string[] = [];
          const loaded = await waitReady(async () => {
            if (!(await ready())) return false;
            have = await qdrantCollections(runner, cfg);
            return sameList(have, want);
          }, t);
          if (!loaded) {
            throw new Error(
              `qdrant did not load the snapshot within ${Math.round(t.timeoutMs / 1000)} s: ` +
                `it lists ${have.join(", ") || "no collections"}, want ${
                  want.join(", ") || "none"
                }` +
                `; see journalctl -u ${RESTORE_UNIT}`,
            );
          }
        } finally {
          await stopTransient();
          await runner.remove(copy).catch(() => {});
        }
      },
    },
    {
      name: "qdrant: start",
      // The storage must not be replaced under a running qdrant.
      undo: ["systemctl stop qdrant"],
      leftChanged: true,
      async run() {
        await runChecked(runner, "systemctl", ["start", "qdrant"]);
        if (!(await waitReady(ready, t))) {
          throw new Error(
            "qdrant did not become ready after the restore; see journalctl -u qdrant",
          );
        }
      },
    },
  ];
}
