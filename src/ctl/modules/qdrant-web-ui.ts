import { aptInstall, type AptOptions } from "../core/apt.ts";
import { type CheckItem, item } from "../core/check.ts";
import { type Config, type QdrantConfig, qdrantOf } from "../core/config.ts";
import type { InstallContext } from "../core/context.ts";
import { runChecked } from "../core/exec.ts";
import type { FileOptions, Runner } from "../core/runner.ts";
import type { CheckResult, Step } from "../core/step.ts";
import { waitReady } from "../core/systemd.ts";
import { QDRANT_WEB_UI_ROOT, qdrantWebUiDir } from "../templates/qdrant.ts";
import { NotFoundError } from "../core/errors.ts";

/**
 * The qdrant Web UI (0.2.2, optional block `qdrant.webUi`). The release asset of
 * https://github.com/qdrant/qdrant-web-ui is `dist-qdrant.zip`, the same file for every
 * architecture, holding one folder `dist/` with index.html and the assets. qdrant serves the
 * folder named by `static_content_dir` at /dashboard, without the API key (it whitelists
 * /dashboard only when that folder exists at start); every other path still needs the key.
 */
const RELEASES = "https://github.com/qdrant/qdrant-web-ui/releases/download";
const ASSET = "dist-qdrant.zip";
/** Written last into an unpacked version folder: without it the folder is not complete. */
const MARKER = ".n8c-web-ui";
/** The marker of a folder that 0.11.0 or earlier unpacked. */
const OLD_MARKER = ".n8nctl-web-ui";
/** Unpacking happens in a folder of this name beside the version folders, then a rename. */
const UNPACK_PREFIX = ".n8c-unpack.";
/** A leftover of an unpack that was cut off, of 0.11.0 or earlier too. */
const isUnpack = (name: string) => name.startsWith(UNPACK_PREFIX) || name.startsWith(".n8nctl-unpack.");

const DIR_MODE: FileOptions = { mode: 0o755, owner: "root:root" };
const MARKER_FILE: FileOptions = { mode: 0o644, owner: "root:root" };

export interface WebUiOptions {
  /** How long the served step waits for /dashboard/. Default 30000. */
  servedTimeoutMs?: number;
  /** Pause between probes. Default 1000. */
  servedIntervalMs?: number;
  apt?: AptOptions;
}

type WebUi = NonNullable<QdrantConfig["webUi"]>;

const done: CheckResult = { state: "done" };
const needed = (reason: string): CheckResult => ({ state: "needed", reason });

function markerText(w: WebUi): string {
  return `qdrant-web-ui ${w.version}\nsha256 ${w.sha256}\n`;
}

async function readOrNull(runner: Runner, path: string): Promise<string | null> {
  try {
    return await runner.readFile(path);
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
}

/**
 * Why an entry name of the zip is refused, or null. Every entry must lie below `dist/`, as
 * plain relative names: no absolute path, no `..` or `.` part, no backslash (some unzip
 * builds treat it as a separator), no control character.
 */
function entryProblem(name: string): string | null {
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x1f\x7f]/.test(name)) return "has a control character";
  if (name.includes("\\")) return "has a backslash";
  if (name.startsWith("/")) return "is an absolute path";
  const parts = name.split("/");
  if (parts.some((p) => p === ".." || p === ".")) return "has a .. or . part";
  if (parts[0] !== "dist" || parts.length < 2) return "is not below dist/";
  if (parts.slice(1, -1).some((p) => p === "")) return "has an empty part";
  return null;
}

/** An entry name for a message, control characters made visible as "?". */
function shown(name: string): string {
  // deno-lint-ignore no-control-regex
  return name.replace(/[\x00-\x1f\x7f]/g, "?");
}

/**
 * Read the zip's table of contents and refuse anything unsafe before a byte is unpacked:
 * a bad name (see `entryProblem`), or an entry that is not a plain file or folder (a symlink
 * above all). `unzip -Z1` gives the names, `unzip -Z` the type letter of each entry.
 */
async function checkArchive(runner: Runner, zip: string): Promise<void> {
  const refuse = (what: string) => {
    throw new Error(`${ASSET} refused: ${what}; nothing was unpacked`);
  };
  const names = (await runChecked(runner, "unzip", ["-Z1", zip])).stdout.split("\n")
    .filter((n) => n !== "");
  if (names.length === 0) refuse("it has no entries");
  for (const n of names) {
    const problem = entryProblem(n);
    if (problem) refuse(`entry "${shown(n)}" ${problem}`);
  }
  if (!names.includes("dist/index.html")) refuse("it has no dist/index.html");
  // Entry lines start with the permission string, for example
  // "-rw-r--r--  3.0 unx   811564 tx defN 26-May-21 13:49 dist/openapi.json".
  const entries = (await runChecked(runner, "unzip", ["-Z", zip])).stdout.split("\n")
    .filter((l) => /^\S{7,10}\s+\d+\.\d+\s+\S+\s/.test(l));
  if (entries.length !== names.length) {
    refuse(`its listing has ${entries.length} entries for ${names.length} names`);
  }
  for (const [i, l] of entries.entries()) {
    if (!"-d?".includes(l[0])) {
      refuse(`entry "${shown(names[i])}" is not a plain file or folder (type ${l[0]})`);
    }
  }
}

/** Version folders and unpack leftovers below the root that n8c may remove now. */
async function staleFolders(ctx: InstallContext, keep: string): Promise<string[]> {
  const stale: string[] = [];
  for (const name of await ctx.runner.listDir(QDRANT_WEB_UI_ROOT)) {
    const path = `${QDRANT_WEB_UI_ROOT}/${name}`;
    if (path === keep) continue;
    if (isUnpack(name) || await ctx.state.createdFolder(path)) stale.push(path);
  }
  return stale;
}

async function mktemp(runner: Runner, template: string): Promise<string> {
  const path = (await runChecked(runner, "mktemp", ["-d", template])).stdout.trim();
  const prefix = template.slice(0, template.lastIndexOf("X") - 5);
  if (!path.startsWith(prefix) || path.includes("..")) {
    throw new Error(`mktemp gave an odd path: ${path}`);
  }
  return path;
}

/**
 * Download the zip into a fresh temp folder, check its sha256, check its table of contents;
 * only then unpack it into a fresh folder beside the version folders, make it root-owned and
 * world-readable, write the marker and rename it into place. A failure or a kill at any point
 * leaves no version folder with a marker, so a later run never takes it for complete.
 */
async function installFiles(ctx: InstallContext, w: WebUi, apt: AptOptions): Promise<void> {
  const { runner } = ctx;
  const dir = qdrantWebUiDir(w.version);
  await refuseForeign(ctx, dir);
  const missing: string[] = [];
  if ((await runner.run("curl", ["--version"])).code !== 0) missing.push("ca-certificates", "curl");
  if ((await runner.run("unzip", ["-v"])).code !== 0) missing.push("unzip");
  if (missing.length > 0) await aptInstall(runner, missing, apt);

  const tmp = await mktemp(runner, "/tmp/n8c-qdrant-web-ui.XXXXXX");
  let unpack: string | null = null;
  try {
    const zip = `${tmp}/${ASSET}`;
    const url = `${RELEASES}/v${w.version}/${ASSET}`;
    await runChecked(
      runner,
      "curl",
      ["-fsSL", "--proto", "=https", "--tlsv1.2", "--retry", "3", "-o", zip, url],
      { timeoutMs: 10 * 60 * 1000 },
    );
    const sum = (await runChecked(runner, "sha256sum", [zip])).stdout.trim().split(/\s+/)[0];
    if (sum !== w.sha256) {
      throw new Error(
        `sha256 of ${ASSET} is ${sum}, but qdrant.webUi.sha256 in the config is ${w.sha256}; ` +
          `the download was deleted and nothing was unpacked. qdrant.webUi.sha256 must be the ` +
          `checksum of ${ASSET} of qdrant-web-ui v${w.version}`,
      );
    }
    await checkArchive(runner, zip);

    const root = await runner.stat(QDRANT_WEB_UI_ROOT);
    if (!root) {
      await ctx.state.recordFolder(QDRANT_WEB_UI_ROOT, ctx.now());
      await runner.mkdir(QDRANT_WEB_UI_ROOT, DIR_MODE);
    } else if (!root.isDirectory) {
      throw new Error(`${QDRANT_WEB_UI_ROOT} exists and is not a folder`);
    }
    for (const name of await runner.listDir(QDRANT_WEB_UI_ROOT)) {
      if (isUnpack(name)) await runner.remove(`${QDRANT_WEB_UI_ROOT}/${name}`);
    }
    unpack = await mktemp(runner, `${QDRANT_WEB_UI_ROOT}/${UNPACK_PREFIX}XXXXXX`);
    await runChecked(runner, "unzip", ["-q", "-o", zip, "-d", unpack], {
      timeoutMs: 10 * 60 * 1000,
    });
    const special =
      (await runChecked(runner, "find", [unpack, "!", "-type", "f", "!", "-type", "d"]))
        .stdout.trim();
    if (special !== "") {
      throw new Error(
        `${ASSET} unpacked something that is not a plain file or folder ` +
          `(${special.split("\n")[0]}); it was removed`,
      );
    }
    const files = `${unpack}/dist`;
    if (!(await runner.stat(`${files}/index.html`))?.isFile) {
      throw new Error(`${ASSET} unpacked without dist/index.html; it was removed`);
    }
    await runChecked(runner, "chown", ["-R", "root:root", files]);
    await runChecked(runner, "chmod", ["-R", "u=rwX,go=rX", files]);
    await runner.writeFile(`${files}/${MARKER}`, markerText(w), MARKER_FILE);
    // Recorded before the rename, so a folder that lands is n8c's on the next run.
    await ctx.state.recordFolder(dir, ctx.now());
    // Only n8c's own folder gets here (refuseForeign): an incomplete or other download.
    if (await runner.exists(dir)) await runner.remove(dir);
    await runner.rename(files, dir);
  } finally {
    await runner.remove(tmp);
    if (unpack) await runner.remove(unpack);
  }
}

/** A version folder that exists but that n8c did not create is never touched. */
async function refuseForeign(ctx: InstallContext, dir: string): Promise<void> {
  const st = await ctx.runner.stat(dir);
  if (!st) return;
  if (!st.isDirectory) throw new Error(`${dir} exists and is not a folder`);
  if (!(await ctx.state.createdFolder(dir))) {
    throw new Error(
      `${dir} exists, but n8c did not create it; install never replaces it. Move it away ` +
        `or set another qdrant.webUi.version`,
    );
  }
}

/** The answer of /dashboard/: "HTTP 200", "HTTP 401", or "nothing". */
function answer(status: number): string {
  return status === 0 ? "nothing" : `HTTP ${status}`;
}

/**
 * The two web ui steps. `files` goes before the qdrant config (the folder must exist when
 * qdrant starts, or qdrant serves no ui); `served` goes after readiness: it checks that
 * /dashboard/ answers 200 and only then removes earlier versions n8c installed.
 */
export function webUiSteps(
  ctx: InstallContext,
  w: WebUi,
  opts: WebUiOptions = {},
): { files: Step; served: Step } {
  const { runner } = ctx;
  const dir = qdrantWebUiDir(w.version);
  const url = `http://127.0.0.1:${qdrantOf(ctx.cfg).httpPort}/dashboard/`;

  const files: Step = {
    name: `qdrant web ui ${w.version}`,
    async check() {
      if (!(await runner.stat(dir))) return needed(`${dir} is missing`);
      await refuseForeign(ctx, dir);
      const marker = await readOrNull(runner, `${dir}/${MARKER}`) ??
        await readOrNull(runner, `${dir}/${OLD_MARKER}`);
      if (marker !== markerText(w)) {
        return needed(`${dir} is incomplete or holds another download`);
      }
      const st = (await runner.stat(dir))!;
      const owner = `${st.owner}:${st.group}`;
      if (st.mode !== DIR_MODE.mode || owner !== DIR_MODE.owner) {
        return needed(`${dir} is ${owner} ${st.mode.toString(8)}, want root:root 755`);
      }
      return done;
    },
    apply: () => installFiles(ctx, w, opts.apt ?? {}),
  };

  const served: Step = {
    name: "qdrant web ui served",
    async check() {
      const res = await runner.fetch(url, { timeoutMs: 5000 });
      if (res.status !== 200) return needed(`${url} answers ${answer(res.status)}`);
      const stale = await staleFolders(ctx, dir);
      if (stale.length > 0) return needed(`an earlier web ui is still there: ${stale.join(", ")}`);
      return done;
    },
    async apply() {
      let last = 0;
      const timeoutMs = opts.servedTimeoutMs ?? 30_000;
      const ok = await waitReady(
        async () => (last = (await runner.fetch(url, { timeoutMs: 5000 })).status) === 200,
        { timeoutMs, intervalMs: opts.servedIntervalMs ?? 1000 },
      );
      if (!ok) {
        throw new Error(
          `qdrant does not serve the web ui: ${url} answers ${answer(last)}; earlier versions ` +
            `were kept. See journalctl -u qdrant`,
        );
      }
      for (const path of await staleFolders(ctx, dir)) await runner.remove(path);
    },
  };

  return { files, served };
}

/** The status line of the web ui; only with the `qdrant.webUi` block. */
export async function webUiChecks(runner: Runner, cfg: Config): Promise<CheckItem[]> {
  const qdrant = qdrantOf(cfg);
  const w = qdrant.webUi;
  if (!w) return [];
  const res = await runner.fetch(`http://127.0.0.1:${qdrant.httpPort}/dashboard/`, {
    timeoutMs: 5000,
  });
  return [
    item(
      "qdrant web ui",
      res.status === 200,
      res.status === 200
        ? `qdrant-web-ui ${w.version} served at /dashboard/`
        : `/dashboard/ answers ${answer(res.status)}`,
    ),
  ];
}
