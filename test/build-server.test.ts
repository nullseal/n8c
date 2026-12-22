import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  binaryName, build, checkElf, chooseRuntimes, devOnlyPackages, ELF_HEADER_BYTES, hostArch, readArgs,
  sha256sumsText, SUMS_FILE, UsageError, type Arch, type BuildPlan,
} from '../scripts/build-server.ts';

// A fake ELF header: 64-bit, little-endian, ET_DYN, with the given e_machine.
function elf(machine: number, over: Record<number, number> = {}): Uint8Array {
  const h = new Uint8Array(ELF_HEADER_BYTES);
  h.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  h[16] = 3;
  h[18] = machine & 0xff;
  h[19] = machine >> 8;
  for (const [i, v] of Object.entries(over)) h[Number(i)] = v;
  return h;
}

test('readArgs: both architectures by default, in a fixed order', () => {
  assert.deepEqual(readArgs([]), { arches: ['x86_64', 'aarch64'], help: false });
  assert.deepEqual(readArgs(['--arch', 'aarch64', '--arch', 'x86_64']).arches, ['x86_64', 'aarch64']);
  assert.deepEqual(readArgs(['--arch=aarch64']).arches, ['aarch64']);
  assert.deepEqual(readArgs(['--arch', 'x86_64', '--arch', 'x86_64']).arches, ['x86_64']);
  assert.equal(readArgs(['-h']).help, true);
});

test('readArgs: refuses unknown architectures, options and positionals', () => {
  assert.throws(() => readArgs(['--arch', 'arm64']), (e: Error) => e instanceof UsageError && /unknown architecture "arm64"/.test(e.message));
  assert.throws(() => readArgs(['--target', 'x']), UsageError);
  assert.throws(() => readArgs(['x86_64']), UsageError);
  assert.throws(() => readArgs(['--arch']), UsageError);
});

test('chooseRuntimes: one variable per architecture', () => {
  const env = { DENORT_BIN_X86_64: '/r/x', DENORT_BIN_AARCH64: '/r/a' };
  assert.deepEqual(chooseRuntimes(['x86_64', 'aarch64'], env), {
    x86_64: { path: '/r/x', variable: 'DENORT_BIN_X86_64' },
    aarch64: { path: '/r/a', variable: 'DENORT_BIN_AARCH64' },
  });
  assert.deepEqual(chooseRuntimes(['aarch64'], env), { aarch64: { path: '/r/a', variable: 'DENORT_BIN_AARCH64' } });
  assert.deepEqual(chooseRuntimes(['x86_64', 'aarch64'], {}), {});
  assert.deepEqual(chooseRuntimes(['x86_64'], { DENORT_BIN_X86_64: '' }), {});
});

test('chooseRuntimes: DENORT_BIN serves one architecture only', () => {
  assert.deepEqual(chooseRuntimes(['aarch64'], { DENORT_BIN: '/r/d' }), { aarch64: { path: '/r/d', variable: 'DENORT_BIN' } });
  assert.deepEqual(chooseRuntimes(['x86_64', 'aarch64'], { DENORT_BIN: '/r/d', DENORT_BIN_X86_64: '/r/x' }), {
    x86_64: { path: '/r/x', variable: 'DENORT_BIN_X86_64' },
    aarch64: { path: '/r/d', variable: 'DENORT_BIN' },
  });
  assert.throws(
    () => chooseRuntimes(['x86_64', 'aarch64'], { DENORT_BIN: '/r/d' }),
    (e: Error) => e instanceof UsageError && /DENORT_BIN_X86_64 and DENORT_BIN_AARCH64/.test(e.message),
  );
});

test('checkElf: accepts the matching machine', () => {
  assert.equal(checkElf(elf(0x3e), 'x86_64'), undefined);
  assert.equal(checkElf(elf(0xb7), 'aarch64'), undefined);
  assert.equal(checkElf(elf(0xb7, { 16: 2 }), 'aarch64'), undefined); // ET_EXEC
});

test('checkElf: refuses a machine that does not match the name', () => {
  assert.equal(checkElf(elf(0x3e), 'aarch64'), 'built for x86_64 (e_machine 0x3e), not aarch64');
  assert.equal(checkElf(elf(0xb7), 'x86_64'), 'built for aarch64 (e_machine 0xb7), not x86_64');
  assert.equal(checkElf(elf(0x28), 'aarch64'), 'built for e_machine 0x28, not aarch64');
  assert.equal(checkElf(elf(0x1b7), 'aarch64'), 'built for e_machine 0x1b7, not aarch64');
});

test('checkElf: refuses what is not a 64-bit little-endian ELF executable', () => {
  assert.equal(checkElf(new Uint8Array(0), 'x86_64'), 'not an ELF file');
  assert.equal(checkElf(new TextEncoder().encode('#!/bin/sh\necho hi\n'), 'x86_64'), 'not an ELF file');
  assert.equal(checkElf(elf(0x3e).subarray(0, 10), 'x86_64'), 'its ELF header is cut short (10 bytes)');
  assert.equal(checkElf(elf(0x3e, { 4: 1 }), 'x86_64'), 'not a 64-bit ELF file (EI_CLASS 1)');
  assert.equal(checkElf(elf(0x3e, { 5: 2 }), 'x86_64'), 'not a little-endian ELF file (EI_DATA 2)');
  assert.equal(checkElf(elf(0x3e, { 16: 1 }), 'x86_64'), 'not an executable (e_type 1)');
});

test('sha256sumsText: sha256sum format, sorted by name', () => {
  const a = 'a'.repeat(64);
  const b = '0123456789abcdef'.repeat(4);
  assert.equal(
    sha256sumsText([{ name: 'n8c-linux-x86_64', sha256: a }, { name: 'n8c-linux-aarch64', sha256: b }]),
    `${b}  n8c-linux-aarch64\n${a}  n8c-linux-x86_64\n`,
  );
  assert.throws(() => sha256sumsText([]), /at least one/);
  assert.throws(() => sha256sumsText([{ name: 'x', sha256: 'A'.repeat(64) }]), /not a sha256/);
  assert.throws(() => sha256sumsText([{ name: 'a b', sha256: a }]), /not a plain file name/);
  assert.throws(() => sha256sumsText([{ name: '../x', sha256: a }]), /not a plain file name/);
});

test('devOnlyPackages, hostArch and binaryName', () => {
  assert.deepEqual(devOnlyPackages({
    packages: {
      '': {},
      'node_modules/yaml': {},
      'node_modules/typescript': { dev: true },
      'node_modules/c8': { dev: true },
      'node_modules/zod': { dev: false },
    },
  }), ['node_modules/c8', 'node_modules/typescript']);
  assert.deepEqual(devOnlyPackages(null), []);
  assert.deepEqual(devOnlyPackages({}), []);
  assert.equal(hostArch('linux', 'x64'), 'x86_64');
  assert.equal(hostArch('linux', 'arm64'), 'aarch64');
  assert.equal(hostArch('linux', 'riscv64'), undefined);
  assert.equal(hostArch('darwin', 'arm64'), undefined);
  assert.equal(binaryName('aarch64'), 'n8c-linux-aarch64');
});

// A fake deno: `--version`, and `compile` writing an ELF header for the --target's machine, or for
// the architecture named in the file $DENORT_BIN points at (as the real deno embeds that runtime
// for any target).
const FAKE_DENO = `#!/bin/sh
if [ "$1" = --version ]; then echo "deno 9.9.9 (fake)"; exit 0; fi
[ -n "$FAKE_DENO_FAIL" ] && { echo "compile failed on purpose" >&2; exit 3; }
while [ $# -gt 0 ]; do
  case "$1" in --output) out=$2; shift ;; --target) target=$2; shift ;; esac
  shift
done
arch=\${target%%-*}
[ -n "$DENORT_BIN" ] && arch=$(cat "$DENORT_BIN")
case "$arch" in x86_64) m='\\076' ;; aarch64) m='\\267' ;; esac
printf "\\177ELF\\002\\001\\001\\000\\000\\000\\000\\000\\000\\000\\000\\000\\003\\000$m\\000" > "$out"
[ -n "$FAKE_DENO_LOG" ] && echo "$out" >> "$FAKE_DENO_LOG"
exit 0
`;

function fixture(): { dir: string; plan: (over?: Partial<BuildPlan>) => BuildPlan; runtime: (arch: Arch) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'n8c-build-server-'));
  const root = join(dir, 'root');
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  const deno = join(dir, 'deno');
  writeFileSync(deno, FAKE_DENO);
  chmodSync(deno, 0o755);
  const runtime = (arch: Arch): string => {
    const p = join(dir, `denort-${arch}`);
    writeFileSync(p, arch);
    return p;
  };
  const plan = (over: Partial<BuildPlan> = {}): BuildPlan => ({
    root, outDir: join(dir, 'out'), arches: ['x86_64', 'aarch64'], runtimes: {}, deno,
    env: { PATH: process.env.PATH }, runnable: undefined, log: () => {}, ...over,
  });
  return { dir, plan, runtime };
}

test('build: writes both binaries and SHA256SUMS, and no temporary file stays', async () => {
  const { dir, plan } = fixture();
  try {
    const built = await build(plan());
    const out = join(dir, 'out');
    assert.deepEqual(readdirSync(out).sort(), ['SHA256SUMS', 'n8c-linux-aarch64', 'n8c-linux-x86_64']);
    assert.deepEqual(built.map((b) => b.name), ['n8c-linux-x86_64', 'n8c-linux-aarch64']);
    const sums = readFileSync(join(out, SUMS_FILE), 'utf8');
    assert.equal(sums, sha256sumsText(built));
    assert.match(sums, /^[0-9a-f]{64} {2}n8c-linux-aarch64\n[0-9a-f]{64} {2}n8c-linux-x86_64\n$/);
    assert.equal(checkElf(readFileSync(join(out, 'n8c-linux-aarch64')), 'aarch64'), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('build: deno compile always writes under the final file name, in a temporary folder', async () => {
  const { dir, plan } = fixture();
  try {
    // deno compile embeds the output file's name: the same name gives the same bytes.
    const log = join(dir, 'outputs.log');
    const env = { PATH: process.env.PATH, FAKE_DENO_LOG: log };
    await build(plan({ env }));
    await build(plan({ env }));
    const outputs = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(outputs.length, 4);
    for (const [i, path] of outputs.entries()) {
      assert.match(path, i % 2 === 0 ? /\/out\/\.build-[^/]+\/n8c-linux-x86_64$/ : /\/out\/\.build-[^/]+\/n8c-linux-aarch64$/);
    }
    assert.deepEqual(readdirSync(join(dir, 'out')).filter((n) => n.startsWith('.')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('build: a runtime of the wrong architecture fails and leaves no file named aarch64', async () => {
  const { dir, plan, runtime } = fixture();
  try {
    const runtimes = {
      x86_64: { path: runtime('x86_64'), variable: 'DENORT_BIN_X86_64' },
      aarch64: { path: runtime('x86_64'), variable: 'DENORT_BIN_AARCH64' },
    };
    await assert.rejects(build(plan({ runtimes })), /n8c-linux-aarch64: .*built for x86_64 \(e_machine 0x3e\), not aarch64; it embeds the runtime from DENORT_BIN_AARCH64/);
    assert.deepEqual(readdirSync(join(dir, 'out')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('build: a failed run keeps the earlier binaries and SHA256SUMS', async () => {
  const { dir, plan, runtime } = fixture();
  try {
    await build(plan());
    const out = join(dir, 'out');
    const before = readdirSync(out).sort().map((n) => [n, readFileSync(join(out, n), 'latin1')]);
    const runtimes = { aarch64: { path: runtime('x86_64'), variable: 'DENORT_BIN_AARCH64' } };
    await assert.rejects(build(plan({ runtimes })), /not aarch64/);
    assert.deepEqual(readdirSync(out).sort().map((n) => [n, readFileSync(join(out, n), 'latin1')]), before);
    await assert.rejects(build(plan({ env: { PATH: process.env.PATH, FAKE_DENO_FAIL: '1' } })), /deno compile of n8c-linux-x86_64 exited 3:\ncompile failed on purpose/);
    assert.deepEqual(readdirSync(out).sort().map((n) => [n, readFileSync(join(out, n), 'latin1')]), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('build: one architecture lists only it in SHA256SUMS', async () => {
  const { dir, plan, runtime } = fixture();
  try {
    const built = await build(plan({ arches: ['aarch64'], runtimes: { aarch64: { path: runtime('aarch64'), variable: 'DENORT_BIN_AARCH64' } } }));
    assert.equal(built.length, 1);
    assert.match(readFileSync(join(dir, 'out', SUMS_FILE), 'utf8'), /^[0-9a-f]{64} {2}n8c-linux-aarch64\n$/);
    assert.ok(!existsSync(join(dir, 'out', 'n8c-linux-x86_64')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('build: refuses a missing runtime file, a missing deno and a missing node_modules', async () => {
  const { dir, plan } = fixture();
  try {
    await assert.rejects(
      build(plan({ runtimes: { x86_64: { path: join(dir, 'none'), variable: 'DENORT_BIN_X86_64' } } })),
      (e: Error) => e instanceof UsageError && /DENORT_BIN_X86_64 names .*none, which is not a file/.test(e.message),
    );
    await assert.rejects(build(plan({ deno: join(dir, 'no-deno') })), /was not found: the server build needs Deno 2/);
    await assert.rejects(build(plan({ arches: [] })), UsageError);
    rmSync(join(dir, 'root', 'node_modules'), { recursive: true });
    await assert.rejects(build(plan()), /node_modules is missing: run npm ci first/);
    assert.ok(!existsSync(join(dir, 'out')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
