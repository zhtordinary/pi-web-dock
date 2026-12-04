import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { GeneralSettings } = await jiti.import("./SettingsPanel.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("unknown queue-mode saves disable edits until read back, and switching peers starts fresh", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  const original = new Map();
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
    HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(globals)) {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  original.set("fetch", Object.getOwnPropertyDescriptor(globalThis, "fetch"));
  let readsA = 0; let writesA = 0; let readsB = 0;
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url);
    if (path.includes("queue-modes") && path.includes("peer=peer-a")) {
      if (options.method === "POST") return Response.json({ operationId: "fixture-operation" });
      if (options.method === "PUT") { writesA += 1; throw new Error("lost response"); }
      readsA += 1;
      if (readsA === 2) return Response.json({ steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", pending: true });
      return Response.json(readsA === 1
        ? { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", pending: false }
        : { steeringMode: "all", followUpMode: "one-at-a-time", pending: false });
    }
    if (path.includes("queue-modes") && path.includes("peer=peer-b")) {
      readsB += 1;
      return Response.json({ steeringMode: "one-at-a-time", followUpMode: "all" });
    }
    if (path.includes("/api/tools/settings")) return Response.json({ builtinTools: [], isWindows: false });
    return Response.json({});
  };
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container);
  const render = (peer) => React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(GeneralSettings, {
    key: peer, remotePeer: peer, sessionId: null, onSessionReloaded() {}, quoteSelectionEnabled: true, onQuoteSelectionChange() {},
  }));
  try {
    await React.act(async () => { root.render(render("peer-a")); await tick(); await tick(); });
    let steeringAll = container.querySelector('input[name="queue-steeringMode"][value="all"]');
    assert.ok(steeringAll); assert.equal(steeringAll.disabled, false);
    await React.act(async () => { steeringAll.click(); await tick(); await tick(); });
    assert.equal(writesA, 1, "unknown delivery is not retried");
    assert.equal(steeringAll.disabled, true, "a failed readback must not leave stale controls enabled");
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
    assert.ok(retry);
    await React.act(async () => { retry.click(); await tick(); await tick(); });
    steeringAll = container.querySelector('input[name="queue-steeringMode"][value="all"]');
    assert.equal(steeringAll.disabled, false); assert.equal(steeringAll.checked, true);
    assert.equal(writesA, 1);
    await React.act(async () => { root.render(render("peer-b")); await tick(); await tick(); });
    assert.equal(readsB, 1);
    assert.equal(container.querySelector('input[name="queue-steeringMode"][value="one-at-a-time"]').checked, true);
    assert.equal(container.querySelector('input[name="queue-followUpMode"][value="all"]').checked, true);
  } finally {
    await React.act(async () => { root.unmount(); });
    dom.window.close();
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
