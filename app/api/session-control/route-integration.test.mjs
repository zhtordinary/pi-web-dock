import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import test from "node:test";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url); const core = require("../../../bin/session-wait-core.cjs");

test("actual session-control route closes wait→owner outbox→wake→send and preserves busy queue", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-route-integration-")); const old = { root: process.env.PI_WEB_SESSION_WAIT_STATE_ROOT, channel: process.env.PI_WEB_SESSION_WAIT_CHANNEL, device: process.env.PI_WEB_DEVICE_ID, config: process.env.PI_WEB_SESSION_ACTIVITY_CONFIG }; process.env.PI_WEB_SESSION_WAIT_STATE_ROOT = root; process.env.PI_WEB_SESSION_WAIT_CHANNEL = "reader"; process.env.PI_WEB_DEVICE_ID = "dev"; process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "dev", name: "Fixture" } });
  let running = false; const calls = []; const previous = globalThis.__piSessions; globalThis.__piSessions = new Map([["owner", { sessionId: "owner", sessionFile: join(root, "owner.jsonl"), isAlive: () => true, isRunning: () => running, inner: { isBashRunning: false, isCompacting: false }, hasPendingUserInteraction: () => false, sendNativePeerMessage: async (message, options) => { calls.push({ message, options }); } }]]);
  t.after(() => { rmSync(root, { recursive: true, force: true }); globalThis.__piSessions = previous; for (const [key, value] of Object.entries({ PI_WEB_SESSION_WAIT_STATE_ROOT: old.root, PI_WEB_SESSION_WAIT_CHANNEL: old.channel, PI_WEB_DEVICE_ID: old.device, PI_WEB_SESSION_ACTIVITY_CONFIG: old.config })) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false }); const route = await jiti.import("./route.ts"); const waits = await jiti.import("../../../lib/session-waits.ts"); const request = (body) => new Request("http://127.0.0.1/api/session-control", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify(body) });
  const owner = { deviceId: "dev", sessionId: "owner", sessionFile: join(root, "owner.jsonl") }; const target = { deviceId: "dev", sessionId: "target", sessionFile: join(root, "target.jsonl") }; const continuation = { target: owner, authorizedScope: ["resume_prior_work"], message: "Continue owner work" };
  const created = await route.POST(request({ operation: "wait", id: "route-wait", owner, target, condition: "task_completed", taskId: "route-task", continuation })); assert.equal(created.status, 200);
  const reported = await route.POST(request({ operation: "report", event: { type: "task_completed", identity: target, waitId: "route-wait", taskId: "route-task", success: true, resultLocation: "/fixture/result" } })); assert.equal(reported.status, 200); await new Promise((resolve) => setTimeout(resolve, 80)); assert.equal(calls[0].message.customType, "pi-web:session-peer"); assert.equal(calls[0].message.content, "Continue owner work"); assert.equal(calls[0].message.details.source, "session-control-wake"); assert.equal(calls[0].options.triggerTurn, true); assert.equal(core.readState(root, "reader").outbox[Object.keys(core.readState(root, "reader").outbox)[0]].status, "processed");
  running = true; const createdBusy = await route.POST(request({ operation: "wait", id: "route-busy", owner, target, condition: "task_completed", taskId: "busy-task", continuation: { ...continuation, message: "Busy owner work" } })); assert.equal(createdBusy.status, 200); const reportedBusy = await route.POST(request({ operation: "report", event: { type: "task_completed", identity: target, waitId: "route-busy", taskId: "busy-task", success: true, resultLocation: "/fixture/result" } })); assert.equal(reportedBusy.status, 200); await new Promise((resolve) => setTimeout(resolve, 80)); assert.equal(calls.length, 1); const busyOutbox = Object.values(core.readState(root, "reader").outbox).find((item) => item.waitId === "route-busy"); assert.equal(busyOutbox.status, "pending"); running = false; await waits.drainLocalOwnerOutboxes(); assert.equal(calls[1].message.content, "Busy owner work"); assert.equal(calls[1].message.customType, "pi-web:session-peer"); assert.equal(calls[1].options.triggerTurn, true); assert.equal(core.readState(root, "reader").outbox[busyOutbox.id].status, "processed");
  running = true; const paused = await route.POST(request({ operation: "wait", id: "paused-wait", owner, target, condition: "task_completed", taskId: "paused-task", continuation: { ...continuation, message: "Resume me" } })); assert.equal(paused.status, 200); const pausedReport = await route.POST(request({ operation: "report", event: { type: "task_completed", identity: target, waitId: "paused-wait", taskId: "paused-task", success: true, resultLocation: "/fixture/result" } })); assert.equal(pausedReport.status, 200); await new Promise((resolve) => setTimeout(resolve, 50)); const pauseResponse = await route.POST(request({ operation: "pause", waitId: "paused-wait" })); assert.equal(pauseResponse.status, 200); running = false; const resumeResponse = await route.POST(request({ operation: "resume", waitId: "paused-wait" })); assert.equal(resumeResponse.status, 200); await new Promise((resolve) => setTimeout(resolve, 80)); assert.equal(calls[2].message.content, "Resume me"); assert.equal(calls[2].message.customType, "pi-web:session-peer");
});

test("session-control rejects mismatched device/channel bindings without changing the ledger", { concurrency: false }, async t => {
  const root = mkdtempSync(join(tmpdir(), "session-route-binding-"));
  const old = { root: process.env.PI_WEB_SESSION_WAIT_STATE_ROOT, channel: process.env.PI_WEB_SESSION_WAIT_CHANNEL, device: process.env.PI_WEB_DEVICE_ID, config: process.env.PI_WEB_SESSION_ACTIVITY_CONFIG };
  process.env.PI_WEB_SESSION_WAIT_STATE_ROOT = root; process.env.PI_WEB_SESSION_WAIT_CHANNEL = "reader"; process.env.PI_WEB_DEVICE_ID = "dev"; process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "dev", name: "Fixture" } });
  const previous = globalThis.__piSessions; globalThis.__piSessions = new Map();
  t.after(() => { rmSync(root, { recursive: true, force: true }); globalThis.__piSessions = previous; for (const [key, value] of Object.entries({ PI_WEB_SESSION_WAIT_STATE_ROOT: old.root, PI_WEB_SESSION_WAIT_CHANNEL: old.channel, PI_WEB_DEVICE_ID: old.device, PI_WEB_SESSION_ACTIVITY_CONFIG: old.config })) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false }); const route = await jiti.import("./route.ts");
  const get = query => new Request(`http://127.0.0.1/api/session-control${query}`, { headers: { host: "127.0.0.1" } });
  const post = body => new Request("http://127.0.0.1/api/session-control", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify(body) });
  const ledger = () => { const state = core.readState(root, "reader"); return JSON.stringify({ ...state, createdAt: null, updatedAt: null }); };
  const initial = ledger();
  for (const [request, expected] of [[get("?deviceId=other"), 409], [get("?channel=other"), 409], [get("?deviceId="), 400], [get("?channel="), 400]]) {
    const response = await route.GET(request); assert.equal(response.status, expected); assert.equal(ledger(), initial);
  }
  const base = { operation: "wait", id: "binding-wait", owner: { deviceId: "dev", sessionId: "owner" }, target: { deviceId: "dev", sessionId: "target" }, condition: "task_completed", taskId: "binding-task", continuation: { target: { deviceId: "dev", sessionId: "owner" }, authorizedScope: ["resume_prior_work"], message: "Continue the owner task." } };
  for (const [body, expected] of [[{ ...base, deviceId: "other" }, 409], [{ ...base, channel: "other" }, 409], [{ ...base, deviceId: "" }, 400], [{ ...base, channel: "" }, 400]]) {
    const before = ledger(); const response = await route.POST(post(body)); assert.equal(response.status, expected); assert.equal(ledger(), before);
  }
  const created = await route.POST(post({ ...base, deviceId: "dev", channel: "reader" }));
  assert.equal(created.status, 200); const createdBody = await created.json(); assert.equal(createdBody.deviceId, "dev"); assert.equal(createdBody.channel, "reader"); assert.equal(core.readState(root, "reader").waits["binding-wait"].id, "binding-wait");
  const snapshot = await route.GET(get("?deviceId=dev&channel=reader")); assert.equal(snapshot.status, 200); const snapshotBody = await snapshot.json(); assert.equal(snapshotBody.deviceId, "dev"); assert.equal(snapshotBody.channel, "reader");
});

test("session-control API redacts private wait, terminalWait, plan, and schedule fields", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-route-redaction-"));
  const old = { root: process.env.PI_WEB_SESSION_WAIT_STATE_ROOT, channel: process.env.PI_WEB_SESSION_WAIT_CHANNEL, device: process.env.PI_WEB_DEVICE_ID, config: process.env.PI_WEB_SESSION_ACTIVITY_CONFIG };
  process.env.PI_WEB_SESSION_WAIT_STATE_ROOT = root;
  process.env.PI_WEB_SESSION_WAIT_CHANNEL = "reader";
  process.env.PI_WEB_DEVICE_ID = "dev";
  process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "dev", name: "Fixture" } });
  const previousSessions = globalThis.__piSessions;
  globalThis.__piSessions = new Map();
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    globalThis.__piSessions = previousSessions;
    for (const [key, value] of Object.entries({ PI_WEB_SESSION_WAIT_STATE_ROOT: old.root, PI_WEB_SESSION_WAIT_CHANNEL: old.channel, PI_WEB_DEVICE_ID: old.device, PI_WEB_SESSION_ACTIVITY_CONFIG: old.config })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const owner = { deviceId: "dev", sessionId: "owner" };
  const target = { deviceId: "dev", sessionId: "worker" };
  const wait = core.createWait(root, "reader", { id: "api-redacted-wait", owner, target, condition: "task_completed", continuation: { target: owner, authorizedScope: ["resume_prior_work"], message: "API_WAIT_SECRET" } });
  core.createWait(root, "reader", { id: "api-redacted-terminal", owner, target, condition: "task_completed", continuation: { target: owner, authorizedScope: ["resume_prior_work"], message: "API_TERMINAL_SECRET" } });
  core.transitionWait(root, "reader", "api-redacted-terminal", "cancel");
  core.createPlan(root, "reader", { id: "api-redacted-plan", owner, maxRounds: 1, nodes: [{ id: "node", session: target, condition: "task_completed", taskId: "api-task", continuation: { target, authorizedScope: ["resume_prior_work"], message: "API_NODE_SECRET" } }] });
  core.createSchedule(root, "reader", { id: "api-redacted-schedule", owner, target: owner, mode: "interval", intervalMs: 60_000, continuation: { target: owner, authorizedScope: ["resume_prior_work"], message: "API_SCHEDULE_SECRET" } });
  core.withTransaction(root, "reader", (state) => {
    for (const record of [state.waits[wait.id], state.terminalWaits["api-redacted-terminal"], state.plans["api-redacted-plan"], state.schedules["api-redacted-schedule"]]) {
      record.metadata = { marker: "API_METADATA_SECRET" };
      record.continuation = { message: "API_CONTINUATION_SECRET" };
      record.capability = { payload: { marker: "API_PAYLOAD_SECRET" } };
    }
    state.plans["api-redacted-plan"].nodes[0].continuation = { message: "API_NODE_SECRET" };
    state.plans["api-redacted-plan"].nodes[0].metadata = { marker: "API_NODE_METADATA_SECRET" };
    state.schedules["api-redacted-schedule"].specFingerprint = "API_SCHEDULE_SECRET";
  });
  const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
  const route = await jiti.import("./route.ts");
  const response = await route.GET(new Request("http://127.0.0.1/api/session-control?scope=all", { headers: { host: "127.0.0.1" } }));
  assert.equal(response.status, 200);
  const body = await response.json();
  const visit = (value) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    for (const [key, nested] of Object.entries(value)) {
      assert.equal(["metadata", "continuation", "capability", "specFingerprint"].includes(key), false, `private key leaked: ${key}`);
      visit(nested);
    }
  };
  visit({ waits: body.waits, terminalWaits: body.terminalWaits, plans: body.plans, schedules: body.schedules });
  assert.doesNotMatch(JSON.stringify({ waits: body.waits, terminalWaits: body.terminalWaits, plans: body.plans, schedules: body.schedules }), /API_(?:WAIT|TERMINAL|NODE|SCHEDULE|CONTINUATION|METADATA|PAYLOAD)_SECRET/);
  assert.ok(body.waits.some((candidate) => candidate.id === "api-redacted-wait"));
  assert.ok(body.terminalWaits.some((candidate) => candidate.id === "api-redacted-terminal"));
  assert.ok(body.plans.some((candidate) => candidate.id === "api-redacted-plan"));
  assert.ok(body.schedules.some((candidate) => candidate.id === "api-redacted-schedule"));
});
