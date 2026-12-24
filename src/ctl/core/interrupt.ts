import type { ActionWatch } from "./action.ts";

type StopSignal = "SIGINT" | "SIGTERM";

/** Where signal listeners go; the process's own outside tests. */
export interface SignalSource {
  add(signal: NodeJS.Signals, handler: () => void): void;
  remove(signal: NodeJS.Signals, handler: () => void): void;
}

const PROCESS_SIGNALS: SignalSource = {
  add: (s, h) => void process.on(s, h),
  remove: (s, h) => void process.off(s, h),
};

/**
 * Keeps a long run that changes the host going until it is at a consistent point:
 *
 * - SIGHUP (the SSH session dropped) is ignored for the whole run.
 * - SIGINT or SIGTERM before the first action ends the run at once with exit 1: nothing has
 *   changed yet.
 * - SIGINT or SIGTERM once an action started is remembered: `runActions` stops before the next
 *   action and the command reports that like a failure. Every such signal prints a line.
 * - After `hold` both are only answered with a line: the run goes on to its end.
 *
 * The children the run starts must be in sessions of their own (`RealRunner`'s `detached`),
 * so the terminal's signals reach only this process.
 */
export class RunGuard implements ActionWatch {
  private signal: StopSignal | null = null;
  private current: string | null = null;
  /** What is down since `hold`; null before it. */
  private held: string | null = null;
  private readonly handlers: [NodeJS.Signals, () => void][];
  private readonly say: (line: string) => void;
  private readonly exit: (code: number) => void;
  private readonly signals: SignalSource;

  constructor(
    say: (line: string) => void,
    exit: (code: number) => void = (code) => process.exit(code),
    signals: SignalSource = PROCESS_SIGNALS,
  ) {
    this.say = say;
    this.exit = exit;
    this.signals = signals;
    this.handlers = [
      ["SIGHUP", () => {}],
      ["SIGINT", () => this.stop("SIGINT")],
      ["SIGTERM", () => this.stop("SIGTERM")],
    ];
    for (const [s, h] of this.handlers) this.signals.add(s, h);
  }

  starting(name: string): void {
    this.current = name;
  }

  stopRequested(): string | null {
    return this.signal;
  }

  hold(what = "n8n"): void {
    this.held = what;
  }

  release(): void {
    this.held = null;
  }

  dispose(): void {
    for (const [s, h] of this.handlers) this.signals.remove(s, h);
  }

  private stop(signal: StopSignal): void {
    if (this.current === null) {
      this.say(`${signal}: stopped before changing anything`);
      this.exit(1);
      return;
    }
    if (this.held !== null) {
      this.say(
        `${signal}: not stopping now, as ${this.held} may be down; the run goes on until ${this.held} runs again`,
      );
      return;
    }
    this.signal ??= signal;
    this.say(`stopping after "${this.current}" finishes; the host is left consistent`);
  }
}
