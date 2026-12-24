import type { Runner } from "./runner.ts";
import { STATE_PATH } from "./state.ts";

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

const STATE_DIR = STATE_PATH.slice(0, STATE_PATH.lastIndexOf("/"));
/** One marker file per debt (folder root 700, files root 600), empty but for those three. */
export const PENDING_DIR = `${STATE_DIR}/pending`;

const marker = (what: Owed) => `${PENDING_DIR}/${what}`;

/** Record the debt. Call it before writing the file that causes it. */
export async function owe(runner: Runner, what: Owed, content = ""): Promise<void> {
  await runner.mkdir(STATE_DIR, { mode: 0o700, owner: "root:root" });
  await runner.mkdir(PENDING_DIR, { mode: 0o700, owner: "root:root" });
  await runner.writeFile(marker(what), content, { mode: 0o600, owner: "root:root" });
}

export function isOwed(runner: Runner, what: Owed): Promise<boolean> {
  return runner.exists(marker(what));
}

/** Clear the debt. Call it after the restart or reload succeeded. */
export async function settle(runner: Runner, what: Owed): Promise<void> {
  if (await runner.exists(marker(what))) await runner.remove(marker(what));
}
