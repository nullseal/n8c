import { PermissionDeniedError } from "./errors.ts";
import type { Runner } from "./runner.ts";

/**
 * Where n8c ctl keeps its things on a host. Up to 0.11.0 they had the name n8nctl, the program that
 * `n8c ctl` came from. `install` renames them (`commands/rename.ts`); until then every command finds
 * each one where it is (`place`).
 */
export const CONFIG_DIR = "/etc/n8c";
export const STATE_DIR = "/var/lib/n8c";
export const LOG_DIR = "/var/log/n8c";

/** The folders, in the order in which `install` renames them. */
export const FOLDERS = [CONFIG_DIR, STATE_DIR, LOG_DIR] as const;
export type Folder = (typeof FOLDERS)[number];

export const oldFolder = (dir: Folder) => dir.replace(/n8c$/, "n8nctl");

/** Whether the folder has something in it; "hidden" when only root can see that. */
async function look(runner: Runner, dir: string): Promise<boolean | "hidden"> {
  try {
    return (await runner.listDir(dir)).length > 0;
  } catch (e) {
    if (e instanceof PermissionDeniedError) return "hidden";
    throw e;
  }
}

/** Whether the old name is only a link to the new folder, or the other way round. */
async function sameFolder(runner: Runner, dir: Folder): Promise<boolean> {
  const real = async (path: string) => {
    const res = await runner.run("readlink", ["-f", path]);
    return res.code === 0 ? res.stdout.trim() : path;
  };
  return await real(oldFolder(dir)) === await real(dir);
}

/** Whether there is a folder under the old name; a link of the operator's to the new one is none. */
export async function hasOldFolder(runner: Runner, dir: Folder): Promise<boolean> {
  return await runner.exists(oldFolder(dir)) && !(await sameFolder(runner, dir));
}

/** Whether the folder is there with something in it, also when only root can see what. */
export const hasContent = async (runner: Runner, dir: string): Promise<boolean> =>
  await look(runner, dir) !== false;

/**
 * The place of one folder: the new one, or the old one while only that has something in it. Both with
 * something is an error: which one is right is the operator's to say.
 */
export async function place(runner: Runner, dir: Folder): Promise<string> {
  const old = oldFolder(dir);
  const inOld = await look(runner, old);
  if (inOld === false) return dir;
  const inNew = await look(runner, dir);
  if (inNew === false) return old;
  // Neither can be seen: the read that follows says that it needs root.
  if (inOld === "hidden" && inNew === "hidden") return dir;
  if (await sameFolder(runner, dir)) return dir;
  throw new Error(
    `both ${old} and ${dir} have something in them; n8c uses one of the two (${old} is the name up to ` +
      "0.11.0) and never merges them. Compare them, put what this host needs into one, and move the " +
      `other away, for example: mv -T ${old} ${old}.kept`,
  );
}

/**
 * The folder for the logs. Unlike the config and the state, logs under both names stop only `install`: one
 * run of 0.11.0 on a renamed host is enough to make the old folder again, and must not end the backups.
 * `both` says it then.
 */
export async function logPlace(runner: Runner): Promise<{ dir: string; both: string | null }> {
  try {
    return { dir: await place(runner, LOG_DIR), both: null };
  } catch (e) {
    return { dir: LOG_DIR, both: (e as Error).message };
  }
}

/** Where a path below one of the new folders is now; any other path is as given. */
export async function inPlace(runner: Runner, path: string): Promise<string> {
  const dir = FOLDERS.find((d) => path.startsWith(`${d}/`));
  return dir ? await place(runner, dir) + path.slice(dir.length) : path;
}

/** The folder that `install` renames and that `text` names a path in, also in its middle, or null. */
export function renamedFolder(text: string): Folder | null {
  return FOLDERS.find((d) => text.includes(`${oldFolder(d)}/`)) ?? null;
}

/** The path as it is after the rename. */
export function afterRename(path: string): string {
  const dir = FOLDERS.find((d) => path.startsWith(`${oldFolder(d)}/`));
  return dir ? dir + path.slice(oldFolder(dir).length) : path;
}

/** A text that n8c wrote up to 0.11.0, with today's names; a path of the program n8nctl is no name of n8c's. */
export const newWords = (text: string) =>
  text.replaceAll("/etc/n8nctl/", `${CONFIG_DIR}/`).replaceAll(/(?<!\/bin\/)n8nctl/g, "n8c ctl");

/**
 * Whether a file differs from `want` only by the old name in its comments (`#`): the service that read
 * it need not start again for the new text.
 */
export function onlyNameDiffers(have: string | null, want: string): boolean {
  return have !== null && have !== want && have.replaceAll(/^\s*#.*$/gm, newWords) === want;
}

/**
 * Messages name the new folders. On a host that `install` has not renamed yet, this puts in the place
 * where each one is, so that nobody is sent to a folder that n8c does not read there.
 */
export async function namesHere(runner: Runner): Promise<(text: string) => string> {
  const old: Folder[] = [];
  for (const dir of FOLDERS) {
    if (await hasContent(runner, oldFolder(dir)) && !(await hasContent(runner, dir))) old.push(dir);
  }
  return (text) =>
    old.reduce((t, dir) => t.replaceAll(new RegExp(`${dir}(?![\\w-])`, "g"), oldFolder(dir)), text);
}
