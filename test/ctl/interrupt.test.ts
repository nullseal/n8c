import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("a signal while the run holds is answered and not remembered", () => {
  const { g, signals, said, exits } = guard();
  g.starting("stop and disable n8n-hand.service");
  g.hold();
  signals.send("SIGINT");
  assertEquals([g.stopRequested(), exits], [null, []]);
  assertEquals(said, ["SIGINT: not stopping now, as n8n may be down; the run goes on until n8n runs again"]);
});

test("the answer names what is down, and after a release a signal stops the run again", () => {
  const { g, signals, said } = guard();
  g.starting("stop and disable vector-db.service");
  g.hold("qdrant");
  signals.send("SIGTERM");
  assertEquals(said, ["SIGTERM: not stopping now, as qdrant may be down; the run goes on until qdrant runs again"]);
  g.release();
  signals.send("SIGTERM");
  assertEquals(g.stopRequested(), "SIGTERM");
});

test("dispose removes every listener", () => {
  const { g, signals } = guard();
  g.dispose();
  assertEquals([...signals.handlers.values()].flat(), []);
});

/** Runs `body` in a child of the same runtime with RunGuard imported; returns its output and code. */
async function inChild(body: string): Promise<{ code: number | null; out: string }> {
  const dir = await mkdtemp(join(tmpdir(), "n8c-ctl-"));
  const module = new URL("../../src/ctl/core/interrupt.ts", import.meta.url).href;
  await writeFile(`${dir}/guard.ts`, `import { RunGuard } from ${JSON.stringify(module)};\n${body}\n`);
  const runtime = "Deno" in globalThis ? ["run", "-A", "--no-check"] : [];
  const child = spawn(process.execPath, [...runtime, `${dir}/guard.ts`], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  await rm(dir, { recursive: true, force: true });
  return { code, out };
}

test("on the process's own signals: SIGHUP is ignored, SIGINT before any action exits 1", async () => {
  const res = await inChild(`
const guard = new RunGuard((line) => console.log(line));
process.kill(process.pid, "SIGHUP");
await new Promise((resolve) => setTimeout(resolve, 200));
console.log("alive after SIGHUP");
process.kill(process.pid, "SIGINT");
await new Promise((resolve) => setTimeout(resolve, 5000));
console.log("not reached");
`);
  assertEquals(res, { code: 1, out: "alive after SIGHUP\nSIGINT: stopped before changing anything\n" });
});

test("on the process's own signals: a signal during an action is remembered; dispose lets go", async () => {
  const res = await inChild(`
const count = () => ["SIGHUP", "SIGINT", "SIGTERM"].map((s) => process.listenerCount(s)).join(" ");
const guard = new RunGuard((line) => console.log(line));
console.log(count());
guard.starting("n8n: stop");
process.kill(process.pid, "SIGTERM");
await new Promise((resolve) => setTimeout(resolve, 200));
console.log(guard.stopRequested());
guard.dispose();
console.log(count());
`);
  assertEquals(res, {
    code: 0,
    out: '1 1 1\nstopping after "n8n: stop" finishes; the host is left consistent\nSIGTERM\n0 0 0\n',
  });
});
