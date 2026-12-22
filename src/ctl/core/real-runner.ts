import { type ChildProcess, spawn } from "node:child_process";
import { constants as fsConstants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import { constants as osConstants } from "node:os";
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
import { AlreadyExistsError, fsError, NotFoundError } from "./errors.ts";

const decoder = new TextDecoder();

/** How long a timed-out program has to exit after SIGTERM before it gets SIGKILL. */
const DEFAULT_KILL_GRACE_MS = 5000;
/** After a timed-out program is gone, how long to wait for a descendant to close the pipes. */
const PIPE_DRAIN_MS = 200;

/**
 * The program, arguments and working folder `run` uses. Every command runs from `/`, never
 * from the operator's working folder: `sudo n8c ctl install` started in a home folder must
 * behave the same (npm, for one, reads a `.npmrc` there), and a user that runuser switches
 * to may not be able to enter the caller's folder.
 */
export function commandLine(
  cmd: string,
  args: string[],
  opts: RunOptions,
): { program: string; args: string[]; cwd: string } {
  if (!opts.user) return { program: cmd, args, cwd: "/" };
  return { program: "runuser", args: ["-u", opts.user, "--", cmd, ...args], cwd: "/" };
}

/** Runs a file system call and reports its errors as the classes of `errors.ts`. */
async function io<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    throw fsError(e);
  }
}

/** Reads a stream to the end. `stop()` ends it early and keeps what was read. */
function collect(
  stream: NodeJS.ReadableStream & { destroy(): void },
): { done: Promise<string>; stop(): void } {
  const chunks: Buffer[] = [];
  let finish!: () => void;
  const done = new Promise<string>((resolve) => {
    finish = () => resolve(decoder.decode(Buffer.concat(chunks)));
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", finish);
    stream.on("close", finish);
    stream.on("error", finish);
  });
  return {
    done,
    stop: () => {
      stream.destroy();
      finish();
    },
  };
}

/** Name for a numeric id from an /etc/passwd or /etc/group style file, or the number itself. */
async function idName(file: string, id: number): Promise<string> {
  try {
    for (const line of (await fs.readFile(file, "utf8")).split("\n")) {
      if (line.startsWith("#")) continue;
      const cols = line.split(":");
      if (cols.length > 2 && Number(cols[2]) === id && cols[2] !== "") return cols[0];
    }
  } catch {
    // Fall through to the number.
  }
  return String(id);
}

/** What `lstat` shows other than a regular file, as `readRegularFile` reports it. */
function kindOf(info: Stats): Exclude<FileRead["kind"], "file"> {
  if (info.isSymbolicLink()) return "symlink";
  if (info.isDirectory()) return "directory";
  if (info.isFIFO()) return "fifo";
  if (info.isCharacterDevice() || info.isBlockDevice()) return "device";
  return info.isSocket() ? "socket" : "other";
}

/** Writes all of `text`; a program that exits or closes stdin early is not an error. */
function feed(child: ChildProcess, text: string): Promise<void> {
  return new Promise((resolve) => {
    const stdin = child.stdin!;
    stdin.on("error", () => resolve());
    stdin.end(text, () => resolve());
  });
}

/** Waits for the program to end, also when it has ended already. */
function exited(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    const ended = { code: child.exitCode, signal: child.signalCode };
    if (ended.code !== null || ended.signal !== null) resolve(ended);
    else child.once("exit", (code, sig) => resolve({ code, signal: sig }));
  });
}

/** The exit code a shell reports: the program's own, or 128 plus the signal that ended it. */
function exitCode(code: number | null, sig: NodeJS.Signals | null): number {
  if (code !== null) return code;
  const n = sig ? osConstants.signals[sig] : undefined;
  return n === undefined ? 1 : 128 + n;
}

export interface RealRunnerOptions {
  /** Time between SIGTERM and SIGKILL for a program that runs past its timeout. Default 5000. */
  killGraceMs?: number;
  /**
   * Start every program in a session of its own (setsid), so the hangup of the terminal and
   * Ctrl-C reach n8c only, never a running npm or pg_restore. For the long runs that stop
   * n8n (`src/ctl/core/interrupt.ts`).
   */
  detached?: boolean;
}

export class RealRunner implements Runner {
  private readonly killGraceMs: number;
  private readonly detached: boolean;

  constructor(opts: RealRunnerOptions = {}) {
    this.killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.detached = opts.detached ?? false;
  }

  async run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const line = commandLine(cmd, args, opts);
    const child = spawn(line.program, line.args, {
      cwd: line.cwd,
      stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      detached: this.detached,
    });
    const started = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      child.once("spawn", () => resolve(null));
      child.once("error", (e) => resolve(e));
    });
    if (started) {
      if (started.code === "ENOENT") {
        return {
          code: COMMAND_NOT_FOUND,
          stdout: "",
          stderr: `${line.program}: command not found`,
        };
      }
      throw fsError(started);
    }
    // Read output while stdin is written, so neither side blocks on a full pipe.
    const stdout = collect(child.stdout!);
    const stderr = collect(child.stderr!);
    const fed = opts.stdin === undefined ? Promise.resolve() : feed(child, opts.stdin);

    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const termTimer = opts.timeoutMs
      ? setTimeout(() => {
        timedOut = true;
        // kill() of a program that is gone already is a no-op, on Node.js and on Deno.
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), this.killGraceMs);
      }, opts.timeoutMs)
      : undefined;
    let status: { code: number | null; signal: NodeJS.Signals | null };
    try {
      status = await exited(child);
    } finally {
      clearTimeout(termTimer);
      clearTimeout(killTimer);
    }
    await fed;
    if (timedOut) {
      // A descendant of the killed program may still hold the pipes open.
      const drained = setTimeout(() => {
        stdout.stop();
        stderr.stop();
      }, PIPE_DRAIN_MS);
      await Promise.all([stdout.done, stderr.done]);
      clearTimeout(drained);
    }
    const result: RunResult = {
      code: exitCode(status.code, status.signal),
      stdout: await stdout.done,
      stderr: await stderr.done,
    };
    if (timedOut) result.timedOut = true;
    return result;
  }

  readFile(path: string): Promise<string> {
    return io(() => fs.readFile(path, "utf8"));
  }

  async readRegularFile(
    path: string,
    maxBytes: number,
    opts: { timeoutMs?: number } = {},
  ): Promise<FileRead> {
    let before: Stats;
    try {
      before = await fs.lstat(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
      throw fsError(e);
    }
    if (!before.isFile()) return { kind: kindOf(before) };
    if (before.size > maxBytes) return { kind: "too large" };
    const read = (async (): Promise<FileRead> => {
      // O_NOFOLLOW and O_NONBLOCK: a symlink or FIFO put in place after the lstat is neither
      // followed nor waited on. The dev and ino comparison below is the second guard.
      let file: fs.FileHandle;
      try {
        file = await fs.open(
          path,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
        );
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ELOOP") return { kind: "changed" };
        throw fsError(e);
      }
      try {
        const now = await file.stat();
        if (!now.isFile() || now.dev !== before.dev || now.ino !== before.ino) {
          return { kind: "changed" };
        }
        const buf = Buffer.alloc(maxBytes + 1);
        let at = 0;
        while (at < buf.length) {
          const { bytesRead } = await file.read(buf, at, buf.length - at, null);
          if (bytesRead === 0) break;
          at += bytesRead;
        }
        return at > maxBytes
          ? { kind: "too large" }
          : { kind: "file", text: decoder.decode(buf.subarray(0, at)) };
      } finally {
        await file.close();
      }
    })();
    if (!opts.timeoutMs) return await read;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<FileRead>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timed out" }), opts.timeoutMs);
    });
    try {
      return await Promise.race([read, late]);
    } finally {
      clearTimeout(timer);
      read.catch(() => {});
    }
  }

  async writeFile(path: string, content: string, opts: FileOptions = {}): Promise<void> {
    const tmp = await this.writeTemp(path, content, opts);
    try {
      await io(() => fs.rename(tmp, path));
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  async createFile(path: string, content: string, opts: FileOptions = {}): Promise<void> {
    const tmp = await this.writeTemp(path, content, opts);
    try {
      await io(() => fs.link(tmp, path));
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }

  /** A new temp file next to `path` with the content, flushed, with its mode and owner. */
  private async writeTemp(path: string, content: string, opts: FileOptions): Promise<string> {
    const mode = opts.mode ?? 0o644;
    const tmp = `${path}.tmp-${crypto.randomUUID()}`;
    try {
      const file = await io(() => fs.open(tmp, "wx", mode));
      try {
        await file.writeFile(content);
        // Through the open file, and `chown -h` below: the folder may belong to another user, who
        // could put a link to some other file at `tmp` meanwhile.
        await io(() => file.chmod(mode));
        // Flush to disk before the rename, so a crash cannot leave an empty file in place.
        await file.sync();
      } finally {
        await file.close();
      }
      if (opts.owner) {
        const res = await this.run("chown", ["-h", opts.owner, tmp]);
        if (res.code !== 0) throw new Error(`chown ${opts.owner} failed: ${res.stderr.trim()}`);
      }
      return tmp;
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  async exists(path: string): Promise<boolean> {
    try {
      await io(() => fs.stat(path));
      return true;
    } catch (e) {
      if (e instanceof NotFoundError) return false;
      throw e;
    }
  }

  async stat(path: string): Promise<FileStat | null> {
    let info: Stats;
    try {
      info = await io(() => fs.stat(path));
    } catch (e) {
      if (e instanceof NotFoundError) return null;
      throw e;
    }
    return {
      mode: info.mode & 0o7777,
      owner: await idName("/etc/passwd", info.uid),
      group: await idName("/etc/group", info.gid),
      isFile: info.isFile(),
      isDirectory: info.isDirectory(),
      size: info.size,
    };
  }

  async mkdir(path: string, opts: FolderOptions = {}): Promise<void> {
    const mode = opts.mode ?? 0o755;
    try {
      await io(() => fs.mkdir(path, { recursive: true, mode: 0o755 }));
    } catch (e) {
      if (e instanceof AlreadyExistsError) {
        throw new AlreadyExistsError(`${path} exists and is not a folder`);
      }
      throw e;
    }
    // Only a folder will do, also where something else made the path in the meantime.
    if (!(await io(() => fs.stat(path))).isDirectory()) {
      throw new AlreadyExistsError(`${path} exists and is not a folder`);
    }
    if (opts.noFollow) await this.chmodFolder(path, mode);
    else await io(() => fs.chmod(path, mode));
    if (opts.owner) {
      const res = await this.run("chown", [...(opts.noFollow ? ["-h"] : []), opts.owner, path]);
      if (res.code !== 0) throw new Error(`chown ${opts.owner} failed: ${res.stderr.trim()}`);
    }
  }

  /** Sets the mode of the folder at `path` itself; a symlink there is refused, not followed. */
  private async chmodFolder(path: string, mode: number): Promise<void> {
    const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fsConstants;
    let folder: fs.FileHandle;
    try {
      folder = await fs.open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOTDIR" && code !== "ELOOP") throw fsError(e);
      throw new AlreadyExistsError(
        `${path} is a symbolic link, so its mode and owner were left alone; set them on its ` +
          "target yourself or replace the link with a folder",
      );
    }
    try {
      await io(() => folder.chmod(mode));
    } finally {
      await folder.close();
    }
  }

  async listDir(path: string): Promise<string[]> {
    let names: string[];
    try {
      names = await io(() => fs.readdir(path));
    } catch (e) {
      if (e instanceof NotFoundError) return [];
      throw e;
    }
    return names.sort();
  }

  remove(path: string): Promise<void> {
    return io(() => fs.rm(path, { recursive: true }));
  }

  rename(from: string, to: string): Promise<void> {
    return io(() => fs.rename(from, to));
  }

  async fetch(url: string, opts: FetchOptions = {}): Promise<FetchResult> {
    try {
      const res = await fetch(url, {
        method: opts.method ?? "GET",
        headers: opts.headers,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
      });
      return { status: res.status, body: await res.text() };
    } catch (e) {
      return { status: 0, body: e instanceof Error ? e.message : String(e) };
    }
  }
}
