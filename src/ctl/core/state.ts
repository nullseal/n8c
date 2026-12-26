import type { Runner } from "./runner.ts";
import { NotFoundError } from "./errors.ts";
import { inPlace, STATE_DIR } from "./places.ts";

/** Where n8c records what it installed (root 600). */
export const STATE_PATH = `${STATE_DIR}/state.json`;

export type Component = "swap" | "postgres" | "node" | "n8n" | "qdrant" | "nginx" | "backupTimer";

/**
 * What n8c itself installed on this host. `install` refuses to take over a
 * component that exists but is not recorded here. A step records its component
 * right after it first creates it, so a re-run after a failure knows its own work.
 */
export interface StateStore {
  has(c: Component): Promise<boolean>;
  /** Records the component; a component already recorded keeps its first time. */
  record(c: Component, now: Date): Promise<void>;
  /** Takes the component out of the record, once n8c has removed it from the host. */
  forget(c: Component): Promise<void>;
  /** True when n8c created the folder at this exact path (see recordFolder). */
  createdFolder(path: string): Promise<boolean>;
  /**
   * Records that n8c creates the folder at `path`, so a later run may fix its mode and
   * owner. Only for a folder that did not exist; one recorded keeps its first time.
   */
  recordFolder(path: string, now: Date): Promise<void>;
  /** The last upgrade, or null when none was recorded. */
  lastUpgrade(): Promise<UpgradeRecord | null>;
  /** Replaces the record of the last upgrade (only one is kept). */
  setLastUpgrade(r: UpgradeRecord): Promise<void>;
  /** The adoption that finished on this host, or null. */
  adoption(): Promise<Adoption | null>;
  /** Records the adoption that finished; what an undone one left behind is then in use again. */
  finishAdoption(a: Adoption): Promise<void>;
  /**
   * After the way back: `n8n`, `postgres` and the adoption are no longer recorded, every other
   * component stays. The time stays too, because /etc/n8n and /var/lib/n8n keep what adopt put
   * there, and the next adopt must know it as its own. `left` stays for the same reason.
   */
  undoAdoption(now: Date, left?: AdoptionLeft): Promise<void>;
  /** What an adoption that was undone changed and did not put back, or null. */
  adoptionLeft(): Promise<AdoptionLeft | null>;
  /** When an adoption was last undone, or null. */
  adoptionUndoneAt(): Promise<string | null>;
  /** The adoption of a qdrant that finished on this host, or null. */
  qdrantAdoption(): Promise<QdrantAdoption | null>;
  /** Records `qdrant` and its adoption, which finished. */
  finishQdrantAdoption(a: QdrantAdoption, now: Date): Promise<void>;
  /** After the way back: `qdrant` and its adoption are no longer recorded; the time is. */
  undoQdrantAdoption(now: Date): Promise<void>;
  /** When a qdrant's adoption was last undone, or null: what is in n8c's places is then adopt's own. */
  qdrantAdoptionUndoneAt(): Promise<string | null>;
}

/**
 * One take-over of an n8n that was installed by hand: what `adopt` found, and how far it got. It is
 * the unfinished mark while the run goes on (`adoption.ts`) and stays in the state file for
 * `adopt --undo`. It never holds a secret.
 */
export interface Adoption {
  startedAt: string;
  finishedAt?: string;
  /** The old unit, `n8n.service` or another name, and whether systemd started it at boot. */
  unit: string;
  enabled: boolean;
  /** The old unit's file, then its drop-ins, and where the safety copy keeps each. */
  files: { path: string; kept: string; mode: number; owner: string }[];
  version: string;
  /** npm's folder of the old n8n. */
  packageDir: string;
  port: number;
  /** The old n8n's user folder; `inPlace`: it is the one ctl's n8n uses too. */
  userFolder: string;
  inPlace: boolean;
  /** How long the old unit may take to stop and to start, from its `TimeoutStopSec=` and `TimeoutStartSec=`. */
  stopMs?: number;
  startMs?: number;
  /** The home the user `n8n` had, when it had another than ctl's n8n needs. */
  oldHome: string | null;
  /** ctl's folders that were there already, as they were. */
  folders: { path: string; mode: number; owner: string }[];
  /**
   * The files the old n8n reads settings from, `EnvironmentFile=` of its unit and `.env`, and their
   * place in the safety copy; null for an optional one that was not there.
   */
  envFiles: { path: string; optional: boolean; kept: string | null; mode: number; owner: string }[];
  /** The rights install takes from the database role, and the owner the database had before it. */
  rights: string[];
  oldOwner: string | null;
  /**
   * What the role could do on the database (CONNECT, CREATE, TEMPORARY) while `oldOwner` owned it: its own
   * grant is gone once the owner is set back. Absent when it was not read; the way back then names all rights.
   */
  databaseRights?: string[];
  /** Ubuntu packages that adopt adds. */
  packages: string[];
  /** The login rules that install adds to pg_hba.conf. */
  loginRules?: string[];
  /** The safety copy. */
  copy: string;
  /** The config values the preflight compared with the old n8n. */
  checked: Record<string, string | number>;
  /** `switch` from the moment the old n8n is stopped: what the old process shows is gone then. */
  stage: "prepare" | "switch";
  /** n8n's files are in ctl's folder, copied after the old n8n stopped for good. */
  filesCopied: boolean;
  /** The way back began. */
  undoing: boolean;
}

/**
 * One take-over of a qdrant that was installed by hand. As `Adoption` it is the unfinished mark while the
 * run goes on, and stays in the state file for `adopt --undo`. It never holds the API key.
 */
export interface QdrantAdoption {
  startedAt: string;
  finishedAt?: string;
  /** The old unit, and whether systemd started it at boot. */
  unit: string;
  enabled: boolean;
  /** The old unit's file, then its drop-ins, and where the safety copy keeps each. */
  files: { path: string; kept: string; mode: number; owner: string }[];
  /** What else the old qdrant needs to run: its program, config and settings files. */
  needs: string[];
  /** The version that ran. */
  version: string;
  httpPort: number;
  grpcPort: number;
  /** The old qdrant's folders, which stay as they are. */
  storage: string;
  snapshots: string;
  /** The old qdrant had an API key, which is then in n8c's key file. */
  hadKey: boolean;
  stopMs: number;
  startMs: number;
  /** The safety copy. */
  copy: string;
  /** The collections of the snapshot. */
  collections: string[];
  /** `switch` from the moment the old qdrant is stopped. */
  stage: "prepare" | "switch";
  /** The old qdrant's data is in n8c's storage, as it was when the old one stopped for good. */
  loaded: boolean;
  /** A load has begun and not ended: what is in n8c's storage is half a copy. */
  loading?: boolean;
  /** n8c's qdrant was started: clients may have stored something that is only in its storage. */
  served?: boolean;
  /** The way back began. */
  undoing: boolean;
}

export function isQdrantAdoption(v: unknown): v is QdrantAdoption {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const a = v as Record<string, unknown>;
  const all = (type: string, ...keys: string[]) => keys.every((k) => typeof a[k] === type);
  const texts = (list: unknown) => Array.isArray(list) && list.every((x) => typeof x === "string");
  return all("string", "startedAt", "unit", "version", "storage", "snapshots", "copy") &&
    all("boolean", "enabled", "hadKey", "loaded", "undoing") &&
    all("number", "httpPort", "grpcPort", "stopMs", "startMs") &&
    texts(a.needs) && texts(a.collections) && Array.isArray(a.files) &&
    a.files.every((f) => typeof f?.path === "string" && typeof f.kept === "string") &&
    (a.stage === "prepare" || a.stage === "switch");
}

/** What the way back leaves changed in Postgres, for the lines of a later way back. */
export type AdoptionLeft =
  & Pick<Adoption, "rights" | "oldOwner" | "databaseRights" | "packages">
  & { database: string; user: string; loginRules: string[] };

export function isAdoption(v: unknown): v is Adoption {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const a = v as Record<string, unknown>;
  const all = (type: string, ...keys: string[]) => keys.every((k) => typeof a[k] === type);
  const paths = (list: unknown) =>
    Array.isArray(list) && list.every((f) => typeof (f as { path?: unknown } | null)?.path === "string");
  return all("string", "startedAt", "unit", "version", "packageDir", "userFolder", "copy") &&
    all("boolean", "enabled", "inPlace", "filesCopied", "undoing") && all("number", "port") &&
    paths(a.files) && paths(a.folders) && paths(a.envFiles) && Array.isArray(a.rights) &&
    Array.isArray(a.packages) &&
    (a.oldOwner === null || all("string", "oldOwner")) && (a.oldHome === null || all("string", "oldHome")) &&
    typeof a.checked === "object" && a.checked !== null &&
    (a.stage === "prepare" || a.stage === "switch");
}

/**
 * The last `upgrade`: its versions and the backup it took, which `rollback` takes by default
 * and `backup`'s pruning never deletes. `result` is "running" from the backup on.
 */
export interface UpgradeRecord {
  from: string;
  to: string;
  backup: string;
  startedAt: string;
  finishedAt?: string;
  result: "running" | "complete" | "failed";
  rolledBackAt?: string;
}

interface StateFile {
  components: Record<string, { installedAt: string }>;
  folders?: Record<string, { createdAt: string }>;
  lastUpgrade?: UpgradeRecord;
  adoption?: Adoption;
  adoptionUndoneAt?: string;
  adoptionLeft?: AdoptionLeft;
  qdrantAdoption?: QdrantAdoption;
  qdrantAdoptionUndoneAt?: string;
}

const RESULTS = ["running", "complete", "failed"];

function isUpgradeRecord(v: unknown): v is UpgradeRecord {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  const str = (k: string) => typeof r[k] === "string";
  const opt = (k: string) => r[k] === undefined || str(k);
  return str("from") && str("to") && str("backup") && str("startedAt") &&
    RESULTS.includes(r.result as string) && opt("finishedAt") && opt("rolledBackAt");
}

class FileState implements StateStore {
  private runner: Runner;
  private given: string;
  constructor(runner: Runner, path: string) {
    this.runner = runner;
    this.given = path;
  }

  /** Looked up each time: `install` renames the folder in the middle of its run. */
  private path = () => inPlace(this.runner, this.given);

  private async load(): Promise<StateFile> {
    const path = await this.path();
    let text: string;
    try {
      text = await this.runner.readFile(path);
    } catch (e) {
      if (e instanceof NotFoundError) return { components: {} };
      throw e;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`state file ${path} is not valid JSON`);
    }
    const components = (data as { components?: unknown })?.components;
    if (typeof components !== "object" || components === null || Array.isArray(components)) {
      throw new Error(`state file ${path} has no components object`);
    }
    const folders = (data as { folders?: unknown }).folders;
    if (
      folders !== undefined &&
      (typeof folders !== "object" || folders === null || Array.isArray(folders))
    ) {
      throw new Error(`state file ${path} has no folders object`);
    }
    const last = (data as { lastUpgrade?: unknown }).lastUpgrade;
    if (last !== undefined && !isUpgradeRecord(last)) {
      throw new Error(`state file ${path} has an unreadable lastUpgrade`);
    }
    const adoption = (data as { adoption?: unknown }).adoption;
    if (adoption !== undefined && !isAdoption(adoption)) {
      throw new Error(`state file ${path} has an unreadable adoption`);
    }
    const qdrant = (data as { qdrantAdoption?: unknown }).qdrantAdoption;
    if (qdrant !== undefined && !isQdrantAdoption(qdrant)) {
      throw new Error(`state file ${path} has an unreadable qdrantAdoption`);
    }
    return data as StateFile;
  }

  private async save(data: StateFile): Promise<void> {
    const path = await this.path();
    await this.runner.mkdir(path.slice(0, path.lastIndexOf("/")) || "/", {
      mode: 0o700,
      owner: "root:root",
    });
    await this.runner.writeFile(path, `${JSON.stringify(data, null, 2)}\n`, {
      mode: 0o600,
      owner: "root:root",
    });
  }

  async has(c: Component): Promise<boolean> {
    return Object.hasOwn((await this.load()).components, c);
  }

  async record(c: Component, now: Date): Promise<void> {
    const data = await this.load();
    if (Object.hasOwn(data.components, c)) return;
    data.components[c] = { installedAt: now.toISOString() };
    await this.save(data);
  }

  async forget(c: Component): Promise<void> {
    const data = await this.load();
    if (!Object.hasOwn(data.components, c)) return;
    delete data.components[c];
    await this.save(data);
  }

  async createdFolder(path: string): Promise<boolean> {
    const folders = (await this.load()).folders ?? {};
    return Object.hasOwn(folders, path);
  }

  async recordFolder(path: string, now: Date): Promise<void> {
    const data = await this.load();
    data.folders ??= {};
    if (Object.hasOwn(data.folders, path)) return;
    data.folders[path] = { createdAt: now.toISOString() };
    await this.save(data);
  }

  async lastUpgrade(): Promise<UpgradeRecord | null> {
    return (await this.load()).lastUpgrade ?? null;
  }

  async setLastUpgrade(r: UpgradeRecord): Promise<void> {
    const data = await this.load();
    data.lastUpgrade = { ...r };
    await this.save(data);
  }

  async adoption(): Promise<Adoption | null> {
    return (await this.load()).adoption ?? null;
  }

  async finishAdoption(a: Adoption): Promise<void> {
    const data = await this.load();
    data.adoption = { ...a };
    delete data.adoptionUndoneAt;
    delete data.adoptionLeft; // the new record has it
    await this.save(data);
  }

  async undoAdoption(now: Date, left?: AdoptionLeft): Promise<void> {
    const data = await this.load();
    delete data.components.n8n;
    delete data.components.postgres;
    delete data.adoption;
    data.adoptionUndoneAt = now.toISOString();
    if (left) data.adoptionLeft = left;
    await this.save(data);
  }

  async adoptionLeft(): Promise<AdoptionLeft | null> {
    return (await this.load()).adoptionLeft ?? null;
  }

  async adoptionUndoneAt(): Promise<string | null> {
    return (await this.load()).adoptionUndoneAt ?? null;
  }

  async qdrantAdoption(): Promise<QdrantAdoption | null> {
    return (await this.load()).qdrantAdoption ?? null;
  }

  async finishQdrantAdoption(a: QdrantAdoption, now: Date): Promise<void> {
    const data = await this.load();
    data.components.qdrant ??= { installedAt: now.toISOString() };
    data.qdrantAdoption = { ...a };
    delete data.qdrantAdoptionUndoneAt;
    await this.save(data);
  }

  async undoQdrantAdoption(now: Date): Promise<void> {
    const data = await this.load();
    delete data.components.qdrant;
    delete data.qdrantAdoption;
    data.qdrantAdoptionUndoneAt = now.toISOString();
    await this.save(data);
  }

  async qdrantAdoptionUndoneAt(): Promise<string | null> {
    return (await this.load()).qdrantAdoptionUndoneAt ?? null;
  }
}

export function openState(runner: Runner, path: string = STATE_PATH): StateStore {
  return new FileState(runner, path);
}
