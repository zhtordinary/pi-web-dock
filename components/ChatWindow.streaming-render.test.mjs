import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import test from "node:test";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { createJiti } from "jiti";
import { createPromptOutboxIndexedDb } from "./prompt-outbox-indexeddb.fixture.mjs";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/navigation") {
      return {
        url: "data:text/javascript,export%20const%20useRouter%20%3D%20()%20%3D%3E%20(%7B%20replace()%20%7B%7D%20%7D)%3B",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.endsWith(".module.css")) return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: "export default new Proxy({}, { get: (_, key) => String(key) });" };
  },
});

const jiti = createJiti(import.meta.url, {
  alias: { "next/navigation": fileURLToPath(new URL("./ChatWindow.streaming-render.next-navigation.mjs", import.meta.url)) },
  fsCache: false,
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});

const SESSION_ID = "stream-render-benchmark";
const HISTORY_USER_ID = "history-user";
const HISTORY_ASSISTANT_ID = "history-assistant";

function currentCommit() {
  return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

const session = {
  id: SESSION_ID,
  path: "/tmp/stream-render-benchmark.jsonl",
  cwd: "/tmp/stream-render-project",
  name: "Streaming render benchmark",
  created: "2026-01-01T00:00:00.000Z",
  modified: "2026-01-01T00:00:00.000Z",
  messageCount: 2,
  firstMessage: "historical user message",
};

const metadata = {
  metadataOnly: true,
  sessionId: SESSION_ID,
  filePath: session.path,
  tree: [],
  leafId: null,
  context: {
    messages: [],
    entryIds: [],
    thinkingLevel: "auto",
    model: null,
  },
  toolNames: [],
  fastMode: "default",
};

const historyPage = {
  kind: "window",
  sessionId: SESSION_ID,
  leafId: null,
  revision: "benchmark-revision",
  totalMessages: 2,
  firstUserEntryId: HISTORY_USER_ID,
  lastUserEntryId: HISTORY_USER_ID,
  nodeCount: 2,
  nodeOffset: 0,
  before: null,
  after: null,
  coverage: { start: true, end: true },
  items: [
    {
      entryId: HISTORY_USER_ID,
      orderKey: [0, 0, 0],
      role: "user",
      sourceType: "message",
      messageIndex: 0,
      turnAnchor: { entryId: HISTORY_USER_ID, messageIndex: 0, questionIndex: 0, preview: "historical user message" },
      message: { role: "user", content: "historical user message", timestamp: 1 },
      contentState: "full",
      process: false,
      toolCallCount: 0,
      deferred: [],
    },
    {
      entryId: HISTORY_ASSISTANT_ID,
      orderKey: [1, 0, 0],
      role: "assistant",
      sourceType: "message",
      messageIndex: 1,
      turnAnchor: null,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "historical assistant message" }],
        timestamp: 2,
        provider: "fixture",
        model: "fixture-model",
        stopReason: "stop",
      },
      contentState: "full",
      process: false,
      toolCallCount: 0,
      deferred: [],
    },
  ],
};

const idleState = {
  running: true,
  state: {
    isStreaming: false,
    isPromptRunning: false,
    isBashRunning: false,
    isCompacting: false,
    autoCompactionEnabled: true,
    branchPosition: { leafId: null, pending: false },
    contextUsage: null,
    model: null,
    thinkingLevel: "auto",
  },
};

function response(body, ok = true, status = 200) {
  return {
    ok,
    status,
    async json() { return body; },
  };
}

class ControlledEventSource {
  static instances = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  constructor(url) {
    this.url = String(url);
    this.readyState = ControlledEventSource.CONNECTING;
    this.onmessage = null;
    this.onerror = null;
    this.closed = false;
    ControlledEventSource.instances.push(this);
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = ControlledEventSource.OPEN;
      this.emit({
        type: "connected",
        sessionId: SESSION_ID,
        runtimeAvailable: true,
        pendingExtensionUiIds: [],
      });
    });
  }

  emit(event) {
    if (this.closed) return;
    this.onmessage?.({ data: JSON.stringify(event) });
  }

  close() {
    this.closed = true;
    this.readyState = ControlledEventSource.CLOSED;
  }
}

function installDom() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  const indexedDB = createPromptOutboxIndexedDb();
  Object.defineProperty(dom.window, "indexedDB", { configurable: true, value: indexedDB });
  Object.defineProperty(dom.window.navigator, "locks", { configurable: true, value: { request: async (_name, _options, callback) => callback() } });
  const previous = new Map();
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    indexedDB,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLIFrameElement: dom.window.HTMLIFrameElement,
    Text: dom.window.Text,
    Document: dom.window.Document,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    DOMException: dom.window.DOMException,
  };
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  for (const name of ["requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "IntersectionObserver"]) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  }
  const raf = (callback) => setTimeout(() => callback(performance.now()), 0);
  const caf = (id) => clearTimeout(id);
  dom.window.requestAnimationFrame = raf;
  dom.window.cancelAnimationFrame = caf;
  globalThis.requestAnimationFrame = raf;
  globalThis.cancelAnimationFrame = caf;
  dom.window.matchMedia = () => ({ matches: false, media: "", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  dom.window.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  dom.window.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.attachEvent = () => {};
  dom.window.HTMLElement.prototype.detachEvent = () => {};
  globalThis.ResizeObserver = dom.window.ResizeObserver;
  globalThis.IntersectionObserver = dom.window.IntersectionObserver;
  return () => {
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}

test("DOM fixture restores browser global descriptors", () => {
  const names = ["requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "IntersectionObserver"];
  const previous = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const restoreDom = installDom();
  restoreDom();
  assert.deepEqual(names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name)), previous);
});

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function bounded(promise, description) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${description}`)), 5000); })]);
  } finally { clearTimeout(timer); }
}

async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}

test("real composer isolates same-id peers and copies ambiguous legacy drafts only on request", async () => {
  const restoreDom = installDom();
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const oldFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: window.localStorage });
  globalThis.fetch = async () => response({});
  const store = await jiti.import("@/lib/draft-store");
  const { ChatInput } = await jiti.import("./ChatInput.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const id = "legacy-draft-ownership-test";
  const peerA = store.sessionDraftKey(id, "peer-a");
  const peerB = store.sessionDraftKey(id, "peer-b");
  const oldEditKey = store.legacyHistoryDraftKey(id, "peer-a");
  const edit = { entryId: "original-entry", clientMessageId: "pending-client" };
  store.setDraft(id, { value: "ambiguous old text", images: [], quotes: [{ id: "quote-1", text: "old quote" }] });
  store.setDraft(oldEditKey, { value: "", images: [], historyEdit: edit });
  const recovered = [];
  const inputRef = React.createRef();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const renderPeer = async (peer) => React.act(async () => {
    root.render(React.createElement(I18nProvider, { initialLocale: "en" },
      React.createElement(ChatInput, { key: peer, ref: inputRef, onSend() {}, onAbort() {}, isStreaming: false,
        sessionId: id, remotePeer: peer, draftKey: store.sessionDraftKey(id, peer), onLegacyDraftRecovered: value => recovered.push(value) })));
    await tick();
  });
  try {
    await renderPeer("peer-a");
    assert.equal(container.querySelector("textarea")?.value, "", "unowned drafts must not load automatically");
    assert.ok(container.textContent.includes("may belong to another device"));
    const recover = container.querySelector("[data-legacy-draft-recover]");
    assert.ok(recover && !recover.disabled);
    await React.act(async () => { recover.click(); await tick(); });
    assert.equal(container.querySelector("textarea")?.value, "ambiguous old text");
    assert.deepEqual(recovered, [edit]);
    assert.equal(store.getDraft(peerA).historyEdit, undefined, "composer content must not own the in-flight edit identity");
    assert.equal(store.getDraft(peerA).quotes[0].text, "old quote");
    assert.equal(store.getDraft(id).value, "ambiguous old text", "copying must leave the original untouched");
    assert.deepEqual(store.getDraft(oldEditKey).historyEdit, edit);

    await renderPeer("peer-b");
    assert.equal(container.querySelector("textarea")?.value, "", "a different peer must not see peer A's draft");
    await React.act(async () => { inputRef.current.insertText("peer B text"); await tick(); });
    assert.equal(container.querySelector("textarea")?.value, "peer B text");
    assert.equal(container.querySelector("[data-legacy-draft-recover]")?.disabled, true, "recovery cannot overwrite current input");
    assert.equal(store.getDraft(peerB).value, "peer B text");
    await renderPeer("peer-a");
    assert.equal(container.querySelector("textarea")?.value, "ambiguous old text");
    assert.equal(JSON.parse(localStorage.getItem(store.draftKeyIdentity(peerB))).value, "peer B text");
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
    for (const key of [id, oldEditKey, peerA, peerB]) store.clearDraft(key);
    container.remove();
    globalThis.fetch = oldFetch;
    if (oldStorage) Object.defineProperty(globalThis, "localStorage", oldStorage); else delete globalThis.localStorage;
    restoreDom();
  }
});

test("production ChatWindow isolates 100 streaming deltas to StreamingReply in real DOM", async () => {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  const previousEventSource = globalThis.EventSource;
  const previousWindowEventSource = window.EventSource;
  const requests = [];
  globalThis.EventSource = ControlledEventSource;
  window.EventSource = ControlledEventSource;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET" });
    if (url.includes(`/sessions/${SESSION_ID}/history?`)) return response(historyPage);
    if (url.endsWith(`/sessions/${SESSION_ID}/state`)) return response(idleState);
    if (url.includes(`/sessions/${SESSION_ID}?`)) return response(metadata);
    if (url.includes(`/agent/${SESSION_ID}`) && init?.method === "POST") return response({ success: true, data: [] });
    if (url.includes(`/agent/${SESSION_ID}`)) return response({ running: false, state: idleState.state });
    if (url.includes("/models")) return response({ models: [] });
    if (url.includes("/cost")) return response({});
    return response({});
  };

  const { ChatWindow } = await jiti.import("./ChatWindow.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const counts = new Map();
  const probe = (component, entryId, streaming) => {
    const key = component === "MessageView"
      ? `${streaming ? "streaming" : "history"}:${entryId ?? "unknown"}`
      : component;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await React.act(async () => {
      root.render(React.createElement(
        I18nProvider,
        { initialLocale: "en" },
        React.createElement(ChatWindow, {
          session,
          sessionRunning: false,
          newSessionCwd: null,
          newSessionDraftKey: null,
          onOpenFile() {},
          renderProbe: probe,
        }),
      ));
      await tick();
      await tick();
    });

    await waitFor(
      () => container.querySelector(`[data-entry-id="${HISTORY_USER_ID}"]`) && container.querySelector(`[data-entry-id="${HISTORY_ASSISTANT_ID}"]`),
      "production ChatWindow did not mount both historical messages",
    );
    const eventSource = ControlledEventSource.instances.at(-1);
    assert.ok(eventSource, "production useAgentSession did not create an EventSource");
    assert.match(container.textContent, /historical user message/);
    assert.match(container.textContent, /historical assistant message/);

    await React.act(async () => {
      eventSource.emit({ type: "agent_start", runId: "benchmark-run" });
      eventSource.emit({
        type: "message_start",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "seed " }],
          timestamp: 3,
          provider: "fixture",
          model: "fixture-model",
        },
      });
      await tick();
    });
    await waitFor(() => container.querySelector('[data-chat-message-row="true"]')?.textContent?.includes("historical"), "streaming state did not stabilize");
    // Prime the production live-tail selector once; the post-prime base is the
    // stable state from which the independently counted 100 deltas begin.
    await React.act(async () => {
      eventSource.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "prime " } });
      await tick();
    });
    await React.act(async () => {
      await tick();
      await tick();
      await tick();
      await tick();
    });
    const before = new Map(counts);
    const chunks = Array.from({ length: 100 }, (_, index) => `delta-${String(index + 1).padStart(3, "0")} `);
    for (const delta of chunks) {
      await React.act(async () => {
        eventSource.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
        await tick();
      });
    }

    const increment = (key) => (counts.get(key) ?? 0) - (before.get(key) ?? 0);
    assert.equal(increment("ChatWindow"), 0, "ChatWindow must not re-render for text deltas");
    assert.equal(increment(`history:${HISTORY_USER_ID}`), 0, "user history must not re-render for text deltas");
    assert.equal(increment(`history:${HISTORY_ASSISTANT_ID}`), 0, "assistant history must not re-render for text deltas");
    assert.equal(increment("StreamingReply"), 100, "StreamingReply must render once per completed text delta");
    assert.equal(increment("streaming:unknown"), 100, "the streaming MessageView must follow StreamingReply exactly");
    const streamedText = chunks.join("");
    assert.match(container.textContent, new RegExp(streamedText.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(container.textContent, /historical user message/);
    assert.match(container.textContent, /historical assistant message/);
    assert.equal(requests.some(({ url }) => url.includes("/history?mode=window")), true, "history must come from the production transcript reader");
    console.log(JSON.stringify({
      command: "bash deployment/reader-release.sh verify components/ChatWindow.streaming-render.test.mjs",
      commit: currentCommit(),
      baseline: Object.fromEntries(before),
      increments: Object.fromEntries([...counts.keys()].map((key) => [key, increment(key)])),
      deltas: 100,
    }));
  } finally {
    await React.act(async () => {
      root.unmount();
      await tick();
    });
    globalThis.fetch = previousFetch;
    globalThis.EventSource = previousEventSource;
    window.EventSource = previousWindowEventSource;
    restoreDom();
  }
});

test("ChatWindow recovers narrow history without loading the index and reuses it after widening", async (t) => {
  const restoreDom = installDom();
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const previousEventSource = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
  t.after(() => {
    if (previousFetch) Object.defineProperty(globalThis, "fetch", previousFetch); else delete globalThis.fetch;
    if (previousEventSource) Object.defineProperty(globalThis, "EventSource", previousEventSource); else delete globalThis.EventSource;
    restoreDom();
  });
  globalThis.EventSource = window.EventSource = ControlledEventSource;
  Object.defineProperty(document, "visibilityState", { value: "visible" });
  const viewport = Object.assign(new window.EventTarget(), { matches: true });
  const matchMedia = window.matchMedia;
  window.matchMedia = query => query === "(max-width: 640px)" ? viewport : matchMedia(query);
  const fixture = { ...session, id: "minimap-demand", path: "/tmp/minimap-demand.jsonl" };
  let offline = true;
  const offsets = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), window.location.href);
    if (url.pathname === `/api/sessions/${fixture.id}/history`) {
      if (url.searchParams.get("mode") === "index") {
        offsets.push(url.searchParams.get("offset"));
        return response({ kind: "index", sessionId: fixture.id, leafId: null, revision: historyPage.revision, offset: 0, total: 1, after: null,
          nodes: [{ entryId: HISTORY_USER_ID, nodeIndex: 0, orderKey: [0, 0, 0], kind: "question" }] });
      }
      return offline ? response({ error: "Fixture history offline" }, false, 503)
        : response({ ...historyPage, sessionId: fixture.id, nodeCount: 1, items: url.searchParams.has("after") ? [] : historyPage.items });
    }
    if (url.pathname === `/api/sessions/${fixture.id}`) return response({ ...metadata, sessionId: fixture.id, filePath: fixture.path });
    if (url.pathname.endsWith("/state")) return response(idleState);
    if (url.pathname.startsWith("/api/agent/") && init?.method === "POST") return response({ success: true, data: idleState.state });
    return response({});
  };
  const { ChatWindow } = await jiti.import("./ChatWindow.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const hasRow = () => Boolean(container.querySelector(`[data-entry-id="${HISTORY_ASSISTANT_ID}"]`));
  const hasMinimap = () => Boolean(container.querySelector("[data-minimap-node-index]"));
  const resize = matches => React.act(async () => {
    viewport.matches = matches;
    viewport.dispatchEvent(new window.Event("change"));
    await tick();
  });
  try {
    await React.act(async () => root.render(React.createElement(I18nProvider, { initialLocale: "en" },
      React.createElement(ChatWindow, { session: fixture, sessionRunning: false, newSessionCwd: null }))));
    await waitFor(() => container.textContent.includes("Fixture history offline"), "fixture did not show its body read error");
    assert.deepEqual(offsets, []);
    offline = false;
    await React.act(async () => { window.dispatchEvent(new window.Event("online")); await tick(); });
    await waitFor(hasRow, "online recovery did not load the narrow transcript");
    assert.deepEqual(offsets, []);
    assert.equal(hasMinimap(), false);
    await resize(false);
    await waitFor(hasMinimap, "widening did not fill the minimap");
    assert.deepEqual(offsets, ["0"]);
    await resize(true);
    assert.equal(hasMinimap(), false);
    await resize(false);
    await waitFor(hasMinimap, "widening again did not reuse the minimap");
    assert.deepEqual(offsets, ["0"]);
    assert.equal(hasRow(), true);
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
  }
});

test("production ChatWindow asks the scoped Sidekick through the real toolbar producer", async () => {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  const previousEventSource = globalThis.EventSource;
  const previousWindowEventSource = window.EventSource;
  const previousLocks = Object.getOwnPropertyDescriptor(window.navigator, "locks");
  const locks = { request: async (_name, _options, callback) => callback({ name: _name }) };
  Object.defineProperty(window.navigator, "locks", { configurable: true, value: locks });
  globalThis.EventSource = ControlledEventSource;
  window.EventSource = ControlledEventSource;
  const { ChatWindow } = await jiti.import("./ChatWindow.tsx");
  const { SidekickDrawer } = await jiti.import("./SidekickDrawer.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const sessionA = { ...session, id: "producer-session-a", path: "/tmp/producer-a.jsonl", name: "Producer A" };
  const sessionB = { ...session, id: "producer-session-b", path: "/tmp/producer-b.jsonl", name: "Producer B" };
  const userA = "producer-user-a";
  const pendingSideLists = [];
  const requests = [];
  const producerEvents = [];
  const harnessState = { current: { actionsA: null, openA: false } };
  const historyFor = (sessionId, entryId, text) => ({
    ...historyPage,
    sessionId,
    firstUserEntryId: entryId,
    lastUserEntryId: entryId,
    items: historyPage.items.map((item, index) => index === 0
      ? { ...item, entryId, turnAnchor: { ...item.turnAnchor, entryId, preview: text }, message: { ...item.message, content: text } }
      : item),
  });
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    requests.push({ url, method: init.method ?? "GET" });
    if (url.includes("/side")) {
      if (url.includes(encodeURIComponent(sessionA.id))) return new Promise((resolve) => pendingSideLists.push(resolve));
      return response({ sessions: [] });
    }
    if (url.includes(`/sessions/${sessionA.id}/history?`) || url.includes(`/remote/sessions/${sessionA.id}/history?`)) return response(historyFor(sessionA.id, userA, "scoped producer source A"));
    if (url.includes(`/sessions/${sessionA.id}?`) || url.includes(`/remote/sessions/${sessionA.id}?`)) return response({ ...metadata, sessionId: sessionA.id, filePath: sessionA.path });
    if (url.includes(`/sessions/${sessionB.id}/history?`) || url.includes(`/remote/sessions/${sessionB.id}/history?`)) return response(historyFor(sessionB.id, "producer-user-b", "scoped producer source B"));
    if (url.includes(`/sessions/${sessionB.id}?`) || url.includes(`/remote/sessions/${sessionB.id}?`)) return response({ ...metadata, sessionId: sessionB.id, filePath: sessionB.path });
    if (url.includes("/state")) return response(idleState);
    if (url.includes("/agent/") && init.method === "POST") return response({ success: true, data: [] });
    if (url.includes("/agent/")) return response({ running: false, state: idleState.state });
    if (url.includes("/models")) return response({ models: [] });
    if (url.includes("/cost")) return response({});
    return response({});
  };
  const selectionActions = { current: null };
  function ProducerHarness() {
    const [openA, setOpenA] = React.useState(false);
    harnessState.current.openA = openA;
    return React.createElement(React.Fragment, null,
      React.createElement(ChatWindow, {
        session: sessionA,
        sessionRunning: false,
        newSessionCwd: null,
        newSessionDraftKey: null,
        panel: true,
        remotePeer: "peer-a",
        sidekickOpen: openA,
        onToggleSidekick: () => setOpenA(true),
        quoteSelectionEnabled: true,
        onSelectionToolbarChange: (actions) => { selectionActions.current = actions; harnessState.current.actionsA = actions; },
      }),
      React.createElement(SidekickDrawer, {
        sessionId: sessionA.id,
        open: openA,
        remotePeer: "peer-a",
        placement: "sidebar",
        onClose() {},
        modelList: [{ id: "fixture-model", name: "Fixture model", provider: "fixture" }],
        defaultModel: { provider: "fixture", modelId: "fixture-model" },
        defaultThinkingLevel: "low",
      }),
      React.createElement(SidekickDrawer, {
        sessionId: sessionB.id,
        open: true,
        remotePeer: "peer-b",
        placement: "sidebar",
        onClose() {},
        modelList: [{ id: "fixture-model", name: "Fixture model", provider: "fixture" }],
        defaultModel: { provider: "fixture", modelId: "fixture-model" },
        defaultThinkingLevel: "low",
      }),
    );
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const resolveSideLists = () => { for (const resolve of pendingSideLists.splice(0)) resolve(response({ sessions: [] })); };
  window.addEventListener("pi-sidekick-quote", (event) => producerEvents.push(event.detail));
  try {
    await React.act(async () => {
      root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(ProducerHarness)));
      await tick();
      await tick();
    });
    await waitFor(() => container.querySelector(`[data-entry-id="${userA}"]`) && pendingSideLists.length > 0, "the real producer fixture did not reach the loading state");
    const source = container.querySelector(`[data-entry-id="${userA}"]`);
    const range = document.createRange();
    range.selectNodeContents(source);
    Object.defineProperty(range, "getBoundingClientRect", { configurable: true, value: () => ({ bottom: 40, left: 10, width: 200, height: 20 }) });
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    await waitFor(() => selectionActions.current?.askSidekick, "the real ChatWindow selection toolbar did not open");
    assert.equal(harnessState.current.openA, false, "A Sidekick must start closed while its list is loading");
    const sidekickInputs = () => [...container.querySelectorAll("[data-sidekick-composer] textarea")];
    assert.equal(sidekickInputs().length, 1, "only the isolated B Sidekick should be visible before A opens");
    assert.equal(sidekickInputs()[0].value, "", "B must start with an empty scoped draft");

    await React.act(async () => { selectionActions.current.askSidekick(); await tick(); });
    assert.equal(producerEvents.at(-1).sessionId, sessionA.id, "the real producer must carry A's session id");
    assert.equal(producerEvents.at(-1).remotePeer, "peer-a", "the real producer must carry A's remote peer");
    assert.equal(harnessState.current.openA, true, "Ask Sidekick must open A's drawer");
    assert.equal(harnessState.current.actionsA, null, "the selection toolbar must close after handing off to Sidekick");
    resolveSideLists();
    await tick();
    resolveSideLists();
    await waitFor(() => sidekickInputs().length === 2 && sidekickInputs()[0].value.includes("scoped producer source A"), "the scoped producer quote was lost while A Sidekick was loading");
    assert.equal(sidekickInputs()[1].value, "", "B's open Sidekick must reject A's scoped quote");
    assert.equal(requests.filter(({ method, url }) => method === "POST" && url.includes("/side")).length, 0, "the toolbar handoff must not auto-submit a Side question");
  } finally {
    resolveSideLists();
    await React.act(async () => { root.unmount(); await tick(); });
    globalThis.fetch = previousFetch;
    globalThis.EventSource = previousEventSource;
    window.EventSource = previousWindowEventSource;
    if (previousLocks) Object.defineProperty(window.navigator, "locks", previousLocks);
    else delete window.navigator.locks;
    restoreDom();
  }
});

test("production ChatWindow probe observes a real prop rerender on the same mounted instance", async () => {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  const previousEventSource = globalThis.EventSource;
  const previousWindowEventSource = window.EventSource;
  globalThis.EventSource = ControlledEventSource;
  window.EventSource = ControlledEventSource;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes(`/sessions/${SESSION_ID}/history?`)) return response(historyPage);
    if (url.endsWith(`/sessions/${SESSION_ID}/state`)) return response(idleState);
    if (url.includes(`/sessions/${SESSION_ID}?`)) return response(metadata);
    if (url.includes(`/agent/${SESSION_ID}`) && init?.method === "POST") return response({ success: true, data: [] });
    if (url.includes(`/agent/${SESSION_ID}`)) return response({ running: false, state: idleState.state });
    if (url.includes("/models")) return response({ models: [] });
    if (url.includes("/cost")) return response({});
    return response({});
  };

  const { ChatWindow } = await jiti.import("./ChatWindow.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const counts = new Map();
  const probe = (component, entryId, streaming) => {
    const key = component === "MessageView"
      ? `${streaming ? "streaming" : "history"}:${entryId ?? "unknown"}`
      : component;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (sessionRunning) => React.createElement(
    I18nProvider,
    { initialLocale: "en" },
    React.createElement(ChatWindow, {
      session,
      sessionRunning,
      newSessionCwd: null,
      newSessionDraftKey: null,
      onOpenFile() {},
      renderProbe: probe,
    }),
  );
  try {
    await React.act(async () => {
      root.render(render(false));
      await tick();
      await tick();
    });
    await waitFor(
      () => container.querySelector(`[data-entry-id="${HISTORY_USER_ID}"]`) && container.querySelector(`[data-entry-id="${HISTORY_ASSISTANT_ID}"]`),
      "production ChatWindow did not mount both historical messages",
    );
    const userNode = container.querySelector(`[data-entry-id="${HISTORY_USER_ID}"]`);
    const assistantNode = container.querySelector(`[data-entry-id="${HISTORY_ASSISTANT_ID}"]`);
    const before = new Map(counts);

    await React.act(async () => {
      // This changes the production session prop; it does not call the probe,
      // unmount ChatWindow, or manufacture a second comparison instance.
      root.render(render(true));
      await tick();
      await tick();
    });
    await waitFor(
      () => container.querySelector(`[data-entry-id="${HISTORY_USER_ID}"]`) && container.querySelector(`[data-entry-id="${HISTORY_ASSISTANT_ID}"]`),
      "historical messages disappeared during the prop rerender",
    );
    const increment = (key) => (counts.get(key) ?? 0) - (before.get(key) ?? 0);
    assert.ok(increment("ChatWindow") > 0, "ChatWindow probe must observe the real prop rerender");
    assert.ok(increment(`history:${HISTORY_USER_ID}`) > 0, "user history MessageView must observe the real prop rerender");
    assert.ok(increment(`history:${HISTORY_ASSISTANT_ID}`) > 0, "assistant history MessageView must observe the real prop rerender");
    assert.strictEqual(container.querySelector(`[data-entry-id="${HISTORY_USER_ID}"]`), userNode, "user history must remain mounted");
    assert.strictEqual(container.querySelector(`[data-entry-id="${HISTORY_ASSISTANT_ID}"]`), assistantNode, "assistant history must remain mounted");
    assert.match(container.textContent, /historical user message/);
    assert.match(container.textContent, /historical assistant message/);
    console.log(JSON.stringify({
      command: "bash deployment/reader-release.sh verify components/ChatWindow.streaming-render.test.mjs",
      commit: currentCommit(),
      increments: Object.fromEntries([...counts.keys()].map((key) => [key, increment(key)])),
      sameMountedInstance: true,
    }));
  } finally {
    await React.act(async () => {
      root.unmount();
      await tick();
    });
    globalThis.fetch = previousFetch;
    globalThis.EventSource = previousEventSource;
    window.EventSource = previousWindowEventSource;
    restoreDom();
  }
});

test("real useAgentSession reports confirmed, rejected, unknown, and early-return prompt outcomes", async () => {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  const previousEventSource = globalThis.EventSource;
  const previousWindowEventSource = window.EventSource;
  globalThis.EventSource = ControlledEventSource;
  window.EventSource = ControlledEventSource;
  const { useAgentSession } = await jiti.import("../hooks/useAgentSession.ts");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const runScenario = async (mode) => {
    let resolvePrompt, liveLeafId = null;
    const commands = [], restored = [];
    const isTransient = mode === "transient";
    const id = isTransient ? `${SESSION_ID}-transient` : SESSION_ID;
    const hasPosted = () => commands.some(command => command.type === "prompt");
    const runtime = () => ({ ...idleState.state, branchPosition: { leafId: liveLeafId, pending: false } });
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      const noFile = isTransient && !hasPosted();
      if (url.includes(`/sessions/${id}/history?`)) return noFile
        ? response({ error: "Session not found", code: "history_session_not_found" }, false, 404)
        : response({ ...historyPage, sessionId: id, leafId: liveLeafId });
      if (url.includes(`/sessions/${id}/state`)) return response({ ...idleState, state: runtime() });
      if (url.includes(`/sessions/${id}?`)) return noFile
        ? response({ error: "Session not found" }, false, 404) : response({ ...metadata, sessionId: id, leafId: liveLeafId });
      if (url.includes(`/agent/${id}`) && init.method === "POST") {
        const command = JSON.parse(String(init.body));
        commands.push(command);
        if (command.type === "prompt") {
          if (mode === "reject") return response({ error: "fixture prompt rejected", code: "prompt_rejected", accepted: false }, false, 409);
          if (mode === "branch-conflict" && liveLeafId === null) {
            liveLeafId = "new-runtime-leaf";
            return response({ error: "Reader branch position changed", code: "branch_position_changed", accepted: false }, false, 409);
          }
          if (mode === "transport" || mode === "unknown") throw new Error("fixture transport failed");
          if (mode === "busy" || mode === "unmount") return new Promise((resolve) => { resolvePrompt = resolve; });
        }
        return response({ success: true, ...(command.type === "prompt" ? { accepted: true, outcome: "accepted" } : {}), data: command.type === "get_tools" ? [] : runtime() });
      }
      if (url.includes(`/agent/${id}`)) return response({ running: false, state: runtime() });
      if (url.includes("/models")) return response({ models: [] });
      if (url.includes("/cost")) return response({});
      return response({});
    };
    const state = { agent: null };
    const inputRef = { current: { restoreSubmission: (...args) => restored.push(args) } };
    const selected = isTransient ? { ...session, id, transient: true, messageCount: 0, firstMessage: "(no messages)" } : session;
    function Harness() {
      state.agent = useAgentSession({ session: selected, sessionRunning: false, newSessionCwd: null, newSessionDraftKey: null, chatInputRef: inputRef });
      return null;
    }
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    try {
      await React.act(async () => { root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(Harness))); await tick(); await tick(); });
      await waitFor(() => !state.agent.sessionStatePending, `${mode} hook did not finish loading`);
      if (mode === "busy") {
        const first = state.agent.handleSend("first busy prompt");
        await waitFor(() => commands.some((command) => command.type === "prompt"), "the busy fixture did not start its first prompt");
        const second = await state.agent.handleSend("second busy prompt");
        assert.equal(second.status, "early-return");
        assert.equal(second.reason, "busy");
        resolvePrompt(response({ success: true, accepted: true, outcome: "accepted" }));
        assert.equal((await bounded(first, "busy prompt confirmation")).status, "confirmed");
        return;
      }
      if (isTransient) {
        await waitFor(() => state.agent.history.error?.code === "history_session_not_found", "the live draft must actually receive the durable read's 404");
        assert.equal(state.agent.historyError, null, "the 404 for a live draft is not a failed conversation");
        assert.equal(state.agent.history.physicalScope, null, "no synthetic persisted history was created");
      }
      const pending = state.agent.handleSend(`${mode} prompt`);
      if (mode === "unmount") {
        await waitFor(() => resolvePrompt, "the unload fixture did not start its prompt");
        await React.act(async () => { root.unmount(); await tick(); });
        resolvePrompt(response({ success: true, accepted: true, outcome: "accepted" }));
        assert.equal((await bounded(pending, "unmounted prompt confirmation")).status, "confirmed");
        return;
      }
      const result = await bounded(pending, `${mode} prompt result`);
      if (mode === "branch-conflict") {
        assert.equal(result.status, "rejected");
        assert.equal(restored[0]?.[0], "branch-conflict prompt");
        await waitFor(() => state.agent.branchConfirmationNeeded, "definite refusal must expose position confirmation");
        await React.act(async () => { await state.agent.retrySessionRead(true); await tick(); });
        assert.equal(state.agent.history.physicalScope?.leafId, "new-runtime-leaf");
        assert.equal(state.agent.branchConfirmationNeeded, false);
        const originals = commands.filter(command => command.type === "prompt");
        assert.equal(originals.length, 1, "confirming a position does not resend the rejected draft");
        assert.equal((await state.agent.handleSend("branch-conflict prompt")).status, "confirmed");
        const retried = commands.filter(command => command.type === "prompt")[1];
        assert.equal(retried.expectedLeafId, "new-runtime-leaf");
        assert.notEqual(retried.idempotencyKey, originals[0].idempotencyKey);
      } else if (mode === "reject") assert.equal(result.status, "rejected");
      else if (mode === "transport") assert.equal(result.status, "unknown");
      else assert.equal(result.status, "confirmed");
      if (isTransient) assert.deepEqual(commands.filter(command => command.type === "prompt").map(command => command.expectedLeafId), [null]);
    } finally {
      if (resolvePrompt) resolvePrompt(response({ success: true, accepted: true, outcome: "accepted" }));
      if (state.agent) await React.act(async () => { root.unmount(); await tick(); });
    }
  };
  try {
    await runScenario("reject");
    await runScenario("transport");
    await runScenario("success");
    await runScenario("transient");
    await runScenario("branch-conflict");
    await runScenario("busy");
    await runScenario("unmount");
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.EventSource = previousEventSource;
    window.EventSource = previousWindowEventSource;
    restoreDom();
  }
});

test("accepted draft promotion preserves the in-flight reply until the next delta", async () => {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  const previousEventSource = globalThis.EventSource;
  const previousWindowEventSource = window.EventSource;
  globalThis.EventSource = ControlledEventSource;
  window.EventSource = ControlledEventSource;
  let resolvePrompt;
  const runtimeState = { ...idleState.state, branchPosition: { leafId: null, pending: false } };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/agent/new")) return response({ success: true, sessionId: SESSION_ID, autoCompactionEnabled: true, branchPosition: { leafId: null, pending: false } });
    if (url.includes(`/agent/${SESSION_ID}`) && init?.method === "POST") {
      const command = JSON.parse(init.body);
      if (command.type === "prompt") return new Promise((resolve) => { resolvePrompt = resolve; });
      if (command.type === "get_tools") return response({ success: true, data: [] });
      return response({ success: true, data: runtimeState });
    }
    if (url.includes(`/sessions/${SESSION_ID}/history?`)) return response(historyPage);
    if (url.endsWith(`/sessions/${SESSION_ID}/state`)) return response({ running: false, state: runtimeState });
    if (url.includes(`/sessions/${SESSION_ID}?`)) return response(metadata);
    if (url.includes(`/agent/${SESSION_ID}`)) return response({ running: false, state: runtimeState });
    if (url.includes("/models")) return response({ models: [] });
    return response({});
  };
  const { useAgentSession } = await jiti.import("../hooks/useAgentSession.ts");
  const { useStreamingSelector, selectStreamingMessage } = await jiti.import("../hooks/useStreamingSelector.ts");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const current = { agent: null, promoted: false, renders: 0 };
  function LiveReply({ store }) {
    const message = useStreamingSelector(store, selectStreamingMessage);
    return React.createElement("div", { "data-live-reply": "" }, message?.content?.[0]?.text ?? "");
  }
  function Harness() {
    if (++current.renders > 100) throw new Error("Prompt recovery caused an unbounded render loop");
    const [selected, setSelected] = React.useState(null);
    const agent = useAgentSession({
      session: selected,
      sessionRunning: false,
      newSessionCwd: selected ? null : "/tmp/stream-render-project",
      newSessionDraftKey: selected ? null : "promotion-draft",
      onSessionCreated: (created) => { current.promoted = true; setSelected(created); },
    });
    current.agent = agent;
    return React.createElement(LiveReply, { store: agent.streamingStore });
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (key) => React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(Harness, { key }));
  let send;
  try {
    await React.act(async () => { root.render(render("draft")); await tick(); });
    assert.ok(current.renders < 100, "an inline promotion callback must not restart recovery on every render");
    await React.act(async () => { send = current.agent.handleSend("hello"); await tick(); });
    await waitFor(() => resolvePrompt, "the real hook did not send its prompt");
    const source = ControlledEventSource.instances.at(-1);
    assert.ok(source, "the real hook must connect to its event stream");
    await React.act(async () => {
      source.emit({ type: "agent_start", runId: "promotion-run" });
      source.emit({ type: "message_start", message: { role: "assistant", content: [{ type: "text", text: "before" }], timestamp: 3, provider: "fixture", model: "fixture-model" } });
      source.emit({ type: "extension_ui_request", id: "pending-dialog", method: "confirm", title: "Permission", message: "Continue?" });
      source.emit({ type: "tool_execution_update", toolCallId: "tool-before-promotion", toolName: "bash", partialResult: { content: [{ type: "text", text: "working" }] } });
      await tick();
    });
    assert.equal(container.querySelector("[data-live-reply]").textContent, "before");
    assert.equal(current.agent.extensionDialog?.id, "pending-dialog");
    assert.equal(current.agent.activeToolResults.get("tool-before-promotion")?.content[0]?.text, "working");
    const liveStore = current.agent.streamingStore;
    await React.act(async () => { resolvePrompt(response({ success: true, accepted: true, outcome: "accepted" })); await bounded(send, "promotion prompt confirmation"); await tick(); });
    assert.equal(current.promoted, true, "the production promotion callback must run");
    assert.strictEqual(current.agent.streamingStore, liveStore, "promotion must retain the running message's store");
    assert.equal(current.agent.extensionDialog?.id, "pending-dialog", "promotion must preserve an already received blocking dialog");
    assert.equal(current.agent.activeToolResults.get("tool-before-promotion")?.content[0]?.text, "working", "promotion must preserve active tool output");
    await React.act(async () => {
      source.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " after" } });
      await tick();
    });
    assert.equal(container.querySelector("[data-live-reply]").textContent, "before after");
    await React.act(async () => { root.render(render("another-conversation")); await tick(); });
    assert.notStrictEqual(current.agent.streamingStore, liveStore, "a different keyed conversation must not reuse the old store");
    assert.equal(current.agent.streamingStore.getState().streamingMessage, null);
    assert.equal(source.closed, true, "unmount must close the previous conversation's stream");
  } finally {
    if (resolvePrompt) resolvePrompt(response({ success: true, accepted: true, outcome: "accepted" }));
    await React.act(async () => { root.unmount(); await tick(); });
    globalThis.fetch = previousFetch;
    globalThis.EventSource = previousEventSource;
    window.EventSource = previousWindowEventSource;
    restoreDom();
  }
});

test("late bash completion from an unmounted draft cannot promote or rekey its replacement", async () => {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  let resolveBash;
  const runtimeState = { ...idleState.state, branchPosition: { leafId: null, pending: false } };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/agent/new")) return response({ sessionId: SESSION_ID, autoCompactionEnabled: true });
    if (url.includes(`/agent/${SESSION_ID}`) && init?.method === "POST") {
      const command = JSON.parse(init.body);
      if (command.type === "bash") return new Promise((resolve) => { resolveBash = resolve; });
      return response({ success: true, data: command.type === "get_tools" ? [] : runtimeState });
    }
    if (url.includes(`/sessions/${SESSION_ID}/history?`)) return response(historyPage);
    if (url.includes(`/sessions/${SESSION_ID}?`)) return response(metadata);
    if (url.includes("/models")) return response({ models: [] });
    return response({});
  };
  const { useAgentSession } = await jiti.import("../hooks/useAgentSession.ts");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const calls = [];
  const inputRef = { current: { rekeyDraft: (...args) => calls.push(["old", ...args]), restoreSubmission() {} } };
  const state = { agent: null, promotions: [] };
  function Harness() {
    state.agent = useAgentSession({
      session: null, sessionRunning: false, newSessionCwd: "/tmp/stream-render-project", newSessionDraftKey: "late-bash-draft",
      chatInputRef: inputRef, onSessionCreated: (...args) => state.promotions.push(args),
    });
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (key) => React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(Harness, { key }));
  let send;
  try {
    await React.act(async () => { root.render(render("old-draft")); await tick(); });
    await React.act(async () => { send = state.agent.handleSend("!pwd"); await tick(); });
    await waitFor(() => resolveBash, "the old draft did not start its shell command");
    await React.act(async () => { root.render(render("replacement-draft")); await tick(); });
    inputRef.current = { rekeyDraft: (...args) => calls.push(["replacement", ...args]), restoreSubmission: (...args) => calls.push(["restore", ...args]) };
    await React.act(async () => { resolveBash(response({ success: true, data: {} })); await send; await tick(); });
    assert.deepEqual(state.promotions, [], "a completed command from an unmounted owner must not promote");
    assert.deepEqual(calls, [], "a stale owner must not touch the replacement's shared input");
    assert.equal(state.agent.sessionIdRef.current, null);
  } finally {
    if (resolveBash) resolveBash(response({ success: true, data: {} }));
    await React.act(async () => { root.unmount(); await tick(); });
    globalThis.fetch = previousFetch;
    restoreDom();
  }
});

test("the mounted composer detaches a quote during delayed admission and keeps a newer draft on reload", async () => {
  const restoreDom = installDom();
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage"), oldFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: window.localStorage });
  globalThis.fetch = async () => response({});
  const store = await jiti.import("@/lib/draft-store");
  const { ChatInput } = await jiti.import("./ChatInput.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const key = store.sessionDraftKey("quote-delayed-fixture"), inputRef = React.createRef();
  const quote = { id: "old", text: "selected text", reply: "question" };
  store.setDraft(key, { value: "follow up", images: [], quotes: [quote] });
  let resolve, sent;
  const pending = new Promise(done => { resolve = done; });
  const onSend = (message, images, analysis, draft, onDurable) => { sent = { message, images, draft }; onDurable?.(); return pending; };
  const container = document.body.appendChild(document.createElement("div"));
  const render = () => React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(ChatInput, {
    ref: inputRef, draftKey: key, onSend, onAbort() {}, isStreaming: false,
  }));
  const root = createRoot(container);
  try {
    await React.act(async () => { root.render(render()); await tick(); });
    assert.ok(container.querySelector('[data-quotes-group="true"]'));
    await React.act(async () => { container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    assert.match(sent.message, /selected text/);
    assert.equal(sent.draft.quotes[0].id, "old");
    assert.equal(container.querySelector('[data-quotes-group="true"]'), null);
    assert.equal(container.querySelector("textarea").value, "");
    await React.act(async () => { inputRef.current.addQuoteItem({ id: "new", text: "new quote" }); await tick(); });
    await React.act(async () => { resolve({ status: "unknown" }); await tick(); });
    assert.deepEqual(store.getDraft(key).quotes.map(item => item.id), ["new"]);
    await React.act(async () => { root.unmount(); await tick(); });
    const reopened = createRoot(container);
    try {
      await React.act(async () => { reopened.render(render()); await tick(); });
      assert.ok(container.querySelector('[data-quotes-group="true"]'));
      assert.deepEqual(store.getDraft(key).quotes.map(item => item.id), ["new"]);
    } finally { await React.act(async () => { reopened.unmount(); await tick(); }); }
  } finally {
    resolve({ status: "unknown" });
    store.clearDraft(key);
    container.remove();
    globalThis.fetch = oldFetch;
    if (oldStorage) Object.defineProperty(globalThis, "localStorage", oldStorage); else delete globalThis.localStorage;
    restoreDom();
  }
});

test("a manually recovered legacy historical edit still submits as edit_history", async () => {
  const restoreDom = installDom();
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const oldFetch = globalThis.fetch;
  const oldEventSource = globalThis.EventSource;
  const oldWindowEventSource = window.EventSource;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: window.localStorage });
  globalThis.EventSource = ControlledEventSource;
  window.EventSource = ControlledEventSource;
  const store = await jiti.import("@/lib/draft-store");
  const { ChatInput } = await jiti.import("./ChatInput.tsx");
  const { useAgentSession } = await jiti.import("../hooks/useAgentSession.ts");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const peer = "peer-legacy-edit";
  const oldEditKey = store.legacyHistoryDraftKey(SESSION_ID, peer);
  const ownedKey = store.sessionDraftKey(SESSION_ID, peer);
  store.setDraft(SESSION_ID, { value: "recover my edit", images: [] });
  store.setDraft(oldEditKey, { value: "", images: [], historyEdit: { entryId: HISTORY_USER_ID, clientMessageId: "legacy-edit-client" } });
  const runtimeState = { ...idleState.state, branchPosition: { leafId: null, pending: false } };
  const commands = [];
  let resolveEdit;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes(`/sessions/${SESSION_ID}/history?`)) return response(historyPage);
    if (url.includes(`/sessions/${SESSION_ID}/state`)) return response({ running: false, state: runtimeState });
    if (url.includes(`/sessions/${SESSION_ID}?`)) return response(metadata);
    if (url.includes(`/agent/${SESSION_ID}`) && init?.method === "POST") {
      const command = JSON.parse(init.body);
      commands.push(command);
      if (command.type === "edit_history") return new Promise((resolve) => { resolveEdit = resolve; });
      return response({ success: true, data: command.type === "get_tools" ? [] : runtimeState });
    }
    if (url.includes(`/agent/${SESSION_ID}`)) return response({ running: false, state: runtimeState });
    if (url.includes("/models")) return response({ models: [] });
    return response({});
  };
  const current = { agent: null };
  const inputRef = React.createRef();
  function Harness() {
    current.agent = useAgentSession({ session, sessionRunning: false, newSessionCwd: null, newSessionDraftKey: null, remotePeer: peer, chatInputRef: inputRef });
    return React.createElement(ChatInput, { ref: inputRef, onSend: current.agent.handleSend, onAbort() {}, isStreaming: false,
      sessionId: SESSION_ID, remotePeer: peer, draftKey: ownedKey, onLegacyDraftRecovered: current.agent.restoreLegacyHistoryEdit });
  }
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await React.act(async () => { root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(Harness))); await tick(); await tick(); });
    await waitFor(() => !current.agent.sessionStatePending && current.agent.data, "the recovered edit owner did not load");
    await React.act(async () => { container.querySelector("[data-legacy-draft-recover]").click(); await tick(); });
    assert.equal(current.agent.editEntryId, HISTORY_USER_ID);
    assert.equal(container.querySelector("textarea")?.value, "recover my edit");
    await React.act(async () => { container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitFor(() => resolveEdit, "the recovered edit did not start");
    const sent = commands.find((command) => command.type === "edit_history");
    assert.equal(sent?.targetEntryId, HISTORY_USER_ID);
    assert.equal(sent?.clientMessageId, "legacy-edit-client");
    assert.equal(commands.some((command) => command.type === "prompt"), false);
    assert.equal(store.getDraft(store.historyDraftKey(SESSION_ID, peer))?.historyEdit?.entryId, HISTORY_USER_ID, "clearing the composer must not erase an unacknowledged edit");
    assert.equal(store.getDraft(SESSION_ID).value, "recover my edit");
    await React.act(async () => { resolveEdit(response({ success: true, data: { accepted: true, leafId: "edited-leaf" } })); await tick(); await tick(); });
    assert.equal(store.getDraft(store.historyDraftKey(SESSION_ID, peer))?.historyEdit, undefined, "the edit identity clears only after acknowledgement");
    const source = ControlledEventSource.instances.at(-1);
    await React.act(async () => { source.emit({ type: "prompt_done", clientMessageId: sent.clientMessageId }); await tick(); });
    await React.act(async () => { await current.agent.handleSend("new follow-up"); await tick(); });
    const followUp = commands.at(-1);
    assert.equal(followUp?.type, "prompt", "a message after an acknowledged edit must be a normal prompt");
    assert.notEqual(followUp?.clientMessageId, sent.clientMessageId, "the follow-up must use a fresh identity");
  } finally {
    if (resolveEdit) resolveEdit(response({ success: true, data: { accepted: true, leafId: "edited-leaf" } }));
    await React.act(async () => { root.unmount(); await tick(); });
    for (const key of [SESSION_ID, oldEditKey, ownedKey, store.historyDraftKey(SESSION_ID, peer)]) store.clearDraft(key);
    container.remove();
    globalThis.fetch = oldFetch;
    globalThis.EventSource = oldEventSource;
    window.EventSource = oldWindowEventSource;
    if (oldStorage) Object.defineProperty(globalThis, "localStorage", oldStorage); else delete globalThis.localStorage;
    restoreDom();
  }
});

test("historical edit acknowledgement preserves a reply that started before the acknowledgement", async () => {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  const previousEventSource = globalThis.EventSource;
  const previousWindowEventSource = window.EventSource;
  globalThis.EventSource = ControlledEventSource;
  window.EventSource = ControlledEventSource;
  let resolveEdit;
  const runtimeState = { ...idleState.state, branchPosition: { leafId: null, pending: false } };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes(`/sessions/${SESSION_ID}/history?`)) return response(historyPage);
    if (url.includes(`/sessions/${SESSION_ID}/state?`)) return response({ running: true, state: runtimeState });
    if (url.includes(`/sessions/${SESSION_ID}?`)) return response(metadata);
    if (url.includes(`/agent/${SESSION_ID}`) && init?.method === "POST") {
      const command = JSON.parse(init.body);
      if (command.type === "edit_history") return new Promise((resolve) => { resolveEdit = resolve; });
      if (command.type === "get_tools") return response({ success: true, data: [] });
      return response({ success: true, data: runtimeState });
    }
    if (url.includes(`/agent/${SESSION_ID}`)) return response({ running: true, state: runtimeState });
    if (url.includes("/models")) return response({ models: [] });
    return response({});
  };
  const { useAgentSession } = await jiti.import("../hooks/useAgentSession.ts");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const current = { agent: null };
  const chatInputRef = { current: { replaceMessage: () => true, restoreSubmission() {} } };
  function Harness() {
    current.agent = useAgentSession({ session, sessionRunning: false, newSessionCwd: null, newSessionDraftKey: null, chatInputRef });
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let send;
  try {
    await React.act(async () => { root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(Harness))); await tick(); await tick(); });
    await waitFor(() => !current.agent.sessionStatePending && current.agent.data, "session metadata and runtime state did not load");
    await React.act(async () => {
      assert.equal(current.agent.handleEditContent({ role: "user", content: "historical user message" }, HISTORY_USER_ID), true);
      await tick();
    });
    await React.act(async () => { send = current.agent.handleSend("edited question"); await tick(); });
    await waitFor(() => resolveEdit, "the real hook did not issue edit_history");
    const source = ControlledEventSource.instances.at(-1);
    await React.act(async () => {
      source.emit({ type: "agent_start", runId: "edit-run" });
      source.emit({ type: "message_start", message: { role: "assistant", content: [{ type: "text", text: "before" }], timestamp: 3, provider: "fixture", model: "fixture-model" } });
      await tick();
    });
    const liveStore = current.agent.streamingStore;
    assert.equal(liveStore.getState().streamingMessage.content[0].text, "before");
    await React.act(async () => { resolveEdit(response({ success: true, data: { accepted: true, leafId: "edited-leaf" } })); await send; await tick(); });
    assert.equal(current.agent.activeLeafId, "edited-leaf", "the real edit acknowledgement must update the selected leaf");
    assert.strictEqual(current.agent.streamingStore, liveStore, "a leaf acknowledgement must not discard the active stream");
    await React.act(async () => { source.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " after" } }); await tick(); });
    assert.equal(current.agent.streamingStore.getState().streamingMessage.content[0].text, "before after");
  } finally {
    if (resolveEdit) resolveEdit(response({ success: true, data: { accepted: true, leafId: "edited-leaf" } }));
    await React.act(async () => { root.unmount(); await tick(); });
    globalThis.fetch = previousFetch;
    globalThis.EventSource = previousEventSource;
    window.EventSource = previousWindowEventSource;
    restoreDom();
  }
});

test("a late fork RPC from an unmounted session cannot navigate the new peer", async () => {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  const previousEventSource = globalThis.EventSource;
  const previousWindowEventSource = window.EventSource;
  globalThis.EventSource = ControlledEventSource;
  window.EventSource = ControlledEventSource;
  let resolveFork;
  const runtimeState = { ...idleState.state, branchPosition: { leafId: null, pending: false } };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes(`/sessions/${SESSION_ID}/history?`)) return response(historyPage);
    if (url.includes(`/sessions/${SESSION_ID}/state`)) return response({ running: true, state: runtimeState });
    if (url.includes(`/sessions/${SESSION_ID}?`)) return response(metadata);
    if (url.includes(`/agent/${SESSION_ID}`) && init?.method === "POST") {
      const command = JSON.parse(init.body);
      if (command.type === "fork") return new Promise((resolve) => { resolveFork = resolve; });
      return response({ success: true, data: command.type === "get_tools" ? [] : runtimeState });
    }
    if (url.includes(`/agent/${SESSION_ID}`)) return response({ running: true, state: runtimeState });
    if (url.includes("/models")) return response({ models: [] });
    return response({});
  };
  const { useAgentSession } = await jiti.import("../hooks/useAgentSession.ts");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const state = { agent: null, forks: [] };
  function Harness({ peer }) {
    state.agent = useAgentSession({ session, sessionRunning: false, newSessionCwd: null, newSessionDraftKey: null, remotePeer: peer, onSessionForked: (result) => state.forks.push(result) });
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (peer) => React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(Harness, { key: peer, peer }));
  let fork;
  try {
    await React.act(async () => { root.render(render("peer-a")); await tick(); await tick(); });
    await waitFor(() => !state.agent.sessionStatePending, "the first peer did not load");
    await React.act(async () => { fork = state.agent.handleFork(HISTORY_USER_ID); await tick(); });
    await waitFor(() => resolveFork, "the old peer did not issue its fork RPC");
    await React.act(async () => { root.render(render("peer-b")); await tick(); });
    await React.act(async () => { resolveFork(response({ success: true, data: { newSessionId: "old-peer-fork" } })); await fork; await tick(); });
    assert.deepEqual(state.forks, [], "a stale fork must not notify the new session owner");
  } finally {
    if (resolveFork) resolveFork(response({ success: true, data: { newSessionId: "old-peer-fork" } }));
    await React.act(async () => { root.unmount(); await tick(); });
    globalThis.fetch = previousFetch;
    globalThis.EventSource = previousEventSource;
    window.EventSource = previousWindowEventSource;
    restoreDom();
  }
});

async function mountLiveMinimap(atLiveTail, withToolTurn = false, prepare) {
  const { ChatMinimap } = await jiti.import("./ChatMinimap.tsx");
  const { createStreamingStore } = await jiti.import("../lib/streaming-message.ts");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const store = createStreamingStore();
  store.dispatch({ type: "snapshot", message: { role: "assistant", content: [{ type: "text", text: "initial live answer" }], timestamp: 3, provider: "fixture", model: "fixture-model" } });
  const scroll = document.createElement("div");
  const host = document.createElement("div");
  const row = document.createElement("div");
  row.dataset.chatMessageRow = "true";
  row.dataset.entryId = "question";
  host.appendChild(row);
  scroll.appendChild(host);
  document.body.appendChild(scroll);
  const scrollContainer = { current: scroll };
  const messageRefs = { current: [row] };
  const streamingMessageRef = { current: null };
  const messages = withToolTurn ? [
    { role: "user", content: "Earlier question", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "Earlier answer" }], timestamp: 2 },
    { role: "user", content: "History question", timestamp: 3 },
    { role: "assistant", content: [{ type: "toolCall", toolCallId: "tool-1", toolName: "read", input: {} }], timestamp: 4 },
    { role: "toolResult", toolCallId: "tool-1", toolName: "read", content: [{ type: "text", text: "done" }], timestamp: 5 },
  ] : [{ role: "user", content: "History question", timestamp: 1 }];
  const entryIds = withToolTurn ? ["earlier", "earlier-answer", "question", "tool-call", "tool-result"] : ["question"];
  const historyNodes = withToolTurn
    ? [{ entryId: "earlier", nodeIndex: 0, kind: "turn", preview: "Earlier question" }, { entryId: "question", nodeIndex: 1, kind: "turn", preview: "History question" }]
    : [{ entryId: "question", nodeIndex: 0, kind: "turn", preview: "History question" }];
  const navigation = prepare?.(scroll, row, historyNodes);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (live) => React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(ChatMinimap, {
    messages, entryIds, historyNodes, historyNodeCount: historyNodes.length, scrollContainer, messageRefs, streamingMessageRef,
    streamingStore: store, atLiveTail: live,
    onReadHistory() {}, onScrollToEntry() {}, onScrollToBottom() {}, ...navigation,
  }));
  await React.act(async () => { root.render(render(atLiveTail)); await tick(); await tick(); });
  await waitFor(() => container.querySelector("[data-minimap-node-index]"), "the minimap did not measure its visible node");
  const rail = container.querySelector("[data-minimap-bottom-actions]").parentElement;
  await React.act(async () => { rail.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true })); await tick(); });
  assert.ok(container.querySelector("[data-minimap-preview-box]"), "the real preview must be open");
  return { root, store, container, rerender: async (live) => React.act(async () => { root.render(render(live)); await tick(); }) };
}

test("minimap measures the first mounted row once per pass across a sparse index", async () => {
  const restoreDom = installDom();
  let mounted, pendingRow, passes = 0, queries = 0, rects = 0, duplicates = 0;
  const jumps = [];
  try {
    mounted = await mountLiveMinimap(true, true, (scroll, row, nodes) => {
      for (let i = 2; i < 200; i++) nodes.push({ entryId: String(i), nodeIndex: i, kind: "turn" });
      const query = scroll.querySelectorAll.bind(scroll);
      scroll.querySelectorAll = (selector) => { queries++; return query(selector); };
      scroll.getBoundingClientRect = () => { rects++; return { top: 0 }; };
      row.getBoundingClientRect = () => { passes++; return { top: 12, bottom: 20 }; };
      const duplicate = row.cloneNode();
      duplicate.getBoundingClientRect = () => { duplicates++; return { top: 500, bottom: 550 }; };
      row.after(duplicate);
      pendingRow = row.cloneNode();
      pendingRow.dataset.entryId = "earlier";
      return {
        onNavigateEntry: id => jumps.push(id),
        onScrollToEntry: element => jumps.push(element),
      };
    });
    assert.ok(passes > 0);
    assert.equal(duplicates, 0);
    assert.equal(queries, passes);
    assert.equal(rects, passes);
    assert.equal(mounted.container.querySelectorAll("[data-minimap-node-index]").length, 200);
    assert.equal(mounted.container.querySelector("[data-minimap-node-active]").dataset.minimapNodeIndex, "1");
    console.log("reader-repeat minimap nodes=200 queries/pass=%d containerRects/pass=%d", queries / passes, rects / passes);
    await React.act(async () => { mounted.container.querySelector('[data-minimap-preview-user="0"]').click(); });
    assert.deepEqual(jumps, ["earlier"]);
    document.querySelector('[data-chat-message-row][data-entry-id="question"]').before(pendingRow);
    await mounted.rerender(false);
    assert.deepEqual(jumps, ["earlier", pendingRow]);
  } finally {
    if (mounted) await React.act(async () => { mounted.root.unmount(); await tick(); });
    restoreDom();
  }
});

test("minimap never attaches a live answer to a historical window", async () => {
  const restoreDom = installDom();
  let mounted;
  try {
    mounted = await mountLiveMinimap(false);
    assert.match(mounted.container.textContent, /History question/);
    assert.doesNotMatch(mounted.container.textContent, /initial live answer/);
    await mounted.rerender(true);
    await waitFor(() => mounted.container.textContent.includes("initial live answer"), "returning to the tail must show the live answer");
    await mounted.rerender(false);
    await waitFor(() => !mounted.container.textContent.includes("initial live answer"), "leaving the tail must remove the live answer");
  } finally {
    if (mounted) await React.act(async () => { mounted.root.unmount(); await tick(); });
    restoreDom();
  }
});

test("minimap associates the live answer after a tool with the latest user turn only", async () => {
  const restoreDom = installDom();
  let mounted;
  try {
    mounted = await mountLiveMinimap(true, true);
    const earlier = mounted.container.querySelector('[data-minimap-preview-index="0"]');
    const latest = mounted.container.querySelector('[data-minimap-preview-index="1"]');
    assert.ok(earlier && latest, "both user turns must be present");
    assert.match(earlier.textContent, /Earlier answer/);
    assert.doesNotMatch(earlier.textContent, /initial live answer/);
    assert.match(latest.textContent, /initial live answer/, "tool activity must not detach the current live reply from its question");
  } finally {
    if (mounted) await React.act(async () => { mounted.root.unmount(); await tick(); });
    restoreDom();
  }
});

test("visible minimap refreshes streamed text without any resize", async () => {
  const restoreDom = installDom();
  let mounted;
  try {
    mounted = await mountLiveMinimap(true);
    // Let the initial 50 ms layout bootstrap finish before sending the delta:
    // otherwise that unrelated timer can make a missing subscription look green.
    await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
    assert.match(mounted.container.textContent, /initial live answer/);
    await React.act(async () => {
      mounted.store.dispatch({ type: "delta", event: { type: "text_delta", contentIndex: 0, delta: " updated" } });
      await new Promise((resolve) => setTimeout(resolve, 180));
    });
    assert.match(mounted.container.textContent, /initial live answer updated/);
  } finally {
    if (mounted) await React.act(async () => { mounted.root.unmount(); await tick(); });
    restoreDom();
  }
});

test("the real Sidekick drawer dismisses only its floating view on parent messages", async () => {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  const parent = { postMessage() {} };
  Object.defineProperty(window, "parent", { configurable: true, value: parent });
  globalThis.fetch = async () => response({ entries: [] });
  const { SidekickDrawer, SIDEKICK_RIGHT_PANEL_TARGET_ID } = await jiti.import("./SidekickDrawer.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const { EMBEDDED_SIDEKICK_DISMISS_EVENT } = await jiti.import("../lib/embedded-modal.ts");
  const target = document.createElement("div");
  target.id = SIDEKICK_RIGHT_PANEL_TARGET_ID;
  document.body.appendChild(target);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let closed = 0;
  const render = (open, placement) => React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(SidekickDrawer, {
    sessionId: SESSION_ID, open, placement, onClose: () => { closed += 1; }, onQuoteToComposer() {},
  }));
  const emit = (source) => window.dispatchEvent(new window.MessageEvent("message", { source, data: { type: EMBEDDED_SIDEKICK_DISMISS_EVENT } }));
  try {
    await React.act(async () => { root.render(render(true, "sidebar")); await tick(); });
    await React.act(async () => { emit({}); emit(parent); await tick(); });
    assert.equal(closed, 1, "the floating drawer closes once and ignores other windows");
    await React.act(async () => { root.render(render(true, "right-panel")); await tick(); });
    await React.act(async () => { emit(parent); await tick(); });
    assert.equal(closed, 1, "the docked view ignores parent dismissal");
    await React.act(async () => { root.render(render(false, "sidebar")); await tick(); });
    await React.act(async () => { emit(parent); await tick(); });
    assert.equal(closed, 1, "a closed drawer ignores parent dismissal");
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
    globalThis.fetch = previousFetch;
    restoreDom();
  }
});

test("Sidekick copy and quote buttons acknowledge each result independently", async () => {
  const restoreDom = installDom();
  const { SidekickQuestion, SidekickActionButton } = await jiti.import("./SidekickDrawer.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const { copyText } = await jiti.import("@/lib/clipboard");
  const copied = [];
  let rejectCopy = false;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    async writeText(text) { if (rejectCopy) throw new Error("clipboard denied"); copied.push(text); },
  } });
  document.execCommand = () => true;
  let quoted = "";
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await React.act(async () => {
      root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(React.Fragment, null,
        React.createElement(SidekickQuestion, { question: "question", onQuote: () => { quoted = "question"; return true; } }),
        React.createElement(SidekickActionButton, { kind: "copy", title: "Copy answer", onAction: () => copyText("answer") }),
        React.createElement(SidekickActionButton, { kind: "quote", title: "Quote answer", onAction: () => false }),
      )));
      await tick();
    });
    const buttons = [...document.querySelectorAll(".sidekick-message-action")];
    assert.equal(buttons.length, 4);
    assert.deepEqual(buttons.map((button) => button.textContent), ["Copy", "Quote", "Copy", "Quote"]);
    await React.act(async () => { buttons[0].click(); await tick(); });
    assert.deepEqual(copied, ["question"]);
    assert.equal(buttons[0].textContent, "Copied");
    assert.match(buttons[0].getAttribute("aria-label"), /Copied/);
    assert.equal(buttons[2].textContent, "Copy", "copy feedback belongs only to the clicked message");
    await React.act(async () => { buttons[1].click(); buttons[3].click(); await tick(); });
    assert.equal(quoted, "question");
    assert.equal(buttons[1].textContent, "Quoted");
    assert.equal(buttons[3].textContent, "Not quoted");
    assert.match(buttons[3].title, /input/i);
    rejectCopy = true;
    await React.act(async () => { buttons[2].click(); await tick(); });
    assert.equal(buttons[2].textContent, "Copied", "a successful fallback is acknowledged");
    document.execCommand = () => false;
    await React.act(async () => { buttons[2].click(); await tick(); });
    assert.equal(buttons[2].textContent, "Copy failed", "a refused fallback must not claim success");
    document.execCommand = () => { throw new Error("fallback denied"); };
    await React.act(async () => { buttons[2].click(); await tick(); });
    assert.equal(buttons[2].textContent, "Copy failed");
    assert.equal(document.querySelectorAll("textarea").length, 0, "the temporary fallback textarea is removed even on error");
    await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 1600)); });
    assert.deepEqual(buttons.map((button) => button.textContent), ["Copy", "Quote", "Copy", "Quote"]);
    let rejectOldCopy;
    navigator.clipboard.writeText = () => new Promise((_, reject) => { rejectOldCopy = reject; });
    await React.act(async () => { buttons[0].click(); await tick(); });
    navigator.clipboard.writeText = async () => {};
    await React.act(async () => { buttons[0].click(); await tick(); });
    assert.equal(buttons[0].textContent, "Copied");
    await React.act(async () => { rejectOldCopy(new Error("late failure")); await tick(); });
    assert.equal(buttons[0].textContent, "Copied", "an older failure must not overwrite newer feedback");
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
    restoreDom();
  }
});

test("question analysis polls query-encoded remote entry and job IDs", async () => {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  const requests = [];
  const job = { entryId: "question#1/?", jobId: "job#1/?", mode: "question", status: "running" };
  globalThis.fetch = async (input) => {
    requests.push(String(input));
    return response({ jobs: [{ ...job, status: "failed", error: "fixture failure" }] });
  };
  const { MessageView } = await jiti.import("./MessageView.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await React.act(async () => {
      root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(MessageView, {
        message: { role: "user", content: "A question", timestamp: 1 },
        sessionId: SESSION_ID, entryId: job.entryId, remotePeer: "remote-device", questionAnalysisJob: job,
      })));
      await tick();
      await tick();
    });
    assert.equal(requests.length, 1, "a pending remote job must be polled");
    const request = new URL(requests[0], "http://reader.test");
    assert.equal(request.pathname, `/api/remote/sessions/${SESSION_ID}/question-analysis`);
    assert.equal(request.searchParams.get("entryId"), job.entryId);
    assert.equal(request.searchParams.get("jobId"), job.jobId);
    assert.equal(request.searchParams.get("peer"), "remote-device");
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
    globalThis.fetch = previousFetch;
    restoreDom();
  }
});

test("the real chat mounts the inline questionnaire for an active original RPC request", async () => {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  const previousEventSource = globalThis.EventSource;
  const previousWindowEventSource = window.EventSource;
  globalThis.EventSource = ControlledEventSource;
  window.EventSource = ControlledEventSource;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes(`/sessions/${SESSION_ID}/history?`)) return response(historyPage);
    if (url.endsWith(`/sessions/${SESSION_ID}/state`)) return response(idleState);
    if (url.includes(`/sessions/${SESSION_ID}?`)) return response(metadata);
    if (url.includes(`/agent/${SESSION_ID}`) && init?.method === "POST") return response({ success: true, data: [] });
    if (url.includes(`/agent/${SESSION_ID}`)) return response({ running: false, state: idleState.state });
    if (url.includes("/models")) return response({ models: [] });
    return response({});
  };
  const { ChatWindow } = await jiti.import("./ChatWindow.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await React.act(async () => {
      root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(ChatWindow, {
        session, sessionRunning: false, newSessionCwd: null, newSessionDraftKey: null, onOpenFile() {},
      })));
      await tick(); await tick();
    });
    await waitFor(() => container.querySelector(`[data-entry-id="${HISTORY_ASSISTANT_ID}"]`), "history did not mount");
    const source = ControlledEventSource.instances.at(-1);
    const questions = [{ header: "Account", question: "Which account?", options: [
      { label: "Work", description: "Work account" }, { label: "Personal", description: "Personal account" },
    ] }];
    const message = { role: "assistant", content: [{ type: "toolCall", id: "question-tool", name: "ask_user_question", arguments: { questions } }], timestamp: 3, provider: "fixture", model: "fixture-model", stopReason: "toolUse" };
    await React.act(async () => {
      source.emit({ type: "agent_start", runId: "question-run" });
      source.emit({ type: "extension_ui_request", id: "question-request", runtimeGeneration: "gen-1", toolCallId: "question-tool", toolName: "ask_user_question", method: "select", title: "[Account] Which account?", options: ["1. Work — Work account", "2. Personal — Personal account", "3. Type something."] });
      await tick(); await tick();
    });
    assert.equal(container.querySelector('[role="dialog"]'), null, "a request-first questionnaire must not flash the generic dialog");
    await React.act(async () => {
      source.emit({ type: "message_end", message, entryId: "question-entry" });
      source.emit({ type: "tool_execution_start", toolCallId: "question-tool", toolName: "ask_user_question" });
      await tick(); await tick();
    });
    assert.ok(container.querySelector('section[aria-label="Questionnaire"]'), "the real chat should render the inline questionnaire");
    assert.equal(container.querySelector('[role="dialog"]'), null, "the questionnaire must not block the chat with a modal");
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
    globalThis.fetch = previousFetch;
    globalThis.EventSource = previousEventSource;
    window.EventSource = previousWindowEventSource;
    restoreDom();
  }
});
