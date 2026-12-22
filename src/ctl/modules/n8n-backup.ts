import { type Action, putBackLines } from "../core/action.ts";
import type { InstallContext } from "../core/context.ts";
import { LONG_TIMEOUT_MS } from "../core/disk.ts";
import { failure, lastLines, runChecked } from "../core/exec.ts";
import type { Runner } from "../core/runner.ts";

/** The n8n folders a backup holds, as archive name and path (relative to /). */
export const N8N_ARCHIVES: [string, string][] = [
  ["etc-n8n.tar.gz", "etc/n8n"],
  ["var-lib-n8n.tar.gz", "var/lib/n8n"],
];

/**
 * `tar -czf` of /etc/n8n and /var/lib/n8n into `folder` (names relative to /, owners kept by
 * name), each root:root 600 and listed once with `tar -tzf` to prove it reads. While n8n runs,
 * tar's exit 1 ("file changed as we read it") for /var/lib/n8n is a warning, returned; any other
 * failure throws.
 */
export async function archiveN8nFiles(
  runner: Runner,
  folder: string,
  n8nRunning: boolean,
): Promise<string[]> {
  const warnings: string[] = [];
  for (const [name, path] of N8N_ARCHIVES) {
    const file = `${folder}/${name}`;
    // `/.`: the folder's content, also where the folder is a symlink to another disk; tar would
    // store only the link.
    const args = ["-czf", file, "-C", "/", `${path}/.`];
    const res = await runner.run("tar", args, { timeoutMs: LONG_TIMEOUT_MS });
    const changedWhileRunning = res.code === 1 && !res.timedOut && n8nRunning &&
      path === "var/lib/n8n";
    if (changedWhileRunning) warnings.push(`${name}: ${lastLines(res.stderr, 3)}`);
    else if (res.code !== 0 || res.timedOut) throw new Error(failure("tar", args, res));
    await runChecked(runner, "chmod", ["600", file]);
    await runChecked(runner, "chown", ["root:root", file]);
    await runChecked(runner, "tar", ["-tzf", file], { timeoutMs: LONG_TIMEOUT_MS });
  }
  return warnings;
}

/**
 * One action per n8n folder: rename it to `<path>.pre-restore-<ts>` (when it exists), then unpack
 * its archive from `folder` into /. A failed unpack removes what it wrote and renames the folder
 * back; when that fails too, the action counts as changed (`leftChanged`). n8n must be stopped.
 */
export function restoreN8nFilesActions(ctx: InstallContext, folder: string, ts: string): Action[] {
  const { runner } = ctx;
  return N8N_ARCHIVES.map(([name, rel]) => {
    const path = `/${rel}`;
    const aside = `${path}.pre-restore-${ts}`;
    const action: Action = {
      name: `n8n files: keep ${path} as ${aside}, unpack ${name}`,
      undo: putBackLines(path, aside),
      async run() {
        const existed = await runner.exists(path);
        if (existed) await runner.rename(path, aside);
        else {
          // Without a kept copy a line that deletes could not tell a first run from a second.
          action.undo = [`# ${path} was not there before; delete it by hand if you do not want it`];
        }
        try {
          await runChecked(runner, "tar", ["-xzpf", `${folder}/${name}`, "-C", "/"], {
            timeoutMs: LONG_TIMEOUT_MS,
          });
        } catch (e) {
          // Put the folder back as it was, so the failed action leaves nothing to undo.
          const why = (e as Error).message;
          try {
            if (await runner.exists(path)) await runner.remove(path);
            if (existed) await runner.rename(aside, path);
          } catch (e2) {
            action.leftChanged = true;
            const reason = (e2 as Error).message;
            throw new Error(
              existed
                ? `${why}; then could not put ${path} back (${reason}): it is kept as ${aside}`
                : `${why}; then could not remove ${path} (${reason})`,
            );
          }
          throw new Error(`${why}; ${path} is as it was`);
        }
      },
    };
    return action;
  });
}
