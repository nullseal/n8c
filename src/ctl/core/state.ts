import type { Runner } from "./runner.ts";
import { NotFoundError } from "./errors.ts";

/** Where n8c records what it installed (root 600). */
export const STATE_PATH = "/var/lib/n8nctl/state.json";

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
  private path: string;
  constructor(runner: Runner, path: string) {
    this.runner = runner;
    this.path = path;
  }

  private async load(): Promise<StateFile> {
    let text: string;
    try {
      text = await this.runner.readFile(this.path);
    } catch (e) {
      if (e instanceof NotFoundError) return { components: {} };
      throw e;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`state file ${this.path} is not valid JSON`);
    }
    const components = (data as { components?: unknown })?.components;
    if (typeof components !== "object" || components === null || Array.isArray(components)) {
      throw new Error(`state file ${this.path} has no components object`);
    }
    const folders = (data as { folders?: unknown }).folders;
    if (
      folders !== undefined &&
      (typeof folders !== "object" || folders === null || Array.isArray(folders))
    ) {
      throw new Error(`state file ${this.path} has no folders object`);
    }
    const last = (data as { lastUpgrade?: unknown }).lastUpgrade;
    if (last !== undefined && !isUpgradeRecord(last)) {
      throw new Error(`state file ${this.path} has an unreadable lastUpgrade`);
    }
    return data as StateFile;
  }

  private async save(data: StateFile): Promise<void> {
    await this.runner.mkdir(this.path.slice(0, this.path.lastIndexOf("/")) || "/", {
      mode: 0o700,
      owner: "root:root",
    });
    await this.runner.writeFile(this.path, `${JSON.stringify(data, null, 2)}\n`, {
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
}

export function openState(runner: Runner, path: string = STATE_PATH): StateStore {
  return new FileState(runner, path);
}
