import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const store = await jiti.import("./session-archive-intent.ts");
const archive = await jiti.import("./session-archive.ts");
const recovery = await jiti.import("./session-archive-recovery.ts");
const runtime = await jiti.import("./session-archive-runtime.ts");
const archiveModule = fileURLToPath(new URL("./session-archive.ts", import.meta.url));

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "reader-archive-recovery-"));
  const previous = { agent: process.env.PI_CODING_AGENT_DIR, receipts: process.env.PI_WEB_CONTROL_RECEIPT_ROOT };
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEB_CONTROL_RECEIPT_ROOT = join(root, "receipts");
  t.after(() => {
    if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous.agent;
    if (previous.receipts === undefined) delete process.env.PI_WEB_CONTROL_RECEIPT_ROOT; else process.env.PI_WEB_CONTROL_RECEIPT_ROOT = previous.receipts;
    rmSync(root, { recursive: true, force: true });
  });
  const { sessionsDir, archivedSessionsDir } = archive.getPiSessionRoots();
  const parent = join(sessionsDir, "project", "parent.jsonl");
  const child = join(sessionsDir, "project", "parent", "run", "session.jsonl");
  const artifact = join(dirname(child), "artifact.txt");
  const target = join(archivedSessionsDir, "project", "parent.jsonl");
  mkdirSync(dirname(child), { recursive: true });
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent" })}\nparent\n`);
  writeFileSync(child, `${JSON.stringify({ type: "session", id: "child", parentSession: parent })}\nchild\n`);
  writeFileSync(artifact, "artifact\n");
  const manifest = archive.prepareArchiveManifest(parent, target);
  const { intent } = await store.reserveArchiveIntent({ operationId: "archive-1", deviceId: "device-a", sessionId: "parent", initialRuntimes: [] });
  await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: intent.revision, phase: "moving", manifest });
  return { root, parent, child, artifact, target, manifest };
}

function killAfter(root, script) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(), encoding: "utf8", timeout: 30_000,
    env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: join(root, "agent"), PI_WEB_CONTROL_RECEIPT_ROOT: join(root, "receipts") },
  });
  assert.equal(process.platform === "win32" ? result.status === 0 : result.signal === "SIGKILL", true, result.stderr);
}

const kill = process.platform === "win32" ? "process.exit(0);" : 'process.kill(process.pid, "SIGKILL");';

test("recovery waits for the recent-write guard, then resumes an unchanged original", async (t) => {
  const { root, parent, child, target, manifest } = await fixture(t);
  killAfter(root, kill);
  const waiting = await recovery.recoverArchiveIntent("device-a", "archive-1");
  assert.equal(waiting.action, "deferred");
  assert.equal(waiting.intent.phase, "moving");
  const guardDelay = recovery.archiveRecoveryRetryDelayMs(waiting.intent);
  assert.ok(typeof guardDelay === "number" && guardDelay > 1_000 && guardDelay <= 60_500);
  assert.equal(existsSync(parent), true);
  assert.equal(existsSync(child), true);
  const old = new Date(Date.now() - 120_000);
  utimesSync(parent, old, old);
  utimesSync(child, old, old);
  assert.equal(recovery.archiveRecoveryRetryDelayMs(waiting.intent), 5_000);
  await runtime.recoverPendingArchives("device-a");
  const completed = store.readArchiveIntent("archive-1", "device-a");
  assert.equal(completed.phase, "completed");
  assert.equal(recovery.archiveRecoveryRetryDelayMs(completed), null);
  assert.equal(existsSync(parent), false);
  assert.equal(existsSync(target), true);
  assert.equal(archive.verifyArchiveManifest(manifest, "target"), true);
});

test("recovery verifies and durably completes a full move after the process dies", async (t) => {
  const { root, parent, target, manifest } = await fixture(t);
  killAfter(root, `
    import { createJiti } from "jiti";
    const archive = await createJiti(${JSON.stringify(import.meta.url)}).import(${JSON.stringify(archiveModule)});
    archive.movePiSessionFile(${JSON.stringify(parent)}, true);
    ${kill}
  `);
  const result = await recovery.recoverArchiveIntent("device-a", "archive-1");
  assert.equal(result.action, "completed");
  assert.equal(result.intent.phase, "completed");
  assert.equal(archive.verifyArchiveManifest(manifest, "target"), true);
  assert.equal(readFileSync(join(dirname(target), "parent", "run", "artifact.txt"), "utf8"), "artifact\n");
  assert.equal(store.readArchiveIntent("archive-1", "device-a").phase, "completed");
});

test("recovery blocks a partially moved bundle without discarding either side", async (t) => {
  const { root, parent, child, target } = await fixture(t);
  killAfter(root, `import { renameSync } from "node:fs"; renameSync(${JSON.stringify(parent)}, ${JSON.stringify(target)}); ${kill}`);
  const result = await recovery.recoverArchiveIntent("device-a", "archive-1");
  assert.equal(result.action, "blocked");
  assert.equal(result.intent.phase, "blocked");
  assert.equal(result.intent.reason, "archive_bundle_partially_moved_or_changed");
  assert.equal(existsSync(target), true);
  assert.equal(existsSync(child), true);
  assert.equal(readFileSync(target, "utf8").includes("parent"), true);
});

test("recovery never completes a moved bundle with altered history", async (t) => {
  const { parent, target } = await fixture(t);
  archive.movePiSessionFile(parent, true);
  const archivedChild = join(dirname(target), "parent", "run", "session.jsonl");
  writeFileSync(archivedChild, `${readFileSync(archivedChild, "utf8")}unexpected\n`);
  const result = await recovery.recoverArchiveIntent("device-a", "archive-1");
  assert.equal(result.action, "blocked");
  assert.equal(result.intent.phase, "blocked");
  assert.equal(readFileSync(archivedChild, "utf8").endsWith("unexpected\n"), true);
});

test("recovery blocks a moved bundle when a non-session artifact is missing", async (t) => {
  const { parent, target } = await fixture(t);
  archive.movePiSessionFile(parent, true);
  const archivedArtifact = join(dirname(target), "parent", "run", "artifact.txt");
  rmSync(archivedArtifact);
  const result = await recovery.recoverArchiveIntent("device-a", "archive-1");
  assert.equal(result.action, "blocked");
  assert.equal(result.intent.phase, "blocked");
  assert.equal(result.intent.reason, "archive_bundle_partially_moved_or_changed");
});

test("recovery accepts oversized persisted reparent content without weakening new admission", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reader-legacy-reparent-"));
  const previous = { agent: process.env.PI_CODING_AGENT_DIR, receipts: process.env.PI_WEB_CONTROL_RECEIPT_ROOT };
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEB_CONTROL_RECEIPT_ROOT = join(root, "receipts");
  t.after(() => {
    if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous.agent;
    if (previous.receipts === undefined) delete process.env.PI_WEB_CONTROL_RECEIPT_ROOT; else process.env.PI_WEB_CONTROL_RECEIPT_ROOT = previous.receipts;
    rmSync(root, { recursive: true, force: true });
  });
  const { sessionsDir, deletedSessionsDir } = archive.getPiSessionRoots();
  const parent = join(sessionsDir, "project", "parent.jsonl");
  const sibling = join(sessionsDir, "project", "sibling.jsonl");
  const target = join(deletedSessionsDir, "project", "parent.jsonl");
  mkdirSync(dirname(parent), { recursive: true });
  writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent" })}\n`);
  const body = `${JSON.stringify({ type: "message", text: "x".repeat(16 * 1024 * 1024 + 1) })}\n`;
  const originalContent = `${JSON.stringify({ type: "session", id: "sibling", parentSession: parent })}\n${body}`;
  const nextContent = `${JSON.stringify({ type: "session", id: "sibling" })}\n${body}`;
  writeFileSync(sibling, originalContent);
  const old = new Date(Date.now() - 120_000);
  utimesSync(parent, old, old);
  utimesSync(sibling, old, old);
  const manifest = archive.prepareSessionMoveManifest(parent, target, "delete", [{ path: sibling, originalContent, nextContent }]);
  const { intent } = await store.reserveArchiveIntent({ operationId: "legacy-delete", deviceId: "device-a", sessionId: "parent", destination: "delete", initialRuntimes: [] });
  await assert.rejects(store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: intent.revision, phase: "moving", manifest }), /Invalid session reparent change/);
  await assert.rejects(store.transitionArchiveIntent({
    deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: intent.revision, phase: "moving",
    manifest: { ...manifest, reparentedChildren: [{ path: "relative.jsonl", originalContent: "old", nextContent: "new" }] },
  }), /Invalid session reparent change/);

  // Emulate a receipt already persisted by an older writer in this isolated database.
  const db = new DatabaseSync(join(root, "receipts", "receipts.sqlite"));
  try {
    const legacy = { ...intent, phase: "moving", revision: 2, manifest };
    db.prepare("UPDATE archive_intents SET phase=?, revision=?, json=? WHERE operation_id=?").run(legacy.phase, legacy.revision, JSON.stringify(legacy), intent.operationId);
  } finally { db.close(); }

  assert.equal(store.readArchiveIntent(intent.operationId, intent.deviceId).revision, 2);
  assert.equal(await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: 1, phase: "verifying" }), null);
  writeFileSync(sibling, `${originalContent}changed\n`);
  const blocked = await recovery.recoverArchiveIntent(intent.deviceId, intent.operationId);
  assert.equal(blocked.action, "blocked");
  assert.equal(blocked.intent.reason, "delete_bundle_partially_moved_or_changed");
  assert.equal(existsSync(parent), true);
  assert.equal(existsSync(target), false);
  assert.equal(readFileSync(sibling, "utf8"), `${originalContent}changed\n`);
  writeFileSync(sibling, originalContent);
  const reopened = await store.reopenBlockedArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: blocked.intent.revision });
  assert.equal(reopened.phase, "verifying");
  const result = await recovery.recoverArchiveIntent(intent.deviceId, intent.operationId);
  assert.equal(result.action, "completed");
  assert.equal(result.intent.phase, "completed");
  assert.equal(existsSync(parent), false);
  assert.equal(existsSync(target), true);
  assert.equal(readFileSync(sibling, "utf8"), nextContent);
});

test("recovery defers on transient SQLITE_BUSY without marking the archive blocked", async (t) => {
  const { parent, child, target } = await fixture(t);
  const old = new Date(Date.now() - 120_000);
  utimesSync(parent, old, old);
  utimesSync(child, old, old);
  const originalExec = DatabaseSync.prototype.exec;
  let injected = false;
  DatabaseSync.prototype.exec = function (sql) {
    if (!injected && existsSync(target) && String(sql).includes("PRAGMA synchronous=EXTRA")) {
      injected = true;
      throw Object.assign(new Error("database is locked"), { errcode: 5 });
    }
    return originalExec.call(this, sql);
  };
  t.after(() => { DatabaseSync.prototype.exec = originalExec; });
  const deferred = await recovery.recoverArchiveIntent("device-a", "archive-1");
  assert.equal(injected, true);
  assert.equal(deferred.action, "deferred");
  assert.equal(deferred.intent.phase, "moving");
  const completed = await recovery.recoverArchiveIntent("device-a", "archive-1");
  assert.equal(completed.action, "completed");
  assert.equal(completed.intent.phase, "completed");
});
