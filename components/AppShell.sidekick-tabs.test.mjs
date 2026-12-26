import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import test from "node:test";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";
import { createPromptOutboxIndexedDb } from "./prompt-outbox-indexeddb.fixture.mjs";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".module.css")) return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: "export default new Proxy({}, { get: (_, key) => String(key) });" };
  },
});

const jiti = createJiti(import.meta.url, { fsCache: false, jsx: { runtime: "automatic" }, tsconfigPaths: true });
const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const chatWindowSource = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const chatInputSource = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const sidekickSource = await readFile(new URL("./app-shell-sidekick.tsx", import.meta.url), "utf8");
const drawerSource = await readFile(new URL("./SidekickDrawer.tsx", import.meta.url), "utf8");
const { useAppShellSidekick, useAppShellSidekickLifecycle, buildSidekickButtonLabel, SidekickMessageIcon, AppShellSidekickRightPanel } = await jiti.import("./app-shell-sidekick.tsx");
const { SidekickDrawer, writeStoredSideDraft, reserveStoredSideDraftOperation } = await jiti.import("./SidekickDrawer.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { EMBEDDED_SIDEKICK_DISMISS_EVENT } = await jiti.import("../lib/embedded-modal.ts");

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createWebLocksCoordinator() {
  const tails = new Map();
  return {
    request(name, _options, callback) {
      const previous = tails.get(name) ?? Promise.resolve();
      const current = previous.then(() => callback({ name }));
      const tail = current.then(() => undefined, () => undefined);
      tails.set(name, tail);
      tail.then(() => { if (tails.get(name) === tail) tails.delete(name); });
      return current;
    },
  };
}

const sideDraftLocks = createWebLocksCoordinator();

function installDom(mobile = false) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  const raf = (callback) => setTimeout(() => callback(dom.window.performance.now()), 0);
  const caf = (id) => clearTimeout(id);
  const previousLocks = Object.getOwnPropertyDescriptor(dom.window.navigator, "locks");
  const previousMatchMedia = Object.getOwnPropertyDescriptor(dom.window, "matchMedia");
  const elementPrototype = dom.window.HTMLElement.prototype;
  Object.defineProperty(elementPrototype, "attachEvent", { configurable: true, writable: true, value(type, handler) {
    this.addEventListener(String(type).replace(/^on/u, ""), handler);
  } });
  Object.defineProperty(elementPrototype, "detachEvent", { configurable: true, writable: true, value(type, handler) {
    this.removeEventListener(String(type).replace(/^on/u, ""), handler);
  } });
  Object.defineProperty(dom.window.navigator, "locks", { configurable: true, value: sideDraftLocks });
  Object.defineProperty(dom.window, "matchMedia", { configurable: true, value: (query) => ({
    matches: mobile && query === "(max-width: 640px)",
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }) });
  dom.window.requestAnimationFrame = raf;
  dom.window.cancelAnimationFrame = caf;
  const previous = new Map();
  for (const [name, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    indexedDB: createPromptOutboxIndexedDb(),
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Text: dom.window.Text,
    Document: dom.window.Document,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    DOMException: dom.window.DOMException,
    FileReader: dom.window.FileReader,
    IS_REACT_ACT_ENVIRONMENT: true,
    EventSource: class {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;
      constructor() { this.readyState = 1; }
      close() { this.readyState = 2; }
    },
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
  })) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return () => {
    if (previousLocks) Object.defineProperty(dom.window.navigator, "locks", previousLocks);
    else delete dom.window.navigator.locks;
    if (previousMatchMedia) Object.defineProperty(dom.window, "matchMedia", previousMatchMedia);
    else delete dom.window.matchMedia;
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}

function SidekickHarness({ stateRef, sessionIdentity, fileTabs, terminalTabs, initialActiveTabId, initialRightPanelOpen }) {
  const [activeFileTabId, setActiveFileTabId] = React.useState(initialActiveTabId);
  const [rightPanelOpen, setRightPanelOpen] = React.useState(initialRightPanelOpen);
  const state = useAppShellSidekick({
    sessionIdentity,
    activeFileTabId,
    fileTabs,
    terminalTabs,
    rightPanelOpen,
    setActiveFileTabId,
    setRightPanelOpen,
  });
  useAppShellSidekickLifecycle({ sessionId: sessionIdentity, sessionActive: true, onToggle: state.toggleSidekick });
  stateRef.current = { ...state, activeFileTabId, rightPanelOpen, fileTabs, terminalTabs };
  return null;
}

async function mountSidekick({ sessionIdentity = "local:a", fileTabs = [], terminalTabs = [], activeFileTabId = "sidekick", rightPanelOpen = true, iframeParent = false } = {}) {
  const restoreDom = installDom();
  if (iframeParent) Object.defineProperty(window, "parent", { configurable: true, value: { name: "parent-window" } });
  const stateRef = { current: null };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (props = {}) => React.createElement(SidekickHarness, {
    stateRef,
    sessionIdentity,
    fileTabs,
    terminalTabs,
    initialActiveTabId: activeFileTabId,
    initialRightPanelOpen: rightPanelOpen,
    ...props,
  });
  await React.act(async () => {
    root.render(render());
    await tick();
  });
  return {
    root,
    stateRef,
    rerender: async (props) => React.act(async () => {
      root.render(render(props));
      await tick();
    }),
    restoreDom,
  };
}

async function unmountSidekick(mounted) {
  await React.act(async () => {
    mounted.root.unmount();
    await tick();
  });
  mounted.restoreDom();
}

function jsonResponse(body, ok = true, status = 200) {
  return { ok, status, async json() { return body; } };
}

class ConnectedEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances = [];
  constructor(url) {
    this.url = String(url);
    this.readyState = ConnectedEventSource.CONNECTING;
    this.closed = false;
    this.onmessage = null;
    this.onerror = null;
    ConnectedEventSource.instances.push(this);
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = ConnectedEventSource.OPEN;
      const sessionId = decodeURIComponent(this.url.match(/(?:sessions|agent)\/([^/]+)\/events/u)?.[1] ?? "");
      this.onmessage?.({ data: JSON.stringify({ type: "connected", sessionId, runtimeAvailable: true, pendingExtensionUiIds: [] }) });
    });
  }
  close() {
    this.closed = true;
    this.readyState = ConnectedEventSource.CLOSED;
  }
}

function createIndexedDbFixture() {
  const records = new Map();
  const controls = { failNextPut: false, failNextRead: false, failNextDelete: false, putDelay: 0, onPut: null };
  let hasStore = false;
  const database = {
    objectStoreNames: { contains: (name) => hasStore && name === "attachments" },
    createObjectStore() { hasStore = true; },
    transaction() {
      let settled = false;
      const finish = (handler, value) => {
        if (settled) return;
        settled = true;
        handler?.(value);
      };
      const transaction = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore() {
          return {
            get(key) {
              const request = { result: undefined, onsuccess: null, onerror: null };
              setTimeout(() => {
                if (controls.failNextRead) {
                  controls.failNextRead = false;
                  finish(request.onerror);
                  finish(transaction.onabort);
                  return;
                }
                request.result = records.get(key);
                finish(request.onsuccess);
                finish(transaction.oncomplete);
              }, 0);
              return request;
            },
            put(value, key) {
              controls.onPut?.(key, value);
              const delay = controls.putDelay;
              setTimeout(() => {
                if (controls.failNextPut) {
                  controls.failNextPut = false;
                  finish(transaction.onerror);
                  finish(transaction.onabort);
                  return;
                }
                records.set(key, value);
                finish(transaction.oncomplete);
              }, delay);
            },
            delete(key) {
              setTimeout(() => {
                if (controls.failNextDelete) {
                  controls.failNextDelete = false;
                  finish(transaction.onerror);
                  finish(transaction.onabort);
                  return;
                }
                records.delete(key);
                finish(transaction.oncomplete);
              }, 0);
            },
          };
        },
      };
      return transaction;
    },
    close() {},
  };
  return {
    records,
    failNextPut() { controls.failNextPut = true; },
    failNextRead() { controls.failNextRead = true; },
    failNextDelete() { controls.failNextDelete = true; },
    setPutDelay(delay) { controls.putDelay = delay; },
    onPut(handler) { controls.onPut = handler; },
    open() {
      const request = { result: database, onupgradeneeded: null, onsuccess: null, onerror: null };
      setTimeout(() => {
        if (!hasStore) request.onupgradeneeded?.();
        request.onsuccess?.();
      }, 0);
      return request;
    },
  };
}

async function waitForDom(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await React.act(async () => { await tick(); });
  }
  assert.fail(message);
}

const sideInfo = {
  id: "created-side",
  path: "/tmp/created-side.jsonl",
  cwd: "/tmp/reader-project",
  name: "Persisted side",
  created: "2026-01-01T00:00:00.000Z",
  modified: "2026-01-01T00:00:01.000Z",
  messageCount: 4,
  firstMessage: "persisted question",
  parentSessionId: "parent-session",
  relation: { kind: "side", parentSessionId: "parent-session" },
  transient: false,
  sideFirstEntryId: "side-first-user",
  sideMessageCount: 1,
};

function sidekickHistory(info) {
  const messages = [
    { entryId: "parent-user", role: "user", content: "parent history", timestamp: 1 },
    ...(info.sideFirstEntryId ? [
      { entryId: info.sideFirstEntryId, role: "user", content: "persisted question", timestamp: 2 },
      { entryId: "side-answer", role: "assistant", content: [{ type: "text", text: "persisted answer" }], timestamp: 3, model: "fixture-model" },
    ] : []),
  ];
  return {
    kind: "window", sessionId: info.id, leafId: null, revision: "side-fixture", totalMessages: messages.length,
    firstUserEntryId: "parent-user", lastUserEntryId: info.sideFirstEntryId ?? "parent-user", nodeCount: messages.length,
    nodeOffset: 0, before: null, after: null, coverage: { start: true, end: true },
    items: messages.map(({ entryId, ...message }, index) => ({
      entryId, orderKey: [index, 0, 0], role: message.role, sourceType: "message", messageIndex: index,
      turnAnchor: message.role === "user" ? { entryId, messageIndex: index, questionIndex: index, preview: message.content } : null,
      message, contentState: "full", process: false, toolCallCount: 0, deferred: [],
    })),
  };
}

async function mountDrawer({ messagesInfo = sideInfo, historyImpl = sidekickHistory, sessionId = "parent-session", fetchImpl, agentFetchImpl, eventSourceClass, busy = false, remotePeer = null, modelList = [{ id: "fixture-model", name: "Fixture model", provider: "fixture" }], defaultModel = { provider: "fixture", modelId: "fixture-model" }, defaultThinkingLevel = "low", storage = null, indexedDb = null, locks = sideDraftLocks, mobile = false, portal = false }) {
  const restoreDom = installDom(mobile);
  if (portal) {
    const topbarPortal = document.createElement("div");
    topbarPortal.id = "reader-session-topbar-sidekick";
    document.body.appendChild(topbarPortal);
  }
  if (storage) Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
  if (indexedDb) Object.defineProperty(window, "indexedDB", { configurable: true, value: indexedDb });
  if (locks) Object.defineProperty(window.navigator, "locks", { configurable: true, value: locks });
  if (eventSourceClass) {
    globalThis.EventSource = eventSourceClass;
    window.EventSource = eventSourceClass;
  }
  const previousFetch = globalThis.fetch;
  const calls = [];
  const state = {
    isStreaming: false, isPromptRunning: busy, isBashRunning: false, isCompacting: false,
    autoCompactionEnabled: true, branchPosition: { leafId: null, pending: false }, model: null, thinkingLevel: "auto",
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method ?? "GET", body: init.body });
    if (/\/sessions\/[^/]+\/side(?:[/?]|$)/u.test(url)) return fetchImpl(input, init);
    if (url.includes(`/sessions/${messagesInfo.id}/history?`)) return jsonResponse(historyImpl(messagesInfo));
    if (url.includes(`/sessions/${messagesInfo.id}/state`)) return jsonResponse({ running: true, state });
    if (url.includes(`/sessions/${messagesInfo.id}?`)) return jsonResponse({
      sessionId: messagesInfo.id, leafId: null, tree: [], context: { messages: [], entryIds: [], model: null, thinkingLevel: "auto" },
    });
    if (url.includes(`/agent/${messagesInfo.id}`) && agentFetchImpl) return agentFetchImpl(input, init);
    if (url.includes(`/agent/${messagesInfo.id}`)) return jsonResponse({ running: true, state, success: true, data: [] });
    if (url.includes("/models")) return jsonResponse({ models: [] });
    return jsonResponse({});
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root = createRoot(container);
  let rootMounted = true;
  const countRef = { value: null };
  const renderDrawer = ({ open = true, key = "drawer", nextSessionId = sessionId, nextRemotePeer = remotePeer, nextDefaultModel = defaultModel, nextDefaultThinkingLevel = defaultThinkingLevel } = {}) => React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(SidekickDrawer, {
    key,
    sessionId: nextSessionId,
    open,
    remotePeer: nextRemotePeer,
    placement: "sidebar",
    onClose() {},
    onCountChange: (count) => { countRef.value = count; },
    modelList,
    defaultModel: nextDefaultModel,
    defaultThinkingLevel: nextDefaultThinkingLevel,
  }));
  await React.act(async () => {
    root.render(renderDrawer());
    await tick();
  });
  return {
    container,
    root,
    countRef,
    calls,
    async rerender(props) {
      await React.act(async () => { root.render(renderDrawer(props)); await tick(); });
    },
    async unmountRoot() {
      if (!rootMounted) return;
      await React.act(async () => { root.unmount(); await tick(); });
      rootMounted = false;
    },
    async remount(props = {}) {
      if (rootMounted) await this.unmountRoot();
      root = createRoot(container);
      rootMounted = true;
      await React.act(async () => { root.render(renderDrawer(props)); await tick(); });
    },
    async unmount() {
      await this.unmountRoot();
      container.remove();
      globalThis.fetch = previousFetch;
      restoreDom();
    },
  };
}

async function mountDrawerPeer({ sessionId = "parent-session", modelList = [{ id: "fixture-model", name: "Fixture model", provider: "fixture" }], defaultModel = { provider: "fixture", modelId: "fixture-model" }, defaultThinkingLevel = "low" } = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const countRef = { value: null };
  await React.act(async () => {
    root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(SidekickDrawer, {
      key: "peer-drawer",
      sessionId,
      open: true,
      remotePeer: null,
      placement: "sidebar",
      onClose() {},
      onCountChange: (count) => { countRef.value = count; },
      modelList,
      defaultModel,
      defaultThinkingLevel,
    })));
    await tick();
  });
  return {
    container,
    countRef,
    async unmount() {
      await React.act(async () => { root.unmount(); await tick(); });
      container.remove();
    },
  };
}

function createGatedWebLocksCoordinator() {
  const base = createWebLocksCoordinator();
  let gated = false;
  const waiting = [];
  return {
    request(name, options, callback) {
      if (!gated) return base.request(name, options, callback);
      return new Promise((resolve, reject) => waiting.push({ name, options, callback, resolve, reject }));
    },
    gate() { gated = true; },
    release() {
      gated = false;
      for (const request of waiting.splice(0)) {
        Promise.resolve(base.request(request.name, request.options, request.callback)).then(request.resolve, request.reject);
      }
    },
    get waiting() { return waiting.length; },
  };
}

function quoteIntoSidekick(value, identity = {}) {
  window.dispatchEvent(new window.CustomEvent("pi-sidekick-quote", { detail: { text: value, ...identity } }));
}

async function attachFixtureImage(container, content = "fixture", name = "fixture.png") {
  const textarea = container.querySelector("textarea");
  assert.ok(textarea);
  const file = new window.File([content], name, { type: "image/png" });
  const paste = new window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", {
    configurable: true,
    value: { items: [{ type: "image/png", getAsFile: () => file }] },
  });
  await React.act(async () => {
    textarea.dispatchEvent(paste);
    await tick();
    await tick();
  });
}

async function editComposerText(container, value) {
  const textarea = container.querySelector("textarea");
  assert.ok(textarea);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  assert.ok(setter);
  await React.act(async () => {
    textarea.focus();
    setter.call(textarea, value);
    const propertyChange = new window.Event("propertychange", { bubbles: true });
    Object.defineProperty(propertyChange, "propertyName", { configurable: true, value: "value" });
    textarea.dispatchEvent(propertyChange);
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
    textarea.dispatchEvent(new window.Event("change", { bubbles: true }));
    await tick();
  });
}

function installIndexedDb(indexedDb) {
  const domWindow = globalThis.window;
  const oldGlobal = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const oldWindow = Object.getOwnPropertyDescriptor(domWindow, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, writable: true, value: indexedDb });
  Object.defineProperty(domWindow, "indexedDB", { configurable: true, writable: true, value: indexedDb });
  return () => {
    if (oldWindow) Object.defineProperty(domWindow, "indexedDB", oldWindow);
    else delete domWindow.indexedDB;
    if (oldGlobal) Object.defineProperty(globalThis, "indexedDB", oldGlobal);
    else delete globalThis.indexedDB;
  };
}

function createSharedStorage() {
  const values = new Map();
  let writesBlocked = false;
  return {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.has(String(key)) ? values.get(String(key)) : null; },
    setItem(key, value) { if (writesBlocked) throw new Error("storage write blocked"); values.set(String(key), String(value)); },
    removeItem(key) { values.delete(String(key)); },
    clear() { values.clear(); },
    setWritesBlocked(value) { writesBlocked = value; },
  };
}

function createStorageWindow(sharedStorage, locks, indexedDb) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  Object.defineProperty(dom.window, "localStorage", { configurable: true, value: sharedStorage });
  Object.defineProperty(dom.window, "indexedDB", { configurable: true, value: indexedDb });
  if (locks) Object.defineProperty(dom.window.navigator, "locks", { configurable: true, value: locks });
  return { window: dom.window, close: () => dom.window.close() };
}

function callWithWindow(ownerWindow, callback) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: ownerWindow });
  try {
    return callback();
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete globalThis.window;
  }
}

function snapshot(stateRef) {
  const state = stateRef.current;
  return {
    activeFileTabId: state.activeFileTabId,
    rightPanelOpen: state.rightPanelOpen,
    sidekickOpen: state.sidekickOpen,
    sidekickRightPanelOpen: state.sidekickRightPanelOpen,
    sidekickCount: state.sidekickCount,
    selectionToolbar: state.selectionToolbar,
    fileTabs: state.fileTabs,
    terminalTabs: state.terminalTabs,
  };
}

test("Sidekick drawer keeps first-question creation atomic across reloads", () => {
  assert.match(drawerSource, /sideSessionCreateUrl\(sessionId, remotePeer\)/);
  assert.match(drawerSource, /setActiveId\(nextId\)|setActiveId\(info\.id\)/);
  assert.doesNotMatch(drawerSource, /initialPrompt|initialImages/);
  assert.doesNotMatch(drawerSource, /sideSessionForkUrl\(sessionId, remotePeer\)/);
  assert.match(drawerSource, /SIDE_PROXY_BODY_LIMIT_BYTES = 128 \* 1024 \* 1024/);
  assert.match(drawerSource, /larger than the 128 MiB transport limit/);
});

test("Side draft writes serialize two independent windows across a delayed IDB put", async () => {
  const indexedDb = createIndexedDbFixture();
  const sharedStorage = createSharedStorage();
  const locks = createWebLocksCoordinator();
  const first = createStorageWindow(sharedStorage, locks, indexedDb);
  const second = createStorageWindow(sharedStorage, locks, indexedDb);
  const firstPut = new Promise((resolve) => indexedDb.onPut(resolve));
  indexedDb.setPutDelay(40);
  try {
    const writeFirst = callWithWindow(first.window, () => writeStoredSideDraft("parent-session", null, "thread-a", {
      draft: "window A",
      images: [{ data: "aW1hZ2UtYQ==", mimeType: "image/png" }],
      operationKey: "operation-a",
      operationFingerprint: "fingerprint-a",
    }));
    await firstPut;
    const writeSecond = callWithWindow(second.window, () => writeStoredSideDraft("parent-session", null, "thread-b", {
      draft: "window B",
      images: [{ data: "aW1hZ2UtYg==", mimeType: "image/png" }],
      operationKey: "operation-b",
      operationFingerprint: "fingerprint-b",
    }));
    await tick();
    assert.equal(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"), null, "the second window must wait for the first store transaction");
    indexedDb.setPutDelay(0);
    assert.equal(await writeFirst, true);
    assert.equal(await writeSecond, true);
    const stored = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    assert.equal(stored.schemaVersion, 2);
    assert.equal(stored.drafts["thread-a"].draft, "window A", "the delayed writer must retain its own thread");
    assert.equal(stored.drafts["thread-b"].draft, "window B", "the later window must merge the latest whole store");
    assert.ok(indexedDb.records.has(stored.drafts["thread-a"].imageStoreKey));
    assert.ok(indexedDb.records.has(stored.drafts["thread-b"].imageStoreKey));
  } finally {
    indexedDb.onPut(null);
    first.close();
    second.close();
  }
});

test("Side draft CAS preserves a newer same-thread save and close from a stale window", async () => {
  const indexedDb = createIndexedDbFixture();
  const sharedStorage = createSharedStorage();
  const locks = createWebLocksCoordinator();
  const first = createStorageWindow(sharedStorage, locks, indexedDb);
  const second = createStorageWindow(sharedStorage, locks, indexedDb);
  try {
    assert.equal(await callWithWindow(first.window, () => writeStoredSideDraft("parent-session", null, "same-thread", {
      draft: "base draft",
      images: [],
      operationKey: "base-operation",
      operationFingerprint: "base-fingerprint",
    })), true);
    const initial = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const initialRevision = initial.drafts["same-thread"].draftRevision;
    const newerPut = new Promise((resolve) => indexedDb.onPut(resolve));
    indexedDb.setPutDelay(40);
    const newer = callWithWindow(second.window, () => writeStoredSideDraft("parent-session", null, "same-thread", {
      draft: "newer window",
      images: [{ data: "bmV3ZXI=", mimeType: "image/png" }],
      operationKey: "new-operation",
      operationFingerprint: "new-fingerprint",
    }, { expectedDraftRevision: initialRevision }));
    await newerPut;
    const stale = callWithWindow(first.window, () => writeStoredSideDraft("parent-session", null, "same-thread", {
      draft: "stale window",
      images: [{ data: "c3RhbGU=", mimeType: "image/png" }],
      operationKey: "stale-operation",
      operationFingerprint: "stale-fingerprint",
    }, { expectedDraftRevision: initialRevision }));
    indexedDb.setPutDelay(0);
    assert.equal(await newer, true);
    assert.equal(await stale, false, "a stale same-thread writer must fail its revision CAS after the newer commit");
    const stored = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    assert.equal(stored.drafts["same-thread"].draft, "newer window");
    assert.equal(stored.drafts["same-thread"].operationKey, "new-operation");
    assert.ok(indexedDb.records.has(stored.drafts["same-thread"].imageStoreKey));
    const staleClose = await callWithWindow(first.window, () => writeStoredSideDraft("parent-session", null, "same-thread", { draft: "", images: [] }, { expectedDraftRevision: initialRevision }));
    assert.equal(staleClose, false, "a stale close must not clear a newer same-thread draft");
    assert.ok(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local")).drafts["same-thread"]);
  } finally {
    indexedDb.onPut(null);
    first.close();
    second.close();
  }
});

test("Side draft operation reservation reuses one key per persisted draft and receipt dedups one POST", async () => {
  const indexedDb = createIndexedDbFixture();
  const sharedStorage = createSharedStorage();
  const locks = createWebLocksCoordinator();
  const first = createStorageWindow(sharedStorage, locks, indexedDb);
  const second = createStorageWindow(sharedStorage, locks, indexedDb);
  const posts = [];
  const receipts = new Map();
  let sideCreates = 0;
  let providerRequests = 0;
  try {
    const initialDraft = { draft: "same persisted question", images: [], provider: "fixture", modelId: "fixture-model", thinkingLevel: "low" };
    assert.equal(await callWithWindow(first.window, () => writeStoredSideDraft("parent-session", null, "same-thread", initialDraft)), true);
    const initial = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const initialRevision = initial.drafts["same-thread"].draftRevision;
    const submit = async (ownerWindow, candidateOperationKey) => {
      const reservation = await callWithWindow(ownerWindow, () => reserveStoredSideDraftOperation("parent-session", null, "same-thread", {
        ...initialDraft,
        operationFingerprint: JSON.stringify({ message: initialDraft.draft }),
      }, candidateOperationKey, { expectedDraftRevision: initialRevision }));
      assert.ok(reservation, "a same-content concurrent sender must reserve or reuse an operation key");
      posts.push({ idempotencyKey: reservation.operationKey });
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (!receipts.has(reservation.operationKey)) {
        receipts.set(reservation.operationKey, true);
        sideCreates += 1;
        providerRequests += 1;
      }
      return reservation.operationKey;
    };
    const [firstKey, secondKey] = await Promise.all([submit(first.window, "K1"), submit(second.window, "K2")]);
    assert.equal(firstKey, secondKey, "two windows must use one reserved operation identity");
    assert.equal(posts.length, 2);
    assert.equal(sideCreates, 1, "the receipt boundary must create at most one Side");
    assert.equal(providerRequests, 1, "the receipt boundary must start at most one Provider request");
    const mismatch = await callWithWindow(second.window, () => reserveStoredSideDraftOperation("parent-session", null, "same-thread", {
      draft: "changed content",
      images: [],
      operationFingerprint: JSON.stringify({ message: "changed content" }),
    }, "K3", { expectedDraftRevision: initialRevision }));
    assert.equal(mismatch, null, "a content/revision mismatch must fail closed");

    assert.equal(await callWithWindow(first.window, () => writeStoredSideDraft("parent-session", null, "independent-thread", initialDraft)), true);
    const independent = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const independentReservation = await callWithWindow(second.window, () => reserveStoredSideDraftOperation("parent-session", null, "independent-thread", {
      ...initialDraft,
      operationFingerprint: JSON.stringify({ message: initialDraft.draft }),
    }, "K4", { expectedDraftRevision: independent.drafts["independent-thread"].draftRevision }));
    assert.notEqual(independentReservation?.operationKey, firstKey, "independent thread identities must not be deduplicated by equal text");
  } finally {
    first.close();
    second.close();
  }
});

test("Sidekick concurrent UI submissions reuse one reserved key at the receipt boundary", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const posts = [];
  // This is a controlled UI receipt mock. Real receipt replay/dedup is covered separately by fork-route.test.mjs.
  const receipts = new Map();
  let sideCreates = 0;
  let providerRequests = 0;
  const mounted = await mountDrawer({
    storage: sharedStorage,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      const body = JSON.parse(init.body);
      posts.push(body);
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (!receipts.has(body.idempotencyKey)) {
        receipts.set(body.idempotencyKey, true);
        sideCreates += 1;
        providerRequests += 1;
      }
      const info = { ...sideInfo, id: sideInfo.id, sideFirstEntryId: `ui-first-${body.idempotencyKey}`, relation: { kind: "side", parentSessionId: "parent-session" } };
      return jsonResponse({ sessionId: info.id, info });
    },
  });
  let peer;
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the first shared-storage UI did not mount");
    quoteIntoSidekick("shared UI question");
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === "shared UI question", "the first UI did not persist the shared draft");
    peer = await mountDrawerPeer();
    await waitForDom(() => peer.container.querySelector("textarea")?.value === "shared UI question", "the second UI did not restore the shared draft");
    await React.act(async () => {
      mounted.container.querySelector('button[aria-label="Send"]').click();
      peer.container.querySelector('button[aria-label="Send"]').click();
      await tick();
    });
    await waitForDom(() => posts.length === 2 && sideCreates === 1, "the two UI submissions did not reach one receipt-deduplicated Side");
    assert.equal(posts[0].idempotencyKey, posts[1].idempotencyKey, "concurrent UI sends must reuse the reserved key");
    const expectedSideId = sideInfo.id;
    await waitForDom(() => mounted.countRef.value === 1 && peer.countRef.value === 1
      && mounted.container.querySelector(`[role="tab"][aria-selected="true"][data-sidekick-thread-id="${expectedSideId}"]`)
      && peer.container.querySelector(`[role="tab"][aria-selected="true"][data-sidekick-thread-id="${expectedSideId}"]`), "both UI components did not finalize the same real Side identity");
    assert.equal(sideCreates, 1);
    assert.equal(providerRequests, 1);
    assert.equal(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"), null, "both idempotent finalizers must leave no shared draft entry");
    assert.equal(mounted.container.querySelector('[role="alert"]'), null, "the first finalizer must not report an error");
    assert.equal(peer.container.querySelector('[role="alert"]'), null, "an absent entry after the other finalizer must be treated as success");
  } finally {
    if (peer) await peer.unmount();
    await mounted.unmount();
  }
});

test("Sidekick keeps a newer draft when a successful response races finalize", { timeout: 15_000 }, async () => {
  const indexedDb = createIndexedDbFixture();
  const sharedStorage = createSharedStorage();
  const locks = createWebLocksCoordinator();
  const second = createStorageWindow(sharedStorage, locks, indexedDb);
  const posts = [];
  let resolvePost;
  let postInfo;
  const mounted = await mountDrawer({
    storage: sharedStorage,
    indexedDb,
    locks,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      postInfo = JSON.parse(init.body);
      posts.push(postInfo);
      return new Promise((resolve) => { resolvePost = resolve; });
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the finalize-conflict composer did not mount");
    quoteIntoSidekick("original operation");
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === "original operation", "the original operation did not persist");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => posts.length === 1 && postInfo.idempotencyKey, "the original operation was not posted");
    const before = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const threadId = Object.keys(before.drafts)[0];
    const newer = await callWithWindow(second.window, () => writeStoredSideDraft("parent-session", null, threadId, {
      draft: "new content from the other tab",
      images: [],
      operationKey: "new-operation-after-submit",
      operationFingerprint: "new-fingerprint-after-submit",
      provider: "fixture",
      modelId: "fixture-model",
      thinkingLevel: "low",
    }, { expectedDraftRevision: before.drafts[threadId].draftRevision }));
    assert.equal(newer, true, "the competing tab must be able to commit its newer draft");
    resolvePost(jsonResponse({ sessionId: "conflict-side", info: { ...sideInfo, id: "conflict-side", sideFirstEntryId: "conflict-first", sideMessageCount: 1 } }));
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("draft changed in another tab"), "the successful response did not expose the finalize conflict");
    assert.equal(mounted.countRef.value, 0, "a finalize conflict must not report a bound Side in the stale component");
    assert.equal(posts.length, 1);
    const stored = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    assert.equal(stored.drafts[threadId].draft, "new content from the other tab", "finalize must not clear newer content");
    assert.equal(stored.drafts[threadId].operationKey, "new-operation-after-submit", "finalize must not overwrite a newer operation identity");
  } finally {
    if (resolvePost) resolvePost(jsonResponse({ error: "test cleanup" }, false, 500));
    second.close();
    await mounted.unmount();
  }
});

test("Sidekick enters pending before reserve and preserves a switched draft through close and reopen", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const locks = createGatedWebLocksCoordinator();
  const posts = [];
  let resolvePost;
  const delayedInfo = { ...sideInfo, id: "real-delayed-side", sideFirstEntryId: "delayed-first", sideMessageCount: 1 };
  const mounted = await mountDrawer({
    messagesInfo: delayedInfo,
    storage: sharedStorage,
    locks,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      posts.push(JSON.parse(init.body));
      return new Promise((resolve) => { resolvePost = resolve; });
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the delayed-reserve composer did not mount");
    quoteIntoSidekick("pending question with attachment");
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === "pending question with attachment", "the pending question did not persist before reserve");
    const originalThreadId = Object.keys(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local")).drafts).find((id) => id);
    assert.ok(originalThreadId);
    locks.gate();
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => locks.waiting > 0 && mounted.container.querySelector('button[aria-label="Send"]').disabled, "reserve did not enter UI pending before waiting for the Web Lock");
    assert.equal(mounted.container.querySelector("textarea").value, "");
    assert.match(mounted.container.querySelector(".sidekick-question")?.textContent ?? "", /pending question with attachment/);
    await React.act(async () => { mounted.container.querySelector('button[aria-label="New topic"]').click(); await tick(); });
    await waitForDom(() => mounted.container.querySelectorAll('[role="tab"]').length === 2 && mounted.container.querySelector("textarea").value === "", "switching to a new topic did not remain available while the old topic was pending");
    await React.act(async () => { quoteIntoSidekick("new topic must not be lost"); await tick(); });
    await waitForDom(() => mounted.container.querySelector("textarea").value === "new topic must not be lost", "a new topic remains locally recoverable while the first reserve owns the storage lock");
    const pendingTab = mounted.container.querySelector(`[role="tab"][data-sidekick-thread-id="${originalThreadId}"]`);
    assert.ok(pendingTab, "the pending thread tab disappeared");
    await React.act(async () => { pendingTab.click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector("textarea").value === ""
      && mounted.container.querySelector(".sidekick-question")?.textContent?.includes("pending question with attachment"), "the original pending topic could not be revisited");
    const pendingClose = pendingTab.parentElement?.querySelector('button[aria-label^="Close topic"]');
    assert.ok(pendingClose, "the pending thread close action was not rendered");
    assert.equal(pendingClose.disabled, true, "a pending thread must not be cleared by close");
    const newTab = [...mounted.container.querySelectorAll('[role="tab"]')].find((tab) => tab !== pendingTab);
    assert.ok(newTab);
    await React.act(async () => { newTab.click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector("textarea").value === "new topic must not be lost", "switching back to the new topic lost its text");

    locks.release();
    await waitForDom(() => posts.length === 1
      && Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {}).some((draft) => draft.operationKey)
      && Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {}).some((draft) => draft.draft === "new topic must not be lost"), "the delayed reserve did not commit its identity and the queued new topic save");
    assert.equal(posts[0].message, "pending question with attachment");
    const pendingDraft = Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local")).drafts).find((draft) => draft.operationKey);
    assert.equal(pendingDraft.draft, "pending question with attachment");
    await mounted.rerender({ open: false });
    await mounted.rerender({ open: true });
    resolvePost(jsonResponse({ sessionId: delayedInfo.id, info: delayedInfo }));
    await waitForDom(() => mounted.countRef.value === 1 && mounted.container.querySelector('[role="tab"][data-sidekick-thread-id="real-delayed-side"]'), "the successful response did not bind the real Side after drawer close and reopen");
    assert.equal(posts.length, 1, "reopen must not resend the accepted operation");
    const retained = Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {});
    assert.equal(retained.length, 1, "only the switched new topic should remain in shared draft storage");
    assert.equal(retained[0].draft, "new topic must not be lost");
    await React.act(async () => { mounted.container.querySelector('[role="tab"][data-sidekick-thread-id="real-delayed-side"]').click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector('[role="tab"][aria-selected="true"][data-sidekick-thread-id="real-delayed-side"]'), "returning to the completed topic did not select the real session id");
  } finally {
    if (locks.waiting) locks.release();
    if (resolvePost) resolvePost(jsonResponse({ error: "test cleanup" }, false, 500));
    await mounted.unmount();
  }
});

for (const mobile of [false, true]) {
  test(`Sidekick model filter ${mobile ? "waits for input on mobile" : "autofocuses on desktop"}`, async () => {
    const modelList = Array.from({ length: 9 }, (_, index) => ({ id: `model-${index}`, name: `Model ${index}`, provider: "fixture" }));
    const mounted = await mountDrawer({
      mobile,
      modelList,
      defaultModel: { provider: "fixture", modelId: "model-0" },
      fetchImpl: async () => jsonResponse({ sessions: [] }),
    });
    try {
      await waitForDom(() => mounted.container.querySelector("textarea"), "the Sidekick composer did not mount");
      const button = mounted.container.querySelector('button[aria-label="Select model"]');
      assert.ok(button);
      await React.act(async () => { button.focus(); button.click(); });
      const filter = document.querySelector('input[aria-label="Filter models…"]');
      assert.ok(filter, "nine visible models must show the filter");
      assert.equal(document.activeElement === filter, !mobile);
      if (mobile) {
        await React.act(async () => filter.focus());
        assert.equal(document.activeElement, filter, "the filter remains focusable on request");
      }
    } finally {
      await mounted.unmount();
    }
  });
}

test("Sidekick keeps the mobile topic header inside the drawer", async () => {
  const mounted = await mountDrawer({
    mobile: true,
    portal: true,
    fetchImpl: async (_input, init = {}) => (init.method ?? "GET") === "GET"
      ? jsonResponse({ sessions: [] })
      : jsonResponse({ error: "unexpected POST" }, false, 500),
  });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the mobile Sidekick composer did not mount");
    const header = mounted.container.querySelector('[data-sidekick-header="true"]');
    assert.ok(header, "the mobile topic header must stay inside the drawer");
    assert.equal(header.parentElement?.getAttribute("data-sidekick-drawer"), "true");
    assert.equal(document.getElementById("reader-session-topbar-sidekick")?.querySelector('[data-sidekick-header="true"]'), null, "mobile must not portal the topic header into the session top bar");
    assert.ok(mounted.container.querySelector('button[aria-label="New topic"]'), "the mobile new-topic action must remain discoverable");
    assert.match(source, /sidekickOpen && !isMobile/, "mobile must not reserve the top bar for a non-portaled header");
  } finally {
    await mounted.unmount();
  }
});

test("mobile Sidekick suppresses the main composer controls while the Sidekick remains mounted", () => {
  assert.match(chatInputSource, /hidden\?: boolean/);
  assert.match(chatInputSource, /display: hidden \? "none" : undefined/);
  assert.match(chatWindowSource, /const mainComposerHidden = isMobile && \(sidekickIsOpen \|\| sidekickRightPanelIsOpen\);/);
  assert.match(chatWindowSource, /<ChatInput[\s\S]*hidden=\{mainComposerHidden\}/);
});

test("Sidekick lists topics newest first and opens the newest topic", async () => {
  const sessions = [1, 2, 3, 4].map((index) => ({
    ...sideInfo,
    id: `created-side-${index}`,
    created: `2026-01-0${index}T00:00:00.000Z`,
    modified: `2026-01-0${index}T00:00:01.000Z`,
    firstMessage: `persisted question ${index}`,
    sideFirstEntryId: `side-first-user-${index}`,
  }));
  const mounted = await mountDrawer({
    messagesInfo: sessions.at(-1),
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions });
      return jsonResponse({ error: "unexpected POST" }, false, 500);
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelectorAll('[role="tab"]').length === sessions.length, "the Side topics did not load");
    const tabs = [...mounted.container.querySelectorAll('[role="tab"]')];
    assert.deepEqual(tabs.map((tab) => tab.textContent), ["Topic 4", "Topic 3", "Topic 2", "Topic 1"]);
    assert.deepEqual(tabs.map((tab) => tab.dataset.sidekickThreadId), sessions.toReversed().map((session) => session.id));
    assert.equal(mounted.container.querySelector('[role="tab"][aria-selected="true"]')?.dataset.sidekickThreadId, sessions.at(-1).id);
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick keeps ChatWindow quotes through deferred empty-list hydration and reopen", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const pendingLists = [];
  let releaseLists = false;
  const fetchImpl = async (_input, init = {}) => {
    if ((init.method ?? "GET") !== "GET") return jsonResponse({ error: "unexpected POST" }, false, 500);
    if (!releaseLists) return new Promise((resolve) => pendingLists.push(resolve));
    return jsonResponse({ sessions: [] });
  };
  const mounted = await mountDrawer({ storage: sharedStorage, fetchImpl });
  try {
    await waitForDom(() => pendingLists.length > 0, "the empty Side list did not enter the deferred state");
    quoteIntoSidekick("deferred quote one", { sessionId: "parent-session", remotePeer: null });
    quoteIntoSidekick("deferred quote two", { sessionId: "parent-session", remotePeer: null });
    assert.equal(mounted.container.querySelector("textarea"), null, "the composer must stay behind the pending list load");
    releaseLists = true;
    for (const resolve of pendingLists.splice(0)) resolve(jsonResponse({ sessions: [] }));
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "deferred quote one\n\ndeferred quote two", "quotes were overwritten when the empty list hydrated");
    const saved = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    assert.equal(Object.values(saved.drafts)[0].draft, "deferred quote one\n\ndeferred quote two");
    assert.equal(mounted.calls.filter((call) => call.method === "POST").length, 0, "hydration must not submit a quote");

    await mounted.rerender({ open: false });
    quoteIntoSidekick("quote while closed", { sessionId: "parent-session", remotePeer: null });
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local")).drafts)[0].draft.endsWith("quote while closed"), "a quote while closed was not persisted to the current draft");
    await mounted.rerender({ open: true });
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "deferred quote one\n\ndeferred quote two\n\nquote while closed", "reopening lost a quote that arrived while the drawer was closed");
    assert.equal(mounted.calls.filter((call) => call.method === "POST").length, 0);
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick quote focuses the composer, places the caret at the end, and reveals the final line", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const mounted = await mountDrawer({
    storage: sharedStorage,
    fetchImpl: async (_input, init = {}) => (init.method ?? "GET") === "GET"
      ? jsonResponse({ sessions: [] })
      : jsonResponse({ error: "unexpected POST" }, false, 500),
  });
  const outside = document.createElement("button");
  outside.type = "button";
  mounted.container.append(outside);
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the Side composer did not mount");
    const textarea = mounted.container.querySelector("textarea");
    assert.ok(textarea);
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 240 });
    outside.focus();
    assert.equal(document.activeElement, outside, "the focus probe must start outside the Side composer");
    await React.act(async () => { quoteIntoSidekick("selected text", { sessionId: "parent-session", remotePeer: null }); await tick(); });
    await waitForDom(() => textarea.value === "selected text" && document.activeElement === textarea,
      "a quoted Side question must focus its composer after the text is inserted");
    assert.equal(textarea.selectionStart, textarea.value.length, "the quoted Side question must place the caret at the end");
    assert.equal(textarea.selectionEnd, textarea.value.length, "the quoted Side question must leave a collapsed caret");
    assert.equal(textarea.scrollTop, textarea.scrollHeight, "the quoted Side question must reveal its final line");
  } finally {
    outside.remove();
    await mounted.unmount();
  }
});

test("Sidekick keeps ChatWindow quotes when a historical Side list hydrates", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const pendingLists = [];
  let releaseLists = false;
  const fetchImpl = async (_input, init = {}) => {
    if ((init.method ?? "GET") !== "GET") return jsonResponse({ error: "unexpected POST" }, false, 500);
    if (!releaseLists) return new Promise((resolve) => pendingLists.push(resolve));
    return jsonResponse({ sessions: [sideInfo] });
  };
  const mounted = await mountDrawer({ storage: sharedStorage, fetchImpl });
  try {
    await waitForDom(() => pendingLists.length > 0, "the historical Side list did not enter the deferred state");
    quoteIntoSidekick("historical Side quote", { sessionId: "parent-session", remotePeer: null });
    releaseLists = true;
    for (const resolve of pendingLists.splice(0)) resolve(jsonResponse({ sessions: [sideInfo] }));
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "historical Side quote", "the quote was overwritten while a historical Side hydrated");
    assert.match(mounted.container.textContent, /persisted answer/);
    assert.doesNotMatch(mounted.container.textContent, /parent history/);
    assert.equal(mounted.calls.filter((call) => call.method === "POST" && /\/side(?:\?|$)/u.test(call.url)).length, 0, "historical hydration must not submit a quote");

    await mounted.rerender({ open: false });
    await mounted.rerender({ open: true });
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "historical Side quote", "reopening the historical Side lost the quote draft");
    assert.equal(mounted.calls.filter((call) => call.method === "POST" && /\/side(?:\?|$)/u.test(call.url)).length, 0);
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick binds deferred quotes to the current session and remote peer", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  let listCalls = 0;
  const mounted = await mountDrawer({
    storage: sharedStorage,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") !== "GET") return jsonResponse({ error: "unexpected POST" }, false, 500);
      listCalls += 1;
      if (listCalls <= 2) return jsonResponse({ error: "list unavailable" }, false, 503);
      return jsonResponse({ sessions: [] });
    },
  });
  try {
    quoteIntoSidekick("parent A", { sessionId: "parent-session", remotePeer: null });
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "parent A", "a quote was lost when the initial list failed");
    assert.equal(Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local")).drafts)[0].draft, "parent A");

    await mounted.rerender({ nextSessionId: "session-b", nextRemotePeer: "peer-b", open: true });
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "", "the new session inherited the old draft");
    quoteIntoSidekick("wrong session", { sessionId: "parent-session", remotePeer: null });
    await React.act(async () => { await tick(); });
    assert.equal(mounted.container.querySelector("textarea").value, "", "a stale session quote leaked into the new session");
    quoteIntoSidekick("session B", { sessionId: "session-b", remotePeer: "peer-b" });
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "session B", "the current session quote did not arrive");
    assert.equal(Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:session-b:remote:peer-b")).drafts)[0].draft, "session B");

    await mounted.rerender({ nextSessionId: "parent-session", nextRemotePeer: null, open: true });
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "parent A", "switching back did not restore the original session draft");
    assert.equal(mounted.container.querySelector("textarea").value.includes("session B"), false, "a different session draft leaked across a peer switch");
    assert.equal(mounted.calls.filter((call) => call.method === "POST").length, 0);
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick shows the first question immediately while atomic creation is pending", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const posts = [];
  let resolvePost;
  const mounted = await mountDrawer({
    storage: sharedStorage,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      posts.push(JSON.parse(init.body));
      return new Promise((resolve) => { resolvePost = resolve; });
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the first-question composer did not mount");
    quoteIntoSidekick("slow first question");
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "slow first question", "the first question did not enter the composer");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => posts.length === 1
      && mounted.container.querySelector("textarea")?.value === ""
      && mounted.container.querySelector(".sidekick-question")?.textContent?.includes("slow first question")
      && mounted.container.querySelector('[role="status"]')?.textContent?.includes("Starting Side Ask"), "the pending first question did not render immediately");
    assert.doesNotMatch(mounted.container.textContent, /How Side Ask context and runs work/);
    assert.equal(mounted.container.querySelector('button[aria-label="Send"]').disabled, true);

    resolvePost(jsonResponse({ sessionId: sideInfo.id, info: sideInfo }));
    await waitForDom(() => mounted.container.querySelector(`[role="tab"][data-sidekick-thread-id="${sideInfo.id}"]`), "the pending first question did not bind to the created Side");
  } finally {
    resolvePost?.(jsonResponse({ error: "test cleanup" }, false, 500));
    await mounted.unmount();
  }
});

test("Sidekick keeps a delayed first-question failure on its originating thread", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const posts = [];
  const pendingPosts = [];
  const mounted = await mountDrawer({
    storage: sharedStorage,
    fetchImpl: async (_input, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET") {
        if (init.headers?.["x-reader-side-recovery-key"]) return jsonResponse({ safeToRetry: true, error: "still unavailable" }, false, 503);
        return jsonResponse({ sessions: [] });
      }
      posts.push(JSON.parse(init.body));
      return new Promise((resolve) => pendingPosts.push(resolve));
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the originating draft composer did not mount");
    quoteIntoSidekick("question A");
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === "question A", "question A did not persist");
    const threadA = Object.keys(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0];
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => posts.length === 1 && mounted.container.querySelector('button[aria-label="Send"]').disabled, "thread A did not enter pending");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="New topic"]').click(); await tick(); });
    await waitForDom(() => mounted.container.querySelectorAll('[role="tab"]').length === 2 && mounted.container.querySelector("textarea").value === "", "thread B did not become active");
    quoteIntoSidekick("question B");
    await waitForDom(() => mounted.container.querySelector("textarea").value === "question B", "thread B draft did not remain local");

    pendingPosts.shift()(jsonResponse({ error: "A atomic failure", safeToRetry: true }, false, 503));
    await waitForDom(() => mounted.container.querySelector('[role="alert"]') === null, "thread A failure leaked into thread B");
    const tabA = mounted.container.querySelector(`[role="tab"][data-sidekick-thread-id="${threadA}"]`);
    assert.ok(tabA);
    await React.act(async () => { tabA.click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector("textarea").value === "question A" && mounted.container.querySelector('[role="alert"]')?.textContent?.includes("A atomic failure"), "thread A did not restore its own failure alert");
    const failedDraft = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local")).drafts[threadA];
    assert.equal(failedDraft.error, "A atomic failure");
    assert.equal(failedDraft.safeToRetry, true);
    assert.equal(failedDraft.operationKey, posts[0].idempotencyKey);

    const tabB = [...mounted.container.querySelectorAll('[role="tab"]')].find((tab) => tab !== tabA);
    await React.act(async () => { tabB.click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector("textarea").value === "question B", "switching to B changed its draft");
    assert.equal(mounted.container.querySelector('[role="alert"]'), null, "thread B displayed thread A's error");

    await mounted.rerender({ open: false });
    await mounted.rerender({ open: true });
    await React.act(async () => { mounted.container.querySelector(`[role="tab"][data-sidekick-thread-id="${threadA}"]`).click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("A atomic failure"), "reopening lost thread A's failure alert");

    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => posts.length === 2 && mounted.container.querySelector('[role="alert"]') === null, "an explicit retry did not clear only thread A's error");
    assert.notEqual(posts[1].idempotencyKey, posts[0].idempotencyKey, "safe retry must retain conservative fresh-key semantics");
    pendingPosts.shift()(jsonResponse({ sessionId: "retry-side", info: { ...sideInfo, id: "retry-side", sideFirstEntryId: "retry-first", sideMessageCount: 1 } }));
    await waitForDom(() => mounted.countRef.value === 1, "the explicit retry did not finalize");
  } finally {
    for (const resolve of pendingPosts.splice(0)) resolve(jsonResponse({ error: "test cleanup" }, false, 500));
    await mounted.unmount();
  }
});

test("Sidekick persists first-question failures across a real unmount, peer scope, and fresh A root", { timeout: 30_000 }, async () => {
  const scenarios = [
    { name: "safe HTTP", error: "A safe failure", response: jsonResponse({ error: "A safe failure", safeToRetry: true }, false, 503), safeToRetry: true },
    { name: "unknown HTTP", error: "A unknown HTTP failure", response: jsonResponse({ error: "A unknown HTTP failure" }, false, 502), safeToRetry: undefined },
    { name: "network", error: "A network failure", networkError: new Error("A network failure"), safeToRetry: undefined },
  ];
  for (const scenario of scenarios) {
    const sharedStorage = createSharedStorage();
    const indexedDb = createIndexedDbFixture();
    const posts = [];
    let pendingPost = null;
    const fetchImpl = async (_input, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET") {
        if (init.headers?.["x-reader-side-recovery-key"]) {
          return jsonResponse({ error: "recovery remains uncertain", ...(scenario.safeToRetry ? { safeToRetry: true } : {}) }, false, 503);
        }
        return jsonResponse({ sessions: [] });
      }
      posts.push(JSON.parse(init.body));
      return new Promise((resolve, reject) => { pendingPost = { resolve, reject }; });
    };
    const mounted = await mountDrawer({ storage: sharedStorage, indexedDb, fetchImpl });
    try {
      await waitForDom(() => mounted.container.querySelector("textarea"), `${scenario.name} A composer did not mount`);
      quoteIntoSidekick("A durable question");
      await attachFixtureImage(mounted.container, `${scenario.name}-image`);
      await waitForDom(() => {
        const stored = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}");
        const draft = Object.values(stored.drafts ?? {})[0];
        return draft?.imageStoreKey && indexedDb.records.has(draft.imageStoreKey);
      }, `${scenario.name} A attachment did not reach IndexedDB before send`);
      await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
      await waitForDom(() => posts.length === 1 && mounted.container.querySelector('button[aria-label="Send"]').disabled, `${scenario.name} A did not enter pending POST`);
      const beforeFailure = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
      const threadId = Object.keys(beforeFailure.drafts)[0];
      const reserved = beforeFailure.drafts[threadId];
      const imageBytes = JSON.stringify(indexedDb.records.get(reserved.imageStoreKey));
      const operationKey = posts[0].idempotencyKey;
      const operationFingerprint = reserved.operationFingerprint;

      await mounted.unmountRoot();
      await mounted.remount({ nextSessionId: "session-b", nextRemotePeer: "peer-b", open: true });
      await waitForDom(() => mounted.container.querySelector("textarea")?.value === "", `${scenario.name} B inherited A's draft after a fresh root`);
      assert.equal(mounted.container.querySelector('[role="alert"]'), null, `${scenario.name} B displayed A's failure before A settled`);
      if (scenario.networkError) pendingPost.reject(scenario.networkError);
      else pendingPost.resolve(scenario.response);
      pendingPost = null;
      await waitForDom(() => {
        const stored = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}");
        return stored.drafts?.[threadId]?.error?.includes(scenario.error);
      }, `${scenario.name} failure did not persist into A's scope after unmount`);
      assert.equal(posts.length, 1, `${scenario.name} failure/recovery must not auto-POST`);
      assert.equal(mounted.container.querySelector('[role="alert"]'), null, `${scenario.name} A failure leaked into B`);

      await mounted.unmountRoot();
      await mounted.remount({ nextSessionId: "parent-session", nextRemotePeer: null, open: true });
      await waitForDom(() => mounted.container.querySelector("textarea")?.value === "A durable question"
        && mounted.container.querySelector('[role="alert"]')?.textContent?.includes(scenario.error), `${scenario.name} A failure was not visible after a new-root remount`);
      const afterFailure = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
      const restored = afterFailure.drafts[threadId];
      assert.equal(restored.draft, "A durable question", `${scenario.name} remount changed A's body`);
      assert.equal(restored.operationKey, operationKey, `${scenario.name} remount changed operation identity`);
      assert.equal(restored.operationFingerprint, operationFingerprint, `${scenario.name} remount changed operation fingerprint`);
      assert.equal(restored.imageStoreKey, reserved.imageStoreKey, `${scenario.name} remount changed imageStoreKey`);
      assert.equal(JSON.stringify(indexedDb.records.get(restored.imageStoreKey)), imageBytes, `${scenario.name} remount changed IndexedDB image bytes`);
      assert.equal(restored.safeToRetry, scenario.safeToRetry, `${scenario.name} safe/unknown retry semantics changed`);
      assert.equal(posts.length, 1, `${scenario.name} remount must not automatically POST A again`);
    } finally {
      pendingPost?.resolve(jsonResponse({ error: "test cleanup" }, false, 500));
      await mounted.unmount();
    }
  }
});

test("Sidekick reports a failed durable error write without claiming recovery", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const posts = [];
  let resolvePost;
  const mounted = await mountDrawer({
    storage: sharedStorage,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      posts.push(JSON.parse(init.body));
      if (posts.length === 1) return new Promise((resolve) => { resolvePost = resolve; });
      return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the storage-failure composer did not mount");
    quoteIntoSidekick("recoverable storage failure");
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === "recoverable storage failure", "the storage-failure draft did not persist");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => posts.length === 1 && mounted.container.querySelector('button[aria-label="Send"]').disabled, "the storage-failure POST did not become pending");
    sharedStorage.setWritesBlocked(true);
    resolvePost(jsonResponse({ error: "safe response but save failed", safeToRetry: true }, false, 503));
    resolvePost = null;
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("could not be saved safely"), "a failed durable error write was presented as a normal persisted error");
    const failed = Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local")).drafts)[0];
    assert.equal(failed.error, undefined, "blocked storage must not claim the failure was durably written");
    assert.equal(failed.draft, "recoverable storage failure");
    assert.equal(failed.operationKey, posts[0].idempotencyKey);
    assert.equal(mounted.countRef.value, 0);
    sharedStorage.setWritesBlocked(false);
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => posts.length === 2 && mounted.countRef.value === 1, "the explicit retry did not recover after storage became writable");
  } finally {
    resolvePost?.(jsonResponse({ error: "test cleanup" }, false, 500));
    await mounted.unmount();
  }
});

test("Sidekick rejects parent quotes while a first-question reserve is pending", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const locks = createGatedWebLocksCoordinator();
  const posts = [];
  let resolvePost;
  const delayedInfo = { ...sideInfo, id: "quote-guard-success-side", sideFirstEntryId: "quote-guard-success-first", sideMessageCount: 1 };
  const mounted = await mountDrawer({
    messagesInfo: delayedInfo,
    storage: sharedStorage,
    locks,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      posts.push(JSON.parse(init.body));
      return new Promise((resolve) => { resolvePost = resolve; });
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the quote-guard composer did not mount");
    quoteIntoSidekick("original pending question");
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === "original pending question", "the original pending question did not persist");
    const originalThreadId = Object.keys(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local")).drafts)[0];
    locks.gate();
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => locks.waiting > 0 && mounted.container.querySelector('button[aria-label="Send"]').disabled, "the first-question reserve did not become pending");

    quoteIntoSidekick("blocked before reserve completes");
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("still being sent"), "a quote during reserve pending was not shown as an alert");
    assert.equal(mounted.container.querySelector("textarea").value, "", "a blocked quote must not change the captured question");
    assert.match(mounted.container.querySelector(".sidekick-question")?.textContent ?? "", /original pending question/);

    locks.release();
    await waitForDom(() => posts.length === 1 && mounted.container.querySelector("textarea").value === "" && mounted.container.querySelector(".sidekick-question")?.textContent?.includes("original pending question") && mounted.container.querySelector('[role="alert"]')?.textContent?.includes("still being sent"), "the reserve did not transition to one pending POST while A stayed active");
    assert.equal(posts[0].message, "original pending question", "the reserve transition changed the captured request body");
    assert.equal(mounted.container.querySelector("textarea").value, "", "the active A composer must stay clear while reserve completes");

    await React.act(async () => { mounted.container.querySelector('button[aria-label="New topic"]').click(); await tick(); });
    await waitForDom(() => mounted.container.querySelectorAll('[role="tab"]').length === 2 && mounted.container.querySelector("textarea").value === "", "the non-pending topic was not available");
    quoteIntoSidekick("new topic quote remains editable");
    await waitForDom(() => mounted.container.querySelector("textarea").value === "new topic quote remains editable", "a quote for a different active topic was incorrectly rejected");

    const pendingTab = mounted.container.querySelector(`[role="tab"][data-sidekick-thread-id="${originalThreadId}"]`);
    assert.ok(pendingTab);
    await React.act(async () => { pendingTab.click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector("textarea").value === ""
      && mounted.container.querySelector(".sidekick-question")?.textContent?.includes("original pending question"), "switching back to the pending topic changed its captured question");
    quoteIntoSidekick("blocked after active-topic switch");
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("still being sent"), "the quote handler lost the pending guard after an active-topic switch");
    assert.equal(mounted.container.querySelector("textarea").value, "", "a stale quote handler must not append after switching back to pending");

    const otherTab = [...mounted.container.querySelectorAll('[role="tab"]')].find((tab) => tab !== pendingTab);
    assert.ok(otherTab);
    await React.act(async () => { otherTab.click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector("textarea").value === "new topic quote remains editable", "the independent topic lost its quote");

    await waitForDom(() => posts.length === 1
      && posts[0].message === "original pending question"
      && Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {}).some((draft) => draft.operationKey), "the pending reserve did not submit the original body");
    assert.equal(posts[0].provider, "fixture");
    assert.equal(posts[0].modelId, "fixture-model");
    assert.equal(posts[0].thinkingLevel, "low");
    assert.equal(posts[0].images, undefined);
    resolvePost(jsonResponse({ sessionId: delayedInfo.id, info: delayedInfo }));
    resolvePost = null;
    await waitForDom(() => mounted.countRef.value === 1 && mounted.container.querySelector(`[role="tab"][data-sidekick-thread-id="${delayedInfo.id}"]`), "the successful pending operation did not bind its real Side");
    assert.equal(posts.length, 1, "a blocked quote must not cause a duplicate POST");
    const retained = Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {});
    assert.equal(retained.length, 1, "finalize must remove only the completed pending draft");
    assert.equal(retained[0].draft, "new topic quote remains editable", "the independent topic must remain durable");
  } finally {
    if (locks.waiting) locks.release();
    resolvePost?.(jsonResponse({ error: "test cleanup" }, false, 500));
    await mounted.unmount();
  }
});

test("Sidekick rejects parent quotes while an attachment reserve waits on IndexedDB", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const indexedDb = createIndexedDbFixture();
  const posts = [];
  let resolvePost;
  const delayedInfo = { ...sideInfo, id: "quote-guard-idb-side", sideFirstEntryId: "quote-guard-idb-first", sideMessageCount: 1 };
  const mounted = await mountDrawer({
    messagesInfo: delayedInfo,
    storage: sharedStorage,
    indexedDb,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      posts.push(JSON.parse(init.body));
      return new Promise((resolve) => { resolvePost = resolve; });
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the IDB quote-guard composer did not mount");
    quoteIntoSidekick("original IDB question");
    await attachFixtureImage(mounted.container, "quote-guard-image");
    await waitForDom(() => {
      const stored = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}");
      const draft = Object.values(stored.drafts ?? {})[0];
      return draft?.imageStoreKey && indexedDb.records.has(draft.imageStoreKey);
    }, "the attachment did not persist before the IDB reserve test");
    indexedDb.setPutDelay(100);
    let reservePutStarted = false;
    indexedDb.onPut(() => { reservePutStarted = true; });
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => reservePutStarted && mounted.container.querySelector('button[aria-label="Send"]').disabled && posts.length === 0, "the IDB reserve did not enter pending before POST");
    quoteIntoSidekick("blocked while IDB reserve is pending");
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("still being sent"), "the IDB-pending quote was not shown as an alert");
    assert.equal(mounted.container.querySelector("textarea").value, "", "the IDB-pending quote changed the captured body");
    assert.match(mounted.container.querySelector(".sidekick-question")?.textContent ?? "", /original IDB question/);
    assert.equal(mounted.container.querySelectorAll('img[alt^="Image attachment "]').length, 1, "the IDB-pending quote path must keep the attachment");
    indexedDb.setPutDelay(0);
    await waitForDom(() => posts.length === 1, "the IDB reserve did not release into one POST");
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("still being sent"), "the IDB reserve transition cleared the active A rejection alert while POST was pending");
    assert.equal(mounted.container.querySelector("textarea").value, "", "the IDB reserve transition changed the active A body");
    assert.match(mounted.container.querySelector(".sidekick-question")?.textContent ?? "", /original IDB question/);
    assert.equal(mounted.container.querySelectorAll('img[alt^="Image attachment "]').length, 1, "the IDB reserve transition changed the active A attachment");
    assert.equal(posts[0].message, "original IDB question");
    assert.equal(posts[0].images?.length, 1);
    assert.equal(posts[0].images[0].type, "image");
    assert.equal(posts[0].images[0].mimeType, "image/png");
    resolvePost(jsonResponse({ sessionId: delayedInfo.id, info: delayedInfo }));
    resolvePost = null;
    await waitForDom(() => mounted.countRef.value === 1, "the successful IDB-reserved operation did not finalize");
    assert.equal(posts.length, 1, "the IDB-pending quote must not cause a duplicate POST");
  } finally {
    indexedDb.onPut(null);
    resolvePost?.(jsonResponse({ error: "test cleanup" }, false, 500));
    await mounted.unmount();
  }
});

test("Sidekick rejects parent quotes during POST and preserves the original draft after reopen", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const posts = [];
  let resolvePost;
  const mounted = await mountDrawer({
    storage: sharedStorage,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      posts.push(JSON.parse(init.body));
      return new Promise((resolve) => { resolvePost = resolve; });
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the POST quote-guard composer did not mount");
    quoteIntoSidekick("original POST question");
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === "original POST question", "the original POST question did not persist");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => posts.length === 1 && mounted.container.querySelector('button[aria-label="Send"]').disabled, "the atomic POST did not remain pending");
    const submitted = posts[0];
    quoteIntoSidekick("blocked during HTTP pending");
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("still being sent"), "the HTTP-pending quote was not shown as an alert");
    assert.equal(mounted.container.querySelector("textarea").value, "", "the HTTP-pending quote changed the captured body");
    assert.match(mounted.container.querySelector(".sidekick-question")?.textContent ?? "", /original POST question/);
    await mounted.rerender({ open: false });
    await mounted.rerender({ open: true });
    resolvePost(jsonResponse({ error: "atomic POST failed" }, false, 500));
    resolvePost = null;
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("atomic POST failed"), "the failed POST was not visible after close and reopen");
    assert.equal(mounted.countRef.value, 0, "a failed POST must not create a Side count");
    assert.equal(mounted.container.querySelector("textarea").value, "original POST question", "close and reopen must retain the original draft");
    assert.equal(posts.length, 1, "failure and reopen must not automatically resend the POST");
    const stored = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const saved = Object.values(stored.drafts)[0];
    assert.equal(saved.draft, "original POST question");
    assert.equal(saved.operationKey, submitted.idempotencyKey, "the failed operation must retain its original identity");
  } finally {
    resolvePost?.(jsonResponse({ error: "test cleanup" }, false, 500));
    await mounted.unmount();
  }
});

test("Sidekick keeps the reserved identity through delayed HTTP failure without automatic resend", { timeout: 15_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const locks = createGatedWebLocksCoordinator();
  const posts = [];
  let resolvePost;
  const mounted = await mountDrawer({
    storage: sharedStorage,
    locks,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      posts.push(JSON.parse(init.body));
      return new Promise((resolve) => { resolvePost = resolve; });
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the delayed-failure composer did not mount");
    quoteIntoSidekick("retain after delayed failure");
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === "retain after delayed failure", "the delayed-failure draft did not persist");
    locks.gate();
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => locks.waiting > 0 && mounted.container.querySelector('button[aria-label="Send"]').disabled, "the delayed-failure send did not become pending before reserve");
    locks.release();
    await waitForDom(() => posts.length === 1, "the delayed-failure POST was not sent after reserve");
    const firstKey = posts[0].idempotencyKey;
    await mounted.rerender({ open: false });
    await mounted.rerender({ open: true });
    resolvePost(jsonResponse({ error: "delayed atomic failure" }, false, 500));
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("delayed atomic failure"), "the delayed HTTP failure did not remain visible after reopen");
    assert.equal(mounted.countRef.value, 0, "a failed delayed request must not increment the Side count");
    assert.equal(mounted.container.querySelector("textarea").value, "retain after delayed failure");
    assert.equal(posts.length, 1, "failure and reopen must not automatically resend the POST");
    const stored = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const saved = Object.values(stored.drafts)[0];
    assert.equal(saved.draft, "retain after delayed failure");
    assert.equal(saved.operationKey, firstKey, "failure must retain the original operation identity");
  } finally {
    if (locks.waiting) locks.release();
    if (resolvePost) resolvePost(jsonResponse({ error: "test cleanup" }, false, 500));
    await mounted.unmount();
  }
});

test("Sidekick keeps local text and blocks POST after a same-thread cross-window CAS conflict", async () => {
  const indexedDb = createIndexedDbFixture();
  const sharedStorage = createSharedStorage();
  const locks = createWebLocksCoordinator();
  let postCount = 0;
  const mounted = await mountDrawer({
    storage: sharedStorage,
    indexedDb,
    locks,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      postCount += 1;
      return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
    },
  });
  const second = createStorageWindow(sharedStorage, locks, indexedDb);
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the shared-storage Side composer did not mount");
    quoteIntoSidekick("local draft A");
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === "local draft A", "the local draft did not reach shared storage");
    const before = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const threadId = Object.keys(before.drafts)[0];
    const beforeRevision = before.drafts[threadId].draftRevision;
    assert.equal(await callWithWindow(second.window, () => writeStoredSideDraft("parent-session", null, threadId, {
      draft: "newer draft B",
      images: [],
      operationKey: "newer-operation",
      operationFingerprint: "newer-fingerprint",
    }, { expectedDraftRevision: beforeRevision })), true);
    quoteIntoSidekick("local edit remains");
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("changed in another tab"), "the stale UI save did not show a conflict");
    assert.match(mounted.container.querySelector("textarea").value, /local draft A[\s\S]*local edit remains/);
    assert.equal(postCount, 0, "a conflicted local draft must not send an atomic Side POST");
    const stored = JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"));
    assert.equal(stored.drafts[threadId].draft, "newer draft B");
    assert.equal(stored.drafts[threadId].operationKey, "newer-operation");
  } finally {
    second.close();
    await mounted.unmount();
  }
});

test("Side draft writes fail closed when Web Locks are unavailable", async () => {
  const indexedDb = createIndexedDbFixture();
  const sharedStorage = createSharedStorage();
  const owner = createStorageWindow(sharedStorage, null, indexedDb);
  try {
    const result = await callWithWindow(owner.window, () => writeStoredSideDraft("parent-session", null, "thread", {
      draft: "must not write",
      images: [],
    }));
    assert.equal(result, false);
    assert.equal(sharedStorage.getItem("pi-web:side-drafts:parent-session:local"), null);
  } finally {
    owner.close();
  }
});

test("Sidekick explains unavailable storage locking and does not POST", async () => {
  let postCount = 0;
  const mounted = await mountDrawer({ fetchImpl: async (_input, init = {}) => {
    if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
    postCount += 1;
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  } });
  const locksDescriptor = Object.getOwnPropertyDescriptor(window.navigator, "locks");
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the locking failure fixture did not mount");
    delete window.navigator.locks;
    quoteIntoSidekick("do not send without a storage lock");
    await waitForDom(() => mounted.container.querySelector("textarea")?.value.includes("do not send"), "the locking failure draft did not appear");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("storage locking"), "the missing storage lock was not explained to the user");
    assert.equal(postCount, 0, "missing storage locking must fail closed before POST");
  } finally {
    if (locksDescriptor) Object.defineProperty(window.navigator, "locks", locksDescriptor);
    await mounted.unmount();
  }
});

test("real Sidekick first-question UI keeps attachments through pending, failure, and retry", async () => {
  const requests = [];
  let postAttempt = 0;
  let rejectFirstPost;
  const fetchImpl = async (input, init = {}) => {
    const method = init.method ?? "GET";
    requests.push({ url: String(input), method, body: init.body ? JSON.parse(init.body) : undefined });
    if (method === "GET") return jsonResponse({ sessions: [] });
    assert.equal(method, "POST");
    postAttempt += 1;
    if (postAttempt === 1) return new Promise((resolve) => { rejectFirstPost = resolve; });
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  };
  const mounted = await mountDrawer({ fetchImpl });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the draft Sidekick composer did not mount");
    await React.act(async () => {
      quoteIntoSidekick("question with an image");
      await tick();
    });
    await attachFixtureImage(mounted.container);
    await waitForDom(() => mounted.container.querySelector('img[alt="Image attachment 1"]'), "the image attachment did not remain in the composer");

    const send = () => mounted.container.querySelector('button[aria-label="Send"]');
    await React.act(async () => { send().click(); await tick(); });
    await waitForDom(() => postAttempt === 1, "the atomic Side POST was not attempted");
    const storedOperation = JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const storedDraft = Object.values(storedOperation.drafts)[0];
    assert.equal(storedDraft.operationFingerprint.includes("Zml4dHVyZQ=="), false, "the operation fingerprint must not duplicate image base64");
    assert.equal(send().disabled, true, "pending atomic creation must disable duplicate submission");
    assert.equal(mounted.container.querySelector("textarea").value, "");
    assert.match(mounted.container.querySelector(".sidekick-question")?.textContent ?? "", /question with an image/);
    assert.ok(mounted.container.querySelector('img[alt="Image attachment 1"]'), "pending creation must retain the image");
    assert.equal(mounted.countRef.value, 0, "pending creation must not increment the Side count");
    assert.equal(mounted.container.querySelectorAll('[role="tab"]').length, 1, "pending creation must not add a persisted Side tab");

    rejectFirstPost(jsonResponse({ error: "atomic creation failed" }, false, 500));
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("atomic creation failed"), "the failed atomic request did not show an alert");
    assert.equal(send().disabled, false, "failed creation must allow an immediate retry");
    assert.equal(mounted.container.querySelector("textarea").value, "question with an image");
    assert.ok(mounted.container.querySelector('img[alt="Image attachment 1"]'), "failed creation must retain the image");
    assert.equal(mounted.countRef.value, 0);

    await React.act(async () => { send().click(); await tick(); });
    await waitForDom(() => postAttempt === 2 && mounted.countRef.value === 1, "retry did not create the durable Side");
    const posts = requests.filter((request) => request.method === "POST");
    const retry = posts.at(-1);
    assert.equal(retry.body.message, "question with an image");
    assert.equal(typeof posts[0].body.idempotencyKey, "string");
    assert.equal(retry.body.idempotencyKey, posts[0].body.idempotencyKey, "a retry with unchanged content must reuse its operation key");
    assert.deepEqual(retry.body.images, [{ type: "image", data: "Zml4dHVyZQ==", mimeType: "image/png" }]);
    assert.equal(retry.body.provider, "fixture");
    assert.equal(retry.body.modelId, "fixture-model");
    assert.equal(retry.body.thinkingLevel, "low");
    assert.equal(mounted.container.querySelector("textarea").value, "", "success must keep the composer clear");
    assert.equal(mounted.container.querySelectorAll('img[alt="Image attachment 1"]').length, 0);
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick first-question UI preserves first edits after failure and keeps safe versus unknown retry semantics", { timeout: 30_000 }, async () => {
  const scenarios = [
    { name: "safe", response: jsonResponse({ error: "safe first-question failure", safeToRetry: true }, false, 503), expectRetry: true },
    { name: "unknown", response: jsonResponse({ error: "unknown first-question failure" }, false, 502), expectRetry: false },
  ];
  for (const scenario of scenarios) {
    const posts = [];
    let pendingPost;
    const mounted = await mountDrawer({
      fetchImpl: async (_input, init = {}) => {
        if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
        posts.push(JSON.parse(init.body));
        if (posts.length === 1) return new Promise((resolve) => { pendingPost = resolve; });
        return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
      },
    });
    try {
      await waitForDom(() => mounted.container.querySelector("textarea"), `${scenario.name} first-question composer did not mount`);
      quoteIntoSidekick(`${scenario.name} original question`);
      await waitForDom(() => mounted.container.querySelector("textarea")?.value === `${scenario.name} original question`, `${scenario.name} original question did not appear`);
      await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
      await waitForDom(() => posts.length === 1 && mounted.container.querySelector('button[aria-label="Send"]').disabled, `${scenario.name} first question did not become pending`);
      pendingPost(scenario.response);
      await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes(`${scenario.name} first-question failure`), `${scenario.name} failure did not reach the composer`);

      await editComposerText(mounted.container, `${scenario.name} edited question`);
      await waitForDom(() => mounted.container.querySelector("textarea")?.value === `${scenario.name} edited question`, `${scenario.name} first text edit was reset by the failure state`);
      assert.equal(mounted.container.querySelector('[role="alert"]'), null, `${scenario.name} first text edit must clear the stale failure alert`);
      await attachFixtureImage(mounted.container, `${scenario.name}-image`, `${scenario.name}.png`);
      await waitForDom(() => mounted.container.querySelector('img[alt="Image attachment 1"]'), `${scenario.name} first attachment was not added after failure`);
      assert.equal(mounted.container.querySelector("textarea").value, `${scenario.name} edited question`);
      assert.equal(mounted.container.querySelector('[role="alert"]'), null, `${scenario.name} first attachment must not restore the failure alert`);
      await waitForDom(() => Object.values(JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === `${scenario.name} edited question`, `${scenario.name} edited draft was not durable`);

      await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
      if (scenario.expectRetry) {
        await waitForDom(() => posts.length === 2 && mounted.countRef.value === 1, "a safe retry with edited content did not create the Side");
        assert.notEqual(posts[1].idempotencyKey, posts[0].idempotencyKey, "a safe retry with changed content must use a fresh operation key");
        assert.equal(posts[1].message, "safe edited question");
        assert.deepEqual(posts[1].images, [{ type: "image", data: "c2FmZS1pbWFnZQ==", mimeType: "image/png" }]);
      } else {
        await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("previous Side question result is unknown"), "an unknown result must block a changed-content retry");
        assert.equal(posts.length, 1, "an unknown result must not retry changed content");
        assert.equal(mounted.countRef.value, 0);
        assert.equal(mounted.container.querySelector("textarea").value, "unknown edited question");
        assert.ok(mounted.container.querySelector('img[alt="Image attachment 1"]'));
      }
    } finally {
      pendingPost?.(jsonResponse({ error: "test cleanup" }, false, 500));
      await mounted.unmount();
    }
  }
});

test("Sidekick keeps a new-root edit when an old unmounted first-question request fails late", { timeout: 20_000 }, async () => {
  const sharedStorage = createSharedStorage();
  const posts = [];
  let resolvePost;
  const mounted = await mountDrawer({
    storage: sharedStorage,
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      posts.push(JSON.parse(init.body));
      return new Promise((resolve) => { resolvePost = resolve; });
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the old-root composer did not mount");
    quoteIntoSidekick("old root question");
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === "old root question", "the old-root draft did not persist");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => posts.length === 1 && mounted.container.querySelector('button[aria-label="Send"]').disabled, "the old-root request did not become pending");

    await mounted.unmountRoot();
    await mounted.remount({ nextSessionId: "parent-session", nextRemotePeer: null, open: true });
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "old root question", "the new root did not restore the old draft");
    await editComposerText(mounted.container, "new root question");
    await waitForDom(() => Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0]?.draft === "new root question", "the new root edit did not win the draft CAS");

    resolvePost(jsonResponse({ error: "late old-root failure" }, false, 502));
    resolvePost = null;
    await waitForDom(() => {
      const saved = Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}").drafts ?? {})[0];
      return saved?.draft === "new root question";
    }, "the late failure did not settle against the new root draft");
    const saved = Object.values(JSON.parse(sharedStorage.getItem("pi-web:side-drafts:parent-session:local")).drafts ?? {}).at(0);
    assert.equal(saved.draft, "new root question");
    assert.equal(saved.error, undefined, "the old root must not overwrite the new root with a late error");
    assert.equal(mounted.container.querySelector("textarea").value, "new root question");
    assert.equal(mounted.container.querySelector('[role="alert"]'), null);
    assert.equal(posts.length, 1, "a late failure must not trigger an automatic retry");
  } finally {
    resolvePost?.(jsonResponse({ error: "test cleanup" }, false, 500));
    await mounted.unmount();
  }
});

test("real Side hook and Sidekick preserve follow-up drafts across rejection, transport loss, unload, and confirm", async () => {
  const idle = { branchPosition: { leafId: null, pending: false }, isPromptRunning: false, isStreaming: false, isBashRunning: false, isCompacting: false, model: { provider: "fixture", id: "fixture-model" }, thinkingLevel: "auto" };
  const draftStore = await jiti.import("@/lib/draft-store");
  const runScenario = async (mode) => {
    draftStore.clearDraft(draftStore.sessionDraftKey(sideInfo.id));
    const commands = [];
    let resolvePrompt;
    const agentFetchImpl = async (input, init = {}) => {
      if ((init.method ?? "GET") !== "POST") return jsonResponse({ running: true, state: idle });
      if (String(input).endsWith("/lease")) return jsonResponse({ renewed: 1, data: {} });
      const command = JSON.parse(String(init.body ?? "{}"));
      commands.push(command);
      if (command.type === "initialize_runtime") return jsonResponse({ data: idle });
      if (command.type === "prompt") {
        if (mode === "reject") return jsonResponse({ error: "fixture prompt rejected", code: "prompt_rejected", accepted: false }, false, 409);
        if (mode === "transport") throw new Error("fixture transport failed");
        if (mode === "unmount") return new Promise((resolve) => { resolvePrompt = resolve; });
        return jsonResponse({ success: true, accepted: true, outcome: "accepted" });
      }
      if (command.type === "get_tools") return jsonResponse({ data: [] });
      return jsonResponse({ data: idle });
    };
    const mounted = await mountDrawer({
      fetchImpl: async (_input, init = {}) => (init.method ?? "GET") === "GET" ? jsonResponse({ sessions: [sideInfo] }) : jsonResponse({}),
      agentFetchImpl,
      eventSourceClass: ConnectedEventSource,
    });
    try {
      await waitForDom(() => mounted.container.querySelector("textarea"), `${mode} Side composer did not mount`);
      quoteIntoSidekick(`${mode} follow-up`);
      await waitForDom(() => mounted.container.querySelector("textarea")?.value === `${mode} follow-up`, `${mode} follow-up draft did not appear`);
      if (mode !== "success") await attachFixtureImage(mounted.container);
      await waitForDom(() => mounted.container.querySelector('button[aria-label="Send"]')?.disabled === false, `${mode} Side composer remained disabled before send`);
      await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
      await waitForDom(() => commands.some((command) => command.type === "prompt"), `${mode} prompt was not sent through the real hook`);
      if (mode === "transport") {
        await waitForDom(() => mounted.container.querySelector("textarea")?.value === "", "an uncertain follow-up must leave the visible composer empty");
        assert.equal(mounted.container.querySelectorAll('[data-sidekick-composer] img[alt="Image attachment 1"]').length, 0, "an uncertain follow-up must leave the visible image composer empty");
        assert.equal(draftStore.getDraft(draftStore.sessionDraftKey(sideInfo.id))?.value, "transport follow-up", "the uncertain follow-up must remain durable for recovery");
      }
      if (mode === "unmount") {
        await waitForDom(() => mounted.container.querySelector("textarea")?.value === "", "an unmounted follow-up must clear the visible composer before recovery");
        assert.equal(mounted.container.querySelectorAll('[data-sidekick-composer] img[alt="Image attachment 1"]').length, 0, "an unmounted follow-up must clear the visible image composer before recovery");
        await mounted.rerender({ open: false, key: "unloaded" });
        resolvePrompt(jsonResponse({ success: true, accepted: true, outcome: "accepted" }));
        await React.act(async () => { await tick(); await tick(); });
        await mounted.rerender({ open: true, key: "reopened" });
        await waitForDom(() => mounted.container.querySelector("textarea")?.value === "unmount follow-up", "the late result cleared an unloaded Side draft");
        assert.ok(mounted.container.querySelector('img[alt="Image attachment 1"]'), "the late result cleared an unloaded Side image");
      } else if (mode === "success") {
        await waitForDom(() => mounted.container.querySelector("textarea")?.value === "", "a confirmed follow-up did not clear its draft");
      } else if (mode === "transport") {
        assert.equal(draftStore.getDraft(draftStore.sessionDraftKey(sideInfo.id))?.value, "transport follow-up", "the transport draft must remain available for recovery");
      } else {
        await waitForDom(() => mounted.container.querySelector("textarea")?.value === `${mode} follow-up`, `${mode} outcome cleared the follow-up draft`);
        assert.ok(mounted.container.querySelector('img[alt="Image attachment 1"]'), `${mode} outcome cleared the follow-up image`);
      }
    } finally {
      if (resolvePrompt) resolvePrompt(jsonResponse({ success: true, accepted: true, outcome: "accepted" }));
      draftStore.clearDraft(draftStore.sessionDraftKey(sideInfo.id));
      await mounted.unmount();
    }
  };
  await runScenario("reject");
  await runScenario("transport");
  await runScenario("success");
  await runScenario("unmount");
});

test("Sidekick rotates the operation key only after a confirmed safe retry response", async () => {
  const posts = [];
  let attempt = 0;
  const fetchImpl = async (input, init = {}) => {
    const method = init.method ?? "GET";
    if (method === "GET") return jsonResponse({ sessions: [] });
    attempt += 1;
    posts.push(JSON.parse(init.body));
    if (attempt === 1) return jsonResponse({ error: "cwd repaired before retry", code: "not_found", safeToRetry: true, retryWithNewIdempotencyKey: true }, false, 404);
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  };
  const mounted = await mountDrawer({ fetchImpl });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the draft Sidekick composer did not mount");
    quoteIntoSidekick("safe retry question");
    await waitForDom(() => mounted.container.querySelector("textarea").value === "safe retry question", "the safe retry draft did not appear");
    const send = () => mounted.container.querySelector('button[aria-label="Send"]');
    await React.act(async () => { send().click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("cwd repaired before retry"), "the safe retry response did not reach the composer");
    const firstKey = posts[0].idempotencyKey;
    await React.act(async () => { send().click(); await tick(); });
    await waitForDom(() => posts.length === 2 && mounted.countRef.value === 1, "the explicit safe retry did not create the Side");
    assert.notEqual(posts[1].idempotencyKey, firstKey, "a confirmed safe retry must use a fresh operation identity");
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick blocks the first Side POST when browser storage cannot save its identity", async () => {
  let postCount = 0;
  const mounted = await mountDrawer({ fetchImpl: async (_input, init = {}) => {
    if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
    postCount += 1;
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  } });
  const storage = window.localStorage;
  const storagePrototype = Object.getPrototypeOf(storage);
  const setItemDescriptor = Object.getOwnPropertyDescriptor(storagePrototype, "setItem");
  try {
    Object.defineProperty(storagePrototype, "setItem", { configurable: true, value() { throw new window.DOMException("quota", "QuotaExceededError"); } });
    await waitForDom(() => mounted.container.querySelector("textarea"), "the draft Sidekick composer did not mount");
    quoteIntoSidekick("do not send without durable identity");
    await waitForDom(() => mounted.container.querySelector("textarea").value.includes("do not send"), "the storage failure draft did not appear");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("could not be saved safely"), "storage failure was not shown before the POST");
    assert.equal(postCount, 0, "storage failure must fail closed before creating a Side");
  } finally {
    if (setItemDescriptor) Object.defineProperty(storagePrototype, "setItem", setItemDescriptor);
    else delete storagePrototype.setItem;
    await mounted.unmount();
  }
});

test("Sidekick keeps a full-size pure image in IndexedDB when localStorage has a 5MiB quota", async () => {
  const oldIndexedDb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const indexedDb = createIndexedDbFixture();
  const posts = [];
  let attempt = 0;
  const bytes = 10 * 1024 * 1024;
  const mounted = await mountDrawer({
    fetchImpl: async (_input, init = {}) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
      attempt += 1;
      posts.push(JSON.parse(String(init.body)));
      if (attempt === 1) throw new Error("full image response lost");
      return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
    },
  });
  const domWindow = globalThis.window;
  const oldWindowIndexedDb = Object.getOwnPropertyDescriptor(domWindow, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, writable: true, value: indexedDb });
  Object.defineProperty(domWindow, "indexedDB", { configurable: true, writable: true, value: indexedDb });
  const storage = domWindow.localStorage;
  const storagePrototype = Object.getPrototypeOf(storage);
  const setItemDescriptor = Object.getOwnPropertyDescriptor(storagePrototype, "setItem");
  const originalSetItem = storage.setItem.bind(storage);
  try {
    Object.defineProperty(storagePrototype, "setItem", { configurable: true, value(key, value) {
      if (String(value).length > 5 * 1024 * 1024) throw new window.DOMException("quota", "QuotaExceededError");
      return originalSetItem(key, value);
    } });
    await waitForDom(() => mounted.container.querySelector("textarea"), "the full-image Side composer did not mount");
    const file = new window.File([new Uint8Array(bytes)], "full.png", { type: "image/png" });
    const textarea = mounted.container.querySelector("textarea");
    const paste = new window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      configurable: true,
      value: { items: [{ type: "image/png", getAsFile: () => file }] },
    });
    await React.act(async () => { textarea.dispatchEvent(paste); await tick(); await tick(); });
    await waitForDom(() => mounted.container.querySelector('img[alt="Image attachment 1"]'), "the full-size pure image did not enter the composer");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => attempt === 1, "the full-size image POST was blocked by localStorage quota");
    assert.equal(posts[0].message, "", "the full-size fixture must remain a pure-image question");
    assert.equal(posts[0].images.length, 1);
    assert.ok(posts[0].images[0].data.length > 5 * 1024 * 1024, "the request must carry the full-size image");
    const stored = JSON.parse(storage.getItem("pi-web:side-drafts:parent-session:local"));
    const storedDraft = Object.values(stored.drafts)[0];
    assert.deepEqual(storedDraft.images, [], "localStorage must keep only compact image metadata");
    assert.equal(typeof storedDraft.imageStoreKey, "string");
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("full image response lost"), "the lost full-image response did not retain the draft");
    await mounted.rerender({ open: false, key: "full-image-closed" });
    await mounted.rerender({ open: true, key: "full-image-reopened" });
    await waitForDom(() => mounted.container.querySelector('img[alt="Image attachment 1"]'), "the full-size image did not survive a close and reopen");
    assert.equal(attempt, 1, "reopen must not automatically resubmit the full-size image");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => attempt === 2 && mounted.countRef.value === 1, "the restored full-size image did not submit on the explicit retry");
    assert.equal(posts[1].idempotencyKey, posts[0].idempotencyKey, "an uncertain full-image response must reuse its key");
    assert.equal(posts[1].images[0].data, posts[0].images[0].data);
  } finally {
    if (setItemDescriptor) Object.defineProperty(storagePrototype, "setItem", setItemDescriptor);
    else delete storagePrototype.setItem;
    if (oldWindowIndexedDb) Object.defineProperty(domWindow, "indexedDB", oldWindowIndexedDb);
    else delete domWindow.indexedDB;
    if (oldIndexedDb) Object.defineProperty(globalThis, "indexedDB", oldIndexedDb);
    else delete globalThis.indexedDB;
    await mounted.unmount();
  }
});

test("Sidekick keeps the previous attachment when IDB aborts or metadata quota fails", async () => {
  const indexedDb = createIndexedDbFixture();
  const posts = [];
  const mounted = await mountDrawer({ fetchImpl: async (_input, init = {}) => {
    if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
    posts.push(JSON.parse(init.body));
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  } });
  const restoreIndexedDb = installIndexedDb(indexedDb);
  const storage = window.localStorage;
  const storagePrototype = Object.getPrototypeOf(storage);
  const setItemDescriptor = Object.getOwnPropertyDescriptor(storagePrototype, "setItem");
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the atomic storage fixture did not mount");
    await attachFixtureImage(mounted.container, "first", "first.png");
    await waitForDom(() => {
      const value = JSON.parse(storage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}");
      const draft = Object.values(value.drafts ?? {})[0];
      return typeof draft?.imageStoreKey === "string" && indexedDb.records.has(draft.imageStoreKey);
    }, "the first attachment was not committed to IDB");
    const before = JSON.parse(storage.getItem("pi-web:side-drafts:parent-session:local"));
    const beforeDraft = Object.values(before.drafts)[0];
    const oldImageKey = beforeDraft.imageStoreKey;
    const oldImage = indexedDb.records.get(oldImageKey);
    await React.act(async () => { await tick(); await tick(); });
    indexedDb.failNextPut();
    Object.defineProperty(storagePrototype, "setItem", { configurable: true, value() { throw new window.DOMException("quota", "QuotaExceededError"); } });
    await attachFixtureImage(mounted.container, "second", "second.png");
    await React.act(async () => { await tick(); await tick(); await tick(); });
    const afterFailedWrite = JSON.parse(storage.getItem("pi-web:side-drafts:parent-session:local"));
    assert.equal(Object.values(afterFailedWrite.drafts)[0].imageStoreKey, oldImageKey, "a failed new version must not move the durable pointer");
    assert.deepEqual(indexedDb.records.get(oldImageKey), oldImage, "an IDB put abort must not replace the previous attachment");
    assert.equal(posts.length, 0, "storage failure must still prevent the first POST");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="New topic"]').click(); await tick(); });
    const close = [...mounted.container.querySelectorAll("button")].find((button) => button.getAttribute("aria-label")?.startsWith("Close topic"));
    assert.ok(close, "the draft close action was not rendered");
    await React.act(async () => { close.click(); await tick(); await tick(); });
    const afterFailedClear = JSON.parse(storage.getItem("pi-web:side-drafts:parent-session:local"));
    assert.equal(Object.values(afterFailedClear.drafts)[0].imageStoreKey, oldImageKey, "a failed clear must retain the previous attachment pointer");
    assert.deepEqual(indexedDb.records.get(oldImageKey), oldImage, "a failed clear must retain the previous attachment");
  } finally {
    if (setItemDescriptor) Object.defineProperty(storagePrototype, "setItem", setItemDescriptor);
    else delete storagePrototype.setItem;
    restoreIndexedDb();
    await mounted.unmount();
  }
});

test("Sidekick commits a complete inline image fallback after an IDB-only put failure", async () => {
  const indexedDb = createIndexedDbFixture();
  const posts = [];
  const mounted = await mountDrawer({ fetchImpl: async (_input, init = {}) => {
    if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
    posts.push(JSON.parse(init.body));
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  } });
  const restoreIndexedDb = installIndexedDb(indexedDb);
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the inline fallback fixture did not mount");
    await attachFixtureImage(mounted.container, "first", "first.png");
    await waitForDom(() => {
      const value = JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}");
      const draft = Object.values(value.drafts ?? {})[0];
      return typeof draft?.imageStoreKey === "string" && indexedDb.records.has(draft.imageStoreKey);
    }, "the fallback fixture did not commit the initial pointer");
    const before = JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const oldImageKey = Object.values(before.drafts)[0].imageStoreKey;
    indexedDb.failNextPut();
    await attachFixtureImage(mounted.container, "second", "second.png");
    await waitForDom(() => {
      const value = JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}");
      const draft = Object.values(value.drafts ?? {})[0];
      return draft && !draft.imageStoreKey && draft.images?.length === 2 && draft.images.every((image) => image.data.length > 0);
    }, "the successful metadata commit did not expose the complete inline fallback");
    const after = JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const afterDraft = Object.values(after.drafts)[0];
    assert.equal(afterDraft.imageStoreKey, undefined, "a successful metadata commit may replace the old pointer with inline images");
    assert.equal(afterDraft.images.length, 2);
    assert.ok(afterDraft.images.every((image) => image.mimeType === "image/png" && image.data.length > 4), "the fallback must retain readable image bodies");
    await waitForDom(() => !indexedDb.records.has(oldImageKey), "the old pointer was not cleaned after the new metadata became authoritative");
    assert.equal(posts.length, 0, "an attachment persistence fallback must not send a question");
  } finally {
    restoreIndexedDb();
    await mounted.unmount();
  }
});

test("Sidekick preserves the image pointer after hydration read failure and reloads it explicitly", async () => {
  const indexedDb = createIndexedDbFixture();
  const mounted = await mountDrawer({ fetchImpl: async (_input, init = {}) => {
    if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
    assert.fail("a hydration failure must not submit the draft");
  } });
  const restoreIndexedDb = installIndexedDb(indexedDb);
  const imageKey = "old-image-key";
  const image = [{ data: "b2xk", mimeType: "image/png" }];
  indexedDb.records.set(imageKey, image);
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the hydration fixture did not mount");
    window.localStorage.setItem("pi-web:side-drafts:parent-session:local", JSON.stringify({
      schemaVersion: 2,
      drafts: { pending: { draft: "preserve this image", images: [], operationKey: "pending-key", operationFingerprint: "pending-fingerprint", imageStoreKey: imageKey, provider: "fixture", modelId: "fixture-model", thinkingLevel: "low" } },
    }));
    indexedDb.failNextRead();
    await mounted.rerender({ open: false });
    await mounted.rerender({ open: true });
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("could not be restored safely"), "the IDB hydration failure was not shown as a blocking alert");
    const failed = JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local"));
    assert.equal(Object.values(failed.drafts)[0].imageStoreKey, imageKey, "hydration failure must retain the original imageStoreKey");
    assert.equal(Object.values(failed.drafts)[0].operationKey, "pending-key", "hydration failure must retain the operation identity");
    await mounted.rerender({ open: false });
    await mounted.rerender({ open: true });
    await waitForDom(() => mounted.container.querySelector('img[alt="Image attachment 1"]'), "the explicit reload did not restore the attachment");
  } finally {
    await mounted.unmount();
    restoreIndexedDb();
  }
});

test("Sidekick fails closed when the localStorage getter is blocked", async () => {
  let postCount = 0;
  const mounted = await mountDrawer({ fetchImpl: async (_input, init = {}) => {
    if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
    postCount += 1;
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  } });
  const storageDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the getter failure fixture did not mount");
    storageDescriptor?.get?.call(window);
    window.localStorage.setItem("pi-web:side-drafts:parent-session:local", JSON.stringify({
      schemaVersion: 2,
      drafts: { existing: { draft: "existing uncertain question", images: [], operationKey: "existing-key", operationFingerprint: "existing-fingerprint", provider: "fixture", modelId: "fixture-model", thinkingLevel: "low" } },
    }));
    Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new window.DOMException("blocked", "SecurityError"); } });
    await mounted.rerender({ open: false, key: "getter-failed-closed" });
    await mounted.rerender({ open: true, key: "getter-failed-reopened" });
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("could not be restored safely"), "the blocked localStorage getter did not show a blocking alert");
    assert.equal(mounted.container.querySelector("textarea").value, "", "an unreadable existing operation must not appear as a blank sendable draft");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    assert.equal(postCount, 0, "a blocked localStorage getter must prevent POST");
  } finally {
    if (storageDescriptor) Object.defineProperty(window, "localStorage", storageDescriptor);
    await mounted.unmount();
  }
});

test("Sidekick isolates the local draft namespace from a remote peer named local", async () => {
  const mounted = await mountDrawer({ fetchImpl: async (_input, init = {}) => {
    if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  } });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the peer namespace fixture did not mount");
    quoteIntoSidekick("local draft");
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "local draft", "the local draft did not appear");
    await React.act(async () => { await tick(); await tick(); });
    const localKey = "pi-web:side-drafts:parent-session:local";
    const remoteKey = "pi-web:side-drafts:parent-session:remote:local";
    assert.ok(window.localStorage.getItem(localKey), "the local draft must retain its legacy-compatible key");
    await mounted.rerender({ open: false, key: "remote-local-closed", nextRemotePeer: "local" });
    await mounted.rerender({ open: true, key: "remote-local-open", nextRemotePeer: "local" });
    await waitForDom(() => mounted.container.querySelector("textarea"), "the remote-local draft composer did not mount");
    quoteIntoSidekick("remote draft");
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "remote draft", "the remote-local draft did not appear");
    await React.act(async () => { await tick(); await tick(); });
    assert.ok(window.localStorage.getItem(remoteKey), "a remote peer named local must use a separate key");
    assert.equal(JSON.parse(window.localStorage.getItem(localKey)).drafts[Object.keys(JSON.parse(window.localStorage.getItem(localKey)).drafts)[0]].draft, "local draft");
    assert.equal(JSON.parse(window.localStorage.getItem(remoteKey)).drafts[Object.keys(JSON.parse(window.localStorage.getItem(remoteKey)).drafts)[0]].draft, "remote draft");
    await mounted.rerender({ open: false, key: "local-again-closed", nextRemotePeer: null });
    await mounted.rerender({ open: true, key: "local-again-open", nextRemotePeer: null });
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "local draft", "the local draft was not restored after visiting remote local");
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick recovery ownership cannot overwrite a newer draft or attachment", async () => {
  const indexedDb = createIndexedDbFixture();
  let resolveRecovery;
  let recoveryStarted;
  const posts = [];
  const mounted = await mountDrawer({ fetchImpl: async (_input, init = {}) => {
    if ((init.method ?? "GET") === "GET") {
      if (new Headers(init.headers).has("x-reader-side-recovery-key")) {
        recoveryStarted?.();
        return new Promise((resolve) => { resolveRecovery = resolve; });
      }
      return jsonResponse({ sessions: [] });
    }
    posts.push(JSON.parse(init.body));
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  } });
  const restoreIndexedDb = installIndexedDb(indexedDb);
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the recovery ownership fixture did not mount");
    window.localStorage.setItem("pi-web:side-drafts:parent-session:local", JSON.stringify({
      schemaVersion: 2,
      drafts: { old: { draft: "recovery A", images: [], operationKey: "old-operation", operationFingerprint: JSON.stringify({ message: "recovery A" }), provider: "fixture", modelId: "fixture-model", thinkingLevel: "low" } },
    }));
    await mounted.rerender({ open: false, key: "recovery-old-closed" });
    const recoveryWait = new Promise((resolve) => { recoveryStarted = resolve; });
    await mounted.rerender({ open: true, key: "recovery-old-reopened" });
    await recoveryWait;
    const beforeImageKey = "new-image-key";
    indexedDb.records.set(beforeImageKey, [{ data: "bmV3", mimeType: "image/png" }]);
    window.localStorage.setItem("pi-web:side-drafts:parent-session:local", JSON.stringify({
      schemaVersion: 2,
      drafts: { newer: { draft: "new state B", images: [], operationKey: "old-operation", operationFingerprint: "new-fingerprint", imageStoreKey: beforeImageKey, provider: "fixture", modelId: "fixture-model", thinkingLevel: "low" } },
    }));
    const beforeRecoveryResult = JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const beforeDraft = Object.values(beforeRecoveryResult.drafts)[0];
    resolveRecovery(jsonResponse({ error: "safe retry", safeToRetry: true }, false, 409));
    await React.act(async () => { await tick(); await tick(); await tick(); });
    const afterRecoveryResult = JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const afterDraft = Object.values(afterRecoveryResult.drafts)[0];
    assert.equal(afterDraft.draft, beforeDraft.draft, "stale recovery must not overwrite the newer text");
    assert.equal(afterDraft.operationKey, "old-operation", "stale recovery must not replace the newer operation key");
    assert.equal(afterDraft.imageStoreKey, beforeImageKey, "stale recovery must not replace the newer image pointer");
    assert.ok(indexedDb.records.has(beforeImageKey), "the newer IDB attachment must remain owned by the draft");
    assert.equal(posts.length, 0, "recovery must never submit a prompt");
  } finally {
    resolveRecovery?.(jsonResponse({ error: "cleanup", safeToRetry: true }, false, 409));
    restoreIndexedDb();
    await mounted.unmount();
  }
});

test("Sidekick recovery keeps a real edit made after its initial check", async () => {
  const indexedDb = createIndexedDbFixture();
  let resolveRecovery;
  let recoveryStarted;
  let recoveryPutStarted;
  const putValues = [];
  const posts = [];
  const mounted = await mountDrawer({ fetchImpl: async (_input, init = {}) => {
    if ((init.method ?? "GET") === "GET") {
      if (new Headers(init.headers).has("x-reader-side-recovery-key")) {
        recoveryStarted?.();
        return new Promise((resolve) => { resolveRecovery = resolve; });
      }
      return jsonResponse({ sessions: [] });
    }
    posts.push(JSON.parse(init.body));
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  } });
  const restoreIndexedDb = installIndexedDb(indexedDb);
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the real-edit recovery fixture did not mount");
    window.localStorage.setItem("pi-web:side-drafts:parent-session:local", JSON.stringify({
      schemaVersion: 2,
      drafts: { old: {
        draft: "recovery A",
        images: [{ data: "b2xk", mimeType: "image/png" }],
        operationKey: "same-operation",
        operationFingerprint: "same-fingerprint",
        provider: "fixture",
        modelId: "fixture-model",
        thinkingLevel: "low",
      } },
    }));
    await mounted.rerender({ open: false, key: "real-edit-old-closed" });
    const recoveryWait = new Promise((resolve) => { recoveryStarted = resolve; });
    await mounted.rerender({ open: true, key: "real-edit-old-reopened" });
    await recoveryWait;
    indexedDb.setPutDelay(80);
    const putWait = new Promise((resolve) => { recoveryPutStarted = resolve; });
    indexedDb.onPut((key, value) => { putValues.push({ key, value }); recoveryPutStarted?.(); });
    resolveRecovery(jsonResponse({ error: "safe retry", safeToRetry: true }, false, 409));
    await putWait;
    await waitForDom(() => mounted.container.querySelector("textarea"), "the real-edit composer did not remain mounted while recovery held the lock");
    quoteIntoSidekick("new state B");
    await waitForDom(() => mounted.container.querySelector("textarea")?.value.includes("new state B"), "the real text edit did not reach the composer while recovery held the lock");
    await attachFixtureImage(mounted.container, "new", "new.png");
    await waitForDom(() => mounted.container.querySelectorAll('img[alt^="Image attachment "]').length >= 2, "the real image edit did not reach the composer while recovery held the lock");
    indexedDb.setPutDelay(0);
    await waitForDom(() => putValues.some(({ value }) => value.some((image) => image.data === "bmV3")), "the queued real image edit did not reach IDB");
    await waitForDom(() => {
      const newPut = putValues.find(({ value }) => value.some((image) => image.data === "bmV3"));
      const stored = JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local") ?? "{}");
      const draft = Object.values(stored.drafts ?? {})[0];
      return draft?.draft?.includes("new state B") && newPut && draft.imageStoreKey === newPut.key && indexedDb.records.has(draft.imageStoreKey);
    }, "the queued real edit did not replace the stale recovery metadata");
    const stored = JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local"));
    const draft = Object.values(stored.drafts)[0];
    assert.equal(draft.operationKey, "same-operation");
    assert.equal(draft.operationFingerprint, "same-fingerprint", "the edit intentionally keeps the old operation identity");
    assert.ok(indexedDb.records.get(draft.imageStoreKey).some((image) => image.data === "bmV3"), `the real new image must remain owned by the edited draft: ${JSON.stringify(indexedDb.records.get(draft.imageStoreKey))}; puts=${JSON.stringify(putValues)}`);
    assert.equal(posts.length, 0, "recovery and editing must never submit a prompt");
  } finally {
    resolveRecovery?.(jsonResponse({ error: "cleanup", safeToRetry: true }, false, 409));
    indexedDb.onPut(null);
    restoreIndexedDb();
    await mounted.unmount();
  }
});

test("Sidekick keeps an unknown operation key on model change and coalesces double clicks", async () => {
  const models = [
    { id: "model-one", name: "Model one", provider: "provider-one" },
    { id: "model-two", name: "Model two", provider: "provider-two" },
  ];
  const posts = [];
  let resolveFirst;
  let resolveSecond;
  const mounted = await mountDrawer({ sessionId: "unknown-parent-session", modelList: models, defaultModel: { provider: "provider-one", modelId: "model-one" }, defaultThinkingLevel: "low", fetchImpl: async (_input, init = {}) => {
    if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
    posts.push(JSON.parse(init.body));
    if (posts.length === 1) return new Promise((resolve) => { resolveFirst = resolve; });
    if (posts.length === 2) return new Promise((resolve) => { resolveSecond = resolve; });
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  } });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the unknown-operation fixture did not mount");
    quoteIntoSidekick("unknown first question");
    await React.act(async () => { await tick(); await tick(); });
    const send = () => mounted.container.querySelector('button[aria-label="Send"]');
    await React.act(async () => { send().click(); await tick(); });
    await waitForDom(() => posts.length === 1, "the first asynchronous POST was not sent");
    const firstKey = posts[0].idempotencyKey;
    resolveFirst(jsonResponse({ error: "outcome unknown", safeToRetry: false }, false, 502));
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("outcome unknown"), "the unknown result did not settle visibly");
    const modelButton = () => [...mounted.container.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "Select model");
    await React.act(async () => { modelButton().click(); await tick(); });
    await React.act(async () => { [...document.querySelectorAll('[role="option"]')].find((option) => option.textContent?.includes("Model two")).click(); await tick(); });
    assert.match(modelButton().textContent, /Model one/, "an unknown operation must not silently switch models");
    assert.match(mounted.container.querySelector('[role="alert"]').textContent, /unknown/);
    await React.act(async () => { send().click(); send().click(); await tick(); });
    await waitForDom(() => posts.length === 2, "double-click retry did not coalesce into one POST");
    assert.equal(posts[1].idempotencyKey, firstKey, "unknown retry must keep the original operation key");
    resolveSecond(jsonResponse({ sessionId: sideInfo.id, info: sideInfo }));
    await waitForDom(() => mounted.countRef.value === 1, "the coalesced retry did not complete");
  } finally {
    resolveFirst?.(jsonResponse({ error: "cleanup", safeToRetry: false }, false, 502));
    resolveSecond?.(jsonResponse({ error: "cleanup", safeToRetry: false }, false, 502));
    await mounted.unmount();
  }
});

test("Sidekick restores each draft model and replays a lost response with the same key", async () => {
  const posts = [];
  let attempt = 0;
  const models = [
    { id: "model-one", name: "Model one", provider: "provider-one" },
    { id: "model-two", name: "Model two", provider: "provider-two" },
  ];
  const fetchImpl = async (_input, init = {}) => {
    const method = init.method ?? "GET";
    if (method === "GET") return jsonResponse({ sessions: [] });
    posts.push(JSON.parse(init.body));
    attempt += 1;
    if (attempt === 1) throw new Error("response lost");
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  };
  const mounted = await mountDrawer({ fetchImpl, modelList: models, defaultModel: { provider: "provider-one", modelId: "model-one" }, defaultThinkingLevel: "low" });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the multi-draft Sidekick composer did not mount");
    quoteIntoSidekick("draft A");
    await waitForDom(() => mounted.container.querySelector("textarea").value === "draft A", "draft A did not appear");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="New topic"]').click(); await tick(); });
    quoteIntoSidekick("draft B");
    await waitForDom(() => mounted.container.querySelector("textarea").value === "draft B", "draft B did not appear");
    const modelButton = () => [...mounted.container.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "Select model");
    await React.act(async () => { modelButton().click(); await tick(); });
    await React.act(async () => {
      [...document.querySelectorAll('[role="option"]')].find((option) => option.textContent?.includes("Model two")).click();
      await tick();
    });
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("response lost"), "the lost response did not retain draft B");
    const firstKey = posts[0].idempotencyKey;
    await mounted.rerender({ open: true, key: "reopened" });
    await waitForDom(() => mounted.container.querySelectorAll('[role="tab"]').length === 2, "both draft tabs were not restored");
    const tabs = mounted.container.querySelectorAll('[role="tab"]');
    await React.act(async () => { tabs[1].click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector("textarea").value === "draft B", "draft B text was not restored after reopen");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => posts.length === 2 && mounted.countRef.value === 1, "the restored draft did not replay");
    assert.equal(posts[1].idempotencyKey, firstKey, "an uncertain response must keep the original key");
    assert.equal(posts[1].provider, "provider-two");
    assert.equal(posts[1].modelId, "model-two");
    assert.equal(posts[1].thinkingLevel, "low");
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick writes a safe retry status from recovery before the first explicit retry", async () => {
  const oldKey = "safe-recovery-key";
  const posts = [];
  let listReads = 0;
  const fetchImpl = async (_input, init = {}) => {
    const method = init.method ?? "GET";
    if (method === "GET") {
      const recoveryKey = new Headers(init.headers).get("x-reader-side-recovery-key");
      if (recoveryKey) return jsonResponse({ error: "cleanup confirmed", safeToRetry: true, retryWithNewIdempotencyKey: true }, false, 409);
      if (listReads++ === 0) window.localStorage.setItem("pi-web:side-drafts:parent-session:local", JSON.stringify({
        schemaVersion: 2,
        drafts: { safe: { draft: "safe recovery question", images: [], operationKey: oldKey, operationFingerprint: "old-fingerprint", provider: "fixture", modelId: "fixture-model", thinkingLevel: "low" } },
      }));
      return jsonResponse({ sessions: [] });
    }
    posts.push(JSON.parse(init.body));
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  };
  const mounted = await mountDrawer({ fetchImpl });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "safe recovery question", "safe recovery draft was not restored");
    assert.equal(posts.length, 0, "a failed recovery lookup must never auto-submit");
    const stored = JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local"));
    assert.equal(Object.values(stored.drafts)[0].safeToRetry, true, "recovery safeToRetry must be durable before user retry");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => posts.length === 1 && mounted.countRef.value === 1, "the explicit safe retry did not submit");
    assert.notEqual(posts[0].idempotencyKey, oldKey, "the first retry click must use a fresh key");
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick keeps each draft model and operation identity across another draft and default updates", async () => {
  const posts = [];
  const models = [
    { id: "model-one", name: "Model one", provider: "provider-one" },
    { id: "model-two", name: "Model two", provider: "provider-two" },
  ];
  const fetchImpl = async (_input, init = {}) => {
    if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
    posts.push(JSON.parse(init.body));
    return posts.length === 1
      ? jsonResponse({ error: "draft A failed", safeToRetry: false }, false, 500)
      : jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  };
  const mounted = await mountDrawer({ fetchImpl, modelList: models, defaultModel: { provider: "provider-one", modelId: "model-one" }, defaultThinkingLevel: "low" });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the cross-draft composer did not mount");
    quoteIntoSidekick("draft A");
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "draft A", "draft A did not appear");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector('[role="alert"]')?.textContent?.includes("draft A failed"), "draft A failure did not settle");
    const firstDraft = () => Object.values(JSON.parse(window.localStorage.getItem("pi-web:side-drafts:parent-session:local")).drafts).find((draft) => draft.draft === "draft A");
    const draftAKey = firstDraft().operationKey;
    await React.act(async () => { mounted.container.querySelector('button[aria-label="New topic"]').click(); await tick(); });
    quoteIntoSidekick("draft B");
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "draft B", "draft B did not appear");
    const modelButton = () => [...mounted.container.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "Select model");
    await React.act(async () => { modelButton().click(); await tick(); });
    await React.act(async () => { [...document.querySelectorAll('[role="option"]')].find((option) => option.textContent?.includes("Model two")).click(); await tick(); });
    await React.act(async () => { mounted.container.querySelector('[role="tab"]').click(); await tick(); });
    await waitForDom(() => mounted.container.querySelector("textarea")?.value === "draft A", "switching drafts lost draft A");
    assert.match(modelButton().textContent, /Model one/);
    assert.equal(firstDraft().operationKey, draftAKey, "switching drafts must not change draft A's unresolved key");
    assert.equal(firstDraft().provider, "provider-one");
    await mounted.rerender({ open: true, key: "drawer", nextDefaultModel: { provider: "provider-two", modelId: "model-two" }, nextDefaultThinkingLevel: "high" });
    assert.match(modelButton().textContent, /Model one/, "a default model update must not override the active draft");
    assert.equal(firstDraft().operationKey, draftAKey, "a default update must not clear an unresolved operation identity");
    const closeDraftB = [...mounted.container.querySelectorAll('button[aria-label^="Close topic"]')].find((button) => button.getAttribute("aria-label")?.includes("Topic 2"));
    assert.ok(closeDraftB, "the non-active draft must expose its own close action");
    await React.act(async () => { closeDraftB.click(); await tick(); });
    assert.equal(firstDraft().operationKey, draftAKey, "closing another draft must not mutate the active draft identity");
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick merges a replayed Side by session id without inflating tabs or count", async () => {
  let postCount = 0;
  const fetchImpl = async (_input, init = {}) => {
    const method = init.method ?? "GET";
    if (method === "GET") return jsonResponse({ sessions: [sideInfo] });
    postCount += 1;
    return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
  };
  const mounted = await mountDrawer({ fetchImpl });
  try {
    await waitForDom(() => mounted.container.querySelectorAll('[role="tab"]').length === 1, "the persisted Side tab did not mount");
    mounted.container.querySelector('button[aria-label="New topic"]').click();
    await React.act(async () => { await tick(); });
    quoteIntoSidekick("replayed Side question");
    await waitForDom(() => mounted.container.querySelector("textarea").value === "replayed Side question", "the replay draft did not appear");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => postCount === 1 && mounted.container.querySelectorAll('[role="tab"]').length === 1, "the replay did not merge into the existing Side");
    assert.equal(mounted.countRef.value, 1, "replaying an existing session must not increment the Side count");
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick recovers a completed receipt by session id without showing an orphan draft", async () => {
  let recoveryReads = 0;
  const fetchImpl = async (_input, init = {}) => {
    const method = init.method ?? "GET";
    if (method !== "GET") return jsonResponse({});
    const recoveryKey = new Headers(init.headers).get("x-reader-side-recovery-key");
    if (recoveryKey) {
      recoveryReads += 1;
      return jsonResponse({ sessionId: sideInfo.id, info: sideInfo });
    }
    window.localStorage.setItem("pi-web:side-drafts:parent-session:local", JSON.stringify({
      schemaVersion: 1,
      drafts: {
        orphan: { draft: "orphan response-lost question", images: [], operationKey: "orphan-recovery-key", operationFingerprint: "orphan-fingerprint", provider: "fixture", modelId: "fixture-model", thinkingLevel: "low" },
      },
    }));
    return jsonResponse({ sessions: [sideInfo] });
  };
  const mounted = await mountDrawer({ fetchImpl });
  try {
    await waitForDom(() => mounted.container.querySelectorAll('[role="tab"]').length === 1, "the recovered Side did not deduplicate its orphan draft");
    assert.equal(recoveryReads, 1);
    assert.equal(mounted.countRef.value, 1);
    assert.equal(mounted.container.textContent.includes("orphan response-lost question"), false);
    assert.equal(mounted.calls.some((request) => request.method === "POST" && JSON.parse(request.body ?? "{}").type === "prompt"), false);
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick keeps another draft when a pending first question resolves", async () => {
  let resolvePost;
  let postCount = 0;
  const fetchImpl = async (input, init = {}) => {
    const method = init.method ?? "GET";
    if (method === "GET") return jsonResponse({ sessions: [] });
    postCount += 1;
    assert.equal(postCount, 1);
    return new Promise((resolve) => { resolvePost = resolve; });
  };
  const mounted = await mountDrawer({ fetchImpl });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the draft Sidekick composer did not mount");
    quoteIntoSidekick("question A");
    await waitForDom(() => mounted.container.querySelector("textarea").value === "question A", "the first topic draft did not appear");
    await React.act(async () => { mounted.container.querySelector('button[aria-label="Send"]').click(); await tick(); });
    await waitForDom(() => postCount === 1, "the first pending Side POST was not sent");
    mounted.container.querySelector('button[aria-label="New topic"]').click();
    await React.act(async () => { await tick(); });
    quoteIntoSidekick("question B");
    await waitForDom(() => mounted.container.querySelector("textarea").value.includes("question B"), "the new topic draft did not appear");
    resolvePost(jsonResponse({ sessionId: sideInfo.id, info: sideInfo }));
    await React.act(async () => { await tick(); await tick(); });
    assert.equal(mounted.container.querySelector("textarea").value, "question B", "resolving topic A must not clear topic B");
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick unmount and reopen renders durable Side question/answer without replaying a prompt", async () => {
  const info = { ...sideInfo, id: "reopen-side", sideFirstEntryId: "reopen-first-user" };
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const method = init.method ?? "GET";
    requests.push({ url: String(input), method });
    assert.equal(method, "GET", "reopening a persisted Side must not submit a prompt");
    return jsonResponse({ sessions: [info] });
  };
  const first = await mountDrawer({ messagesInfo: info, fetchImpl });
  try {
    await waitForDom(() => first.container.textContent.includes("persisted question") && first.container.textContent.includes("persisted answer"), "the durable Side question and answer did not render");
    assert.doesNotMatch(first.container.textContent, /parent history/);
  } finally {
    await first.unmount();
  }
  const reopened = await mountDrawer({ messagesInfo: info, fetchImpl });
  try {
    await waitForDom(() => reopened.container.textContent.includes("persisted question") && reopened.container.textContent.includes("persisted answer"), "the reopened Side did not render its durable transcript");
    assert.equal(requests.some((request) => request.method === "POST"), false);
    assert.equal(reopened.calls.some((request) => request.method === "POST" && JSON.parse(request.body ?? "{}").type === "prompt"), false);
  } finally {
    await reopened.unmount();
  }
});

test("Sidekick shows question and answer timestamps in sidebar and expanded views", async () => {
  const info = { ...sideInfo, id: "timestamp-side", sideFirstEntryId: "timestamp-first-user" };
  const mounted = await mountDrawer({
    messagesInfo: info,
    fetchImpl: async (_input, init = {}) => {
      assert.equal(init.method ?? "GET", "GET");
      return jsonResponse({ sessions: [info] });
    },
  });
  try {
    await waitForDom(() => mounted.container.querySelectorAll("time").length === 2, "the Side question and answer timestamps did not render");
    const times = [...mounted.container.querySelectorAll("time")];
    assert.deepEqual(times.map((time) => time.getAttribute("dateTime")), [
      new Date(2).toISOString(),
      new Date(3).toISOString(),
    ]);
    assert.ok(times.every((time) => time.textContent?.trim()), "each timestamp must have visible text");

    const expand = mounted.container.querySelector('button[aria-label="Open full screen"]');
    assert.ok(expand, "the Side drawer expand action did not render");
    await React.act(async () => { expand.click(); await tick(); });
    await waitForDom(() => document.body.querySelector('[role="dialog"]') && document.body.querySelectorAll("time").length === 2, "expanding the Side drawer hid its timestamps");
  } finally {
    await mounted.unmount();
  }
});

test("a busy Side thread mounts without repeatedly resetting its busy state", async () => {
  const mounted = await mountDrawer({
    busy: true,
    fetchImpl: async () => jsonResponse({ sessions: [sideInfo] }),
  });
  try {
    await waitForDom(() => mounted.container.querySelector('[role="tab"][aria-busy="true"]'), "the busy Side tab did not appear");
    assert.equal(mounted.container.querySelector('[role="tab"][aria-busy="true"]').getAttribute("aria-busy"), "true");
  } finally {
    await mounted.unmount();
  }
});

test("a custom-title historical empty Side reopens without sending its title as a prompt", async () => {
  const emptyInfo = {
    ...sideInfo,
    id: "historical-empty-side",
    name: "Custom title without a question",
    sideFirstEntryId: null,
    sideMessageCount: 0,
    messageCount: 2,
    firstMessage: "(no messages)",
  };
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const method = init.method ?? "GET";
    requests.push({ url: String(input), method });
    return jsonResponse({ sessions: [emptyInfo] });
  };
  const mounted = await mountDrawer({ messagesInfo: emptyInfo, fetchImpl });
  try {
    await waitForDom(() => mounted.container.querySelector("textarea"), "the historical empty Side composer did not mount");
    await React.act(async () => { await tick(); await tick(); });
    assert.equal(requests.some((request) => request.method === "POST"), false, "a title-only empty Side must never auto-prompt");
    assert.equal(mounted.calls.some((request) => request.method === "POST" && JSON.parse(request.body ?? "{}").type === "prompt"), false);
    assert.equal(mounted.container.querySelector("textarea").value, "");
    assert.match(mounted.container.textContent, /has not been asked a question/i, "a historical empty Side must explain its recovery path");
    assert.doesNotMatch(mounted.container.textContent, /How Side Ask context and runs work/, "a historical empty Side must not masquerade as a new HowItWorks panel");
  } finally {
    await mounted.unmount();
  }
});

test("Sidekick state belongs to its module, while AppShell keeps workspace wiring", () => {
  assert.match(sidekickSource, /const \[sidekickOpen, setSidekickOpen\] = useState\(false\)/);
  assert.match(sidekickSource, /const \[sidekickCount, setSidekickCount\] = useState\(0\)/);
  assert.match(sidekickSource, /const \[sidekickRightPanelOpen, setSidekickRightPanelOpen\] = useState\(false\)/);
  assert.match(sidekickSource, /sessionIdentity/);
  assert.match(sidekickSource, /setSidekickCount\(0\)/);
  assert.doesNotMatch(source, /const \[sidekickOpen/);
  assert.doesNotMatch(source, /const \[sidekickCount/);
  assert.doesNotMatch(source, /const \[sidekickRightPanelOpen/);
  assert.doesNotMatch(source, /setSidekickOpen\(/);
  assert.doesNotMatch(source, /setSidekickCount\(0\)/);
  assert.match(source, /useAppShellSidekick\(/);
});

test("drawer toggle falls back only to existing workspace tabs and preserves tab arrays", async () => {
  for (const [fileTabs, terminalTabs, expected] of [
    [[{ id: "file" }], [{ id: "terminal" }], "file"],
    [[], [{ id: "terminal" }, { id: "closing", closing: "close" }], "terminal"],
    [[], [], null],
    [[], [{ id: "closing", closing: "close" }], null],
  ]) {
    const mounted = await mountSidekick({ fileTabs, terminalTabs });
    try {
      await React.act(async () => {
        mounted.stateRef.current.toggleSidekick();
        await tick();
      });
      const result = snapshot(mounted.stateRef);
      assert.equal(result.activeFileTabId, expected);
      assert.equal(result.sidekickRightPanelOpen, false);
      assert.equal(result.sidekickOpen, true);
      assert.deepEqual(result.fileTabs, fileTabs);
      assert.deepEqual(result.terminalTabs, terminalTabs);
    } finally {
      await unmountSidekick(mounted);
    }
  }
});

test("drawer toggle preserves a different active workspace tab", async () => {
  const mounted = await mountSidekick({ fileTabs: [{ id: "file" }], terminalTabs: [{ id: "terminal" }], activeFileTabId: "file" });
  try {
    await React.act(async () => {
      mounted.stateRef.current.toggleSidekick();
      await tick();
    });
    assert.equal(mounted.stateRef.current.activeFileTabId, "file");
  } finally {
    await unmountSidekick(mounted);
  }
});

test("right-panel toggle selects Sidekick, reopens hidden panels, and falls back on close", async () => {
  const mounted = await mountSidekick({ fileTabs: [{ id: "file" }], activeFileTabId: "file", rightPanelOpen: false });
  try {
    await React.act(async () => {
      mounted.stateRef.current.toggleSidekickRightPanel();
      await tick();
    });
    assert.equal(mounted.stateRef.current.activeFileTabId, "sidekick");
    assert.equal(mounted.stateRef.current.rightPanelOpen, true);
    assert.equal(mounted.stateRef.current.sidekickRightPanelOpen, true);
    await React.act(async () => {
      mounted.stateRef.current.toggleSidekickRightPanel();
      await tick();
    });
    assert.equal(mounted.stateRef.current.activeFileTabId, "file");
    assert.equal(mounted.stateRef.current.sidekickRightPanelOpen, false);
    assert.equal(mounted.stateRef.current.rightPanelOpen, true);
  } finally {
    await unmountSidekick(mounted);
  }
});

test("session identity resets Sidekick count, selection actions, and active tab without dropping files or terminals", async () => {
  const mounted = await mountSidekick({ fileTabs: [{ id: "file" }], terminalTabs: [{ id: "terminal" }], activeFileTabId: "file" });
  try {
    await React.act(async () => {
      mounted.stateRef.current.toggleSidekickRightPanel();
      mounted.stateRef.current.setSidekickCount(3);
      mounted.stateRef.current.handleSelectionToolbarChange({ askCurrent() {}, askSidekick() {}, dismiss() {} });
      await tick();
    });
    assert.equal(mounted.stateRef.current.sidekickCount, 3);
    await mounted.rerender({ sessionIdentity: "remote:device-b" });
    const result = snapshot(mounted.stateRef);
    assert.equal(result.sidekickOpen, false);
    assert.equal(result.sidekickRightPanelOpen, false);
    assert.equal(result.sidekickCount, 0);
    assert.equal(result.selectionToolbar, null);
    assert.equal(result.activeFileTabId, "file");
    assert.deepEqual(result.fileTabs, [{ id: "file" }]);
    assert.deepEqual(result.terminalTabs, [{ id: "terminal" }]);
  } finally {
    await unmountSidekick(mounted);
  }
});

test("docked Sidekick reserves the bottom safe area once", () => {
  assert.match(source, /id=\{SIDEKICK_RIGHT_PANEL_TARGET_ID\}[\s\S]*?paddingBottom: "env\(safe-area-inset-bottom\)"/);
  const markup = renderToStaticMarkup(React.createElement(AppShellSidekickRightPanel, { active: true },
    React.createElement("div", { style: { paddingBottom: "env(safe-area-inset-bottom)" } }),
  ));
  assert.equal((markup.match(/safe-area-inset-bottom/g) ?? []).length, 1);
});

test("parent dismiss leaves docked Sidekick and an unrelated empty panel open", async () => {
  for (const docked of [false, true]) {
    const mounted = await mountSidekick({ activeFileTabId: null, rightPanelOpen: true, iframeParent: true });
    try {
      if (docked) {
        await React.act(async () => { mounted.stateRef.current.toggleSidekickRightPanel(); await tick(); });
      }
      const before = snapshot(mounted.stateRef);
      await React.act(async () => {
        window.dispatchEvent(new window.MessageEvent("message", {
          source: window.parent,
          data: { type: EMBEDDED_SIDEKICK_DISMISS_EVENT },
        }));
        await tick();
      });
      assert.equal(mounted.stateRef.current.rightPanelOpen, true, "a parent click must not close the workspace panel");
      assert.equal(mounted.stateRef.current.sidekickRightPanelOpen, before.sidekickRightPanelOpen);
      assert.equal(mounted.stateRef.current.activeFileTabId, before.activeFileTabId);
    } finally {
      await unmountSidekick(mounted);
    }
  }
});

test("closing the lone Sidekick surface closes only the empty panel", async () => {
  const mounted = await mountSidekick();
  try {
    await React.act(async () => {
      mounted.stateRef.current.closeSidekickRightPanel();
      await tick();
    });
    assert.equal(mounted.stateRef.current.activeFileTabId, null);
    assert.equal(mounted.stateRef.current.rightPanelOpen, false);
    assert.equal(mounted.stateRef.current.sidekickRightPanelOpen, false);
  } finally {
    await unmountSidekick(mounted);
  }
});

test("Sidekick tabs use the existing panel and preserve embedded remote file routing", async () => {
  const tabBar = await readFile(new URL("./TabBar.tsx", import.meta.url), "utf8");
  assert.match(sidekickSource, /isSidekickTabActive: sidekickRightPanelOpen && activeFileTabId === SIDEKICK_TAB_ID/);
  assert.match(source, /display: isSidekickTabActive \? "flex" : "none"/);
  assert.match(source, /display: isSidekickTabActive \? "none" : "block"/);
  assert.match(tabBar, /kind\?: "file" \| "terminal" \| "sidekick"/);
  assert.match(tabBar, /tab\.kind === "sidekick"/);
  assert.match(source, /<SlashCommandDetailsSurface[\s\S]*remotePeer=\{embeddedSessionKey\?\.split\(":"\)\[0\] \?\? embeddedDeviceId \?\? embeddedResourceSession\?\.deviceId\}/);
});

test("AppShell leaves parent dismissal to the drawer and preserves workspace fallback wiring", () => {
  assert.doesNotMatch(source, /onDismiss: dismissSidekick/);
  assert.match(source, /handleSelectFileTab[\s\S]*closeSidekickRightPanel\(\)/);
  assert.match(source, /if \(tabId === SIDEKICK_TAB_ID\) \{[\s\S]*closeSidekickTab\(\)/);
  assert.match(source, /sidekickRightPanelOpen \? SIDEKICK_TAB_ID/);
});

function LifecycleHarness({ sessionId, sessionActive, onToggle, onDismiss }) {
  useAppShellSidekickLifecycle({ sessionId, sessionActive, onToggle, onDismiss });
  return null;
}

async function mountLifecycle(props) {
  const restoreDom = installDom();
  const parentSource = { name: "parent-window" };
  Object.defineProperty(window, "parent", { configurable: true, value: props.iframeParent ? parentSource : window });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (next = {}) => React.createElement(LifecycleHarness, { ...props, ...next });
  await React.act(async () => {
    root.render(render());
    await tick();
  });
  return {
    parentSource: window.parent,
    rerender: async (next) => React.act(async () => {
      root.render(render(next));
      await tick();
    }),
    unmount: async () => {
      await React.act(async () => {
        root.unmount();
        await tick();
      });
      restoreDom();
    },
  };
}

function keydown(win, init) {
  win.document.dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
}

test("shell lifecycle drives Cmd and Ctrl+J only while the session is active and cleans the listener", async () => {
  let toggles = 0;
  const mounted = await mountLifecycle({ sessionId: "local:a", sessionActive: true, onToggle: () => { toggles += 1; } });
  const win = window;
  try {
    keydown(win, { key: "j", metaKey: true });
    keydown(win, { key: "J", ctrlKey: true });
    keydown(win, { key: "k", metaKey: true });
    keydown(win, { key: "j" });
    assert.equal(toggles, 2, "only Cmd+J and Ctrl+J toggle the drawer");
    await mounted.rerender({ sessionActive: false });
    keydown(win, { key: "j", metaKey: true });
    assert.equal(toggles, 2, "an inactive session must not toggle");
    await mounted.rerender({ sessionActive: true });
    keydown(win, { key: "j", metaKey: true });
    assert.equal(toggles, 3, "reactivating returns the shortcut");
    await mounted.unmount();
    keydown(win, { key: "j", metaKey: true });
    assert.equal(toggles, 3, "unmount removes the keydown listener");
  } finally {
    try { await mounted.unmount(); } catch {}
  }
});

test("shell lifecycle does not independently dismiss on parent messages", async () => {
  let dismissals = 0;
  const mounted = await mountLifecycle({ sessionId: "local:a", sessionActive: true, iframeParent: true, onToggle: () => {}, onDismiss: () => { dismissals += 1; } });
  const win = window;
  const emit = (source, type) => win.dispatchEvent(new win.MessageEvent("message", { data: { type }, source }));
  try {
    emit(win, EMBEDDED_SIDEKICK_DISMISS_EVENT);
    assert.equal(dismissals, 0, "a same-window message is not from the parent");
    emit({ name: "other-parent" }, EMBEDDED_SIDEKICK_DISMISS_EVENT);
    assert.equal(dismissals, 0, "another window is not this page's parent");
    emit(mounted.parentSource, "pi-web:other-event");
    assert.equal(dismissals, 0, "a non-matching type is ignored");
    emit(mounted.parentSource, EMBEDDED_SIDEKICK_DISMISS_EVENT);
    assert.equal(dismissals, 0, "the drawer alone handles parent dismissal");
    await mounted.unmount();
    emit(mounted.parentSource, EMBEDDED_SIDEKICK_DISMISS_EVENT);
    assert.equal(dismissals, 0, "unmount leaves no shell message listener");
  } finally {
    try { await mounted.unmount(); } catch {}
  }
});

test("Sidekick count drives the top-bar label and the icon fill", async () => {
  const translate = (key) => (key === "sideSession.title" ? "Sidekick" : key);
  assert.equal(buildSidekickButtonLabel(0, translate), "Sidekick");
  assert.equal(buildSidekickButtonLabel(3, translate), "Sidekick (3)");

  const restoreDom = installDom();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (count) => React.createElement(SidekickMessageIcon, { count });
  try {
    await React.act(async () => { root.render(render(0)); await tick(); });
    const emptyIcon = container.querySelector("svg");
    assert.ok(emptyIcon, "the Sidekick icon must render");
    assert.equal(emptyIcon.getAttribute("fill"), "none");

    await React.act(async () => { root.render(render(4)); await tick(); });
    const filledIcon = container.querySelector("svg");
    assert.match(filledIcon.getAttribute("fill"), /var\(--accent\)/, "a non-empty Sidekick fills the icon");
    assert.equal(filledIcon.getAttribute("aria-hidden"), "true");
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
    restoreDom();
  }
});

test("each session identity transition resets Sidekick and keeps workspace tabs", async () => {
  for (const [from, to] of [
    ["local:a", "local:b"],
    ["local:a", "remote:device-b:session-x"],
    ["remote:device-b:session-x", "remote:device-c:session-y"],
  ]) {
    const mounted = await mountSidekick({ sessionIdentity: from, fileTabs: [{ id: "file" }], terminalTabs: [{ id: "terminal" }], activeFileTabId: "file" });
    try {
      await React.act(async () => {
        mounted.stateRef.current.toggleSidekickRightPanel();
        mounted.stateRef.current.toggleSidekick();
        mounted.stateRef.current.setSidekickCount(2);
        mounted.stateRef.current.handleSelectionToolbarChange({ askCurrent() {}, askSidekick() {}, dismiss() {} });
        await tick();
      });
      assert.equal(mounted.stateRef.current.sidekickCount, 2);
      await mounted.rerender({ sessionIdentity: to });
      const result = snapshot(mounted.stateRef);
      assert.equal(result.sidekickOpen, false, `${from} -> ${to} closes the drawer`);
      assert.equal(result.sidekickRightPanelOpen, false, `${from} -> ${to} closes the Sidekick panel`);
      assert.equal(result.sidekickCount, 0, `${from} -> ${to} clears the count`);
      assert.equal(result.selectionToolbar, null, `${from} -> ${to} drops stale selection actions`);
      assert.equal(result.activeFileTabId, "file");
      assert.deepEqual(result.fileTabs, [{ id: "file" }]);
      assert.deepEqual(result.terminalTabs, [{ id: "terminal" }]);
    } finally {
      await unmountSidekick(mounted);
    }
  }
});

async function withWindowGlobals(ownerWindow, callback) {
  const raf = ownerWindow.requestAnimationFrame ?? ((handler) => setTimeout(() => handler(ownerWindow.performance.now()), 0));
  const caf = ownerWindow.cancelAnimationFrame ?? ((id) => clearTimeout(id));
  ownerWindow.requestAnimationFrame = raf;
  ownerWindow.cancelAnimationFrame = caf;
  const values = {
    window: ownerWindow,
    document: ownerWindow.document,
    navigator: ownerWindow.navigator,
    Node: ownerWindow.Node,
    Element: ownerWindow.Element,
    HTMLElement: ownerWindow.HTMLElement,
    Text: ownerWindow.Text,
    Document: ownerWindow.Document,
    Event: ownerWindow.Event,
    CustomEvent: ownerWindow.CustomEvent,
    DOMException: ownerWindow.DOMException,
    FileReader: ownerWindow.FileReader,
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map();
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    return await callback();
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

async function mountDrawerInWindow({ ownerWindow, sessionId = "parent-session", fetchImpl }) {
  const container = ownerWindow.document.createElement("div");
  ownerWindow.document.body.appendChild(container);
  const root = createRoot(container);
  const renderDrawer = () => React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(SidekickDrawer, {
    key: "drawer",
    sessionId,
    open: true,
    remotePeer: null,
    placement: "sidebar",
    onClose() {},
    onCountChange() {},
    modelList: [{ id: "fixture-model", name: "Fixture model", provider: "fixture" }],
    defaultModel: { provider: "fixture", modelId: "fixture-model" },
    defaultThinkingLevel: "low",
  }));
  await withWindowGlobals(ownerWindow, async () => {
    const previousFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: fetchImpl });
    try {
      await React.act(async () => { root.render(renderDrawer()); await tick(); });
    } finally {
      if (previousFetch) Object.defineProperty(globalThis, "fetch", previousFetch);
      else delete globalThis.fetch;
    }
  });
  return {
    container,
    async unmount() {
      await withWindowGlobals(ownerWindow, async () => {
        const previousFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
        Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: fetchImpl });
        try {
          await React.act(async () => { root.unmount(); await tick(); });
        } finally {
          if (previousFetch) Object.defineProperty(globalThis, "fetch", previousFetch);
          else delete globalThis.fetch;
        }
      });
      container.remove();
    },
  };
}

test("two real windows submit one Side operation identity through receipt dedup", async () => {
  const indexedDb = createIndexedDbFixture();
  const sharedStorage = createSharedStorage();
  const locks = createWebLocksCoordinator();
  const first = createStorageWindow(sharedStorage, locks, indexedDb);
  const second = createStorageWindow(sharedStorage, locks, indexedDb);
  const initialDraft = { draft: "shared first question", images: [], provider: "fixture", modelId: "fixture-model", thinkingLevel: "low" };
  assert.equal(await callWithWindow(first.window, () => writeStoredSideDraft("parent-session", null, "shared-thread", initialDraft)), true);
  const posts = [];
  const receipts = new Map();
  let sideCreates = 0;
  let providerRequests = 0;
  const pendingResponses = [];
  const serverFetch = async (input, init = {}) => {
    if ((init.method ?? "GET") === "GET") return jsonResponse({ sessions: [] });
    if (!/\/side(?:[/?]|$)/u.test(String(input))) return jsonResponse({ data: {} });
    const body = JSON.parse(init.body);
    posts.push(body);
    if (!receipts.has(body.idempotencyKey)) {
      receipts.set(body.idempotencyKey, true);
      sideCreates += 1;
      providerRequests += 1;
    }
    return new Promise((resolve) => pendingResponses.push({ body, resolve }));
  };
  const responseFor = ({ body }) => {
    const info = { ...sideInfo, id: `side-${body.idempotencyKey}`, sideFirstEntryId: `first-${body.idempotencyKey}`, relation: { kind: "side", parentSessionId: "parent-session" } };
    return jsonResponse({ sessionId: info.id, info });
  };
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: serverFetch });
  let firstMounted;
  let secondMounted;
  try {
    firstMounted = await mountDrawerInWindow({ ownerWindow: first.window, fetchImpl: serverFetch });
    secondMounted = await mountDrawerInWindow({ ownerWindow: second.window, fetchImpl: serverFetch });
    await withWindowGlobals(first.window, () => waitForDom(() => firstMounted.container.querySelector("textarea")?.value === initialDraft.draft, "the first persisted draft did not hydrate in its window"));
    await withWindowGlobals(second.window, () => waitForDom(() => secondMounted.container.querySelector("textarea")?.value === initialDraft.draft, "the second persisted draft did not hydrate in its window"));
    await withWindowGlobals(first.window, async () => {
      await React.act(async () => { firstMounted.container.querySelector('button[aria-label="Send"]').click(); await Promise.resolve(); });
      await waitForDom(() => posts.length === 1, "the first window did not reach the HTTP handler fixture");
    });
    await withWindowGlobals(second.window, async () => {
      await React.act(async () => { secondMounted.container.querySelector('button[aria-label="Send"]').click(); await Promise.resolve(); });
      await waitForDom(() => posts.length === 2, "the second window did not reach the HTTP handler fixture");
    });
    assert.equal(posts[0].idempotencyKey, posts[1].idempotencyKey, "two window UIs must POST one reserved operation key");
    assert.equal(sideCreates, 1, "the server receipt must create at most one Side");
    assert.equal(providerRequests, 1, "the server receipt must start at most one Provider request");
    await withWindowGlobals(first.window, async () => {
      pendingResponses[0].resolve(responseFor(pendingResponses[0]));
      await waitForDom(() => firstMounted.container.querySelector(`[role="tab"][data-sidekick-thread-id="side-${posts[0].idempotencyKey}"]`), "the first window did not finalize the Side");
    });
    await withWindowGlobals(second.window, async () => {
      pendingResponses[1].resolve(responseFor(pendingResponses[1]));
      await waitForDom(() => secondMounted.container.querySelector(`[role="tab"][data-sidekick-thread-id="side-${posts[1].idempotencyKey}"]`), "the second window did not finalize the Side");
    });
  } finally {
    for (const pending of pendingResponses) pending.resolve(responseFor(pending));
    if (secondMounted) await secondMounted.unmount();
    if (firstMounted) await firstMounted.unmount();
    first.close();
    second.close();
    if (previousFetch) Object.defineProperty(globalThis, "fetch", previousFetch);
    else delete globalThis.fetch;
  }
});

test("Sidekick omits synthetic agy-bridge cache hit rates while displaying real stop usage rates", { timeout: 15_000 }, async () => {
  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const makeHistory = (answerMessage) => (info) => {
    const base = sidekickHistory(info);
    return {
      ...base,
      items: base.items.map((item) => item.entryId === "side-answer"
        ? { ...item, message: { ...item.message, ...answerMessage } }
        : item),
    };
  };

  const syntheticMounted = await mountDrawer({
    storage: createSharedStorage(),
    fetchImpl: async () => jsonResponse({ sessions: [sideInfo] }),
    historyImpl: makeHistory({
      provider: "antigravity",
      api: "agy-bridge",
      model: "gemini-4-hydrogen",
      stopReason: "toolUse",
      usage: { input: 13930, output: 73, cacheRead: 0, cacheWrite: 0, cost: zeroCost },
    }),
  });
  try {
    await waitForDom(() => syntheticMounted.container.textContent.includes("persisted answer"), "synthetic side answer did not render");
    assert.doesNotMatch(syntheticMounted.container.textContent, /Cache hit rate|0\.0%/);
  } finally {
    await syntheticMounted.unmount();
  }

  const realMounted = await mountDrawer({
    storage: createSharedStorage(),
    fetchImpl: async () => jsonResponse({ sessions: [sideInfo] }),
    historyImpl: makeHistory({
      provider: "antigravity",
      api: "agy-bridge",
      model: "gemini-4-hydrogen",
      stopReason: "stop",
      usage: { input: 44354, output: 5365, cacheRead: 170519, cacheWrite: 0, cost: zeroCost },
    }),
  });
  try {
    await waitForDom(() => realMounted.container.textContent.includes("Cache hit rate 79.4%"), "real side answer cache hit rate did not render");
    assert.match(realMounted.container.textContent, /Cache hit rate 79\.4%/);
  } finally {
    await realMounted.unmount();
  }
});

test("Sidekick ignores a synchronous double click on an existing session and keeps the textarea cleared", async () => {
  const promptPosts = [];
  const pendingPrompt = (() => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  })();
  const mounted = await mountDrawer({
    storage: createSharedStorage(),
    fetchImpl: async () => jsonResponse({ sessions: [sideInfo] }),
    agentFetchImpl: async (_input, init = {}) => {
      const body = JSON.parse(init.body || "{}");
      if (body.type === "prompt") {
        promptPosts.push(body);
        return pendingPrompt.promise;
      }
      return jsonResponse({ running: true, state: { isStreaming: false, isPromptRunning: false, isBashRunning: false, isCompacting: false, branchPosition: { leafId: null, pending: false } }, success: true, data: {} });
    },
  });
  try {
    await waitForDom(() => mounted.container.textContent.includes("persisted answer"), "existing side session did not mount");
    const textarea = () => mounted.container.querySelector("textarea");
    const send = () => mounted.container.querySelector('button[aria-label="Send"]');
    await editComposerText(mounted.container, "follow up question");
    assert.equal(textarea().value, "follow up question");
    await React.act(async () => { send().click(); send().click(); await tick(); });
    await waitForDom(() => promptPosts.length === 1, "first side prompt was not sent");
    assert.equal(promptPosts.length, 1);
    assert.equal(textarea().value, "");
    pendingPrompt.resolve(jsonResponse({ success: true, accepted: true, outcome: "accepted", data: { accepted: true }, receipt: { outcome: "running" } }));
    await React.act(async () => { await tick(); await tick(); });
    assert.equal(promptPosts.length, 1);
    assert.equal(textarea().value, "");
  } finally {
    pendingPrompt.resolve(jsonResponse({ success: true, accepted: true, outcome: "accepted", data: { accepted: true }, receipt: { outcome: "running" } }));
    await mounted.unmount();
  }
});
