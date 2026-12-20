import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import * as React from "react";
import { createRoot } from "react-dom/client";
import test from "node:test";
import ts from "typescript";

const source = await (await import("node:fs/promises")).readFile(new URL("./usePrismLanguages.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

function fixture({ failFirst = false } = {}) {
  let ready = false;
  let attempts = 0;
  const deps = {
    prismLanguageReady: () => ready,
    loadPrismLanguage: async () => {
      attempts += 1;
      if (failFirst && attempts === 1) throw new Error("fixture chunk failure");
      ready = true;
    },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)(
    name => name === "react" ? React : deps,
    mod,
    mod.exports,
  );
  return { hook: mod.exports.usePrismLanguage, attempts: () => attempts };
}

async function mount(run) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  const originals = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await run(root, container);
  } finally {
    await React.act(async () => { root.unmount(); });
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test("a mounted code block loads its language and rerenders after the chunk resolves", async () => {
  const f = fixture();
  await mount(async (root, container) => {
    function Probe() { return React.createElement("span", null, String(f.hook("javascript"))); }
    await React.act(async () => { root.render(React.createElement(Probe)); });
    await React.act(async () => { await tick(); });
    assert.equal(container.textContent, "true");
    assert.equal(f.attempts(), 1);
  });
});

test("a failed language chunk stays readable and a later mount retries", async () => {
  const f = fixture({ failFirst: true });
  await mount(async (root, container) => {
    function Probe() { return React.createElement("span", null, String(f.hook("javascript"))); }
    await React.act(async () => { root.render(React.createElement(Probe)); });
    await React.act(async () => { await tick(); });
    assert.equal(container.textContent, "false");
    assert.equal(f.attempts(), 1);
    await React.act(async () => { root.render(React.createElement(Probe, { key: "retry" })); await tick(); });
    assert.equal(container.textContent, "true");
    assert.equal(f.attempts(), 2);
  });
});
