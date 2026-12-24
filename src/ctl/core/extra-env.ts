/**
 * The rules for the extra n8n settings: `n8n.env` of the config and `n8nEnv` of the secrets file.
 * The config, the secrets file and discover ask the same questions here.
 */
import { templateSetting } from "../templates/n8n.ts";

const SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_PARTS = ["PASS", "PASSPHRASE", "PWD", "KEY", "CREDENTIALS"];
/** Also at the end of a part, written as one word with what it belongs to (PGPASSWORD). */
const SECRET_ENDINGS = ["PASSWORD", "PASSWD", "SECRET", "TOKEN", "APIKEY"];

/** Whether one of the `_`-separated parts of `name` says that its value is a secret. */
export function looksSecret(name: string): boolean {
  return name.toUpperCase().split("_").some((part) =>
    SECRET_PARTS.includes(part) || SECRET_ENDINGS.some((end) => part.endsWith(end))
  );
}

export const NOT_A_NAME =
  "is not a setting name: letters, digits and _, not starting with a digit";

/** Why `name` cannot be an extra setting, whatever its value, or null. */
export function nameProblem(name: string): string | null {
  if (!SETTING_NAME.test(name)) return NOT_A_NAME;
  const own = templateSetting(name);
  if (!own) return null;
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
  return valueCarryProblem(value);
}

export const NOT_A_MAPPING = "must be a mapping of NAME: 'value' lines";
