import { posix } from "node:path";
import { parse } from "yaml";

/** A running qdrant as `discover` sees it. A part that could not be read is null. */
export interface QdrantProcess {
  /** Its arguments, without the program. */
  args: string[] | null;
  env: Map<string, string> | null;
  /** Its working folder. */
  cwd: string | null;
  /** How a comment names its environment. */
  environment: string;
  /** Reads a file by the path that qdrant uses for it; a relative one starts at its working folder. */
  read(path: string): Promise<ConfigRead>;
}

/** `problem` follows the file's path in a sentence, such as "is a symbolic link". */
export type ConfigRead = { text: string } | { problem: string } | "missing";

export type QdrantFolder = { path: string; from: string } | { problem: string };

type Setting = { value: string; from: string } | { problem: string };
/** One file of qdrant's config: a setting in it, or null when it does not have that one. */
type Layer = (key: string) => Setting | null;

/** `storage.<key>` of a config file. Problems name keys and files, never values. */
function yamlLayer(text: string, file: string): Layer {
  let doc: unknown;
  try {
    // As qdrant reads it: no merge keys, one document. A YAML warning would quote the file's lines.
    doc = parse(text, { logLevel: "error" });
  } catch {
    return () => ({ problem: `${file} is not valid YAML` });
  }
  if (doc === null || doc === undefined) return () => null;
  const isBlock = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isBlock(doc)) return () => ({ problem: `${file} is not a list of settings` });
  // qdrant takes `storage.storage_path:` too. Beside a storage block, either of them may win.
  if (Object.keys(doc).some((k) => k.startsWith("storage."))) {
    return () => ({ problem: `${file} sets part of storage under a name with a dot` });
  }
  const storage = doc.storage;
  if (storage === undefined) return () => null;
  if (!isBlock(storage)) return () => ({ problem: `storage in ${file} is not a block` });
  return (key) => {
    let value: unknown = storage;
    for (const part of key.split(".")) value = isBlock(value) ? value[part] : undefined;
    const name = `storage.${key} in ${file}`;
    if (value === undefined) return null;
    if (typeof value !== "string") return { problem: `${name} is not text` };
    return { value, from: name };
  };
}

/**
 * The config file that qdrant finds under a name: that very file, else the name with `.yaml` or `.yml`
 * after it. It takes a file of another kind for no file, and looks no further then.
 */
async function fileLayer(
  p: QdrantProcess,
  name: string,
): Promise<Layer | "missing" | "other kind"> {
  for (const path of [name, `${name}.yaml`, `${name}.yml`]) {
    const read = await p.read(path);
    if (read === "missing") continue;
    const shown = posix.resolve(p.cwd ?? "/", path);
    if ("problem" in read) return () => ({ problem: `${shown} ${read.problem}` });
    return /\.ya?ml$/.test(path) ? yamlLayer(read.text, shown) : "other kind";
  }
  return "missing";
}

function envLayer(env: Map<string, string>, environment: string): Layer {
  return (key) => {
    let found: Setting | null = null;
    // qdrant compares the names in lower case; of two that are then the same the last one wins.
    for (const [name, value] of env) {
      if (name.toLowerCase().replaceAll("__", ".") === `qdrant.storage.${key}`) {
        found = { value, from: `${name} in ${environment}` };
      }
    }
    return found;
  };
}

/** The value of `--config-path`, or null. */
function configPath(args: string[]): string | null {
  for (const [i, arg] of args.entries()) {
    if (arg === "--config-path") return args[i + 1] ?? null;
    if (arg.startsWith("--config-path=")) return arg.slice("--config-path=".length);
  }
  return null;
}

/**
 * Where a running qdrant keeps its data and writes its snapshots. qdrant merges, the later one winning:
 * its defaults; `config/config`, `config/<RUN_MODE>` (`development` when it is not set) and
 * `config/local` in its working folder; the file of `--config-path`; the variables `QDRANT__…`. This was
 * measured with the release binary of 1.18.1. The layers are asked from the last one down, so one that
 * cannot be read matters only when no later one has the setting.
 */
export async function qdrantFolders(
  p: QdrantProcess,
): Promise<{ storage: QdrantFolder; snapshots: QdrantFolder }> {
  const { args, env } = p;
  if (env === null || args === null) {
    const what = env === null ? "environment" : "command line";
    const problem = { problem: `its ${what} could not be read` };
    return { storage: problem, snapshots: problem };
  }
  const layers: Layer[] = [envLayer(env, p.environment)];
  const named = configPath(args);
  if (named !== null) {
    const layer = await fileLayer(p, named);
    if (layer === "missing") {
      // It may have been there when qdrant started.
      const shown = posix.resolve(p.cwd ?? "/", named);
      layers.push(() => ({ problem: `${shown}, its --config-path, is not there` }));
    } else if (layer !== "other kind") layers.push(layer);
  }
  const mode = env.get("RUN_MODE") ?? "development";
  for (const name of ["local", ...(mode === "" ? [] : [mode]), "config"]) {
    const layer = await fileLayer(p, `config/${name}`);
    if (typeof layer !== "string") layers.push(layer);
  }
  const setting = (key: string): Setting | null => {
    for (const layer of layers) {
      const found = layer(key);
      if (found) return found;
    }
    return null;
  };
  const folder = (key: string, dflt: string): QdrantFolder => {
    const set = setting(key) ?? { value: dflt, from: "qdrant's default" };
    if ("problem" in set) return set;
    const { value, from } = set;
    if (value === "") return { problem: `${from} is empty` };
    if (value.startsWith("/")) return { path: posix.resolve(value), from };
    if (p.cwd === null) return { problem: `it is ${value} (${from}), and its working folder could not be read` };
    return { path: posix.resolve(p.cwd, value), from: `${from}: ${value} in the working folder ${p.cwd}` };
  };
  const snapshots = (): QdrantFolder => {
    const kept = setting("snapshots_config.snapshots_storage") ?? { value: "local", from: "" };
    if ("problem" in kept) return kept;
    if (kept.value.toLowerCase() === "s3") {
      return { problem: `it keeps its snapshots in S3 (${kept.from}), and n8c takes them from a folder` };
    }
    return folder("snapshots_path", "./snapshots");
  };
  return { storage: folder("storage_path", "./storage"), snapshots: snapshots() };
}
