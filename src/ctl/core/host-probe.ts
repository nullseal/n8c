/**
 * Parsers for what `discover` reads from a host it did not set up: the process list, the
 * listeners with their processes, a process's systemd unit and environment, and sizes. Pure
 * functions: the caller runs the commands and reads the files.
 */

export interface Proc {
  pid: number;
  /** The command line as `ps` shows it: a process title such as `n8n start` replaces it. */
  args: string;
}

/** `ps -eo pid=,args=`. */
export function parsePs(text: string): Proc[] {
  const procs: Proc[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), args: m[2] });
  }
  return procs;
}

export interface Listener {
  /** As `ss` prints it: `127.0.0.1`, `0.0.0.0`, `*`, `[::]`, `[::1]`; an interface suffix is cut. */
  address: string;
  port: number;
  /** The processes that hold the socket; empty when `ss` shows none. */
  pids: number[];
}

/** `ss -Htlnp`: one listening TCP socket per line, `users:((…,pid=N,…))` at the end. */
export function parseSsProcesses(text: string): Listener[] {
  const listeners: Listener[] = [];
  for (const line of text.split("\n")) {
    const local = line.trim().split(/\s+/)[3];
    if (!local) continue;
    const idx = local.lastIndexOf(":");
    const port = Number(local.slice(idx + 1));
    if (idx < 0 || !Number.isInteger(port) || port <= 0) continue;
    const address = local.slice(0, idx).replace(/%[^\]]*$/, "");
    const pids = [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
    listeners.push({ address, port, pids });
  }
  return listeners;
}

const CONTAINER = /(^|\/)(docker|kubepods|containerd|libpod|lxc)|docker-[0-9a-f]+\.scope|cri-/;

/**
 * `/proc/<pid>/cgroup`: the systemd service the process runs in (`n8n.service`), and whether the
 * path looks like a container's. The cgroup v2 line (`0::`) wins over v1's `name=systemd` line.
 * A container that boots systemd and shares the host's cgroup namespace shows both
 * (`/docker/<id>/system.slice/n8n.service`): whether n8n is in a container other than the one
 * discover runs in is for the PID namespace to tell (`discover.ts`); this is the fallback.
 */
export function unitOfCgroup(text: string): { unit: string | null; container: boolean } {
  const lines = text.split("\n");
  const line = lines.find((l) => l.startsWith("0::")) ??
    lines.find((l) => /^\d+:name=systemd:/.test(l)) ?? "";
  const path = line.slice(line.indexOf(":", line.indexOf(":") + 1) + 1);
  const unit = path.split("/").filter((s) => s.endsWith(".service")).pop() ?? null;
  return { unit, container: CONTAINER.test(path) };
}

/** `/proc/<pid>/environ`: NUL-separated `KEY=value` entries. */
export function parseEnviron(text: string): Map<string, string> {
  const env = new Map<string, string>();
  for (const entry of text.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) env.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  return env;
}

/**
 * A `.env` file as n8n's dotenv reads it: `KEY=value`, an optional `export`, single, double or
 * back quotes, `#` comments (inside quotes a `#` is kept). A quoted value may run over lines; its
 * lines are then no settings of their own. Other lines are skipped.
 */
export function parseDotenv(text: string): Map<string, string> {
  const env = new Map<string, string>();
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let value = m[2].trim();
    const quote = /^["'`]/.exec(value)?.[0];
    if (quote && value.indexOf(quote, 1) < 0) {
      // The line that closes the quote ends with it, or has only a comment after it.
      const closes = new RegExp(`${quote}\\s*(#.*)?$`);
      const end = lines.findIndex((l, at) => at > i && l.includes(quote));
      if (end >= 0 && closes.test(lines[end])) {
        value = [m[2], ...lines.slice(i + 1, end + 1)].join("\n").trim();
        i = end;
      }
    }
    const quoted = /^(["'`])([\s\S]*)\1/.exec(value);
    if (quoted) {
      value = quoted[1] === '"' ? quoted[2].replace(/\\n/g, "\n") : quoted[2];
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    env.set(m[1], value);
  }
  return env;
}

const KIB = 1024;
const MIB = KIB * 1024;
const GIB = MIB * 1024;

/** Bytes as the config writes sizes (`2G`, `2500M`, `512K`); null when no unit fits exactly. */
export function sizeOfBytes(bytes: number): string | null {
  if (!Number.isInteger(bytes) || bytes <= 0) return null;
  if (bytes % GIB === 0) return `${bytes / GIB}G`;
  if (bytes % MIB === 0) return `${bytes / MIB}M`;
  if (bytes % KIB === 0) return `${bytes / KIB}K`;
  return null;
}

function sizeOfMib(mib: number): string {
  return mib % 1024 === 0 ? `${mib / 1024}G` : `${mib}M`;
}

/**
 * Active swap from `/proc/swaps` (KiB) as `system.swapSize`, rounded up to whole MiB: Ubuntu's
 * 4 GiB `/swap.img` is listed one header page short. 0 when there is none.
 */
export function swapSizeOfKb(kb: number): string | 0 {
  if (kb <= 0) return 0;
  return sizeOfMib(Math.ceil(kb / 1024));
}

/** The most `memorySuggestion` gives, in MiB: reached at 8 GiB of RAM. */
export const MEMORY_CAP_MIB = { high: 4096, max: 5120 };

/**
 * `n8n.memoryHigh` and `memoryMax` for a host with `MemTotal` KiB of RAM: half and five eighths,
 * in whole MiB (2G and 2560M on 4 GiB, near the example config's 2G and 2500M), at most 4G and
 * 5G. `uncapped` holds half and five eighths when the cap cut them.
 */
export function memorySuggestion(
  memTotalKb: number,
): { high: string; max: string; uncapped: { high: string; max: string } | null } | null {
  const mib = Math.floor(memTotalKb / 1024);
  if (mib <= 0) return null;
  const high = Math.floor(mib / 2);
  const max = Math.floor(mib * 5 / 8);
  const capped = high > MEMORY_CAP_MIB.high || max > MEMORY_CAP_MIB.max;
  return {
    high: sizeOfMib(Math.min(high, MEMORY_CAP_MIB.high)),
    max: sizeOfMib(Math.min(max, MEMORY_CAP_MIB.max)),
    uncapped: capped ? { high: sizeOfMib(high), max: sizeOfMib(max) } : null,
  };
}
