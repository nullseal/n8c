import { test } from "node:test";
import { assert, assertEquals } from "./helpers/assert.ts";
import { compareVersions, parseVersion } from "../../src/ctl/core/version.ts";

test("parseVersion takes exact x.y.z versions only", () => {
  assertEquals(parseVersion("2.49.9"), [2, 49, 9]);
  assertEquals(parseVersion("10.0.12"), [10, 0, 12]);
  for (const bad of ["latest", "v2.49.9", "2.49", "2.49.9-beta.1", " 2.49.9", "2.49.9\n", ""]) {
    assertEquals(parseVersion(bad), null, bad);
  }
});

test("compareVersions compares numbers, not text", () => {
  const v = (s: string) => parseVersion(s)!;
  assert(compareVersions(v("2.50.0"), v("2.49.9")) > 0);
  assert(compareVersions(v("2.9.0"), v("2.10.0")) < 0);
  assert(compareVersions(v("10.0.0"), v("9.99.99")) > 0);
  assertEquals(compareVersions(v("2.49.9"), v("2.49.9")), 0);
});
