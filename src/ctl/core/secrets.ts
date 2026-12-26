import { parse } from "yaml";
import type { FileOptions, Runner } from "./runner.ts";
import { NotFoundError } from "./errors.ts";
import { CONFIG_DIR, inPlace } from "./places.ts";
import { NOT_A_MAPPING, NOT_A_NAME, settingProblem } from "./extra-env.ts";

/**
 * Secrets the operator writes by hand (root 600): the SMTP password, extra n8n settings
 * and the API key of the qdrant in `backup.qdrant`.
 */
export const OPERATOR_SECRETS_PATH = `${CONFIG_DIR}/secrets.yaml`;


/** A random secret as lowercase hex: `bytes` random bytes, so 2 * bytes characters. */
export function generateSecret(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Create a secret file with a new random secret, unless the file exists. An
 * existing file is never touched, whatever its content or mode. The folder must
 * exist already; the caller creates it with the right owner and mode.
 */
export async function ensureSecretFile(
  runner: Runner,
  path: string,
  opts: FileOptions,
): Promise<"created" | "kept"> {
  if (await runner.exists(path)) return "kept";
  await runner.writeFile(path, `${generateSecret()}\n`, opts);
  return "created";
}

/** The secret in a file, trimmed. Errors name the file, never the content. Never log the result. */
export async function readSecret(runner: Runner, path: string): Promise<string> {
  let text: string;
  try {
    text = await runner.readFile(path);
  } catch (e) {
    if (e instanceof NotFoundError) {
      throw new NotFoundError(`secret file ${path} not found`);
    }
    throw e;
  }
  const secret = text.trim();
  if (secret === "") throw new Error(`secret file ${path} is empty`);
  return secret;
}

/**
 * The value of the line `name=…` in an env file n8c wrote (values unquoted), or null when the file or
 * the value is missing. When a secret's own file is gone, this is the secret the service still uses.
 */
export async function secretInEnvFile(
  runner: Runner,
  path: string,
  name: string,
): Promise<string | null> {
  if (!(await runner.exists(path))) return null;
  const m = new RegExp(`^${name}=(.+)$`, "m").exec(await runner.readFile(path));
  return m && m[1].trim() !== "" ? m[1] : null;
}

export interface OperatorSecrets {
  smtpPassword?: string;
  /** Extra settings of n8n whose values are secrets. */
  n8nEnv?: Record<string, string>;
  /** The API key of the qdrant that `backup.qdrant` describes. */
  qdrantApiKey?: string;
}

const isMapping = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function extraSecrets(path: string, raw: unknown): Record<string, string> {
  if (!isMapping(raw)) throw new Error(`${path}: n8nEnv ${NOT_A_MAPPING}`);
  Object.entries(raw).forEach(([name, value], i) => {
    const problem = settingProblem(name, value);
    if (!problem) return;
    // What is not a name may be `NAME:value` without the space, so it is not shown.
    throw new Error(
      problem === NOT_A_NAME
        ? `${path}: n8nEnv: entry ${i + 1} ${problem}`
        : `${path}: n8nEnv.${name}: ${problem.replaceAll(OPERATOR_SECRETS_PATH, path)}`,
    );
  });
  return raw as Record<string, string>;
}

/**
 * The names under `n8nEnv`, also in a file with other faults; null when it cannot be read as
 * YAML. discover asks, so that it writes no value of a name the operator holds secret.
 */
export async function secretSettingNames(
  runner: Runner,
): Promise<string[] | null> {
  try {
    const raw: unknown = parse(await runner.readFile(await inPlace(runner, OPERATOR_SECRETS_PATH)), { logLevel: "error" });
    return isMapping(raw) && isMapping(raw.n8nEnv) ? Object.keys(raw.n8nEnv) : [];
  } catch (e) {
    return e instanceof NotFoundError ? [] : null;
  }
}

/**
 * Read the operator's secrets file. A missing file gives `{}`. Errors start with
 * the path and name keys or line numbers, never values or line content.
 */
export async function readOperatorSecrets(
  runner: Runner,
  given: string = OPERATOR_SECRETS_PATH,
): Promise<OperatorSecrets> {
  const path = await inPlace(runner, given);
  let text: string;
  try {
    text = await runner.readFile(path);
  } catch (e) {
    if (e instanceof NotFoundError) return {};
    throw e;
  }
  let raw: unknown;
  try {
    // A YAML warning quotes the line it is about, which may hold the password.
    raw = parse(text, { logLevel: "error" });
  } catch (e) {
    const line = /line (\d+)/.exec(e instanceof Error ? e.message : "");
    throw new Error(`${path}: not valid YAML${line ? ` at line ${line[1]}` : ""}`);
  }
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${path}: must be a mapping of key: value lines`);
  }
  const out: OperatorSecrets = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "n8nEnv") {
      out.n8nEnv = extraSecrets(path, value);
      continue;
    }
    if (key === "qdrantApiKey") {
      // It travels in a header; an error about a value that no header can carry would quote it.
      if (typeof value !== "string" || !/^[\x21-\x7e]+$/.test(value)) {
        throw new Error(
          `${path}: qdrantApiKey must be a string in quotes, of printable ASCII characters ` +
            "without spaces",
        );
      }
      out.qdrantApiKey = value;
      continue;
    }
    if (key !== "smtpPassword") throw new Error(`${path}: unknown key ${key}`);
    if (typeof value !== "string") {
      throw new Error(`${path}: smtpPassword must be a string; put it in quotes`);
    }
    if (value === "") throw new Error(`${path}: smtpPassword is empty`);
    // n8n's config loader trims each value and strips one pair of surrounding quotes, so
    // such a password would silently reach the mail server changed.
    if (value !== value.trim() || /^(['"]).*\1$/s.test(value)) {
      throw new Error(
        `${path}: smtpPassword starts or ends with a space or is wrapped in quotes, ` +
          `which n8n would remove`,
      );
    }
    out.smtpPassword = value;
  }
  return out;
}

/** Why the two files cannot be used together: a setting that is in both; or null. */
export function inBothFiles(
  env: Record<string, string> | undefined,
  secrets: OperatorSecrets,
  path: string = OPERATOR_SECRETS_PATH,
): string | null {
  const both = Object.keys(secrets.n8nEnv ?? {}).filter((n) => Object.hasOwn(env ?? {}, n));
  if (both.length === 0) return null;
  return `set in both n8n.env of the config and n8nEnv of ${path}: ${both.join(", ")}; ` +
    "keep each in one of the two";
}
