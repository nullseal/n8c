import type { Runner } from "./runner.ts";
import { place, STATE_DIR } from "./places.ts";

/**
 * Restarts and reloads that a run owes a service. A step that writes a file a
 * running service only reads at start records the debt here before the write;
 * the step that restarts or reloads the service settles it afterwards. So a run
 * that dies in between (crash, Ctrl-C, a failed later step) leaves the debt on
 * disk, and the next run's check sees it, although the file itself is current.
 *
 * Three are debts of another kind: `restore`, the end of a restore or rollback (see `unfinished.ts`),
 * and `adopt` and `adopt-qdrant`, the end of an adoption (see `adoption.ts`).
 */
export type Owed = "n8n-restart" | "qdrant-restart" | "nginx-reload" | "restore" | "adopt" | "adopt-qdrant";

/** One marker file per debt (folder root 700, files root 600), empty but for those three. */
export const PENDING_DIR = `${STATE_DIR}/pending`;

/** The file of one debt, in the state folder where that is now (`places.ts`). */
export async function marker(runner: Runner, what: Owed): Promise<string> {
  return `${await place(runner, STATE_DIR)}/pending/${what}`;
}

/** Record the debt. Call it before writing the file that causes it. */
export async function owe(runner: Runner, what: Owed, content = ""): Promise<void> {
  const dir = await place(runner, STATE_DIR);
  await runner.mkdir(dir, { mode: 0o700, owner: "root:root" });
  await runner.mkdir(`${dir}/pending`, { mode: 0o700, owner: "root:root" });
  await runner.writeFile(`${dir}/pending/${what}`, content, { mode: 0o600, owner: "root:root" });
}

export async function isOwed(runner: Runner, what: Owed): Promise<boolean> {
  return await runner.exists(await marker(runner, what));
}

/** Clear the debt. Call it after the restart or reload succeeded. */
export async function settle(runner: Runner, what: Owed): Promise<void> {
  const path = await marker(runner, what);
  if (await runner.exists(path)) await runner.remove(path);
}
