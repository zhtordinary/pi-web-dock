import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, fsCache: false });
const history = await jiti.import("./session-history.ts");
const cache = await jiti.import("./session-read-cache.ts");
const tailReader = await jiti.import("./session-tail-reader.ts");
const http = await jiti.import("./session-history-http.ts");
const reader = await jiti.import("./session-reader.ts");
const stats = await jiti.import("./session-stats.ts");
const projectTree = await jiti.import("./project-tree.ts");
const revision = await jiti.import("./session-revision.ts");
const fastMode = await jiti.import("./fast-mode.ts");
const sessionControlDisplay = await jiti.import("./session-control-display.ts");
const sessionTiming = await jiti.import("./session-timing.ts");
const stamp = "2026-01-01T00:00:00.000Z";
const row = (id, parentId) => ({ type: "message", id, parentId, timestamp: stamp, message: { role: "user", content: `question ${id}` } });
const line = value => JSON.stringify(value) + "\n";
function load(url, mocks) {
  const mod = { exports: {} };
  new Function("require", "module", "exports", ts.transpileModule(readFileSync(url, "utf8"), {
    compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText)(name => {
    if (name === "node:fs/promises" && !(name in mocks)) return fsPromises;
    assert.ok(name in mocks, `unexpected dependency: ${name}`);
    return mocks[name];
  }, mod, mod.exports);
  return mod.exports;
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "reader-durable-source-"));
  const path = join(root, "synthetic.jsonl");
  const header = { type: "session", version: 3, id: "synthetic", timestamp: stamp, cwd: root };
  writeFileSync(path, line(header) + line(row("old", null)));
  const old = cache.getSessionReadSnapshot(path);
  let starts = 0;
  const rpc = {
    getRpcSession: () => ({ isAlive: () => true, sessionFile: path, inner: { sessionManager: old.manager } }),
    ensureQuestionAnalysisJobsForSession: async () => { starts += 1; },
  };
  const resolveSessionPath = async () => path;
  const { loadSessionHistoryProjection } = load(new URL("./session-history-source.ts", import.meta.url), {
    "./rpc-manager": rpc,
    "./session-reader": { resolveSessionPath, resolveSessionPathReadOnly: resolveSessionPath },
    "./session-read-cache": cache,
    "./session-tail-reader": tailReader,
    "./session-history": history,
  });
  t.after(() => { cache.invalidateSessionReadCache(); rmSync(root, { recursive: true, force: true }); });
  return { path, old, rpc, resolveSessionPath, loadSessionHistoryProjection, starts: () => starts, contextLeaf: null };
}

test("history window, index and search follow disk appends despite an alive stale runtime", async t => {
  const f = fixture(t);
  const get = http.createHistoryGet(f.loadSessionHistoryProjection);
  const call = async query => {
    const response = await get(new Request(`http://synthetic/history?${query}`), { params: Promise.resolve({ id: "synthetic" }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  await call("mode=window");
  appendFileSync(f.path, line(row("latest", "old")));
  for (const query of ["mode=window", "mode=index", "mode=search&q=latest"]) {
    const body = await call(query);
    assert.equal(body.leafId, "latest", query);
    assert.ok(JSON.stringify(body).includes("latest"), query);
  }
  const explicit = await f.loadSessionHistoryProjection("synthetic", "old");
  assert.equal(explicit.leafId, "old", "explicit branch preview remains pinned");
  assert.equal(f.old.leafId, "old");
});

test("large cold window uses the bounded tail while index and explicit branches keep the full reader", async t => {
  const f = fixture(t);
  let previous = "old";
  const rows = [];
  for (let index = 0; index < 20_000; index += 1) {
    const id = `tail-${index}`;
    rows.push(line({
      type: "message", id, parentId: previous, timestamp: stamp,
      message: { role: "user", content: `tail-${index}-${"x".repeat(3500)}` },
    }));
    previous = id;
  }
  appendFileSync(f.path, rows.join(""));
  const request = { mode: "window" };
  const projection = await f.loadSessionHistoryProjection("synthetic", undefined, request);
  assert.ok(projection.entries.length < 20_000, "large cold window must not materialize every historical row");
  assert.equal(projection.partialAtEnd, true);
  assert.ok(projection.partialBeforeEntryId);
  const page = history.getHistoryWindow(projection);
  assert.ok(page.items.length > 0);
  assert.equal(page.coverage.start, false);
  assert.equal(page.coverage.end, true);

  const firstPage = history.getHistoryWindow(projection, { turns: 1 });
  assert.ok(firstPage.before, "window pagination must expose a backward cursor");
  const previousProjection = await f.loadSessionHistoryProjection("synthetic", undefined, { mode: "window", before: firstPage.before });
  const previousPage = history.getHistoryWindow(previousProjection, { before: firstPage.before });
  const oraclePreviousPage = history.getHistoryWindow(
    history.createHistoryProjection(cache.getSessionReadSnapshot(f.path).entries, { sessionId: "synthetic", currentLeafId: "tail-19999", cwd: f.path }),
    { before: firstPage.before },
  );
  assert.ok(previousPage.items.length > 0, "window before cursor must load the previous page");
  assert.deepEqual(previousPage.items.map(item => [item.entryId, item.orderKey]), oraclePreviousPage.items.map(item => [item.entryId, item.orderKey]), "before page must equal the full oracle");
  assert.ok(previousPage.items.every(item => item.entryId !== "tail-19999"), "backward page must precede the full-file tail");

  const full = await f.loadSessionHistoryProjection("synthetic", undefined, { mode: "index" });
  assert.equal(full.entries.length, 20_001, "non-window reads keep full projection semantics");
  const oracleSnapshot = cache.getSessionReadSnapshot(f.path);
  const oracle = history.createHistoryProjection(oracleSnapshot.entries, {
    sessionId: "synthetic", currentLeafId: oracleSnapshot.leafId, cwd: oracleSnapshot.header?.cwd,
  });
  assert.equal(projection.firstUserEntryId, oracle.firstUserEntryId);
  assert.equal(projection.nodeCount, oracle.nodeCount);
  assert.equal(projection.totalMessages, oracle.totalMessages);
  const indexPage = history.getHistoryIndex(full, { limit: 50, offset: 0 });
  const oracleIndexPage = history.getHistoryIndex(oracle, { limit: 50, offset: 0 });
  assert.deepEqual(indexPage.nodes, oracleIndexPage.nodes, "index fallback must equal the full-file oracle");
  const searchProjection = await f.loadSessionHistoryProjection("synthetic", undefined, { mode: "search" });
  const searchPage = history.searchHistory(searchProjection, { mode: "search", q: "tail-19999" });
  const oracleSearchPage = history.searchHistory(oracle, { mode: "search", q: "tail-19999" });
  assert.deepEqual(searchPage.matches, oracleSearchPage.matches, "search fallback must equal the full-file oracle");
  const aroundProjection = await f.loadSessionHistoryProjection("synthetic", undefined, { mode: "window", around: "tail-10000" });
  const aroundPage = history.getHistoryWindow(aroundProjection, { around: "tail-10000", turns: 1 });
  const oracleAroundPage = history.getHistoryWindow(oracle, { around: "tail-10000", turns: 1 });
  assert.deepEqual(aroundPage.items.map(item => [item.entryId, item.orderKey]), oracleAroundPage.items.map(item => [item.entryId, item.orderKey]), "around page must equal the full oracle");
  assert.equal(aroundPage.before, oracleAroundPage.before);
  assert.equal(aroundPage.after, oracleAroundPage.after);
  if (oracleAroundPage.after) {
    const afterProjection = await f.loadSessionHistoryProjection("synthetic", undefined, { mode: "window", after: oracleAroundPage.after });
    const afterPage = history.getHistoryWindow(afterProjection, { after: oracleAroundPage.after });
    const oracleAfterPage = history.getHistoryWindow(oracle, { after: oracleAroundPage.after });
    assert.deepEqual(afterPage.items.map(item => [item.entryId, item.orderKey]), oracleAfterPage.items.map(item => [item.entryId, item.orderKey]), "after page must equal the full oracle");
  }
  const actualContent = history.readHistoryContent(
    await f.loadSessionHistoryProjection("synthetic", undefined, { mode: "content", entryId: "tail-19999", surface: "message" }),
    { mode: "content", entryId: "tail-19999", surface: "message" },
  );
  const oracleContent = history.readHistoryContent(oracle, { mode: "content", entryId: "tail-19999", surface: "message" });
  assert.equal(actualContent.text, oracleContent.text, "delayed content fallback must equal the full-file oracle");
});

test("metadata reads the same durable leaf and never resumes jobs or starts a runtime", async t => {
  const f = fixture(t);
  appendFileSync(f.path, line(row("latest", "old")));
  const { GET } = load(new URL("../app/api/sessions/[id]/route.ts", import.meta.url), {
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "node:crypto": { randomUUID: () => "test-operation" },
    "node:path": {},
    fs: {}, path: {}, "@earendil-works/pi-coding-agent": {},
    "@/lib/session-reader": { ...reader, resolveSessionPath: f.resolveSessionPath, resolveSessionPathReadOnly: f.resolveSessionPath },
    "@/lib/session-read-cache": cache,
    "@/lib/rpc-manager": f.rpc,
    "@/lib/session-stats": stats,
    "@/lib/project-tree": projectTree,
    "@/lib/session-revision": revision,
    "@/lib/fast-mode": fastMode,
    "@/lib/session-control-display": sessionControlDisplay,
    "@/lib/session-timing.server": { loadSessionTiming: async ({ branch, entries }) => ({ branchEntries: branch.length, allEntries: entries.length }) },
    "@/lib/session-timing": sessionTiming,
    "@/lib/session-context-usage": { readSessionContextUsageFromFile: async (_path, leafId, snapshot) => { f.contextLeaf = leafId; f.contextSnapshot = snapshot; return null; } },
    "@/lib/session-channel-control": { controlSiblingSession: async () => ({ ok: true }) },
    "@/bin/session-lifecycle-lease.cjs": { acquireSessionLifecycleLease: () => () => {} },
    "@/lib/state-file-transaction": { acquireStateWriteLock: () => () => {} },
    "@/lib/session-close": { closeIdleSession: async () => {} },
    "@/lib/safe-history-http": { safeHistoryResponse: () => { throw new Error("safe history is not used by metadataOnly"); } },
    ...Object.fromEntries(["session-path", "billing", "activity-events", "session-caches", "hidden-state", "favorite-state", "session-category-state", "session-archive", "session-archive-admission", "session-archive-coordinator", "session-archive-intent", "session-child-tree", "subproject-state", "reader-safe-history"].map(name => [`@/lib/${name}`, {}])),
    "@/app/api/session-archive-intents/route": {},
  });
  const response = await GET(new Request("http://synthetic/session?metadataOnly=1"), { params: Promise.resolve({ id: "synthetic" }) });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  assert.equal(body.leafId, "latest");
  assert.equal(body.stats.totalMessages, 2);
  assert.equal(f.contextLeaf, "latest", "metadata context usage follows the requested leaf");
  assert.equal(f.contextSnapshot?.path, f.path, "metadata reuses its already-loaded snapshot for context usage");
  assert.deepEqual(body.timing, { branchEntries: 2, allEntries: 2 }, "metadata carries the viewed branch's timing without a runtime");
  const oldResponse = await GET(new Request("http://synthetic/session?metadataOnly=1&leafId=old"), { params: Promise.resolve({ id: "synthetic" }) });
  const oldBody = await oldResponse.json();
  assert.equal(f.contextLeaf, "old", "metadata context usage follows branch previews");
  assert.deepEqual(oldBody.timing, { branchEntries: 1, allEntries: 2 }, "branch timing also receives later entries for resume boundaries");
  assert.equal(f.starts(), 0, "GET cannot call the job-restoration startup path");
});

test("legacy v1 and v2 sessions fall back to the full reader path", async t => {
  const f = fixture(t);
  for (const version of [1, 2]) {
    writeFileSync(f.path, [
      line({ type: "session", version, id: "synthetic", timestamp: stamp, cwd: f.path }),
      line(row(`legacy-${version}`, null)),
    ].join(""));
    cache.invalidateSessionReadCache(f.path);
    const projection = await f.loadSessionHistoryProjection("synthetic", undefined, { mode: "window" });
    assert.equal(Boolean(projection.partialAtEnd), false, `v${version} must not use the bounded v3 tail`);
    assert.equal(projection.entries.length, 1, `v${version} must retain the full normalized entry set`);
    const page = history.getHistoryWindow(projection);
    assert.equal(page.coverage.start, true);
    assert.equal(page.coverage.end, true);
  }
});

test("setup-only sessions without a durable file do not fall back to runtime memory", async () => {
  const { loadSessionHistoryProjection } = load(new URL("./session-history-source.ts", import.meta.url), {
    "./rpc-manager": { getRpcSession: () => ({ isAlive: () => true, inner: { sessionManager: { getEntries: () => [], getLeafId: () => null } } }) },
    "./session-reader": { resolveSessionPath: async () => null, resolveSessionPathReadOnly: async () => null },
    "./session-read-cache": cache,
    "./session-tail-reader": tailReader,
    "./session-history": history,
  });
  await assert.rejects(loadSessionHistoryProjection("setup-only"), error => error.status === 404);
});

test("tail projections are memoized per SessionTailRead and full fallbacks use async snapshot", async t => {
  const f = fixture(t);
  let asyncCalls = 0;
  let syncCalls = 0;
  const sharedTail = {
    path: f.path,
    fileMtimeMs: 1, fileCtimeMs: 1, fileSize: 64 * 1024 * 1024 + 1, fileDev: 1, fileIno: 1,
    header: { type: "session", version: 3, id: "synthetic", timestamp: stamp, cwd: f.path },
    entries: [row("old", null)],
    beforeEntryId: null, rawLeafId: "old", effectiveLeafId: "old", historyMetadata: true,
    physicalOrdinalBase: 0, firstUserEntryId: "old", firstUserEntryKnown: true,
    nodeCount: 1, totalMessages: 1, displayInputs: new Map(), clientMessageIds: new Map(),
    readBytes: 100, parsedRows: 1,
  };
  const { loadSessionHistoryProjection } = load(new URL("./session-history-source.ts", import.meta.url), {
    "node:fs/promises": { stat: async () => ({ size: sharedTail.fileSize }) },
    "./session-reader": { resolveSessionPathReadOnly: f.resolveSessionPath },
    "./session-read-cache": {
      getSessionReadSnapshot: () => { syncCalls += 1; return cache.getSessionReadSnapshot(f.path); },
      getSessionReadSnapshotAsync: async (p) => { asyncCalls += 1; return cache.getSessionReadSnapshotAsync(p); },
    },
    "./session-tail-reader": {
      getSessionHistoryTailRead: async () => sharedTail,
      getSessionTailReadAsync: async () => sharedTail,
    },
    "./session-history": history,
  });
  const first = await loadSessionHistoryProjection("synthetic", undefined, { mode: "window" });
  const second = await loadSessionHistoryProjection("synthetic", undefined, { mode: "content", entryId: "old", surface: "message" });
  assert.strictEqual(first, second, "repeated tail reads on the same SessionTailRead must reuse projection");
  assert.equal(syncCalls, 0);
  await loadSessionHistoryProjection("synthetic", undefined, { mode: "index" });
  assert.equal(asyncCalls, 1, "index fallback must load snapshot asynchronously");
  assert.equal(syncCalls, 0, "index fallback must not call synchronous getSessionReadSnapshot");
});

test("a small history or a cold content miss never runs a complete prefix probe", async t => {
  const f = fixture(t);
  let size = 1024;
  let prefix = 0;
  let probes = 0;
  const { loadSessionHistoryProjection } = load(new URL("./session-history-source.ts", import.meta.url), {
    "node:fs/promises": { stat: async () => ({ size }) },
    "./session-reader": { resolveSessionPathReadOnly: f.resolveSessionPath },
    "./session-read-cache": cache,
    "./session-tail-reader": {
      getSessionHistoryTailRead: async () => { prefix += 1; throw new Error("must not run"); },
      getSessionTailReadAsync: async () => { probes += 1; return { header: { id: "synthetic", version: 3 }, entries: [] }; },
    },
    "./session-history": history,
  });
  assert.equal((await loadSessionHistoryProjection("synthetic", undefined, { mode: "window" })).leafId, "old");
  size = 64 * 1024 * 1024;
  assert.equal((await loadSessionHistoryProjection("synthetic", undefined, { mode: "content", entryId: "old" })).leafId, "old");
  assert.equal(probes, 1);
  assert.equal(prefix, 0);
  await assert.rejects(loadSessionHistoryProjection("different", undefined, { mode: "window", around: "old" }), error => error.status === 409);
});
