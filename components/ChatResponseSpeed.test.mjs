import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";
import { installEnglishTestLocale } from "./test-locale.mjs";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
await installEnglishTestLocale(jiti);
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { ChatResponseSpeedMenu } = await jiti.import("./ChatResponseSpeed.tsx");

function installDom(dom) {
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  return () => {
    for (const [key, descriptor] of Object.entries(previous)) descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key];
  };
}

function labels(container) {
  return [...container.querySelectorAll('[role="group"] button')].map((button) => button.textContent.trim());
}

test("Codex speed menu exposes standard and fast without a permission query", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://reader.test/" });
  const restore = installDom(dom);
  const oldFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = () => { requests += 1; throw new Error("speed permission query must not run"); };
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(React.createElement(I18nProvider, { initialLocale: "en" },
      React.createElement(ChatResponseSpeedMenu, {
        status: { mode: "standard", enabled: false, supported: true, ultrafastSupported: true, defaultMode: "standard" },
        model: { provider: "openai-codex", modelId: "gpt-6.2-sol" },
        sessionId: "session-1",
        remotePeer: "peer-1",
        onChange() {},
      }),
    )));
    assert.equal(requests, 0);
    assert.deepEqual(labels(container), ["Standard", "Fast"]);
    assert.equal(container.querySelector('[role="group"] button:nth-child(2)').disabled, false);
  } finally {
    await React.act(async () => root.unmount());
    globalThis.fetch = oldFetch;
    restore();
    dom.window.close();
  }
});

test("legacy Ultrafast state is represented by the direct Fast mode", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://reader.test/" });
  const restore = installDom(dom);
  const root = createRoot(dom.window.document.getElementById("root"));
  let selected;
  try {
    await React.act(async () => root.render(React.createElement(I18nProvider, { initialLocale: "en" },
      React.createElement(ChatResponseSpeedMenu, {
        status: { mode: "ultrafast", enabled: false, supported: true, ultrafastSupported: true },
        model: { provider: "CPA GPT", modelId: "gpt-6.2-sol" },
        onChange(mode) { selected = mode; },
      }),
    )));
    const buttons = [...dom.window.document.querySelectorAll('[role="group"] button')];
    assert.deepEqual(buttons.map((button) => button.textContent.trim()), ["Standard", "Fast"]);
    assert.equal(buttons[1].getAttribute("aria-pressed"), "true");
    await React.act(async () => buttons[0].click());
    assert.equal(selected, "standard");
  } finally {
    await React.act(async () => root.unmount());
    restore();
    dom.window.close();
  }
});
