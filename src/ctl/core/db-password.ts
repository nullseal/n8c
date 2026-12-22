import type { Runner } from "./runner.ts";
import { generateSecret } from "./secrets.ts";
import { NotFoundError } from "./errors.ts";

/** The n8n env file; the one place the n8n database password is stored. */
export const N8N_ENV_PATH = "/etc/n8n/n8n.env";
export const DB_PASSWORD_KEY = "DB_POSTGRESDB_PASSWORD";

/** The database password from the n8n env file, or null when the file or the key is missing. */
export async function readDbPassword(runner: Runner): Promise<string | null> {
  let text: string;
  try {
    text = await runner.readFile(N8N_ENV_PATH);
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
  for (const line of text.split("\n")) {
    const m = /^\s*DB_POSTGRESDB_PASSWORD=(.*)$/.exec(line);
    if (!m) continue;
    const value = m[1].trim().replace(/^"(.*)"$/, "$1");
    return value === "" ? null : value;
  }
  return null;
}

/**
 * The n8n database password, created once. Postgres is installed before n8n, so
 * the `n8n` group does not exist yet: when the env file is missing this creates
 * `/etc/n8n` (root 750) and an env file (root 600) that holds only
 * `DB_POSTGRESDB_PASSWORD=<hex>`. The n8n steps later render the full env file
 * with this same value (read it with `readDbPassword`), also root:root 600.
 * An existing env file is never rewritten here; one without the key is an error.
 */
export async function ensureDbPassword(runner: Runner): Promise<string> {
  const existing = await readDbPassword(runner);
  if (existing !== null) return existing;
  if (await runner.exists(N8N_ENV_PATH)) {
    throw new Error(`${N8N_ENV_PATH} exists but has no ${DB_PASSWORD_KEY}`);
  }
  await runner.mkdir("/etc/n8n", { mode: 0o750, owner: "root:root" });
  const password = generateSecret();
  await runner.writeFile(N8N_ENV_PATH, `${DB_PASSWORD_KEY}=${password}\n`, {
    mode: 0o600,
    owner: "root:root",
  });
  return password;
}
