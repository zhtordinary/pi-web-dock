import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import fs, { readFileSync, readdirSync, mkdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, createAgentSessionFromServices, createAgentSessionServices, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { createSealedPublicInputEnvironment } from "../test-support/sealed-public-inputs.mjs";

const environment = await createSealedPublicInputEnvironment("queue-identity");
const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { createCompactionModelExtension } = await jiti.import("./compaction-model-extension.ts");
const { writeCompactionModelSetting } = await jiti.import("./compaction-model-settings.ts");
const { reserveControlReceipt, readControlReceipt } = await jiti.import("./reader-control-receipts.ts");
test.after(() => environment.restore());

async function fixture(t, Wrapper = AgentSessionWrapper) {
  const faux = fauxProvider({ models: [{ id: "queue-test" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(environment.agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({});
  const resourceLoader = new DefaultResourceLoader({ cwd: environment.root, agentDir: environment.agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: environment.root, agentDir: environment.agentDir, modelRuntime, model: faux.getModel("queue-test"), sessionManager: SessionManager.inMemory(environment.root), settingsManager, resourceLoader });
  const wrapper = new Wrapper(session);
  // Pricing is unrelated to queue identity; no model run or network is needed.
  wrapper.estimateSystemPromptCost = async () => undefined;
  wrapper.start();
  const events = [];
  wrapper.onEvent(event => { if (event.type === "queue_update") events.push(event); });
  t.after(() => wrapper.destroy());
  return { session, wrapper, events, faux };
}
const image = data => ({ type: "image", data, mimeType: "image/png" });
const expected = state => ({ bootId: state.bootId, queueRevision: state.queueRevision });

for (const stage of ["prepareInputRuntime", "prepareMcpForInput"]) {
  test(`Recall during ${stage} prevents a deferred prompt from reaching the SDK`, { timeout: 10000 }, async t => {
    const { wrapper, faux } = await fixture(t);
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    t.after(() => release());
    const prepare = wrapper[stage].bind(wrapper);
    wrapper[stage] = async (...args) => {
      enter();
      await gate;
      return prepare(...args);
    };
    const submit = wrapper.promptWithDisplayTracking.bind(wrapper);
    let submissions = 0;
    wrapper.promptWithDisplayTracking = (...args) => {
      submissions += 1;
      return submit(...args);
    };
    faux.setResponses([fauxAssistantMessage([fauxText("unexpected delivery")])]);
    wrapper.deferPromptDuringCompaction({
      kind: "prompt", message: "withdrawn", images: [image("AAAA")], streamingBehavior: "followUp",
    });
    const snapshot = (await wrapper.send({ type: "get_state", systemPrompt: false })).queueSnapshot;
    const flush = wrapper.flushDeferredCompactionPrompts();
    try {
      await entered;
      const result = await wrapper.send({ type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(snapshot) });
      assert.equal(result.clearedQueue.followUp[0].text, "withdrawn");
      assert.equal(result.clearedQueue.followUp[0].images[0].data, "AAAA");
    } finally {
      release();
    }
    await flush;
    assert.equal(submissions, 0, "a successfully recalled prompt must never reach the SDK");
    assert.equal(wrapper.pendingPromptCount, 0);
  });
}

test("Recall cannot claim success while a deferred prompt is entering the SDK", { timeout: 10000 }, async t => {
  const { wrapper } = await fixture(t);
  let enter, accept;
  const entered = new Promise(resolve => { enter = resolve; });
  wrapper.promptWithDisplayTracking = (_message, options) => new Promise(resolve => {
    accept = () => { options.preflightResult("queued"); resolve(); };
    enter();
  });
  t.after(() => accept?.());
  wrapper.deferPromptDuringCompaction({ kind: "prompt", message: "handoff", streamingBehavior: "followUp" });
  const snapshot = (await wrapper.send({ type: "get_state", systemPrompt: false })).queueSnapshot;
  const flush = wrapper.flushDeferredCompactionPrompts();
  try {
    await entered;
    await assert.rejects(
      wrapper.send({ type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(snapshot) }),
      { code: "queue_admission_pending" },
    );
  } finally {
    accept?.();
  }
  await flush;
});

test("actual SDK producer, state and clear retain B after consuming same-text A", async t => {
  const { session, wrapper, events } = await fixture(t);
  await session.steer("same", [image("AAAA")]);
  await session.steer("same", [image("BBBB")]);
  const before = (await wrapper.send({ type: "get_state" })).queueSnapshot;
  assert.equal(before.steering.length, 2);
  assert.deepEqual(events.at(-1).queueSnapshot, before);
  assert.equal(before.steering.some(item => item.images), false);
  assert.equal(session.agent.steeringQueue.drain().length, 1);
  const after = (await wrapper.send({ type: "get_state" })).queueSnapshot;
  assert.equal(after.steering[0].itemId, before.steering[1].itemId);
  await assert.rejects(wrapper.send({ type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(before) }), /changed before recall/);
  assert.equal(session.agent.steeringQueue.messages.length, 1, "failed CAS must not clear the queue");
  const result = await wrapper.send({ type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(after) });
  assert.deepEqual(result.steering, ["same"]);
  assert.equal(result.clearedQueue.steering[0].itemId, before.steering[1].itemId);
  assert.deepEqual(result.clearedQueue.steering[0].images, [{ data: "BBBB", mimeType: "image/png" }]);
  assert.equal(result.queueSnapshot.steering.length, 0);
  assert.ok(result.queueSnapshot.queueRevision > after.queueRevision);
});

test("recalling one queue item leaves other user items untouched", async t => {
  const { session, wrapper } = await fixture(t);
  await session.steer("first", [image("AAAA")]);
  await session.steer("second", [image("BBBB")]);
  const before = (await wrapper.send({ type: "get_state", systemPrompt: false })).queueSnapshot;
  const operationId = crypto.randomUUID();
  const result = await wrapper.send({
    type: "recall_queue_item", requireQueueIdentity: true, queueItemKind: "steering", queueItemId: before.steering[0].itemId,
    queueRecallOperationId: operationId, expectedQueueIdentity: expected(before),
  });
  assert.deepEqual(result.clearedQueue.steering.map(item => item.text), ["first"]);
  assert.equal(result.clearedQueue.steering[0].images[0].data, "AAAA");
  assert.deepEqual(result.queueSnapshot.steering.map(item => item.itemId), [before.steering[1].itemId]);
  assert.equal((await wrapper.send({ type: "get_state", systemPrompt: false })).queueSnapshot.steering[0].itemId, before.steering[1].itemId);
});

test("recalling a user item does not remove a queued native peer item", async t => {
  const { session, wrapper } = await fixture(t);
  await session.steer("user item", [image("AAAA")]);
  await session.agent.followUp({ role: "custom", customType: "pi-web:session-peer", content: "peer item", display: true, details: { source: "session-control", messageId: "peer-item" } });
  const before = (await wrapper.send({ type: "get_state", systemPrompt: false })).queueSnapshot;
  const user = before.steering[0];
  const operationId = crypto.randomUUID();
  await wrapper.send({ type: "recall_queue_item", requireQueueIdentity: true, queueItemKind: "steering", queueItemId: user.itemId, queueRecallOperationId: operationId, expectedQueueIdentity: expected(before) });
  const after = (await wrapper.send({ type: "get_state", systemPrompt: false })).queueSnapshot;
  assert.equal(after.steering.length, 0);
  assert.equal(after.followUp.length, 1);
  assert.equal(after.followUp[0].text, "peer item");
});

test("all-mode Stop preserves queued receipt identities and the next SDK run consumes both", async t => {
  const { session, wrapper, faux } = await fixture(t);
  const receipts = await jiti.import("./reader-control-receipts.ts");
  session.agent.steeringMode = "all";
  const delivered = [];
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_start" && event.message?.role === "user") delivered.push(event.message);
  });
  t.after(unsubscribe);
  const recorded = [];
  for (const data of ["AAAA", "BBBB"]) {
    await session.steer("same", [image(data)]);
    const { receipt } = await receipts.reserveControlReceipt({ deviceId: "queue-test", sessionId: session.sessionId, operation: "prompt", idempotencyKey: crypto.randomUUID(), requestFingerprint: data, cwd: environment.root });
    wrapper.controlReceiptBindings.set(receipt.receiptId, { operation: "prompt", runId: null, phase: "queued", queueKind: "steering", queueMessage: "same", sdkMessage: session.agent.steeringQueue.messages.at(-1) });
    recorded.push(receipt);
  }
  const before = (await wrapper.send({ type: "get_state", systemPrompt: false })).queueSnapshot;
  await wrapper.send({ type: "stop_all" });
  const after = (await wrapper.send({ type: "get_state", systemPrompt: false })).queueSnapshot;
  assert.deepEqual(after.steering.map(item => item.itemId), before.steering.map(item => item.itemId));
  assert.deepEqual(recorded.map(receipt => wrapper.controlReceiptBindings.get(receipt.receiptId)?.phase), ["queued", "queued"]);
  const queuedObjects = [...session.agent.steeringQueue.messages];
  assert.deepEqual(queuedObjects.map(message => message.content.find(block => block.type === "image")?.data), ["AAAA", "BBBB"]);
  faux.setResponses([fauxAssistantMessage([fauxText("offline answer")])]);
  await wrapper.send({ type: "prompt", message: "start" });
  for (let attempt = 0; attempt < 500 && wrapper.isRunning(); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(wrapper.isRunning(), false, "the resumed Reader run must settle");
  assert.equal((await wrapper.send({ type: "get_state", systemPrompt: false })).queueSnapshot.steering.length, 0);
  for (const receipt of recorded) {
    for (let attempt = 0; attempt < 100 && wrapper.hasControlReceiptLifecycleBinding(receipt.receiptId); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal((await receipts.readControlReceipt({ deviceId: "queue-test", sessionId: session.sessionId, receiptId: receipt.receiptId })).outcome, "completed");
  }
  assert.ok(queuedObjects.every(message => delivered.includes(message)), "both exact queued objects reached SDK message_start");
});

test("image-only core consumption updates events even when the SDK text mirror stays stale", async t => {
  const { session, wrapper, events } = await fixture(t);
  await session.followUp("", [image("AAAA")]);
  await session.followUp("", [image("BBBB")]);
  const before = (await wrapper.send({ type: "get_state" })).queueSnapshot;
  session.agent.followUpQueue.drain();
  assert.equal(events.at(-1).queueSnapshot.followUp.length, 1);
  assert.equal(events.at(-1).queueSnapshot.followUp[0].itemId, before.followUp[1].itemId);
  const state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(state.queuedMessages.followUp, [""]);
  const result = await wrapper.send({ type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(state.queueSnapshot) });
  assert.equal(result.clearedQueue.followUp[0].text, "");
  assert.equal(result.clearedQueue.followUp[0].images[0].data, "BBBB");
});

test("compaction items and core items recall in the producer's per-kind order", async t => {
  const { session, wrapper } = await fixture(t);
  await session.steer("core", [image("AAAA")]);
  wrapper.deferPromptDuringCompaction({ message: "deferred", images: [image("BBBB")], streamingBehavior: "steer" });
  wrapper.deferPromptDuringCompaction({ message: "", images: [image("CCCC")], streamingBehavior: "followUp" });
  const state = await wrapper.send({ type: "get_state" });
  const result = await wrapper.send({ type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(state.queueSnapshot) });
  assert.deepEqual(result.clearedQueue.steering.map(item => item.text), ["core", "deferred"]);
  assert.equal(result.clearedQueue.followUp[0].images[0].data, "CCCC");
  assert.equal(wrapper.deferredCompactionPrompts.length, 0);
});

test("a committed clear with a lost response replays its original images without clearing new items", async t => {
  const { session, wrapper } = await fixture(t);
  await session.followUp("same", [image("AAAA")]);
  const state = await wrapper.send({ type: "get_state" });
  const command = { type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(state.queueSnapshot), queueRecallOperationId: crypto.randomUUID() };
  // Simulate the caller losing a successfully committed response.
  await wrapper.send(command);
  await session.followUp("same", [image("BBBB")]);
  const replay = await wrapper.send(command);
  assert.equal(replay.clearedQueue.followUp[0].images[0].data, "AAAA");
  assert.equal(session.agent.followUpQueue.messages.length, 1);
  assert.equal(session.agent.followUpQueue.messages[0].content[1].data, "BBBB");
});

test("receipt settlement failure is repaired on replay using only the original receipt IDs", async t => {
  const { session, wrapper } = await fixture(t);
  const receipts = await jiti.import("./reader-control-receipts.ts");
  const { acquireStateWriteLock } = await jiti.import("./state-file-transaction.ts");
  async function enqueue(data) {
    await session.steer("same", [image(data)]);
    const { receipt } = await receipts.reserveControlReceipt({ deviceId: "queue-test", sessionId: session.sessionId, operation: "prompt", idempotencyKey: crypto.randomUUID(), requestFingerprint: "queue-test", cwd: environment.root });
    wrapper.controlReceiptBindings.set(receipt.receiptId, { operation: "prompt", runId: null, phase: "queued", queueKind: "steering", queueMessage: "same", sdkMessage: session.agent.steeringQueue.messages.at(-1) });
    return receipt;
  }
  const original = await enqueue("AAAA");
  const state = await wrapper.send({ type: "get_state" });
  const command = { type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(state.queueSnapshot), queueRecallOperationId: crypto.randomUUID() };
  const release = acquireStateWriteLock(receipts.controlReceiptStorePath());
  try { await assert.rejects(wrapper.send(command), { code: "ELOCKED" }); } finally { release(); }
  assert.equal(session.agent.steeringQueue.messages.length, 0);
  const newer = await enqueue("BBBB");
  const replay = await wrapper.send(command);
  assert.equal(replay.clearedQueue.steering[0].images[0].data, "AAAA");
  assert.equal((await receipts.readControlReceipt({ deviceId: "queue-test", sessionId: session.sessionId, receiptId: original.receiptId })).outcome, "aborted");
  assert.equal((await receipts.readControlReceipt({ deviceId: "queue-test", sessionId: session.sessionId, receiptId: newer.receiptId })).outcome, "accepted");
  assert.equal(session.agent.steeringQueue.messages[0].content.at(-1).data, "BBBB");
  assert.equal(wrapper.hasControlReceiptLifecycleBinding(original.receiptId), false);
});

test("HTTP recall replay survives runtime eviction without starting another runtime", async t => {
  const { session, wrapper } = await fixture(t);
  await session.steer("image", [image("AAAA")]);
  const state = await wrapper.send({ type: "get_state" });
  const command = { type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(state.queueSnapshot), queueRecallOperationId: crypto.randomUUID() };
  await wrapper.send(command);
  wrapper.destroy();
  const routeJiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: true, tsconfigPaths: true });
  const route = await routeJiti.import("../app/api/agent/[id]/route.ts");
  const { getRpcSession } = await routeJiti.import("./rpc-manager.ts");
  assert.equal(getRpcSession(session.sessionId), undefined);
  const response = await route.POST(new Request("http://localhost/api/agent/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command) }), { params: Promise.resolve({ id: session.sessionId }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.clearedQueue.steering[0].images[0].data, "AAAA");
  assert.equal(getRpcSession(session.sessionId), undefined);
});

test("prepared-only recovery is explicit unknown and never clears a second time", async t => {
  const { session, wrapper } = await fixture(t);
  await session.steer("still queued", [image("AAAA")]);
  const captured = wrapper.queueIdentityTracker.snapshot([], true);
  const { prepareQueueRecall, readQueueRecallResult } = await jiti.import("./queue-recall-store.ts");
  const operationId = crypto.randomUUID();
  prepareQueueRecall(session.sessionId, operationId, expected(captured), captured);
  assert.throws(() => readQueueRecallResult(session.sessionId, operationId, expected(captured)), /durable prepared record/);
  await assert.rejects(wrapper.send({ type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(captured), queueRecallOperationId: operationId }), /durable prepared record/);
  assert.equal(session.agent.steeringQueue.messages.length, 1);
});


test("custom peer messages preserve their role and are dropped instead of becoming user input", async t => {
  const { session, wrapper } = await fixture(t);
  const { recalledQueuedDrafts, queuedNonUserCount } = await jiti.import("./queued-draft.ts");
  await session.steer("user", [image("AAAA")]);
  const peerMessage = { role: "custom", customType: "reader.peer-message", content: "trusted peer context", display: true, timestamp: Date.now() };
  session.agent.steer(peerMessage);
  const state = (await wrapper.send({ type: "get_state" })).queueSnapshot;
  assert.equal(state.steering[0].role, "user");
  assert.equal(state.steering[1].role, "custom");
  assert.equal(state.steering[1].customType, "reader.peer-message");
  assert.equal(queuedNonUserCount(state), 1);
  // Recall clears the whole queue; the peer message is never forged into the draft.
  const result = await wrapper.send({ type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(state), queueRecallOperationId: crypto.randomUUID() });
  assert.deepEqual(recalledQueuedDrafts(result.clearedQueue).map(item => item.text), ["user"]);
  assert.equal(session.agent.steeringQueue.messages.length, 0);
});

test("ack removes attachment bytes, preserves a replay tombstone and works without runtime", async t => {
  const { session, wrapper } = await fixture(t);
  await session.steer("image", [image("AAAA")]);
  const state = (await wrapper.send({ type: "get_state" })).queueSnapshot;
  const operationId = crypto.randomUUID();
  const command = { type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(state), queueRecallOperationId: operationId };
  await wrapper.send(command);
  wrapper.destroy();
  const routeJiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: true, tsconfigPaths: true });
  const route = await routeJiti.import("../app/api/agent/[id]/route.ts");
  const post = body => route.POST(new Request("http://localhost/api/agent/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: session.sessionId }) });
  const ack = { ...command, type: "ack_queue_recall" };
  assert.equal((await post(ack)).status, 200);
  assert.equal((await post(ack)).status, 200, "lost ack responses can be retried");
  const root = join(environment.agentDir, "queue-recalls");
  const record = readdirSync(root, { recursive: true }).filter(name => String(name).endsWith(".json")).map(name => JSON.parse(readFileSync(join(root, String(name)), "utf8"))).find(value => value.operationId === operationId);
  assert.equal(record.status, "acknowledged");
  assert.equal(record.result, undefined);
  assert.equal(record.clearedQueue, undefined);
  assert.equal(JSON.stringify(record).includes("AAAA"), false);
  const replay = await post(command);
  assert.equal((await replay.json()).code, "queue_recall_acknowledged");
  const { getRpcSession } = await routeJiti.import("./rpc-manager.ts");
  assert.equal(getRpcSession(session.sessionId), undefined);
});

test("a rebuilt store repairs the exact committed receipt settlement before replay", async t => {
  const { session, wrapper } = await fixture(t);
  const receipts = await jiti.import("./reader-control-receipts.ts");
  const { acquireStateWriteLock } = await jiti.import("./state-file-transaction.ts");
  await session.followUp("image", [image("AAAA")]);
  const { receipt } = await receipts.reserveControlReceipt({ deviceId: "queue-test", sessionId: session.sessionId, operation: "prompt", idempotencyKey: crypto.randomUUID(), requestFingerprint: "queue-test", cwd: environment.root });
  wrapper.controlReceiptBindings.set(receipt.receiptId, { operation: "prompt", runId: null, phase: "queued", queueKind: "followUp", queueMessage: "image", sdkMessage: session.agent.followUpQueue.messages[0] });
  const state = (await wrapper.send({ type: "get_state" })).queueSnapshot;
  const operationId = crypto.randomUUID();
  const release = acquireStateWriteLock(receipts.controlReceiptStorePath());
  try { await assert.rejects(wrapper.send({ type: "clear_queue", expectedQueueIdentity: expected(state), queueRecallOperationId: operationId }), { code: "ELOCKED" }); } finally { release(); }
  const freshJiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
  const rebuilt = await freshJiti.import("./queue-recall-store.ts");
  const replay = await rebuilt.replayQueueRecall(session.sessionId, operationId, expected(state));
  assert.equal(replay.clearedQueue.followUp[0].images[0].data, "AAAA");
  assert.equal((await receipts.readControlReceipt({ deviceId: "queue-test", sessionId: session.sessionId, receiptId: receipt.receiptId })).outcome, "aborted");
  wrapper.releaseControlReceiptBinding(receipt.receiptId);
});


test("full recall recovery storage rejects before clear and preserves every attachment", async t => {
  const previous = process.env.PI_WEB_QUEUE_RECALL_ROOT;
  const root = join(environment.root, "full-recall-store");
  mkdirSync(root);
  // Exercise the real wrapper with no available filesystem capacity, without
  // allocating a giant file or relying on corrupt reservation metadata.
  const statfs = t.mock.method(fs, "statfsSync", () => ({ bavail: 0, bsize: 4096 }));
  syncBuiltinESMExports();
  t.after(() => { statfs.mock.restore(); syncBuiltinESMExports(); });
  // Existing Jiti modules may hold a previous builtin snapshot. Import this
  // wrapper after the mock so the real store reads the exhausted filesystem.
  const isolatedJiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
  const { AgentSessionWrapper: CapacityWrapper } = await isolatedJiti.import("./rpc-manager.ts");
  const { session, wrapper } = await fixture(t, CapacityWrapper);
  process.env.PI_WEB_QUEUE_RECALL_ROOT = root;
  t.after(() => { if (previous === undefined) delete process.env.PI_WEB_QUEUE_RECALL_ROOT; else process.env.PI_WEB_QUEUE_RECALL_ROOT = previous; });
  await session.steer("image", [image("AAAA")]);
  const state = (await wrapper.send({ type: "get_state" })).queueSnapshot;
  await assert.rejects(wrapper.send({ type: "clear_queue", expectedQueueIdentity: expected(state), queueRecallOperationId: crypto.randomUUID() }), { code: "queue_recall_store_full" });
  assert.equal(session.agent.steeringQueue.messages[0].content.at(-1).data, "AAAA");
  assert.equal(readdirSync(root).filter(name => name.endsWith(".json")).length, 0);
});

test("committed recall survives replacement runtime without a queue identity adapter", async t => {
  const { session, wrapper } = await fixture(t);
  await session.steer("same", [image("AAAA")]);
  const state = (await wrapper.send({ type: "get_state" })).queueSnapshot;
  const command = { type: "clear_queue", requireQueueIdentity: true, expectedQueueIdentity: expected(state), queueRecallOperationId: crypto.randomUUID() };
  const committed = await wrapper.send(command);
  await wrapper.shutdown();

  // A genuinely new AgentSession and wrapper share only the session history.
  // The replacement's adapter is unavailable; recovery must use disk alone.
  const { session: nextSession } = await createAgentSession({
    cwd: environment.root, agentDir: environment.agentDir,
    modelRuntime: session.modelRuntime, model: session.model,
    sessionManager: session.sessionManager, settingsManager: session.settingsManager,
    resourceLoader: session.resourceLoader,
  });
  const replacement = new AgentSessionWrapper(nextSession);
  replacement.estimateSystemPromptCost = async () => undefined;
  replacement.start();
  t.after(() => replacement.shutdown());
  assert.equal(replacement.sessionId, wrapper.sessionId);
  assert.notEqual(replacement.getLiveRuntimeIdentity().bootId, state.bootId);
  replacement.queueIdentityTracker.dispose();
  replacement.queueIdentityTracker = null;
  await nextSession.steer("same", [image("BBBB")]);
  const newMessage = nextSession.agent.steeringQueue.messages[0];

  const replay = await replacement.send(command);
  assert.deepEqual(replay, committed);
  assert.equal(replay.clearedQueue.steering[0].images[0].data, "AAAA");
  assert.equal(replacement.queueIdentityTracker, null);
  assert.deepEqual(nextSession.agent.steeringQueue.messages, [newMessage]);
  assert.equal(newMessage.content.at(-1).data, "BBBB");
  await assert.rejects(replacement.send({ ...command, queueRecallOperationId: crypto.randomUUID() }), { code: "queue_identity_unavailable" }, "a new clear still requires the adapter");
});

test("malformed recall ack rejects before a persisted session can start a runtime", async t => {
  const routeJiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: true, tsconfigPaths: true });
  const route = await routeJiti.import("../app/api/agent/[id]/route.ts");
  const { cacheSessionPath, invalidateSessionPathCache, resolveSessionPath } = await routeJiti.import("./session-reader.ts");
  const { getRpcSession } = await routeJiti.import("./rpc-manager.ts");
  const manager = SessionManager.create(environment.root, join(environment.agentDir, "malformed-ack-sessions"));
  manager.appendMessage({ role: "user", content: "persisted session", timestamp: Date.now() });
  const id = manager.getSessionId();
  const path = manager.getSessionFile();
  cacheSessionPath(id, path);
  assert.equal(await resolveSessionPath(id), path, "the route must have a real reopenable session, not just a missing ID");
  assert.equal(getRpcSession(id), undefined);
  const previousLocks = globalThis.__piStartLocks;
  let startAttempts = 0;
  // Observe the actual startRpcSession admission boundary. If the guard ever
  // regresses, fail before constructing a runtime or making external calls.
  class ObservedStartLocks extends Map {
    get(key) {
      if (key === id) { startAttempts++; throw new Error("Unexpected runtime start for malformed ack"); }
      return super.get(key);
    }
  }
  globalThis.__piStartLocks = new ObservedStartLocks(previousLocks);
  t.after(() => {
    globalThis.__piStartLocks = previousLocks;
    invalidateSessionPathCache(id);
  });
  for (const queueRecallOperationId of [undefined, null, 42, {}]) {
    const response = await route.POST(new Request("http://localhost/api/agent/test", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "ack_queue_recall", queueRecallOperationId }),
    }), { params: Promise.resolve({ id }) });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.code, "invalid_queue_recall_operation");
    assert.equal(body.accepted, false);
    assert.equal(startAttempts, 0);
    assert.equal(getRpcSession(id), undefined);
  }
});

test("failed compaction retains deferred text and images without automatically flushing", async t => {
  const { wrapper, faux } = await fixture(t);
  const prompt = { kind: "prompt", message: "deferred text", images: [image("AAAA")], streamingBehavior: "followUp" };
  wrapper.deferPromptDuringCompaction(prompt);
  wrapper.compactionRequestGuard.observe({ type: "compaction_end", reason: "threshold", aborted: true });
  await wrapper.flushDeferredCompactionPrompts();
  assert.deepEqual(wrapper.deferredCompactionPrompts, [prompt]);
  assert.equal(wrapper.deferredCompactionPrompts[0].images[0].data, "AAAA");
  assert.equal(faux.state.callCount, 0);
});

test("SDK compression retries 503 before stopping the main model and allows manual recovery", { timeout: 15_000 }, async t => {
  const main = fauxProvider({ provider: "fixture-main", api: "fixture-main-api", models: [{ id: "main", contextWindow: 10_000, maxTokens: 8_192, input: ["text", "image"] }] });
  const summary = fauxProvider({ provider: "fixture-summary", api: "fixture-summary-api", models: [{ id: "summary", contextWindow: 100_000, maxTokens: 4_096 }] });
  const runtime = await ModelRuntime.create({ authPath: join(environment.agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(main.provider); runtime.registerNativeProvider(summary.provider);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 50 }, retry: { enabled: true, maxRetries: 2, baseDelayMs: 20, maxAgentDelayMs: 40 }, images: { autoResize: false } });
  await writeCompactionModelSetting({ provider: "fixture-summary", modelId: "summary" });
  const manager = SessionManager.inMemory(environment.root); const model = main.getModel("main");
  manager.appendModelChange(model.provider, model.id);
  manager.appendMessage({ role: "user", content: "earlier ".repeat(1_000), timestamp: 1 });
  manager.appendMessage({ role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: 2, content: [{ type: "text", text: "earlier" }], stopReason: "stop", usage: { input: 3_990, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 4_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  manager.appendMessage({ role: "user", content: "recent ".repeat(1_000), timestamp: 3 });
  manager.appendMessage({ role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: 4, content: [{ type: "text", text: "recent" }], stopReason: "stop", usage: { input: 9_890, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 9_900, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const services = await createAgentSessionServices({ cwd: environment.root, agentDir: environment.agentDir, modelRuntime: runtime, settingsManager,
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [createCompactionModelExtension(settingsManager)] } });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model, tools: [] });
  const wrapper = new AgentSessionWrapper(session); wrapper.estimateSystemPromptCost = async () => undefined; wrapper.start();
  const events = []; wrapper.onEvent(event => events.push(event));
  await wrapper.ensureExtensionsBound();
  t.after(async () => { await wrapper.shutdown(); await writeCompactionModelSetting(null); });
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const failure = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });
  const compactionSuccess = () => fauxAssistantMessage("## Goal\nContinue the task");
  const deliveredContexts = [];
  summary.setResponses([async () => { enter(); await gate; return failure(); }, failure(), failure(), compactionSuccess()]);
  main.setResponses([
    context => { deliveredContexts.push(context.messages); return fauxAssistantMessage("main answer"); },
    context => { deliveredContexts.push(context.messages); return fauxAssistantMessage("queued answer"); },
    context => { deliveredContexts.push(context.messages); return fauxAssistantMessage("manual answer"); },
  ]);
  const started = Date.now();
  const receiptIdentity = { deviceId: "compaction-fixture", sessionId: session.sessionId, operation: "prompt", idempotencyKey: crypto.randomUUID() };
  const reserved = await reserveControlReceipt({ ...receiptIdentity, requestFingerprint: "fixture", cwd: environment.root, bootId: wrapper.getLiveRuntimeIdentity().bootId });
  wrapper.bindControlReceipt(reserved.receipt.receiptId, "prompt");
  const initial = wrapper.send({ type: "prompt", message: "preserve this input", clientMessageId: "compaction-fixture", readerControlReceiptId: reserved.receipt.receiptId }).then(value => ({ value }), error => ({ error }));
  await entered;
  try { await wrapper.send({ type: "prompt", message: "queued text", images: [image("AAAA")], streamingBehavior: "followUp" }); }
  finally { release(); }
  while (summary.state.callCount < 3) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(main.state.callCount, 0, "the exhausted compression attempt must not request the main model");
  assert.equal(wrapper.deferredCompactionPrompts.length, 1);
  assert.equal(wrapper.deferredCompactionPrompts[0].images[0].data, "AAAA");
  const outcome = await initial; await session.waitForIdle();
  assert.equal(summary.state.callCount, 4, "Reader retries automatic compaction after SDK retries are exhausted");
  assert.ok(Date.now() - started >= 45, "the compression request uses exponential backoff");
  assert.ok(main.state.callCount >= 1, "the main model runs only after compression recovers");
  for (let i = 0; i < 200 && !JSON.stringify(deliveredContexts).includes("queued text"); i++) await new Promise(resolve => setTimeout(resolve, 10));
  await session.waitForIdle();
  const deliveredJson = JSON.stringify(deliveredContexts);
  assert.equal(deliveredJson.split("queued text").length - 1, 1, `the queued text is delivered exactly once: ${deliveredJson.slice(-2_000)}`);
  assert.ok(deliveredJson.includes("AAAA"), "the queued image is delivered with its text");
  assert.equal(wrapper.deferredCompactionPrompts.length, 0);
  assert.ok(events.some(event => event.type === "extension_ui_request" && event.method === "notify" && event.message?.includes("503 overloaded")), "the original compaction error must reach the UI");
  assert.ok(events.some(event => event.type === "extension_ui_request" && event.method === "notify" && event.message?.includes("Retry compaction")), "the UI must offer a recovery direction");
  let receipt;
  for (let i = 0; i < 100; i++) { receipt = await readControlReceipt(receiptIdentity); if (["failed", "completed"].includes(receipt?.outcome)) break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(receipt?.outcome, "completed", "the admitted prompt completes after compaction recovery");
  assert.equal(outcome.error, undefined);
  const duplicate = await wrapper.send({ type: "prompt", message: "preserve this input", clientMessageId: "compaction-fixture" });
  assert.equal(duplicate.duplicate, true, "a retry with the same client identity must not duplicate the input");
  assert.equal(main.state.callCount, deliveredContexts.length);
  summary.setResponses([compactionSuccess()]);
  await wrapper.send({ type: "compact" });
  assert.ok(manager.getBranch().some(entry => entry.type === "compaction"), "manual compaction remains available after automatic recovery");
});

test("tool-result compaction retries without another main request and Stop cancels it", { timeout: 15_000 }, async t => {
  const main = fauxProvider({ provider: "tool-main", api: "tool-main-api", models: [{ id: "main", contextWindow: 10_000, maxTokens: 8_192, input: ["text", "image"] }] });
  const summary = fauxProvider({ provider: "tool-summary", api: "tool-summary-api", models: [{ id: "summary", contextWindow: 100_000, maxTokens: 4_096 }] });
  const runtime = await ModelRuntime.create({ authPath: join(environment.agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(main.provider); runtime.registerNativeProvider(summary.provider);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 50 }, retry: { enabled: true, maxRetries: 2, baseDelayMs: 20, maxAgentDelayMs: 40 }, images: { autoResize: false } });
  await writeCompactionModelSetting({ provider: "tool-summary", modelId: "summary" });
  const manager = SessionManager.inMemory(environment.root); const model = main.getModel("main");
  manager.appendModelChange(model.provider, model.id);
  manager.appendMessage({ role: "user", content: "earlier ".repeat(1_000), timestamp: 1 });
  manager.appendMessage({ role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: 2, content: [{ type: "text", text: "earlier" }], stopReason: "stop", usage: { input: 3_990, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 4_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const services = await createAgentSessionServices({ cwd: environment.root, agentDir: environment.agentDir, modelRuntime: runtime, settingsManager,
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [createCompactionModelExtension(settingsManager)] } });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model, tools: [] });
  const wrapper = new AgentSessionWrapper(session); wrapper.estimateSystemPromptCost = async () => undefined; wrapper.start();
  const events = []; wrapper.onEvent(event => events.push(event));
  await wrapper.ensureExtensionsBound();
  t.after(async () => { await wrapper.shutdown(); await writeCompactionModelSetting(null); });
  const failure = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });
  summary.setResponses(Array.from({ length: 20 }, failure));
  main.setResponses([fauxAssistantMessage([fauxToolCall("missing-fixture-tool", {})], { stopReason: "toolUse" })]);
  const run = wrapper.send({ type: "prompt", message: "large fixture input ".repeat(2_000) }).then(value => ({ value }), error => ({ error }));
  for (let i = 0; i < 600 && main.state.callCount < 1; i++) await new Promise(resolve => setTimeout(resolve, 5));
  for (let i = 0; i < 600 && summary.state.callCount < 3; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(main.state.callCount, 1, "the first tool request is allowed");
  assert.ok(summary.state.callCount >= 3, "compression retries after the tool result");
  const toolEnd = events.findIndex(event => event.type === "tool_execution_end");
  const compactionStart = events.findIndex(event => event.type === "compaction_start");
  assert.ok(toolEnd >= 0 && compactionStart > toolEnd, "automatic compaction starts after tool execution, before the next model request");
  await wrapper.send({ type: "stop_all" });
  await run;
  await session.waitForIdle();
  const summaryCallsAfterStop = summary.state.callCount;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(summary.state.callCount, summaryCallsAfterStop, "Stop cancels the retry wait");
  assert.equal(main.state.callCount, 1, "Stop cannot be followed by another main-model request");
});

for (const delivery of ["steer", "followUp"]) {
  test(`actual SDK consumption clears ${delivery} image-only pending count despite stale SDK text mirror`, async t => {
    const { session, wrapper, faux, events } = await fixture(t);
    faux.setResponses([
      () => fauxAssistantMessage([fauxText("first fixture answer")]),
      () => fauxAssistantMessage([fauxText("queued fixture answer")]),
    ]);
    await session[delivery]("", [image("AAAA")]);
    const queued = await wrapper.send({ type: "get_state" });
    assert.equal(queued.pendingMessageCount, 1);
    await session.prompt("start");
    const settled = await wrapper.send({ type: "get_state" });
    assert.equal(session.messages.filter(message => message.role === "user").length, 2);
    assert.equal(session.pendingMessageCount, 0, "the Pi 1.6 SDK refreshes its empty-text mirror after delivery");
    assert.equal(settled.pendingMessageCount, 0);
    assert.equal(settled.queueCounts.total, 0);
    assert.deepEqual(settled.queuedMessages, { steering: [], followUp: [] });
    assert.equal(events.at(-1).queueSnapshot.steering.length + events.at(-1).queueSnapshot.followUp.length, 0);
    assert.equal(wrapper.pendingQueueCount(), 0, "compaction decisions use the same actual queue, not the mirror");
  });
}
