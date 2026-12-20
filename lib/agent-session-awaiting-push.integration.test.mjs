import assert from "node:assert/strict";
import test from "node:test";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, entries = []) {
  const inner = {
    sessionId: "awaiting-push-test",
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    isIdle: true,
    sessionManager: { getCwd: () => "/tmp", getEntries: () => entries },
    agent: { state: {}, abort() {} },
    abortRetry() {},
    abortCompaction() {},
    abortBranchSummary() {},
    dispose() {},
    prompt: AgentSession.prototype.prompt,
    _tryExecuteExtensionCommand: AgentSession.prototype._tryExecuteExtensionCommand,
    abort: AgentSession.prototype.abort,
    waitForIdle: AgentSession.prototype.waitForIdle,
    extensionRunner: {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  return { wrapper, inner };
}

function pendingRequest(wrapper, request) {
  wrapper.pendingUiRequests.set(request.id, request);
  wrapper.scheduleAwaitingUserPush(request);
}

test("waiting-answer push fires once after 20 seconds and cancels when answered", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { wrapper } = setup(t);
  const previousNotifier = globalThis.__piWebPushNotifier;
  const sent = [];
  globalThis.__piWebPushNotifier = Promise.resolve({
    notifySessionAwaiting: async (identity) => { sent.push(identity); },
  });
  t.after(() => {
    if (previousNotifier === undefined) delete globalThis.__piWebPushNotifier;
    else globalThis.__piWebPushNotifier = previousNotifier;
  });

  const request = { id: "request-1", method: "input" };
  pendingRequest(wrapper, request);
  wrapper.scheduleAwaitingUserPush(request);
  t.mock.timers.tick(19_999);
  await nextTurn();
  assert.equal(sent.length, 0);

  t.mock.timers.tick(1);
  await nextTurn();
  assert.deepEqual(sent, [{ deviceId: sent[0].deviceId, sessionId: "awaiting-push-test", requestId: "request-1" }]);
  assert.equal(wrapper.awaitingPushTimers.size, 0);

  const cancelled = { id: "request-2", method: "confirm" };
  pendingRequest(wrapper, cancelled);
  wrapper.cancelAwaitingUserPush(cancelled.id);
  wrapper.pendingUiRequests.delete(cancelled.id);
  t.mock.timers.tick(20_000);
  await nextTurn();
  assert.equal(sent.length, 1);
});

test("waiting-answer push excludes timed, in-run, unblocked custom, Side, and suppressed requests", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { wrapper, inner } = setup(t);
  const cases = [
    { id: "timeout", method: "input", timeout: 10 },
    { id: "during-run", method: "input", duringRun: true },
    { id: "custom-unblocked", method: "custom", blocked: false },
  ];
  for (const request of cases) {
    pendingRequest(wrapper, request);
    assert.equal(wrapper.awaitingPushTimers.has(request.id), false, request.id);
  }

  wrapper.setSuppressCompletionNotifications(true);
  const suppressed = { id: "suppressed", method: "input" };
  pendingRequest(wrapper, suppressed);
  assert.equal(wrapper.awaitingPushTimers.has(suppressed.id), false);
  wrapper.setSuppressCompletionNotifications(false);

  inner.sessionManager.getEntries = () => [{ type: "custom", customType: "pi-web:side" }];
  const side = { id: "side", method: "input" };
  pendingRequest(wrapper, side);
  assert.equal(wrapper.awaitingPushTimers.has(side.id), false);
});
