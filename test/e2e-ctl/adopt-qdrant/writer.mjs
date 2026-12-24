// A client of qdrant that never stops writing: upserts points 1000, 1001, … and appends the id of every
// one that qdrant acknowledged to the file in argv[2]. Refused connections are tried again. The API key
// comes from the file in argv[3]. SIGTERM ends it.
import { appendFileSync, readFileSync } from "node:fs";

// `node --test` runs every .mjs under test/ as a test file, with no argument: nothing to do then.
if (process.argv.length < 4) process.exit(0);

const [, , acked, keyFile] = process.argv;
const headers = { "content-type": "application/json", "api-key": readFileSync(keyFile, "utf8").trim() };
for (let id = 1000;;) {
  const points = [{ id, vector: [0.1, 0.2, 0.3, 0.4], payload: { n: id } }];
  const ok = await fetch("http://127.0.0.1:6333/collections/hand/points?wait=true", {
    method: "PUT",
    headers,
    body: JSON.stringify({ points }),
    signal: AbortSignal.timeout(10_000),
  }).then((r) => r.ok, () => false);
  if (ok) appendFileSync(acked, `${id++}\n`);
  else await new Promise((r) => setTimeout(r, 20));
}
