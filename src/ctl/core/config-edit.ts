import { ConfigError, parseConfig } from "./config.ts";
import type { Runner } from "./runner.ts";
import { EXACT_VERSION } from "./version.ts";

/** Why `n8n.version` cannot be changed in a config text. Names keys and lines, never values. */
export class ConfigEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigEditError";
  }
}

/** A line that holds nothing for YAML: blank or a comment. */
const EMPTY = /^\s*(#.*)?\r?$/;
/** The top-level `n8n:` key opening a block mapping (no value on the line). */
const N8N_KEY = /^n8n\s*:\s*(#.*)?\r?$/;
/** A `version:` line and its parts: what comes before the value, the quote, the rest. */
const VERSION_LINE = /^(\s+version\s*:\s*)(["']?)(\d+\.\d+\.\d+)\2(\s*(?:#.*)?\r?)$/;

/**
 * The config text with `n8n.version` set to `version` and nothing else changed: comments,
 * order, quoting and spacing stay. Only the one `version:` line directly in the top-level
 * `n8n:` block mapping may be edited. The result must parse to the old config with only
 * `n8n.version` changed. Throws ConfigEditError for any other shape (flow style, anchors,
 * merge keys, no such line, two such lines) and ConfigError when the text is not a valid config.
 */
export function setN8nVersion(text: string, version: string): string {
  if (!EXACT_VERSION.test(version)) {
    throw new ConfigEditError(`${version} is not an exact version like 2.50.16`);
  }
  const before = parseConfig(text);
  const lines = text.split("\n");
  const starts = lines.flatMap((l, i) => (N8N_KEY.test(l) ? [i] : []));
  if (starts.length !== 1) {
    throw new ConfigEditError(
      starts.length === 0
        ? "no top-level `n8n:` line that opens a block (flow style is not edited)"
        : "more than one top-level `n8n:` line",
    );
  }
  // The block runs until the next line that starts in the first column.
  let end = starts[0] + 1;
  while (end < lines.length && (EMPTY.test(lines[end]) || /^\s/.test(lines[end]))) end++;
  const block = lines.slice(starts[0] + 1, end).map((l, i) => ({ l, i: starts[0] + 1 + i }))
    .filter(({ l }) => !EMPTY.test(l));
  if (block.length === 0) throw new ConfigEditError("the `n8n:` block is empty");
  const indent = /^\s*/.exec(block[0].l)![0];
  if (block.some(({ l }) => /^\s*<<\s*:/.test(l))) {
    throw new ConfigEditError("the `n8n:` block uses a merge key (<<)");
  }
  const keyed = block.filter(({ l }) =>
    l.startsWith(indent) && !/^\s/.test(l.slice(indent.length)) &&
    /^version\s*:/.test(l.slice(indent.length))
  );
  if (keyed.length !== 1) {
    throw new ConfigEditError(
      keyed.length === 0 ? "no `version:` line in the `n8n:` block" : "two `version:` lines",
    );
  }
  const at = keyed[0].i;
  const m = VERSION_LINE.exec(lines[at]);
  if (!m) {
    throw new ConfigEditError(
      `line ${at + 1}: n8n.version is not written as a plain exact version`,
    );
  }
  const out = [...lines];
  out[at] = `${m[1]}${m[2]}${version}${m[2]}${m[4]}`;
  const result = out.join("\n");

  let after;
  try {
    after = parseConfig(result);
  } catch (e) {
    if (e instanceof ConfigError) {
      throw new ConfigEditError(`the edited config does not parse: ${e.message}`);
    }
    throw e;
  }
  // Key order is the schema's in both, so the JSON texts are equal when the configs are.
  const expected = { ...before, n8n: { ...before.n8n, version } };
  if (JSON.stringify(after) !== JSON.stringify(expected)) {
    throw new ConfigEditError("the edit would change more than n8n.version");
  }
  return result;
}

/**
 * Sets `n8n.version` in the config file at `path` (see setN8nVersion), keeping the file's
 * owner and mode. The write is atomic: a crash leaves the old file or the new one.
 */
export async function writeN8nVersion(
  runner: Runner,
  path: string,
  version: string,
): Promise<void> {
  const text = await runner.readFile(path);
  const st = await runner.stat(path);
  if (!st?.isFile) throw new ConfigEditError(`${path} is not a file`);
  const edited = setN8nVersion(text, version);
  if (edited === text) return;
  await runner.writeFile(path, edited, { mode: st.mode, owner: `${st.owner}:${st.group}` });
}
