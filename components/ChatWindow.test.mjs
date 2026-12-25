import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";

// Mac contract: no React/DOM mount is attempted here. The author worktree only
// performs static parse/diff checks; Debian runs the real test with the locked
// React/SDK closure. The behavioral seam below uses the production audio claim
// helper and the actual ChatWindow/useAgentSession source contracts.
const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const sidekickSource = await readFile(new URL("./SidekickDrawer.tsx", import.meta.url), "utf8");
const panelSource = await readFile(new URL("./PromptRecoveryPanel.tsx", import.meta.url), "utf8");
const hookSource = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
const completionBlock = source.slice(
  source.indexOf("const wrappedOnAgentEnd"),
  source.indexOf("// 失败轮次可能同时经", source.indexOf("const wrappedOnAgentEnd")),
);
const errorBlock = source.slice(
  source.indexOf("const wrappedOnAgentError"),
  source.indexOf("const scrollAnchorCaptureRef", source.indexOf("const wrappedOnAgentError")),
);
const chatSyntax = ts.createSourceFile("ChatWindow.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function callbackSource(name) {
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(chatSyntax) === name) initializer = node.initializer;
    if (!initializer) ts.forEachChild(node, visit);
  };
  visit(chatSyntax);
  assert.ok(initializer, `${name} must exist`);
  const callback = ts.isCallExpression(initializer) ? initializer.arguments[0] : initializer;
  return callback.getText(chatSyntax);
}


test("labels the npm release link as upstream rather than the installed Reader version", async () => {
  assert.match(source, /text=\{\(version\) => t\("appUpdate\.upstreamVersion", \{ version \}\)\}/);
  assert.match(source, /\{text\(update\.latestVersion\)\}/);
  for (const [file, label] of [["en.ts", "Upstream v{version}"], ["zh-CN.ts", "上游 v{version}"], ["zh-TW.ts", "上游 v{version}"]]) {
    const locale = await readFile(new URL(`../lib/i18n/messages/${file}`, import.meta.url), "utf8");
    assert.ok(locale.includes(`"appUpdate.upstreamVersion": "${label}"`), file);
  }
});

test("explains the in-page fork draft guard in every locale", async () => {
  assert.match(source, /addNotice\(\{ type: "error", message: t\("chat\.inPageForkNeedsEmptyComposer"\) \}\)/);
  const expected = {
    "en.ts": "In-page Fork did not start: the input box contains an unsent message or attachment.",
    "zh-CN.ts": "页内 Fork 没有执行：输入框里还有未发送的文字或附件。",
    "zh-TW.ts": "頁內 Fork 沒有執行：輸入框中還有未傳送的文字或附件。",
  };
  for (const [file, text] of Object.entries(expected)) {
    const locale = await readFile(new URL(`../lib/i18n/messages/${file}`, import.meta.url), "utf8");
    assert.ok(locale.includes(text), file);
  }
});

test("keeps durable recovery actionable without exposing transient send phases", async () => {
  assert.doesNotMatch(source, /chat\.promptDeliveryUnconfirmed|hasUnconfirmedPrompt/);
  assert.match(source, /actionablePromptRecoveries = useMemo\([\s\S]*entry\.phase === "rejected"/);
  assert.match(source, /<PromptRecoveryPanel[\s\S]*onRetry=\{\(id\) => void retryPromptRecovery\(id\)\}/);
  assert.match(panelSource, /entry\.phase === "rejected"[\s\S]*onRestore\(entry\.id\)/);
  assert.match(source, /error=\{promptRecoveryError\}/);
  assert.match(hookSource, /recoverSavedPromptRef\.current = recoverSavedPrompt/);
  assert.match(hookSource, /listPendingPromptSummaries\(\)[\s\S]*?recoverSavedPromptRef\.current\(entry\.id\)/);
  assert.match(hookSource, /submitSavedPrompt\(id, \{ retryMissing/);
  assert.match(hookSource, /appendOptimisticPrompt\(id, promptMessage, promptImages\)/);
  for (const file of ["en.ts", "zh-CN.ts", "zh-TW.ts"]) {
    const locale = await readFile(new URL(`../lib/i18n/messages/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(locale, /"chat\.promptSyncing"|"chat\.promptReconciling"|"chat\.promptRetrySame"/);
  }
});

test("does not expose the internal reconciliation copy", () => {
  assert.doesNotMatch(source, /chat\.promptSyncing/);
  assert.doesNotMatch(source, /entry\.phase !== "admitted" && <span>/);
  assert.match(panelSource, /entry\.phase === "rejected"/);
  assert.match(hookSource, /const next = entries\.filter\(\(entry\) => \{[\s\S]*?return entry\.phase !== "admitted"[\s\S]*?\}\)[\s\S]*?\.map/);
});

test("does not keep user-cancelled admission records as visible recovery work", () => {
  assert.match(hookSource, /entry\.phase === "rejected" && entry\.cancelRequested/);
  assert.match(hookSource, /entry\.phase === "rejected" && \(entry\.cancelRequested \|\| rejectedDraftMatchesCurrent\(entry\)\)\) return false/);
  assert.match(hookSource, /if \(entry\.phase === "rejected" && entry\.cancelRequested\) continue/);
});

test("gives a rejected send one restore action instead of an error retry", () => {
  assert.doesNotMatch(panelSource, /entry\.error && entry\.phase !== "rejected" && <span role="alert">/);
  assert.match(panelSource, /entry\.error[\s\S]*onRetry\(entry\.id\)/);
  assert.match(panelSource, /entry\.phase === "rejected"[\s\S]*onRestore\(entry\.id\)/);
  assert.match(sidekickSource, /<PromptRecoveryPanel[\s\S]*agent\.restorePromptRecovery/);
  assert.doesNotMatch(sidekickSource, /entry\.phase === "rejected" \|\| entry\.needsAssignment/);
});

test("offers explicit checks for other saved sends without auto-recovering them", () => {
  assert.match(hookSource, /entry\.peer === peer && \(belongs\(entry\) \|\| sameComposerSlot\(entry\)\)/);
  assert.match(hookSource, /if \(!belongs\(entry\) \|\|/);
  assert.match(panelSource, /entry\.foreign && entry\.phase === "saved"[\s\S]*?onRetry\(entry\.id\)/);
  assert.match(hookSource, /checkPromptRecovery[\s\S]*?recoverSavedPrompt\(id, false, true\)/);
});

test("does not expose the active new-session submission as a foreign recovery", () => {
  assert.match(hookSource, /const activePromptId = \(typeof pending === "object" \? pending\.outboxId : undefined\) \?\? activeOutboxRef\.current\?\.id/);
  assert.match(hookSource, /entry\.id === activePromptId \|\| pendingPromptMatchesDraft/);
});

test("aligns prompt recovery notices with the composer column", () => {
  assert.match(source, /const promptRecoveryElement = \(promptRecoveryError \|\| actionablePromptRecoveries\.length > 0\)/);
  assert.match(source, /<PromptRecoveryPanel[\s\S]*onDismissAll=\{dismissPromptRecoveries\}/);
  assert.match(source, /\{!isEmptyNew && promptRecoveryElement\}/);
  assert.match(source, /<div style=\{isEmptyNew \? \{ width: "100%", maxWidth: "var\(--chat-content-max-width, 90%\)" \} : undefined\}>\s*\{isEmptyNew && promptRecoveryElement\}/);
  assert.match(source, /paddingRight: `calc\(\$\{isMobile \? 16 : 52\}px \+ var\(--chat-scrollbar, 0px\)\)`/);
  assert.match(source, /maxWidth: isEmptyNew \? "100%" : "var\(--chat-content-max-width, 90%\)"/);
});

test("does not play a success sound for stopped, SDK-aborted, or failed tails", () => {
  assert.match(completionBlock, /last\.stopReason === "error" \|\| Boolean\(last\.errorMessage\)/);
  assert.match(completionBlock, /const lastAborted = last\?\.role === "assistant" && last\.stopReason === "aborted"/);
  assert.match(completionBlock, /if \(!lastFailed\) \{[\s\S]*?if \(!lastAborted\) \{[\s\S]*?statusSoundRequestId\(session\?\.id, "done", serverRunId\)/);
  assert.match(completionBlock, /onAgentEnd\?\.\(serverRunId\)/);
});

test("routes SDK 1.1 aborted state through agent_settled and suppresses success notification", () => {
  const agentEndStart = hookSource.indexOf('case "agent_end"');
  const settledStart = hookSource.indexOf('case "agent_settled"');
  const promptDoneStart = hookSource.indexOf('case "prompt_done"', settledStart);
  assert.ok(agentEndStart >= 0 && settledStart > agentEndStart && promptDoneStart > settledStart);
  const agentEndBlock = hookSource.slice(agentEndStart, settledStart);
  const settledBlock = hookSource.slice(settledStart, promptDoneStart);
  assert.match(agentEndBlock, /if \(agentEndWasAborted\(event\)\) lastAgentAbortedRef\.current = true/);
  assert.match(settledBlock, /if \(event\.aborted === true\) lastAgentAbortedRef\.current = true/);
  assert.match(settledBlock, /if \(wasRunning && !lastAgentErrorRef\.current && !lastAgentAbortedRef\.current\) notifyPromptStage/);
  assert.match(settledBlock, /if \(wasRunning && \(lastAgentErrorRef\.current \|\| lastAgentAbortedRef\.current\)\)/);
});

test("deduplicates error and success claims by session plus server run, without crossing sessions", async () => {
  const store = new Map();
  const previousWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem(key) { return store.has(key) ? store.get(key) : null; },
      setItem(key, value) { store.set(key, String(value)); },
    },
    parent: undefined,
  };
  try {
    const audio = await createJiti(import.meta.url, { moduleCache: false }).import("../hooks/useAudio.ts");
    const oldDone = audio.statusSoundRequestId("session-old", "done", "run-1");
    const newDone = audio.statusSoundRequestId("session-new", "done", "run-1");
    const oldError = audio.statusSoundRequestId("session-old", "error", "run-1");
    assert.equal(oldDone, "status:done:session-old:run-1");
    assert.equal(oldError, "status:error:session-old:run-1");
    assert.notEqual(oldDone, newDone, "an old terminal event cannot claim a new session");

    let plays = 0;
    assert.equal(audio.tryPlaySoundRequest(oldDone, async () => { plays += 1; return true; }), true);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(plays, 1);
    assert.equal(audio.tryPlaySoundRequest(oldDone, async () => { plays += 1; return true; }), false);
    assert.equal(audio.tryPlaySoundRequest(newDone, async () => { plays += 1; return true; }), true);
    assert.equal(audio.tryPlaySoundRequest(oldError, async () => { plays += 1; return true; }), true);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("keeps error callbacks on the same dedup chain and preserves server identity", () => {
  assert.match(errorBlock, /onAgentError\?\.\(serverUnattended, serverRunId\)/);
  assert.match(errorBlock, /const soundKey = statusSoundRequestId\(session\?\.id, "error", serverRunId\)/);
  assert.match(errorBlock, /tryPlaySoundRequest\(soundKey, playErrorSoundRef\.current/);
  assert.match(source, /statusSoundRequestId\(session\?\.id, "done", serverRunId\)/);
  assert.match(source, /statusSoundRequestId\(session\?\.id, "error", serverRunId\)/);
});

test("uses the submission-aware abort path before a new session is promoted", () => {
  assert.match(source, /handleSend: handleSessionSend, handleAbort: handleSessionAbort,/);
  const start = source.indexOf("const handleAbortSession");
  const end = source.indexOf("const prevSessionBusyRef", start);
  assert.ok(start >= 0 && end > start);
  const abortBlock = source.slice(start, end);
  assert.match(abortBlock, /if \(stoppingExecution\) return;/);
  assert.match(abortBlock, /if \(!sessionIdForAbnormal\) await handleSessionAbort\(\);/);
  assert.match(abortBlock, /const stopSessionId = sessionIdForAbnormal \?\? sessionIdRef\.current/);
  assert.match(abortBlock, /session-wide endpoint as an already-promoted session/);
});

test("stops a transient runtime through the session-wide stop contract", async () => {
  assert.match(source, /const executionSessionId = session\?\.id \?\? sessionIdRef\.current \?\? null/);
  const calls = [];
  const code = ts.transpileModule(`(${callbackSource("handleAbortSession")})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const handleStop = vm.runInNewContext(code, {
    stoppingExecution: false,
    sessionIdForAbnormal: null,
    sessionIdRef: { current: "transient-session" },
    executionScopeRef: { current: "local:transient-session" },
    remotePeer: null,
    stopAutoRetry: () => calls.push("stop-auto-retry"),
    handleSessionAbort: async () => calls.push("hook-abort"),
    setStoppingExecution: value => calls.push(["stopping", value]),
    clearSessionActivityCache: url => calls.push(["clear-cache", url]),
    activityUrl: "/api/session-runs",
    apiPathForPeer: (_peer, path) => `/api/${path}`,
    globalThis: {
      fetch: async (url, options) => {
        calls.push(["fetch", url, options.method]);
        return { ok: true, json: async () => ({ stopped: true }) };
      },
    },
    latestUserMessageKey: "user:1:first",
    abnormalUserMessageKeyRef: { current: null },
    setAbnormalRun: value => calls.push(["abnormal", value]),
    setStopSettledScope: value => calls.push(["settled", value]),
    setExecution: value => calls.push(["execution", value]),
    setActivityActive: value => calls.push(["activity", value]),
    addNotice: notice => calls.push(["notice", notice]),
    t: key => key,
    encodeURIComponent,
  });
  await handleStop();
  assert.ok(calls.includes("hook-abort"));
  assert.deepEqual(calls.find(entry => Array.isArray(entry) && entry[0] === "fetch"), ["fetch", "/api/sessions/transient-session/stop", "POST"]);
  assert.ok(calls.some(entry => Array.isArray(entry) && entry[0] === "settled" && entry[1] === "local:transient-session"));
});
