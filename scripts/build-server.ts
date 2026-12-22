// Builds the n8c server binaries (`npm run build:server`): `deno compile` of src/server.ts for
// Linux x86_64 and aarch64, into dist-server/n8c-linux-x86_64, dist-server/n8c-linux-aarch64 and
// dist-server/SHA256SUMS (sha256sum's format). A server has no Node.js before `n8c ctl install`, so
// the binary carries Deno's runtime. tsc checks the types; deno compile runs with --no-check.
//
// Each binary is compiled into a temporary folder under dist-server/ under its final file name
// (deno compile embeds the output file's name, not its folder, so the same source gives the same
// bytes), checked, and renamed into place only when every binary of the run passed. A failed run
// changes nothing under the final names. The check reads the ELF header: with DENORT_BIN set, deno compile once
// wrote an x86_64 file named aarch64. The binary for this machine's architecture must also print
// package.json's version.
//
//   npm run build:server                      both architectures; deno compile downloads runtimes
//   npm run build:server -- --arch x86_64     one architecture; SHA256SUMS lists only it
//   DENORT_BIN_X86_64=<denort> DENORT_BIN_AARCH64=<denort> npm run build:server
//                                             local runtimes, one per architecture
//   DENORT_BIN=<denort> npm run build:server -- --arch aarch64
//                                             deno compile's own variable: it embeds that runtime
//                                             for any --target, so it is refused for two arches
//
// Exit codes: 0 built, 1 a step or check failed, 2 wrong arguments or variables.
//
// The pure parts (arguments, runtimes, ELF check, SHA256SUMS text) are exported for
// test/build-server.test.ts; importing this file builds nothing.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const ARCHES = ['x86_64', 'aarch64'] as const;
export type Arch = typeof ARCHES[number];

export const DENO_TARGETS: Record<Arch, string> = {
  x86_64: 'x86_64-unknown-linux-gnu',
  aarch64: 'aarch64-unknown-linux-gnu',
};
// ELF e_machine values.
export const ELF_MACHINES: Record<Arch, number> = { x86_64: 0x3e, aarch64: 0xb7 };
// The variable that names a local Deno runtime (denort) for one architecture.
export const RUNTIME_VARIABLES: Record<Arch, string> = {
  x86_64: 'DENORT_BIN_X86_64',
  aarch64: 'DENORT_BIN_AARCH64',
};
export const SUMS_FILE = 'SHA256SUMS';
// The bytes checkElf reads: e_ident (16), e_type (2) and e_machine (2).
export const ELF_HEADER_BYTES = 20;
// A temporary build folder this old belongs to a build that was killed: the next build removes it.
const STALE_BUILD_MS = 60 * 60 * 1000;
const RUN_TIMEOUT_MS = 60_000;

export const USAGE = `Usage: npm run build:server [-- --arch <x86_64|aarch64> ...]

Builds the n8c server binaries from src/server.ts with deno compile:
dist-server/n8c-linux-x86_64, dist-server/n8c-linux-aarch64 and dist-server/SHA256SUMS.

  --arch <arch>   build only this architecture (x86_64 or aarch64); repeat it for both.
                  SHA256SUMS then lists only the binaries this run built.
  -h, --help      print this text

deno compile downloads Deno's runtime for each target. Where it cannot, set DENORT_BIN_X86_64 and
DENORT_BIN_AARCH64 to a local runtime (denort) of each architecture. DENORT_BIN, which deno compile
uses for every target, is accepted only when it serves one architecture.`;

// Wrong arguments or variables (exit 2); every other failure exits 1.
export class UsageError extends Error {}

export function binaryName(arch: Arch): string {
  return `n8c-linux-${arch}`;
}

export interface BuildArgs {
  arches: Arch[];
  help: boolean;
}

// Reads the script's arguments. No --arch means both architectures. The order is always
// x86_64 then aarch64, whatever the order of the flags.
export function readArgs(args: string[]): BuildArgs {
  let values: { arch?: string[]; help?: boolean };
  try {
    ({ values } = parseArgs({
      args,
      options: { arch: { type: 'string', multiple: true }, help: { type: 'boolean', short: 'h' } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const asked = values.arch ?? [...ARCHES];
  for (const a of asked) {
    if (!(ARCHES as readonly string[]).includes(a)) {
      throw new UsageError(`unknown architecture "${a}": use ${ARCHES.join(' or ')}`);
    }
  }
  return { arches: ARCHES.filter((a) => asked.includes(a)), help: values.help === true };
}

export interface Runtime {
  path: string;
  variable: string;
}

// The local runtime each architecture is built with: DENORT_BIN_<ARCH>, else DENORT_BIN, else none
// (deno compile downloads it). DENORT_BIN gives deno compile one runtime for every target, so it
// may serve one architecture only. An empty variable counts as unset.
export function chooseRuntimes(
  arches: readonly Arch[],
  env: Record<string, string | undefined>,
): Partial<Record<Arch, Runtime>> {
  const out: Partial<Record<Arch, Runtime>> = {};
  const fromShared: Arch[] = [];
  for (const arch of arches) {
    const own = env[RUNTIME_VARIABLES[arch]];
    if (own) out[arch] = { path: own, variable: RUNTIME_VARIABLES[arch] };
    else if (env.DENORT_BIN) {
      out[arch] = { path: env.DENORT_BIN, variable: 'DENORT_BIN' };
      fromShared.push(arch);
    }
  }
  if (fromShared.length > 1) {
    throw new UsageError(
      `DENORT_BIN would give deno compile the same runtime for ${fromShared.join(' and ')}; ` +
        `set ${fromShared.map((a) => RUNTIME_VARIABLES[a]).join(' and ')} instead, ` +
        'or build one architecture with --arch',
    );
  }
  return out;
}

function machineName(machine: number): string {
  const arch = ARCHES.find((a) => ELF_MACHINES[a] === machine);
  const hex = `0x${machine.toString(16).padStart(2, '0')}`;
  return arch ? `${arch} (e_machine ${hex})` : `e_machine ${hex}`;
}

// Checks that an ELF header (the first ELF_HEADER_BYTES bytes of a file) is a 64-bit little-endian
// executable for `arch`. Returns why it is not, or undefined when it is.
export function checkElf(header: Uint8Array, arch: Arch): string | undefined {
  if (header.length < 4 || header[0] !== 0x7f || header[1] !== 0x45 || header[2] !== 0x4c || header[3] !== 0x46) {
    return 'not an ELF file';
  }
  if (header.length < ELF_HEADER_BYTES) return `its ELF header is cut short (${header.length} bytes)`;
  if (header[4] !== 2) return `not a 64-bit ELF file (EI_CLASS ${header[4]})`;
  if (header[5] !== 1) return `not a little-endian ELF file (EI_DATA ${header[5]})`;
  const type = header[16] | (header[17] << 8);
  if (type !== 2 && type !== 3) return `not an executable (e_type ${type})`;
  const machine = header[18] | (header[19] << 8);
  if (machine !== ELF_MACHINES[arch]) return `built for ${machineName(machine)}, not ${arch}`;
  return undefined;
}

// SHA256SUMS in sha256sum's text format, one `<hex>  <name>` line per file, sorted by name.
export function sha256sumsText(entries: readonly { name: string; sha256: string }[]): string {
  if (entries.length === 0) throw new Error('SHA256SUMS needs at least one file');
  for (const { name, sha256 } of entries) {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`not a sha256 for ${name}: ${sha256}`);
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`not a plain file name: ${JSON.stringify(name)}`);
  }
  return [...entries]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ name, sha256 }) => `${sha256}  ${name}\n`)
    .join('');
}

// The packages package-lock.json marks dev-only ("dev": true): the binary leaves them out. The
// server never runs TypeScript's compiler or the coverage tools.
export function devOnlyPackages(lock: unknown): string[] {
  const packages = (lock as { packages?: Record<string, { dev?: boolean }> } | null)?.packages ?? {};
  return Object.keys(packages)
    .filter((path) => path.startsWith('node_modules/') && packages[path]?.dev === true)
    .sort();
}

// The architecture of the machine this runs on, when the build can run its binary.
export function hostArch(platform: string, arch: string): Arch | undefined {
  if (platform !== 'linux') return undefined;
  if (arch === 'x64') return 'x86_64';
  if (arch === 'arm64') return 'aarch64';
  return undefined;
}

export interface BuildPlan {
  root: string; // package.json, src/server.ts and node_modules
  outDir: string;
  arches: readonly Arch[];
  runtimes: Partial<Record<Arch, Runtime>>;
  deno: string; // the deno command
  env: Record<string, string | undefined>;
  runnable: Arch | undefined; // the binary for this architecture must print the version
  log: (line: string) => void;
}

export interface Built {
  arch: Arch;
  name: string;
  path: string;
  size: number;
  sha256: string;
}

interface RunResult {
  code: number | null;
  signal: string | null;
  output: string;
  error?: Error;
}

// The deno child of a build in progress, and its temporary folder: a signal removes both.
const active: { child?: ChildProcess; tmp?: string } = {};

// Runs a command and collects its output. With timeoutMs, a command still running then is killed
// and reported as timed out.
function run(
  command: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs?: number },
): Promise<RunResult> {
  return new Promise((resolve) => {
    let output = '';
    let error: Error | undefined;
    const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    active.child = child;
    const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => {
      error = new Error(`timed out after ${opts.timeoutMs! / 1000} s`);
      child.kill('SIGKILL');
    }, opts.timeoutMs);
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', (e) => { error ??= e; });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      active.child = undefined;
      resolve({ code, signal, output, error });
    });
  });
}

function readHeader(path: string): Uint8Array {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(ELF_HEADER_BYTES);
    const n = readSync(fd, buf, 0, ELF_HEADER_BYTES, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function removeStaleBuilds(outDir: string, now: number): void {
  for (const name of readdirSync(outDir)) {
    if (!name.startsWith('.build-')) continue;
    const path = join(outDir, name);
    try {
      if (now - statSync(path).mtimeMs > STALE_BUILD_MS) rmSync(path, { recursive: true, force: true });
    } catch { /* gone already, or another build's */ }
  }
}

function failed(what: string, r: RunResult): Error {
  const how = r.error ? r.error.message : r.signal ? `was stopped by ${r.signal}` : `exited ${r.code}`;
  const output = r.output.trim();
  return new Error(`${what} ${how}${output ? `:\n${output}` : ''}`);
}

// Builds plan.arches into plan.outDir. Rejects, with nothing changed under the final names, when a
// step fails or a binary is not what its name says.
export async function build(plan: BuildPlan): Promise<Built[]> {
  const { root, outDir, deno, log } = plan;
  if (plan.arches.length === 0) throw new UsageError('no architecture to build');
  for (const arch of plan.arches) {
    const rt = plan.runtimes[arch];
    if (rt && !(existsSync(rt.path) && statSync(rt.path).isFile())) {
      throw new UsageError(`${rt.variable} names ${rt.path}, which is not a file`);
    }
  }
  if (!existsSync(join(root, 'node_modules'))) {
    throw new Error(`${join(root, 'node_modules')} is missing: run npm ci first`);
  }
  const version: string = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const lockPath = join(root, 'package-lock.json');
  const excludes = existsSync(lockPath) ? devOnlyPackages(JSON.parse(readFileSync(lockPath, 'utf8'))) : [];

  const env: Record<string, string | undefined> = { ...plan.env, NO_COLOR: '1', DENO_NO_UPDATE_CHECK: '1' };
  delete env.DENORT_BIN;
  const denoVersion = await run(deno, ['--version'], { cwd: root, env });
  if (denoVersion.error || denoVersion.code !== 0) {
    const missing = (denoVersion.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
    if (missing) throw new Error(`${deno} was not found: the server build needs Deno 2 (deno compile)`);
    throw failed(`${deno} --version`, denoVersion);
  }
  log(denoVersion.output.split('\n')[0].trim());

  mkdirSync(outDir, { recursive: true });
  removeStaleBuilds(outDir, Date.now());
  const tmp = mkdtempSync(join(outDir, '.build-'));
  active.tmp = tmp;
  try {
    const staged: { arch: Arch; name: string; path: string }[] = [];
    for (const arch of plan.arches) {
      const name = binaryName(arch);
      const path = join(tmp, name);
      const rt = plan.runtimes[arch];
      log(`${name}: deno compile --target ${DENO_TARGETS[arch]}` +
        (rt ? `, runtime from ${rt.variable} (${rt.path})` : ', runtime downloaded by deno'));
      const args = ['compile', '-A', '--no-check', '--node-modules-dir=manual',
        ...excludes.map((p) => `--exclude=${p}`),
        '--target', DENO_TARGETS[arch], '--output', path, 'src/server.ts'];
      const r = await run(deno, args, { cwd: root, env: rt ? { ...env, DENORT_BIN: rt.path } : env });
      if (r.error || r.code !== 0) throw failed(`deno compile of ${name}`, r);
      if (!existsSync(path)) throw new Error(`deno compile of ${name} wrote no file`);
      const wrong = checkElf(readHeader(path), arch);
      if (wrong) {
        throw new Error(`${name}: the file deno compile wrote is ${wrong}` +
          (rt ? `; it embeds the runtime from ${rt.variable} (${rt.path})` : ''));
      }
      if (arch === plan.runnable) {
        for (const args of [['--version'], ['ctl', '--version']]) {
          const v = await run(path, args, { cwd: tmp, env: plan.env, timeoutMs: RUN_TIMEOUT_MS });
          const said = v.output.trim();
          if (v.error || v.code !== 0) throw failed(`${name} ${args.join(' ')}`, v);
          if (said !== version) throw new Error(`${name} ${args.join(' ')} prints ${JSON.stringify(said)}, not ${version}`);
        }
      }
      staged.push({ arch, name, path });
    }

    const built: Built[] = [];
    for (const s of staged) {
      built.push({ arch: s.arch, name: s.name, path: join(outDir, s.name), size: statSync(s.path).size, sha256: await sha256File(s.path) });
    }
    const sumsTmp = join(tmp, SUMS_FILE);
    writeFileSync(sumsTmp, sha256sumsText(built));
    for (const s of staged) renameSync(s.path, join(outDir, s.name));
    renameSync(sumsTmp, join(outDir, SUMS_FILE));
    return built;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    active.tmp = undefined;
  }
}

function isEntryPoint(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try { return pathToFileURL(realpathSync(arg)).href === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href; }
  catch { return false; }
}

async function main(argv: string[]): Promise<number> {
  const root = fileURLToPath(new URL('..', import.meta.url));
  let args: BuildArgs;
  let runtimes: Partial<Record<Arch, Runtime>>;
  try {
    args = readArgs(argv);
    if (args.help) { console.log(USAGE); return 0; }
    runtimes = chooseRuntimes(args.arches, process.env);
  } catch (e) {
    console.error(`build:server: ${(e as Error).message}\n\n${USAGE}`);
    return 2;
  }
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.on(signal, () => {
      active.child?.kill('SIGKILL');
      if (active.tmp) rmSync(active.tmp, { recursive: true, force: true });
      console.error(`build:server: stopped by ${signal}; nothing was replaced`);
      process.exit(code);
    });
  }
  const outDir = join(root, 'dist-server');
  try {
    const built = await build({
      root, outDir, arches: args.arches, runtimes, deno: 'deno', env: process.env,
      runnable: hostArch(process.platform, process.arch), log: (line) => console.log(`build:server: ${line}`),
    });
    for (const b of built) {
      console.log(`build:server: ${relative(root, b.path)}  ${(b.size / 1e6).toFixed(1)} MB  sha256 ${b.sha256}`);
    }
    console.log(`build:server: ${relative(root, join(outDir, SUMS_FILE))} lists ${built.map((b) => b.name).join(', ')}`);
    return 0;
  } catch (e) {
    console.error(`build:server: ${(e as Error).message}`);
    console.error('build:server: nothing under dist-server/ was replaced');
    return e instanceof UsageError ? 2 : 1;
  }
}

if (isEntryPoint()) process.exitCode = await main(process.argv.slice(2));
