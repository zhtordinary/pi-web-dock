import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const cache = await jiti.import("./session-view-cache.ts");
const prefetch = await jiti.import("./session-view-prefetch.ts");

function read(overrides = {}) {
  return {
    snapshotRevision: "rev-1",
    treeFormat: "summary",
    context: {
      messages: [{ role: "user", content: "a" }, { role: "assistant", content: [] }],
      entryIds: ["e1", "e2"],
      oldestEntryId: "e1",
      hasMore: true,
    },
    ...overrides,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function reset() {
  cache.resetHistoryViewCacheForTests();
  prefetch.resetSessionViewPrefetchForTests();
}

test("builds a summary transcript snapshot and keeps peer identity in its cache scope", () => {
  reset();
  const local = prefetch.snapshotOfSessionRead("session-1", read());
  const remote = prefetch.snapshotOfSessionRead("session-1", read(), "air");
  assert.equal(local.scope.peer, null);
  assert.equal(remote.scope.peer, "air");
  assert.deepEqual(local.transcript.entryIds, ["e1", "e2"]);
  assert.equal(local.transcript.before, "e1");
  assert.equal(prefetch.snapshotOfSessionRead("session-1", read({ snapshotRevision: null })), null);
});

test("prefetches after the 100ms hover debounce and caches the result", async () => {
  reset();
  const calls = [];
  globalThis.fetch = (url) => new Promise((resolve) => calls.push({ url, resolve }));
  prefetch.prefetchSessionViewOnHover("session-1", "debian");
  await new Promise((resolve) => setTimeout(resolve, prefetch.HOVER_PREFETCH_MS + 20));
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/remote\/sessions\/session-1\?/);
  calls[0].resolve({ ok: true, json: async () => read() });
  await flush();
  assert.ok(cache.getSessionViewSnapshot({ sessionId: "session-1", peer: "debian" }));
});

test("a newer navigation cancels the old selection without cancelling another peer", async () => {
  reset();
  const calls = [];
  globalThis.fetch = (url) => new Promise((resolve) => calls.push({ url, resolve }));
  const selected = [];
  prefetch.selectWhenSessionViewReady("session-1", () => selected.push("local"), 10_000, null);
  prefetch.selectWhenSessionViewReady("session-1", () => selected.push("debian"), 10_000, "debian");
  assert.equal(calls.length, 2);
  calls[0].resolve({ ok: true, json: async () => read() });
  calls[1].resolve({ ok: true, json: async () => read() });
  await flush();
  assert.deepEqual(selected, ["debian"]);
});

test("a slow read selects after the bounded 200ms wait", async () => {
  reset();
  globalThis.fetch = () => new Promise(() => {});
  let selected = 0;
  prefetch.selectWhenSessionViewReady("slow", () => { selected += 1; }, 20);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(selected, 1);
});

test("revalidates a stale cached preview with force=1 before selecting", async () => {
  reset();
  const oldTime = Date.parse("2026-12-18T10:00:00.000Z");
  const newTime = Date.parse("2026-12-18T10:01:00.000Z");
  cache.setSessionViewSnapshot(
    { sessionId: "stale", peer: null },
    {
      messages: [{ role: "user", content: "old", timestamp: oldTime }],
      entryIds: ["old"], loaded: true, before: null, after: null, historyCursor: null,
    },
    { modified: new Date(oldTime).toISOString() },
  );
  const calls = [];
  globalThis.fetch = (url) => new Promise((resolve) => calls.push({ url, resolve }));
  const selected = [];
  prefetch.selectWhenSessionViewReady("stale", () => selected.push(true), 1_000, null, newTime);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /force=1/);
  assert.match(calls[0].url, /sessions\/stale/);
  calls[0].resolve({
    ok: true,
    json: async () => read({
      info: { modified: new Date(newTime).toISOString() },
      context: { messages: [{ role: "user", content: "new", timestamp: newTime }], entryIds: ["new"], oldestEntryId: "new", hasMore: false },
    }),
  });
  await flush();
  assert.deepEqual(selected, [true]);
  assert.equal(cache.getSessionViewSnapshot({ sessionId: "stale", peer: null }).messages[0].content, "new");
});
