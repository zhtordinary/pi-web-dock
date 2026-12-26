import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { createJiti } from "jiti";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".module.css")) return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: "export default new Proxy({}, { get: (_, key) => String(key) });" };
  },
});
const jiti = createJiti(import.meta.url, {
  alias: { "next/navigation": fileURLToPath(new URL("./ChatWindow.streaming-render.next-navigation.mjs", import.meta.url)) },
  fsCache: false, jsx: { runtime: "automatic" }, tsconfigPaths: true,
});
const { clearSessionDetailsCache, readSessionDetails, releaseSessionCost, retainSessionCost, seedSessionDetails, sessionDetailsKey, subscribeSessionDetails } = await jiti.import("@/lib/session-details-client");
const { SessionActivitySidebar, updateSharedFilters } = await jiti.import("./SessionActivityPanel.tsx");
const { ChatWindow } = await jiti.import("./ChatWindow.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { clearSessionActivityCache } = await jiti.import("@/lib/session-activity-fetch");
const { clearHistoryViewCache } = await jiti.import("@/lib/session-view-cache");

function request(index, summary = false) {
  return { sessionId: `archived-${index}`, version: "v1", ...(summary ? { costView: "summary" } : { deviceId: "fixture-device" }) };
}

test("mounted session details keep their snapshot and subscription under cache pressure", () => {
  clearSessionDetailsCache();
  const unsubscribers = [];
  const first = request(0);
  const key = sessionDetailsKey(first);
  let notifications = 0, otherNotifications = 0;
  try {
    unsubscribers.push(subscribeSessionDetails(key, () => { notifications += 1; }, first));
    unsubscribers.push(subscribeSessionDetails(key, () => { otherNotifications += 1; }, first));
    const snapshot = readSessionDetails(key);
    for (let index = 1; index <= 500; index += 1) {
      const next = request(index);
      unsubscribers.push(subscribeSessionDetails(sessionDetailsKey(next), () => {}, next));
    }
    assert.strictEqual(readSessionDetails(key), snapshot, "an actively observed entry must not disappear at the cache limit");
    seedSessionDetails(first, { cost: null });
    assert.equal(notifications, 1, "the original listener still receives updates");
    assert.equal(otherNotifications, 1);
    unsubscribers.shift()();
    seedSessionDetails(first, { cost: null });
    assert.equal(notifications, 1);
    assert.equal(otherNotifications, 2, "the remaining listener keeps its subscription");
    assert.equal(readSessionDetails(key).cost, null);
  } finally {
    for (const unsubscribe of unsubscribers) unsubscribe();
    clearSessionDetailsCache();
  }
});

test("cleanup of a replaced subscription cannot evict the current subscriber", () => {
  clearSessionDetailsCache();
  const item = request(0);
  const key = sessionDetailsKey(item);
  const oldUnsubscribe = subscribeSessionDetails(key, () => {}, item);
  clearSessionDetailsCache();
  let notifications = 0;
  const currentUnsubscribe = subscribeSessionDetails(key, () => { notifications += 1; }, item);
  try {
    const snapshot = readSessionDetails(key);
    oldUnsubscribe();
    for (let index = 1; index <= 500; index += 1) seedSessionDetails(request(index), { cost: null });
    assert.strictEqual(readSessionDetails(key), snapshot);
    seedSessionDetails(item, { cost: null });
    assert.equal(notifications, 1);
  } finally {
    currentUnsubscribe();
    clearSessionDetailsCache();
  }
});

test("a retained cost entry is protected until its last consumer releases it", () => {
  clearSessionDetailsCache();
  const first = request(0, true);
  try {
    retainSessionCost(first);
    retainSessionCost(first);
    seedSessionDetails(first, { cost: null });
    for (let index = 1; index <= 500; index += 1) seedSessionDetails(request(index), { cost: null });
    assert.equal(readSessionDetails(sessionDetailsKey(first)).cost, null);
    releaseSessionCost(first);
    for (let index = 501; index <= 1000; index += 1) seedSessionDetails(request(index), { cost: null });
    assert.equal(readSessionDetails(sessionDetailsKey(first)).cost, null, "one remaining owner still protects the entry");
    releaseSessionCost(first);
    for (let index = 1001; index <= 1500; index += 1) seedSessionDetails(request(index), { cost: null });
    assert.equal(readSessionDetails(sessionDetailsKey(first)).cost, undefined, "a released entry can be evicted");
  } finally { clearSessionDetailsCache(); }
});

test("unmounted entries shrink back to the cache limit", () => {
  clearSessionDetailsCache();
  const unsubscribers = [];
  try {
    for (let index = 0; index < 510; index += 1) {
      const item = request(index);
      unsubscribers.push(subscribeSessionDetails(sessionDetailsKey(item), () => {}, item));
      seedSessionDetails(item, { cost: null });
    }
    for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
    assert.equal(readSessionDetails(sessionDetailsKey(request(0))).cost, undefined, "the oldest unused snapshot is evicted");
    assert.equal(readSessionDetails(sessionDetailsKey(request(509))).cost, null, "recent unused snapshots remain available");
  } finally {
    for (const unsubscribe of unsubscribers) unsubscribe();
    clearSessionDetailsCache();
  }
});

for (const { count, strict } of [{ count: 80, strict: false }, { count: 320, strict: false }, { count: 320, strict: true }]) test(`real archive sidebar opens one of ${count} rows and renders history (strict: ${strict})`, async () => {
  clearSessionDetailsCache();
  clearSessionActivityCache();
  clearHistoryViewCache();
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://reader.test/" });
  const previous = new Map();
  const device = { id: "fixture-device", name: "fixture-device", online: true };
  const scenario = `${count}-${strict ? "strict" : "normal"}`;
  const sessions = Array.from({ length: count }, (_, index) => ({
    device,
    session: { id: `archived-${scenario}-${index}`, path: `/archive/${scenario}/${index}.jsonl`, cwd: "/fixture", projectRoot: "/fixture", created: "2026-01-01T00:00:00Z", modified: "2026-01-01T00:00:00Z", firstMessage: `消息 ${index}`, messageCount: 1, archived: true },
    projectKey: "/fixture", projectLabel: "fixture", status: "idle", lastActivityAt: "2026-01-01T00:00:00Z", latestRun: null,
    lastRecap: { title: `标题 ${index}`, recap: `摘要 ${index}`, tasks: [], completedAt: 1 },
  }));
  const body = { scope: "all", device, devices: [device], sessions, knownProjects: [], subprojects: [], subprojectSortSettings: [] };
  const historyNodes = [
    { entryId: "old-question", orderKey: [0, 1, 0], nodeIndex: 0, messageIndex: 0, kind: "question", questionIndex: 0, preview: "earlier question" },
    { entryId: "question", orderKey: [2, 1, 2], nodeIndex: 1, messageIndex: 2, kind: "question", questionIndex: 1, preview: "synthetic question" },
  ];
  const historyPage = (sessionId, older) => ({ kind: "window", sessionId, leafId: "answer", revision: "v1", totalMessages: 4, firstUserEntryId: "old-question", lastUserEntryId: "question", nodeCount: historyNodes.length, nodeOffset: older ? 0 : 1, before: older ? null : "question", after: older ? "question" : null, coverage: { start: older, end: !older }, items: older ? [
    { entryId: "old-question", orderKey: [0, 1, 0], role: "user", sourceType: "message", messageIndex: 0, turnAnchor: { entryId: "old-question", messageIndex: 0, questionIndex: 0, preview: "earlier question" }, message: { role: "user", content: "earlier question" }, contentState: "full", process: false, toolCallCount: 0, deferred: [] },
    { entryId: "old-answer", orderKey: [1, 1, 1], role: "assistant", sourceType: "message", messageIndex: 1, turnAnchor: null, message: { role: "assistant", content: [{ type: "text", text: "earlier answer" }], provider: "fixture", model: "fixture", stopReason: "stop" }, contentState: "full", process: false, toolCallCount: 0, deferred: [] },
  ] : [
    { entryId: "question", orderKey: [2, 1, 2], role: "user", sourceType: "message", messageIndex: 2, turnAnchor: { entryId: "question", messageIndex: 2, questionIndex: 1, preview: "synthetic question" }, message: { role: "user", content: "synthetic question" }, contentState: "full", process: false, toolCallCount: 0, deferred: [] },
    { entryId: "answer", orderKey: [3, 1, 3], role: "assistant", sourceType: "message", messageIndex: 3, turnAnchor: null, message: { role: "assistant", content: [{ type: "text", text: "synthetic answer" }], provider: "fixture", model: "fixture", stopReason: "stop" }, contentState: "full", process: false, toolCallCount: 0, deferred: [] },
  ] });
  const observers = [];
  const requests = [];
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    Text: dom.window.Text, Document: dom.window.Document, Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent, DOMException: dom.window.DOMException,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input) => {
      const url = String(input);
      requests.push(url);
      const history = url.match(/\/sessions\/([^/?]+)\/history\?/);
      const params = new URL(url, "http://reader.test").searchParams;
      const result = history && params.get("mode") === "index"
        ? { kind: "index", sessionId: history[1], leafId: "answer", revision: "v1", nodes: historyNodes, offset: 0, total: historyNodes.length, totalMessages: 4, before: null, after: null }
        : history ? historyPage(history[1], params.has("before")) : url.startsWith("/api/session-runs") ? body : {};
      return { ok: true, status: 200, json: async () => result };
    },
    IntersectionObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); observers.push(this); }
      observe(target) { this.targets.add(target); }
      unobserve(target) { this.targets.delete(target); }
      disconnect() { this.targets.clear(); }
    },
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
    requestAnimationFrame: (callback) => setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: clearTimeout,
  };
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  dom.window.requestAnimationFrame = globalThis.requestAnimationFrame;
  dom.window.cancelAnimationFrame = globalThis.cancelAnimationFrame;
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.attachEvent = () => {};
  dom.window.HTMLElement.prototype.detachEvent = () => {};
  dom.window.EventSource = class { static CLOSED = 2; close() {} addEventListener() {} };
  const errors = [];
  let openedSession;
  const root = createRoot(document.getElementById("root"), { onUncaughtError: (error) => errors.push(error) });
  function Screen() {
    const [selected, setSelected] = React.useState(null);
    const [refreshKey, setRefreshKey] = React.useState(0);
    return React.createElement(I18nProvider, null,
      React.createElement("input", { "data-workspace-draft": "", defaultValue: "unsaved draft" }),
      React.createElement(SessionActivitySidebar, { onOpenSession: (item) => { openedSession = item.session; setSelected(item.session); setRefreshKey((value) => value + 1); }, selectedSessionId: selected?.id, refreshKey, viewedAtBySession: {}, soundAlerts: false }),
      selected ? React.createElement(ChatWindow, { key: selected.id, session: selected, sessionRunning: false, newSessionCwd: null, newSessionDraftKey: null }) : null,
    );
  }
  try {
    updateSharedFilters({ archiveView: "archived", device: "all", days: "all", sort: "recent", project: [], group: "project" });
    await React.act(async () => {
      const screen = React.createElement(Screen);
      root.render(strict ? React.createElement(React.StrictMode, null, screen) : screen);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    for (let attempt = 0; attempt < 20 && !document.querySelector('button[data-session-open="true"]'); attempt += 1) {
      await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
    assert.equal(document.querySelectorAll('button[data-session-open="true"]').length, count);
    const draft = document.querySelector("[data-workspace-draft]");
    draft.value = "unsaved edit";
    await React.act(async () => { document.querySelector('button[data-session-open="true"]').click(); });
    for (let attempt = 0; attempt < 50 && !document.querySelector('[data-entry-id="answer"]') && !errors.length; attempt += 1) {
      await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
    assert.deepEqual(errors, []);
    assert.ok(openedSession?.id.startsWith(`archived-${scenario}-`));
    const selectedHistoryRequests = () => requests.map((url) => new URL(url, "http://reader.test"))
      .filter((url) => url.pathname.endsWith(`/sessions/${encodeURIComponent(openedSession.id)}/history`));
    const previousPageRequests = () => selectedHistoryRequests().filter((url) =>
      url.searchParams.get("mode") === "window" && url.searchParams.has("before"));
    assert.equal(document.querySelector('[data-entry-id="answer"]')?.textContent.includes("synthetic answer"), true, "the selected archived chat actually renders the latest history");
    assert.equal(document.querySelector('[data-entry-id="old-answer"]'), null, `the scenario starts with only the latest history page: ${openedSession.id}`);
    assert.strictEqual(document.querySelector("[data-workspace-draft]"), draft);
    assert.equal(draft.value, "unsaved edit");
    let sentinel, observer;
    const sentinelDeadline = Date.now() + 5000;
    while (Date.now() < sentinelDeadline) {
      sentinel = document.querySelector('[data-history-sentinel="earlier"]');
      observer = observers.find((value) => value.targets.has(sentinel));
      if (observer && document.querySelectorAll("[data-minimap-node-index]").length === historyNodes.length) break;
      await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
    sentinel = document.querySelector('[data-history-sentinel="earlier"]');
    observer = observers.find((value) => value.targets.has(sentinel));
    assert.ok(observer && sentinel, `the previous-page sentinel is observed: ${JSON.stringify({
      sessionId: openedSession.id, sentinel: Boolean(sentinel), connected: Boolean(sentinel?.isConnected),
      indexRequests: requests.filter((url) => url.includes("mode=index")).length, previousRequests: previousPageRequests().length,
      earlierAnswer: Boolean(document.querySelector('[data-entry-id="old-answer"]')),
      minimapNodes: document.querySelectorAll("[data-minimap-node-index]").length,
      historyBusy: document.querySelector(".chat-transcript")?.getAttribute("aria-busy"),
    })}`);
    assert.ok(selectedHistoryRequests().some((url) => url.searchParams.get("mode") === "index" && url.searchParams.get("sessionPath") === openedSession.path), "the selected session's history index is requested");
    assert.deepEqual([...document.querySelectorAll("[data-minimap-node-index]")].map((node) => Number(node.dataset.minimapNodeIndex)), historyNodes.map((node) => node.nodeIndex), "the minimap renders both index nodes");
    assert.equal(document.querySelector('[data-entry-id="old-answer"]'), null, "the earlier page is absent before intersection");
    assert.equal(previousPageRequests().length, 0, "the earlier page is not requested before intersection");
    await React.act(async () => { observer.callback([{ target: sentinel, isIntersecting: true }], observer); await new Promise((resolve) => setTimeout(resolve, 0)); });
    for (let attempt = 0; attempt < 50 && !document.querySelector('[data-entry-id="old-answer"]') && !errors.length; attempt += 1) {
      await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
    assert.deepEqual(errors, []);
    assert.ok(previousPageRequests().some((url) => url.searchParams.get("before") === "question" && url.searchParams.get("sessionPath") === openedSession.path), "scrolling requests the selected session's previous history page");
    assert.equal(document.querySelector('[data-entry-id="old-answer"]')?.textContent.includes("earlier answer"), true);
    assert.equal(document.querySelector('[data-entry-id="answer"]')?.textContent.includes("synthetic answer"), true, "loading older history retains the latest answer");
    assert.equal(document.querySelectorAll('button[data-session-open="true"]').length, count);
  } finally {
    await React.act(async () => root.unmount());
    clearSessionDetailsCache();
    clearSessionActivityCache();
    clearHistoryViewCache();
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
});
