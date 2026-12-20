import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import * as React from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { createJiti } from "jiti";
import test from "node:test";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { CodeBlock } = await jiti.import("./MermaidBlock.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { loadPrismLanguage, prismLanguageReady } = await jiti.import("@/lib/prism-languages");

test("preloaded client languages hydrate server markup without a mismatch", async () => {
  const code = "const hydration = 42;";
  const element = React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(CodeBlock, { code, lang: "javascript" }));
  assert.equal(prismLanguageReady("javascript"), false);
  const html = renderToString(element);
  await loadPrismLanguage("javascript");
  assert.equal(prismLanguageReady("javascript"), true);
  const dom = new JSDOM(`<!doctype html><html><body><div id="root">${html}</div></body></html>`, { url: "http://reader.test/" });
  const originals = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    navigator: dom.window.navigator, localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  const container = document.getElementById("root"), errors = [];
  let root;
  try {
    await React.act(async () => { root = hydrateRoot(container, element, { onRecoverableError: error => errors.push(error) }); });
    for (let elapsed = 0; !container.querySelector("pre code .token") && elapsed < 5_000; elapsed += 25) {
      await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
    }
    assert.deepEqual(errors, []);
    assert.ok(container.querySelector("pre code .token"), "hydrated content is eventually highlighted");
    assert.ok(container.querySelector("pre code")?.textContent.includes(code));
  } finally {
    if (root) await React.act(async () => { root.unmount(); });
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
});

test("code remains readable while languages load and is eventually highlighted", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  const originals = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    navigator: dom.window.navigator, localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container);
  const code = Array.from({ length: 160 }, () => "const value = 42;").join("\n");
  const render = (isStreaming, value = code) => React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(CodeBlock, { code: value, lang: "javascript", isStreaming }));
  try {
    await React.act(async () => { root.render(render(true)); });
    const streamed = container.querySelector("pre code");
    assert.equal(streamed?.textContent, code, "streaming chunks preserve every newline");
    assert.equal(container.querySelector("pre code .token"), null, "streaming code stays plain");
    const firstChunk = streamed?.firstElementChild;
    await React.act(async () => { root.render(render(true, `${code}\nnext 🪶`)); });
    assert.strictEqual(streamed?.firstElementChild, firstChunk, "completed chunks remain stable on append");
    assert.equal(streamed?.textContent, `${code}\nnext 🪶`);
    await React.act(async () => { root.render(render(false)); });
    for (let elapsed = 0; !container.querySelector("pre code .token") && elapsed < 5_000; elapsed += 25) {
      await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
    }
    assert.ok(container.querySelector("pre code .token"), "finished code eventually receives syntax tokens");
    assert.equal(container.querySelector("pre code")?.textContent, code, "line numbers must not enter copied text");
    const lines = [...container.querySelectorAll(".markdown-code-line")];
    assert.equal(lines.length, 160);
    assert.ok(lines.every(line => line.querySelector(".markdown-code-line-text")?.style.display !== "flex"), "tokens inside each line must not become flex items");
    assert.deepEqual(lines.map(line => line.querySelector(".markdown-code-line-number")?.getAttribute("data-line-number")),
      Array.from({ length: 160 }, (_, index) => String(index + 1)));
    for (const sample of ["", "\n", "\nfirst\n", "/* comment\ncontinues */\nconst x = 1;"]) {
      await React.act(async () => { root.render(render(false, sample)); });
      assert.equal(container.querySelector("pre code")?.textContent, sample, "empty lines, trailing newlines and multiline tokens are preserved");
    }
  } finally {
    await React.act(async () => { root.unmount(); });
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
