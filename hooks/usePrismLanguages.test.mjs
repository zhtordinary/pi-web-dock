import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import * as React from "react";
import { createRoot } from "react-dom/client";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("./usePrismLanguages.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

function fixture() {
  let ready = false, attempts = 0, nextTimer = 0;
  const listeners = new Set(), timers = new Map();
  const deps = {
    prismLanguagesLoaded: () => ready,
    subscribePrismLanguages: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    loadPrismLanguages: () => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error("fixture chunk failure"));
      ready = true;
      for (const listener of listeners) listener();
      return Promise.resolve();
    },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", "setTimeout", "clearTimeout", compiled)(
    name => name === "react" ? React : deps, mod, mod.exports,
    fn => { const id = ++nextTimer; timers.set(id, fn); return id; }, id => timers.delete(id),
  );
  return { hook: mod.exports.usePrismLanguages, timers, listeners, attempts: () => attempts };
}

async function mount(run) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  const originals = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container);
  try { await run(root, container); }
  finally {
    await React.act(async () => { root.unmount(); });
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
}

test("a mounted code block recovers after one failed chunk and clears its retry", async () => {
  const f = fixture();
  await mount(async (root, container) => {
    function Probe() { return React.createElement("span", null, String(f.hook())); }
    await React.act(async () => { root.render(React.createElement(Probe)); });
    assert.equal(container.textContent, "false");
    assert.equal(f.attempts(), 1); assert.equal(f.timers.size, 1);
    const retry = f.timers.values().next().value;
    await React.act(async () => { retry(); await Promise.resolve(); });
    assert.equal(f.attempts(), 2); assert.equal(container.textContent, "true");
    assert.equal(f.timers.size, 0, "successful load cancels the pending retry");
  });
  assert.equal(f.listeners.size, 0);
});

test("a later successful load notifies existing consumers and ignores unmounted ones", async () => {
  const f = fixture();
  await mount(async (root, container) => {
    function Probe({ name }) { return React.createElement("span", { "data-name": name }, String(f.hook())); }
    const view = extra => React.createElement(React.Fragment, null, React.createElement(Probe, { key: "first", name: "first" }),
      extra ? React.createElement(Probe, { key: "second", name: "second" }) : null);
    await React.act(async () => { root.render(view(false)); });
    assert.equal(container.querySelector('[data-name="first"]').textContent, "false");
    await React.act(async () => { root.render(view(true)); });
    assert.equal(f.attempts(), 2);
    assert.deepEqual([...container.querySelectorAll("span")].map(node => node.textContent), ["true", "true"]);
    assert.equal(f.timers.size, 0);
    await React.act(async () => { root.render(React.createElement(Probe, { key: "second", name: "second" })); });
    assert.equal(f.listeners.size, 1);
  });
  assert.equal(f.listeners.size, 0);
});

test("unmount cancels a failed load's retry and subscription", async () => {
  const f = fixture();
  await mount(async root => {
    function Probe() { f.hook(); return null; }
    await React.act(async () => { root.render(React.createElement(Probe)); });
    assert.equal(f.timers.size, 1);
  });
  assert.equal(f.timers.size, 0); assert.equal(f.listeners.size, 0); assert.equal(f.attempts(), 1);
});
