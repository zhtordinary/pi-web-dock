import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createJiti } from "jiti";
import test from "node:test";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { decorateSessionWaitSnapshot, readAggregatedSessionWaitStatus } = await jiti.import("./session-wait-aggregate.ts");
const require = createRequire(import.meta.url);
const core = require("../bin/session-wait-core.cjs");

test("aggregated wait snapshots retain the state owner for display and controls", () => {
  const source = { deviceId: "macmini", deviceName: "Mac Mini", local: false, online: true };
  const snapshot = decorateSessionWaitSnapshot({
    waits: [{ id: "wait-1", status: "waiting" }],
    plans: [{ id: "plan-1", status: "waiting" }],
    notifications: [{ id: "notice-1", reason: "offline" }],
    worker: { health: { status: "idle" } },
  }, source);
  assert.deepEqual(snapshot.waits[0].source, source);
  assert.deepEqual(snapshot.plans[0].source, source);
  assert.deepEqual(snapshot.notifications[0].source, source);
  assert.deepEqual(snapshot.worker, { health: { status: "idle" } });
});

test("wait status projections redact private continuation metadata and capability payloads", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-wait-projection-redaction-"));
  const previous = { root: process.env.PI_WEB_SESSION_WAIT_STATE_ROOT, channel: process.env.PI_WEB_SESSION_WAIT_CHANNEL, device: process.env.PI_WEB_DEVICE_ID, config: process.env.PI_WEB_SESSION_ACTIVITY_CONFIG };
  process.env.PI_WEB_SESSION_WAIT_STATE_ROOT = root;
  process.env.PI_WEB_SESSION_WAIT_CHANNEL = "reader";
  process.env.PI_WEB_DEVICE_ID = "local";
  process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "local", name: "Local" }, peers: [{ id: "peer", name: "Peer", url: "http://peer.test" }] });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries({ PI_WEB_SESSION_WAIT_STATE_ROOT: previous.root, PI_WEB_SESSION_WAIT_CHANNEL: previous.channel, PI_WEB_DEVICE_ID: previous.device, PI_WEB_SESSION_ACTIVITY_CONFIG: previous.config })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const owner = { deviceId: "local", sessionId: "owner" };
  const target = { deviceId: "local", sessionId: "worker" };
  core.createWait(root, "reader", { id: "redacted-wait", owner, target, condition: "task_completed", continuation: { target: owner, authorizedScope: ["resume_prior_work"], message: "WAIT_SECRET" } });
  core.createPlan(root, "reader", { id: "redacted-plan", owner, maxRounds: 1, nodes: [{ id: "node", session: target, condition: "task_completed", taskId: "task", continuation: { target, authorizedScope: ["resume_prior_work"], message: "NODE_SECRET" } }] });
  core.createSchedule(root, "reader", { id: "redacted-schedule", owner, target: owner, mode: "interval", intervalMs: 60_000, continuation: { target: owner, authorizedScope: ["resume_prior_work"], message: "SCHEDULE_SECRET" } });
  core.withTransaction(root, "reader", (state) => {
    state.waits["redacted-wait"].metadata = { marker: "WAIT_METADATA_SECRET" };
    state.waits["redacted-wait"].continuation = { message: "WAIT_SECRET", metadata: { marker: "WAIT_METADATA_SECRET" } };
    state.plans["redacted-plan"].metadata = { marker: "PLAN_METADATA_SECRET" };
    state.plans["redacted-plan"].nodes[0].continuation = { message: "NODE_SECRET", target };
    state.plans["redacted-plan"].nodes[0].metadata = { marker: "NODE_METADATA_SECRET" };
    state.schedules["redacted-schedule"].metadata = { marker: "SCHEDULE_METADATA_SECRET" };
    state.schedules["redacted-schedule"].continuation = { message: "SCHEDULE_SECRET", target };
    state.schedules["redacted-schedule"].specFingerprint = "SCHEDULE_SECRET";
    const outbox = Object.values(state.outbox)[0];
    outbox.capability.payload = { marker: "CAPABILITY_PAYLOAD_SECRET" };
  });
  const waits = await jiti.import("./session-waits.ts");
  const assertSafe = (value) => {
    const visit = (item) => {
      if (Array.isArray(item)) return item.forEach(visit);
      if (!item || typeof item !== "object") return;
      for (const [key, nested] of Object.entries(item)) {
        assert.equal(["metadata", "continuation", "capability", "specFingerprint"].includes(key), false, `private key leaked: ${key}`);
        visit(nested);
      }
    };
    visit(value);
    assert.doesNotMatch(JSON.stringify(value), /(?:WAIT|NODE|PLAN|SCHEDULE|CAPABILITY)_(?:SECRET|METADATA_SECRET|PAYLOAD_SECRET)/);
  };
  const local = waits.readPersistentWaitStatus();
  assertSafe(local);
  assert.ok(local.plans.some((plan) => plan.id === "redacted-plan"));
  assert.ok(local.schedules.some((schedule) => schedule.id === "redacted-schedule"));
  const aggregate = await readAggregatedSessionWaitStatus(async () => new Response(JSON.stringify({
    deviceId: "peer",
    channel: "reader",
    waits: [{ id: "peer-wait", metadata: { marker: "PEER_METADATA_SECRET" }, continuation: { message: "PEER_SECRET" }, capability: { payload: { marker: "PEER_PAYLOAD_SECRET" } } }],
    plans: [{ id: "peer-plan", nodes: [{ id: "peer-node", continuation: { message: "PEER_NODE_SECRET" }, metadata: { marker: "PEER_NODE_METADATA_SECRET" } }], metadata: { marker: "PEER_PLAN_METADATA_SECRET" } }],
    schedules: [{ id: "peer-schedule", continuation: { message: "PEER_SCHEDULE_SECRET" }, specFingerprint: "PEER_SCHEDULE_SECRET" }],
  }), { status: 200, headers: { "content-type": "application/json" } }));
  assertSafe(aggregate);
});

test("aggregate status includes local and configured peer waits with distinct control sources", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-wait-aggregate-"));
  const previous = {
    root: process.env.PI_WEB_SESSION_WAIT_STATE_ROOT,
    channel: process.env.PI_WEB_SESSION_WAIT_CHANNEL,
    device: process.env.PI_WEB_DEVICE_ID,
    config: process.env.PI_WEB_SESSION_ACTIVITY_CONFIG,
  };
  process.env.PI_WEB_SESSION_WAIT_STATE_ROOT = root;
  process.env.PI_WEB_SESSION_WAIT_CHANNEL = "reader";
  process.env.PI_WEB_DEVICE_ID = "local";
  process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({
    device: { id: "local", name: "Local" },
    peers: [{ id: "macmini", name: "Mac Mini", url: "http://macmini.test" }],
  });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries({
      PI_WEB_SESSION_WAIT_STATE_ROOT: previous.root,
      PI_WEB_SESSION_WAIT_CHANNEL: previous.channel,
      PI_WEB_DEVICE_ID: previous.device,
      PI_WEB_SESSION_ACTIVITY_CONFIG: previous.config,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  core.createWait(root, "reader", {
    id: "local-wait",
    owner: { deviceId: "local", sessionId: "owner" },
    target: { deviceId: "local", sessionId: "target" },
    condition: "turn_settled",
  });
  const { readAggregatedSessionWaitStatus } = await jiti.import("./session-wait-aggregate.ts");
  const result = await readAggregatedSessionWaitStatus(async (url) => {
    assert.equal(String(url), "http://macmini.test/api/session-control");
    return new Response(JSON.stringify({
      deviceId: "macmini",
      channel: "reader",
      waits: [{ id: "peer-wait", status: "waiting", condition: "task_completed", owner: { deviceId: "local", sessionId: "owner" }, target: { deviceId: "macmini", sessionId: "remote-target", title: "过期名字" } }],
      sessionTitles: { "remote-target": "远程回归验证" },
      plans: [],
      notifications: [],
      worker: { health: { status: "idle" } },
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
  assert.equal(result.waits.length, 2);
  assert.equal(result.waits.find((wait) => wait.id === "peer-wait").source.deviceId, "macmini");
  assert.equal(result.waits.find((wait) => wait.id === "local-wait").source.local, true);
  const relation = result.waits.find(wait => wait.id === "peer-wait");
  assert.equal(relation.target.title, "远程回归验证");
  assert.equal(relation.target.deviceName, "Mac Mini");
  assert.equal(relation.owner.deviceName, "Local");
});

test("aggregate rejects a peer snapshot with missing or mismatched authority", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-wait-aggregate-mismatch-"));
  const previous = { root: process.env.PI_WEB_SESSION_WAIT_STATE_ROOT, channel: process.env.PI_WEB_SESSION_WAIT_CHANNEL, device: process.env.PI_WEB_DEVICE_ID, config: process.env.PI_WEB_SESSION_ACTIVITY_CONFIG };
  process.env.PI_WEB_SESSION_WAIT_STATE_ROOT = root;
  process.env.PI_WEB_SESSION_WAIT_CHANNEL = "reader";
  process.env.PI_WEB_DEVICE_ID = "local";
  process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "local", name: "Local" }, peers: [{ id: "peer", name: "Peer", url: "http://peer.test" }] });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries({ PI_WEB_SESSION_WAIT_STATE_ROOT: previous.root, PI_WEB_SESSION_WAIT_CHANNEL: previous.channel, PI_WEB_DEVICE_ID: previous.device, PI_WEB_SESSION_ACTIVITY_CONFIG: previous.config })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const { readAggregatedSessionWaitStatus } = await jiti.import("./session-wait-aggregate.ts");
  const result = await readAggregatedSessionWaitStatus(async () => new Response(JSON.stringify({ waits: [{ id: "must-not-merge" }], plans: [], channel: "reader" }), { status: 200 }));
  assert.equal(result.waits.some(wait => wait.id === "must-not-merge"), false);
  assert.equal(result.sources.find(source => source.deviceId === "peer").online, false);
  assert.match(result.sources.find(source => source.deviceId === "peer").error, /deviceId mismatch/);
});

test("aggregate rejects a peer snapshot with a channel mismatch and does not merge waits", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-wait-aggregate-channel-mismatch-"));
  const previous = { root: process.env.PI_WEB_SESSION_WAIT_STATE_ROOT, channel: process.env.PI_WEB_SESSION_WAIT_CHANNEL, device: process.env.PI_WEB_DEVICE_ID, config: process.env.PI_WEB_SESSION_ACTIVITY_CONFIG };
  process.env.PI_WEB_SESSION_WAIT_STATE_ROOT = root;
  process.env.PI_WEB_SESSION_WAIT_CHANNEL = "reader";
  process.env.PI_WEB_DEVICE_ID = "local";
  process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "local", name: "Local" }, peers: [{ id: "peer", name: "Peer", url: "http://peer.test" }] });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries({ PI_WEB_SESSION_WAIT_STATE_ROOT: previous.root, PI_WEB_SESSION_WAIT_CHANNEL: previous.channel, PI_WEB_DEVICE_ID: previous.device, PI_WEB_SESSION_ACTIVITY_CONFIG: previous.config })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const { readAggregatedSessionWaitStatus } = await jiti.import("./session-wait-aggregate.ts");
  const result = await readAggregatedSessionWaitStatus(async () => new Response(JSON.stringify({ deviceId: "peer", channel: "preview", waits: [{ id: "channel-must-not-merge" }], plans: [] }), { status: 200 }));
  assert.equal(result.waits.some(wait => wait.id === "channel-must-not-merge"), false);
  const source = result.sources.find(candidate => candidate.deviceId === "peer");
  assert.equal(source.online, false);
  assert.match(source.error, /channel mismatch/);
});

test("aggregate rejects a peer snapshot that loops back to the local device", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-wait-aggregate-loopback-"));
  const previous = { root: process.env.PI_WEB_SESSION_WAIT_STATE_ROOT, channel: process.env.PI_WEB_SESSION_WAIT_CHANNEL, device: process.env.PI_WEB_DEVICE_ID, config: process.env.PI_WEB_SESSION_ACTIVITY_CONFIG };
  process.env.PI_WEB_SESSION_WAIT_STATE_ROOT = root;
  process.env.PI_WEB_SESSION_WAIT_CHANNEL = "reader";
  process.env.PI_WEB_DEVICE_ID = "local";
  process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "local", name: "Local" }, peers: [{ id: "peer", name: "Peer", url: "http://peer.test" }] });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries({ PI_WEB_SESSION_WAIT_STATE_ROOT: previous.root, PI_WEB_SESSION_WAIT_CHANNEL: previous.channel, PI_WEB_DEVICE_ID: previous.device, PI_WEB_SESSION_ACTIVITY_CONFIG: previous.config })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const { readAggregatedSessionWaitStatus } = await jiti.import("./session-wait-aggregate.ts");
  const result = await readAggregatedSessionWaitStatus(async () => new Response(JSON.stringify({ deviceId: "local", channel: "reader", waits: [{ id: "loopback-must-not-merge" }], plans: [] }), { status: 200 }));
  assert.equal(result.waits.some(wait => wait.id === "loopback-must-not-merge"), false);
  const source = result.sources.find(candidate => candidate.deviceId === "peer");
  assert.equal(source.online, false);
  assert.match(source.error, /deviceId mismatch/);
});
