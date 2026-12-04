import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, promises as fsPromises, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
const reader = await jiti.import("./session-reader.ts");
const readCache = await jiti.import("./session-read-cache.ts");
const { computeSessionStats } = await jiti.import("./session-stats.ts");
const { projectTreeForResponse } = await jiti.import("./project-tree.ts");
const { loadSessionTiming } = await jiti.import("./session-timing.server.ts");

// Older or third-party session files can store message content as a plain
// string. The session detail view must still open them (upstream Pi Web does).
test("session detail processing tolerates plain-string message content", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-string-content-"));
  t.after(() => { readCache.invalidateSessionReadCache(); rmSync(root, { recursive: true, force: true }); });
  const timestamp = "2026-08-23T00:00:00.000Z";
  const message = (id, parentId, role, content) => ({ type: "message", id, parentId, timestamp, message: { role, content } });
  const entries = Array.from({ length: 120 }, (_, i) => message(`e${i}`, i ? `e${i - 1}` : null, i % 2 ? "assistant" : "user", `message ${i}`));
  const path = join(root, "session.jsonl");
  writeFileSync(path, [{ type: "session", version: 3, id: "string-content", timestamp, cwd: root }, ...entries]
    .map((entry) => JSON.stringify(entry)).join("\n") + "\n");

  const snapshot = readCache.getSessionReadSnapshot(path);
  const tree = projectTreeForResponse(readCache.getSessionReadTree(snapshot));
  const context = reader.buildSessionContext(snapshot.entries, snapshot.leafId, {
    deferThinking: true, deferToolResultImages: true, deferToolResultText: false, tail: 50, sessionId: "string-content",
  });
  const stats = computeSessionStats(snapshot.entries);
  const history = reader.buildSessionHistoryInfo(snapshot.entries, snapshot.leafId, context);
  reader.getQuestionAnalysisJobsForBranch(snapshot.entries, snapshot.leafId);
  reader.getQuestionDraftViewsForBranch(snapshot.entries, snapshot.leafId);
  await loadSessionTiming({ filePath: path, header: snapshot.header,
    branch: reader.getSessionBranchEntries(snapshot.entries, snapshot.leafId), entries: snapshot.entries });

  assert.ok(tree);
  assert.equal(context.messages.length, 50);
  assert.equal(context.hasMore, true);
  assert.equal(stats.assistantMessages, 60);
  assert.equal(stats.toolCalls, 0);
  assert.ok(history);
});

test("cold asynchronous detail preserves the bounded page and whole-file tree, stats and selected branch", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-detail-bulk-content-"));
  t.after(() => { readCache.invalidateSessionReadCache(); rmSync(root, { recursive: true, force: true }); });
  const path = join(root, "session.jsonl");
  const timestamp = "2026-08-23T00:00:00.000Z";
  const entry = (id, parentId, message) => ({ type: "message", id, parentId, timestamp, message });
  const assistant = text => ({ role: "assistant", content: [{ type: "text", text }], usage: { input: 31, output: 13, cost: { total: 2 } } });
  const big = "長🪶a".repeat(180_000);
  const rootMessage = entry("u1", null, { role: "user", content: "first prompt" });
  const side = entry("side", "u1", assistant(big));
  const duplicate = JSON.stringify(entry("duplicate", "side", assistant(big))).replace('"}],"usage"', '","text":"kept"}],"usage"');
  const escaped = entry("escaped", "u1", assistant('"\\\n' + big));
  const marked = entry("marked", "escaped", { ...assistant(big), marker: "\0" });
  const malformed = JSON.stringify(entry("bad", "marked", assistant(big + "\t"))).replace('\\t"}', '\t"}');
  const final = entry("u2", "marked", { role: "user", content: "second prompt" });
  const fork = Array.from({ length: 46 }, (_, index) => `old-${index}`);
  writeFileSync(path, [
    { type: "session", version: 3, id: "bulk-content", timestamp, cwd: root }, rootMessage, side,
  ].map(value => JSON.stringify(value)).join("\n") + "\n" + duplicate + "\n");
  for (const [index, id] of fork.entries()) {
    appendFileSync(path, JSON.stringify(entry(id, fork[index - 1] ?? "duplicate", { role: "assistant", content: [{ type: "text", text: big }] })) + "\n");
  }
  appendFileSync(path, [JSON.stringify(escaped), JSON.stringify(marked), malformed, JSON.stringify(final)].join("\n"));
  assert.ok(statSync(path).size > 64 * 1024 * 1024);
  const expected = readCache.getSessionReadSnapshot(path);
  readCache.invalidateSessionReadCache(path);
  const open = fsPromises.open.bind(fsPromises);
  let appended = false;
  t.mock.method(fsPromises, "open", async (...args) => {
    const handle = await open(...args);
    if (args[0] !== path || appended) return handle;
    const read = handle.read.bind(handle);
    t.mock.method(handle, "read", async (...params) => {
      const block = await read(...params);
      if (!appended) {
        // Complete the unterminated row and append during the captured read.
        appendFileSync(path, "\n" + JSON.stringify(entry("next", "u2", assistant("next answer"))) + "\n");
        appended = true;
      }
      return block;
    });
    return handle;
  });
  const actual = await readCache.getSessionReadSnapshotAsync(path);
  assert.ok(appended);
  assert.equal(actual.fileSize, expected.fileSize, "a verified capture does not chase the new EOF");
  assert.notStrictEqual(actual, expected);
  const hidden = actual.entries.find(row => row.id === fork.at(-1)).message.content[0];
  assert.equal(typeof Object.getOwnPropertyDescriptor(hidden, "text").get, "function", "old off-branch body remains encoded");
  assert.deepEqual(actual.entries.map(row => row.id), ["u1", "side", "duplicate", ...fork, "escaped", "marked", "u2"]);
  assert.equal(actual.leafId, "u2");
  assert.deepEqual(computeSessionStats(actual.entries), computeSessionStats(expected.entries));
  assert.equal(computeSessionStats(actual.entries).tokens.input, 124);
  assert.deepEqual(projectTreeForResponse(readCache.getSessionReadTree(actual)), projectTreeForResponse(readCache.getSessionReadTree(expected)));
  assert.deepEqual(readCache.getSessionReadBranch(actual), readCache.getSessionReadBranch(expected));
  assert.equal(typeof Object.getOwnPropertyDescriptor(hidden, "text").get, "function", "tree and stats did not decode the off-branch body");
  for (const leaf of ["u2", "duplicate", null]) {
    const opts = { deferThinking: true, deferToolResultImages: true, tail: 2, sessionId: "bulk-content" };
    const context = reader.buildSessionContext(actual.entries, leaf, opts);
    const baseline = reader.buildSessionContext(expected.entries, leaf, opts);
    assert.deepEqual(context, baseline);
    assert.deepEqual(reader.buildSessionHistoryInfo(actual.entries, leaf, context), reader.buildSessionHistoryInfo(expected.entries, leaf, baseline));
  }
  assert.deepEqual(actual.entries, expected.entries);

  const updated = await readCache.getSessionReadSnapshotAsync(path);
  assert.strictEqual(updated.entries[0], actual.entries[0]);
  assert.notStrictEqual(updated.entries.at(-2), actual.entries.at(-1));
  assert.equal(updated.leafId, "next");
});
