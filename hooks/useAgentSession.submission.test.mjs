import assert from "node:assert/strict";
import nodeTest from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";

const test = (name, fn) => nodeTest(name, { timeout: 5000 }, fn);
const { promptWritePosition } = await createJiti(import.meta.url, { interopDefault: true }).import("../lib/branch-navigation.ts");
const { pendingPromptMatchesDraft } = await createJiti(import.meta.url, { interopDefault: true }).import("../lib/prompt-outbox.ts");
const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const syntax = ts.createSourceFile("useAgentSession.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
function actual(name, context) {
  let callback;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(syntax) === name) callback = node.initializer.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(syntax);
  assert.ok(callback, name);
  return vm.runInNewContext(ts.transpileModule(`(${callback.getText(syntax)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
}
const ref = current => ({ current });
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function within(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("fixture operation timed out")), 3000); })]); }
  finally { clearTimeout(timer); }
}
function harness() {
  const ready = deferred(), accepted = deferred(), posting = deferred();
  const messages = [], commands = [], restored = [], actions = [], notices = [], completions = [];
  const noop = () => {};
  const streamState = { isStreaming: false };
  const context = {
    session: { id: "session" }, isNew: false, newSessionCwd: null, newSessionModel: null,
    editEntryId: null, composerDraftKey: "draft",
    historyDraftKey: (sid, peer) => ({ kind: "history", sessionId: sid, peer: peer ?? null }),
    sessionDraftKey: (sid, peer) => ({ kind: "session", sessionId: sid, peer: peer ?? null }),
    pendingHistoryEdits: new Map(), cacheKeyForSession: sid => sid, getDraft: () => null, pendingPromptMatchesDraft, setEdit: noop,
    sessionStatePendingRef: ref(false), agentRunningRef: ref(false), bashRunningRef: ref(false), activeToolIdsRef: ref(new Set()), toolEventRevisionRef: ref(0),
    isCompacting: false, streamState, streamingStore: { getState: () => streamState }, localCompactionPendingRef: ref(false),
    promptRunIdRef: ref(0), stateRunRevisionRef: ref(0), rpcPromptPendingRef: ref(false), activeOutboxRef: ref(null),
    promptDeliveriesRef: ref(new Map()), promptCompletionDeduperRef: ref({ claim: () => true }),
    onAgentEnd: () => completions.push("completed"),
    sessionHookMountedRef: ref(true), sessionIdRef: ref("session"), branchScopeRef: ref("local:session"), openingBootstrapRef: ref(null),
    syncServerUnattendedRef: ref(async () => {}),
    branchRef: ref({ state: { phase: "current", runtimeLeafId: "old-entry", viewedLeafId: "old-entry", ready: true } }),
    promptWritePosition,
    remotePeerRef: ref(null), sdkAgentActiveRef: ref(false), currentAgentRunIdRef: ref(null),
    executeBashRef: ref(async (command, excluded) => actions.push(["bash", command, excluded])),
    sessionRunningRef: ref(false), sessionSettlementGenerationRef: ref(0),
    pendingScrollToUserRef: ref(false), openingLandingPendingRef: ref(false), pendingSessionLoadRef: ref(null),
    queuedDraftProjectionRef: ref({ generation: 0 }),
    messagesRef: ref(messages), entryIdsRef: ref([]),
    onRetryContinueStartedRef: ref(noop), latestRetryErrorEntry: () => "failed-entry",
    lastAgentErrorRef: ref(false), lastAgentAbortedRef: ref(false),
    reader: { reconcileTail: noop, getState: () => ({ transcript: { loaded: true } }) }, readerRef: ref(null), crypto: { randomUUID: () => "client-message" },
    sessionViewValidationPendingRef: ref(false), ensuringNewSessionRef: ref(null), newSessionPositionsRef: ref(new Map()),
    refreshPromptRecoveriesRef: ref(noop), setPromptMissingCwd: noop,
    newSessionModelOverrideRef: ref(null), thinkingLevelOverrideRef: ref(null), fastModeOverrideRef: ref(null), autoCompactionOverrideRef: ref(null),
    sessionToolsPinnedRef: ref(false), runtimeSettingsReadGenerationRef: ref(0), setRuntimeSettingsRead: noop,
    newSessionContextSourceId: null, newSessionSubprojectId: null, newSessionWorktreeBinding: null, toolPreset: "configured",
    getToolNamesForPreset: () => undefined, applyNewSessionResponse: result => { context.sessionIdRef.current = result.sessionId; },
    promoteNewSession: async () => {}, promptIntentKey: async () => "fixture-intent",
    resolveComposerDraftKey: key => key, consumeSubmittedDraft: () => true,
    withOccurrence: message => message,
    removeMessage: (current, message) => current.filter(item => item !== message),
    appendMessage: message => messages.push(message),
    appendOptimisticPrompt: (id, message) => messages.push({ role: "user", content: message, __readerClientMessageId: id }),
    reconcileOptimisticPrompt: noop,
    removeOptimisticPrompt: id => {
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index].__readerClientMessageId === id) messages.splice(index, 1);
      }
    },
    updateMessages: update => messages.splice(0, messages.length, ...update(messages)),
    restoreSubmission: (...args) => restored.push(args),
    ensureEventsConnected: () => ready.promise,
    maintainEventsConnected: noop,
    sendAgentCommandR: async (_sid, command) => {
      commands.push(command);
      if (command.type === "prompt" || command.type === "edit_history" || command.type === "retry_continue") {
        posting.resolve();
        return (await accepted.promise) ?? { accepted: true };
      }
      return { accepted: true };
    },
    loadAgentState: async () => ({ running: true, state: { isStreaming: false, isPromptRunning: false } }),
    loadSession: async () => {}, loadTools: noop, refreshSessionCost: async () => {},
    syncQueuedDraftResponse: noop,
    scheduleEventStreamClose: noop, cancelEventStreamGrace: noop, closeEvents: noop,
    setAgentRunning: noop, setAgentPhase: noop, setPromptAnchorActive: noop, setSessionStatePending: noop,
    setIsCompacting: noop, setActiveToolResults: noop, setRetryInfo: noop,
    onSessionReady: noop, setContextUsage: noop,
    dispatch: action => actions.push(action.type), addNotice: notice => notices.push(notice),
    isSessionMissingError: error => error?.code === "session_missing",
    isSubprojectAssignmentError: () => false,
    assertPromptAccepted: result => { if (result?.accepted === false) throw Object.assign(new Error("prompt rejected"), { accepted: false }); },
    isPromptRejectedError: error => error?.accepted === false,
    isBranchPositionError: () => false,
    console: { error: noop }, Map, AbortController, window: { setTimeout, clearTimeout }, apiPath: path => path,
    fetch: async () => ({ ok: true, json: async () => ({ running: true, state: { isPromptRunning: false, isStreaming: false } }) }),
    t: key => key,
  };
  let savedPrompt;
  context.reservePendingPrompt = async prompt => { savedPrompt = prompt; return prompt; };
  context.updatePendingPrompt = async (_id, update) => { savedPrompt = update(savedPrompt); return true; };
  context.removePendingPrompt = async () => { savedPrompt = null; };
  context.removeRejectedPendingPrompt = async () => {
    if (savedPrompt?.phase !== "rejected") return false;
    savedPrompt = null;
    return true;
  };
  context.submitSavedPrompt = async (_id, options) => {
    let sid = savedPrompt.sessionId;
    if (!sid) {
      sid = options.resolveExisting ? (await options.resolveExisting())?.sessionId : await context.startNewSession();
      if (!sid) return { status: "pending", reason: "creation" };
      options.onSession?.({ sessionId: sid, branchPosition: context.newSessionPositionsRef.current.get(sid) ?? { leafId: null, pending: false } });
    }
    if (options.isCancelled?.()) return { status: "rejected", reason: "stopped" };
    options.onDispatch?.();
    try {
      const command = { ...savedPrompt.command, expectedLeafId: savedPrompt.expectedLeafId ?? null };
      const admission = context.session === null && context.sendAgentCommand
        ? await context.sendAgentCommand(sid, command, savedPrompt.peer)
        : await context.sendAgentCommandR(sid, command);
      return admission?.accepted === false ? { status: "rejected", reason: "prompt rejected" } : { status: "confirmed", sessionId: sid };
    } catch (error) {
      return context.isPromptRejectedError(error)
        ? { status: "rejected", sessionId: sid, reason: error.message }
        : { status: "pending", sessionId: sid, reason: "transport" };
    }
  };
  for (const name of ["settleUiStage", "markPromptAdmitted", "confirmPromptDelivery", "notifyPromptStage", "finishPromptWithoutStream", "waitForPromptSettlement", "restoreLoadedRunState", "reconcileAgentState"]) {
    context[name] = actual(name, context);
  }
  return { context, ready, accepted, posting, messages, commands, restored, actions, notices, completions, get saved() { return savedPrompt; } };
}

test("a cold prompt uses the loaded current-history leaf, but never a preview or different scope", async () => {
  const h = harness(), c = h.context, requests = [];
  const snapshot = {
    requestedScope: { sessionId: "session", peer: null },
    physicalScope: { sessionId: "session", leafId: "persisted-leaf", revision: "rev" },
    transcript: { loaded: true, after: null },
  };
  Object.assign(c, {
    branchScope: "local:session", isNewSession: false,
    branchRef: ref({ state: { phase: "current", runtimeLeafId: null, ready: false } }),
    sessionViewValidationPendingRef: ref(true), readerRef: ref({ getState: () => snapshot }),
    canWriteBranch: position => position.ready && position.phase === "current",
    AgentCommandError: class extends Error {},
    sendAgentCommand: async (sid, command, peer) => { requests.push({ sid, command, peer }); return { accepted: true }; },
  });
  const send = actual("sendAgentCommandR", c);
  await send("session", { type: "prompt", message: "hello" });
  assert.equal(requests[0].command.expectedLeafId, "persisted-leaf");
  c.branchRef.current.state = { phase: "current", runtimeLeafId: "confirmed-leaf", viewedLeafId: "confirmed-leaf", ready: true };
  c.sessionViewValidationPendingRef.current = false;
  await send("session", { type: "prompt", message: "next" });
  assert.equal(requests[1].command.expectedLeafId, "confirmed-leaf");
  c.branchRef.current.state.phase = "preview";
  await assert.rejects(send("session", { type: "prompt", message: "no" }));
  c.branchRef.current.state.phase = "current";
  c.sessionViewValidationPendingRef.current = true;
  snapshot.requestedScope.peer = "other-peer";
  await assert.rejects(send("session", { type: "prompt", message: "no" }));
  assert.equal(requests.length, 2);
});

test("only confirmed slash prompts schedule settlement polling", async () => {
  for (const [message, expected] of [["/compact", 1], ["ordinary text", 0]]) {
    const h = harness(), calls = [];
    h.context.waitForPromptSettlement = (...args) => calls.push(args);
    const sending = actual("handleSend", h.context)(message);
    await within(h.posting.promise, "prompt dispatch");
    h.accepted.resolve();
    assert.equal((await sending).status, "confirmed");
    assert.equal(calls.length, expected);
    if (expected) assert.equal(calls[0][0], "session");
  }
});

test("confirmed submissions remove their durable outbox record", async () => {
  const h = harness();
  const sending = actual("handleSend", h.context)("confirmed input");
  await within(h.posting.promise, "prompt dispatch");
  h.accepted.resolve();
  assert.equal((await sending).status, "confirmed");
  assert.equal(h.saved, null);
});

test("a handled extension command removes its optimistic placeholder", async () => {
  const h = harness();
  h.context.submitSavedPrompt = async () => ({ status: "confirmed", sessionId: "session", handled: true });
  const result = await actual("handleSend", h.context)("/recap");
  assert.equal(result.status, "confirmed");
  assert.equal(h.messages.length, 0);
  assert.equal(h.saved, null);
});

test("an admitted submission remains recoverable when its draft cannot be safely consumed", async () => {
  const h = harness(), c = h.context;
  c.consumeSubmittedDraft = () => false;
  c.submitSavedPrompt = async () => {
    await c.updatePendingPrompt("client-message", entry => ({ ...entry, phase: "admitted" }));
    return { status: "confirmed", sessionId: "session" };
  };
  const result = await actual("handleSend", c)("input", undefined, undefined, { value: "input", images: [], intentId: "owner" });
  assert.equal(result.status, "confirmed");
  assert.equal(h.saved?.phase, "admitted");
});

test("the composer is released only after the outbox is durable", async () => {
  const h = harness(), c = h.context, saved = deferred(), entered = deferred(), order = [];
  const reserve = c.reservePendingPrompt;
  c.reservePendingPrompt = async prompt => { order.push("reserve"); entered.resolve(); await saved.promise; return reserve(prompt); };
  const sending = actual("handleSend", c)("input", undefined, undefined, { value: "input", images: [], intentId: "owner" }, () => { order.push("release"); return true; });
  await within(entered.promise);
  assert.deepEqual(order, ["reserve"]);
  assert.equal(h.commands.length, 0);
  saved.resolve();
  await within(h.posting.promise);
  assert.deepEqual(order, ["reserve", "release"]);
  h.accepted.resolve();
  assert.equal((await sending).status, "confirmed");
});

test("a conflicting draft prevents dispatch after outbox reservation", async () => {
  const h = harness();
  const result = await actual("handleSend", h.context)("input", undefined, undefined, { value: "input", images: [], intentId: "owner" }, () => "conflict");
  assert.equal(result.status, "rejected");
  assert.equal(h.commands.length, 0);
  assert.equal(h.saved, null);
});

test("a draft storage failure keeps the saved outbox for recovery", async () => {
  const h = harness();
  const result = await actual("handleSend", h.context)("input", undefined, undefined, { value: "input", images: [], intentId: "owner" }, () => "unavailable");
  assert.equal(result.status, "rejected");
  assert.equal(h.commands.length, 0);
  assert.equal(h.saved.phase, "saved");
  assert.equal(h.saved.error, "chat.draftPersistenceUnavailable");
});

test("a storage failure never dispatches a prompt or removes the draft", async () => {
  const h = harness(), c = h.context;
  c.reservePendingPrompt = async () => { throw new Error("fixture quota exceeded"); };
  const result = await actual("handleSend", c)("input", [{ data: "AAAA", mimeType: "image/png" }]);
  assert.equal(result.status, "rejected");
  assert.equal(h.commands.length, 0);
  assert.equal(h.restored.length, 1);
  assert.equal(h.notices.length, 1);
});

test("a newer or empty draft cannot recover an older new-session submission", () => {
  const currentKey = "new:/fixture";
  assert.equal(
    pendingPromptMatchesDraft(
      { draftKey: currentKey, draftIntentId: "submitted-intent" },
      currentKey,
      { value: "new input", images: [], intentId: "new-intent" },
    ),
    false,
  );
  assert.equal(
    pendingPromptMatchesDraft(
      { draftKey: currentKey, draftIntentId: "submitted-intent" },
      currentKey,
      null,
    ),
    false,
  );
  assert.equal(
    pendingPromptMatchesDraft(
      { draftKey: currentKey, draftIntentId: "submitted-intent" },
      currentKey,
      null,
      { allowEmptyCurrentDraft: true },
    ),
    true,
  );
  assert.equal(
    pendingPromptMatchesDraft(
      { draftKey: currentKey },
      currentKey,
      { value: "new input", images: [], intentId: "new-intent" },
    ),
    false,
  );
  assert.equal(
    pendingPromptMatchesDraft(
      { draftKey: currentKey },
      currentKey,
      null,
      { allowEmptyCurrentDraft: true },
    ),
    true,
  );
  assert.equal(
    pendingPromptMatchesDraft(
      { draftKey: currentKey, draftIntentId: "submitted-intent" },
      currentKey,
      { value: "submitted input", images: [], intentId: "submitted-intent" },
    ),
    true,
  );
  assert.equal(
    pendingPromptMatchesDraft(
      { draftKey: "new:/other", draftIntentId: "submitted-intent" },
      currentKey,
      { value: "new input", images: [], intentId: "submitted-intent" },
    ),
    false,
  );
});

test("a stable-key admitted submission cannot auto-recover into a new composer", async () => {
  for (const currentDraft of [null, { value: "new input", images: [], intentId: "new-intent" }]) {
    const h = harness(), c = h.context;
    let submitCalls = 0;
    const record = {
      id: "old-submission", peer: null, sessionId: "old-session", expectedLeafId: null,
      draftKey: "new:/fixture", draft: { value: "old input", intentId: "old-intent" },
      command: { type: "prompt", message: "old input" }, phase: "admitted",
    };
    Object.assign(c, {
      isNew: true, session: null, newSessionCwd: "/fixture", newSessionDraftKey: "new:/fixture",
      composerDraftKey: "new:/fixture", sessionIdRef: ref(null), remotePeerRef: ref(null), branchScopeRef: ref("local:new"),
      recoveringPromptsRef: ref(new Set()), getDraft: () => currentDraft, readPendingPrompt: async () => record,
      pendingPromptDraft: () => ({ value: "old input", images: [], intentId: "old-intent" }),
      submitSavedPrompt: async () => { submitCalls += 1; return { status: "confirmed", sessionId: "old-session" }; },
      setPromptRecoveryError: () => {}, opts: { chatInputRef: ref(null) },
    });
    await actual("recoverSavedPrompt", c)(record.id);
    assert.equal(submitCalls, 0, currentDraft ? "new intent" : "empty composer");
    assert.equal(c.sessionIdRef.current, null, currentDraft ? "new intent" : "empty composer");
  }
});

test("checking an unowned submission preserves a nonempty new composer", async () => {
  const h = harness(), c = h.context, warnings = [];
  let submitCalls = 0;
  Object.assign(c, {
    isNew: true, session: null, newSessionCwd: "/fixture", newSessionDraftKey: "new:/fixture",
    composerDraftKey: "new:/fixture", sessionIdRef: ref(null), branchScopeRef: ref("local:new"),
    recoveringPromptsRef: ref(new Set()),
    getDraft: () => ({ value: "new input", images: [], intentId: "new" }),
    readPendingPrompt: async () => ({ id: "old", peer: null, draftKey: "new:/fixture", draft: { value: "old", intentId: "old" }, command: { message: "old" }, phase: "unknown" }),
    setPromptRecoveryError: message => warnings.push(message),
    submitSavedPrompt: async () => { submitCalls += 1; },
  });
  await actual("recoverSavedPrompt", c)("old", false, true);
  assert.equal(submitCalls, 0);
  assert.deepEqual(warnings, ["chat.promptCheckNeedsSpace"]);
  assert.equal(c.sessionIdRef.current, null);
});

test("explicit recovery may open an unowned saved submission in an empty composer", async () => {
  const h = harness(), c = h.context;
  let submitCalls = 0;
  const record = {
    id: "old-submission", peer: null, sessionId: "old-session", expectedLeafId: null,
    draftKey: "new:/fixture", draft: { value: "old input", intentId: "old-intent" },
    command: { type: "prompt", message: "old input" }, phase: "admitted",
  };
  Object.assign(c, {
    isNew: true, session: null, newSessionCwd: "/fixture", newSessionDraftKey: "new:/fixture",
    composerDraftKey: "new:/fixture", sessionIdRef: ref(null), remotePeerRef: ref(null), branchScopeRef: ref("local:new"),
    getDraft: () => null, readPendingPrompt: async () => record,
    recoveringPromptsRef: ref(new Set()),
    pendingPromptDraft: () => ({ value: "old input", images: [], intentId: "old-intent" }),
    submitSavedPrompt: async () => { submitCalls += 1; return { status: "confirmed", sessionId: "old-session" }; },
    promoteNewSession: async () => true, setPromptRecoveryError: () => {}, opts: { chatInputRef: ref(null) },
  });
  await actual("recoverSavedPrompt", c)(record.id, true, true);
  assert.equal(submitCalls, 1);
});

test("durably restored rejected sends leave no recovery record", async () => {
  const h = harness(), c = h.context;
  c.submitSavedPrompt = async () => {
    await c.updatePendingPrompt("client-message", entry => ({ ...entry, phase: "rejected", error: "denied" }));
    return { status: "rejected", reason: "denied" };
  };
  const result = await actual("handleSend", c)("rejected input");
  assert.equal(result.status, "rejected");
  assert.equal(h.saved, null, "a draft restored into the composer no longer needs an outbox banner");
});

test("rejected submissions restore the original quote draft, not its formatted prompt", async () => {
  for (const failure of ["busy", "storage", "rejected"]) {
    const h = harness(), c = h.context;
    const quote = { id: "quote-1", text: "quoted text", reply: "comment" };
    const images = [{ data: "AAAA", mimeType: "image/png", previewUrl: "fixture" }];
    const draft = { value: "question", images: [{ data: "AAAA", mimeType: "image/png" }], quotes: [quote], intentId: "intent" };
    if (failure === "busy") c.agentRunningRef.current = true;
    if (failure === "storage") c.reservePendingPrompt = async () => { throw new Error("storage unavailable"); };
    if (failure === "rejected") c.submitSavedPrompt = async () => {
      await c.updatePendingPrompt("client-message", entry => ({ ...entry, phase: "rejected", error: "denied" }));
      return { status: "rejected", reason: "denied" };
    };
    const result = await actual("handleSend", c)("> quoted text\n\nquestion", images, undefined, draft);
    assert.ok(["rejected", "early-return"].includes(result.status), failure);
    assert.equal(h.restored.length, 1, failure);
    assert.equal(h.restored[0][0], "question");
    assert.equal(h.restored[0][1], images);
    assert.equal(h.restored[0][2], "draft");
    assert.equal(h.restored[0][3], draft.quotes);
    if (failure === "rejected") assert.equal(h.saved, null, "a durably restored rejection is no longer a recovery record");
  }
});

test("an unknown submission keeps its saved identity without restoring or replaying it", async () => {
  const h = harness();
  h.context.submitSavedPrompt = async () => ({ status: "pending", reason: "transport" });
  const draft = { value: "question", images: [], quotes: [{ id: "q", text: "quote" }], intentId: "intent" };
  const result = await actual("handleSend", h.context)("> quote\n\nquestion", undefined, undefined, draft);
  assert.equal(result.status, "unknown");
  assert.equal(h.restored.length, 0);
  assert.equal(h.saved.phase, "saved");
  assert.equal(h.saved.draft.quotes, draft.quotes);
  assert.equal(h.commands.length, 0);
});

test("idle connected, restore and reconciliation cannot settle an unaccepted local submission", async () => {
  const h = harness(), c = h.context;
  const send = actual("handleSend", c);
  const pending = send("first input");
  const owner = c.rpcPromptPendingRef.current;
  assert.equal(owner.runId, 1);
  const event = actual("handleAgentEvent", c);
  event({ type: "connected", runtimeAvailable: false, isStreaming: false, isPromptRunning: false });
  await Promise.resolve();
  c.restoreLoadedRunState("session", { running: false });
  await c.reconcileAgentState("session");
  assert.equal(c.rpcPromptPendingRef.current, owner);
  assert.equal(c.agentRunningRef.current, true);
  assert.deepEqual(h.actions, ["start"]);
  assert.equal(h.completions.length, 0);
  await send("second input");
  assert.deepEqual(h.restored[0], ["second input", undefined, "draft"]);
  assert.equal(h.messages.length, 1, "the submitted prompt is visible while admission is pending");
  assert.equal(h.messages[0].content, "first input");
  await h.posting.promise;
  assert.equal(h.commands.length, 1);
  assert.equal(owner.requestStarted, true);
  await c.reconcileAgentState("session");
  assert.equal(c.rpcPromptPendingRef.current, owner, "in-flight POST still owns settlement");
  h.accepted.resolve(); await pending;
  assert.equal(c.rpcPromptPendingRef.current, true, "accepted POST hands settlement back to runtime observations");
  await c.reconcileAgentState("session");
  assert.equal(c.agentRunningRef.current, false);
  assert.equal(h.completions.length, 1);
});

for (const peer of [undefined, null, "debian"]) {
  test(`retry dispatches once for peer ${String(peer)}`, async () => {
    const h = harness(), c = h.context, started = [];
    c.remotePeerRef.current = peer;
    c.onRetryContinueStartedRef.current = event => started.push([event.sessionId, event.peer, event.entryId]);
    const pending = actual("handleRetryContinue", c)();
    h.ready.resolve(); h.accepted.resolve(); await pending;
    assert.deepEqual(h.commands.map(command => command.type), ["retry_continue"]);
    assert.deepEqual(started, [["session", peer ?? null, "failed-entry"]]);
    assert.equal(c.rpcPromptPendingRef.current, true);
  });
}

test("local retry releases its pending UI if initialization fails", async () => {
  const h = harness(), c = h.context;
  c.remotePeerRef.current = undefined;
  c.ensureEventsConnected = async () => { throw new Error("connection failed"); };
  await actual("handleRetryContinue", c)();
  assert.deepEqual(h.commands, []);
  assert.equal(c.rpcPromptPendingRef.current, false);
  assert.equal(c.agentRunningRef.current, false);
  assert.deepEqual(h.actions, ["start", "end"]);
});

for (const retry of [false, true]) {
  test(`${retry ? "retry" : "send"} cannot dispatch after Stop releases a pending initialization`, async () => {
    const h = harness(), c = h.context;
    const pending = retry ? actual("handleRetryContinue", c)() : actual("handleSend", c)("unsent input");
    if (!retry) await h.posting.promise;
    await actual("handleAbort", c)();
    h.ready.resolve(); h.accepted.resolve({ accepted: false }); await pending;
    assert.deepEqual(h.commands.map(command => command.type), retry ? [] : ["prompt", "abort"]);
    assert.equal(c.rpcPromptPendingRef.current, false);
    assert.equal(c.agentRunningRef.current, false);
    assert.equal(h.completions.length, 0);
    if (!retry) {
      assert.equal(h.messages.length, 0);
      assert.deepEqual(h.restored, [["unsent input", undefined, "draft"]]);
    }
  });
  test(`${retry ? "retry" : "send"} cannot dispatch after its peer or session scope changes`, async () => {
    const h = harness(), c = h.context;
    const pending = retry ? actual("handleRetryContinue", c)() : actual("handleSend", c)("old scope input");
    if (!retry) await h.posting.promise;
    c.remotePeerRef.current = "different-peer";
    c.branchScopeRef.current = "different-peer:session";
    h.ready.resolve(); h.accepted.resolve(); await pending;
    assert.equal(h.commands.length, retry ? 0 : 1, "switching the observer must not cancel a dispatched prompt");
    assert.equal(h.completions.length, 0);
  });
}

test("Stop during outbox reservation does not re-add a restored optimistic message", async () => {
  const h = harness(), c = h.context, reserveStarted = deferred(), releaseReserve = deferred();
  c.reservePendingPrompt = async prompt => {
    reserveStarted.resolve();
    await releaseReserve.promise;
    return prompt;
  };
  const pending = actual("handleSend", c)("cancelled input");
  await reserveStarted.promise;
  await actual("handleAbort", c)();
  releaseReserve.resolve();
  await pending;
  assert.equal(h.messages.length, 0);
  assert.deepEqual(h.restored, [["cancelled input", undefined, "draft"]]);
});

test("a new session sends to its original device after its view changes during creation", async () => {
  const h = harness(), c = h.context, created = deferred(), requests = [];
  Object.assign(c, {
    session: null, isNew: true, newSessionCwd: "/fixture", newSessionModel: null,
    sessionIdRef: ref(null), branchScopeRef: ref("local:new"),
    ensuringNewSessionRef: ref(null), newSessionPositionsRef: ref(new Map()),
    startNewSession: () => created.promise,
    sendAgentCommand: async (sid, command, peer) => { requests.push({ sid, command, peer }); return { accepted: true }; },
  });
  const pending = actual("handleSend", c)("new input");
  c.remotePeerRef.current = "other-peer";
  c.branchScopeRef.current = "other-peer:other-session";
  c.newSessionPositionsRef.current.set("new-session", { leafId: null, pending: false });
  created.resolve("new-session");
  const result = await pending;
  assert.equal(result.status, "confirmed");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].sid, "new-session");
  assert.equal(requests[0].peer, null);
  assert.equal(requests[0].command.type, "prompt");
  assert.equal(requests[0].command.expectedLeafId, null);
});

test("a detached new session keeps its original device and subproject assignment", async () => {
  const h = harness(), c = h.context, requests = [], published = [];
  Object.assign(c, {
    isNew: true, newSessionCwd: "/fixture", newSessionDraftKey: "draft", newSessionSubprojectId: "subproject",
    newSessionContextSourceId: null, newSessionLifecycleGenerationRef: ref(1), newSessionPromotedRef: ref(false),
    sessionIdRef: ref("other-session"), remotePeerRef: ref("other-peer"), remotePeer: undefined,
    opts: {}, onSessionCreated: (...args) => published.push(args),
    apiPathForPeer: (peer, path) => `${peer ?? "local"}:${path}`,
    fetch: async (url, options) => { requests.push([url, JSON.parse(options.body)]); return { ok: true }; },
  });
  await actual("promoteNewSession", c)(1, "input", { sessionId: "original-session", peer: null });
  assert.deepEqual(requests, [["local:sessions/original-session/subproject", { subprojectId: "subproject" }]]);
  assert.deepEqual(published, []);
});

test("new-session promotion publishes a session and rekeys its draft", async () => {
  const h = harness(), c = h.context, published = [], rekeyed = [];
  Object.assign(c, {
    isNew: true,
    newSessionCwd: "/fixture",
    newSessionDraftKey: "draft",
    newSessionLifecycleGenerationRef: ref(1),
    newSessionPromotedRef: ref(false),
    sessionIdRef: ref("session"),
    remotePeerRef: ref(null),
    remotePeer: undefined,
    getDraft: () => ({ value: "new input", images: [], intentId: "new-intent" }),
    opts: { chatInputRef: ref({ rekeyDraft: (...args) => rekeyed.push(args) }) },
    draftKeyAliasesRef: ref(new Map()),
    onSessionCreated: (...args) => published.push(args),
  });
  assert.equal(await actual("promoteNewSession", c)(1, "submitted", {
    sessionId: "session",
    peer: null,
    draftKey: "draft",
    draftIntentId: "new-intent",
  }), true);
  assert.deepEqual(rekeyed, [["draft", { kind: "session", sessionId: "session", peer: null }]]);
  assert.equal(published.length, 1);
});

test("new-session promotion rejects a newer draft intent", async () => {
  const h = harness(), c = h.context, published = [], rekeyed = [];
  Object.assign(c, {
    isNew: true,
    newSessionCwd: "/fixture",
    newSessionDraftKey: "draft",
    newSessionLifecycleGenerationRef: ref(1),
    newSessionPromotedRef: ref(false),
    sessionIdRef: ref("session"),
    remotePeerRef: ref(null),
    remotePeer: undefined,
    getDraft: () => ({ value: "new input", images: [], intentId: "new-intent" }),
    opts: { chatInputRef: ref({ rekeyDraft: (...args) => rekeyed.push(args) }) },
    draftKeyAliasesRef: ref(new Map()),
    onSessionCreated: (...args) => published.push(args),
  });
  assert.equal(await actual("promoteNewSession", c)(1, "submitted", {
    sessionId: "session",
    peer: null,
    draftKey: "draft",
    draftIntentId: "submitted-intent",
  }), false);
  assert.deepEqual(rekeyed, []);
  assert.deepEqual(published, []);
});

test("late promotion completion does not publish into a new draft generation", async () => {
  const h = harness(), c = h.context, pending = deferred(), requested = deferred(), published = [], rekeyed = [];
  Object.assign(c, {
    isNew: true, newSessionCwd: "/fixture", newSessionDraftKey: "draft", newSessionSubprojectId: "subproject",
    newSessionContextSourceId: null, newSessionLifecycleGenerationRef: ref(1), newSessionPromotedRef: ref(false),
    draftKeyAliasesRef: ref(new Map()), sessionIdRef: ref("original-session"), remotePeerRef: ref(null), remotePeer: undefined,
    opts: { chatInputRef: ref({ rekeyDraft: (...args) => rekeyed.push(args) }) }, onSessionCreated: (...args) => published.push(args),
    apiPathForPeer: (peer, path) => `${peer ?? "local"}:${path}`,
    fetch: async () => { requested.resolve(); return pending.promise; },
  });
  const promotion = actual("promoteNewSession", c)(1, "input", { sessionId: "original-session", peer: null });
  await requested.promise;
  c.newSessionLifecycleGenerationRef.current += 1;
  c.sessionIdRef.current = "other-session";
  pending.resolve({ ok: true });
  assert.equal(await promotion, true);
  assert.equal(rekeyed.length, 0);
  assert.deepEqual(published, []);
});

test("Stop while a new session is being created prevents its prompt", async () => {
  const h = harness(), c = h.context, created = deferred(), requests = [];
  Object.assign(c, {
    session: null, isNew: true, newSessionCwd: "/fixture", newSessionModel: null,
    sessionIdRef: ref(null), branchScopeRef: ref("local:new"),
    ensuringNewSessionRef: ref(null), newSessionPositionsRef: ref(new Map()),
    startNewSession: () => created.promise,
    sendAgentCommand: async (...args) => { requests.push(args); return { accepted: true }; },
  });
  const pending = actual("handleSend", c)("cancelled input");
  await actual("handleAbort", c)();
  c.newSessionPositionsRef.current.set("new-session", { leafId: null, pending: false });
  created.resolve("new-session");
  await pending;
  assert.equal(requests.length, 0);
  assert.deepEqual(h.restored, [["cancelled input", undefined, "draft"]]);
});

test("initialization opens read-only observation before waiting for runtime readiness", async () => {
  const h = harness(), c = h.context, calls = [];
  Object.assign(c, { branchScope: "local:session", isNewSession: false, branchRef: ref({ state: {} }),
    sessionViewValidationPendingRef: ref(true), canWriteBranch: () => false,
    eventConnectionRef: ref({ maintain: sid => calls.push(["observe", sid]) }),
    sendAgentCommand: async (_sid, command) => { calls.push(["command", command.type]); await h.ready.promise; },
  });
  const pending = actual("sendAgentCommandR", c)("session", { type: "initialize_runtime" });
  assert.deepEqual(calls, [["observe", "session"], ["command", "initialize_runtime"]]);
  h.ready.resolve(); await pending;
});

test("a delivered mobile prompt can settle after its terminal event is missed", async () => {
  const h = harness(), c = h.context;
  const images = [{ data: "image-data", mimeType: "image/png" }];
  const pending = actual("handleSend", c)("input with image", images);
  await within(h.posting.promise);
  const owner = c.rpcPromptPendingRef.current;
  const revision = c.stateRunRevisionRef.current;
  Object.assign(c, {
    transcriptMutationRevisionRef: ref(0), pendingPeerMessageIdsRef: ref(new Set()),
    isSessionPeerAgentMessage: () => false, normalizeToolCalls: message => message,
    canWriteBranch: () => false, invalidateSessionDetailsForSession() {}, appendMessage() {},
  });
  c.reader.followPersistedTail = () => false;
  c.reader.recordUnseenEntry = () => {};
  actual("handleAgentEvent", c)({ type: "message_end", clientMessageId: "client-message", entryId: "user-entry", message: { role: "user", content: "input with image" } });
  assert.equal(c.rpcPromptPendingRef.current, true, "the persisted message confirms admission even while the response is pending");
  assert.equal(c.stateRunRevisionRef.current, revision + 1, "older idle reads cannot settle the admitted run");
  assert.equal(owner.requestStarted, true);

  c.fetch = async () => ({ ok: true, json: async () => ({ running: true, state: { isStreaming: true, isPromptRunning: true } }) });
  await c.reconcileAgentState("session");
  assert.equal(c.agentRunningRef.current, true, "a live server run remains running");
  assert.equal(h.completions.length, 0);

  c.fetch = async () => ({ ok: true, json: async () => ({ running: true, state: { isStreaming: false, isPromptRunning: false } }) });
  await c.reconcileAgentState("session");
  assert.equal(c.agentRunningRef.current, false);
  assert.equal(c.rpcPromptPendingRef.current, false);
  assert.equal(h.completions.length, 1);
  h.accepted.resolve();
  assert.equal((await pending).status, "confirmed");
  assert.equal(c.agentRunningRef.current, false, "a late admission response cannot resurrect the run");
  assert.equal(c.rpcPromptPendingRef.current, false);
  assert.equal(h.commands.length, 1, "recovery never resends the prompt or image");
  assert.equal(h.commands[0].images[0].data, "image-data");
  assert.equal(h.restored.length, 0);
  assert.equal(h.completions.length, 1);
});

test("a late unknown response does not restore settled prompt bookkeeping", async () => {
  const h = harness(), c = h.context;
  const pending = actual("handleSend", c)("input");
  await within(h.posting.promise);
  c.confirmPromptDelivery("client-message");
  await c.reconcileAgentState("session");
  assert.equal(c.rpcPromptPendingRef.current, false);
  assert.equal(c.agentRunningRef.current, false);
  h.accepted.reject(new Error("transport lost"));
  assert.equal((await pending).status, "confirmed", "the durable message is stronger evidence than the lost response");
  assert.equal(c.rpcPromptPendingRef.current, false);
  assert.equal(c.agentRunningRef.current, false);
  assert.equal(h.commands.length, 1);
  assert.equal(h.restored.length, 0);
});

test("delivery confirmation cannot release a different or stopping submission", async () => {
  for (const change of ["run", "stopping", "peer"]) {
    const h = harness(), c = h.context;
    const pending = actual("handleSend", c)("input");
    await within(h.posting.promise);
    const owner = c.rpcPromptPendingRef.current;
    const revision = c.stateRunRevisionRef.current;
    if (change === "run") c.promptRunIdRef.current += 1;
    if (change === "stopping") owner.stopping = true;
    if (change === "peer") c.remotePeerRef.current = "other-device";
    c.confirmPromptDelivery("client-message");
    assert.equal(c.rpcPromptPendingRef.current, owner, change);
    assert.equal(c.stateRunRevisionRef.current, revision, change);
    h.accepted.resolve();
    await pending;
  }
});

test("a terminal event before the POST response cannot resurrect a completed prompt", async () => {
  const h = harness(), c = h.context;
  const pending = actual("handleSend", c)("quick completion");
  h.ready.resolve(); await h.posting.promise;
  actual("handleAgentEvent", c)({ type: "prompt_done", runId: "server-run", clientMessageId: "client-message" });
  assert.equal(c.rpcPromptPendingRef.current, false);
  h.accepted.resolve(); await pending;
  assert.equal(c.rpcPromptPendingRef.current, false);
  assert.equal(c.agentRunningRef.current, false);
  assert.equal(h.completions.length, 1);
});

test("an unbound terminal event before a lost POST cannot claim delivery or completion", async () => {
  const h = harness(), c = h.context;
  const pending = actual("handleSend", c)("uncertain with image", [{ data: "image-data", mimeType: "image/png" }]);
  h.ready.resolve(); await h.posting.promise;
  actual("handleAgentEvent", c)({ type: "prompt_done", runId: "old-run" });
  assert.equal(h.completions.length, 0);
  h.accepted.reject(new Error("transport lost"));
  await pending;
  assert.equal(c.promptDeliveriesRef.current.size, 1);
  assert.equal(h.restored.length, 0);
  assert.equal(h.messages.length, 1);
  assert.equal(h.commands.length, 1);
  assert.equal(h.completions.length, 0);
  c.remotePeerRef.current = "other-peer";
  assert.equal(c.confirmPromptDelivery("client-message"), null);
  assert.equal(c.promptDeliveriesRef.current.size, 1);
});

test("Stop fences an in-flight prompt and its late response cannot settle a newer external run", async () => {
  const h = harness(), c = h.context, prompt = deferred(), abort = deferred();
  c.sendAgentCommandR = async (_sid, command) => {
    h.commands.push(command);
    if (command.type === "prompt") { h.posting.resolve(); return prompt.promise; }
    return abort.promise;
  };
  const first = actual("handleSend", c)("cancelled input");
  await within(h.posting.promise);
  const stopping = actual("handleAbort", c)();
  await actual("handleAbort", c)();
  assert.equal(c.rpcPromptPendingRef.current.stopping, true);
  await c.reconcileAgentState("session");
  c.restoreLoadedRunState("session", { running: false });
  assert.equal(c.agentRunningRef.current, true, "a new local prompt waits until abort has returned");
  await actual("handleSend", c)("too early");
  actual("handleAgentEvent", c)({ type: "agent_start", runId: "new-external-run" });
  prompt.resolve({ accepted: false }); await first;
  abort.resolve(); await stopping;
  assert.deepEqual(h.commands.map(command => command.type), ["prompt", "abort"]);
  assert.equal(c.sdkAgentActiveRef.current, true);
  assert.equal(c.agentRunningRef.current, true);
  assert.equal(h.completions.length, 0);
});

test("persisted client identity resolves an unknown receipt without another submission", async () => {
  const h = harness(), c = h.context, cleared = [], removed = [];
  const record = { id: "client-message", peer: null, sessionId: "session", expectedLeafId: "old-entry",
    command: { type: "prompt", message: "input" }, draft: { value: "input", intentId: "draft-id" }, phase: "unknown" };
  Object.assign(c, {
    recoveringPromptsRef: ref(new Set()), readPendingPrompt: async () => record,
    pendingPromptDraft: () => ({ value: "input", images: [], intentId: "draft-id" }),
    removePendingPrompt: async id => removed.push(id),
    submitSavedPrompt: async () => { throw new Error("persisted input must not be sent again"); },
    setPromptRecoveryError: () => {}, opts: { chatInputRef: ref({ restorePendingDraft: () => false, confirmPendingDraft: draft => { cleared.push(draft.intentId); return true; } }) },
    reader: { reconcileTail: async () => {}, getState: () => ({ requestedScope: { sessionId: "session" },
      transcript: { items: new Map([["entry", { clientMessageId: "client-message" }]]) } }) },
  });
  await actual("recoverSavedPrompt", c)("client-message");
  assert.deepEqual(cleared, ["draft-id"]);
  assert.deepEqual(removed, ["client-message"]);
});

test("stale recovery ignores an outbox removed by the confirmed send", async () => {
  const h = harness(), c = h.context, warnings = [];
  let present = true;
  const record = { id: "client-message", peer: null, sessionId: "session", expectedLeafId: "old-entry",
    command: { type: "prompt", message: "input" }, draft: { value: "input", intentId: "draft-id" }, phase: "unknown" };
  Object.assign(c, {
    recoveringPromptsRef: ref(new Set()),
    readPendingPrompt: async () => present ? record : undefined,
    pendingPromptDraft: () => ({ value: "input", images: [], intentId: "draft-id" }),
    submitSavedPrompt: async () => { present = false; throw new Error("The saved submission is unavailable"); },
    setPromptRecoveryError: value => warnings.push(value),
    opts: { chatInputRef: ref(null) },
    reader: { reconcileTail: async () => {}, getState: () => ({ requestedScope: { sessionId: "session" }, transcript: { items: new Map() } }) },
  });
  await actual("recoverSavedPrompt", c)(record.id);
  assert.deepEqual(warnings, [null]);
  assert.equal(h.messages.length, 0, "the stale recovery must not leave an optimistic duplicate");
});

test("a late live delivery clears the admitted Side draft without clearing a newer draft", async () => {
  const h = harness(), c = h.context, cleared = [], removed = [], phases = [];
  let record = {
    id: "client-message", peer: null, sessionId: "session", expectedLeafId: "old-entry",
    command: { type: "prompt", message: "input" }, draft: { value: "input", images: [{ data: "AQID", mimeType: "image/png" }], intentId: "draft-id" }, phase: "unknown",
  };
  Object.assign(c, {
    opts: { chatInputRef: ref({ confirmPendingDraft: draft => { cleared.push(draft.intentId); return true; } }) },
    readPendingPrompt: async () => record,
    pendingPromptDraft: entry => entry.draft,
    updatePendingPrompt: async (_id, update) => { record = update(record); phases.push(record.phase); return true; },
    removePendingPrompt: async id => removed.push(id),
  });
  c.promptDeliveriesRef.current.set("client-message", { sessionId: "session", peer: null, runId: 1, confirmed: false });
  c.confirmPromptDelivery("client-message");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cleared, ["draft-id"]);
  assert.deepEqual(phases, ["admitted"]);
  assert.deepEqual(removed, ["client-message"]);

  record = { ...record, phase: "unknown" };
  c.opts.chatInputRef.current.confirmPendingDraft = () => false;
  c.promptDeliveriesRef.current.set("client-message", { sessionId: "session", peer: null, runId: 2, confirmed: false });
  c.confirmPromptDelivery("client-message");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(removed, ["client-message"], "a newer draft must keep the old admitted record recoverable");
});

test("persisted recovery removes the matching optimistic row before clearing outbox", async () => {
  const h = harness(), c = h.context, removed = [];
  h.messages.push({ role: "user", content: "input", __readerClientMessageId: "client-message" });
  const record = { id: "client-message", peer: null, sessionId: "session", expectedLeafId: "old-entry",
    command: { type: "prompt", message: "input" }, draft: { value: "input", intentId: "draft-id" }, phase: "unknown" };
  Object.assign(c, {
    recoveringPromptsRef: ref(new Set()), readPendingPrompt: async () => record,
    pendingPromptDraft: () => ({ value: "input", images: [], intentId: "draft-id" }),
    removePendingPrompt: async id => removed.push(id), setPromptRecoveryError: () => {},
    opts: { chatInputRef: ref(null) },
    reader: { reconcileTail: async () => {}, getState: () => ({ requestedScope: { sessionId: "session" },
      transcript: { items: new Map([["entry", { clientMessageId: "client-message" }]]) } }) },
  });
  await actual("recoverSavedPrompt", c)(record.id);
  assert.equal(h.messages.length, 0);
  assert.deepEqual(removed, ["client-message"]);
});

test("recovery verifies subproject assignment without overwriting another choice", async () => {
  const h = harness(), c = h.context, removed = [], warnings = [], requests = [];
  let actualSubproject = "different";
  const record = { id: "client-message", peer: null, sessionId: "session", expectedLeafId: "old-entry", subprojectId: "target",
    command: { type: "prompt", message: "input" }, draft: { value: "input", intentId: "draft-id" }, phase: "admitted" };
  Object.assign(c, {
    recoveringPromptsRef: ref(new Set()), readPendingPrompt: async () => record,
    pendingPromptDraft: () => ({ value: "input", images: [], intentId: "draft-id" }),
    removePendingPrompt: async id => removed.push(id), submitSavedPrompt: async () => { throw new Error("must not replay"); },
    setPromptRecoveryError: value => warnings.push(value), t: key => key,
    opts: { chatInputRef: ref({ confirmPendingDraft: () => true }) },
    apiPathForPeer: (_peer, path) => `/api/${path}`,
    fetch: async (url, options) => { requests.push([url, options]); return { ok: true, json: async () => ({ sessions: [{ id: "session", subprojectId: actualSubproject }] }) }; },
    reader: { reconcileTail: async () => {}, getState: () => ({ requestedScope: { sessionId: "session" },
      transcript: { items: new Map([["entry", { clientMessageId: "client-message" }]]) } }) },
  });
  const recover = actual("recoverSavedPrompt", c);
  await recover("client-message");
  assert.deepEqual(removed, []);
  assert.equal(warnings.at(-1), "chat.promptSubprojectNeedsReview");
  assert.equal(requests[0][1].method, undefined, "recovery must not overwrite a manual subproject choice");
  actualSubproject = "target";
  await recover("client-message");
  assert.deepEqual(removed, ["client-message"]);
});

test("a rejected image draft remains durable when the current draft cannot be restored", async () => {
  const h = harness(), c = h.context, removed = [], warnings = [];
  let durable = false;
  const record = { id: "client-message", peer: null, sessionId: "session", expectedLeafId: "old-entry",
    command: { type: "prompt", message: "original" }, draft: { value: "original", intentId: "draft-id" }, phase: "rejected" };
  Object.assign(c, {
    recoveringPromptsRef: ref(new Set()), readPendingPrompt: async () => record,
    pendingPromptDraft: () => ({ value: "original", images: [{ data: "AAAA", mimeType: "image/png" }], intentId: "draft-id" }),
    removePendingPrompt: async id => removed.push(id), submitSavedPrompt: async () => ({ status: "rejected", reason: "denied" }),
    setPromptRecoveryError: value => warnings.push(value), t: key => key,
    opts: { chatInputRef: ref({ restorePendingDraft: () => durable }) },
    reader: { reconcileTail: async () => {}, getState: () => ({ requestedScope: { sessionId: "session" }, transcript: { items: new Map() } }) },
  });
  const recover = actual("recoverSavedPrompt", c);
  await recover("client-message");
  assert.deepEqual(removed, []);
  assert.equal(warnings.at(-1), "chat.promptRestoreNeedsSpace");
  durable = true;
  await recover("client-message");
  assert.deepEqual(removed, ["client-message"]);
});

test("restoring a legacy rejected submission recovers its command text without retrying", async () => {
  const h = harness(), c = h.context, removed = [], restored = [], warnings = [];
  const record = { id: "client-message", peer: null, sessionId: "session", expectedLeafId: "old-entry",
    command: { type: "prompt", message: "original" }, phase: "rejected" };
  Object.assign(c, {
    recoveringPromptsRef: ref(new Set()), readPendingPrompt: async () => record,
    pendingPromptDraft: () => undefined,
    removePendingPrompt: async id => removed.push(id),
    submitSavedPrompt: async () => { throw new Error("must not retry"); },
    setPromptRecoveryError: value => warnings.push(value),
    opts: { chatInputRef: ref({ restorePendingDraft: draft => { restored.push(draft); return true; } }) },
  });
  await actual("recoverSavedPrompt", c)(record.id, false, true, true);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].value, "original");
  assert.equal(restored[0].images.length, 0);
  assert.deepEqual(removed, ["client-message"]);
  assert.deepEqual(warnings, [null]);
});

test("a failed Stop remains visible in its original session only", async () => {
  for (const switched of [false, true]) {
    const h = harness(), c = h.context, result = deferred();
    c.rpcPromptPendingRef.current = { runId: 1, requestStarted: true, stopping: false };
    c.promptRunIdRef.current = 1;
    c.sendAgentCommandR = () => result.promise;
    const pending = actual("handleAbort", c)();
    if (switched) c.branchScopeRef.current = "local:other";
    result.reject(new Error("Stop was not confirmed"));
    await pending;
    assert.equal(h.notices.length, switched ? 0 : 1);
    if (!switched) assert.match(h.notices[0].message, /Stop was not confirmed$/);
  }
});

test("a failed Stop can be retried for the same pending submission", async () => {
  const h = harness(), c = h.context;
  c.rpcPromptPendingRef.current = { runId: 1, requestStarted: true, stopping: false };
  c.promptRunIdRef.current = 1;
  let attempts = 0;
  c.sendAgentCommandR = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("Stop was not confirmed");
    return {};
  };
  await actual("handleAbort", c)();
  assert.equal(c.rpcPromptPendingRef.current.stopping, false);
  await actual("handleAbort", c)();
  assert.equal(attempts, 2);
});

test("an ambiguous POST failure leaves local ownership without replaying the prompt", async () => {
  const h = harness(), c = h.context;
  c.sendAgentCommandR = async (_sid, command) => { h.commands.push(command); throw new Error("transport lost"); };
  const pending = actual("handleSend", c)("possibly accepted");
  h.ready.resolve(); await pending;
  assert.equal(h.commands.length, 1);
  assert.equal(c.rpcPromptPendingRef.current, true);
  assert.equal(h.messages.length, 1);
  assert.equal(h.restored.length, 0);
  assert.equal(h.completions.length, 0);
  assert.equal(c.promptDeliveriesRef.current.size, 1);
  await c.reconcileAgentState("session");
  assert.equal(c.agentRunningRef.current, false);
  assert.equal(h.completions.length, 0, "idle is not positive delivery evidence");
  actual("handleAgentEvent", c)({ type: "prompt_done", clientMessageId: "another-message" });
  assert.equal(c.promptDeliveriesRef.current.size, 1);
  assert.equal(h.completions.length, 0);
  actual("handleAgentEvent", c)({ type: "prompt_done", clientMessageId: "client-message" });
  assert.equal(c.promptDeliveriesRef.current.size, 0);
  assert.equal(h.completions.length, 1);
});

test("Stop records cancellation even after an ambiguous response released local ownership", async () => {
  const h = harness(), c = h.context;
  c.sendAgentCommandR = async (_sid, command) => {
    if (command.type === "prompt") throw new Error("response lost");
    return {};
  };
  const result = await actual("handleSend", c)("input");
  assert.equal(result.status, "unknown");
  assert.equal(c.rpcPromptPendingRef.current, true);
  await actual("handleAbort", c)();
  await Promise.resolve();
  assert.equal(h.saved.cancelRequested, true);
});

test("a cancelled historical edit reuses its pending identity instead of running shell", async () => {
  const h = harness(), c = h.context;
  c.pendingHistoryEdits.set("session", { entryId: "old-entry", targetLeafId: "old-entry", clientMessageId: "client-message" });
  c.getDraft = () => ({ historyEdit: { entryId: "old-entry", clientMessageId: "client-message" } });
  const pending = actual("handleSend", c)("!echo test");
  h.ready.resolve();
  h.accepted.resolve();
  await pending;
  assert.equal(h.commands[0].type, "edit_history");
  assert.equal(h.commands[0].targetEntryId, "old-entry");
});

test("an ambiguous historical edit keeps the identity without replaying", async () => {
  const h = harness(), c = h.context;
  c.pendingHistoryEdits.set("session", { entryId: "old-entry", targetLeafId: "old-entry", clientMessageId: "client-message" });
  c.sendAgentCommandR = async (_sid, command) => { h.commands.push(command); throw new Error("transport lost"); };
  const pending = actual("handleSend", c)("edited input");
  h.ready.resolve(); await pending;
  assert.equal(h.commands.length, 1);
  assert.equal(h.commands[0].type, "edit_history");
  assert.equal(h.restored.length, 1);
  assert.equal(c.promptDeliveriesRef.current.size, 1);
  assert.equal(c.pendingHistoryEdits.get("session").clientMessageId, "client-message");
});

test("an accepted historical edit clears its identity before a later normal prompt", async () => {
  const h = harness(), c = h.context;
  c.editEntryId = "old-entry";
  c.pendingHistoryEdits.set("session", { entryId: "old-entry", targetLeafId: "old-entry", clientMessageId: "client-message" });
  c.setEdit = entryId => {
    h.actions.push(["setEdit", entryId]);
    if (entryId === null) {
      c.pendingHistoryEdits.delete("session");
      c.editEntryId = null;
    }
  };
  c.sendAgentCommandR = async (_sid, command) => {
    h.commands.push(command);
    if (command.type === "edit_history") {
      h.posting.resolve();
      c.branchScopeRef.current = "changed-scope";
      await h.accepted.promise;
      return { accepted: true, leafId: "edited-leaf" };
    }
    return { accepted: true };
  };
  const edit = actual("handleSend", c)("edited input");
  h.ready.resolve();
  await h.posting.promise;
  h.accepted.resolve();
  await edit;
  assert.deepEqual(h.actions.filter(action => Array.isArray(action) && action[0] === "setEdit"), [["setEdit", null]]);
  assert.equal(c.pendingHistoryEdits.has("session"), false);

  c.agentRunningRef.current = false;
  c.sessionRunningRef.current = false;
  c.branchScopeRef.current = "local:session";
  await actual("handleSend", c)("new input");
  assert.deepEqual(h.commands.map(command => command.type), ["edit_history", "prompt"]);
});

test("historical edit aborts when its session or peer scope changes", async () => {
  const h = harness(), c = h.context;
  c.pendingHistoryEdits.set("session", { entryId: "old-entry", targetLeafId: "old-entry", clientMessageId: "client-message" });
  const pending = actual("handleSend", c)("edited input");
  c.remotePeerRef.current = "other-peer";
  c.branchScopeRef.current = "other-peer:session";
  h.ready.resolve(); h.accepted.resolve(); await pending;
  assert.equal(h.commands.length, 1, "an in-flight historical edit remains bound to its original session");
  assert.equal(h.completions.length, 0);
});

test("a definite prompt rejection restores the draft and releases local ownership", async () => {
  const h = harness(), c = h.context;
  c.sendAgentCommandR = async () => { throw Object.assign(new Error("not admitted"), { accepted: false }); };
  const pending = actual("handleSend", c)("rejected input");
  h.ready.resolve(); await pending;
  assert.equal(c.rpcPromptPendingRef.current, false);
  assert.equal(c.agentRunningRef.current, false);
  assert.equal(h.messages.length, 0);
  assert.deepEqual(h.restored, [["rejected input", undefined, "draft"]]);
  assert.equal(h.completions.length, 0);
});
