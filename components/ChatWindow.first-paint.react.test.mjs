import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import test from "node:test";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { createJiti } from "jiti";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/navigation") {
      return { url: "data:text/javascript,export%20const%20useRouter%20%3D%20()%20%3D%3E%20(%7B%20replace()%20%7B%7D%20%7D)%3B", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.endsWith(".module.css")) return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: "export default new Proxy({}, { get: (_, key) => String(key) });" };
  },
});

const jiti = createJiti(import.meta.url, { alias: { "next/navigation": fileURLToPath(new URL("./ChatWindow.streaming-render.next-navigation.mjs", import.meta.url)), "@": process.cwd() }, fsCache: false, jsx: { runtime: "automatic" }, tsconfigPaths: true });
const SESSION_ID = "first-paint-secondary-delay";
const USER_ID = "latest-user";
const ASSISTANT_ID = "latest-assistant";
const session = { id: SESSION_ID, path: "/tmp/first-paint.jsonl", cwd: "/tmp/first-paint-project", name: "First paint", created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 2, firstMessage: "latest user" };
const metadata = { metadataOnly: true, sessionId: SESSION_ID, filePath: session.path, tree: [], leafId: ASSISTANT_ID, context: { messages: [], entryIds: [], thinkingLevel: "auto", model: null }, toolNames: [], fastMode: "default" };
const historyPage = { kind: "window", sessionId: SESSION_ID, leafId: ASSISTANT_ID, revision: "first-paint-revision", totalMessages: 2, firstUserEntryId: USER_ID, lastUserEntryId: USER_ID, nodeCount: 2, nodeOffset: 0, before: null, after: null, coverage: { start: true, end: true }, items: [
  { entryId: USER_ID, orderKey: [0, 1, 0], role: "user", sourceType: "message", messageIndex: 0, turnAnchor: { entryId: USER_ID, messageIndex: 0, questionIndex: 0, preview: "latest user" }, message: { role: "user", content: "latest user" }, contentState: "full", process: false, toolCallCount: 0, deferred: [] },
  { entryId: ASSISTANT_ID, orderKey: [1, 1, 1], role: "assistant", sourceType: "message", messageIndex: 1, turnAnchor: null, message: { role: "assistant", content: [{ type: "text", text: "latest assistant" }], provider: "fixture", model: "fixture", stopReason: "stop" }, contentState: "full", process: false, toolCallCount: 0, deferred: [] },
] };
const state = { running: false, code: "session_state_unavailable" };

function response(body, ok = true, status = 200) { return { ok, status, async json() { return body; } }; }
function installDom() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  const previous = new Map();
  for (const [name, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, Text: dom.window.Text, Document: dom.window.Document, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, DOMException: dom.window.DOMException })) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const raf = (callback) => setTimeout(() => callback(performance.now()), 0);
  dom.window.requestAnimationFrame = raf; dom.window.cancelAnimationFrame = clearTimeout; globalThis.requestAnimationFrame = raf; globalThis.cancelAnimationFrame = clearTimeout;
  dom.window.matchMedia = () => ({ matches: false, media: "", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  dom.window.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  dom.window.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.scrollTo = function scrollTo(options) { this.__lastScroll = options; };
  dom.window.HTMLElement.prototype.attachEvent = () => {}; dom.window.HTMLElement.prototype.detachEvent = () => {};
  globalThis.ResizeObserver = dom.window.ResizeObserver; globalThis.IntersectionObserver = dom.window.IntersectionObserver;
  return () => { dom.window.close(); for (const [name, descriptor] of previous) descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]; };
}
function tick() { return new Promise((resolve) => setTimeout(resolve, 0)); }
async function waitFor(predicate, message) { for (let index = 0; index < 80; index += 1) { if (predicate()) return; await tick(); } assert.fail(message); }

async function runScenario({ rejectSecondary }) {
  const restoreDom = installDom();
  const previousFetch = globalThis.fetch;
  const previousEventSource = globalThis.EventSource;
  const pending = [];
  const requests = [];
  class EventSourceStub {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor(url) {
      this.url = String(url);
      this.readyState = EventSourceStub.CONNECTING;
      this.closed = false;
      this.onmessage = null;
      this.onerror = null;
      queueMicrotask(() => {
        if (this.closed) return;
        this.readyState = EventSourceStub.OPEN;
        this.onmessage?.({ data: JSON.stringify({ type: "connected", sessionId: SESSION_ID, runtimeAvailable: false, pendingExtensionUiIds: [] }) });
      });
    }
    close() { this.closed = true; this.readyState = EventSourceStub.CLOSED; }
  }
  globalThis.EventSource = EventSourceStub;
  window.EventSource = EventSourceStub;
  globalThis.fetch = (input) => {
    const url = String(input);
    requests.push(url);
    if (url.includes(`/sessions/${SESSION_ID}/history?`)) return Promise.resolve(response(historyPage));
    if (url.includes("metadataOnly=1") || url.includes(`/sessions/${SESSION_ID}/state`) || url.includes(`/sessions/${SESSION_ID}/cost`) || url.includes("/session-runs")) {
      return new Promise((resolve, reject) => pending.push({ url, resolve, reject }));
    }
    if (url.includes("hover-preview")) throw new Error("hover-preview must not be requested by ChatWindow mount");
    if (url.includes("/models")) return Promise.resolve(response({ models: [] }));
    if (url.includes(`/agent/${SESSION_ID}`)) return Promise.resolve(response({ running: false, state }));
    return Promise.resolve(response({}));
  };
  const details = await jiti.import("@/lib/session-details-client");
  const activity = await jiti.import("@/lib/session-activity-fetch");
  details.clearSessionDetailsCache();
  activity.clearSessionActivityCache();
  const { ChatWindow } = await jiti.import("./ChatWindow.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const container = document.createElement("div"); document.body.appendChild(container); const root = createRoot(container);
  try {
    await React.act(async () => { root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(ChatWindow, { session, sessionRunning: false, newSessionCwd: null, newSessionDraftKey: null }))); await tick(); await tick(); });
    await waitFor(() => container.querySelector(`[data-entry-id="${USER_ID}"]`) && container.querySelector(`[data-entry-id="${ASSISTANT_ID}"]`), "history must render before secondary reads settle");
    await waitFor(() => pending.some((request) => request.url.includes("/session-runs")), "activity request must follow the first history window");
    assert.ok(pending.some((request) => request.url.includes("metadataOnly=1")));
    assert.ok(pending.some((request) => request.url.includes(`/sessions/${SESSION_ID}/state`)));
    assert.ok(pending.some((request) => request.url.includes(`/sessions/${SESSION_ID}/cost`)));
    assert.ok(pending.some((request) => request.url.includes("/session-runs")));
    const historyRequests = requests.filter((url) => url.includes(`/sessions/${SESSION_ID}/history?mode=window`));
    assert.equal(historyRequests.length, 1, `the initial mount must consume one shared history window read: ${JSON.stringify(historyRequests)}`);
    const historyIndex = requests.findIndex((url) => url.includes(`/sessions/${SESSION_ID}/history?mode=window`));
    const secondaryIndex = requests.findIndex((url) => url.includes("metadataOnly=1") || url.includes(`/sessions/${SESSION_ID}/state`) || url.includes(`/sessions/${SESSION_ID}/cost`) || url.includes("/session-runs"));
    assert.ok(historyIndex >= 0 && secondaryIndex >= 0 && historyIndex < secondaryIndex, "history must start before secondary reads");
    assert.equal(requests.some((url) => url.includes("hover-preview")), false, "ChatWindow mount must not issue an unconsumed hover preview");
    assert.doesNotMatch(container.textContent, /sessionLoading/i);
    const before = container.querySelector(".chat-transcript").textContent;
    for (const request of pending.splice(0)) {
      if (rejectSecondary) request.reject(new Error(`synthetic secondary failure: ${request.url}`));
      else request.resolve(response(request.url.includes("/session-runs") ? { sessions: [] } : request.url.includes("/cost") ? {} : request.url.includes("/state") ? state : metadata));
    }
    await React.act(async () => { await tick(); await tick(); });
    assert.match(container.querySelector(".chat-transcript").textContent, /latest user/);
    assert.match(container.querySelector(".chat-transcript").textContent, /latest assistant/);
    assert.equal(container.querySelector(".chat-transcript").textContent, before, "secondary reads must not clear or flash the transcript");
    return { pendingCount: pending.length, secondaryIndex };
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
    globalThis.fetch = previousFetch; globalThis.EventSource = previousEventSource; window.EventSource = previousEventSource; restoreDom();
  }
}

test("real ChatWindow paints history before delayed metadata, cost, state, and activity", async () => {
  const result = await runScenario({ rejectSecondary: false });
  assert.equal(result.pendingCount, 0);
});

test("real ChatWindow keeps history when delayed secondary reads fail", async () => {
  const result = await runScenario({ rejectSecondary: true });
  assert.equal(result.pendingCount, 0);
});
