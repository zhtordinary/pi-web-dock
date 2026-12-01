import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, fsCache: false });
const cache = await jiti.import("./session-read-cache.ts");
const history = await jiti.import("./session-history.ts");
const tailReader = await jiti.import("./session-tail-reader.ts");
const stamp = "2026-01-01T00:00:00.000Z";
const line = value => JSON.stringify(value) + "\n";

function message(id, parentId, role, text, timestamp = stamp) {
  return { type: "message", id, parentId, timestamp, message: role === "user"
    ? { role, content: text }
    : { role, content: [{ type: "text", text }], provider: "fixture", model: "fixture-model", stopReason: "stop" } };
}

test("partial tail history preserves full projection identity and global order", async () => {
  const root = mkdtempSync(join(tmpdir(), "reader-tail-equivalence-"));
  const path = join(root, "synthetic.jsonl");
  try {
    const rows = [line({ type: "session", version: 3, id: "synthetic", timestamp: stamp, cwd: root })];
    let parentId = null;
    for (let index = 0; index < 650; index += 1) {
      const userId = `user-${index}`;
      const assistantId = `assistant-${index}`;
      rows.push(line(message(userId, parentId, "user", `question ${index}`)));
      rows.push(line(message(assistantId, userId, "assistant", `tool-output-${"x".repeat(250_000)}-${index}`)));
      parentId = assistantId;
    }
    writeFileSync(path, rows.join(""));
    assert.ok(statSync(path).size >= 150 * 1024 * 1024);

    const tail = await tailReader.getSessionHistoryTailRead(path);
    assert.ok(tail.beforeEntryId, "fixture must exercise a bounded partial tail");
    const full = cache.getSessionReadSnapshot(path);
    const fullProjection = history.createHistoryProjection(full.entries, {
      sessionId: "synthetic", currentLeafId: full.leafId, cwd: root,
    });
    const tailProjection = history.createHistoryProjection(tail.entries, {
      sessionId: "synthetic", currentLeafId: tail.effectiveLeafId, cwd: root,
      physicalOrdinalBase: tail.physicalOrdinalBase,
      firstUserEntryIdOverride: tail.firstUserEntryId,
      nodeCountOverride: tail.nodeCount,
      totalMessagesOverride: tail.totalMessages,
      displayInputsOverride: tail.displayInputs,
      clientMessageIdsOverride: tail.clientMessageIds,
      sourceRevision: JSON.stringify(["tail", tail.fileSize, tail.fileMtimeMs, tail.fileCtimeMs]),
      partial: { beforeEntryId: tail.beforeEntryId, totalMessages: tail.totalMessages, atEnd: true }
    });
    const fullPage = history.getHistoryWindow(fullProjection);
    const tailPage = history.getHistoryWindow(tailProjection);
    const fullItems = new Map(fullPage.items.map(item => [item.entryId, item]));
    for (const item of tailPage.items) {
      assert.deepEqual(item.orderKey, fullItems.get(item.entryId)?.orderKey, item.entryId);
    }
    assert.equal(tailProjection.firstUserEntryId, fullProjection.firstUserEntryId);
    assert.equal(tailPage.nodeCount, fullPage.nodeCount);
    assert.equal(tailPage.totalMessages, fullPage.totalMessages);
    assert.deepEqual(tailPage.coverage, fullPage.coverage);
  } finally {
    cache.invalidateSessionReadCache();
    tailReader.invalidateSessionTailReadCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test("tail metadata follows compaction, branches, display inputs, client messages, and append", async () => {
  const root = mkdtempSync(join(tmpdir(), "reader-tail-semantic-equivalence-"));
  const path = join(root, "synthetic.jsonl");
  try {
    const rows = [line({ type: "session", version: 3, id: "semantic", timestamp: stamp, cwd: root })];
    let parentId = null;
    for (let index = 0; index < 650; index += 1) {
      const userId = `user-${index}`;
      const assistantId = `assistant-${index}`;
      rows.push(line(message(userId, parentId, "user", `question ${index}`)));
      if (index === 100) rows.push(line({ type: "custom", id: "display-input", parentId: userId, timestamp: stamp, customType: "pi-web:display-input", data: { targetEntryId: userId, input: "display input 100" } }));
      if (index === 150) rows.push(line({ type: "custom", id: "client-message", parentId: userId, timestamp: stamp, customType: "pi-web:client-message", data: { entryId: userId, clientMessageId: "client-150" } }));
      rows.push(line(message(assistantId, index === 100 ? "display-input" : index === 150 ? "client-message" : userId, "assistant", `tool-output-${"x".repeat(250_000)}-${index}`)));
      parentId = assistantId;
      if (index === 10) {
        rows.push(line({ type: "compaction", id: "compaction-10", parentId, timestamp: stamp, summary: "checkpoint", firstKeptEntryId: "user-11", tokensBefore: 100 }));
        parentId = "compaction-10";
      }
      if (index === 20) {
        rows.push(line({ type: "branch_summary", id: "branch-summary-20", parentId, timestamp: stamp, summary: "branch checkpoint", fromId: parentId }));
        parentId = "branch-summary-20";
      }
    }
    rows.push(line(message("old-branch-user", "assistant-100", "user", "old branch", "2025-01-01T00:00:00.000Z")));
    rows.push(line(message("old-branch-assistant", "old-branch-user", "assistant", "old branch output", "2025-01-01T00:00:01.000Z")));
    writeFileSync(path, rows.join(""));
    assert.ok(statSync(path).size >= 150 * 1024 * 1024);

    const compare = async () => {
      const tail = await tailReader.getSessionHistoryTailRead(path);
      const full = cache.getSessionReadSnapshot(path);
      const fullProjection = history.createHistoryProjection(full.entries, { sessionId: "semantic", currentLeafId: full.leafId, cwd: root });
      const tailProjection = history.createHistoryProjection(tail.entries, {
        sessionId: "semantic", currentLeafId: tail.effectiveLeafId, cwd: root,
        physicalOrdinalBase: tail.physicalOrdinalBase,
        firstUserEntryIdOverride: tail.firstUserEntryId,
        nodeCountOverride: tail.nodeCount,
        totalMessagesOverride: tail.totalMessages,
        displayInputsOverride: tail.displayInputs,
        clientMessageIdsOverride: tail.clientMessageIds,
        sourceRevision: JSON.stringify(["tail", tail.fileSize, tail.fileMtimeMs, tail.fileCtimeMs]),
        partial: { beforeEntryId: tail.beforeEntryId, totalMessages: tail.totalMessages, atEnd: true },
      });
      const fullPage = history.getHistoryWindow(fullProjection);
      const tailPage = history.getHistoryWindow(tailProjection);
      const fullItems = new Map(fullPage.items.map(item => [item.entryId, item]));
      for (const item of tailPage.items) assert.deepEqual(item.orderKey, fullItems.get(item.entryId)?.orderKey, item.entryId);
      assert.equal(tailProjection.leafId, fullProjection.leafId);
      assert.equal(tailProjection.firstUserEntryId, fullProjection.firstUserEntryId);
      assert.equal(tailPage.nodeCount, fullPage.nodeCount);
      assert.equal(tailPage.totalMessages, fullPage.totalMessages);
      assert.deepEqual(tailPage.coverage, fullPage.coverage);
      assert.equal(tailProjection.displayInputs.get("user-100"), fullProjection.displayInputs.get("user-100"));
      assert.equal(tailProjection.clientMessageIds.get("user-150"), fullProjection.clientMessageIds.get("user-150"));
      return tailPage;
    };
    await compare();
    rows.push(line(message("user-650", "assistant-649", "user", "appended question")));
    rows.push(line(message("assistant-650", "user-650", "assistant", `appended-${"y".repeat(250_000)}`)));
    writeFileSync(path, rows.join(""));
    const appended = await compare();
    assert.equal(appended.items.at(-1)?.entryId, "assistant-650");
  } finally {
    cache.invalidateSessionReadCache();
    tailReader.invalidateSessionTailReadCache();
    rmSync(root, { recursive: true, force: true });
  }
});
