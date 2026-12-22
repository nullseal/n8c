import { test } from "node:test";
import { assertEquals } from "./helpers/assert.ts";
import { RunGuard, type SignalSource } from "../../src/ctl/core/interrupt.ts";

class FakeSignals implements SignalSource {
  handlers = new Map<string, (() => void)[]>();
  add(s: NodeJS.Signals, h: () => void) {
    this.handlers.set(s, [...(this.handlers.get(s) ?? []), h]);
  }
  remove(s: NodeJS.Signals, h: () => void) {
    this.handlers.set(s, (this.handlers.get(s) ?? []).filter((x) => x !== h));
  }
  send(s: string) {
    for (const h of this.handlers.get(s) ?? []) h();
  }
}

function guard() {
  const signals = new FakeSignals();
  const said: string[] = [];
  const exits: number[] = [];
  const g = new RunGuard((l) => said.push(l), (c) => exits.push(c), signals);
  return { g, signals, said, exits };
}

test("SIGHUP is ignored for the whole run", () => {
  const { g, signals, said, exits } = guard();
  signals.send("SIGHUP");
  g.starting("n8n: stop");
  signals.send("SIGHUP");
  assertEquals([said, exits, g.stopRequested()], [[], [], null]);
});

test("a signal before the first action ends the run at once", () => {
  const { signals, said, exits } = guard();
  signals.send("SIGINT");
  assertEquals(said, ["SIGINT: stopped before changing anything"]);
  assertEquals(exits, [1]);
});

test("a signal during the actions is remembered and announced each time", () => {
  const { g, signals, said, exits } = guard();
  g.starting("postgres: db.dump");
  signals.send("SIGTERM");
  signals.send("SIGINT");
  assertEquals(g.stopRequested(), "SIGTERM");
  assertEquals(exits, []);
  assertEquals(said, [
    'stopping after "postgres: db.dump" finishes; the host is left consistent',
    'stopping after "postgres: db.dump" finishes; the host is left consistent',
  ]);
});

test("dispose removes every listener", () => {
  const { g, signals } = guard();
  g.dispose();
  assertEquals([...signals.handlers.values()].flat(), []);
});
