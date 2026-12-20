import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, fsCache: false });
const { getSessionTailRead, getSessionHistoryTailRead, readSessionTailEntries, invalidateSessionTailReadCache, pruneExpiredSessionTailReadCache, TAIL_SESSION_CACHE_TTL_MS } = await jiti.import("./session-tail-reader.ts");
const stamp = "2026-01-01T00:00:00.000Z";
const line = (value) => JSON.stringify(value) + "\n";
const message = (id, parentId, content = id) => ({ type: "message", id, parentId, timestamp: stamp, message: { role: "user", content } });

function fixture(t, version = 3) {
  const root = mkdtempSync(join(tmpdir(), "reader-tail-read-"));
  const path = join(root, "session.jsonl");
  const header = { type: "session", version, id: "tail-session", timestamp: stamp, cwd: root };
  writeFileSync(path, line(header) + line(message("q0", null, "中文🙂")) + line(message("a0", "q0", "answer")));
  invalidateSessionTailReadCache();
  t.after(() => {
    invalidateSessionTailReadCache();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, path, header };
}

test("bounded tail read is read-only and keeps UTF-8, malformed rows, and an append cursor", (t) => {
  const { path } = fixture(t);
  const before = statSync(path);
  const bytes = readFileSync(path);
  const value = getSessionTailRead(path);
  assert.deepEqual(value.entries.map((entry) => entry.id), ["q0", "a0"]);
  assert.equal(value.beforeEntryId, null);
  assert.equal(value.coversEntireFile, true);
  assert.equal(value.rawLeafId, "a0");
  assert.deepEqual(readFileSync(path), bytes);
  const after = statSync(path);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.ctimeMs, before.ctimeMs);

  appendFileSync(path, "{broken\n" + line(message("q1", "a0", "尾部🙂")));
  const appended = getSessionTailRead(path);
  assert.deepEqual(appended.entries.map((entry) => entry.id), ["q0", "a0", "q1"]);
  assert.equal(appended.entries.at(-1).message.content, "尾部🙂");
  assert.notEqual(appended.fileSize, value.fileSize);
});

test("tail cache invalidates on same-inode rewrite, truncation, and atomic replacement", (t) => {
  const { path, header } = fixture(t);
  const first = getSessionTailRead(path);
  const original = readFileSync(path, "utf8");
  writeFileSync(path, original.replace(JSON.stringify("中文🙂"), JSON.stringify("x0")));
  assert.equal(statSync(path).ino, first.fileIno);
  assert.equal(getSessionTailRead(path).entries[0].message.content, "x0");

  writeFileSync(path, line(header));
  assert.deepEqual(getSessionTailRead(path).entries, []);

  const replacement = path + ".replacement";
  writeFileSync(replacement, line(header) + line(message("replacement", null)));
  renameSync(replacement, path);
  assert.deepEqual(getSessionTailRead(path).entries.map((entry) => entry.id), ["replacement"]);
});

test("bounded tail retains a complete oversized row and reports the omitted prefix", (t) => {
  const { path } = fixture(t);
  const rows = [JSON.stringify({ type: "session", version: 3, id: "tail-session", timestamp: stamp, cwd: "/tmp" })];
  let previous = null;
  for (let index = 0; index < 40_000; index += 1) {
    const id = `e${index}`;
    rows.push(JSON.stringify(message(id, previous, "x".repeat(700))));
    previous = id;
  }
  writeFileSync(path, rows.join("\n") + "\n");
  const result = getSessionTailRead(path);
  assert.ok(result.entries.length > 0);
  assert.equal(result.coversEntireFile, false);
  assert.ok(result.beforeEntryId, "a large file must retain the id before the bounded tail");
  assert.equal(result.entries.at(-1).id, "e39999");
  assert.ok(result.readBytes < statSync(path).size, "cold tail read must not consume the whole fixture");
});

test("TTL pruning is bounded and does not rewrite the source", (t) => {
  const { path } = fixture(t);
  const before = readFileSync(path);
  getSessionTailRead(path);
  assert.equal(pruneExpiredSessionTailReadCache(Date.now() + TAIL_SESSION_CACHE_TTL_MS + 1), 1);
  assert.deepEqual(readFileSync(path), before);
});

test("reading normal or summary tails never evicts an active oversized history tail", async (t) => {
  const { root, path, header } = fixture(t);
  const largeA = join(root, "large-a.jsonl");
  const largeB = join(root, "large-b.jsonl");
  const rowsA = [line({ ...header, id: "large-a" })];
  const rowsB = [line({ ...header, id: "large-b" })];
  const filler = "y".repeat(32_000);
  let prev = null;
  for (let i = 0; i < 2_200; i += 1) {
    const id = `a-${i}`;
    rowsA.push(line(message(id, prev, filler)));
    rowsB.push(line(message(`b-${i}`, prev ? `b-${i - 1}` : null, filler)));
    prev = id;
  }
  writeFileSync(largeA, rowsA.join(""));
  writeFileSync(largeB, rowsB.join(""));

  const firstLarge = await getSessionHistoryTailRead(largeA);
  assert.equal(firstLarge.historyMetadata, true);
  assert.ok(firstLarge.fileSize > 64 * 1024 * 1024);

  // Reading multiple small sessions and summary entries on another oversized file
  // must preserve largeA's cached history-metadata tail object identity.
  for (let i = 0; i < 6; i += 1) {
    const small = join(root, `small-${i}.jsonl`);
    writeFileSync(small, line({ ...header, id: `small-${i}` }) + line(message(`s-${i}`, null, "hi")));
    assert.equal(readSessionTailEntries(small).length, 1);
  }
  assert.ok(readSessionTailEntries(largeB).length > 0);
  assert.ok(readSessionTailEntries(largeA).length > 0);
  assert.strictEqual(await getSessionHistoryTailRead(largeA), firstLarge);
});

test("byte-level history metadata scan matches escapes, reversed customType/data order, and ignores torn trailing lines", async (t) => {
  const { path, header } = fixture(t);
  const emoji = "中😀";
  writeFileSync(path, [
    line(header),
    line(message("u1", null, `hello ${emoji}`)),
    line({ type: "custom", id: "c1", parentId: "u1", timestamp: stamp, data: { targetEntryId: "u1", input: `disp ${emoji}` }, customType: "pi-web:display-input" }),
    line({ type: "custom", id: "c2", parentId: "c1", timestamp: stamp, customType: "pi-web:client-message", data: { entryId: "u1", clientMessageId: "cid-1" } }),
    line({ type: "message", id: "a1", parentId: "c2", timestamp: stamp, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
    '{"type":"message","id":"torn","parentId":"a1"',
  ].join(""));

  const tail = await getSessionHistoryTailRead(path);
  assert.equal(tail.effectiveLeafId, "a1", "unclosed torn trailing line must not become effectiveLeafId");
  assert.equal(tail.firstUserEntryId, "u1");
  assert.equal(tail.displayInputs.get("u1"), `disp ${emoji}`);
  assert.equal(tail.clientMessageIds.get("u1"), "cid-1");
});
