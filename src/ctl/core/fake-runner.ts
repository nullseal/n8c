import {
  COMMAND_NOT_FOUND,
  type FetchOptions,
  type FetchResult,
  type FileOptions,
  type FileRead,
  type FileStat,
  type FolderOptions,
  type Runner,
  type RunOptions,
  type RunResult,
} from "./runner.ts";
import { AlreadyExistsError, NotFoundError, PermissionDeniedError } from "./errors.ts";

export interface RecordedCall {
  cmd: string;
  args: string[];
  opts: RunOptions;
  /** The command and its arguments joined with spaces. */
  line: string;
}

interface Handler {
  match: string | RegExp;
  result: Partial<RunResult>;
}

/** "root:n8n" -> owner root, group n8n; "n8n" -> owner and group n8n, as chown would not set it. */
function ownerOf(opts: FileOptions | undefined): { owner: string; group: string } {
  const [owner, group] = (opts?.owner ?? "root:root").split(":");
  return { owner, group: group || "root" };
}

/**
 * In-memory Runner for tests. Nothing touches the real system.
 *
 * Files live in `files` (content) and `fileOptions` (mode and owner as written).
 * Folders made with `mkdir` live in `dirs`; a folder is also implied by any file
 * or folder below it (mode 0o755, root:root). Tests may seed all three maps.
 */
export class FakeRunner implements Runner {
  calls: RecordedCall[] = [];
  files = new Map<string, string>();
  fileOptions = new Map<string, FileOptions>();
  /** Folders created with mkdir, with the mode and owner last applied. */
  dirs = new Map<string, FileOptions>();
  responses = new Map<string, FetchResult>();
  /** Every fetch, in order: the method (GET when not given), the URL and the options. */
  fetchLog: { method: string; url: string; opts: FetchOptions }[] = [];
  /** Paths, and everything under them, that readFile and listDir reject as PermissionDenied. */
  denied = new Set<string>();
  /** Paths that readRegularFile reports as this kind instead of reading them. */
  kinds = new Map<string, Exclude<FileRead["kind"], "file">>();
  private handlers: Handler[] = [];

  /** Answer a command line. A string must equal the whole line. Later handlers win. */
  on(match: string | RegExp, result: Partial<RunResult> = {}): this {
    this.handlers.push({ match, result });
    return this;
  }

  run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const line = [cmd, ...args].join(" ");
    this.calls.push({ cmd, args, opts, line });
    for (let i = this.handlers.length - 1; i >= 0; i--) {
      const h = this.handlers[i];
      const hit = typeof h.match === "string" ? line === h.match : h.match.test(line);
      if (hit) return Promise.resolve({ code: 0, stdout: "", stderr: "", ...h.result });
    }
    return Promise.resolve({
      code: COMMAND_NOT_FOUND,
      stdout: "",
      stderr: `${cmd}: command not found`,
    });
  }

  private deny(path: string): Promise<never> | null {
    for (const d of this.denied) {
      if (path === d || path.startsWith(`${d}/`)) {
        return Promise.reject(new PermissionDeniedError("permission denied"));
      }
    }
    return null;
  }

  /** Every file and folder path that exists, explicit or implied. */
  private allPaths(): string[] {
    return [...this.files.keys(), ...this.dirs.keys()];
  }

  private isDir(path: string): boolean {
    if (this.dirs.has(path)) return true;
    const prefix = path === "/" ? "/" : `${path}/`;
    return this.allPaths().some((k) => k.startsWith(prefix));
  }

  readFile(path: string): Promise<string> {
    const denied = this.deny(path);
    if (denied) return denied;
    const content = this.files.get(path);
    if (content === undefined) return Promise.reject(new NotFoundError(path));
    return Promise.resolve(content);
  }

  readRegularFile(path: string, maxBytes: number): Promise<FileRead> {
    const denied = this.deny(path);
    if (denied) return denied;
    const kind = this.kinds.get(path);
    if (kind) return Promise.resolve({ kind });
    const content = this.files.get(path);
    if (content === undefined) {
      return Promise.resolve({ kind: this.isDir(path) ? "directory" : "missing" });
    }
    if (new TextEncoder().encode(content).length > maxBytes) {
      return Promise.resolve({ kind: "too large" });
    }
    return Promise.resolve({ kind: "file", text: content });
  }

  writeFile(path: string, content: string, opts: FileOptions = {}): Promise<void> {
    this.files.set(path, content);
    this.fileOptions.set(path, opts);
    return Promise.resolve();
  }

  createFile(path: string, content: string, opts: FileOptions = {}): Promise<void> {
    if (this.files.has(path) || this.isDir(path) || this.kinds.has(path)) {
      return Promise.reject(new AlreadyExistsError(`${path} exists`));
    }
    return this.writeFile(path, content, opts);
  }

  exists(path: string): Promise<boolean> {
    return Promise.resolve(this.files.has(path) || this.isDir(path));
  }

  stat(path: string): Promise<FileStat | null> {
    if (this.files.has(path)) {
      const opts = this.fileOptions.get(path);
      return Promise.resolve({
        mode: opts?.mode ?? 0o644,
        ...ownerOf(opts),
        isFile: true,
        isDirectory: false,
        size: new TextEncoder().encode(this.files.get(path)!).length,
      });
    }
    if (this.isDir(path)) {
      const opts = this.dirs.get(path);
      return Promise.resolve({
        mode: opts?.mode ?? 0o755,
        ...ownerOf(opts),
        isFile: false,
        isDirectory: true,
        size: 4096,
      });
    }
    return Promise.resolve(null);
  }

  mkdir(path: string, opts: FolderOptions = {}): Promise<void> {
    if (this.files.has(path)) {
      return Promise.reject(new AlreadyExistsError(`${path} is a file`));
    }
    const before = this.dirs.get(path) ?? {};
    // The leaf gets the mode (default 0o755) every time; the owner only when given.
    this.dirs.set(path, {
      mode: opts.mode ?? 0o755,
      owner: opts.owner ?? before.owner,
    });
    return Promise.resolve();
  }

  listDir(path: string): Promise<string[]> {
    const denied = this.deny(path);
    if (denied) return denied;
    const prefix = `${path}/`;
    const names = new Set<string>();
    for (const key of this.allPaths()) {
      if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split("/")[0]);
    }
    return Promise.resolve([...names].sort());
  }

  remove(path: string): Promise<void> {
    const prefix = `${path}/`;
    for (const key of [...this.files.keys()]) {
      if (key === path || key.startsWith(prefix)) {
        this.files.delete(key);
        this.fileOptions.delete(key);
      }
    }
    for (const key of [...this.dirs.keys()]) {
      if (key === path || key.startsWith(prefix)) this.dirs.delete(key);
    }
    return Promise.resolve();
  }

  /** Moves a file, or a folder with everything in it. */
  rename(from: string, to: string): Promise<void> {
    const content = this.files.get(from);
    if (content === undefined) {
      if (!this.isDir(from)) return Promise.reject(new NotFoundError(from));
      const moved = (key: string) => key === from || key.startsWith(`${from}/`);
      const target = (key: string) => to + key.slice(from.length);
      for (const key of [...this.files.keys()].filter(moved)) {
        this.files.set(target(key), this.files.get(key)!);
        this.fileOptions.set(target(key), this.fileOptions.get(key) ?? {});
        this.files.delete(key);
        this.fileOptions.delete(key);
      }
      for (const key of [...this.dirs.keys()].filter(moved)) {
        this.dirs.set(target(key), this.dirs.get(key)!);
        this.dirs.delete(key);
      }
      return Promise.resolve();
    }
    this.files.set(to, content);
    this.fileOptions.set(to, this.fileOptions.get(from) ?? {});
    this.files.delete(from);
    this.fileOptions.delete(from);
    return Promise.resolve();
  }

  /**
   * Answers from `responses`, keyed by "<METHOD> <url>" first and then by the URL alone (any
   * method).
   */
  fetch(url: string, opts: FetchOptions = {}): Promise<FetchResult> {
    const method = opts.method ?? "GET";
    this.fetchLog.push({ method, url, opts });
    return Promise.resolve(
      this.responses.get(`${method} ${url}`) ?? this.responses.get(url) ??
        { status: 0, body: "connection refused" },
    );
  }
}
