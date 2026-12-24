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
    // `/.`: the folder's content, also where the folder is a symlink to another disk; tar would
    // store only the link.
    const args = ["-czf", `${folder}/${name}`, "-C", "/", `${path}/.`];
    warnings.push(...await archive(runner, args, n8nRunning && path === "var/lib/n8n"));
  }
  return warnings;
}

/** `tar` with `args`, which begin with `-czf <file>`, and what `archiveN8nFiles` says about the file. */
async function archive(runner: Runner, args: string[], mayChange: boolean): Promise<string[]> {
  const file = args[1];
  const res = await runner.run("tar", args, { timeoutMs: LONG_TIMEOUT_MS });
  const changed = res.code === 1 && !res.timedOut && mayChange;
  if (!changed && (res.code !== 0 || res.timedOut)) throw new Error(failure("tar", args, res));
  await checkArchive(runner, file);
  return changed ? [`${file.slice(file.lastIndexOf("/") + 1)}: ${lastLines(res.stderr, 3)}`] : [];
}

async function checkArchive(runner: Runner, file: string): Promise<void> {
  await runChecked(runner, "chmod", ["600", file]);
  await runChecked(runner, "chown", ["root:root", file]);
  await runChecked(runner, "tar", ["-tzf", file], { timeoutMs: LONG_TIMEOUT_MS });
}

/**
 * The id beside a name in an archive for another host: tar takes the name there, and the id only when
 * the name is unknown. That of `nobody`, so that it never gives a file to a real user.
 */
const NO_ID = 65534;

/**
 * The two archives for an n8n that n8c did not install, as `archiveN8nFiles` would write them on a host of
 * n8c's: /etc/n8n with the key and the env file, and /var/lib/n8n with `source`, n8n's `.n8n` folder, all
 * of it the user n8n's. n8n runs meanwhile. The key and the env file stand in a folder of their own below
 * `folder` until they are archived.
 */
export async function archiveForeignN8nFiles(
  runner: Runner,
  folder: string,
  n8n: { source: string; key: string; env: string },
): Promise<string[]> {
  const staging = `${folder}/staging`;
  const [[etc], [data]] = N8N_ARCHIVES;
  const secret = { mode: 0o600, owner: "root:root" };
  for (const [, path] of N8N_ARCHIVES) {
    await runner.mkdir(`${staging}/${path}`, { mode: 0o750, owner: "root:root" });
  }
  await runner.writeFile(`${staging}/etc/n8n/encryption-key`, `${n8n.key}\n`, secret);
  await runner.writeFile(`${staging}/etc/n8n/n8n.env`, n8n.env, secret);
  // The folder is the group n8n's and the files are not, and tar has one owner per call.
  const plain = `${folder}/${etc.replace(/\.gz$/, "")}`;
  const owner = (user: string, group: string) => [`--owner=${user}`, `--group=${group}`];
  await runChecked(runner, "tar", [
    ...["-cf", plain, ...owner("root:0", `n8n:${NO_ID}`), "--no-recursion", "-C", staging, "etc/n8n/."],
  ]);
  await runChecked(runner, "tar", [
    ...["-rf", plain, ...owner("root:0", "root:0"), "-C", staging],
    ...["etc/n8n/./encryption-key", "etc/n8n/./n8n.env"],
  ]);
  await runChecked(runner, "gzip", [plain]);
  await checkArchive(runner, `${folder}/${etc}`);
  const warnings = await archive(runner, [
    ...["-czf", `${folder}/${data}`, ...owner(`n8n:${NO_ID}`, `n8n:${NO_ID}`)],
    // S: what a symbolic link points at stays as it is.
    "--transform=s,^\\.\\(/\\|$\\),var/lib/n8n/.n8n\\1,S",
    ...["-C", staging, "var/lib/n8n/.", "-C", n8n.source, "."],
  ], true);
  await runner.remove(staging);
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
