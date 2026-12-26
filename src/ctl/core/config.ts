import { parse } from "yaml";
import { z } from "zod";
import type { Runner } from "./runner.ts";
import { NotFoundError, PermissionDeniedError } from "./errors.ts";
import { afterRename, CONFIG_DIR, LOG_DIR, oldFolder, STATE_DIR } from "./places.ts";
import { looksSecret, nameProblem, NOT_A_MAPPING, settingProblem } from "./extra-env.ts";

export const DEFAULT_CONFIG_PATH = `${CONFIG_DIR}/config.yaml`;

const version = z.string().regex(/^\d+\.\d+\.\d+$/, "must be an exact version like 2.49.9");
const size = z.string().regex(/^[1-9]\d*[KMG]$/, "must be a non-zero size like 512M or 4G");
const ident = z.string().regex(/^[a-z_][a-z0-9_]*$/, "must be a lowercase identifier");
/**
 * Names that are Postgres's own (the `postgres` superuser and maintenance database,
 * the template databases, the `pg_` prefix of built-in roles) or pg_hba.conf keywords
 * (a rule naming `all` or `replication` would match far more than n8n's role).
 * n8c alters its role and database, so it must never be handed one of these.
 */
const PG_RESERVED = ["postgres", "template0", "template1", "all", "replication"];
const PG_HBA_KEYWORDS = ["sameuser", "samerole", "samegroup"];

export function reservedPostgresName(name: string): boolean {
  return PG_RESERVED.includes(name) || PG_HBA_KEYWORDS.includes(name) || name.startsWith("pg_");
}

const pgName = ident.refine(
  (n) => !reservedPostgresName(n),
  "is reserved by Postgres (postgres, template0, template1, pg_*, all, replication, " +
    "sameuser, samerole, samegroup); pick a name of n8n's own",
);
const ABS_PATH = /^\/[A-Za-z0-9._/-]+$/;
const ABS_PATH_MESSAGE = "must be an absolute path of letters, digits, . _ - /";
const absPath = z.string().regex(ABS_PATH, ABS_PATH_MESSAGE);
/** Top-level folders of the system; nothing below them is a backup folder. */
const SYSTEM_TOP = [
  "bin",
  "boot",
  "dev",
  "etc",
  "lib",
  "lib32",
  "lib64",
  "libx32",
  "proc",
  "root",
  "run",
  "sbin",
  "snap",
  "sys",
  "tmp",
  "usr",
];
/** Folders the system or n8c owns, refused as is and with anything below them. */
const SYSTEM_TREES = [
  "/var/tmp",
  "/var/lib/n8n",
  STATE_DIR,
  oldFolder(STATE_DIR),
  "/var/lib/postgresql",
  "/var/lib/qdrant",
  LOG_DIR,
  oldFolder(LOG_DIR),
];

const NOT_PLAIN = "must be a plain absolute path: no trailing /, //, . or ..";

/** Whether an absolute path has only names between its slashes. */
function isPlainPath(path: string): boolean {
  return path.split("/").slice(1).every((p) => p !== "" && p !== "." && p !== "..");
}

const isIn = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/**
 * Why `dir` cannot be the backup folder, or null. install makes the backup folder
 * root:root 700, so it must be a folder of its own: never `/`, a system folder or a
 * folder with two path segments or fewer under /var or /home (`/var/backups`, `/home/ubuntu`).
 */
export function backupDirectoryProblem(dir: string): string | null {
  const parts = dir.split("/").slice(1);
  if (!isPlainPath(dir)) return NOT_PLAIN;
  if (parts.length < 2) return "must be a folder of its own, at least two levels deep";
  if (SYSTEM_TOP.includes(parts[0])) return `must not be under /${parts[0]}`;
  if ((parts[0] === "var" || parts[0] === "home") && parts.length < 3) {
    return `must not be a folder directly in /${parts[0]}; use for example /var/backups/n8n`;
  }
  const tree = SYSTEM_TREES.find((t) => isIn(dir, t));
  if (tree) return `must not be in ${tree}`;
  return null;
}

/** The name goes into shell lines for the operator, so it has no backslash of systemd's escapes. */
const serviceName = z.string().regex(
  /^[A-Za-z0-9_][A-Za-z0-9@._:-]*\.service$/,
  "must be the name of a systemd unit that ends in .service",
);
const plainPath = absPath.refine((p) => !ABS_PATH.test(p) || isPlainPath(p), NOT_PLAIN);

const port = z.number().int().min(1).max(65535);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, "must be 64 hex characters");

/** A dotted-quad IPv4 address: four decimal octets 0-255, no leading zeros, nothing else. */
export function isIPv4Literal(s: string): boolean {
  const parts = s.split(".");
  return parts.length === 4 &&
    parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255);
}

/**
 * Whether `host` is an IP address rather than a host name: an IPv4 literal, also in the short or
 * hex forms a URL takes (`127.1`), or an IPv6 literal, with or without brackets.
 */
export function isIPAddress(host: string): boolean {
  const bare = host.replace(/^\[(.*)\]$/, "$1");
  try {
    if (bare.includes(":")) {
      return /^[0-9a-fA-F:.]+$/.test(bare) && new URL(`http://[${bare}]/`).hostname !== "";
    }
    return /^[0-9a-zA-Z.]+$/.test(bare) && isIPv4Literal(new URL(`http://${bare}/`).hostname);
  } catch {
    return false;
  }
}

/** Where n8n listens unless the config says otherwise; the only address local nginx proxies to. */
export const DEFAULT_LISTEN_ADDRESS = "127.0.0.1";
/** The listen address that makes n8n reachable on every interface; allowed with a warning. */
export const ALL_INTERFACES = "0.0.0.0";

const ipv4 = z.string().refine(
  isIPv4Literal,
  "must be a literal IPv4 address like 192.0.2.10 (no host name, IPv6, CIDR, port or spaces)",
);
/**
 * A host name of two labels or more. The last label of an IPv4 address is all digits, which no
 * top-level domain is, so the domain rule refuses such a name as an address.
 */
const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
// These values end up in an env file or a systemd unit, so a line break must be impossible.
const word = z.string().regex(/^[^\s\p{Cc}]+$/u, "must have no spaces or control characters");
const line = z.string().regex(/^[^\p{Cc}]+$/u, "must have no control characters");

/** `n8n.env`: settings of n8n that the env file template does not know. */
const extraSettings = z.record(z.string(), z.unknown(), {
  errorMap: () => ({ message: NOT_A_MAPPING }),
}).superRefine((settings, c) => {
  for (const [name, value] of Object.entries(settings)) {
    // A secret-looking name is answered without a look at its value.
    const problem = nameProblem(name) ??
      (looksSecret(name)
        ? "looks like a secret, and the config holds none; put it in " +
          "/etc/n8c/secrets.yaml under n8nEnv"
        : settingProblem(name, value));
    if (problem) c.addIssue({ code: z.ZodIssueCode.custom, path: [name], message: problem });
  }
}).transform((settings) => settings as Record<string, string>);

/** Which folder of `backup.qdrant` cannot be where it is, and why. One that is not known is left out. */
export function handFolderProblems(
  hand: { storagePath?: string; snapshotsPath?: string },
  backupDirectory: string,
): ["storagePath" | "snapshotsPath", string][] {
  const out: ["storagePath" | "snapshotsPath", string][] = [];
  const { storagePath, snapshotsPath } = hand;
  if (storagePath !== undefined && snapshotsPath !== undefined && isIn(snapshotsPath, storagePath)) {
    out.push(["snapshotsPath", "must not be in storagePath, which a restore replaces"]);
  }
  // A restore renames n8n's folders aside, and `backup` deletes old backups.
  const trees = ["/etc/n8n", "/var/lib/n8n", backupDirectory];
  for (const key of ["storagePath", "snapshotsPath"] as const) {
    const path = hand[key];
    if (path === undefined) continue;
    const tree = trees.find((t) => isIn(path, t) || isIn(t, path));
    if (tree) out.push([key, `must not be, hold or be in ${tree}`]);
  }
  return out;
}

/** What `backup.qdrant` cannot be together with the rest of the config: the key in it, and why. */
function handQdrantProblems(cfg: Config): [string[], string][] {
  const hand = cfg.backup.qdrant;
  if (!hand) return [];
  const out: [string[], string][] = [];
  if (cfg.qdrant) {
    out.push([[], "cannot stand beside the qdrant block, which means that n8c installs qdrant and " +
      "backs it up; keep the one that is true for this host: to have adopt take that qdrant over, keep " +
      "the qdrant block and delete backup.qdrant"]);
  }
  for (const [key, why] of handFolderProblems(hand, cfg.backup.directory)) out.push([[key], why]);
  return out;
}

const ConfigSchema = z.object({
  n8n: z.object({
    version,
    domain: z.string().regex(HOST_NAME, "must be a host name").refine(
      (d) => !HOST_NAME.test(d) || !/\.\d+$/.test(d),
      "must be a host name, not an IP address",
    ),
    port: port.default(5678),
    listenAddress: ipv4.default(DEFAULT_LISTEN_ADDRESS),
    memoryHigh: size,
    memoryMax: size,
    env: extraSettings.optional(),
    smtp: z.object({
      host: word,
      port,
      user: word,
      sender: word,
      ssl: z.boolean().default(false),
    }).strict().optional(),
  }).strict(),
  postgres: z.object({ database: pgName, user: pgName }).strict(),
  // Optional: without the block n8c leaves any qdrant on the host alone.
  qdrant: z.object({
    version,
    sha256,
    httpPort: port.default(6333),
    grpcPort: port.default(6334),
    // Optional (0.2.2): the qdrant-web-ui release qdrant serves at /dashboard. Absent: no web
    // ui, the qdrant config is exactly the one of 0.2.1.
    webUi: z.object({ version, sha256 }).strict().optional(),
  }).strict().optional(),
  nginx: z.object({
    certificate: absPath,
    certificateKey: absPath,
    clientMaxBodySize: z.string().regex(/^[1-9]\d*[kmg]$/, "must be a non-zero size like 16m")
      .default("16m"),
  }).strict().optional(),
  system: z.object({ swapSize: z.union([size, z.literal(0)]) }).strict(),
  backup: z.object({
    directory: z.string().superRefine((dir, c) => {
      const problem = ABS_PATH.test(dir) ? backupDirectoryProblem(dir) : ABS_PATH_MESSAGE;
      if (problem) c.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    }),
    // Both optional, with no default: n8c takes and deletes backups by itself only when told to.
    keep: z.number().int().min(1).optional(),
    schedule: line.optional(),
    // Optional: a qdrant that n8c did not install, for backup, restore and rollback only.
    qdrant: z.object({
      unit: serviceName,
      httpPort: port.default(6333),
      storagePath: plainPath,
      snapshotsPath: plainPath,
    }).strict().optional(),
  }).strict(),
}).strict().superRefine((cfg, c) => {
  for (const [key, message] of handQdrantProblems(cfg)) {
    c.addIssue({ code: z.ZodIssueCode.custom, path: ["backup", "qdrant", ...key], message });
  }
  // Decision (0.2.1): the vhost of a local nginx proxies to 127.0.0.1 only, so n8n must listen
  // there when the nginx block is set. Another address is for an nginx on another host.
  if (cfg.nginx && cfg.n8n.listenAddress !== DEFAULT_LISTEN_ADDRESS) {
    c.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["n8n", "listenAddress"],
      message: "must be 127.0.0.1 when the nginx block is set (the nginx on this host proxies " +
        "to n8n on 127.0.0.1); remove the nginx block when an nginx on another host proxies to n8n",
    });
  }
});

export type Config = z.infer<typeof ConfigSchema>;

export type QdrantConfig = NonNullable<Config["qdrant"]>;

/** The `qdrant` block, for the code that only runs with one. */
export function qdrantOf(cfg: Config): QdrantConfig {
  if (!cfg.qdrant) throw new Error("the config has no qdrant block");
  return cfg.qdrant;
}

/** Whether backups of this config hold a qdrant: n8c's own, or the operator's in `backup.qdrant`. */
export function backsUpQdrant(cfg: Config): boolean {
  return cfg.qdrant !== undefined || cfg.backup.qdrant !== undefined;
}

/**
 * The value `discover` writes where it found nothing usable. A config that still holds it is
 * refused with the key it stands at, not with the type error it would cause.
 */
export const FILL_IN = "FILL IN";

/**
 * The paths of every FILL_IN value in a parsed YAML document, in document order. An alias of
 * an anchor around it (`n8n: &x { self: *x }`) makes the document a cycle; a map already on
 * the path is not walked again.
 */
function fillInPaths(value: unknown, path: string[] = [], above: object[] = []): string[] {
  if (value === FILL_IN) return [path.join(".")];
  if (value === null || typeof value !== "object" || above.includes(value)) return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, v]) =>
    fillInPaths(v, [...path, key], [...above, value])
  );
}

/** Steps through optional, default and refinement wrappers to the schema they wrap. */
function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  for (;;) {
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault) {
      schema = schema._def.innerType;
    } else if (schema instanceof z.ZodEffects) {
      schema = schema._def.schema;
    } else {
      return schema;
    }
  }
}

/**
 * The schema's message for one value at a path such as ["n8n", "domain"], or null when the
 * value is fine there. Rules between keys (listenAddress with the nginx block) are not checked.
 */
export function valueProblem(path: string[], value: unknown): string | null {
  let schema: z.ZodTypeAny = ConfigSchema;
  for (const key of path) {
    const object = unwrap(schema);
    const next = object instanceof z.ZodObject ? object.shape[key] : undefined;
    if (!next) throw new Error(`no config key ${path.join(".")}`);
    schema = next;
  }
  const result = schema.safeParse(value);
  return result.success ? null : result.error.issues[0].message;
}

/** A config problem. Messages name keys, never values. */
export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join("; "));
    this.problems = problems;
    this.name = "ConfigError";
  }
}

export function parseConfig(text: string): Config {
  let raw: unknown;
  try {
    // Merge keys (`<<: *anchor`) work; YAML 1.2 alone keeps `<<` as a key.
    // No YAML warnings: they quote the file's lines, and messages name keys, never values.
    raw = parse(text, { merge: true, logLevel: "error" });
  } catch (e) {
    const line = /line (\d+)/.exec(e instanceof Error ? e.message : "");
    throw new ConfigError([line ? `not valid YAML at line ${line[1]}` : "not valid YAML"]);
  }
  const open = fillInPaths(raw);
  if (open.length > 0) {
    throw new ConfigError(
      open.map((p) => `${p}: still FILL IN; put the value in (the comment above it says what)`),
    );
  }
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    );
  }
  return result.data;
}

export async function loadConfig(runner: Runner, path: string): Promise<Config> {
  let text: string;
  try {
    text = await runner.readFile(path);
  } catch (e) {
    if (e instanceof NotFoundError) {
      const now = afterRename(path);
      const moved = now !== path && await runner.exists(now);
      throw new ConfigError([`config file not found: ${path}${moved ? `; install moved it to ${now}` : ""}`]);
    }
    if (e instanceof PermissionDeniedError) {
      throw new ConfigError([`config file not readable: ${path}`]);
    }
    throw e;
  }
  return parseConfig(text);
}
