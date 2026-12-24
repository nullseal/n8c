import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// install.sh, run for real with bash and curl against a release folder on disk (file://).
const SCRIPT = fileURLToPath(new URL("../install.sh", import.meta.url));
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const binary = (version: string) => `#!/bin/sh\necho ${version}\n`;

interface Release {
  /** Folder below the releases root, e.g. `download/v1.2.3` or `latest/download`. */
  at: string;
  version: string;
  /** Replaces the SHA256SUMS text. */
  sums?: string;
  archs?: string[];
}

function host(releases: Release[], opts: { uname?: string; system?: string; uid?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "n8c-install-"));
  for (const r of releases) {
    const dir = join(root, "releases", r.at);
    mkdirSync(dir, { recursive: true });
    const archs = r.archs ?? ["x86_64", "aarch64"];
    for (const a of archs) writeFileSync(join(dir, `n8c-linux-${a}`), binary(`${r.version}-${a}`));
    writeFileSync(
      join(dir, "SHA256SUMS"),
      r.sums ?? archs.map((a) => `${sha(binary(`${r.version}-${a}`))}  n8c-linux-${a}\n`).join(""),
    );
  }
  // Stubs before the real programs: the machine and the user that the script sees.
  const bin = join(root, "stubs");
  mkdirSync(bin);
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("uname", `case "$1" in -m) echo ${opts.uname ?? "x86_64"};; *) echo ${opts.system ?? "Linux"};; esac`);
  stub("id", `echo ${opts.uid ?? "0"}`);
  const dir = join(root, "bin");
  mkdirSync(dir);
  const run = (args: string[] = []) => {
    const res = spawnSync("bash", [SCRIPT, "--dir", dir, ...args], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        N8C_RELEASES_URL: `file://${join(root, "releases")}`,
      },
    });
    return { code: res.status, out: res.stdout, err: res.stderr };
  };
  return { root, dir, target: join(dir, "n8c"), run };
}

const LATEST: Release = { at: "latest/download", version: "9.9.9" };
const PINNED: Release = { at: "download/v1.2.3", version: "1.2.3" };

test("install.sh: installs the latest release for this machine, mode 755, and says its version", () => {
  const h = host([LATEST]);
  const res = h.run();
  assert.equal(res.code, 0, res.err);
  assert.equal(readFileSync(h.target, "utf8"), binary("9.9.9-x86_64"));
  assert.equal(statSync(h.target).mode & 0o777, 0o755);
  assert.match(res.out, /installed .*\/n8c: 9\.9\.9-x86_64/);
});

test("install.sh: --version takes that release, with or without the v", () => {
  for (const v of ["1.2.3", "v1.2.3"]) {
    const h = host([LATEST, PINNED]);
    const res = h.run(["--version", v]);
    assert.equal(res.code, 0, res.err);
    assert.equal(readFileSync(h.target, "utf8"), binary("1.2.3-x86_64"));
  }
});

test("install.sh: aarch64 and arm64 take the aarch64 binary", () => {
  for (const uname of ["aarch64", "arm64"]) {
    const h = host([LATEST], { uname });
    assert.equal(h.run().code, 0);
    assert.equal(readFileSync(h.target, "utf8"), binary("9.9.9-aarch64"));
  }
});

test("install.sh: a binary that does not match SHA256SUMS is refused and the old one stays", () => {
  const h = host([{ ...LATEST, sums: `${"0".repeat(64)}  n8c-linux-x86_64\n` }]);
  writeFileSync(h.target, "old");
  const res = h.run();
  assert.equal(res.code, 1);
  assert.match(res.err, /sha256 .* SHA256SUMS says 0{64}/);
  assert.equal(readFileSync(h.target, "utf8"), "old");
});

test("install.sh: a SHA256SUMS without a line for the binary is refused", () => {
  const h = host([{ ...LATEST, sums: `${"0".repeat(64)}  something-else\n` }]);
  const res = h.run();
  assert.equal(res.code, 1);
  assert.match(res.err, /SHA256SUMS has no line for n8c-linux-x86_64/);
  assert.equal(existsSync(h.target), false);
});

test("install.sh: --sha256 must be the binary's own digest", () => {
  const good = host([PINNED]);
  assert.equal(good.run(["--version", "1.2.3", "--sha256", sha(binary("1.2.3-x86_64"))]).code, 0);

  const bad = host([PINNED]);
  const res = bad.run(["--version", "1.2.3", "--sha256", "a".repeat(64)]);
  assert.equal(res.code, 1);
  assert.match(res.err, /--sha256 says a{64}/);
  assert.equal(existsSync(bad.target), false);
});

test("install.sh: a release without the binary says which release and file", () => {
  const h = host([LATEST]);
  const res = h.run(["--version", "0.0.1"]);
  assert.equal(res.code, 1);
  assert.match(res.err, /could not download .*download\/v0\.0\.1\/SHA256SUMS/);
  assert.match(res.err, /0\.9\.2/); // the first release with binaries
  assert.equal(existsSync(h.target), false);
});

test("install.sh: refuses another architecture, another system and a user that is not root", () => {
  const cases: [Parameters<typeof host>[1], RegExp][] = [
    [{ uname: "riscv64" }, /no n8c binary for riscv64/],
    [{ system: "Darwin" }, /only for Linux.*npm install -g @nullseal\/n8c/s],
    [{ uid: "1000" }, /run it as root/],
  ];
  for (const [opts, message] of cases) {
    const h = host([LATEST], opts);
    const res = h.run();
    assert.equal(res.code, 1);
    assert.match(res.err, message);
    assert.equal(existsSync(h.target), false);
  }
});

test("install.sh: refuses options it does not know, with exit 2 and no download", () => {
  const h = host([LATEST]);
  for (const args of [["--nope"], ["--version"], ["--version", "latest; rm"], ["--sha256", "abc"]]) {
    const res = h.run(args);
    assert.equal(res.code, 2, args.join(" "));
    assert.match(res.err, /usage: /);
    assert.equal(existsSync(h.target), false);
  }
});

test("install.sh: leaves no temporary file in the target folder", () => {
  const h = host([LATEST]);
  h.run();
  const bad = host([{ ...LATEST, sums: `${"0".repeat(64)}  n8c-linux-x86_64\n` }]);
  bad.run();
  for (const x of [h, bad]) {
    const left = spawnSync("ls", ["-A", x.dir], { encoding: "utf8" }).stdout.trim().split("\n");
    assert.deepEqual(left.filter((n) => n !== "n8c" && n !== ""), []);
  }
});
