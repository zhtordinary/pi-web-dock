import assert from "node:assert/strict";
import test from "node:test";
import { archiveIntentSnapshot, mergeArchiveIntentSnapshots } from "./session-archive-snapshots.ts";

const intent = { operationId: "archive-1", sessionId: "session-1", deviceId: "peer", phase: "waiting", revision: 1,
  createdAt: "now", updatedAt: "now", device: { id: "peer", name: "Peer" }, session: { id: "session-1", name: "Visible title", firstMessage: "private body" } };

test("offline peers retain a marked last-known intent across browser reload", () => {
  const saved = archiveIntentSnapshot([intent]);
  assert.equal(saved[0].session, null);
  assert.equal(saved[0].displayTitle, "Visible title");
  assert.doesNotMatch(JSON.stringify(saved), /private body/);
  const unavailable = { archiveIntents: [], archiveStatusUnavailable: [{ deviceId: "peer", reason: "offline" }] };
  const restored = mergeArchiveIntentSnapshots(unavailable, JSON.parse(JSON.stringify(saved)));
  assert.equal(restored.length, 1);
  assert.equal(restored[0].stale, true);
  assert.equal(restored[0].displayTitle, "Visible title");
  const confirmedEmpty = mergeArchiveIntentSnapshots({ archiveIntents: [], archiveStatusUnavailable: [] }, restored);
  assert.deepEqual(confirmedEmpty, []);
});

test("online protocol failures do not masquerade as offline stale intents", () => {
  const saved = archiveIntentSnapshot([intent]);
  const restored = mergeArchiveIntentSnapshots({ archiveIntents: [], archiveStatusUnavailable: [{ deviceId: "peer", reason: "protocol_unavailable" }] }, saved);
  assert.deepEqual(restored, []);
});

test("a current receipt replaces stale evidence without duplicating an operation", () => {
  const saved = archiveIntentSnapshot([intent]);
  const current = { ...intent, phase: "blocked", reason: "archive_background_result_unknown", session: null };
  const result = mergeArchiveIntentSnapshots({ archiveIntents: [current], archiveStatusUnavailable: [] }, saved);
  assert.equal(result.length, 1);
  assert.equal(result[0].phase, "blocked");
  assert.equal(result[0].displayTitle, "Visible title");
  assert.notEqual(result[0].stale, true);
});

test("retains saved displayTitle when the live snapshot only reports (no messages)", () => {
  const saved = archiveIntentSnapshot([intent]);
  const placeholderSession = { ...intent, session: { id: "session-1", firstMessage: "(no messages)" }, displayTitle: undefined };
  const merged = mergeArchiveIntentSnapshots({ archiveIntents: [placeholderSession], archiveStatusUnavailable: [] }, saved);
  assert.equal(merged[0].displayTitle, "Visible title");
  const resaved = archiveIntentSnapshot(merged);
  assert.equal(resaved[0].displayTitle, "Visible title");
});
