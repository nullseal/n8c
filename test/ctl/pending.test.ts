import { test } from "node:test";
import { assertEquals } from "./helpers/assert.ts";
import { FakeRunner } from "../../src/ctl/core/fake-runner.ts";
import { isOwed, owe, PENDING_DIR, settle } from "../../src/ctl/core/pending.ts";

test("owe records a restart in a root-only marker file; settle clears it", async () => {
  const r = new FakeRunner();
  assertEquals(await isOwed(r, "qdrant-restart"), false);
  await owe(r, "qdrant-restart");
  assertEquals(await isOwed(r, "qdrant-restart"), true);
  assertEquals(await isOwed(r, "nginx-reload"), false);
  assertEquals(r.dirs.get("/var/lib/n8nctl"), { mode: 0o700, owner: "root:root" });
  assertEquals(r.dirs.get(PENDING_DIR), { mode: 0o700, owner: "root:root" });
  assertEquals(r.fileOptions.get(`${PENDING_DIR}/qdrant-restart`), {
    mode: 0o600,
    owner: "root:root",
  });
  await owe(r, "qdrant-restart");
  await settle(r, "qdrant-restart");
  assertEquals(await isOwed(r, "qdrant-restart"), false);
  // Settling what is not owed is harmless.
  await settle(r, "nginx-reload");
});
