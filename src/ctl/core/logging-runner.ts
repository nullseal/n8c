import type {
  FetchOptions,
  FetchResult,
  FileOptions,
  FileRead,
  FileStat,
  FolderOptions,
  Runner,
  RunOptions,
  RunResult,
} from "./runner.ts";

function fileOpts(opts: FileOptions | undefined): string {
  const parts: string[] = [];
  if (opts?.mode !== undefined) parts.push(`mode ${opts.mode.toString(8)}`);
  if (opts?.owner) parts.push(`owner ${opts.owner}`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/**
 * A Runner that writes every command line, exit code and file change to `sink`
 * (the run's log file) and passes the call on. It never writes stdin, the values
 * of environment variables or file content: those are where secrets travel.
 * Reads are not logged.
 */
export class LoggingRunner implements Runner {
  private inner: Runner;
  private sink: (line: string) => void;
  constructor(inner: Runner, sink: (line: string) => void) {
    this.inner = inner;
    this.sink = sink;
  }

  async run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const extra: string[] = [];
    if (opts.user) extra.push(`as ${opts.user}`);
    if (opts.env && Object.keys(opts.env).length) {
      extra.push(`env ${Object.keys(opts.env).join(" ")}`);
    }
    if (opts.stdin !== undefined) extra.push("with stdin");
    this.sink(`$ ${[cmd, ...args].join(" ")}${extra.length ? ` (${extra.join(", ")})` : ""}`);
    const res = await this.inner.run(cmd, args, opts);
    this.sink(`  exit ${res.code}${res.timedOut ? " (timed out)" : ""}`);
    return res;
  }

  readFile(path: string): Promise<string> {
    return this.inner.readFile(path);
  }

  readRegularFile(
    path: string,
    maxBytes: number,
    opts?: { timeoutMs?: number },
  ): Promise<FileRead> {
    return this.inner.readRegularFile(path, maxBytes, opts);
  }

  writeFile(path: string, content: string, opts?: FileOptions): Promise<void> {
    this.sink(`write ${path}${fileOpts(opts)}`);
    return this.inner.writeFile(path, content, opts);
  }

  createFile(path: string, content: string, opts?: FileOptions): Promise<void> {
    this.sink(`create ${path}${fileOpts(opts)}`);
    return this.inner.createFile(path, content, opts);
  }

  exists(path: string): Promise<boolean> {
    return this.inner.exists(path);
  }

  stat(path: string): Promise<FileStat | null> {
    return this.inner.stat(path);
  }

  mkdir(path: string, opts?: FolderOptions): Promise<void> {
    this.sink(`mkdir ${path}${fileOpts(opts)}`);
    return this.inner.mkdir(path, opts);
  }

  listDir(path: string): Promise<string[]> {
    return this.inner.listDir(path);
  }

  remove(path: string): Promise<void> {
    this.sink(`remove ${path}`);
    return this.inner.remove(path);
  }

  rename(from: string, to: string): Promise<void> {
    this.sink(`rename ${from} -> ${to}`);
    return this.inner.rename(from, to);
  }

  fetch(url: string, opts?: FetchOptions): Promise<FetchResult> {
    return this.inner.fetch(url, opts);
  }
}
