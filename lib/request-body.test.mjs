import assert from "node:assert/strict";
import test from "node:test";
import { readJsonWithinLimit } from "./request-body.ts";

test("bounded JSON accepts valid input and rejects an oversized stream", async () => {
  assert.deepEqual(await readJsonWithinLimit(new Request("http://localhost", { method: "POST", body: '{"ok":true}' }), 32), { ok: true });
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(33))); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readJsonWithinLimit(new Request("http://localhost", { method: "POST", body: stream, duplex: "half" }), 32), /too large/);
  assert.equal(cancelled, true);
});
