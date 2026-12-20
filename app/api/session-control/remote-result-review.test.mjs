import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { createJiti } from "jiti";
const require = createRequire(import.meta.url); const core = require("../../../bin/session-wait-core.cjs");

test("remote report_result tool uses persisted binding and creates signed return outbox", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "remote-result-return-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = { root: process.env.PI_WEB_SESSION_WAIT_STATE_ROOT, device: process.env.PI_WEB_DEVICE_ID, config: process.env.PI_WEB_SESSION_ACTIVITY_CONFIG };
  process.env.PI_WEB_SESSION_WAIT_STATE_ROOT = root; process.env.PI_WEB_DEVICE_ID = "device-b"; process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "device-b" }, peers: [{ id: "device-a", url: "http://device-a.test" }] });
  t.after(() => { for (const [key, value] of Object.entries({ PI_WEB_SESSION_WAIT_STATE_ROOT: old.root, PI_WEB_DEVICE_ID: old.device, PI_WEB_SESSION_ACTIVITY_CONFIG: old.config })) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const keys = core.generatePeerKeyPair(); const owner = { deviceId: "device-a", sessionId: "owner", sessionFile: "/fixture/a/owner.jsonl" }; const target = { deviceId: "device-b", sessionId: "worker", sessionFile: "/fixture/b/worker.jsonl" };
  core.pairPeer(root, "reader", { deviceId: "device-a", peerUrl: "http://device-a.test", publicKey: keys.publicKey, sessions: [owner.sessionId], operations: ["wake", "report_result"], scopes: ["resume_prior_work", "report_result"] });
  const previous = globalThis.__piSessions; globalThis.__piSessions = new Map([[target.sessionId, { sessionId: target.sessionId, sessionFile: target.sessionFile, isAlive: () => true, isRunning: () => false, inner: { isBashRunning: false, isCompacting: false }, hasPendingUserInteraction: () => false, sendNativePeerMessage: async () => {} }]]); t.after(() => { globalThis.__piSessions = previous; });
  const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false }); const peerRoute = await jiti.import("./peer/route.ts");
  const wake = core.createSignedEnvelope({ channel: "reader", sender: owner, recipient: target.deviceId, operation: "wake", scope: ["resume_prior_work"], body: { operation: "resume_prior_authorized_work", authorizedScope: ["resume_prior_work"], waitId: "remote-wait", generation: 1, round: 1, taskId: "remote-task", target, continuation: { target, authorizedScope: ["resume_prior_work"], message: "run approved task" } } }, keys.privateKey);
  const response = await peerRoute.POST(new Request("http://127.0.0.1/api/session-control/peer", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify(wake) })); assert.equal(response.status, 200); assert.equal((await response.json()).status, "processed");
  let definition; const { createSessionControlExtension } = await jiti.import("../../../lib/session-control.ts"); createSessionControlExtension().factory({ registerTool(value) { if (value.name === "session_waits") definition = value; } });
  const manager = { getSessionId: () => target.sessionId, getSessionFile: () => target.sessionFile, getHeader: () => ({ id: target.sessionId, cwd: "/fixture" }), getSessionName: () => "worker" };
  core.createWait(root, "reader", { id: "remote-owned-wait", owner: target, target, condition: "task_completed", taskId: "remote-owned-task", continuation: { target, authorizedScope: ["resume_prior_work"], message: "Continue the remote-owned task." } });
  core.createWait(root, "reader", { id: "remote-other-owner-wait", owner: { deviceId: "device-b", sessionId: "other", sessionFile: "/fixture/b/other.jsonl" }, target, condition: "task_completed", taskId: "remote-other-task", continuation: { target: { deviceId: "device-b", sessionId: "other", sessionFile: "/fixture/b/other.jsonl" }, authorizedScope: ["resume_prior_work"], message: "Other owner task." } });
  const ownWait = JSON.parse((await definition.execute("get", { action: "get_wait", waitId: "remote-owned-wait" }, undefined, undefined, { cwd: "/fixture", sessionManager: manager })).content[0].text);
  assert.equal(ownWait.waits.length, 1); assert.equal(ownWait.waits[0].id, "remote-owned-wait"); assert.doesNotMatch(JSON.stringify(ownWait), /peers|outbox|stateRoot|healthFile|capability|payload/);
  const forbiddenWait = JSON.parse((await definition.execute("get-other", { action: "get_wait", waitId: "remote-other-owner-wait" }, undefined, undefined, { cwd: "/fixture", sessionManager: manager })).content[0].text);
  assert.match(forbiddenWait.error, /wait owner mismatch/);
  const result = JSON.parse((await definition.execute("report", { action: "report_result", waitId: "remote-wait", taskId: "remote-task", event: { type: "task_completed", success: true, resultLocation: "/fixture/result.json" } }, undefined, undefined, { cwd: "/fixture", sessionManager: manager })).content[0].text);
  assert.equal(result.accepted, true); assert.equal(result.event.outcome, "queued_for_owner"); assert.equal(Object.hasOwn(result, "state"), false); assert.doesNotMatch(JSON.stringify(result), /capability|payload|stateRoot|healthFile/);
  const outbox = Object.values(core.readState(root, "reader").outbox).find((item) => item.operation === "report_result"); assert.equal(outbox.recipient.deviceId, owner.deviceId); assert.equal(outbox.resultEvent.identity.sessionId, target.sessionId); assert.equal(outbox.capability.payload.resultEvent.resultLocation, "/fixture/result.json");

  const localOwner = { deviceId: "device-b", sessionId: "local-owner", sessionFile: "/fixture/b/local-owner.jsonl" };
  const remoteWait = { deviceId: "device-a", sessionId: "owner", sessionFile: "/fixture/a/owner.jsonl" };
  core.createWait(root, "reader", { id: "peer-report-wait", owner: localOwner, target: remoteWait, condition: "task_completed", taskId: "peer-report-task", continuation: { target: localOwner, authorizedScope: ["resume_prior_work"], message: "Continue after the peer result." } });
  const reportEnvelope = core.createSignedEnvelope({ channel: "reader", sender: remoteWait, recipient: "device-b", operation: "report_result", scope: ["report_result"], body: { target: remoteWait, event: { type: "task_completed", identity: remoteWait, waitId: "peer-report-wait", taskId: "peer-report-task", success: true, resultLocation: "/fixture/peer-result.json" } } }, keys.privateKey);
  const reportResponse = await peerRoute.POST(new Request("http://127.0.0.1/api/session-control/peer", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify(reportEnvelope) }));
  assert.equal(reportResponse.status, 200);
  const report = await reportResponse.json();
  assert.equal(report.accepted, true); assert.equal(report.status, "processed"); assert.equal(report.event.outcome, "completed"); assert.equal(Object.hasOwn(report, "state"), false); assert.doesNotMatch(JSON.stringify(report), /capability|payload|stateRoot|healthFile/);
  const duplicateResponse = await peerRoute.POST(new Request("http://127.0.0.1/api/session-control/peer", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify(reportEnvelope) }));
  assert.equal(duplicateResponse.status, 200); const duplicate = await duplicateResponse.json(); assert.equal(duplicate.duplicate, true); assert.doesNotMatch(JSON.stringify(duplicate), /capability|payload|stateRoot|healthFile/);

  const forgedEnvelope = core.createSignedEnvelope({ channel: "reader", sender: remoteWait, recipient: "device-b", operation: "report_result", scope: ["report_result"], body: { target: remoteWait, event: { type: "task_completed", identity: { ...remoteWait, sessionId: "forged" }, waitId: "peer-report-wait", taskId: "peer-report-task", success: true, resultLocation: "/fixture/peer-result.json" } } }, keys.privateKey);
  assert.equal((await peerRoute.POST(new Request("http://127.0.0.1/api/session-control/peer", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify(forgedEnvelope) }))).status, 400);
  const internalEnvelope = core.createSignedEnvelope({ channel: "reader", sender: remoteWait, recipient: "device-b", operation: "report_result", scope: ["report_result"], body: { target: remoteWait, event: { type: "turn_settled", identity: remoteWait, waitId: "peer-report-wait", taskId: "peer-report-task" } } }, keys.privateKey);
  assert.equal((await peerRoute.POST(new Request("http://127.0.0.1/api/session-control/peer", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify(internalEnvelope) }))).status, 400);
});
