import { test } from "node:test";
import { assert, assertEquals } from "./helpers/assert.ts";
import {
  AlreadyExistsError,
  fsError,
  NotADirectoryError,
  NotFoundError,
  PermissionDeniedError,
} from "../../src/ctl/core/errors.ts";

test("fsError turns a Node.js file system error into ctl's class, with its message and code", () => {
  const cases: [string, new (m: string) => Error][] = [
    ["ENOENT", NotFoundError],
    ["EEXIST", AlreadyExistsError],
    ["EACCES", PermissionDeniedError],
    ["EPERM", PermissionDeniedError],
    ["ENOTDIR", NotADirectoryError],
  ];
  for (const [code, Class] of cases) {
    const raw = Object.assign(new Error(`${code}: open '/x'`), { code });
    const mapped = fsError(raw) as Error & { code?: string };
    assert(mapped instanceof Class, code);
    assertEquals([mapped.message, mapped.code], [`${code}: open '/x'`, code]);
  }
});

test("fsError gives any other value back as it is", () => {
  const eio = Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
  const numbered = Object.assign(new Error("odd"), { code: 5 });
  for (const value of [eio, numbered, new Error("plain"), null, undefined, "text", 42]) {
    assert(fsError(value) === value, String(value));
  }
});
