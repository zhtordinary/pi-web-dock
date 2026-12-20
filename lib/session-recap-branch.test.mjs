import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { readSessionScan, readScannedSessionActivityMetadata, resetSessionScanIndexForTests, flushSessionScanIndexForTests } = await jiti.import("./session-list-scanner.ts");
const { getSessionReadSnapshot, getSessionReadBranch, invalidateSessionReadCache } = await jiti.import("./session-read-cache.ts");
const { buildSessionHoverPreview } = await jiti.import("./session-hover-preview.ts");
const { getSessionTailReadAsync } = await jiti.import("./session-tail-reader.ts");
const { readEffectiveSessionRecap } = await jiti.import("./session-recap-branch.ts");
const line = (entry) => JSON.stringify(entry) + "\n";
const at = (minute) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
const message = (id, parentId, minute) => ({ type: "message", id, parentId, timestamp: at(minute), message: { role: "user", content: id } });
const recap = (id, parentId, minute, text) => ({ type: "custom", customType: "session-recap-title:result", id, parentId, timestamp: at(minute), data: { recap: text } });

for (const hasCurrentRecap of [false, true]) {
  test(`activity recap follows the effective branch across scans and restart (current=${hasCurrentRecap})`, async (t) => {
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const root = mkdtempSync(join(tmpdir(), "pi-web-recap-branch-"));
    const dir = join(root, "sessions", "fixture");
    mkdirSync(dir, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = root;
    resetSessionScanIndexForTests();
    const path = join(dir, "branch.jsonl");
    t.after(() => {
      resetSessionScanIndexForTests();
      invalidateSessionReadCache(path);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(root, { recursive: true, force: true });
    });
    writeFileSync(path, [
      { type: "session", version: 3, id: "branch", cwd: root, timestamp: at(0) },
      message("root", null, 1),
      message("old", "root", 2),
      recap("old-recap", "old", 3, "旧分支回顾"),
      message("current", "root", 4),
      ...(hasCurrentRecap ? [recap("current-recap", "current", 5, "当前分支回顾")] : []),
      recap("old-late", "old-recap", 6, "旧分支迟到回顾"),
    ].map(line).join(""));
    const expected = hasCurrentRecap ? "当前分支回顾" : undefined;
    const check = async () => {
      const preview = buildSessionHoverPreview(getSessionReadBranch(getSessionReadSnapshot(path)));
      const scan = await readSessionScan();
      assert.equal(preview.recap?.recap, expected, "hover preview is the branch oracle");
      assert.equal(scan.activity.get(path)?.lastRecap?.recap, expected, "activity and hover must agree");
    };
    await check();
    appendFileSync(path, line(recap("old-later", "old-late", 7, "旧分支持续回顾")));
    await check();
    appendFileSync(path, line(recap("marker", hasCurrentRecap ? "current-recap" : "current", 8, "")));
    await check();
    flushSessionScanIndexForTests();
    await new Promise((resolve) => setImmediate(resolve));
    resetSessionScanIndexForTests();
    assert.equal(readScannedSessionActivityMetadata(path, statSync(path))?.lastRecap?.recap, expected, "persisted sidecar follows the same branch");
    await check();
  });
}

test("a truncated tail resolves recaps outside the tail and rejects a stale fingerprint", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-recap-long-"));
  const path = join(root, "session.jsonl");
  t.after(() => { invalidateSessionReadCache(path); rmSync(root, { recursive: true, force: true }); });
  const rows = [
    { type: "session", version: 3, id: "long", cwd: root, timestamp: at(0) },
    message("root", null, 1), recap("recap", "root", 2, "前段回顾"),
  ];
  let parentId = "recap";
  for (let index = 0; index < 190; index++) {
    const id = `filler-${index}`;
    rows.push({ type: "custom", customType: "filler", id, parentId, timestamp: at(3), data: { padding: "x".repeat(100_000) } });
    parentId = id;
  }
  writeFileSync(path, rows.map(line).join(""));
  const tail = await getSessionTailReadAsync(path);
  assert.equal(tail.coversEntireFile, false);
  assert.equal(tail.entries.some((entry) => entry.id === "recap"), false);
  const fingerprint = statSync(path);
  assert.equal((await readEffectiveSessionRecap(path, "long", fingerprint, tail))?.recap, "前段回顾");
  await assert.rejects(readEffectiveSessionRecap(path, "long", { ...fingerprint, size: fingerprint.size + 1 }, tail), /changed/);
});


test("branch recap and truncated tail agree on the unified five-state flow and ignore attempt state", async (t) => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const root = mkdtempSync(join(tmpdir(), "pi-web-recap-dispute-"));
  const dir = join(root, "sessions", "fixture");
  mkdirSync(dir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = root;
  resetSessionScanIndexForTests();
  const path = join(dir, "dispute.jsonl");
  t.after(() => {
    resetSessionScanIndexForTests();
    invalidateSessionReadCache(path);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  const rows = [
    { type: "session", version: 3, id: "dispute", cwd: root, timestamp: at(0) },
    message("root", null, 1),
    {
      type: "custom",
      customType: "session-recap-title:result",
      id: "r-cur",
      parentId: "root",
      timestamp: at(2),
      data: {
        recap: "○ 主线任务\n├─ 1.定位根因 ✓\n└─ 2.修复实现 ⋯",
        title: "主线任务",
        tasks: [
          { id: "t1", title: "定位根因", status: "completed" },
          { id: "t2", title: "修复实现", status: "pending" },
        ],
      },
    },
    { type: "custom", customType: "session-recap-title:attempt", id: "att-cur", parentId: "r-cur", timestamp: at(3), data: { stateKey: "k1", disputedTaskIds: ["t1"] } },
    { type: "custom", customType: "session-recap-title:attempt", id: "att-old", parentId: "root", timestamp: at(4), data: { stateKey: "k2", disputedTaskIds: ["t2"] } },
  ];
  let parentId = "att-cur";
  for (let index = 0; index < 190; index++) {
    const id = `filler-${index}`;
    rows.push({ type: "custom", customType: "filler", id, parentId, timestamp: at(5), data: { padding: "x".repeat(100_000) } });
    parentId = id;
  }
  writeFileSync(path, rows.map(line).join(""));
  const tail = await getSessionTailReadAsync(path);
  assert.equal(tail.coversEntireFile, false);
  const effective = await readEffectiveSessionRecap(path, "dispute", statSync(path), tail);
  const preview = buildSessionHoverPreview(getSessionReadBranch(getSessionReadSnapshot(path)));
  const scan = await readSessionScan();
  for (const summary of [effective, preview.recap, scan.activity.get(path)?.lastRecap]) {
    assert.deepEqual(summary, {
      recap: "○ 主线任务\n├─ 1.定位根因 ✓\n└─ 2.修复实现 ⋯",
      title: "主线任务",
      tasks: [
        { id: "t1", title: "定位根因", status: "completed" },
        { id: "t2", title: "修复实现", status: "pending" },
      ],
    });
  }
});
