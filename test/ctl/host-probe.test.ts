import { test } from "node:test";
import { assertEquals } from "./helpers/assert.ts";
import {
  memorySuggestion,
  parseDotenv,
  parseEnviron,
  parsePs,
  parseSsProcesses,
  sizeOfBytes,
  swapSizeOfKb,
  unitOfCgroup,
} from "../../src/ctl/core/host-probe.ts";

test("parsePs keeps the pid and the whole command line, titles included", () => {
  const text = [
    "      1 /sbin/init",
    "    812 n8n start",
    "    900 n8n worker",
    "   1020 /usr/local/bin/qdrant --config-path /etc/qdrant/config.yaml",
    "",
  ].join("\n");
  assertEquals(parsePs(text), [
    { pid: 1, args: "/sbin/init" },
    { pid: 812, args: "n8n start" },
    { pid: 900, args: "n8n worker" },
    { pid: 1020, args: "/usr/local/bin/qdrant --config-path /etc/qdrant/config.yaml" },
  ]);
});

test("parseSsProcesses gives each listener's address, port and pids", () => {
  const text = [
    'LISTEN 0      511        127.0.0.1:5678       0.0.0.0:*    users:(("node",pid=812,fd=20))',
    'LISTEN 0      511          0.0.0.0:443        0.0.0.0:*    users:(("nginx",pid=31,fd=8),("nginx",pid=30,fd=8))',
    'LISTEN 0      4096               *:6334             *:*    users:(("qdrant",pid=1020,fd=40))',
    'LISTEN 0      511             [::]:80            [::]:*    users:(("nginx",pid=30,fd=7))',
    "LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*",
    "",
  ].join("\n");
  assertEquals(parseSsProcesses(text), [
    { address: "127.0.0.1", port: 5678, pids: [812] },
    { address: "0.0.0.0", port: 443, pids: [31, 30] },
    { address: "*", port: 6334, pids: [1020] },
    { address: "[::]", port: 80, pids: [30] },
    { address: "127.0.0.53", port: 53, pids: [] },
  ]);
});

test("unitOfCgroup finds the service under cgroup v2 and v1, and tells containers apart", () => {
  assertEquals(unitOfCgroup("0::/system.slice/n8n.service\n"), {
    unit: "n8n.service",
    container: false,
  });
  assertEquals(
    unitOfCgroup("12:pids:/system.slice/x.service\n1:name=systemd:/system.slice/n8n.service\n"),
    { unit: "n8n.service", container: false },
  );
  assertEquals(unitOfCgroup("0::/system.slice/pm2-root.service\n"), {
    unit: "pm2-root.service",
    container: false,
  });
  assertEquals(unitOfCgroup("0::/user.slice/user-1000.slice/session-3.scope\n"), {
    unit: null,
    container: false,
  });
  for (
    const text of [
      "0::/system.slice/docker-3f2a.scope\n",
      "0::/docker/3f2a\n",
      "1:name=systemd:/docker/3f2a\n",
      "0::/kubepods.slice/kubepods-pod1.slice/cri-containerd-9a.scope\n",
    ]
  ) assertEquals(unitOfCgroup(text), { unit: null, container: true }, text);
  // systemd in a container that shares the host's cgroup namespace.
  assertEquals(unitOfCgroup("0::/docker/3f2a/system.slice/n8n.service\n"), {
    unit: "n8n.service",
    container: true,
  });
});

test("parseEnviron splits on NUL and keeps the value after the first =", () => {
  const env = parseEnviron("N8N_HOST=n8n.example.com\0DB_POSTGRESDB_PASSWORD=a=b\0BROKEN\0\0");
  assertEquals([...env], [["N8N_HOST", "n8n.example.com"], ["DB_POSTGRESDB_PASSWORD", "a=b"]]);
});

test("parseDotenv reads dotenv lines: export, quotes, comments", () => {
  const env = parseDotenv([
    "# a comment",
    "",
    "N8N_HOST=n8n.example.com",
    "export N8N_PORT=5679",
    'N8N_SMTP_SENDER="n8n <n8n@example.com>"',
    "N8N_SMTP_USER='mailer@example.com'",
    "N8N_PROTOCOL=https # inline comment",
    'DB_POSTGRESDB_PASSWORD="p#ss"',
    "  SPACED = value  ",
    "not a line",
  ].join("\n"));
  assertEquals(Object.fromEntries(env), {
    N8N_HOST: "n8n.example.com",
    N8N_PORT: "5679",
    N8N_SMTP_SENDER: "n8n <n8n@example.com>",
    N8N_SMTP_USER: "mailer@example.com",
    N8N_PROTOCOL: "https",
    DB_POSTGRESDB_PASSWORD: "p#ss",
    SPACED: "value",
  });
});

test("parseDotenv gives what dotenv 17.2.3, the one of n8n, gives", () => {
  const cases: [string, Record<string, string>][] = [
    ["A= # none", { A: "" }],
    ["A=abc#def", { A: "abc" }],
    ['A="x" # the "public" one', { A: "x" }],
    ["A: x", { A: "x" }],
    ["A=168#hours", { A: "168" }],
    ["A=   # e.g. de", { A: "" }],
    ["A=a b # c", { A: "a b" }],
    ["A='q#r'", { A: "q#r" }],
    ["A=p#", { A: "p" }],
    ["export A=1", { A: "1" }],
    ["A = spaced ", { A: "spaced" }],
    ['A="two\nlines"\nB=1', { A: "two\nlines", B: "1" }],
    ["A=`b#c`", { A: "b#c" }],
    ['A="a\\nb\\rc"', { A: "a\nb\rc" }],
    ["A='a\\nb'", { A: "a\\nb" }],
    ["A=1\r\nB=2\rC=3", { A: "1", B: "2", C: "3" }],
    ["A=1\nA=2", { A: "2" }],
    ["1A=x\nb-c.d=y", { "1A": "x", "b-c.d": "y" }],
    ['A="open\nB=1', { A: '"open', B: "1" }],
    ["A=\nB=1", { A: "", B: "1" }],
    ["A='it\\'s'", { A: "it\\'s" }],
  ];
  for (const [text, want] of cases) assertEquals(Object.fromEntries(parseDotenv(text)), want, text);
});

test("sizeOfBytes writes systemd's bytes as the config's sizes", () => {
  assertEquals(sizeOfBytes(2147483648), "2G");
  assertEquals(sizeOfBytes(2621440000), "2500M");
  assertEquals(sizeOfBytes(512 * 1024), "512K");
  assertEquals(sizeOfBytes(1000), null);
  assertEquals(sizeOfBytes(0), null);
});

test("swapSizeOfKb rounds /proc/swaps up to whole MiB", () => {
  // Ubuntu's 4 GiB /swap.img is listed one header page short.
  assertEquals(swapSizeOfKb(4194300), "4G");
  assertEquals(swapSizeOfKb(4194304), "4G");
  assertEquals(swapSizeOfKb(1048576 + 2048), "1026M");
  assertEquals(swapSizeOfKb(0), 0);
});

test("memorySuggestion takes half and five eighths of the RAM, as the example config", () => {
  assertEquals(memorySuggestion(4 * 1024 * 1024), { high: "2G", max: "2560M", uncapped: null });
  assertEquals(memorySuggestion(4014624), { high: "1960M", max: "2450M", uncapped: null });
  assertEquals(memorySuggestion(0), null);
});

test("memorySuggestion stops at 4G and 5G, reached at 8 GiB of RAM", () => {
  assertEquals(memorySuggestion(8 * 1024 * 1024), { high: "4G", max: "5G", uncapped: null });
  assertEquals(memorySuggestion(12 * 1024 * 1024), {
    high: "4G",
    max: "5G",
    uncapped: { high: "6G", max: "7680M" },
  });
  assertEquals(memorySuggestion(32 * 1024 * 1024), {
    high: "4G",
    max: "5G",
    uncapped: { high: "16G", max: "20G" },
  });
});

test("parseSsProcesses skips short lines and local addresses without a usable port", () => {
  const text = [
    "LISTEN 0 511",
    "LISTEN 0 511 noport 0.0.0.0:*",
    "LISTEN 0 511 127.0.0.1:http 0.0.0.0:*",
    "LISTEN 0 511 127.0.0.1:0 0.0.0.0:*",
    "LISTEN 0 511 127.0.0.1:80 0.0.0.0:*",
  ].join("\n");
  assertEquals(parseSsProcesses(text), [{ address: "127.0.0.1", port: 80, pids: [] }]);
});

test("unitOfCgroup without a v2 or systemd line finds no unit", () => {
  assertEquals(unitOfCgroup("12:pids:/system.slice/n8n.service\n"), {
    unit: null,
    container: false,
  });
  assertEquals(unitOfCgroup(""), { unit: null, container: false });
});

test("parseDotenv reads a quoted value over several lines as dotenv does", () => {
  const env = parseDotenv([
    'A="-----BEGIN',
    "bWFya2Vy==",
    '-----END" # comment',
    "B='one",
    "two'",
    "C=`back tick`",
    "D='never closed",
    "E=5",
    "# don't take this as D's end",
    "F=6",
  ].join("\r\n"));
  assertEquals(Object.fromEntries(env), {
    A: "-----BEGIN\nbWFya2Vy==\n-----END",
    B: "one\ntwo",
    C: "back tick",
    D: "'never closed",
    E: "5",
    F: "6",
  });
});
