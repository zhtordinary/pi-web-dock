import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import test from "node:test";
import { createJiti } from "jiti";
import { acquireStateWriteLock } from "../bin/state-write-lock.cjs";

const jiti = createJiti(import.meta.url, { fsCache: false });
const { drainLiveEventReplay, enqueueLiveEvent, readLiveEventReplay } = await jiti.import("./live-event-replay.ts");
const { liveEventLedgerPath } = await jiti.import("./live-event-ledger.ts");

function fixture(t) {
  const previous = process.env.PI_WEB_LIVE_EVENT_STATE_ROOT;
  const root = fs.mkdtempSync(join(tmpdir(), "reader-replay-worker-"));
  process.env.PI_WEB_LIVE_EVENT_STATE_ROOT = root;
  t.after(async () => {
    await drainLiveEventReplay("fixture-boot", root);
    if (previous === undefined) delete process.env.PI_WEB_LIVE_EVENT_STATE_ROOT;
    else process.env.PI_WEB_LIVE_EVENT_STATE_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const options = { deviceId: "fixture-device" };
  const id = "fixture";
  return {
    root,
    path: liveEventLedgerPath(id, options.deviceId, root),
    append: (cursor) => enqueueLiveEvent({ sessionId: id, ...options, bootId: "fixture-boot", cursor, event: { type: "agent_start" } }, root),
    read: (cursor = 0) => readLiveEventReplay(id, { ...options, cursor }, root),
  };
}

test("the real replay worker commits accepted events before a later read without syncing on the caller thread", async (t) => {
  const f = fixture(t);
  const sync = t.mock.method(fs, "fsyncSync", () => { throw new Error("sync called on caller thread"); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const submitted = [f.append(1), f.append(2), f.append(3)];
  const replay = f.read();
  assert.deepEqual(await Promise.all(submitted), [1, 2, 3]);
  const result = await replay;
  assert.equal(result.lastPersistedCursor, 3);
  assert.equal(result.coverageComplete, true);
  assert.deepEqual(result.records.map(record => record.cursor), [1, 2, 3]);
  assert.equal(sync.mock.callCount(), 0);
});

test("closing a runtime drains its accepted cursor before its fixture can be removed", async t => {
  const f = fixture(t);
  const accepted = f.append(1);
  await drainLiveEventReplay("fixture-boot", f.root);
  assert.equal(await accepted, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.path, "utf8")).cursor, 1);
});

test("worker lock contention remains unconfirmed and a later write exposes the cursor hole", async (t) => {
  const f = fixture(t);
  assert.equal(await f.append(1), 1);
  const release = acquireStateWriteLock(f.path);
  try {
    assert.equal(await f.append(2), undefined);
    const failed = await f.read();
    assert.equal(failed.writeFailureObserved, true);
    assert.equal(failed.lastPersistedCursor, 1);
  } finally {
    release();
  }
  assert.equal(await f.append(3), 3);
  const recovered = await f.read();
  assert.deepEqual(recovered.records.map(record => record.cursor), [1, 3]);
  assert.equal(recovered.coverageComplete, false);
  assert.deepEqual(recovered.gap, { afterCursor: 1, recoverFromCursor: 2 });
});

test("a worker exiting with queued events never acknowledges or silently retries them", async t => {
  const f = fixture(t);
  t.mock.method(Worker.prototype, "postMessage", function () {
    void this.terminate();
  });
  const accepted = f.append(1);
  await drainLiveEventReplay("fixture-boot", f.root);
  assert.equal(await accepted, undefined);
  const replay = await f.read();
  assert.equal(replay.lastPersistedCursor, null);
  assert.equal(replay.coverageComplete, false);
  assert.equal(replay.writeFailureObserved, true);
  assert.equal(fs.existsSync(f.path), false);
});
