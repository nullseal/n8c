import { chmodSync, closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { fsError } from "./errors.ts";

export interface Logger {
  info(line: string): void;
  error(line: string): void;
}

/** Keeps lines in memory; used by tests and by read-only commands. */
export class MemoryLogger implements Logger {
  lines: string[] = [];
  info(line: string): void {
    this.lines.push(line);
  }
  error(line: string): void {
    this.lines.push(`ERROR ${line}`);
  }
}

/**
 * An echo that never throws: after its first failure (a terminal that hung up gives EIO, a
 * closed pipe EPIPE) it drops every line. A run must not end because its console went away;
 * the run log keeps every line.
 */
export function safeEcho(echo: (line: string) => void): (line: string) => void {
  let gone = false;
  return (line) => {
    if (gone) return;
    try {
      echo(line);
    } catch {
      gone = true;
    }
  };
}

/** Prints each line; errors are marked like in the log file. */
export class ConsoleLogger implements Logger {
  private echo: (line: string) => void;

  constructor(echo: (line: string) => void = console.log) {
    this.echo = safeEcho(echo);
  }
  info(line: string): void {
    this.echo(line);
  }
  error(line: string): void {
    this.echo(`ERROR ${line}`);
  }
}

/** File name for one run, for example 20261213T031507Z-install.log. */
export function logFileName(command: string, now: Date): string {
  const ts = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${ts}-${command}.log`;
}

/** Appends each line to a root-only file and echoes it to the console. */
export class FileLogger implements Logger {
  readonly path: string;
  private fd: number;
  private echo: (line: string) => void;

  constructor(path: string, echo: (line: string) => void = console.log) {
    this.path = path;
    this.echo = safeEcho(echo);
    const dir = path.slice(0, path.lastIndexOf("/"));
    // A refused folder or file is PermissionDeniedError, which main reports as "must run as
    // root".
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        // mkdir leaves an existing folder as it was; tighten it too.
        chmodSync(dir, 0o700);
      } catch {
        // Not ours to change.
      }
      this.fd = openSync(path, "a", 0o600);
      chmodSync(path, 0o600);
    } catch (e) {
      throw fsError(e);
    }
  }

  info(line: string): void {
    this.write(line);
  }

  error(line: string): void {
    this.write(`ERROR ${line}`);
  }

  /** A line for the file only, such as a command line; not echoed. */
  detail(line: string): void {
    this.append(line);
  }

  close(): void {
    closeSync(this.fd);
  }

  private append(line: string): void {
    writeSync(this.fd, `${new Date().toISOString()} ${line}\n`);
  }

  private write(line: string): void {
    this.append(line);
    this.echo(line);
  }
}
