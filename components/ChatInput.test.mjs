import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import ts from "typescript";
import test from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";
import { installEnglishTestLocale, markupText, testTranslator } from "./test-locale.mjs";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
await installEnglishTestLocale(jiti);
const en = testTranslator("en");
const { ChatInput, ModelErrorBanner, ModelScopeWarningBanner, canRestoreUserMessage, filterModelOptions, filterModelOptionsByProvider, getSlashCommandTrigger, buildSlashCommandValue, buildSlashCommandSelectionValue, leadingSkillCommandNames, buildCustomPromptValue, getCustomPromptsFromResponse, resolveSlashFavoriteLoad, filterSlashCommandsByTab, getSlashTabCounts, sortSlashCommandItems, getSlashCommandFavoriteKey, getSlashCommandDetails, normalizeSlashFavoriteKeys, mergeSlashFavoriteKeysIntoCategories, reorderSlashFavoritesByDrop, isAsciiSlashKey, isSlashCommandInsertionPoint, getUpwardMenuMaxHeight, SlashCommandDetailsDialog, getUserMessageText, getUserMessageDraftImages, getDefaultGenOptions, getSessionGenOptions, insertAtSelection, getEditorSuggestionSuffix, getMarkdownListContinuation, appendTermsToDraft, stripTrailingTerms, createDraftPromptRequestController, canRunBuiltinSlashCommandWhileStreaming, offersBuiltinSlashCommandWhileStreaming, submitsSlashCommandOnEnter, canClearBuiltinCommandInput, hasStreamingMessagePayload, withQuoteContext } = await jiti.import("./ChatInput.tsx");
const { isSlashDetailInteractionTarget } = await jiti.import("./SlashCommandDetailsSurface.tsx");
const { ChatResponseSpeed } = await jiti.import("./ChatResponseSpeed.tsx");
const { getMarkdownListContinuation: getMarkdownListEdit } = await jiti.import("../lib/markdown-list-continuation.ts");
const { isBareMcpCommand } = await jiti.import("../lib/mcp-command.ts");
const { buildAtInsertText, extractAtQuery, parseExplicitPathQuery } = await jiti.import("../lib/file-fuzzy.ts");
const { clearDraft, getDraft, getDraftPersistenceIssue, mergeRestoredSubmissionDraft, mergeRestoredSubmissionText, rekeyDraft, sameDraftKey, samePromptDraft, sameSubmittedDraft, releaseSubmittedDraft, sessionDraftKey, setDraft } = await jiti.import("@/lib/draft-store");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const chatInputSource = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const draftPromptSource = await readFile(new URL("./chat-input-draft-prompts.ts", import.meta.url), "utf8");
const promptLifecycleSource = `${chatInputSource}\n${draftPromptSource}`;
const slashDetailsSurfaceSource = await readFile(new URL("./SlashCommandDetailsSurface.tsx", import.meta.url), "utf8");
const fileViewerModalSource = await readFile(new URL("./FileViewerModal.tsx", import.meta.url), "utf8");
const globalsCssSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const chatWindowSourceForTest = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const useAgentSessionSourceForTest = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");

test("keeps the server-provided model order in the main picker", () => {
  assert.doesNotMatch(chatInputSource, /sort\(compareModelOptions\)/);
});

for (const mobile of [false, true]) {
  test(`main model filter ${mobile ? "waits for input on mobile" : "autofocuses on desktop"}`, async () => {
    const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://reader.test/" });
    dom.window.matchMedia = query => ({ matches: mobile && query === "(max-width: 640px)", addEventListener() {}, removeEventListener() {} });
    dom.window.HTMLElement.prototype.attachEvent = function (name, handler) { this.addEventListener(name.slice(2), handler); };
    dom.window.HTMLElement.prototype.detachEvent = function (name, handler) { this.removeEventListener(name.slice(2), handler); };
    const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
      Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
      CustomEvent: dom.window.CustomEvent, requestAnimationFrame: cb => setTimeout(cb, 0),
      cancelAnimationFrame: id => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true };
    const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
    const container = document.getElementById("root");
    const root = createRoot(container);
    const modelList = Array.from({ length: 9 }, (_, index) => ({ id: `model-${index}`, name: `Model ${index}`, provider: "fixture" }));
    try {
      await React.act(async () => root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(ChatInput, {
        onSend() {}, onAbort() {}, onModelChange() {}, isStreaming: false,
        model: { provider: "fixture", modelId: "model-0" }, modelList,
      }))));
      const button = container.querySelector(`button[aria-label="${en("chat.changeModel")}"]`);
      assert.ok(button);
      await React.act(async () => { button.focus(); button.click(); });
      const filter = container.querySelector(`input[aria-label="${en("chat.filterModels")}"]`);
      assert.ok(filter, "nine visible models must show the filter");
      assert.equal(document.activeElement === filter, !mobile);
      if (mobile) {
        await React.act(async () => filter.focus());
        assert.equal(document.activeElement, filter, "the filter remains focusable on request");
      }
    } finally {
      await React.act(async () => root.unmount());
      dom.window.close();
      for (const [key, descriptor] of Object.entries(previous)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    }
  });
}

test("inserts newline at the current selection without losing surrounding draft", () => {
  assert.deepEqual(insertAtSelection("alpha beta", 5, 5, "\n"), {
    value: "alpha\n beta",
    cursor: 6,
  });
  assert.deepEqual(insertAtSelection("alpha beta", 0, 5, "\n"), {
    value: "\n beta",
    cursor: 1,
  });
});

test("recovers a browser-dropped text paste without duplicating native or image insertion", () => {
  const source = ts.createSourceFile("ChatInput.tsx", chatInputSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findHandler(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "handlePaste") return node.initializer.arguments[0];
    return ts.forEachChild(node, findHandler);
  }
  const script = new Script(ts.transpileModule(findHandler(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);

  function paste({ text, inputFollows = false, editBeforeTimeout = false, switchTarget = false, image = false }) {
    const timers = [];
    const inserted = [];
    const files = [];
    const pendingPasteRef = { current: null };
    const textarea = { value: "a draft", selectionStart: 2, selectionEnd: 5, isConnected: true };
    const handler = script.runInNewContext({
      processImageFiles: (next) => files.push(...next),
      pendingPasteRef,
      replaceTextareaRange: (ta, start, end, value) => inserted.push([ta, start, end, value]),
      setTimeout: (callback, delay) => { timers.push([callback, delay]); },
    });
    const nativeEvent = { defaultPrevented: false };
    handler({
      clipboardData: {
        items: image ? [{ type: "image/png", getAsFile: () => "image-file" }] : [],
        getData: (kind) => kind === "text/plain" ? text : "",
      },
      currentTarget: textarea,
      nativeEvent,
      preventDefault: () => { nativeEvent.defaultPrevented = true; },
    });
    if (inputFollows || switchTarget) pendingPasteRef.current = null;
    if (editBeforeTimeout) textarea.value = "new user edit";
    for (const [callback, delay] of timers) {
      assert.equal(delay, 0);
      callback();
    }
    return { inserted: inserted.map(([, start, end, value]) => [start, end, value]), files, prevented: nativeEvent.defaultPrevented };
  }

  assert.deepEqual(paste({ text: "dictated", inputFollows: true }), { inserted: [], files: [], prevented: false });
  assert.deepEqual(paste({ text: "dictated" }), { inserted: [[2, 5, "dictated"]], files: [], prevented: false });
  assert.deepEqual(paste({ text: "dictated", editBeforeTimeout: true }), { inserted: [], files: [], prevented: false });
  assert.deepEqual(paste({ text: "dictated", switchTarget: true }), { inserted: [], files: [], prevented: false });
  assert.deepEqual(paste({ text: "picture", image: true }), { inserted: [], files: ["image-file"], prevented: true });
  assert.deepEqual(paste({ text: "" }), { inserted: [], files: [], prevented: false });
});

test("shows only the untyped suffix of a compatible editor suggestion", () => {
  assert.equal(getEditorSuggestionSuffix("", "继续检查并运行测试"), "继续检查并运行测试");
  assert.equal(getEditorSuggestionSuffix("继续", "继续检查并运行测试"), "检查并运行测试");
  assert.equal(getEditorSuggestionSuffix("修改", "继续检查并运行测试"), "");
  assert.equal(getEditorSuggestionSuffix("继续\n", "继续检查并运行测试"), "");
  assert.match(chatInputSource, /e\.key === "Tab" \|\| e\.key === "ArrowRight" \|\| e\.key === " "/);
  assert.match(chatInputSource, /showEditorSuggestion/);
});

test("a visible editor suggestion replaces the placeholder without losing the input label", () => {
  const html = composerMarkup({ editorSuggestion: "继续检查并运行测试" });
  assert.match(html, /继续检查并运行测试/);
  const textarea = html.match(/<textarea\b[^>]*>/)?.[0] ?? "";
  assert.match(textarea, /placeholder=""/);
  assert.match(textarea, /aria-label="[^"]+"/);
  assert.match(chatInputSource, /\[value, draftKey, isMobile, inputPlaceholder, showEditorSuggestion\]/);

  for (const props of [
    {},
    { editorSuggestion: "  " },
    { editorSuggestion: "继续检查并运行测试", readOnlyReason: "Read-only fixture" },
  ]) {
    const fallback = composerMarkup(props);
    assert.match(fallback.match(/<textarea\b[^>]*>/)?.[0] ?? "", /placeholder="[^"]+"/);
    assert.doesNotMatch(fallback, /继续检查并运行测试/);
  }
});

test("the composer centers its editor and uses the same padding for typed and suggested text", () => {
  const html = composerMarkup({ editorSuggestion: "继续检查并运行测试" });
  const wrapper = html.match(/<div style="position:relative;display:flex;flex:1;min-width:0[^"]*">/);
  assert.ok(wrapper, "the text field and suggestion share one flex item");
  assert.doesNotMatch(wrapper[0], /align-self:stretch/);
  const overlay = html.match(/<div aria-hidden="true" style="position:absolute;inset:0;[^"]*">/);
  assert.ok(overlay, "the visible suggestion has an overlay");
  const textarea = html.match(/<textarea\b[^>]*>/)?.[0] ?? "";
  for (const tag of [textarea, overlay[0]]) {
    assert.match(tag, /padding:2px 0/);
    assert.match(tag, /line-height:22px/);
  }
});

test("continues Markdown ordered lists when inserting a newline", () => {
  assert.equal(getMarkdownListContinuation("1. first", 8, 8), "\n2. ");
  assert.equal(getMarkdownListContinuation("  9) nested", 11, 11), "\n  10) ");
  assert.equal(getMarkdownListContinuation("1. first", 2, 2), "\n");
  assert.equal(getMarkdownListContinuation("1. first", 0, 5), "\n");
  assert.equal(getMarkdownListContinuation("plain text", 10, 10), "\n");
  assert.equal(getMarkdownListContinuation("1. ", 3, 3), "\n");
  assert.equal(getMarkdownListContinuation("1. first\n9. next", 16, 16), "\n10. ");
  assert.equal(getMarkdownListContinuation("1. first\nrest", 8, 8), "\n2. ");
  assert.match(chatInputSource, /e\.key === "Enter" && e\.shiftKey && !isComposing[\s\S]*insertNewline\(\)/);
  assert.match(chatInputSource, /getMarkdownListIndentEdit/);
  assert.match(chatInputSource, /e\.key === "Tab" && !isComposing/);
});

test("offers a composer button for the Shift+Enter newline action", () => {
  assert.match(chatInputSource, /aria-keyshortcuts="Shift\+Enter"/);
  assert.match(chatInputSource, /chat\.insertNewline/);
  assert.match(chatInputSource, /onPointerDown=\{\(event\) => event\.preventDefault\(\)\}/);
});

test("offers a composer button for slash commands with rounded border and aligned height", () => {
  assert.match(chatInputSource, /aria-label=\{t\("chat\.openSlashCommandMenu"\)\}/);
  assert.match(chatInputSource, /onClick=\{toggleSlashCommandMenu\}/);
  assert.match(chatInputSource, /<span aria-hidden="true">\/<\/span>/);
  assert.match(chatInputSource, /border:\s*"1px solid var\(--border\)"/);
  assert.match(chatInputSource, /borderRadius:\s*8/);
  assert.match(chatInputSource, /width:\s*32/);
  assert.match(chatInputSource, /height:\s*32/);
});

test("button and typed slash share the searchable panel", () => {
  assert.match(chatInputSource, /ref=\{slashSearchRef\}/);
  assert.match(chatInputSource, /chat\.searchSlashCommands/);
  assert.match(chatInputSource, /updateSlashSearch\(event\.currentTarget\.value\)/);
  assert.match(chatInputSource, /const slashMenuQuery = slashMenuOpenedByButton \? slashMenuSearch\.trim\(\)\.toLowerCase\(\) : slashQuery/);
  assert.match(chatInputSource, /activeSlashTab === "all" && favoriteCommands\.length > 0/);
});

test("retries slash resources after the session resource list is reset while the panel stays open", () => {
  assert.match(chatInputSource, /slashCommandsReloadKey\?: number/);
  assert.match(chatInputSource, /slashCommandsRequestedRef\.current = false;\s*\}, \[slashCommandsReloadKey, sessionId, cwd, remotePeer\]\);/);
  assert.match(chatInputSource, /\[slashQuery, slashMenuOpenedByButton, onLoadSlashCommands, slashCommandsReloadKey, sessionId, cwd, remotePeer\]/);
  assert.match(chatWindowSourceForTest, /slashCommandsReloadKey=\{slashCommandsReloadKey\}/);
  assert.match(useAgentSessionSourceForTest, /const \[slashCommandsReloadKey, setSlashCommandsReloadKey\] = useState\(0\);/);
  assert.match(useAgentSessionSourceForTest, /setSlashCommandsReloadKey\(\(value\) => value \+ 1\);/);
});

test("returns caret arrows to prose when a typed slash query has no matches", () => {
  assert.match(chatInputSource, /A typed query with no result is prose/);
  assert.match(chatInputSource, /displayedSlashCommands\.length === 0/);
  assert.match(chatInputSource, /\["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"\]\.includes\(e\.key\)/);
});

test("moves slash commands horizontally only at search-field boundaries", () => {
  const start = chatInputSource.indexOf("const handleSlashSearchKeyDown");
  const end = chatInputSource.indexOf("const acceptEditorSuggestion", start);
  const handler = chatInputSource.slice(start, end);
  assert.match(handler, /const input = event\.currentTarget, horizontalBoundary = input\.selectionStart === input\.selectionEnd/);
  assert.match(handler, /input\.value\.length === 0 \|\| input\.selectionStart === 0 \|\| input\.selectionEnd === input\.value\.length/);
  assert.match(handler, /horizontalBoundary && \(event\.key === "ArrowLeft" \|\| event\.key === "ArrowRight"\)/);
  assert.match(handler, /getNextSlashIndex\(event\.key === "ArrowUp" \? "up" : event\.key === "ArrowLeft" \? "left" : "right"\)/);
});

test("opens the slash command panel directly without changing composer text or selection", () => {
  const handler = chatInputSource.match(/const openSlashCommandMenu = useCallback\(\(\) => \{[\s\S]*?\n  \}, \[\]\);/);
  assert.ok(handler, "the slash button should use a dedicated open action");
  assert.match(handler[0], /setSlashMenuOpenedByButton\(true\)/);
  assert.match(handler[0], /setSlashMenuOpen\(true\)/);
  assert.match(handler[0], /setSelectionRange\(start, end\)/);
  assert.doesNotMatch(handler[0], /insertAtSelection|setValue\(|setSlashCaret\(/);
  assert.match(chatInputSource, /const slashMenuQuery = slashMenuOpenedByButton \? slashMenuSearch/);
  assert.match(chatInputSource, /slashMenuOpen && slashMenuQuery !== null && \(/);
  assert.match(chatInputSource, /if \(slashActiveIndex >= displayedSlashCommands\.length\) \{/);
  assert.match(chatInputSource, /displayedSlashCommands\.length, slashActiveIndex/);
  const manualSlashHandler = chatInputSource.match(/const insertAsciiSlash = useCallback\(\(\) => \{[\s\S]*?\n  \}, \[updateAtQuery\]\);/);
  assert.ok(manualSlashHandler);
  assert.match(manualSlashHandler[0], /setSlashMenuOpenedByButton\(false\)/);
  assert.match(chatInputSource, /const trigger: SlashCommandTrigger \| null = slashMenuOpenedByButton\s*\?\s*\{\s*placement: "start",\s*query: "",\s*draft: value\s*\}\s*:\s*slashTrigger/);
  assert.match(chatInputSource, /chat\.openSlashCommandMenu/);
  assert.equal(buildSlashCommandValue("compact", { placement: "start", query: "", draft: "保留现有文字" }), "/compact 保留现有文字");
});

test("both slash entry actions select custom prompts", () => {
  for (const name of ["openSlashCommandMenu", "insertAsciiSlash"]) {
    const calls = {};
    const valueRef = { current: "" };
    const setters = Object.fromEntries([
      "setSlashMenuOpenedByButton", "setSlashMenuSearch", "setSlashDetailCommand",
      "setSlashDetailContent", "setSlashDetailLoading", "setSlashDetailError",
      "setActiveSlashTab", "setSlashMenuOpen", "setSlashActiveIndex",
      "setHistoryMenuOpen", "setAtMenuOpen", "setValue", "setSlashCaret",
    ].map((key) => [key, (value) => { calls[key] = value; }]));
    chatInputCallback(name, {
      ...setters,
      textareaRef: { current: null },
      valueRef,
      slashDetailRequestRef: { current: 0 },
      insertAtSelection,
      updateAtQuery() {},
      requestAnimationFrame() {},
    })();
    assert.equal(calls.setActiveSlashTab, "customPrompt", name);
    if (name === "openSlashCommandMenu") {
      assert.equal(calls.setSlashMenuOpen, true);
      assert.equal(valueRef.current, "");
    } else {
      assert.equal(calls.setValue, "/");
      assert.equal(calls.setSlashCaret, 1);
    }
  }
});

test("offers prompt diagnosis and rewrite inside the composer", () => {
  assert.match(promptLifecycleSource, /analyze_question_draft/);
  assert.match(promptLifecycleSource, /DraftQuestionAnalysisDialog/);
  assert.match(promptLifecycleSource, /draftAnalysisDialogOpen/);
  assert.match(promptLifecycleSource, /contextMode: mode/);
  assert.match(promptLifecycleSource, /type: "rewrite_question"/);
  assert.match(promptLifecycleSource, /type: "rewrite_ste100"/);
  assert.match(promptLifecycleSource, /createDraftPromptRequestController\(/);
  assert.match(chatInputSource, /draftSte100Rewrite/);
  assert.match(chatInputSource, /chat\.promptToolsSte100/);
  const termRewriteHandler = chatInputSource.slice(chatInputSource.indexOf("const runDraftRewrite"), chatInputSource.indexOf("const runDraftSte100Rewrite"));
  const ste100Handler = chatInputSource.slice(chatInputSource.indexOf("const runDraftSte100Rewrite"), chatInputSource.indexOf("const insertDraftTerms"));
  assert.doesNotMatch(termRewriteHandler, /setDraftSte100Rewrite\(\{ status: "idle" \}\)/);
  assert.doesNotMatch(ste100Handler, /setDraftRewrite\(\{ status: "idle" \}\)/);
  assert.match(chatInputSource, /chat\.promptToolsAnalyze/);
  assert.match(chatInputSource, /chat\.promptToolsRewrite/);
  assert.match(chatInputSource, /chat\.promptToolsApply/);
  assert.match(chatInputSource, /onEnsureSession/);
});

test("uses the same neutral composer treatment for terminology and STE100 buttons", () => {
  const toolbar = chatInputSource.slice(
    chatInputSource.indexOf("{/* Prompt diagnosis and rewrite stay in the composer"),
    chatInputSource.indexOf("{draftAnalysis.status === \"ready\" && ("),
  );
  assert.equal((toolbar.match(/border: "1px solid var\(--border\)"/g) ?? []).length, 2);
  assert.doesNotMatch(toolbar, /border: "1px solid var\(--accent\)"/);
  assert.doesNotMatch(toolbar, /color: canUseDraftPromptTools \? "var\(--accent\)"/);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

function promptHarness(resolveSessionId = async () => "session-1") {
  const state = {
    analysis: { status: "idle" },
    rewrite: { status: "idle" },
    ste100: { status: "idle" },
  };
  const requests = [];
  const setState = (key, update) => {
    state[key] = typeof update === "function" ? update(state[key]) : update;
  };
  const controller = createDraftPromptRequestController({
    requestIdRef: { current: 0 },
    resolveSessionId,
    send: async (sessionId, payload) => {
      const request = { sessionId, payload, deferred: deferred() };
      requests.push(request);
      return request.deferred.promise;
    },
    setAnalysis: (update) => setState("analysis", update),
    setRewrite: (update) => setState("rewrite", update),
    setSte100: (update) => setState("ste100", update),
    noResultMessage: "no result",
    failedMessage: "failed",
  });
  return { state, requests, controller };
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("superseded prompt requests close loading without losing valid analysis", async () => {
  const first = promptHarness();
  const analysis = first.controller.runAnalysis("question", "draft");
  await nextTurn();
  const ste100 = first.controller.runSte100("draft");
  await nextTurn();
  assert.deepEqual(first.state.analysis, { status: "idle" });
  assert.deepEqual(first.state.ste100, { status: "loading" });
  assert.equal(first.requests.map(({ payload }) => payload.type).join(","), "analyze_question_draft,rewrite_ste100");

  first.requests[0].deferred.reject(new Error("late analysis failure"));
  await analysis;
  assert.deepEqual(first.state.ste100, { status: "loading" });
  assert.equal(first.requests.length, 2, "superseded analysis must not dispatch automatic rewrite");
  first.requests[1].deferred.resolve({ text: "STE result" });
  await ste100;
  assert.deepEqual(first.state.ste100, { status: "ready", result: { text: "STE result" } });

  const chained = promptHarness();
  const chainedAnalysis = chained.controller.runAnalysis("context", "draft");
  await nextTurn();
  chained.requests[0].deferred.resolve({ text: "terms" });
  await nextTurn();
  assert.deepEqual(chained.state.analysis, { status: "ready", result: { text: "terms" } });
  assert.deepEqual(chained.state.rewrite, { status: "loading" });
  const chainedSte100 = chained.controller.runSte100("draft");
  await nextTurn();
  assert.deepEqual(chained.state.rewrite, { status: "idle" });
  assert.deepEqual(chained.state.ste100, { status: "loading" });
  chained.requests[1].deferred.resolve({ text: "late automatic rewrite" });
  await chainedAnalysis;
  assert.deepEqual(chained.state.analysis, { status: "ready", result: { text: "terms" } });
  assert.deepEqual(chained.state.ste100, { status: "loading" });
  chained.requests[2].deferred.resolve({ text: "current STE" });
  await chainedSte100;
  assert.deepEqual(chained.state.ste100, { status: "ready", result: { text: "current STE" } });
  assert.deepEqual(chained.state.rewrite, { status: "idle" });
});

test("last prompt action wins across STE100, analysis, and manual rewrite", async () => {
  const analysisWins = promptHarness();
  const oldSte100 = analysisWins.controller.runSte100("draft");
  await nextTurn();
  const currentAnalysis = analysisWins.controller.runAnalysis("question", "draft");
  await nextTurn();
  assert.deepEqual(analysisWins.state.ste100, { status: "idle" });
  analysisWins.requests[0].deferred.resolve({ text: "late STE" });
  await oldSte100;
  analysisWins.requests[1].deferred.resolve({ text: "terms" });
  await nextTurn();
  analysisWins.requests[2].deferred.resolve({ text: "rewritten" });
  await currentAnalysis;
  assert.deepEqual(analysisWins.state.analysis, { status: "ready", result: { text: "terms" } });
  assert.deepEqual(analysisWins.state.rewrite, { status: "ready", result: { text: "rewritten" } });
  assert.deepEqual(analysisWins.state.ste100, { status: "idle" });

  const manualWins = promptHarness();
  manualWins.state.analysis = { status: "ready", result: { text: "terms" } };
  const oldSte = manualWins.controller.runSte100("draft");
  await nextTurn();
  const manual = manualWins.controller.runRewrite("draft", "terms");
  await nextTurn();
  assert.deepEqual(manualWins.state.ste100, { status: "idle" });
  assert.deepEqual(manualWins.state.rewrite, { status: "loading" });
  manualWins.requests[0].deferred.reject(new Error("late STE failure"));
  await oldSte;
  assert.deepEqual(manualWins.state.rewrite, { status: "loading" });
  manualWins.requests[1].deferred.resolve({ text: "manual result" });
  await manual;
  assert.deepEqual(manualWins.state.analysis, { status: "ready", result: { text: "terms" } });
  assert.deepEqual(manualWins.state.rewrite, { status: "ready", result: { text: "manual result" } });
  assert.deepEqual(manualWins.state.ste100, { status: "idle" });
  assert.match(chatInputSource, /\[draftKey, remotePeer, resetDraftPromptTools\]/);
  assert.match(chatInputSource, /disabled=\{!canUseDraftPromptTools \|\| draftSte100Rewrite\.status === "loading"\}/);
  assert.match(chatInputSource, /disabled=\{!canUseDraftPromptTools \|\| draftRewrite\.status === "loading"\}/);
});

test("reset invalidates session resolution and closes all prompt states", async () => {
  const session = deferred();
  const harness = promptHarness(() => session.promise);
  const analysis = harness.controller.runAnalysis("question", "draft");
  await nextTurn();
  harness.controller.reset();
  assert.deepEqual(harness.state, {
    analysis: { status: "idle" },
    rewrite: { status: "idle" },
    ste100: { status: "idle" },
  });
  session.resolve("session-1");
  await analysis;
  assert.equal(harness.requests.length, 0, "reset must stop the next request dispatch");
});

test("active prompt failures and empty results remain visible", async () => {
  const failure = promptHarness();
  const ste100 = failure.controller.runSte100("draft");
  await nextTurn();
  failure.requests[0].deferred.reject(new Error("provider failed"));
  await ste100;
  assert.deepEqual(failure.state.ste100, { status: "error", message: "provider failed" });

  const empty = promptHarness();
  empty.state.analysis = { status: "ready", result: { text: "terms" } };
  const rewrite = empty.controller.runRewrite("draft", "terms");
  await nextTurn();
  empty.requests[0].deferred.resolve({ text: "   " });
  await rewrite;
  assert.deepEqual(empty.state.analysis, { status: "ready", result: { text: "terms" } });
  assert.deepEqual(empty.state.rewrite, { status: "error", message: "no result" });
});

test("appends extracted terms to the end of the draft after a newline", () => {
  assert.equal(appendTermsToDraft("原始提问", "**术语A**：说明"), "原始提问\n**术语A**：说明");
  assert.equal(appendTermsToDraft("原始提问\n", "**术语A**：说明"), "原始提问\n**术语A**：说明");
  assert.equal(appendTermsToDraft("原始提问", "  **术语A**：说明  "), "原始提问\n**术语A**：说明");
  assert.equal(appendTermsToDraft("", "**术语A**：说明"), "**术语A**：说明");
  assert.equal(appendTermsToDraft("原始提问", "   "), "原始提问");
});

test("strips an appended terms block so a rewrite still sees the question alone", () => {
  assert.equal(stripTrailingTerms("原始提问\n**术语A**：说明", "**术语A**：说明"), "原始提问");
  assert.equal(stripTrailingTerms("原始提问", "**术语A**：说明"), "原始提问");
  assert.equal(stripTrailingTerms("**术语A**：说明", "**术语A**：说明"), "**术语A**：说明");
});

test("offers insert terms beside the extracted terminology", () => {
  assert.match(chatInputSource, /chat\.promptToolsInsertTerms/);
  assert.match(chatInputSource, /const insertDraftTerms = useCallback/);
  assert.match(chatInputSource, /appendTermsToDraft\(valueRef\.current, terms\)/);
});

test("keeps response speeds as a compact control above the reasoning choices", () => {
  assert.match(chatInputSource, /showFastModeSetting && fastMode && onFastModeChange/);
  assert.match(chatInputSource, /<ChatResponseSpeedMenu status=\{fastMode\} model=\{model\}/);
  assert.doesNotMatch(chatInputSource, /chat-fast-mode/);
  const speedMenuStart = chatInputSource.indexOf("<ChatResponseSpeedMenu ");
  const thinkingChoicesStart = chatInputSource.indexOf("{getThinkingChoices(availableThinkingLevels)");
  assert.ok(speedMenuStart >= 0 && speedMenuStart < thinkingChoicesStart, "speed control stays at the top of the menu");
  assert.doesNotMatch(chatInputSource, /\["default", "standard", "fast"\]/);
  assert.doesNotMatch(chatInputSource, /THINKING_LEVELS[^\n]*fast/);
});

test("shares the 12px ChatInput trigger while keeping each selector menu behavior", () => {
  assert.match(chatInputSource, /function ChatInputSelectTrigger/);
  assert.match(chatInputSource, /fontSize: 12/);
  assert.match(chatInputSource, /renderTrigger=\{\(\{ triggerRef, open, disabled, onToggle \}\)/);
  assert.match(chatInputSource, /<ChatInputSelectTrigger[\s\S]*onToggle=\{\(\) => \{[\s\S]*announceReaderMenuOpen\("chat-model"\)/);
  assert.match(chatInputSource, /<ChatInputSelectTrigger[\s\S]*onToggle=\{\(\) => \{[\s\S]*announceReaderMenuOpen\("chat-thinking"\)/);
  assert.doesNotMatch(chatInputSource, /announceReaderMenuOpen\("chat-fast-mode"\)/);
  assert.match(chatInputSource, /<SelectorRow[\s\S]*onToolPresetChange\(preset\)/);
});
test("keeps reasoning and Fast mode available from the combined settings menu while streaming", () => {
  assert.match(chatInputSource, /showFastModeSetting && fastMode && onFastModeChange/);
  assert.match(chatInputSource, /onThinkingLevelChange &&/);
  assert.match(chatInputSource, /mobileControlsVisible \? "flex" : "none"/);
  assert.match(chatInputSource, /showLabel=\{!isMobile \|\| mobileControlsVisible\}/);
  assert.match(chatInputSource, /setThinkingDropdownOpen\(false\);/);
  assert.doesNotMatch(chatInputSource, /setFastModeDropdownOpen/);
});

test("keeps mobile editable controls at iOS-safe size and expanded controls in flow", () => {
  assert.match(chatInputSource, /const mobileControlsVisible = isMobile && \(controlsMenuOpen \|\| isStreaming \|\| canStop \|\| isCompacting\);/);
  assert.match(chatInputSource, /fontSize: isMobile \? 16 : 14/);
  assert.match(chatInputSource, /fontSize: isMobile \? 16 : 11/);
  assert.match(chatInputSource, /gridColumn: "1 \/ -1", gridRow: 2/);

  const controlsStart = chatInputSource.indexOf('display: isMobile ? (mobileControlsVisible ? "flex" : "none") : "flex"');
  const controlsEnd = chatInputSource.indexOf('justifyContent: "flex-end"', controlsStart);
  assert.ok(controlsStart >= 0 && controlsEnd > controlsStart);
  const controlsStyle = chatInputSource.slice(controlsStart, controlsEnd);
  assert.match(controlsStyle, /position: "static"/);
  assert.match(controlsStyle, /width: "100%"/);
  assert.match(controlsStyle, /flexWrap: "wrap"/);
  assert.doesNotMatch(controlsStyle, /position: "absolute"/);
});

test("cleans mobile composer streaming action bar and hides disabled compaction clutter", () => {
  assert.match(chatInputSource, /\(onCompact \|\| onAutoCompactionChange\) && \(!isMobile \|\| controlsMenuOpen \|\| isCompacting\)/);
  const controlsStart = chatInputSource.indexOf('display: isMobile ? (mobileControlsVisible ? "flex" : "none") : "flex"');
  const controlsEnd = chatInputSource.indexOf('justifyContent: "flex-end"', controlsStart);
  assert.ok(controlsStart >= 0 && controlsEnd > controlsStart);
  const controlsStyle = chatInputSource.slice(controlsStart, controlsEnd);
  assert.doesNotMatch(controlsStyle, /boxShadow/);
  assert.doesNotMatch(controlsStyle, /backdropFilter/);
  assert.doesNotMatch(controlsStyle, /border:/);
});
test("does not show prompt tools for an empty composer", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        sessionId: "session-1",
      }),
    ),
  );

  assert.doesNotMatch(html, /Prompt diagnosis|提示词诊断/);
  assert.ok(!html.includes(markupText(en("questionAnalysis.analyze"))));
  assert.doesNotMatch(html, /STE100 rewrite|STE100 改写/);
});

test("renders terminology diagnosis for a non-empty draft", () => {
  const draftKey = "prompt-tools-render-test";
  clearDraft(draftKey);
  setDraft(draftKey, { value: "如何优化这个问题？", images: [] });
  try {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ChatInput, {
          onSend() {},
          onAbort() {},
          isStreaming: false,
          draftKey,
          sessionId: "session-1",
        }),
      ),
    );

    assert.ok(html.includes(markupText(en("questionAnalysis.analyze"))));
    assert.match(html, /STE100 rewrite|STE100 改写/);
    assert.ok(!html.includes(markupText(en("questionAnalysis.rewrite"))));
  } finally {
    clearDraft(draftKey);
  }
});

test("keeps terminology tools visible while the assistant is running", () => {
  const draftKey = "prompt-tools-streaming-test";
  clearDraft(draftKey);
  setDraft(draftKey, { value: "如何优化这个问题？", images: [] });
  try {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ChatInput, {
          onSend() {},
          onAbort() {},
          isStreaming: true,
          draftKey,
          sessionId: "session-1",
        }),
      ),
    );

    assert.ok(html.includes(markupText(en("questionAnalysis.analyze"))));
  } finally {
    clearDraft(draftKey);
  }
});

test("hides composer scrollbars without exposing a horizontal or vertical textarea scrollbar", () => {
  assert.match(chatInputSource, /className="chat-input-textarea"/);
  assert.match(chatInputSource, /overflowX: "hidden"/);
  assert.match(chatInputSource, /overflowY: "hidden"/);
  assert.match(globalsCssSource, /\.chat-input-textarea \{[\s\S]*scrollbar-width: none/);
  assert.match(globalsCssSource, /\.chat-input-textarea::\-webkit-scrollbar \{[\s\S]*display: none/);
});

test("triggers slash commands at either draft boundary and normalizes command to front", () => {
  const start = getSlashCommandTrigger("/已有文字", 1);
  assert.deepEqual(start, { placement: "start", query: "", draft: "已有文字" });
  assert.equal(buildSlashCommandValue("compact", start), "/compact 已有文字");

  const end = getSlashCommandTrigger("已有文字/", "已有文字/".length);
  assert.deepEqual(end, { placement: "end", query: "", draft: "已有文字" });
  assert.equal(buildSlashCommandValue("compact", end), "/compact 已有文字");

  const typedEnd = getSlashCommandTrigger("已有文字/co", "已有文字/co".length, ["compact"]);
  assert.deepEqual(typedEnd, { placement: "end", query: "co", draft: "已有文字" });
  assert.equal(buildSlashCommandValue("compact", typedEnd), "/compact 已有文字");

  const inlineTextSlash = getSlashCommandTrigger("明细/历史用量这一项，", "明细/历史用量这一项，".length, ["compact"]);
  assert.equal(inlineTextSlash, null);

  const typed = getSlashCommandTrigger("/comp", "/comp".length);
  assert.deepEqual(typed, { placement: "start", query: "comp", draft: "" });
  assert.equal(buildSlashCommandValue("compact", typed), "/compact ");

  const typedBeforeDraft = getSlashCommandTrigger("/co已有文字", 3);
  assert.deepEqual(typedBeforeDraft, { placement: "start", query: "co", draft: "已有文字" });
  assert.equal(buildSlashCommandValue("compact", typedBeforeDraft), "/compact 已有文字");
});

test("reopens slash search after a Skill draft and appends a second Skill", () => {
  const draft = "/skill:first existing task/";
  const trigger = getSlashCommandTrigger(draft, draft.length, ["skill:first", "skill:second"]);
  assert.deepEqual(trigger, { placement: "end", query: "", draft: "/skill:first existing task" });
  const second = { name: "skill:second", description: "", source: "skill" };
  assert.equal(
    buildSlashCommandSelectionValue(second, trigger),
    "/skill:first /skill:second existing task",
  );
  assert.deepEqual(
    leadingSkillCommandNames("/skill:first /skill:second existing task", ["first", "second"]),
    ["first", "second"],
  );
  assert.deepEqual(
    leadingSkillCommandNames("/skill:first /skill:unknown existing task", ["first", "second"]),
    ["first"],
  );
});

test("filters slash commands by category and preserves configured custom-prompt order", () => {
  const commands = [
    { name: "second", description: "", source: "customPrompt", promptId: "p2", content: "second", order: 2 },
    { name: "compact", description: "", source: "builtin" },
    { name: "native", description: "", source: "prompt" },
    { name: "first", description: "", source: "customPrompt", promptId: "p1", content: "first", order: 1 },
  ];

  assert.deepEqual(getSlashTabCounts(commands), {
    favorites: 0, all: 4, customPrompt: 2, builtin: 1, extension: 0, prompt: 1, skill: 0,
  });
  assert.deepEqual(filterSlashCommandsByTab(commands, "customPrompt").map((command) => command.name), ["second", "first"]);
  assert.deepEqual(filterSlashCommandsByTab(commands, "all"), commands);
  assert.deepEqual(sortSlashCommandItems(commands.filter((command) => command.source === "customPrompt"), "", (key) => key).map((command) => command.name), ["first", "second"]);
});

test("skill slash search ranks the bare exact name before prefixes and substrings", () => {
  const commands = [
    { name: "skill:alpha-review", description: "", source: "skill" },
    { name: "skill:review-tools", description: "", source: "skill" },
    { name: "skill:review", description: "", source: "skill" },
    { name: "skill:notes", description: "review", source: "skill" },
  ];
  assert.deepEqual(sortSlashCommandItems(commands, "review", key => key).map(command => command.name), [
    "skill:review", "skill:review-tools", "skill:alpha-review", "skill:notes",
  ]);
  assert.equal(sortSlashCommandItems(commands, "skill:review", key => key)[0].name, "skill:review");
});

test("favorite slash items have stable keys and deterministic drop/remove behavior", () => {
  const skill = { name: "skill:review", description: "", source: "skill" };
  const prompt = { name: "Review", description: "", source: "customPrompt", promptId: "p1", content: "review", order: 0 };
  assert.equal(getSlashCommandFavoriteKey(skill), "skill:skill:review");
  assert.equal(getSlashCommandFavoriteKey(prompt), "customPrompt:p1");
  assert.deepEqual(normalizeSlashFavoriteKeys([" skill:review ", "skill:review", "", 3, " prompt:x "]), ["skill:review", "prompt:x"]);
  assert.deepEqual(resolveSlashFavoriteLoad({ favorites: { keys: [] } }, 200, ["skill:stale"]), { keys: [], fallback: false, available: true });
  assert.deepEqual(resolveSlashFavoriteLoad({ code: "slash_favorites_read_failed" }, 503, ["skill:stale"]), { keys: [], fallback: false, available: false });
  assert.deepEqual(resolveSlashFavoriteLoad({ code: "slash_favorites_unsupported" }, 501, [" skill:stale "]), { keys: ["skill:stale"], fallback: true, available: false });
  assert.deepEqual(reorderSlashFavoritesByDrop(["a", "b", "c"], "c", "a"), ["c", "a", "b"]);
  assert.deepEqual(reorderSlashFavoritesByDrop(["a", "b", "c"], "b", "c"), ["a", "b", "c"]);
  assert.deepEqual(reorderSlashFavoritesByDrop(["a", "b", "c"], "a", "c"), ["b", "a", "c"]);
  assert.deepEqual(
    mergeSlashFavoriteKeysIntoCategories(
      [{ id: "default", name: "常用", keys: ["skill:skill:existing"] }, { id: "other", name: "其他", keys: [] }],
      ["skill:skill:new", "skill:skill:existing"],
    ),
    [{ id: "default", name: "常用", keys: ["skill:skill:existing", "skill:skill:new"] }, { id: "other", name: "其他", keys: [] }],
  );
  assert.equal(getSlashCommandDetails({ name: "Review", description: "short", source: "customPrompt", promptId: "p1", content: "full prompt", order: 0 }, (key) => key), "full prompt");
});

test("clears custom prompts after a valid load is followed by a malformed response", () => {
  const prompt = { id: "p1", title: "Review", content: "review", description: "", order: 0, updatedAt: 1 };
  let loaded = getCustomPromptsFromResponse({ prompts: [prompt] });
  assert.deepEqual(loaded, [prompt]);
  loaded = getCustomPromptsFromResponse({ prompts: [{ id: "p1", title: "Review" }] });
  assert.deepEqual(loaded, []);
  assert.match(chatInputSource, /setCustomPrompts\(\[\]\)/);
});

test("selecting a custom prompt inserts its full content and keeps the draft", () => {
  const content = "Follow these rules exactly.\nKeep the original intent.";
  const prompt = {
    name: "Review", description: "", source: "customPrompt", promptId: "p1", content, order: 0,
  };
  const start = getSlashCommandTrigger("/review", "/review".length);
  assert.equal(buildCustomPromptValue(content, start), content);
  assert.equal(buildSlashCommandSelectionValue(prompt, start), content);

  const draft = "Please review this change";
  const endText = `${draft} /review`;
  const end = getSlashCommandTrigger(endText, endText.length, ["Review"]);
  assert.equal(buildSlashCommandSelectionValue(prompt, end), `${content}\n\n${draft} `);
  assert.equal(buildSlashCommandSelectionValue({ name: "compact", description: "", source: "builtin" }, start), "/compact " );
});

test("searches custom prompt bodies, preserves configured order, and keeps raw draft whitespace", () => {
  const first = { name: "Alpha", description: "", source: "customPrompt", promptId: "p1", content: "tail-only marker", order: 2 };
  const second = { name: "Beta", description: "", source: "customPrompt", promptId: "p2", content: "other", order: 1 };
  assert.match(chatInputSource, /content\.includes\(slashMenuQuery\)/);
  assert.deepEqual(sortSlashCommandItems([first], "tail-only", (key) => key).map((item) => item.name), ["Alpha"]);
  assert.deepEqual(sortSlashCommandItems([first, second], "", (key) => key).map((item) => item.name), ["Beta", "Alpha"]);
  assert.equal(buildCustomPromptValue("preset", { placement: "start", query: "", draft: "  keep spaces  " }), "preset\n\n  keep spaces  ");
  assert.equal(buildCustomPromptValue("", { placement: "start", query: "", draft: "  keep spaces  " }), "  keep spaces  ");
});

test("renders favorite drag ordering, details, server persistence, and accessible category counts", () => {
  assert.match(chatInputSource, /const canDragFavorite =/);
  assert.match(chatInputSource, /draggable=\{canDrag/);
  assert.match(chatInputSource, /onClick=\{\(\) => applySlashCommand\(command\)\}/);
  assert.match(chatInputSource, /reorderSlashFavoritesByDrop/);
  assert.match(chatInputSource, /fetch\(apiPath\("slash-command-favorites"\)/);
  assert.match(chatInputSource, /\[apiPath, slashFavoriteCategories, t\]/, "favorite writes use the current category state");
  assert.match(chatInputSource, /mergeSlashFavoriteKeysIntoCategories/, "new favorites update their category immediately");
  assert.match(chatInputSource, /slashFavoriteLoadRevisionRef/, "external favorite updates invalidate stale loads");
  assert.match(chatInputSource, /const otherCommands = filteredSlashCommands\.filter/, "searching favorites also searches other tabs");
  assert.match(chatInputSource, /chat\.viewSlashCommandDetails/);
  assert.match(chatInputSource, /fileApiPath\(sourcePath, "read"/);
  assert.match(chatInputSource, /aria-label=\{`\$\{t\(SLASH_TAB_LABEL_KEYS\[tab\]\)\} · \$\{slashTabCounts\[tab\]\}`\}/);
});

test("renders favorite controls and first-position favorites tab", () => {
  assert.match(chatInputSource, /chat\.favoriteSlashCommand/);
  assert.match(chatInputSource, /chat\.unfavoriteSlashCommand/);
  assert.match(chatInputSource, /activeSlashTab === "all" && favoriteCommands\.length > 0/);
  const actionsVisibility = chatInputSource.slice(
    chatInputSource.indexOf("const actionsVisible ="),
    chatInputSource.indexOf("return (", chatInputSource.indexOf("const actionsVisible =")),
  );
  assert.doesNotMatch(actionsVisibility, /\|\|\s*favorite/);
  assert.match(chatInputSource, /onFocusCapture=\{\(\) => setSlashHoveredKey\(favoriteKey\)\}/);
  assert.match(chatInputSource, /onBlurCapture=\{\(event\) => \{/);
  assert.doesNotMatch(chatInputSource, /moveSlashFavorite|moveFavoriteUp|moveFavoriteDown/);
  assert.match(chatInputSource, /localStorage\.setItem\(SLASH_FAVORITES_STORAGE_KEY/);
});

test("renders slash category filters and loads saved prompts for boundary queries", () => {
  assert.match(chatInputSource, /role="group"[\s\S]*aria-label=\{t\("chat\.slashCommandCategories"\)\}/);
  assert.match(chatInputSource, /aria-pressed=\{active\}/);
  assert.match(chatInputSource, /setActiveSlashTab\(tab\);\s+setSlashActiveIndex\(0\)/);
  assert.match(chatInputSource, /fetch\(apiPath\("custom-prompts"\)/);
  assert.match(chatInputSource, /void loadCustomPrompts\(\);/);
  const trailingPromptQuery = getSlashCommandTrigger("Existing request /rev", "Existing request /rev".length, ["Review"]);
  assert.equal(trailingPromptQuery?.query, "rev");
  assert.match(chatInputSource, /window\.addEventListener\(CUSTOM_PROMPTS_CHANGED_EVENT/);
  assert.match(chatInputSource, /buildSlashCommandSelectionValue\(command, trigger\)/);
});

test("uses the physical slash key without hijacking modified shortcuts", () => {
  const base = { code: "Slash", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
  assert.equal(isAsciiSlashKey({ ...base, key: "、" }), true);
  assert.equal(isAsciiSlashKey({ ...base, key: "?", shiftKey: true }), false);
  assert.equal(isAsciiSlashKey({ ...base, key: "/", metaKey: true }), false);
});

test("only treats slash insertion at command boundaries as a command trigger", () => {
  assert.equal(isSlashCommandInsertionPoint("", 0, 0), true);
  assert.equal(isSlashCommandInsertionPoint("draft", 5, 5), true);
  assert.equal(isSlashCommandInsertionPoint("draft", 2, 3), false);
  assert.equal(isSlashCommandInsertionPoint("/compact", 8, 8), false);
  assert.equal(isSlashCommandInsertionPoint("/skill:first task", 17, 17), true);
});

test("ends the slash command trigger at the first whitespace", () => {
  assert.equal(getSlashCommandTrigger("/compact ", 9, ["compact"]), null);
});

test("sends composer generation options using the image-gen API field names", () => {
  assert.match(chatInputSource, /field === "size" \? \{ size: value \}/);
  assert.match(chatInputSource, /field === "resolution" \? \{ resolution: value \}/);
  assert.match(chatInputSource, /\{ quality: value \}/);
  assert.match(chatInputSource, /postImageGen\(\{ action: "setGenOptions", \.\.\.request \}\)/);
  assert.doesNotMatch(chatInputSource, /postImageGen\(\{ action: "setGenOptions", \.\.\.localNext \}\)/);
});

test("generation-option writes do not block ordinary prompt admission", async () => {
  assert.match(chatInputSource, /const genWriteQueueRef = useRef<Promise<unknown>>\(Promise\.resolve\(\)\)/);
  assert.match(chatInputSource, /const requestBody = requestSessionFile \? \{ \.\.\.body, sessionFile: requestSessionFile \} : body/);
  assert.doesNotMatch(chatInputSource, /await genWriteQueueRef\.current/);
  assert.doesNotMatch(chatInputSource, /if \(!sessionFile\) return null;/);

  const gate = deferred();
  const sent = [];
  const handleSend = chatInputCallback("handleSend", {
    value: "发布",
    valueRef: { current: "发布" },
    attachedImages: [],
    attachedImagesRef: { current: [] },
    quotes: [],
    quotesRef: { current: [] },
    withQuoteContext,
    onAudioUnlock() {},
    isStreaming: false,
    statePending: false,
    builtinCommandPendingRef: { current: false },
    genWriteQueueRef: { current: gate.promise },
    draftAnalysis: { status: "idle" },
    draftAnalysisQuestionRef: { current: null },
    draftRewrite: { status: "idle" },
    offersBuiltinSlashCommandWhileStreaming,
    runBuiltinCommand: async () => false,
    clearInput() {},
    onSend: (message) => sent.push(message),
  });

  const sending = handleSend();
  await nextTurn();
  assert.deepEqual(sent, ["发布"]);
  gate.resolve();
  await sending;
});

test("only a durable submission clears the composer before admission settles", async () => {
  for (const [result, durable, expectedClears] of [
    [{ status: "confirmed" }, true, 1],
    [{ status: "rejected", reason: "server-rejected" }, true, 1],
    [{ status: "unknown", reason: "transport" }, true, 1],
    [{ status: "early-return", reason: "busy" }, false, 0],
    [false, false, 0],
  ]) {
    const images = [], quotes = [];
    let clears = 0;
    const handleSend = chatInputCallback("handleSend", {
      value: "draft", valueRef: { current: "draft" },
      attachedImages: images, attachedImagesRef: { current: images },
      quotes, quotesRef: { current: quotes }, setQuotes() {},
      withQuoteContext, onAudioUnlock() {}, isStreaming: false, statePending: false,
      builtinCommandPendingRef: { current: false }, draftAnalysis: { status: "idle" },
      draftAnalysisQuestionRef: { current: null }, draftRewrite: { status: "idle" },
      offersBuiltinSlashCommandWhileStreaming, runBuiltinCommand: async () => false,
      clearInput: () => { clears += 1; }, onSend: async (_message, _images, _analysis, _draft, onDurable) => { if (durable) onDurable(); return result; },
    });
    await handleSend();
    assert.equal(clears, expectedClears, JSON.stringify(result));
  }
});

test("admission confirmation does not clear a changed composer a second time", async () => {
  for (const mode of ["detached", "switched", "promoted"]) {
    const images = [], quotes = [], mounted = { current: true }, key = { current: "new:/fixture" };
    let resolve, notifyStarted, clears = 0;
    const response = new Promise(done => { resolve = done; });
    const started = new Promise(done => { notifyStarted = done; });
    const handleSend = chatInputCallback("handleSend", {
      value: "draft", valueRef: { current: "draft" }, attachedImages: images, attachedImagesRef: { current: images },
      quotes, quotesRef: { current: quotes }, setQuotes() {}, withQuoteContext, onAudioUnlock() {},
      isStreaming: false, statePending: false, builtinCommandPendingRef: { current: false },
      draftAnalysis: { status: "idle" }, draftAnalysisQuestionRef: { current: null }, draftRewrite: { status: "idle" },
      offersBuiltinSlashCommandWhileStreaming, runBuiltinCommand: async () => false,
      composerMountedRef: mounted, draftKeyRef: key, clearInput: () => { clears++; }, onSend: (_message, _images, _analysis, _draft, onDurable) => { onDurable(); notifyStarted(); return response; },
    });
    const pending = handleSend();
    await started;
    assert.equal(clears, 1, `${mode} clears before admission settles`);
    if (mode === "detached") mounted.current = false;
    if (mode === "switched") key.current = sessionDraftKey("different-session");
    if (mode === "promoted") key.current = sessionDraftKey("created-session");
    resolve({ status: "confirmed", sessionId: "created-session" });
    await pending;
    assert.equal(clears, 1, mode);
  }
});

test("a delayed submission detaches its quotes together with text and images", async () => {
  const images = [], quotes = [{ id: "quote-1", text: "selected text" }];
  const quotesRef = { current: quotes };
  const response = deferred();
  let visibleQuotes = quotes;
  const handleSend = chatInputCallback("handleSend", {
    value: "ask", valueRef: { current: "ask" }, attachedImages: images, attachedImagesRef: { current: images },
    quotes, quotesRef, setQuotes(value) { visibleQuotes = value; },
    formatQuoteItemsToMarkdown: () => "> selected text", t: en, withQuoteContext,
    onAudioUnlock() {}, isStreaming: false, statePending: false, builtinCommandPendingRef: { current: false },
    draftAnalysis: { status: "idle" }, draftAnalysisQuestionRef: { current: null }, draftRewrite: { status: "idle" },
    offersBuiltinSlashCommandWhileStreaming, runBuiltinCommand: async () => false,
    clearInput() {}, onSend: (_message, _images, _analysis, _draft, onDurable) => { onDurable(); return response.promise; },
  });
  const pending = handleSend();
  await nextTurn();
  assert.deepEqual(Array.from(visibleQuotes), [], "quotes leave the composer before admission settles");
  assert.deepEqual(Array.from(quotesRef.current), []);
  response.resolve({ status: "confirmed" });
  await pending;
});

test("a late submission outcome never clears newer quote drafts", async () => {
  for (const result of [{ status: "confirmed" }, { status: "unknown" }, { status: "rejected" }]) {
    const images = [], submittedQuotes = [{ id: "quote-1", text: "selected text" }];
    const quotesRef = { current: submittedQuotes };
    const nextQuotes = [{ id: "quote-2", text: "new draft quote" }];
    let visibleQuotes = submittedQuotes;
    const handleSend = chatInputCallback("handleSend", {
      value: "ask", valueRef: { current: "ask" }, attachedImages: images, attachedImagesRef: { current: images },
      quotes: submittedQuotes, quotesRef, setQuotes(value) { visibleQuotes = value; },
      formatQuoteItemsToMarkdown: () => "> selected text", t: en, withQuoteContext,
      onAudioUnlock() {}, isStreaming: false, statePending: false, builtinCommandPendingRef: { current: false },
      draftAnalysis: { status: "idle" }, draftAnalysisQuestionRef: { current: null }, draftRewrite: { status: "idle" },
      offersBuiltinSlashCommandWhileStreaming, runBuiltinCommand: async () => false,
      clearInput() {}, onSend: async (_message, _images, _analysis, _draft, onDurable) => { onDurable(); visibleQuotes = nextQuotes; quotesRef.current = nextQuotes; return result; },
    });
    await handleSend();
    assert.equal(visibleQuotes, nextQuotes, result.status);
    assert.equal(quotesRef.current, nextQuotes, result.status);
  }
});

test("rejected quote drafts merge into the owning composer without formatting or losing newer quotes", () => {
  const source = ts.createSourceFile("ChatInput.tsx", chatInputSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let method;
  function visit(node) {
    if (ts.isMethodDeclaration(node) && node.name.getText(source) === "restoreSubmission") method = node;
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(method);
  const script = new Script(ts.transpileModule(`({${method.getText(source)}}).restoreSubmission`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);
  const submittedQuote = { id: "old", text: "quoted", reply: "comment" };
  const newerQuote = { id: "new", text: "new quote" };
  for (const detached of [false, true]) {
    const currentKey = sessionDraftKey("current"), targetKey = detached ? sessionDraftKey("other") : currentKey;
    const original = { value: "new text", images: [], quotes: [newerQuote] };
    let value = original.value, quotes = original.quotes, images = [], saved;
    const context = {
      draftKeyRef: { current: currentKey }, valueRef: { current: value }, attachedImagesRef: { current: [] }, quotesRef: { current: quotes },
      getDraft: () => original, setDraft: (_key, draft) => { saved = draft; }, sameDraftKey, sameSubmittedDraft, pendingSentIntentRef: { current: null }, imageToDraftImage: image => image,
      mergeRestoredSubmissionDraft, mergeRestoredSubmissionText, draftImagesToAttachedImages: images => images,
      setValue: update => { value = typeof update === "function" ? update(value) : update; },
      setQuotes: update => { quotes = typeof update === "function" ? update(quotes) : update; },
      setAttachedImages: update => { images = typeof update === "function" ? update(images) : update; },
      setAtQuery() {}, setHistoryMenuOpen() {}, requestAnimationFrame() {},
    };
    const submittedImages = [{ data: "AAAA", mimeType: "image/png" }];
    script.runInNewContext(context)("original text", submittedImages, targetKey, [submittedQuote]);
    assert.equal(saved.value, "original text\n\nnew text");
    assert.deepEqual(saved.quotes, [newerQuote, submittedQuote]);
    assert.equal(JSON.stringify(saved.images), JSON.stringify(submittedImages));
    assert.equal(value, detached ? "new text" : saved.value);
    assert.deepEqual(quotes, detached ? [newerQuote] : [newerQuote, submittedQuote]);
    assert.equal(JSON.stringify(images), JSON.stringify(detached ? [] : submittedImages));
  }
});

test("a rejected submission does not merge into later edits with the same intent", () => {
  const source = ts.createSourceFile("ChatInput.tsx", chatInputSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let method;
  function visit(node) {
    if (ts.isMethodDeclaration(node) && node.name.getText(source) === "restoreSubmission") method = node;
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(method);
  const script = new Script(ts.transpileModule(`({${method.getText(source)}}).restoreSubmission`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);
  for (const detached of [false, true]) {
    const currentKey = sessionDraftKey("current"), targetKey = detached ? sessionDraftKey("other") : currentKey;
    const newer = { value: "edited while sending", images: [], quotes: [], intentId: "same-intent" };
    let writes = 0;
    script.runInNewContext({
      draftKeyRef: { current: currentKey }, draftIntentRef: { current: "same-intent" }, pendingSentIntentRef: { current: null },
      valueRef: { current: newer.value }, attachedImagesRef: { current: [] }, quotesRef: { current: [] },
      getDraft: () => newer, setDraft: () => { writes += 1; }, sameDraftKey, samePromptDraft, sameSubmittedDraft, pendingSentIntentRef: { current: null },
    })("submitted input", [], targetKey, [], "same-intent");
    assert.equal(writes, 0, detached ? "detached" : "current");
  }
});

test("persists only explicit generation options into each session", () => {
  const state = {
    enabled: true,
    genModelId: "gpt-image-2",
    genInvalid: false,
    genSize: "3:2",
    genResolution: "2k",
    genQuality: null,
    capabilities: {
      "gpt-image-2": { ratios: ["auto", "1:1", "3:2"], resolutions: ["1k", "2k"], qualities: [] },
    },
  };
  assert.deepEqual(getSessionGenOptions(state), { size: "3:2", resolution: "2k" });
  assert.match(chatInputSource, /if \(Object\.keys\(pendingGenOptions\)\.length > 0\) void postImageGen\(\{ action: "setGenOptions", \.\.\.pendingGenOptions \}\)/);
  assert.doesNotMatch(chatInputSource, /const options = \{ \.\.\.getSessionGenOptions\(genState\)/);
});

test("cleared generation options do not become session overrides", () => {
  assert.deepEqual(getSessionGenOptions({ genSize: "16:9", genResolution: "1k", genQuality: "high", genOptionsUnset: ["size", "quality"] }), { resolution: "1k" });
  assert.match(chatInputSource, /action: "clearGenOptions", fields: \[field\]/);
  assert.match(chatInputSource, /GEN_OPTION_REQUEST/);
});

test("renders the upstream model error", () => {
  const html = renderToStaticMarkup(
    React.createElement(ModelErrorBanner, {
      error: {
        code: "MODEL_RUNTIME_ERROR",
        message: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty",
        logPath: "/home/test/.local/state/pi-web-reader/model-errors.log",
      },
    }),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Model configuration warning/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
  assert.match(html, /diagnostics:/);
  assert.match(html, /pi-web-reader\/model-errors\.log/);
});

test("does not render an empty model error", () => {
  assert.equal(renderToStaticMarkup(React.createElement(ModelErrorBanner, { error: null })), "");
});

test("long queues scroll their rows with per-message recall controls", () => {
  const steering = Array.from({ length: 20 }, (_, index) => ({ itemId: `s-${index}`, role: "user", text: `message-${index}`, hasImages: index === 0 }));
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ChatInput, {
    onSend() {}, onAbort() {}, onRecallQueuedItem() {}, isStreaming: true,
    queuedMessages: { steering, followUp: [{ itemId: "f-0", role: "user", text: "last-followup", hasImages: false }] },
  })));
  const list = html.indexOf('role="region"');
  assert.ok(list >= 0, "queued messages have a keyboard-accessible scrolling region");
  assert.match(html.slice(list, list + 300), /max-height:min\(180px.*overflow-y:auto/);
  assert.match(html.slice(list), /Recall/);
  assert.doesNotMatch(html.slice(0, list), /Recall/);
  assert.ok(html.indexOf("last-followup", list) < html.indexOf("chat-input-textarea", list));
  assert.equal([...html.matchAll(/title="message-\d+"/g)].length, 20);
});

test("peer queue rows point to the sender session and expose no recall control", () => {
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ChatInput, {
    onSend() {}, onAbort() {}, onRecallQueuedItem() { throw new Error("peer messages must not be recalled"); },
    onOpenRelatedSession() {}, isStreaming: true,
    queuedMessages: { steering: [], followUp: [{ itemId: "peer-1", role: "custom", customType: "pi-web:session-peer", text: "peer work", hasImages: false, source: { deviceId: "device-b", deviceName: "MacBook", sessionId: "source-session", title: "Source task", url: "https://air.test" } }] },
  })));
  assert.match(html, /data-queued-source-session="source-session"/);
  assert.match(html, /Open source session/);
  assert.doesNotMatch(html, /Recall/);
});

test("keeps image attachment controls enabled for queued streaming messages", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onSteer() {},
        onFollowUp() {},
        isStreaming: true,
        modelList: [],
        modelNames: {},
      }),
    ),
  );

  const attachTitleIndex = html.search(/title="(?:Attach image|附加图片)"/);
  const attachStart = html.lastIndexOf("<button", attachTitleIndex);
  const attachEnd = html.indexOf("</button>", attachStart);
  assert.ok(attachStart >= 0 && attachEnd > attachStart);
  assert.doesNotMatch(html.slice(attachStart, attachEnd), /disabled/);
});

test("keeps the compaction status control visible while compacting", () => {
  assert.match(chatInputSource, /onCompact \|\| onAutoCompactionChange/);
});

test("renders enabledModels scope warnings", () => {
  const html = renderToStaticMarkup(
    React.createElement(ModelScopeWarningBanner, {
      warnings: ['No models match pattern "ghost-gateway/*"'],
    }),
  );

  assert.match(html, /Model scope warning/);
  assert.match(html, /ghost-gateway/);
  assert.equal(renderToStaticMarkup(React.createElement(ModelScopeWarningBanner, { warnings: [] })), "");
});

test("keeps the model selector visible when a model error leaves no options", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        modelError: {
          code: "MODEL_DISCOVERY_FAILED",
          message: "Model discovery failed: dependency load failed",
          logPath: "/home/test/.local/state/pi-web-reader/model-errors.log",
        },
        modelList: [],
        modelNames: {},
      }),
    ),
  );

  assert.match(html, />Model error</);
  assert.match(html, /title="Model discovery failed"/);
  assert.match(html, />Model discovery failed</);
});

test("renders the read-only tool preset as the active selection", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onToolPresetChange() {},
        isStreaming: false,
        toolPreset: "read-only",
      }),
    ),
  );

  assert.match(html, /title="(Change tool preset|更改工具预设): read-only"/);
  assert.match(html, />read-only<\/span>/);
});

test("configured tools are displayed and can be selected instead of default", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, onToolPresetChange() {}, isStreaming: false, toolPreset: "configured",
    })),
  );
  assert.match(html, /title="Change tool preset: Configured"/);
  assert.match(chatInputSource, /TOOL_PRESETS = \["configured", "off", "read-only", "default", "full"\]/);
  assert.match(chatInputSource, /configured: "configured"/);
  assert.match(chatInputSource, /lvl === "configured"\) desc = t\("chat\.configuredToolsDescription"\)/);
  assert.match(chatInputSource, /if \(!isActive\) onToolPresetChange\(preset\)/);
});

test("shows and locks the optimistic model while a switch is pending", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        model: { provider: "deepseek", modelId: "deepseek-v4-flash" },
        modelList: [{ provider: "deepseek", id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" }],
        modelSwitching: true,
      }),
    ),
  );

  assert.match(html, /title="Switching model"/);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /disabled=""/);
  assert.match(html, />DeepSeek V4 Flash</);
  assert.match(html, /animation:spin 0\.8s linear infinite/);
});

test("filters model options by provider, name, id and scoped identity", () => {
  const options = [
    { provider: "ollama", modelId: "qwen3:latest", name: "Qwen 3" },
    { provider: "anthropic", modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { provider: "openai", modelId: "gpt-5.4", name: "GPT-5.4" },
  ];

  assert.deepEqual(filterModelOptions(options, "QWEN"), [options[0]]);
  assert.deepEqual(filterModelOptions(options, "claude-sonnet"), [options[1]]);
  assert.deepEqual(filterModelOptions(options, "OpenAI"), [options[2]]);
  assert.deepEqual(filterModelOptions(options, "anthropic/claude"), [options[1]]);
  assert.deepEqual(filterModelOptions(options, "anthropic/Claude Sonnet"), [options[1]]);
  assert.equal(filterModelOptions(options, "missing").length, 0);
  assert.equal(filterModelOptions(options, "  "), options);
});

test("filters hidden providers from the model selector", () => {
  const options = [
    { provider: "Sub2API GPT", modelId: "gpt-5.6-luna", name: "GPT-5.6 Luna" },
    { provider: "Sub2API Grok", modelId: "grok-4.5", name: "Grok 4.5" },
    { provider: "Sub2API Claude", modelId: "claude-sonnet-5", name: "Claude Sonnet 5" },
  ];

  assert.deepEqual(
    filterModelOptionsByProvider(options, new Set(["Sub2API Grok"])),
    [options[0], options[2]],
  );
  assert.deepEqual(
    filterModelOptionsByProvider(options, new Set(["Sub2API Grok"]), options[1]),
    [options[0], options[1], options[2]],
  );
});

test("caps an upward menu to the visible space above its anchor", () => {
  assert.equal(getUpwardMenuMaxHeight(343, 36), 299);
  assert.equal(getUpwardMenuMaxHeight(40, 36), 0);
});

test("a bare /mcp reaches the built-in handler while a run is active", () => {
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/mcp"), true);
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/copy"), true);
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/compact"), false);
  // Subcommands act on the session's connections and are queued like any message.
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/mcp login docs"), false);
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/mcp:1"), false);
  // The built-in list itself is unchanged: /mcp is not one of the composer's built-ins.
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/mcp"), false);
});

test("Enter on pi's built-in /mcp submits it at once; other extension commands still complete first", () => {
  const builtinMcp = { name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "temporary", origin: "top-level" } };
  const otherMcp = { ...builtinMcp, sourceInfo: { ...builtinMcp.sourceInfo, path: "/ext/mcp.ts" } };
  const copy = { name: "copy", description: "", source: "builtin", availableWhileStreaming: true };
  const compact = { name: "compact", description: "", source: "builtin" };

  assert.equal(submitsSlashCommandOnEnter("/mcp", builtinMcp, false), true);
  assert.equal(submitsSlashCommandOnEnter("/mcp", builtinMcp, true), true);
  assert.equal(submitsSlashCommandOnEnter("/mc", builtinMcp, false), false);
  assert.equal(submitsSlashCommandOnEnter("/mcp", otherMcp, false), false);
  assert.equal(submitsSlashCommandOnEnter("/deploy", { ...otherMcp, name: "deploy" }, false), false);
  // The composer's built-ins keep their rule: typed in full, and while streaming only those allowed then.
  assert.equal(submitsSlashCommandOnEnter("/copy", copy, true), true);
  assert.equal(submitsSlashCommandOnEnter("/compact", compact, false), true);
  assert.equal(submitsSlashCommandOnEnter("/compact", compact, true), false);
  assert.equal(submitsSlashCommandOnEnter("/co", copy, false), false);

  const sourceText = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(sourceText, /if \(sendShortcut && !slashMenuOpenedByButton && submitsSlashCommandOnEnter\(value, selectedCommand, isStreaming\)\) \{/);
});

function chatInputCallback(name, context) {
  const sourceText = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const source = ts.createSourceFile("ChatInput.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findCallback(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) {
      return ts.isCallExpression(node.initializer) ? node.initializer.arguments[0] : node.initializer;
    }
    return ts.forEachChild(node, findCallback);
  }
  return new Script(ts.transpileModule(findCallback(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText).runInNewContext({ composerMountedRef: { current: true }, draftKeyRef: { current: undefined }, draftIntentRef: { current: "draft-intent" }, pendingSentIntentRef: { current: null }, submittingIntentRef: { current: null }, setSubmittingIntent: () => {}, statePending: false, builtinCommandPendingRef: { current: false }, samePromptDraft, sameSubmittedDraft, releaseSubmittedDraft, getDraftPersistenceIssue: getDraftPersistenceIssue ?? (() => undefined),
    imageToDraftImage: ({ data, mimeType }) => ({ data, mimeType }), currentImageModelError: null, setDraft: () => true, setQuotes: () => {}, removePendingPrompt: async () => {},
    sameDraftKey, sessionDraftKey, remotePeer: undefined, ...context });
}

test("while a run streams, a bare /mcp opens Settings or is queued as before", async () => {
  const run = async (value, handled, { mode = "steer", images = [] } = {}) => {
    const calls = { builtin: [], prompts: [], cleared: 0 };
    const quotes = [];
    const sendQueued = chatInputCallback("sendQueued", {
      value,
      attachedImages: images,
      quotes,
      valueRef: { current: value },
      attachedImagesRef: { current: images },
      quotesRef: { current: quotes },
      withQuoteContext,
      hasStreamingMessagePayload,
      onAudioUnlock() {},
      clearInput() { calls.cleared += 1; },
      onBuiltinCommand: async () => ({ handled }),
      canRunBuiltinSlashCommandWhileStreaming,
      isBareMcpCommand,
      runBuiltinCommand: async (message) => { calls.builtin.push(message); return handled; },
      onPromptWithStreamingBehavior: (message, behavior, attached) => calls.prompts.push([message, behavior, attached?.length ?? 0]),
      onSteer() { throw new Error("slash messages are prompts"); },
      onFollowUp() { throw new Error("slash messages are prompts"); },
    });
    sendQueued(mode);
    await new Promise((resolve) => setImmediate(resolve));
    return calls;
  };

  // Owned: Settings opened, nothing queued, the handler clears the input itself.
  assert.deepEqual(await run("/mcp", true), { builtin: ["/mcp"], prompts: [], cleared: 0 });
  // Another extension's /mcp: queued exactly as before.
  assert.deepEqual(await run("/mcp", false), { builtin: ["/mcp"], prompts: [["/mcp", "steer", 0]], cleared: 1 });
  assert.deepEqual(await run("/mcp", false, { mode: "followup" }), { builtin: ["/mcp"], prompts: [["/mcp", "followUp", 0]], cleared: 1 });
  // Subcommands and a /mcp with images never reach the handler.
  assert.deepEqual(await run("/mcp login docs", true), { builtin: [], prompts: [["/mcp login docs", "steer", 0]], cleared: 1 });
  assert.deepEqual(await run("/mcp", true, { images: [{}] }), { builtin: [], prompts: [["/mcp", "steer", 1]], cleared: 1 });
  // The composer's own built-ins are unchanged.
  assert.deepEqual(await run("/copy", true), { builtin: ["/copy"], prompts: [], cleared: 0 });
});

test("handleSend lets a handled /mcp through while streaming and sends an unowned one when idle", async () => {
  const run = async (value, { isStreaming, handled }) => {
    const calls = { builtin: [], sent: [] };
    const handleSend = chatInputCallback("handleSend", {
      value,
      valueRef: { current: value },
      attachedImages: [],
      attachedImagesRef: { current: [] },
      quotes: [],
      quotesRef: { current: [] },
      withQuoteContext,
      onAudioUnlock() {},
      isStreaming,
      statePending: false,
      builtinCommandPendingRef: { current: false },
      genWriteQueueRef: { current: Promise.resolve() },
      draftAnalysis: { status: "idle" },
      draftAnalysisQuestionRef: { current: null },
      draftRewrite: { status: "idle" },
      offersBuiltinSlashCommandWhileStreaming,
      runBuiltinCommand: async (message) => { calls.builtin.push(message); return handled; },
      clearInput() {},
      onSend: (message) => calls.sent.push(message),
    });
    await handleSend();
    return calls;
  };
  assert.deepEqual(await run("/mcp", { isStreaming: true, handled: true }), { builtin: ["/mcp"], sent: [] });
  assert.deepEqual(await run("/mcp", { isStreaming: false, handled: true }), { builtin: ["/mcp"], sent: [] });
  assert.deepEqual(await run("/mcp", { isStreaming: false, handled: false }), { builtin: ["/mcp"], sent: ["/mcp"] });
  // Streaming without steer handlers keeps any other message in the composer, as before.
  assert.deepEqual(await run("/mcp login", { isStreaming: true, handled: false }), { builtin: [], sent: [] });
});

test("restores text and base64 images when editing a user message", () => {
  const message = {
    role: "user",
    content: [
      { type: "text", text: "Review this image @src/example.ts " },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
    ],
  };

  assert.equal(getUserMessageText(message), "Review this image @src/example.ts ");
  assert.deepEqual(getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/png" },
  ]);
});

test("restores legacy flat image entries when editing a user message", () => {
  const message = {
    role: "user",
    content: [
      { type: "image", data: "AQID", mimeType: "image/jpeg" },
    ],
  };

  assert.deepEqual(getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/jpeg" },
  ]);
});

test("does not restore a historical message over a pending image attachment", () => {
  assert.equal(canRestoreUserMessage("", 0, 0), true);
  assert.equal(canRestoreUserMessage("", 1, 0), false);
  assert.equal(canRestoreUserMessage("", 0, 1), false);
  assert.equal(canRestoreUserMessage("draft", 0, 0), false);
});

test("keeps @ file completion and Escape cancellation local to the composer", () => {
  assert.deepEqual(extractAtQuery("保留原文 @src/"), {
    start: 5,
    query: "src/",
    quoted: false,
  });
  assert.deepEqual(buildAtInsertText("src/components", true), {
    text: "src/components/",
    cursorOffset: "src/components/".length,
  });
  assert.deepEqual(buildAtInsertText("docs/my file.md", false), {
    text: '"docs/my file.md" ',
    cursorOffset: '"docs/my file.md" '.length,
  });
  assert.deepEqual(buildAtInsertText("docs/my dir", true, true), {
    text: '"docs/my dir/"',
    cursorOffset: '"docs/my dir/"'.length - 1,
  });

  const atMenuStart = chatInputSource.indexOf("      // @ file menu");
  const atMenuEnd = chatInputSource.indexOf('      if (e.key === "Enter"', atMenuStart);
  assert.ok(atMenuStart >= 0 && atMenuEnd > atMenuStart, "@ menu key handler should remain explicit");
  const atMenuHandler = chatInputSource.slice(atMenuStart, atMenuEnd);
  assert.match(atMenuHandler, /if \(e\.key === "Escape"\) \{[\s\S]*?setAtMenuOpen\(false\);[\s\S]*?return;/);
  assert.doesNotMatch(atMenuHandler, /setValue\(|setSelectionRange\(|setAttachedImages\(|clearDraft\(|setDraft\(/);
  assert.match(chatInputSource, /atMenuOpen && atQuery !== null && !isComposing/);
  assert.match(chatInputSource, /const before = value\.slice\(0, atQuery\.start\)/);
  assert.match(chatInputSource, /const newPos = before\.length \+ insert\.cursorOffset/);
  assert.match(chatInputSource, /const pickedText = `\$\{picked\.before\}\$\{picked\.inserted\}`;[\s\S]*?text\.slice\(0, pos\)\.startsWith\(pickedText\)/);
});

test("routes explicit @ paths through the guarded direct-child request", () => {
  assert.deepEqual(parseExplicitPathQuery("~\\"), {
    raw: "~\\",
    prefix: "~\\",
    segment: "",
    kind: "home",
    separator: "\\",
  });
  assert.match(chatInputSource, /const explicitAtPath = atQueryText !== null && isExplicitPathLikeQuery\(atQueryText\)/);
  assert.match(chatInputSource, /!explicitAtPath && atQueryText !== null && fileIndex/);
  assert.match(chatInputSource, /atQueryText\s*&& \(explicitAtPath \|\|/);
  assert.match(chatInputSource, /fileIndexRequestPath\(fetchCwd, query, hideGitIgnored\)/);
});

test("routes @ file completion through the per-project Git visibility setting", () => {
  assert.match(chatInputSource, /explorer-filter\?cwd=/);
  assert.match(chatInputSource, /EXPLORER_FILTER_CHANGED_EVENT/);
  assert.match(chatInputSource, /fileIndexRequestPath\(fetchCwd, query, hideGitIgnored\)/);
  assert.match(chatInputSource, /params\.set\("hideGitIgnored", "1"\)/);
});

test("guards visibility and file-index responses against toggles, cwd changes, and remote peers", () => {
  assert.match(chatInputSource, /explorerFilterRequestIdRef/);
  assert.match(chatInputSource, /explorerFilterAbortRef/);
  assert.match(chatInputSource, /data\.filter \?\? \(remotePeer \? null : loadStoredExplorerFilter\(fetchCwd\)\)/);
  assert.match(chatInputSource, /fileIndexRequestIdRef\.current !== requestId/);
  assert.match(chatInputSource, /serverSearchRequestIdRef\.current !== requestId/);
  assert.match(chatInputSource, /fetch\(apiPath\(fileIndexRequestPath\(fetchCwd, query, hideGitIgnored\)\), \{ signal: controller\.signal \}\)/);
});

test("restores a cleared submission using the queued React state", () => {
  let value = "failed submission";
  const updates = [
    () => "",
    (current) => mergeRestoredSubmissionText("failed submission", current),
  ];

  for (const update of updates) value = update(value);

  assert.equal(value, "failed submission");
  assert.equal(
    mergeRestoredSubmissionText("failed submission", "new draft"),
    "failed submission\n\nnew draft",
  );
  assert.equal(
    mergeRestoredSubmissionText("failed submission", "failed submission"),
    "failed submission\n\nfailed submission",
  );
});

test("keeps a failed first submission recoverable across a composer remount", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeRestoredSubmissionDraft(
    "failed submission",
    [image],
    "",
    [],
  );

  assert.deepEqual(restored, {
    value: "failed submission",
    images: [image],
  });
  assert.deepEqual(
    mergeRestoredSubmissionDraft("failed submission", [image], "new draft", []),
    {
      value: "failed submission\n\nnew draft",
      images: [image],
    },
  );
});

test("preserves duplicate image attachments when restoring a submission", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeRestoredSubmissionDraft("", [image, image], "", [image]);

  assert.deepEqual(restored.images, [image, image, image]);
});

test("keeps all recovery images and the historical edit identity in storage", () => {
  const images = Array.from({ length: 12 }, () => ({ data: "AQID", mimeType: "image/png" }));
  const restored = mergeRestoredSubmissionDraft("old", images.slice(0, 6), "new", images.slice(6));
  assert.equal(restored.images.length, 12);
  const key = "history-edit-draft";
  clearDraft(key);
  setDraft(key, { ...restored, historyEdit: { entryId: "old-entry", clientMessageId: "edit-client" } });
  assert.deepEqual(getDraft(key).historyEdit, { entryId: "old-entry", clientMessageId: "edit-client" });
  assert.equal(getDraft(key).images.length, 12);
  setDraft(key, { ...getDraft(key), historyEdit: null });
  assert.equal(getDraft(key).historyEdit, undefined);
  clearDraft(key);
});

test("does not re-trim recovered images when rebuilding the composer", () => {
  assert.doesNotMatch(chatInputSource, /function draftImagesToAttachedImages[\s\S]*?slice\(0, MAX_ATTACHED_IMAGES\)/);
  assert.match(chatInputSource, /const restoredImages = images\?\.length[\s\S]*?\[\.\.\.draftImagesToAttachedImages\(images\), \.\.\.attachedImagesRef\.current\]/);
});

test("moves a provisional new-session draft to the real session key", () => {
  const provisionalKey = "new:/tmp/rekey-test";
  const sessionKey = "session-rekey-test";
  clearDraft(provisionalKey);
  clearDraft(sessionKey);
  setDraft(provisionalKey, { value: "queued while preflight ran", images: [] });

  assert.deepEqual(rekeyDraft(provisionalKey, sessionKey), {
    value: "queued while preflight ran",
    images: [],
  });
  assert.equal(getDraft(provisionalKey), null);
  assert.deepEqual(getDraft(sessionKey), {
    value: "queued while preflight ran",
    images: [],
  });

  clearDraft(sessionKey);
});

test("rekey keeps a synchronously restored draft when React state is still empty", () => {
  const provisionalKey = "new:/tmp/rekey-race";
  const sessionKey = "session-rekey-race";
  clearDraft(provisionalKey);
  clearDraft(sessionKey);
  setDraft(provisionalKey, { value: "restored before state flush", images: [] });

  assert.deepEqual(
    rekeyDraft(provisionalKey, sessionKey, { value: "", images: [] }),
    { value: "restored before state flush", images: [] },
  );
  assert.equal(getDraft(provisionalKey), null);
  assert.deepEqual(getDraft(sessionKey), {
    value: "restored before state flush",
    images: [],
  });

  clearDraft(sessionKey);
});

test("renders the current-session automatic compaction segment beside manual compaction", () => {
  assert.match(chatInputSource, /autoCompactionEnabled/);
  assert.match(chatInputSource, /onAutoCompactionChange/);
  assert.match(chatInputSource, /chat\.autoCompaction/);
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, onCompact() {}, onAbortCompaction() {},
      autoCompactionEnabled: true, onAutoCompactionChange() {}, isCompacting: true,
      isStreaming: true, unattended: true, onUnattendedChange() {},
    })),
  );
  assert.match(html, /border:1px solid rgba\(239,68,68,0\.3\)/);
  assert.match(html, /border:1px solid rgba\(59, 130, 246, 0\.32\)/);
});

test("renders compact errors above the input as a wrapping alert", () => {
  const error = "Compaction failed: OpenAI API error (403): <html>request forbidden</html>";
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        isStreaming: false,
        compactError: error,
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Compaction failed: OpenAI API error/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
  assert.match(html, /white-space:pre-wrap/);
  assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
});

test("explains when unattended recovery stopped and awaits the user", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        continueUi: { kind: "stopped", reason: "fatal", errorText: "invalid api key" },
        unattended: true,
        onContinue() {},
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.ok(html.includes("invalid api key"));
  assert.ok(html.includes(markupText(en("chat.continueManual"))));
});

test("keeps the failure reason and single session auto-continue toggle visible while awaiting Continue without exposing the global request-retry toggle", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        continueUi: { kind: "awaiting", errorText: "CPA GPT 503: overloaded" },
        unattended: true,
        onUnattendedChange() {},
        onContinue() {},
      }),
    ),
  );

  assert.match(html, /CPA GPT 503: overloaded/);
  assert.equal(html.includes("Request retry"), false);
  assert.ok(html.includes(markupText(en("chat.unattendedOn"))));
  assert.ok(html.includes(markupText(en("chat.continueAction"))));
});

test("turns visible capability fallbacks into persisted generation options", () => {
  assert.deepEqual(getDefaultGenOptions({
    enabled: true,
    genModelId: "gpt-image-2",
    genInvalid: false,
    genSize: null,
    genResolution: null,
    genQuality: null,
    capabilities: {
      "gpt-image-2": { ratios: ["auto", "1:1"], resolutions: ["1k", "2k"], qualities: [] },
    },
  }), { size: "auto", resolution: "1k" });
});


test("does not default unsupported chat-completions options", () => {
  assert.deepEqual(getDefaultGenOptions({
    enabled: true,
    genModelId: "gemini-3.1-flash-image",
    genInvalid: false,
    genSize: "16:9",
    genResolution: "4K",
    genQuality: "high",
    capabilities: { "gemini-3.1-flash-image": { resolutions: [] } },
  }), {});
});


test("uses integer desktop/mobile composer line boxes", () => {
  assert.match(chatInputSource, /fontSize: isMobile \? 16 : 14,[\s\S]*?lineHeight: isMobile \? "26px" : "22px",/);
});

function composerMarkup(props) {
  return renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ChatInput, { onSend() {}, onAbort() {}, isStreaming: false, ...props })));
}

test("empty-session auto control does not require manual compaction and unknown is not off", () => {
  const html = composerMarkup({ onAutoCompactionChange() {}, autoCompactionEnabled: true });
  assert.doesNotMatch(html, /aria-label="(?:Compact context|压缩上下文)"/);
  assert.match(html, /aria-pressed="true"/);
  const unknown = composerMarkup({ onAutoCompactionChange() {}, autoCompactionEnabled: null });
  assert.match(unknown, /aria-busy="true"/);
  assert.doesNotMatch(unknown, /aria-pressed="false"/);
});

test("runtime settings control adapts to its label and keeps a visible retry", () => {
  const base = { onCompact() {}, onAutoCompactionChange() {}, onRetryRuntimeSettings() {} };
  const markup = [
    composerMarkup({ ...base, autoCompactionEnabled: null, runtimeSettingsRead: { status: "loading" } }),
    composerMarkup({ ...base, autoCompactionEnabled: false, runtimeSettingsRead: { status: "ready" } }),
    composerMarkup({ ...base, autoCompactionEnabled: null, runtimeSettingsRead: { status: "error", error: "HTTP 500" } }),
  ];
  for (const [index, status] of ["loading", "ready", "error"].entries()) {
    const html = markup[index];
    const at = html.indexOf(`data-state="${status}"`);
    assert.ok(at > 0);
    const tag = html.slice(html.lastIndexOf("<button", at), html.indexOf(">", at));
    assert.match(tag, /width:auto/);
    assert.doesNotMatch(tag, /width:168px/);
    assert.match(tag, /height:32px/);
    if (status === "loading") assert.match(tag, /\sdisabled=""/);
    else assert.doesNotMatch(tag, /\sdisabled=""/);
    if (status === "ready") assert.match(tag, /aria-pressed="false"/);
    if (status === "error") {
      assert.match(html, /Settings unavailable|设置读取失败/);
      assert.match(tag, /HTTP 500/);
      assert.doesNotMatch(tag, /aria-busy|aria-pressed/);
    }
  }
});

test("session state uncertainty uses a weaker retry label than a settings failure", () => {
  const html = composerMarkup({
    onCompact() {},
    onAutoCompactionChange() {},
    onRetryRuntimeSettings() {},
    autoCompactionEnabled: null,
    runtimeSettingsRead: { status: "error", kind: "session", error: "Session runtime state is unavailable" },
  });
  assert.match(html, /Automatic compaction state unavailable|暂时无法确认自动压缩状态/);
  assert.doesNotMatch(html, /Settings unavailable|设置读取失败/);
});

test("streaming model reasoning and Fast settings remain enabled until a configuration write", () => {
  const props = { isStreaming: true, model: { provider: "test", modelId: "gpt-test" }, modelList: [{ id: "gpt-test", name: "Test model", provider: "test" }], onModelChange() {}, onThinkingLevelChange() {}, fastMode: { supported: true, enabled: false, mode: "standard" }, onFastModeChange() {}, onToolPresetChange() {} };
  const html = composerMarkup(props);
  const label = ["Change reasoning level", "更改推理级别"].find((value) => html.includes(`aria-label="${value}"`));
  assert.ok(label);
  const index = html.indexOf(`aria-label="${label}"`);
  assert.ok(index > 0);
  const tag = html.slice(html.lastIndexOf("<button", index), html.indexOf(">", index));
  assert.doesNotMatch(tag, /disabled/);
  const pending = composerMarkup({ ...props, runtimeSettingsUpdating: true });
  const pi = pending.indexOf(`aria-label="${label}"`);
  assert.match(pending.slice(pending.lastIndexOf("<button", pi), pending.indexOf(">", pi)), /disabled/);
  assert.doesNotMatch(html, /aria-label="Change Fast mode"/);
  assert.doesNotMatch(html, /aria-label="Change tool preset"/);
});

test("response speed reflects the effective model default and explicit selection", () => {
  const base = { enabled: false, supported: true, ultrafastSupported: true, defaultMode: "fast" };
  for (const [mode, selected] of [
    ["standard", 0], ["fast", 1], ["ultrafast", 1], ["default", 1],
  ]) {
    const html = renderToStaticMarkup(React.createElement(I18nProvider, { initialLocale: "en" },
      React.createElement(ChatResponseSpeed, { status: { ...base, mode }, onChange() {} })
    ));
    const buttons = [...JSDOM.fragment(html).querySelectorAll('[role="group"] button')];
    assert.deepEqual(buttons.map(button => button.getAttribute("aria-pressed")), buttons.map((_, index) => String(index === selected)));
    for (const [index, button] of buttons.entries()) {
      const style = button.getAttribute("style");
      const color = style.match(/(?:^|;)color:([^;]+)/)?.[1];
      const expected = index === 0 ? (index === selected ? "var(--text)" : "var(--text-muted)")
        : "var(--warning, #f59e0b)";
      assert.equal(color, expected, `${mode}: ${button.textContent}`);
      assert.match(style, index === selected ? /background:var\(--bg-selected\)/ : /background:transparent/);
    }
    assert.equal(buttons[1].querySelector("svg")?.getAttribute("stroke"), "currentColor");
  }
});

test("the response speed menu provides only Standard and Fast", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://reader.test/" });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  const modes = [];
  const props = { onSend() {}, onThinkingLevelChange() {}, onFastModeChange: mode => modes.push(mode) };
  const render = (fastMode) => React.act(async () => root.render(React.createElement(I18nProvider, { initialLocale: "en" },
    React.createElement(ChatInput, { ...props, fastMode })
  )));
  const selector = `[aria-label="${en("chat.changeReasoningLabel")}"]`;
  const click = target => React.act(async () => target.click());
  const group = () => container.querySelector(`[role="group"][aria-label="${en("chat.responseSpeed")}"]`);
  const speeds = () => [...group().querySelectorAll("button")];
  const labels = () => speeds().map(button => button.textContent.trim());
  try {
    const compatible = { mode: "default", enabled: false, supported: true, ultrafastSupported: true, defaultMode: "standard" };
    await render(compatible);
    await click(container.querySelector(`button${selector}`));
    assert.deepEqual(labels(), ["Standard", "Fast"]);
    await click(speeds()[1]);
    assert.deepEqual(modes, ["fast"]);
    await render({ ...compatible, mode: "ultrafast" });
    await click(container.querySelector(`button${selector}`));
    assert.equal(speeds()[1].getAttribute("aria-pressed"), "true");
    await click(speeds()[0]);
    assert.deepEqual(modes, ["fast", "standard"]);
    await render({ ...compatible, mode: "standard" });
    await click(container.querySelector(`button${selector}`));
    assert.equal([...container.querySelectorAll("button")].some(button => button.textContent.trim() === en("chat.fastModeUseModelDefault")), false);
    assert.deepEqual(modes, ["fast", "standard"]);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("user draft injection focuses committed value and explicitly selects its final character", () => {
  const effect = chatInputSource.slice(chatInputSource.indexOf("    const pending = pendingDraftFocusRef.current;"), chatInputSource.indexOf("  useImperativeHandle(ref"));
  assert.match(effect, /!sameDraftKey\(pending.key, draftKey\) \|\| pending.value !== value/);
  assert.match(effect, /ta.focus\(\)/);
  assert.match(effect, /ta.setSelectionRange\(ta.value.length, ta.value.length\)/);
  assert.match(effect, /resizeChatInput\(ta, true\)/);
});

test("keeps the final line visible when a max-height draft receives a newline", () => {
  assert.match(chatInputSource, /const CHAT_INPUT_MAX_HEIGHT = 200/);
  assert.match(chatInputSource, /function resizeChatInput\(textarea: HTMLTextAreaElement, keepCaretVisible = false\)/);
  assert.match(chatInputSource, /textarea\.style\.height = `\$\{Math\.min\(textarea\.scrollHeight, chatInputMaxHeight\(textarea\)\)\}px`/);
  assert.match(chatInputSource, /maxHeight: isMobile \? 200 : "max\(200px, calc\(var\(--app-viewport-height, 100dvh\) \* 0\.3\)\)"/);
  assert.match(chatInputSource, /if \(keepCaretVisible && textarea\.selectionStart === textarea\.value\.length\)\s*\{[\s\S]*?textarea\.scrollTop = textarea\.scrollHeight/);
  assert.match(chatInputSource, /resizeChatInput\(ta, ta\.selectionStart === ta\.value\.length\)/);
  assert.match(chatInputSource, /resizeChatInput\(currentTextarea, cursor >= currentTextarea\.value\.length\)/);
});

test("resets fieldset sizing so long queued text cannot widen the composer", () => {
  const fieldset = chatInputSource.match(/<fieldset\s+disabled=\{builtinCommandPending\}[\s\S]*?style=\{\{([\s\S]*?)\}\}\s*>/);
  assert.ok(fieldset, "the composer should use a fieldset wrapper");
  assert.match(fieldset[1], /boxSizing:\s*"border-box"/);
  assert.match(fieldset[1], /width:\s*"100%"/);
  assert.match(fieldset[1], /minWidth:\s*0/);
  assert.match(fieldset[1], /margin:\s*0/);
  assert.match(fieldset[1], /border:\s*0/);

  const content = chatInputSource.match(/<div style=\{\{ maxWidth: constrainWidth[\s\S]*?\}\}>/);
  assert.ok(content, "the composer content wrapper should be width constrained");
  assert.match(content[0], /width:\s*"100%"/);
  assert.match(content[0], /minWidth:\s*0/);
  assert.match(chatInputSource, /textOverflow:\s*"ellipsis", whiteSpace:\s*"nowrap"/);
});

test("auto-compaction draft preference survives typing and remount without messages", () => {
  const key = "auto-only-draft-test";
  clearDraft(key);
  setDraft(key, { value: "", images: [], autoCompactionEnabled: false });
  assert.equal(getDraft(key).autoCompactionEnabled, false);
  setDraft(key, { value: "next", images: [] });
  assert.equal(getDraft(key).autoCompactionEnabled, false);
  rekeyDraft(key, key + ":promoted");
  assert.equal(getDraft(key + ":promoted").autoCompactionEnabled, false);
  clearDraft(key + ":promoted");
});

test("custom prompt details expose an edit action and preserve prompt fields", () => {
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(SlashCommandDetailsDialog, {
      command: {
        name: "越查越多，还是越修越错？",
        description: "简要用途",
        promptDescription: "原始描述",
        source: "customPrompt",
        promptId: "prompt-1",
        content: "检查并分析问题。",
        order: 0,
      },
      content: "检查并分析问题。",
      loading: false,
      error: null,
      onClose() {},
      dialogRef: React.createRef(),
    }),
  ));

  assert.match(html, /aria-label="Edit Prompt"/);
  assert.match(html, /检查并分析问题。/);
  assert.match(slashDetailsSurfaceSource, /method: "POST"/);
  assert.match(slashDetailsSurfaceSource, /id: prompt\.id/);
  assert.match(slashDetailsSurfaceSource, /CUSTOM_PROMPTS_CHANGED_EVENT/);
});

test("keeps prompt editor clicks inside the slash detail outside-click boundary", () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>");
  const dialog = dom.window.document.createElement("div");
  const dialogChild = dom.window.document.createElement("button");
  const editor = dom.window.document.createElement("div");
  editor.dataset.customPromptEditor = "";
  const editorChild = dom.window.document.createElement("textarea");
  const outside = dom.window.document.createElement("div");
  dialog.append(dialogChild);
  editor.append(editorChild);
  dom.window.document.body.append(dialog, editor, outside);

  assert.equal(isSlashDetailInteractionTarget(dialog, dialog), true);
  assert.equal(isSlashDetailInteractionTarget(dialogChild, dialog), true);
  assert.equal(isSlashDetailInteractionTarget(editorChild, dialog), true);
  assert.equal(isSlashDetailInteractionTarget(outside, dialog), false);
  dom.window.close();
});

test("custom prompt editor closes cleanly or asks how to handle unsaved edits", () => {
  assert.match(chatInputSource, /!isSlashDetailInteractionTarget\(e\.target, slashDetailDialogRef\.current\)/);
  assert.match(slashDetailsSurfaceSource, /onMouseDown=\{\(event\) => event\.stopPropagation\(\)\}/);
  assert.match(slashDetailsSurfaceSource, /data-custom-prompt-editor/);
  assert.match(slashDetailsSurfaceSource, /event\.target === event\.currentTarget\) requestClose\(\)/);
  assert.match(slashDetailsSurfaceSource, /const hasChanges = formTitle !== initialValue\.title[\s\S]*formContent !== initialValue\.content/);
  assert.match(slashDetailsSurfaceSource, /if \(hasChanges\) setConfirmClose\(true\);\s*else onClose\(\)/);
  assert.match(slashDetailsSurfaceSource, /settings\.continueEditing/);
  assert.match(slashDetailsSurfaceSource, /settings\.discardAndClose/);
  assert.match(slashDetailsSurfaceSource, /settings\.saveAndClose/);
});

test("opens slash command details as an independent modal, not an inserted card", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SlashCommandDetailsDialog, {
        command: { name: "honcho:sync", description: "sync", source: "extension", sourceInfo: { path: "/x/y.md" } },
        content: "Clear cached long-term memory",
        loading: false,
        error: null,
        onClose() {},
        dialogRef: React.createRef(),
      }),
    ),
  );

  // A real overlay with its own close button and modal semantics.
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /position:fixed/);
  assert.match(html, /Clear cached long-term memory/);
  assert.match(html, /\/x\/y\.md/);
  assert.doesNotMatch(html, /aria-label="Edit Prompt"/);
  // Escape is owned by the modal in the capture phase, so it cannot reach the
  // global handler that stops a running agent.
  assert.match(slashDetailsSurfaceSource, /window\.addEventListener\("keydown", onKeyDown, true\)/);
  assert.match(slashDetailsSurfaceSource, /event\.stopPropagation\(\)/);
  assert.match(slashDetailsSurfaceSource, /tabIndex=\{-1\}/);
  assert.match(slashDetailsSurfaceSource, /createPortal\(surface, document\.body\)/);
  assert.match(chatInputSource, /slashDetailCommand && !embeddedInParent/);
  // The command list itself no longer carries the details body.
  const listBody = chatInputSource.slice(
    chatInputSource.indexOf('flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: 10'),
    chatInputSource.indexOf("{!slashCommandsLoading && displayedSlashCommands.length === 0 ? ("),
  );
  assert.doesNotMatch(listBody, /slashDetailContent/);
});

test("lets the host drop a centered composer when an upward menu opens", () => {
  assert.match(chatInputSource, /onUpwardMenuOpenChange\?\.\(upwardMenuOpen\)/);
  assert.match(chatInputSource, /const upwardMenuOpen = slashMenuOpen \|\| atMenuOpen \|\| historyMenuOpen \|\| argumentCompletion\.visible;/);
  const chatWindowSource = chatWindowSourceForTest;
  assert.match(chatWindowSource, /onUpwardMenuOpenChange=\{setComposerMenuOpen\}/);
  assert.match(chatWindowSource, /composerMenuOpen \? "justify-end pb-4 pt-2" : "justify-center py-8"/);
});

test("only the chat composer offers saving a default model or reasoning level", () => {
  const chatInputSource = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const agentsConfigSource = readFileSync(new URL("./AgentsConfig.tsx", import.meta.url), "utf8");
  assert.match(chatInputSource, /<SelectorRow[\s\S]*?isDefault: defaultModel\?\.provider === opt\.provider[\s\S]*?onSetDefaultModel\(opt\.provider, opt\.modelId\)/);
  // "auto" means "use the default", so it never gets a star of its own.
  assert.match(chatInputSource, /star=\{onSetDefaultThinkingLevel && lvl !== "auto"/);
  // A subagent profile's model is not the default for new chats.
  assert.doesNotMatch(agentsConfigSource, /onSetDefault/);
});

test("selector rows keep the default star and the floating save button in one gutter", async () => {
  const { SelectorRow } = await jiti.import("./SelectorRow.tsx");
  const star = (isDefault) => ({ isDefault, saveLabel: "Save as default", defaultLabel: "Default", onSave: () => {} });
  const row = (props) => renderToStaticMarkup(React.createElement(SelectorRow, {
    active: false,
    onSelect: () => {},
    ...props,
  }, "Alpha"));

  const savable = row({ star: star(false) });
  assert.match(savable, /role="option"/);
  assert.match(savable, /aria-label="Save as default"/);
  // Hidden until hover or focus, but kept out of the row's text by the gutter.
  assert.match(savable, /opacity:0/);
  assert.match(savable, /tabindex="-1"/);
  assert.match(savable, /padding:7px 36px 7px 12px/);
  assert.doesNotMatch(savable, /aria-label="Default"/);

  // The default row shows a static marker in the same spot and no button.
  const saved = row({ star: star(true) });
  assert.match(saved, /role="img" aria-label="Default"/);
  assert.match(saved, /fill="currentColor"/);
  assert.doesNotMatch(saved, /Save as default/);

  const plain = row({});
  assert.doesNotMatch(plain, /Save as default|aria-label="Default"/);
  assert.match(plain, /padding:7px 12px/);
  // Rows without a star still line up with starred ones in the same menu.
  assert.match(row({ gutter: true }), /padding:7px 36px 7px 12px/);

  const active = row({ active: true });
  assert.match(active, /aria-selected="true"/);
  assert.doesNotMatch(active, /border-left/);
});


test("renders slash detail Markdown safely with remote file-image context", () => {
  // The detail surface must be owned by the document-level modal host so an
  // embedded Reader cannot trap the backdrop inside the right-hand iframe.
  assert.match(slashDetailsSurfaceSource, /createPortal\(surface, document\.body\)/);
  assert.match(slashDetailsSurfaceSource, /position: "fixed"/);
  assert.match(slashDetailsSurfaceSource, /data-slash-command-details-backdrop/);
  const content = "# Review\n\n- [docs](https://example.com/docs)\n\n```ts\nconst value = 1;\n```\n\n<details><summary>More</summary>Extra detail</details>\n\n![result](/safe/result.png)\n\n<script>alert(1)</script>\n[unsafe](javascript:alert(1))";
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(SlashCommandDetailsDialog, {
      command: { name: "review", source: "extension", sourceInfo: { path: "/safe/review.md" } },
      content, loading: false, error: null, onClose() {}, dialogRef: React.createRef(),
      cwd: "/safe", sessionId: "synthetic-detail-session", remotePeer: "synthetic-peer",
    })));
  assert.match(html, /<h1 data-heading-anchor="review"[^>]*>Review<\/h1>/);
  assert.match(html, /<li><a [^>]*href="https:\/\/example\.com\/docs"/);
  assert.match(html, /markdown-code-block/);
  assert.match(html, /<details><summary>More<\/summary>/);
  assert.match(html, /\/safe\/review\.md/);
  assert.match(html, /synthetic-peer/);
  assert.match(html, /synthetic-detail-session/);
  assert.doesNotMatch(html, /<script|javascript:/);
});

test('a pending built-in runs once and never clears a newer draft or new attachment', async () => {
  let resolve;
  let calls = 0, clears = 0;
  const context = {
    attachedImagesRef: { current: [] },
    valueRef: { current: '/mcp' },
    builtinCommandPendingRef: { current: false },
    setBuiltinCommandPending() {},
    canClearBuiltinCommandInput: canClearBuiltinCommandInput,
    clearInput() { clears++; },
    onBuiltinCommand() { calls++; return new Promise(r => { resolve = r; }); },
  };
  const run = chatInputCallback('runBuiltinCommand', context);
  const first = run('/mcp');
  assert.equal(await run('/mcp'), true);
  assert.equal(calls, 1);
  context.valueRef.current = 'edited during response';
  resolve({ handled: true });
  assert.equal(await first, true);
  assert.equal(clears, 0);
  assert.equal(context.builtinCommandPendingRef.current, false);
  context.valueRef.current = '/mcp';
  const second = run('/mcp');
  context.attachedImagesRef.current = [{}];
  resolve({ handled: true });
  await second;
  assert.equal(clears, 0);
  assert.equal(await run('/mcp'), false);
});

test('built-in RPC errors keep the draft and release the pending lock', async () => {
  let clears = 0;
  const context = {
    attachedImagesRef: { current: [] }, valueRef: { current: '/session' },
    builtinCommandPendingRef: { current: false }, setBuiltinCommandPending() {},
    canClearBuiltinCommandInput: canClearBuiltinCommandInput,
    clearInput() { clears++; }, onBuiltinCommand: async () => { throw new Error('synthetic RPC failure'); },
  };
  const run = chatInputCallback('runBuiltinCommand', context);
  await assert.rejects(run('/session'), /synthetic RPC failure/);
  assert.equal(context.builtinCommandPendingRef.current, false);
  assert.equal(clears, 0);
});

test('native list continuation ends an empty item and ignores IME confirmations', () => {
  let prevented = 0;
  const commands = [];
  const ta = { value: '- first\n- ', selectionStart: 10, selectionEnd: 10, setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; } };
  const handler = chatInputCallback('continueList', {
    ta, getMarkdownListEdit,
    document: { execCommand(...args) { commands.push(args); } },
  });
  handler({ inputType: 'insertLineBreak', isComposing: true, preventDefault() { prevented++; } });
  assert.equal(commands.length, 0);
  handler({ inputType: 'insertLineBreak', isComposing: false, preventDefault() { prevented++; } });
  assert.equal(prevented, 1);
  assert.equal(ta.selectionStart, 8);
  assert.equal(ta.selectionEnd, 10);
  assert.deepEqual(commands, [['delete', false, '']]);
});

test('explicit newline and Shift Enter use the full edit range for list termination', () => {
  const ta = { value: '1. first\n2. ', selectionStart: 12, selectionEnd: 12 };
  let next, caret;
  const context = {
    textareaRef: { current: ta }, valueRef: { current: ta.value }, getMarkdownListEdit,
    insertAtSelection: insertAtSelection,
    setValue(value) { next = value; }, setSlashCaret(value) { caret = value; },
    setHistoryMenuOpen() {}, updateAtQuery() {}, requestAnimationFrame() {},
  };
  chatInputCallback('insertNewline', context)();
  assert.equal(next, '1. first\n');
  assert.equal(caret, 9);
  ta.value = '```\n- code'; ta.selectionStart = ta.value.length; ta.selectionEnd = ta.value.length;
  chatInputCallback('insertNewline', context)();
  assert.equal(next, '```\n- code\n');
});

test('slash detail Escape preserves IME and gives an image modal its own Escape', () => {
  // The detail surface owns Escape in its capture listener. Keep the
  // assertions against the shared surface source so moving the modal out of
  // ChatInput cannot silently make the composer handler the owner again.
  assert.match(slashDetailsSurfaceSource, /event\.key !== "Escape" \|\| event\.defaultPrevented/);
  assert.match(slashDetailsSurfaceSource, /event\.stopPropagation\(\)/);
  assert.match(slashDetailsSurfaceSource, /event\.isComposing \|\| event\.keyCode === 229/);
  assert.match(slashDetailsSurfaceSource, /data-image-preview-close-controls/);
  assert.match(slashDetailsSurfaceSource, /data-file-viewer-modal/);
  assert.match(fileViewerModalSource, /data-file-viewer-modal/);
  assert.match(slashDetailsSurfaceSource, /onClose\(\)/);
});


test("an unowned MCP command queues its captured message without clearing a newer draft", async () => {
  const images = [];
  let resolve, cleared = 0;
  const sent = [];
  const context = {
    value: "/mcp", attachedImages: images, quotes: [],
    valueRef: { current: "/mcp" }, attachedImagesRef: { current: images },
    quotesRef: { current: [] }, withQuoteContext, hasStreamingMessagePayload,
    onAudioUnlock() {}, onBuiltinCommand() {},
    canRunBuiltinSlashCommandWhileStreaming, isBareMcpCommand,
    runBuiltinCommand: () => new Promise(r => { resolve = r; }),
    clearInput() { cleared++; },
    onPromptWithStreamingBehavior: (...args) => sent.push(args),
    onSteer() {}, onFollowUp() {},
  };
  chatInputCallback("sendQueued", context)("steer");
  context.valueRef.current = "new draft";
  resolve(false);
  await new Promise(r => setImmediate(r));
  assert.equal(sent[0][0], "/mcp");
  assert.equal(sent[0][1], "steer");
  assert.equal(cleared, 0);
});

test("streaming queue controls count text, images, and selected quotes", () => {
  assert.equal(hasStreamingMessagePayload("", 0, 0), false);
  assert.equal(hasStreamingMessagePayload("continue", 0, 0), true);
  assert.equal(hasStreamingMessagePayload("", 1, 0), true);
  assert.equal(hasStreamingMessagePayload("", 0, 1), true);
});

test("queues selected conversation without typed text", () => {
  const quotes = [{ id: "quote-1" }];
  const images = [];
  let cleared = 0;
  let clearedQuotes;
  let sent;
  const context = {
    value: "", attachedImages: images, quotes,
    valueRef: { current: "" }, attachedImagesRef: { current: images }, quotesRef: { current: quotes },
    withQuoteContext,
    hasStreamingMessagePayload,
    onAudioUnlock() {},
    clearInput() { cleared++; },
    setQuotes(value) { clearedQuotes = typeof value === "function" ? value(quotes) : value; },
    formatQuoteItemsToMarkdown(items, translate) {
      assert.deepEqual(items, quotes);
      assert.equal(translate, en);
      return "> selected conversation";
    },
    t: en,
    onBuiltinCommand: null,
    onPromptWithStreamingBehavior: null,
    onSteer(...args) { sent = args; },
    onFollowUp() {},
  };
  chatInputCallback("sendQueued", context)("steer");
  assert.deepEqual(sent, ["> selected conversation", undefined]);
  assert.equal(cleared, 1);
  assert.ok(Array.isArray(clearedQuotes));
  assert.deepEqual(Array.from(clearedQuotes), []);
});

test("queued admission keeps quotes when the draft cannot be cleared", async () => {
  const quotes = [{ id: "quote-1", text: "quoted" }], images = [];
  const quotesRef = { current: quotes };
  let visibleQuotes = quotes;
  const context = {
    value: "question", valueRef: { current: "question" }, attachedImages: images, attachedImagesRef: { current: images },
    quotes, quotesRef, setQuotes: value => { visibleQuotes = value; }, hasStreamingMessagePayload, withQuoteContext,
    formatQuoteItemsToMarkdown: () => "> quoted", t: en, onAudioUnlock() {},
    clearInput: () => false, onBuiltinCommand: null, onPromptWithStreamingBehavior: null,
    onSteer: async () => true, onFollowUp() {},
  };
  chatInputCallback("sendQueued", context)("steer");
  await nextTurn();
  assert.equal(visibleQuotes, quotes);
  assert.equal(quotesRef.current, quotes);
});

test("queued admission removes only the sent quotes, preserving edits and other sessions", async () => {
  for (const outcome of ["accepted", "rejected", "switched"]) {
    const submitted = { id: "old", text: "sent" }, newer = { id: "new", text: "new" };
    const quotes = [submitted], images = [], quotesRef = { current: quotes };
    const draftKeyRef = { current: sessionDraftKey("original") }, response = deferred();
    let visibleQuotes = quotes, clears = 0;
    const context = {
      value: "question", valueRef: { current: "question" }, attachedImages: images, attachedImagesRef: { current: images },
      quotes, quotesRef, draftKeyRef, sameDraftKey, hasStreamingMessagePayload, withQuoteContext,
      formatQuoteItemsToMarkdown: () => "> sent", t: en, onAudioUnlock() {},
      setQuotes(update) { visibleQuotes = typeof update === "function" ? update(visibleQuotes) : update; },
      clearInput() { clears++; }, onBuiltinCommand: null, onPromptWithStreamingBehavior: null,
      onSteer: () => response.promise, onFollowUp() {},
    };
    chatInputCallback("sendQueued", context)("steer");
    visibleQuotes = [submitted, newer];
    quotesRef.current = visibleQuotes;
    context.valueRef.current = "new text";
    if (outcome === "switched") draftKeyRef.current = sessionDraftKey("other");
    response.resolve(outcome !== "rejected");
    await nextTurn();
    assert.deepEqual(Array.from(visibleQuotes), outcome === "accepted" ? [newer] : [submitted, newer]);
    assert.equal(clears, 0);
  }
});

test("keeps the submitted draft until admission and preserves it on rejection", async () => {
  for (const status of ["confirmed", "rejected", "unknown"]) {
    const response = deferred();
    const images = [];
    const quotes = [];
    let clears = 0;
    const context = {
      value: "submitted", valueRef: { current: "submitted" }, attachedImages: images, attachedImagesRef: { current: images },
      quotes, quotesRef: { current: quotes }, draftKeyRef: { current: "new:/durable-admission" },
      draftIntentRef: { current: "intent" }, composerMountedRef: { current: true },
      statePending: false, builtinCommandPendingRef: { current: false }, isStreaming: false,
      runBuiltinCommand: async () => false, withQuoteContext, onAudioUnlock() {},
      draftAnalysis: { status: "idle" }, draftRewrite: { status: "idle" }, setDraft: () => true,
      getDraftPersistenceIssue: () => undefined, samePromptDraft, sameSubmittedDraft, releaseSubmittedDraft, clearInput: () => { clears += 1; },
      onSend: () => response.promise, t: en,
    };
    const sending = chatInputCallback("handleSend", context)();
    await Promise.resolve();
    assert.equal(clears, 0, "the draft remains until the submission is admitted");
    response.resolve({ status });
    await sending;
    assert.equal(clears, status === "confirmed" ? 1 : 0, status);
  }
});

test("a submitted draft does not reappear after a same-intent storage conflict", async (t) => {
  const previous = globalThis.localStorage;
  const key = "new:/submitted-metadata-conflict";
  const storageKey = `pi-web-draft:${key}`;
  const values = new Map();
  globalThis.localStorage = {
    getItem: name => values.get(name) ?? null,
    setItem: (name, value) => values.set(name, String(value)),
    removeItem: name => values.delete(name),
  };
  t.after(() => {
    clearDraft(key);
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  });
  const value = "already submitted";
  const intentId = "submitted-intent";
  assert.equal(setDraft(key, { value, images: [], intentId }), true);
  values.set(storageKey, JSON.stringify({ value, images: [], intentId, autoCompactionEnabled: true }));

  let visible = value;
  let dispatched = 0;
  const valueRef = { current: value };
  const draftKeyRef = { current: key };
  const draftIntentRef = { current: intentId };
  const clearInput = chatInputCallback("clearInput", {
    crypto: { randomUUID: () => "next-intent" }, draftIntentRef, valueRef, draftKey: key, draftKeyRef,
    setValue: next => { visible = next; }, setSlashMenuOpenedByButton() {}, setSlashCaret() {},
    resetDraftPromptTools() {}, setAtQuery() {}, setHistoryMenuOpen() {},
    clearDraft, clearImages() {}, textareaRef: { current: null },
  });
  const send = chatInputCallback("handleSend", {
    value, valueRef, attachedImages: [], attachedImagesRef: { current: [] }, quotes: [], quotesRef: { current: [] },
    draftKeyRef, draftIntentRef, statePending: false, builtinCommandPendingRef: { current: false },
    isStreaming: false, runBuiltinCommand: async () => false, withQuoteContext, onAudioUnlock() {},
    draftAnalysis: { status: "idle" }, draftRewrite: { status: "idle" }, setDraft, getDraftPersistenceIssue, samePromptDraft, sameSubmittedDraft, releaseSubmittedDraft, clearInput,
    onSend: async () => { dispatched += 1; return { status: "confirmed", sessionId: "fixture" }; }, t: en,
  });
  await send();
  const durable = JSON.parse(values.get(storageKey) ?? "null");
  if (dispatched === 0) assert.equal(visible, value, "an unsafe submission remains editable");
  else assert.ok(!durable || durable.intentId !== intentId || durable.value !== value, "confirmed text must not be restored as a new draft");
});

test("queues a message with only an attached image", () => {
  const images = [{ data: "AQID", mimeType: "image/png" }];
  const quotes = [];
  let cleared = 0;
  let sent;
  const context = {
    value: "", attachedImages: images, quotes,
    valueRef: { current: "" }, attachedImagesRef: { current: images }, quotesRef: { current: quotes },
    withQuoteContext,
    hasStreamingMessagePayload,
    onAudioUnlock() {},
    clearInput() { cleared++; },
    onBuiltinCommand: null,
    onPromptWithStreamingBehavior: null,
    onSteer() { assert.fail("followup must not steer"); },
    onFollowUp(...args) { sent = args; },
  };
  chatInputCallback("sendQueued", context)("followup");
  assert.deepEqual(sent, ["", images]);
  assert.equal(cleared, 1);
});

test("a repeated click while the first queued message awaits admission is ignored", async () => {
  const images = [], quotes = [], response = deferred(), sent = [];
  const context = {
    value: "question", valueRef: { current: "question" }, attachedImages: images, attachedImagesRef: { current: images },
    quotes, quotesRef: { current: quotes }, hasStreamingMessagePayload, withQuoteContext, onAudioUnlock() {},
    submittingIntentRef: { current: null }, setSubmittingIntent() {},
    clearInput() {}, onBuiltinCommand: null, onPromptWithStreamingBehavior: null,
    onSteer: (...args) => { sent.push(args); return response.promise; }, onFollowUp() {},
  };
  const sendQueued = chatInputCallback("sendQueued", context);
  sendQueued("steer"); sendQueued("steer"); sendQueued("steer");
  assert.equal(sent.length, 1);
  response.resolve(true);
  await nextTurn();
  assert.equal(context.submittingIntentRef.current, null);
  sendQueued("steer");
  assert.equal(sent.length, 2);
});

test("handleSend ignores a repeated click for the same draft until the send settles", async () => {
  const response = deferred(), sent = [], states = [];
  const handleSend = chatInputCallback("handleSend", {
    value: "hello", attachedImages: [], quotes: [], valueRef: { current: "hello" }, attachedImagesRef: { current: [] }, quotesRef: { current: [] },
    draftAnalysis: { status: "idle" }, draftRewrite: { status: "idle" }, isStreaming: false, statePending: false,
    builtinCommandPendingRef: { current: false }, onAudioUnlock() {}, runBuiltinCommand: async () => false,
    offersBuiltinSlashCommandWhileStreaming, withQuoteContext, formatQuoteItemsToMarkdown: () => "", t: en, clearInput: () => true,
    setSubmittingIntent: (value) => states.push(value),
    onSend: (...args) => { sent.push(args); return response.promise; },
  });
  const first = handleSend();
  await nextTurn();
  await handleSend();
  assert.equal(sent.length, 1);
  response.resolve({ status: "unknown", reason: "transport" });
  await first;
  assert.deepEqual(states, ["draft-intent", null]);
});

test("streaming queue ignores the same draft while idle handleSend awaits admission and clears stale /mcp queues", async () => {
  const response = deferred(), sent = [], queued = [];
  const shared = {
    value: "hello", attachedImages: [], quotes: [], valueRef: { current: "hello" }, attachedImagesRef: { current: [] }, quotesRef: { current: [] },
    draftKeyRef: { current: sessionDraftKey("s") }, draftIntentRef: { current: "draft-intent" },
    submittingIntentRef: { current: null }, setSubmittingIntent() {},
    statePending: false, builtinCommandPendingRef: { current: false }, onAudioUnlock() {},
    hasStreamingMessagePayload, offersBuiltinSlashCommandWhileStreaming, canRunBuiltinSlashCommandWhileStreaming, isBareMcpCommand,
    withQuoteContext, formatQuoteItemsToMarkdown: () => "", t: en, clearInput: () => true,
    draftAnalysis: { status: "idle" }, draftRewrite: { status: "idle" }, isStreaming: false,
    runBuiltinCommand: async () => false,
    onSend: (...args) => { sent.push(args); return response.promise; },
    onBuiltinCommand: null, onPromptWithStreamingBehavior: null,
    onSteer: (...args) => { queued.push(args); return true; }, onFollowUp() {},
  };
  const first = chatInputCallback("handleSend", shared)();
  await nextTurn();
  chatInputCallback("sendQueued", { ...shared, isStreaming: true })("steer");
  assert.equal(sent.length, 1);
  assert.equal(queued.length, 0);
  response.resolve({ status: "rejected", reason: "busy" });
  await first;

  const mcpCheck = deferred(), mcpQueued = [];
  const mcpContext = {
    ...shared, value: "/mcp", valueRef: { current: "/mcp" }, draftIntentRef: { current: "mcp-intent" },
    submittingIntentRef: { current: null }, onBuiltinCommand: () => true,
    runBuiltinCommand: () => mcpCheck.promise,
    onPromptWithStreamingBehavior: (...args) => mcpQueued.push(args),
  };
  chatInputCallback("sendQueued", mcpContext)("steer");
  mcpContext.draftIntentRef.current = "newer-intent";
  mcpCheck.resolve(false);
  await nextTurn();
  assert.equal(mcpQueued.length, 0);
});

test("ChatInput disables repeated sends and streaming queue clicks while a submission is in flight", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://reader.test/" });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    CustomEvent: dom.window.CustomEvent, requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: id => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  const inputRef = React.createRef();
  let steerDeferred = deferred(), idleDeferred = deferred(), idleDurable = null;
  const steerCalls = [], idleCalls = [];
  const render = (props = {}) => React.act(async () => root.render(React.createElement(I18nProvider, { initialLocale: "en" },
    React.createElement(ChatInput, {
      ref: inputRef, onSend: (...args) => { idleCalls.push(args); idleDurable = args[4]; return idleDeferred.promise; },
      onAbort() {}, onSteer: (...args) => { steerCalls.push(args); return steerDeferred.promise; },
      onFollowUp: async () => true, isStreaming: false, ...props,
    })
  )));
  try {
    await render({ isStreaming: true });
    await React.act(async () => { inputRef.current.insertIfEmpty("queued prompt"); });
    const textarea = () => container.querySelector("textarea");
    const steerBtn = () => [...container.querySelectorAll("button")].find(b => b.textContent.includes(en("chat.steer")));
    assert.equal(textarea().value, "queued prompt");
    assert.equal(steerBtn().disabled, false);
    await React.act(async () => {
      steerBtn().click(); steerBtn().click(); steerBtn().click();
      textarea().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.equal(steerCalls.length, 1);
    assert.equal(steerBtn().disabled, true);
    assert.equal(steerBtn().style.cursor, "not-allowed");
    await React.act(async () => { steerDeferred.resolve(true); await nextTurn(); });
    assert.equal(textarea().value, "");

    await render({ isStreaming: false });
    await React.act(async () => { inputRef.current.insertIfEmpty("idle prompt"); });
    const sendBtn = () => container.querySelector(`button[aria-label="${en("chat.send")}"]`);
    assert.equal(sendBtn().disabled, false);
    await React.act(async () => { sendBtn().click(); sendBtn().click(); });
    assert.equal(idleCalls.length, 1);
    assert.equal(sendBtn().disabled, true);
    assert.equal(sendBtn().style.cursor, "not-allowed");
    await render({ isStreaming: true });
    assert.equal(steerBtn().disabled, true);
    await React.act(async () => { steerBtn().click(); });
    assert.equal(steerCalls.length, 1);
    await React.act(async () => { idleDurable(); idleDeferred.resolve({ status: "confirmed", sessionId: "s" }); await nextTurn(); });
    assert.equal(textarea().value, "");
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
