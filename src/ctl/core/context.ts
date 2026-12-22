import type { Config } from "./config.ts";
import type { Logger } from "./log.ts";
import type { Runner } from "./runner.ts";
import type { StateStore } from "./state.ts";

/** Everything an install step needs. Steps reach the system only through `runner`. */
export interface InstallContext {
  runner: Runner;
  cfg: Config;
  state: StateStore;
  log: Logger;
  now: () => Date;
  /** Absolute path of the config file this run uses (`--config`); units that call n8c name it. */
  configPath: string;
}
