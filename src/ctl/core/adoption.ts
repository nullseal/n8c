import { flush } from "./disk.ts";
import { PermissionDeniedError } from "./errors.ts";
import { isOwed, marker, owe, PENDING_DIR, settle } from "./pending.ts";
import { logPlace } from "./places.ts";
import type { Runner } from "./runner.ts";
import { type Adoption, isAdoption, isQdrantAdoption, type QdrantAdoption } from "./state.ts";

/**
 * The mark of an adoption that has begun and has not finished: a file in the pending folder, as
 * `unfinished.ts` keeps one for a restore. It is a sibling of that one and no part of it, because the
 * two must do opposite things to n8n: a restore holds n8n back with a drop-in until the data is whole,
 * while an adoption never touches the old data, so the old n8n may run at any time and nothing here
 * may keep it from starting.
 */
export const ADOPT_MARK = `${PENDING_DIR}/adopt`;
/** The same for the adoption of a qdrant, which runs after n8n's and on its own on a host that is n8c's. */
export const QDRANT_ADOPT_MARK = `${PENDING_DIR}/adopt-qdrant`;

/** The folder of the marks, where it is now. */
async function marksFolder(runner: Runner): Promise<string> {
  const mark = await marker(runner, "adopt");
  return mark.slice(0, mark.lastIndexOf("/"));
}

/** Writes the mark, on disk before it returns: what follows must not outlive it in a power cut. */
export async function markAdoption(runner: Runner, a: Adoption): Promise<void> {
  await owe(runner, "adopt", `${JSON.stringify(a, null, 2)}\n`);
  await flush(runner, [await marker(runner, "adopt"), await marksFolder(runner)]);
}

/**
 * Removes the mark, the last thing a run or a way back does. A flush that fails is no failure of either:
 * a mark that came back in a power cut only asks for a run that finds everything done.
 */
export async function clearAdoptionMark(runner: Runner): Promise<void> {
  await settle(runner, "adopt");
  await flush(runner, [await marksFolder(runner)]).catch(() => {});
}

/** Whether an adoption is recorded as unfinished; false when only root could tell. */
export async function hasUnfinishedAdoption(runner: Runner): Promise<boolean> {
  try {
    return await isOwed(runner, "adopt");
  } catch (e) {
    if (e instanceof PermissionDeniedError) return false;
    throw e;
  }
}

/** The unfinished adoption, `"unreadable"`, or null when there is none. */
export async function unfinishedAdoption(runner: Runner): Promise<Adoption | "unreadable" | null> {
  if (!(await hasUnfinishedAdoption(runner))) return null;
  try {
    const a: unknown = JSON.parse(await runner.readFile(await marker(runner, "adopt")));
    return isAdoption(a) ? a : "unreadable";
  } catch (e) {
    if (e instanceof SyntaxError) return "unreadable";
    throw e;
  }
}

export async function markQdrantAdoption(runner: Runner, a: QdrantAdoption): Promise<void> {
  await owe(runner, "adopt-qdrant", `${JSON.stringify(a, null, 2)}\n`);
  await flush(runner, [await marker(runner, "adopt-qdrant"), await marksFolder(runner)]);
}

export async function clearQdrantAdoptionMark(runner: Runner): Promise<void> {
  await settle(runner, "adopt-qdrant");
  await flush(runner, [await marksFolder(runner)]).catch(() => {});
}

/** As `unfinishedAdoption`, for a qdrant. */
export async function unfinishedQdrantAdoption(
  runner: Runner,
): Promise<QdrantAdoption | "unreadable" | null> {
  try {
    if (!(await isOwed(runner, "adopt-qdrant"))) return null;
    const a: unknown = JSON.parse(await runner.readFile(await marker(runner, "adopt-qdrant")));
    return isQdrantAdoption(a) ? a : "unreadable";
  } catch (e) {
    if (e instanceof PermissionDeniedError) return null; // only root could tell
    if (e instanceof SyntaxError) return "unreadable";
    throw e;
  }
}

/** Ahead of a second run or an undo: every program of a run has a session of its own. */
export const STILL_RUNNING = "a program that the run started may still run; wait until this prints " +
  "nothing: pgrep -af '[n]pm install|[c]p -a --|[p]g_dump|[a]pt-get|[c]hown -Rh'";

/** What an operator does about a mark that nobody can read. */
export async function unreadableAdoptionLines(runner: Runner, backupDirectory: string): Promise<string[]> {
  const mark = await marker(runner, "adopt");
  return [
    `an adopt has not finished, and its record ${mark} cannot be read`,
    `the newest ${backupDirectory}/adopt-<time> holds a copy of the record from the start of the run ` +
    "(adopt.json), the old unit's files and a dump of the database; look at the newest adopt log in " +
    `${(await logPlace(runner)).dir} too`,
    `to go on, copy that adopt.json over ${mark} and run \`sudo n8c ctl adopt --undo\``,
  ];
}

export async function unreadableQdrantAdoptionLines(
  runner: Runner,
  backupDirectory: string,
): Promise<string[]> {
  const mark = await marker(runner, "adopt-qdrant");
  return [
    `an adopt of qdrant has not finished, and its record ${mark} cannot be read`,
    `the newest ${backupDirectory}/adopt-qdrant-<time> holds a copy of the record from the start of the ` +
    "run (adopt.json) and the old unit's files; the old qdrant's own data was not changed",
    `to go on, copy that adopt.json over ${mark} and run \`sudo n8c ctl adopt --undo\``,
  ];
}

/** `adoptionLines` for a qdrant. */
async function qdrantAdoptionLines(runner: Runner, backupDirectory: string): Promise<string[] | null> {
  const a = await unfinishedQdrantAdoption(runner);
  if (a === null) return null;
  if (a === "unreadable") return await unreadableQdrantAdoptionLines(runner, backupDirectory);
  return [
    a.undoing
      ? "an `adopt --undo` of qdrant has not finished; run `sudo n8c ctl adopt --undo` again to finish it, " +
        `or \`sudo n8c ctl adopt\` to ${
          a.finishedAt ? "stay with n8c ctl's qdrant" : "take qdrant over after all"
        }`
      : "an adopt of qdrant has not finished; run `sudo n8c ctl adopt` again to finish it, or " +
        "`sudo n8c ctl adopt --undo` to go back",
  ];
}

/** What every command but `adopt` says over an unfinished adoption; null when there is none. */
export async function adoptionLines(runner: Runner, backupDirectory: string): Promise<string[] | null> {
  const a = await unfinishedAdoption(runner);
  if (a === null) return await qdrantAdoptionLines(runner, backupDirectory);
  if (a === "unreadable") return await unreadableAdoptionLines(runner, backupDirectory);
  return [
    a.undoing
      ? "an `adopt --undo` has not finished; run `sudo n8c ctl adopt --undo` again to finish it, or " +
        `\`sudo n8c ctl adopt\` to ${a.finishedAt ? "stay with n8c ctl's n8n" : "take the host over after all"}`
      : "an adopt has not finished; run `sudo n8c ctl adopt` again to finish it, or " +
        "`sudo n8c ctl adopt --undo` to go back",
    STILL_RUNNING,
  ];
}
