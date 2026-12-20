import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

let serialTail = Promise.resolve();
function serialTest(name, options, fn) {
  test(name, options, async (...args) => {
    const previous = serialTail;
    let release;
    serialTail = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await fn(...args); } finally { release(); }
  });
}

const root = mkdtempSync(join(tmpdir(), "reader-live-peer-"));
const envKeys = ["PI_CODING_AGENT_DIR", "PI_WEB_SESSION_WAIT_STATE_ROOT", "PI_WEB_SESSION_ACTIVITY_CONFIG", "PI_WEB_SESSION_ACTIVITY_FILE", "PI_WEB_SESSION_WAIT_CHANNEL"];
const require = createRequire(import.meta.url);
const core = require("../bin/session-wait-core.cjs");
const previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
const priorSessions = globalThis.__piSessions;
const remoteRoot = join(root, "remote"); mkdirSync(remoteRoot);
const child = fork(new URL("./__fixtures__/session-control-peer.mjs", import.meta.url), [], { env: { ...process.env, PI_CODING_AGENT_DIR: remoteRoot, PI_WEB_SESSION_WAIT_STATE_ROOT: join(remoteRoot, "waits"), PI_WEB_SESSION_WAIT_CHANNEL: "peer-test" }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk; });
const ready = await Promise.race([once(child, "message").then(([value]) => value), once(child, "exit").then(([code]) => { throw new Error(`Peer fixture exited ${code}: ${stderr}`); }), new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error(`Peer fixture timed out: ${stderr}`)), 30000); timer.unref(); })]);
const url = ready.url;
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_WEB_SESSION_WAIT_STATE_ROOT = join(root, "waits");
process.env.PI_WEB_SESSION_WAIT_CHANNEL = "peer-test";
const localWaitRoot = join(root, "waits");
const remoteWaitRoot = join(remoteRoot, "waits");
const localConfig = JSON.stringify({ device: { id: "local", name: "Mac mini" }, peers: [{ id: "remote", name: "Debian", url }] });
const remoteConfig = JSON.stringify({ device: { id: "remote", name: "Debian" }, peers: [{ id: "local", name: "Mac mini", url: "http://127.0.0.1:1" }] });
process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = localConfig;
process.env.PI_WEB_SESSION_WAIT_STATE_ROOT = localWaitRoot;
process.env.PI_WEB_SESSION_ACTIVITY_FILE = join(root, "activity.json");
process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = localConfig;
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: true });
const { createSessionControlExtension } = await jiti.import("./session-control.ts");
const waits = await jiti.import("./session-waits.ts");
const pairRoute = await jiti.import("../app/api/session-control/pair/route.ts");
const ownerFile = join(root, "owner.jsonl"); writeFileSync(ownerFile, "");
const messages = [];
const owner = { sessionId: "owner", sessionFile: ownerFile, cwd: root, isAlive: () => true, isRunning: () => false, inner: { sessionManager: { getSessionId: () => "owner", getSessionFile: () => ownerFile, getHeader: () => ({ id: "owner", cwd: root }) } }, async sendNativePeerMessage(message, options) { if (options.beforeSubmit && !options.beforeSubmit()) throw new Error("stale notification"); messages.push(message); } };
globalThis.__piSessions = new Map([["owner", owner]]);
const tools = new Map(); createSessionControlExtension().factory({ registerTool(value) { tools.set(value.name, value); } });
const pickTool = (action) => (["register_wait", "create_plan", "get_wait", "pause_wait", "cancel_wait", "resume_wait", "report_result"].includes(action) ? tools.get("session_waits") : tools.get("session_control"));
const run = async params => JSON.parse((await pickTool(params.action).execute("remote-call", { target: "worker", targetDeviceId: "remote", ...params }, undefined, undefined, { cwd: root, sessionManager: owner.inner.sessionManager })).content[0].text);
const runAs = async (sessionId, params) => JSON.parse((await pickTool(params.action).execute("remote-list", { target: "worker", targetDeviceId: "remote", ...params }, undefined, undefined, { cwd: root, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => join(root, `${sessionId}.jsonl`), getHeader: () => ({ id: sessionId, cwd: root }) } })).content[0].text);
const fixture = async (action, body = {}) => (await fetch(`${url}/fixture/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const pairAction = async action => {
  const response = await pairRoute.POST(new Request("http://127.0.0.1/api/session-control/pair", {
    method: "POST",
    headers: { "content-type": "application/json", host: "127.0.0.1" },
    body: JSON.stringify({ action, deviceId: "remote" }),
  }));
  assert.equal(response.status, 200);
};
async function eventually(check) { const end = Date.now() + 10000; while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)); } assert.fail("Timed out waiting for a non-empty remote result"); }
async function transitionEventually(waitId, action, actor) { const end = Date.now() + 5000; while (Date.now() < end) { try { return waits.transitionPersistentWait(waitId, action, undefined, actor); } catch (error) { if (!/state lock conflict|database is locked/.test(String(error))) throw error; await new Promise(resolve => setTimeout(resolve, 25)); } } throw new Error(`Timed out transitioning ${waitId}`); }
const continuation = { message: "检查远程问题后继续当前任务", target: { deviceId: "local", sessionId: "owner", sessionFile: ownerFile }, authorizedScope: ["resume_prior_work"] };

test.after(async () => { waits.closeRemoteUiWaits(); child.send("close"); await once(child, "exit"); globalThis.__piSessions = priorSessions; for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(root, { recursive: true, force: true }); });

serialTest("trusted peer live operations preserve full UI content and native answer receipts across HTTP", { concurrency: false }, async () => {
  await fixture("publish", { requests: [{ id: "editor", method: "editor" }, { id: "select", method: "select" }] });
  const inspected = await run({ action: "inspect" });
  assert.equal(inspected.deviceId, "remote"); assert.equal(inspected.sessionId, "worker");
  assert.ok(inspected.pendingUi.requests[0].prefill.length > 48000);
  const pending = await run({ action: "pending_ui" }); assert.deepEqual(pending.pendingUi, inspected.pendingUi);
  const params = { action: "answer_ui", requestId: "select", runtimeGeneration: "generation-1", value: "手动输入" };
  const accepted = await run(params); assert.equal(accepted.status, "accepted"); assert.equal(accepted.pendingUi.requests.at(-1).id, "manual");
  assert.equal((await run(params)).status, "replayed");
  assert.equal((await run({ ...params, value: "继续" })).code, "ui_request_conflict");
  assert.equal((await run({ ...params, runtimeGeneration: "stale" })).code, "ui_generation_mismatch");
  assert.equal((await run({ action: "answer_ui", requestId: "manual", runtimeGeneration: "generation-1", value: "自定义答案" })).status, "accepted");
  assert.equal((await fixture("state")).submissions, 2);
});

serialTest("remote list_sessions uses the same row keys and keeps same-name cross-device sessions non-self", { concurrency: false }, async () => {
  const rows = await runAs("worker", { action: "list_sessions" });
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ["id", "name", "cwd", "deviceId", "modified", "messageCount", "transient", "status", "isAlive", "isSelf"].sort());
  assert.equal(rows[0].id, "worker");
  assert.equal(rows[0].deviceId, "remote");
  assert.equal(rows[0].isSelf, false, "same session id on the remote device is not the local caller session");
});

serialTest("remote wait_for receives native events and releases its subscription", { concurrency: false }, async () => {
  const running = await fixture("run");
  assert.equal(running.running, true);
  const waiting = run({ action: "wait_for", until: "settled", timeoutMs: 3000 });
  await eventually(async () => (await fixture("state")).eventListeners > 0);
  await fixture("settle");
  const result = await waiting; assert.equal(result.timedOut, false, JSON.stringify(result)); assert.ok(result.event?.type === "agent_settled" || result.alreadySettled === true, `remote-wait-result:${JSON.stringify(result)}`);
  const timeout = await run({ action: "wait_for", until: "tool_start", timeoutMs: 100 }); assert.equal(timeout.timedOut, true);
});

serialTest("remote live endpoint rejects protocol 1 authorization failures with 403", { concurrency: false }, async () => {
  const body = { protocol: 1, channel: "peer-test", targetDeviceId: "remote", caller: { deviceId: "local", sessionId: "owner" }, params: { action: "pending_ui", target: "worker" } };
  const post = (value, headers = {}) => fetch(`${url}/api/session-control/live`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(value) });
  assert.equal((await post({ ...body, caller: { deviceId: "unknown", sessionId: "owner" } })).status, 403, "unknown peer is rejected after protocol negotiation");
  assert.equal((await post({ ...body, channel: "reader" })).status, 403, "wrong channel is rejected after protocol negotiation");
  assert.equal((await post({ ...body, targetDeviceId: "other" })).status, 403, "wrong target device is rejected after protocol negotiation");
  assert.equal((await post({ ...body, caller: { deviceId: "remote", sessionId: "owner" } })).status, 403, "self-impersonation is rejected after protocol negotiation");
  await fixture("revoke");
  try { assert.equal((await post(body)).status, 403, "revoked peer is rejected after protocol negotiation"); }
  finally { await fixture("restore"); }
  assert.equal((await post(body, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.match((await run({ action: "inspect", targetDeviceId: "unknown" })).error, /Unknown trusted Reader device/);
  assert.equal((await post({ ...body, params: { action: "abort", target: "worker" } })).status, 403);
  assert.match((await run({ action: "abort" })).error, /no local fallback/);
  assert.match((await run({ action: "wait_for", until: "invalid" })).error, /Unsupported wait_for condition/);
});

serialTest("remote popup supervision uses one canonical direct SSE wait and wakes its owner", { concurrency: false }, async () => {
  await fixture("publish", { requests: [] });
  const result = await run({ action: "register_wait", waitId: "remote-ui-1", condition: "ui_request", continuation });
  if (result.registered !== true) throw new Error(`register-result:${JSON.stringify(result)} pins=${JSON.stringify(core.listPeerPins(localWaitRoot))} outbox=${JSON.stringify(core.getStatus(localWaitRoot, "peer-test").outbox)}`); assert.equal(result.target.deviceId, "remote"); assert.equal(result.readiness.driver, "reader");
  await eventually(() => waits.readPersistentWaitStatus({ waitId: "remote-ui-1" }).waits[0].readiness.status === "ready");
  await fixture("publish", { requests: [{ id: "new-question", method: "select" }] });
  try { await eventually(() => messages.length === 1); }
  catch (error) { throw new Error(`remote-ui-notification:${error instanceof Error ? error.message : String(error)} state=${JSON.stringify(core.getStatus(localWaitRoot, "peer-test"))}`); }
  assert.match(messages[0].content, /targetDeviceId=remote/);
  await eventually(() => waits.readPersistentWaitStatus({ waitId: "remote-ui-1" }).waits.length === 0);
  const state = waits.readPersistentWaitStatus({ waitId: "remote-ui-1" }); assert.equal(state.waits.length, 0);
  await fixture("publish", { requests: [{ id: "new-question", method: "select" }] });
  await waits.drainLocalOwnerOutboxes(); assert.equal(messages.length, 1);
  waits.closeRemoteUiWaits();
});

serialTest("local peer revocation stops remote UI delivery", { concurrency: false }, async t => {
  t.after(async () => { try { await pairAction("restore"); waits.synchronizeRemoteUiWaits(); } catch {} waits.closeRemoteUiWaits(); });
  const messageCount = messages.length;
  await fixture("publish", { requests: [] });
  await run({ action: "register_wait", waitId: "remote-ui-revoked", condition: "ui_request", continuation });
  await eventually(() => waits.readPersistentWaitStatus({ waitId: "remote-ui-revoked" }).waits[0]?.readiness.status === "ready");
  await pairAction("revoke");
  assert.equal(core.isPeerRevoked(localWaitRoot, "peer-test", "remote"), true);
  waits.closeRemoteUiWaitsForPeer("remote");
  waits.synchronizeRemoteUiWaits();
  await eventually(() => waits.readPersistentWaitStatus({ waitId: "remote-ui-revoked" }).waits[0]?.readiness.reason === "peer_revoked");
  await fixture("publish", { requests: [{ id: "revoked-question", method: "select" }] });
  await waits.drainLocalOwnerOutboxes();
  assert.equal(messages.length, messageCount);
  waits.closeRemoteUiWaits();
});

serialTest("remote generation changes invalidate the old durable subscription and never wake it", { concurrency: false }, async () => {
  const messageCount = messages.length;
  await fixture("publish", { requests: [] });
  await run({ action: "register_wait", waitId: "remote-ui-2", condition: "ui_request", continuation });
  await eventually(() => waits.readPersistentWaitStatus({ waitId: "remote-ui-2" }).waits[0]?.readiness.status === "ready");
  await fixture("restart", { generation: "generation-2" });
  await eventually(() => waits.readPersistentWaitStatus({ waitId: "remote-ui-2" }).waits.length === 0);
  await fixture("publish", { requests: [{ id: "different-runtime", method: "confirm" }] });
  assert.equal(messages.length, messageCount);
  waits.closeRemoteUiWaits();
});

serialTest("paused and cancelled remote subscriptions cannot be revived by a later popup", { concurrency: false }, async () => {
  const messageCount = messages.length;
  await fixture("publish", { requests: [] });
  await run({ action: "register_wait", waitId: "remote-ui-3", condition: "ui_request", continuation });
  const actor = { deviceId: "local", sessionId: "owner" };
  await transitionEventually("remote-ui-3", "pause", actor);
  await fixture("publish", { requests: [{ id: "paused-question", method: "select" }] });
  assert.equal(waits.readPersistentWaitStatus({ waitId: "remote-ui-3" }).waits[0].status, "paused");
  await transitionEventually("remote-ui-3", "cancel", actor);
  await waits.drainLocalOwnerOutboxes(); assert.equal(messages.length, messageCount);
});
