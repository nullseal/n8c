/**
 * The rules for the extra n8n settings: `n8n.env` of the config and `n8nEnv` of the secrets file.
 * The config, the secrets file and discover ask the same questions here.
 */
import { templateSetting } from "../templates/n8n.ts";

const SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_PARTS = ["PASSPHRASE", "PWD", "CREDENTIAL", "CERT"];
/** Also at the end of a part, written as one word with what it belongs to (PGPASSWORD). */
const SECRET_ENDINGS = ["PASS", "PASSWORD", "PASSWD", "SECRET", "TOKEN", "KEY"];

/**
 * Whether one of the `_`-separated parts of `name` says that its value is a secret. A name that only
 * looks like one costs little (its value goes into `n8nEnv`), a secret that does not costs much.
 */
export function looksSecret(name: string): boolean {
  return name.toUpperCase().split("_").some((part) =>
    // HEADERS only in the plural: it holds the headers to send, AUTH_HEADER the name of one.
    part === "HEADERS" || [part, part.replace(/S$/, "")].some((p) =>
      SECRET_PARTS.includes(p) || SECRET_ENDINGS.some((end) => p.endsWith(end))
    )
  );
}

const SERVES_TLS = "would have n8n serve TLS itself, and n8c ctl and its proxy speak plain http to " +
  "n8n; remove it, and let the proxy end TLS";

/** n8n's settings that n8c ctl cannot run n8n with, whatever their value. */
const UNSUPPORTED_NAMES: Record<string, string> = {
  N8N_ENDPOINT_HEALTH:
    "would rename /healthz, where n8c ctl asks n8n whether it is ready; remove it",
  N8N_CONFIG_FILES: "would have n8n read settings from files that n8c ctl does not read; remove " +
    "it, and set what those files hold here",
  N8N_SSL_KEY: SERVES_TLS,
  N8N_SSL_CERT: SERVES_TLS,
};

/** The same for settings where it depends on the value. */
const UNSUPPORTED_VALUES: Record<string, { fits: (value: string) => boolean; why: string }> = {
  EXECUTIONS_MODE: {
    fits: (value) => value !== "queue",
    why: "would put n8n in queue mode: n8c ctl runs n8n as one process, and queued executions " +
      "would not run; remove it",
  },
  N8N_PATH: {
    fits: (value) => value === "/",
    why: "would serve n8n under a path, and n8c ctl gives n8n its address without one; remove it",
  },
};

export const NOT_A_NAME =
  "is not a setting name: letters, digits and _, not starting with a digit";

/** Why n8c ctl cannot run n8n with `name`, whatever its value, or null. */
function unsupportedName(name: string): string | null {
  // `<name>_FILE` is n8n's other way to give `<name>`.
  const base = name.replace(/_FILE$/, "");
  if (Object.hasOwn(UNSUPPORTED_NAMES, base)) return UNSUPPORTED_NAMES[base];
  if (base === name || !Object.hasOwn(UNSUPPORTED_VALUES, base)) return null;
  return `would have n8n read ${base} from a file, which n8c ctl does not check; remove it`;
}

/** Why `name` cannot be an extra setting, whatever its value, or null. */
export function nameProblem(name: string): string | null {
  if (!SETTING_NAME.test(name)) return NOT_A_NAME;
  const own = templateSetting(name);
  if (!own) return unsupportedName(name);
  const what = own.name === name
    ? `n8c ctl writes ${name} itself`
    : `n8c ctl writes ${own.name} itself, and ${name} would set it a second time`;
  return `${what}; ${own.set ?? "remove it"}`;
}

/**
 * Why `value` would not reach n8n as written, or null. The env file quotes it, and inside those
 * quotes systemd 249 and 255 keep every character, line breaks included. What is left: NUL ends
 * a C string, and systemd refuses the whole file over a code point that is not a character.
 */
export function valueCarryProblem(value: string): string | null {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code === 0) return "holds a NUL character, which systemd cannot pass to n8n";
    const surrogate = code >= 0xd800 && code <= 0xdfff;
    const none = (code & 0xfffe) === 0xfffe || (code >= 0xfdd0 && code <= 0xfdef);
    if (surrogate || none) {
      const hex = code.toString(16).toUpperCase().padStart(4, "0");
      return `holds the character U+${hex}, with which systemd does not read the env file`;
    }
  }
  return null;
}

/** Why the line `name: value` of either file is refused, or null. Never shows the value. */
export function settingProblem(name: string, value: unknown): string | null {
  const bad = nameProblem(name);
  if (bad) return bad;
  if (typeof value !== "string") {
    return "must be a string; put it in quotes (YAML would otherwise change how it is written)";
  }
  return valueCarryProblem(value) ?? unsupportedValue(name, value);
}

/** Why n8c ctl cannot run n8n with this value of `name`, or null. */
function unsupportedValue(name: string, value: string): string | null {
  if (!Object.hasOwn(UNSUPPORTED_VALUES, name)) return null;
  // As n8n reads it: trimmed, and without one pair of quotes around it.
  const read = value.trim().replace(/^(['"])(.*)\1$/s, "$2");
  return UNSUPPORTED_VALUES[name].fits(read) ? null : UNSUPPORTED_VALUES[name].why;
}

/**
 * A reason without its last part, which says what to do in the config: for where the setting is in
 * no config yet, such as the n8n that discover and adopt read.
 */
export const withoutAdvice = (why: string) => why.replace(/; [^;]*$/, "");

export const NOT_A_MAPPING = "must be a mapping of NAME: 'value' lines";
