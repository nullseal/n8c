export interface RunOptions {
  /** Text written to the program's stdin. */
  stdin?: string;
  /** Extra environment variables for the program. */
  env?: Record<string, string>;
  /** Run as this system user instead of the current one. */
  user?: string;
  timeoutMs?: number;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** True when the program was stopped because it ran past timeoutMs. */
  timedOut?: boolean;
}

export interface FileOptions {
  /** File mode, for example 0o600. Default 0o644. */
  mode?: number;
  /** Owner in chown form, for example "root:n8n". */
  owner?: string;
}

export interface FolderOptions extends FileOptions {
  /**
   * Refuse a symlink at the path instead of changing the mode and owner of its target. For a
   * folder inside one that another user owns, who could put a link there.
   */
  noFollow?: boolean;
}

export interface FileStat {
  /** Permission bits only, for example 0o640. */
  mode: number;
  /** Owner user name, or the numeric uid when the name is unknown. */
  owner: string;
  /** Owner group name, or the numeric gid when the name is unknown. */
  group: string;
  isFile: boolean;
  isDirectory: boolean;
  /** Size in bytes (of the entry itself for a folder). */
  size: number;
}

export interface FetchOptions {
  /** Default GET. */
  method?: "GET" | "POST" | "DELETE";
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface FetchResult {
  /** HTTP status, or 0 when there was no answer. */
  status: number;
  body: string;
}

/**
 * What `readRegularFile` found. Only a regular file is opened; `changed` is a file that was
 * replaced between the `lstat` and the `open`.
 */
export type FileRead =
  | { kind: "file"; text: string }
  | { kind: "missing" | "too large" | "timed out" | "changed" }
  | { kind: "symlink" | "fifo" | "device" | "socket" | "directory" | "other" };

/** Exit code reported when the program does not exist. */
export const COMMAND_NOT_FOUND = 127;

export interface Runner {
  run(cmd: string, args: string[], opts?: RunOptions): Promise<RunResult>;
  /** Rejects with NotFoundError when the file is missing. */
  readFile(path: string): Promise<string>;
  /**
   * Reads a file only when `lstat` shows a regular file of at most `maxBytes`: a symlink, FIFO,
   * device, socket or folder is never opened or followed. For a path in a folder another user
   * owns. Other errors than a missing path reject.
   */
  readRegularFile(path: string, maxBytes: number, opts?: { timeoutMs?: number }): Promise<FileRead>;
  /** Atomic: writes a temp file next to the target, then renames it. */
  writeFile(path: string, content: string, opts?: FileOptions): Promise<void>;
  /**
   * As writeFile, but never replaces anything at `path`, a dangling symlink included: the temp
   * file is hard-linked to `path`, which rejects with AlreadyExistsError when it exists.
   */
  createFile(path: string, content: string, opts?: FileOptions): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Follows symlinks. Null when the path is missing. */
  stat(path: string): Promise<FileStat | null>;
  /**
   * Creates the folder and any missing parents. Mode (default 0o755) and owner
   * are applied to the leaf, also when it already exists; parents it creates get
   * 0o755 and the caller as owner. Rejects when the path exists and is not a folder.
   */
  mkdir(path: string, opts?: FolderOptions): Promise<void>;
  /** Names of the entries in a folder; empty when the folder is missing. */
  listDir(path: string): Promise<string[]>;
  /** Removes a file, or a folder with everything in it. */
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  fetch(url: string, opts?: FetchOptions): Promise<FetchResult>;
}
