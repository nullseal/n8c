import { parse } from "yaml";
import type { Draft, Field, Value } from "../commands/discover.ts";
import { FILL_IN } from "../core/config.ts";

const WIDTH = 100;

/** `text` as comment lines of at most WIDTH columns; `first` and `rest` follow the indent. */
function comment(text: string, indent: string, first = "# ", rest = first): string[] {
  const lines: string[] = [];
  let line = `${indent}${first}`;
  let empty = true;
  // "FILL IN" stays on one line.
  const words = text.replaceAll(FILL_IN, FILL_IN.replace(" ", "\u0000")).split(/\s+/)
    .filter((w) => w !== "").map((w) => w.replaceAll("\u0000", " "));
  for (const word of words) {
    if (!empty && line.length + 1 + word.length > WIDTH) {
      lines.push(line);
      line = `${indent}${rest}${word}`;
    } else {
      line += empty ? word : ` ${word}`;
    }
    empty = false;
  }
  lines.push(line);
  return lines;
}

/** A plain scalar when YAML reads it back as the same string, else a JSON (YAML) string. */
export function scalar(value: Value): string {
  if (typeof value !== "string") return String(value);
  if (/^[A-Za-z0-9._/:+-][A-Za-z0-9._/@:+-]*$/.test(value)) {
    try {
      if ((parse(`x: ${value}`) as { x: unknown }).x === value) return value;
    } catch {
      // not plain-safe; quoted below
    }
  }
  return JSON.stringify(value);
}

function entry(indent: string, key: string, field: Field): string[] {
  const note = field.state === "found"
    ? `from ${field.from}`
    : field.state === "check"
    ? `check: ${field.why}`
    : `FILL IN: ${field.why}`;
  const value = field.state === "open" ? JSON.stringify(FILL_IN) : scalar(field.value);
  // A setting's name such as `true` or `null` needs quotes to stay a name.
  return [...comment(note, indent), `${indent}${scalar(key)}: ${value}`];
}

function entries(indent: string, fields: Record<string, Field>): string[] {
  return Object.entries(fields).flatMap(([key, field]) => entry(indent, key, field));
}

const WEB_UI = [
  "  # Optional: the qdrant Web UI (https://github.com/qdrant/qdrant-web-ui), served by qdrant at",
  "  # http://127.0.0.1:<httpPort>/dashboard/. version is the qdrant-web-ui release, sha256 the",
  "  # checksum of its dist-qdrant.zip (the same file for every architecture). Uncomment to",
  "  # install it.",
  "  # webUi:",
  "  #   version: 0.2.12",
  "  #   sha256: b2a898ce3a4b59e8e074415369e3c37fa8b245d43bb0757154909bdc150bd839",
];

/**
 * The config template `discover` writes: the found values with where they came from, the
 * defaults to check and the `"FILL IN"` values with what to put there, in the order and shape
 * of the example config.
 */
export function configTemplate(draft: Draft, meta: { version: string; now: Date }): string {
  const date = meta.now.toISOString().slice(0, 10);
  const lines = [
    ...comment(
      `n8c ctl config, written by \`n8c ctl discover\` ${meta.version} on ${date} from the n8n ` +
        "stack on this host.",
      "",
    ),
    "#",
    ...comment(
      'Above each value, "from …" says where discover found it, "check: …" marks a default or a ' +
        'suggestion to look at, and "FILL IN: …" marks a value discover could not find or that ' +
        `n8c does not take: replace "${FILL_IN}" with what the comment asks for. n8c ` +
        `refuses the file while a "${FILL_IN}" is left. discover leaves out the value of every ` +
        "setting whose name looks like a secret." +
        (Object.keys(draft.n8n.env).length > 0
          ? " Look through n8n.env before you share the file."
          : ""),
      "",
    ),
    "#",
    ...comment(
      "This config is for `n8c ctl adopt` on this host, when n8n is from npm, a systemd unit " +
        "runs it, and its database is in a Postgres from Ubuntu packages on the same host. For " +
        "every other stack it is for `n8c ctl install` on a clean host. Copy it to " +
        "/etc/n8nctl/config.yaml on the host where you run the command.",
      "",
    ),
    "#",
    "# What discover found here:",
    ...draft.notes.flatMap((note) => comment(note, "", "# - ", "#   ")),
    "",
    "n8n:",
    ...entries("  ", {
      version: draft.n8n.version,
      domain: draft.n8n.domain,
      port: draft.n8n.port,
      listenAddress: draft.n8n.listenAddress,
      memoryHigh: draft.n8n.memoryHigh,
      memoryMax: draft.n8n.memoryMax,
    }),
    ...(draft.n8n.smtp
      ? [
        "  smtp: # the password goes into /etc/n8nctl/secrets.yaml (smtpPassword)",
        ...entries("    ", draft.n8n.smtp),
      ]
      : comment(draft.n8n.smtpNote, "  ")),
    ...(Object.keys(draft.n8n.env).length > 0
      ? ["  env:", ...entries("    ", draft.n8n.env)]
      : []),
    "",
    "postgres:",
    ...entries("  ", draft.postgres),
    "",
    ...comment(
      "Delete the qdrant block to leave qdrant alone: n8c then neither installs, checks nor " +
        "backs up a qdrant.",
      "",
    ),
    "qdrant:",
    ...entries("  ", draft.qdrant),
    ...WEB_UI,
    "",
    ...(draft.nginx ? ["nginx:", ...entries("  ", draft.nginx)] : comment(draft.nginxNote, "")),
    "",
    "system:",
    ...entries("  ", draft.system),
    "",
    "backup:",
    ...entries("  ", draft.backup),
  ];
  return `${lines.join("\n")}\n`;
}
