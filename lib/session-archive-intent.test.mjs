import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const store = await jiti.import("./session-archive-intent.ts");
const recovery = await jiti.import("./session-archive-recovery.ts");
const modulePath = fileURLToPath(new URL("./session-archive-intent.ts", import.meta.url));
const identity = (overrides = {}) => ({ operationId: "archive-operation-1", deviceId: "device-a", sessionId: "session-a", initialRuntimes: [], ...overrides });
const manifest = {
  sourcePath: "/active/session-a.jsonl", targetPath: "/archive/session-a.jsonl",
  members: [{ id: "session-a", sourcePath: "/active/session-a.jsonl", targetPath: "/archive/session-a.jsonl", sourceSha256: "a".repeat(64), targetSha256: "b".repeat(64) }],
  trees: [],
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "reader-archive-intent-"));
  const previous = process.env.PI_WEB_CONTROL_RECEIPT_ROOT;
  process.env.PI_WEB_CONTROL_RECEIPT_ROOT = join(root, "receipts");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_CONTROL_RECEIPT_ROOT;
    else process.env.PI_WEB_CONTROL_RECEIPT_ROOT = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("read-only lookup never creates a receipt store", (t) => {
  const root = fixture(t);
  assert.deepEqual(store.listArchiveIntents("device-a"), []);
  assert.equal(store.readArchiveIntent("archive-operation-1", "device-a"), null);
  assert.equal(existsSync(join(root, "receipts")), false);
});

test("admission is durable, device bound and deduplicated by operation and session", async (t) => {
  fixture(t);
  const first = await store.reserveArchiveIntent(identity());
  assert.equal(first.created, true);
  assert.equal(first.intent.phase, "waiting");
  assert.equal(first.intent.revision, 1);
  assert.equal(store.archiveIntentOwnerStatus(first.intent), "current");
  assert.equal(store.archiveIntentOwnerStatus({ ...first.intent, owner: { ...first.intent.owner, instanceId: "another-instance" } }), "alive");
  assert.deepEqual(await store.reserveArchiveIntent(identity()), { intent: first.intent, created: false });
  assert.deepEqual(await store.reserveArchiveIntent(identity({ operationId: "archive-operation-2" })), { intent: first.intent, created: false });
  await assert.rejects(store.reserveArchiveIntent(identity({ sessionId: "other-session" })), /belongs to another session/);
  assert.equal(store.readArchiveIntent(first.intent.operationId, "other-device"), null);
  assert.deepEqual(store.listArchiveIntents("device-a"), [first.intent]);
});

test("cancellation is compare-and-swap and does not permit a moving bundle to be forgotten", async (t) => {
  fixture(t);
  const { intent } = await store.reserveArchiveIntent(identity());
  const cancelled = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: 1, phase: "cancelled" });
  assert.equal(cancelled.phase, "cancelled");
  assert.equal(await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: 1, phase: "moving", manifest }), null);
  assert.deepEqual(store.listArchiveIntents("device-a"), []);
  assert.equal(store.readArchiveIntent(intent.operationId, intent.deviceId).phase, "cancelled");
  const next = await store.reserveArchiveIntent(identity({ operationId: "archive-operation-2" }));
  assert.equal(next.created, true);
  const moving = await store.transitionArchiveIntent({ deviceId: next.intent.deviceId, operationId: next.intent.operationId, expectedRevision: 1, phase: "moving", manifest });
  await assert.rejects(store.transitionArchiveIntent({ deviceId: moving.deviceId, operationId: moving.operationId, expectedRevision: moving.revision, phase: "cancelled" }), /Invalid archive phase transition/);
});

test("the immutable bundle manifest and verification phase precede a completed receipt", async (t) => {
  fixture(t);
  const { intent } = await store.reserveArchiveIntent(identity());
  const transition = (current, phase, extra = {}) => store.transitionArchiveIntent({ deviceId: current.deviceId, operationId: current.operationId, expectedRevision: current.revision, phase, ...extra });
  await assert.rejects(transition(intent, "completed"), /Invalid archive phase transition/);
  await assert.rejects(transition(intent, "moving"), /manifest is required/);
  await assert.rejects(transition(intent, "moving", { manifest: { ...manifest, members: [] } }), /Invalid archive bundle manifest/);
  const moving = await transition(intent, "moving", { manifest });
  await assert.rejects(transition(moving, "verifying", { manifest: { ...manifest, targetPath: "/archive/other.jsonl" } }), /manifest/);
  const verifying = await transition(moving, "verifying");
  const completed = await transition(verifying, "completed");
  assert.equal(completed.phase, "completed");
  assert.deepEqual(store.listArchiveIntents("device-a"), []);
  assert.deepEqual(store.readArchiveIntent(intent.operationId, intent.deviceId).manifest, manifest);
});

test("admission persists preexisting runtime generations before a move can begin", async (t) => {
  fixture(t);
  const initialRuntimes = [{ sessionId: "session-a", location: "sibling", runtimeGeneration: "boot-1" }];
  const { intent } = await store.reserveArchiveIntent(identity({ initialRuntimes }));
  assert.deepEqual(store.readArchiveIntent(intent.operationId, intent.deviceId).initialRuntimes, initialRuntimes);
  await assert.rejects(store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: intent.revision, phase: "moving", manifest }), /background work must be resolved/);
  const moving = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: intent.revision, phase: "moving", manifest, initialRuntimes: [] });
  assert.equal(moving.phase, "moving");
});

test("unresolved background work survives rereads and prevents moving or cancelling", async (t) => {
  fixture(t);
  const { intent } = await store.reserveArchiveIntent(identity());
  const work = { sessionId: "session-a", location: "sibling", runtimeGeneration: "boot-1", workId: "work-1", kind: "recap" };
  const waiting = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: intent.revision, phase: "waiting", reason: "archive_background_writing", backgroundWork: work });
  assert.deepEqual(store.readArchiveIntent(intent.operationId, intent.deviceId).backgroundWork, work);
  await assert.rejects(store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: waiting.revision, phase: "moving", manifest }), /background work must be resolved/);
  await assert.rejects(store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: waiting.revision, phase: "cancelled" }), /background work must be resolved/);
  const ready = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: waiting.revision, phase: "waiting", backgroundWork: null });
  const moving = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: ready.revision, phase: "moving", manifest });
  assert.equal(moving.phase, "moving");
});

test("manual review is durable, revision bound and preserves the unknown paid-work evidence", async (t) => {
  fixture(t);
  const initialRuntimes = [{ sessionId: "session-a", location: "local", runtimeGeneration: "boot-1" }];
  const { intent } = await store.reserveArchiveIntent(identity({ initialRuntimes }));
  const work = { sessionId: "session-a", location: "local", runtimeGeneration: "boot-1", workId: "work-1", kind: "recap" };
  const blocked = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: intent.revision,
    phase: "blocked", reason: "archive_background_result_unknown", backgroundWork: work });
  assert.equal(await store.adoptArchiveIntentAfterReview({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: 1 }), null);
  const reviewed = await store.adoptArchiveIntentAfterReview({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: blocked.revision });
  assert.equal(reviewed.phase, "waiting");
  assert.deepEqual(reviewed.initialRuntimes, []);
  assert.equal(reviewed.backgroundWork, undefined);
  assert.equal(reviewed.manualReviews[0].reason, "archive_background_result_unknown");
  assert.deepEqual(reviewed.manualReviews[0].backgroundWork, work);
  assert.deepEqual(store.readArchiveIntent(intent.operationId, intent.deviceId).manualReviews, reviewed.manualReviews);
});

test("an admitted intent remains discoverable after its writer is killed", async (t) => {
  const root = fixture(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { createJiti } from "jiti";
    const jiti = createJiti(${JSON.stringify(import.meta.url)});
    const store = await jiti.import(${JSON.stringify(modulePath)});
    await store.reserveArchiveIntent(${JSON.stringify(identity())});
    process.kill(process.pid, "SIGKILL");
  `], { cwd: process.cwd(), env: { PATH: process.env.PATH, HOME: root, PI_WEB_CONTROL_RECEIPT_ROOT: join(root, "receipts") }, encoding: "utf8", timeout: 30_000 });
  assert.equal(process.platform === "win32" ? child.status !== 0 : child.signal === "SIGKILL", true, child.stderr);
  assert.equal(store.readArchiveIntent("archive-operation-1", "device-a")?.phase, "waiting");
  const recovered = await recovery.recoverArchiveIntent("device-a", "archive-operation-1");
  assert.equal(recovered.action, "blocked");
  assert.equal(recovered.intent.phase, "blocked");
  assert.equal(recovered.intent.reason, "archive_background_result_unknown_after_restart");
});

test("archive intent observers fire only when state is created or transitioned", async (t) => {
  fixture(t);
  let notifications = 0;
  const unsubscribe = store.subscribeArchiveIntents(() => { notifications += 1; });
  t.after(unsubscribe);
  const first = await store.reserveArchiveIntent(identity());
  assert.equal(first.created, true);
  assert.equal(notifications, 1);
  const dup = await store.reserveArchiveIntent(identity());
  assert.equal(dup.created, false);
  assert.equal(notifications, 1);
  assert.equal(await store.transitionArchiveIntent({ deviceId: "device-a", operationId: "archive-operation-1", expectedRevision: 99, phase: "cancelled" }), null);
  assert.equal(notifications, 1);
  await store.transitionArchiveIntent({ deviceId: "device-a", operationId: "archive-operation-1", expectedRevision: 1, phase: "cancelled" });
  assert.equal(notifications, 2);
});
