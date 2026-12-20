import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { createRoot } from "react-dom/client";
import dynamic from "next/dist/shared/lib/app-dynamic.js";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { fsCache: false, jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { LazyPanelErrorBoundary } = await jiti.import("./LazyPanelErrorBoundary.tsx");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const h = React.createElement;

function installDom() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  const previous = new Map();
  for (const [name, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return () => {
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}

async function fixture(kind, loader) {
  const restore = installDom();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let attempts = 0;
  const createPanel = () => dynamic(() => loader(++attempts), { ssr: false, loading: () => null });
  function App() {
    const [open, setOpen] = React.useState(false);
    const [Panel, setPanel] = React.useState(createPanel);
    return h(React.Fragment, null,
      h("div", { id: "shell" }, h("button", { onClick: () => setOpen(true) }, "Open")),
      open && h(LazyPanelErrorBoundary, {
        modalKind: kind,
        onClose: () => { setOpen(false); setPanel(() => createPanel()); },
        onRetry: () => setPanel(() => createPanel()),
      }, h(Panel, { onClose: () => setOpen(false) })),
    );
  }
  await React.act(async () => { root.render(h(App)); await tick(); });
  return {
    container,
    get attempts() { return attempts; },
    async open() {
      const button = container.querySelector("#shell button");
      button.focus();
      await React.act(async () => { button.click(); await tick(); });
    },
    async dispose() {
      await React.act(async () => { root.unmount(); });
      container.remove();
      restore();
    },
  };
}

for (const kind of ["config", "file-viewer"]) {
  test(`${kind} modal loading leaves the page layout untouched`, async () => {
    let resolveLoad;
    const pending = new Promise((resolve) => { resolveLoad = resolve; });
    const app = await fixture(kind, () => pending);
    try {
      await app.open();
      assert.equal(app.attempts, 1);
      assert.equal(app.container.querySelector("#shell").nextElementSibling, null);
      assert.equal(app.container.querySelector('[role="status"]'), null);
      await React.act(async () => {
        resolveLoad({ default: ({ onClose }) => h("button", { onClick: onClose }, "Loaded") });
        await tick();
      });
      assert.match(app.container.textContent, /Loaded/);
      await React.act(async () => { [...app.container.querySelectorAll("button")].find((button) => button.textContent === "Loaded").click(); });
      assert.equal(app.container.querySelector("#shell").nextElementSibling, null);
      await app.open();
      assert.match(app.container.textContent, /Loaded/);
      assert.equal(app.attempts, 1, "reopening a successfully loaded modal reuses its component");
    } finally {
      await app.dispose();
    }
  });

  test(`${kind} modal errors stay over the page and retry a failed import`, async () => {
    const originalError = console.error;
    console.error = () => {};
    const app = await fixture(kind, (attempt) => attempt === 1
      ? Promise.reject(new Error("fixture chunk failed"))
      : Promise.resolve({ default: () => h("div", { id: "loaded" }, "Loaded") }));
    try {
      await app.open();
      await React.act(async () => { await tick(); await tick(); });
      const dialog = app.container.querySelector('[role="dialog"][aria-label="Panel unavailable"]');
      assert.ok(dialog);
      assert.equal(dialog.getAttribute("aria-modal"), "true");
      assert.equal(dialog.parentElement.style.position, "fixed");
      assert.equal(document.activeElement, dialog);
      assert.match(dialog.querySelector('[role="alert"]').textContent, /Panel unavailable/);
      const retry = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Retry");
      await React.act(async () => { retry.click(); await tick(); await tick(); });
      assert.equal(app.attempts, 2, "Retry must create a new lazy component and invoke the loader again");
      assert.ok(app.container.querySelector("#loaded"));
      assert.equal(app.container.querySelector('[role="dialog"]'), null);
    } finally {
      await app.dispose();
      console.error = originalError;
    }
  });

  test(`${kind} modal errors can be closed by button and Escape`, async () => {
    const originalError = console.error;
    console.error = () => {};
    const app = await fixture(kind, () => Promise.reject(new Error("fixture chunk failed")));
    try {
      await app.open();
      await React.act(async () => { await tick(); await tick(); });
      let dialog = app.container.querySelector('[role="dialog"]');
      const close = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Close");
      await React.act(async () => { close.click(); });
      assert.equal(app.container.querySelector('[role="dialog"]'), null);
      assert.equal(document.activeElement, app.container.querySelector("#shell button"));
      await app.open();
      await React.act(async () => { await tick(); });
      assert.equal(app.attempts, 2, "reopening after a failed load starts a fresh import");
      dialog = app.container.querySelector('[role="dialog"]');
      assert.ok(dialog);
      const escape = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await React.act(async () => { dialog.dispatchEvent(escape); });
      assert.equal(escape.defaultPrevented, true);
      assert.equal(app.container.querySelector('[role="dialog"]'), null);
      assert.equal(document.activeElement, app.container.querySelector("#shell button"));
    } finally {
      await app.dispose();
      console.error = originalError;
    }
  });
}

test("non-modal panel errors remain in their own panel", async () => {
  const restore = installDom();
  const originalError = console.error;
  console.error = () => {};
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let failed = true;
  function Panel() {
    if (failed) throw new Error("fixture panel failed");
    return h("span", null, "Panel recovered");
  }
  try {
    await React.act(async () => { root.render(h(LazyPanelErrorBoundary, null, h(Panel))); await tick(); });
    const alert = container.querySelector('[role="alert"]');
    assert.ok(alert);
    assert.notEqual(alert.style.position, "fixed");
    assert.equal(container.querySelector('[role="dialog"]'), null);
    failed = false;
    await React.act(async () => { alert.querySelector("button").click(); });
    assert.match(container.textContent, /Panel recovered/);
  } finally {
    await React.act(async () => { root.unmount(); });
    container.remove();
    restore();
    console.error = originalError;
  }
});
