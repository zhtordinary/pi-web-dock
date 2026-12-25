import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import * as queue from "../lib/extension-ui-queue.ts";
import { isBlockingExtensionUiRequest } from "../lib/browser-notifications.ts";
import { getToolNamesForPreset } from "../lib/tool-presets.ts";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const chatWindow = await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
function section(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing production section: ${start}`);
  return source.slice(from, to);
}
const callbacks = [
  section("  const respondToExtensionUi = useCallback", "  const addNotice = useCallback"),
  section("  const handleExtensionUiRequest = useCallback", "  const settleUiStage = useCallback"),
  section("  const handleAgentEvent = useCallback", "  handleAgentEventRef.current = handleAgentEvent"),
  section("  const handleToolPresetChange = useCallback", "  const scrollUserMsgToTop = useCallback"),
].join("\n");
const runtimeOwnerEffect = section("  const runtimeUiOwnerRef = useRef", "  const cancelEventStreamGrace = useCallback");
const projection = section("  const extensionDialog = extensionDialogs[0]", "  return {");
const plain = (value) => structuredClone(value);
const ids = (values) => Array.from(values, (value) => value.id);
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture({ toolsResult = {} } = {}) {
  const state = { dialogs: [], headers: [], footers: [], commands: [], effects: [], errors: [], attention: [], preferences: [], presets: [], notices: [] };
  let command = async (sid, input) => input.type === "set_tools" ? toolsResult : {};
  const noop = () => {};
  const ctx = {
    ...queue, isBlockingExtensionUiRequest, getToolNamesForPreset, AbortSignal,
    useCallback: (callback) => callback, opts: {}, console: { error: (...args) => state.errors.push(args) },
    sessionIdRef: { current: "s" }, sessionPropIdRef: { current: "s" }, sessionHookMountedRef: { current: true }, remotePeerRef: { current: null }, openingBootstrapRef: { current: null },
    syncServerUnattendedRef: { current: async () => {} }, ensuringNewSessionRef: { current: null }, sessionToolsPinnedRef: { current: false },
    stateRunRevisionRef: { current: 0 }, currentAgentRunIdRef: { current: "previous-run" }, rpcPromptPendingRef: { current: false },
    activeToolIdsRef: { current: new Set() }, toolEventRevisionRef: { current: 0 }, setActiveToolResults: noop, setAgentPhase: noop,
    pendingSessionLoadRef: { current: null },
    setExtensionDialogs(update) {
      state.dialogs = typeof update === "function" ? update(state.dialogs) : update;
      state.effects.push(["dialogs", ids(state.dialogs)]);
    },
    onAttentionNeeded: (request) => state.attention.push(request.id),
    markSessionDialogInteracted: (sid) => state.effects.push(["interacted", sid]),
    sendAgentCommandR: async (sid, input) => {
      state.commands.push([sid, plain(input)]);
      return command(sid, input);
    },
    loadAgentState: async () => ({}), restoreLoadedRunState: noop, closeEvents: () => state.effects.push(["close"]),
    maintainEventsConnected: (sid) => state.effects.push(["maintain", sid]), cancelEventStreamGrace: () => state.effects.push(["cancel-grace"]),
    reader: { recordUnseenEntry() {}, reconcileTail: async () => state.effects.push(["reconcile"]), getState: () => ({ transcript: { loaded: true } }) },
    setPreferredToolPreset: (preset) => state.preferences.push(preset), setToolPresetState: (preset) => state.presets.push(preset), clearSlashCommands: noop,
    setExtensionStatuses: noop, setExtensionUsages: noop, setExtensionWidgets: noop,
    setExtensionHeader: (lines) => state.headers.push(lines), setExtensionFooter: (lines) => state.footers.push(lines),
    setEditorSuggestion: noop, setSystemPrompt: noop,
    loadTools: async () => {}, syncLiveModel: noop, addNotice: (notice) => state.notices.push(plain(notice)), t: (key) => key,
    appendMessage: noop, apiPath: noop, invalidateSessionDetailsForSession: noop, loadSession: noop, confirmPromptDelivery: noop,
    notifyPromptStage: noop, onAgentError: noop, onSessionInfoChanged: noop, refreshSessionCost: noop, scrollToBottom: noop, settleUiStage: noop,
    syncQueuedDrafts: noop, syncQueuedDraftResponse: noop, updateMessages: noop, dispatch: noop,
  };
  vm.runInNewContext(stripTypeScriptTypes(`${callbacks}\nObject.assign(globalThis, { request: handleExtensionUiRequest, event: handleAgentEvent, respond: respondToExtensionUi, tools: handleToolPresetChange });`), ctx);
  return {
    state, ctx, request: ctx.request, event: ctx.event, respond: ctx.respond, tools: ctx.tools,
    setCommand: (next) => { command = next; },
    view() {
      const values = { extensionDialogs: state.dialogs };
      vm.runInNewContext(`${projection}\nglobalThis.view = { extensionDialog, waitingExtensionDialogCount };`, values);
      return values.view;
    },
  };
}

function seed(h) {
  h.request({ method: "confirm", id: "dialog-a", title: "First", message: "Continue?", runtimeGeneration: "generation-a" });
  h.request({ method: "editor", id: "dialog-b", title: "Second" });
}

test("standard dialog requests queue by id and expose the FIFO head/count", () => {
  const h = fixture();
  for (const method of ["select", "confirm", "input", "editor"]) h.request({ method, id: method, title: method });
  assert.deepEqual(ids(h.state.dialogs), ["select", "confirm", "input", "editor"]);
  assert.equal(h.view().extensionDialog.id, "select");
  assert.equal(h.view().waitingExtensionDialogCount, 3);
  assert.deepEqual(h.state.attention, ["select", "confirm", "input", "editor"]);
});

test("replays extension header and footer updates through the live event handler", () => {
  const h = fixture();
  h.event({ type: "extension_ui_request", method: "setHeader", id: "header", headerLines: ["top"] });
  h.event({ type: "extension_ui_request", method: "setFooter", id: "footer", footerLines: ["bottom"] });
  assert.deepEqual(h.state.headers, [["top"]]);
  assert.deepEqual(h.state.footers, [["bottom"]]);
  h.event({ type: "connected", pendingExtensionUiIds: [] });
});

test("queues footer resize until the runtime generation is available", () => {
  assert.match(source, /pendingExtensionFooterColumnsRef/);
  assert.match(source, /pendingExtensionFooterColumnsRef\.current = columns/);
  assert.match(source, /if \(!sid \|\| !runtimeGeneration\) return/);
  assert.match(source, /extensionRuntimeGenerationRef\.current = extensionRuntimeGeneration/);
});

test("session and peer ownership cleanup drops extension snapshots and old render state", () => {
  const state = { effects: [], statuses: ["old-status"], usages: ["old-usage"], widgets: ["old-widget"], header: ["old-header"], footer: ["old-footer"], activeResults: new Map([["old-tool", "result"]]) };
  const context = {
    useRef: () => ({ current: { peer: "old-peer", sessionId: "old-session" } }),
    useEffect: (effect) => effect(),
    session: { id: "new-session" }, remotePeer: "new-peer", newSessionPromotedRef: { current: false },
    sessionIdRef: { current: "new-session" }, eventConnectionRef: { current: { close: () => state.effects.push("close") } },
    extensionRuntimeGenerationRef: { current: "old-generation" }, pendingExtensionFooterColumnsRef: { current: 80 },
    clearSlashCommands: () => state.effects.push("clear-slash"),
    setExtensionDialogs: () => state.effects.push("clear-dialogs"),
    setExtensionStatuses: (value) => { state.statuses = value; },
    setExtensionUsages: (value) => { state.usages = value; },
    setExtensionWidgets: (value) => { state.widgets = value; },
    setExtensionHeader: (value) => { state.header = value; },
    setExtensionFooter: (value) => { state.footer = value; },
    activeToolIdsRef: { current: new Set(["old-tool"]) }, toolEventRevisionRef: { current: 4 },
    setActiveToolResults: (value) => { state.activeResults = value; },
    cacheKeyForSession: (sessionId) => sessionId, historyDraftKey: () => "draft", getDraft: () => null,
    pendingHistoryEdits: new Map(), setEditEntryId: () => {},
  };
  vm.runInNewContext(stripTypeScriptTypes(runtimeOwnerEffect), context);
  assert.deepEqual(state.effects, ["close", "clear-slash", "clear-dialogs"]);
  assert.equal(state.statuses.length, 0);
  assert.equal(state.usages.length, 0);
  assert.equal(state.widgets.length, 0);
  assert.equal(state.header, null);
  assert.equal(state.footer, null);
  assert.equal(context.activeToolIdsRef.current.size, 0);
  assert.equal(context.toolEventRevisionRef.current, 5);
  assert.equal(state.activeResults.size, 0);
});

test("the hook exports only the standard dialog and binds it to ChatWindow", () => {
  const returned = source.slice(source.indexOf("  const extensionDialog = extensionDialogs[0]"));
  assert.match(returned, /extensionDialog, waitingExtensionDialogCount, extensionStatuses, extensionUsages, extensionWidgets, editorSuggestion, respondToExtensionUi,/);
  assert.doesNotMatch(returned, /ExtensionCustom|webCard|custom_ui/);
  assert.match(chatWindow, /<ExtensionDialog\s+key=\{extensionDialog\.id\}/);
  assert.doesNotMatch(chatWindow, /ExtensionCustomPanel|extensionCustomUi|WebCard|webCard/);
});

test("a standard response remains visible until the server acknowledges it", async () => {
  const h = fixture();
  seed(h);
  const gate = deferred();
  h.setCommand(() => gate.promise);
  const response = h.respond(h.state.dialogs[0], { confirmed: true });
  assert.deepEqual(h.state.commands, [["s", { type: "extension_ui_response", id: "dialog-a", runtimeGeneration: "generation-a", confirmed: true }]]);
  assert.deepEqual(ids(h.state.dialogs), ["dialog-a", "dialog-b"]);
  gate.resolve({ status: "accepted" });
  assert.equal(await response, "accepted");
  assert.deepEqual(ids(h.state.dialogs), ["dialog-b"]);
  h.setCommand(async () => { throw new Error("offline"); });
  await h.respond(h.state.dialogs[0], { cancelled: true });
  assert.deepEqual(ids(h.state.dialogs), ["dialog-b"]);
  assert.equal(h.state.errors.length, 1);
  h.setCommand(async () => ({}));
  assert.equal(await h.respond(h.state.dialogs[0], { cancelled: true }), "unconfirmed");
  assert.deepEqual(ids(h.state.dialogs), ["dialog-b"]);
});

test("reconnect drops stale standard requests without duplicating survivors", () => {
  const h = fixture();
  seed(h);
  h.event({ type: "connected", pendingExtensionUiIds: ["dialog-b", "dialog-c"] });
  assert.deepEqual(ids(h.state.dialogs), ["dialog-b"]);
  h.event({ type: "extension_ui_request", method: "editor", id: "dialog-b", replay: true });
  h.event({ type: "extension_ui_request", method: "confirm", id: "dialog-c", replay: true });
  assert.deepEqual(ids(h.state.dialogs), ["dialog-b", "dialog-c"]);
  h.event({ type: "connected", pendingExtensionUiIds: [] });
  assert.equal(h.view().extensionDialog, null);
  assert.equal(h.view().waitingExtensionDialogCount, 0);
});

for (const toolsResult of [{ recreated: true }, { sessionId: "replacement" }]) {
  test(`tool wrapper replacement clears the standard dialog queue: ${JSON.stringify(toolsResult)}`, async () => {
    const h = fixture({ toolsResult });
    seed(h);
    h.state.effects = [];
    await h.tools("none");
    assert.deepEqual(ids(h.state.dialogs), []);
    assert.deepEqual(h.state.commands, [["s", { type: "set_tools", toolNames: [] }], [toolsResult.sessionId ?? "s", { type: "get_state" }]]);
  });
}
