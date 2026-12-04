import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, jsx: { runtime: "automatic" } });
const { argumentCompletionTarget, useArgumentCompletions } = await jiti.import("./useArgumentCompletions.ts");
const { ArgumentCompletionOption } = await jiti.import("../components/chat-input-argument-completions.tsx");
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test("argument completion uses pi's ASCII separator and preserves text after the caret", () => {
  assert.deepEqual(argumentCompletionTarget("/deploy staging --dry-run", 21), { name: "deploy", prefix: "staging --dry", start: 8, end: 21 });
  assert.equal(argumentCompletionTarget("/deploy", 7), null);
  assert.deepEqual(argumentCompletionTarget("  /déploy  a", 12), { name: "déploy", prefix: " a", start: 10, end: 12 });
});

test("completion option activates from a standard click without moving focus on mouse down", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  const saved = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, Event: dom.window.Event, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container); let activated = 0;
  try {
    await React.act(async () => { root.render(React.createElement(ArgumentCompletionOption, { item: { value: "staging", label: "Staging" }, active: true, onActivate: () => { activated += 1; }, onHover() {} })); });
    const button = container.querySelector("button");
    const down = new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await React.act(async () => { button.dispatchEvent(down); button.click(); });
    assert.equal(down.defaultPrevented, true); assert.equal(activated, 1);
    assert.equal(button.getAttribute("aria-selected"), "true");
  } finally {
    await React.act(async () => { root.unmount(); }); dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("stale device responses and Escape are discarded; accepting keeps the suffix", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  const saved = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, Event: dom.window.Event, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  let current; let activeOwner = "peer-a/session"; const requests = [];
  const commands = [{ name: "deploy", source: "extension" }];
  const request = (name, prefix, signal) => new Promise((resolve, reject) => requests.push({ name, prefix, signal, resolve, reject }));
  function Harness({ owner }) {
    const [value, setValue] = React.useState("/deploy sta rest");
    const textarea = React.useRef(null);
    const composing = React.useRef(false);
    const isOwnerCurrent = React.useCallback(() => owner === activeOwner, [owner]);
    current = useArgumentCompletions({ value, owner, enabled: true, composing, textarea, commands, request, isOwnerCurrent, onApply: setValue });
    return React.createElement("textarea", { ref: textarea, value, onChange: event => { setValue(event.target.value); current.invalidate(true); } });
  }
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await React.act(async () => { root.render(React.createElement(Harness, { owner: "peer-a/session" })); await wait(0); });
    const textarea = container.querySelector("textarea");
    await React.act(async () => { textarea.setSelectionRange(11, 11); current.invalidate(); });
    await React.act(async () => { await wait(130); });
    assert.equal(requests.at(-1).prefix, "sta");
    const old = requests.at(-1);
    activeOwner = "peer-b/session";
    await React.act(async () => { root.render(React.createElement(Harness, { owner: "peer-b/session" })); });
    await React.act(async () => { await wait(130); });
    assert.equal(old.signal.aborted, true);
    await React.act(async () => { old.resolve([{ value: "wrong", label: "wrong" }]); await wait(0); });
    assert.equal(current.visible, false, "a reply from the old peer is never offered");
    const active = requests.at(-1);
    await React.act(async () => { active.resolve([{ value: "staging", label: "Staging" }]); await wait(0); });
    assert.equal(current.visible, true);
    activeOwner = "peer-b/session/branch-2";
    await React.act(async () => { current.apply(current.items[0]); });
    assert.equal(textarea.value, "/deploy sta rest", "an old branch cannot accept a result even before React rerenders");
    await React.act(async () => { root.render(React.createElement(Harness, { owner: activeOwner })); });
    await React.act(async () => { await wait(130); });
    await React.act(async () => { requests.at(-1).resolve([{ value: "staging", label: "Staging" }]); await wait(0); });
    await React.act(async () => { current.apply(current.items[0]); await wait(0); });
    assert.equal(textarea.value, "/deploy staging rest");
    assert.equal(current.visible, false);
    await React.act(async () => { await wait(130); });
    assert.equal(requests.length, 3, "accepting a completion does not reopen it without an edit");
    await React.act(async () => { textarea.setSelectionRange(10, 10); current.invalidate(); });
    await React.act(async () => { await wait(130); });
    assert.equal(current.ownsEscape(), true);
    const pending = requests.at(-1);
    await React.act(async () => { current.dismiss(); pending.resolve([{ value: "late", label: "late" }]); await wait(0); });
    assert.equal(pending.signal.aborted, true); assert.equal(current.visible, false); assert.equal(current.error, false);
    await React.act(async () => { current.invalidate(true); });
    await React.act(async () => { await wait(130); });
    await React.act(async () => { requests.at(-1).reject(new Error("fixture")); await wait(0); });
    assert.equal(current.error, true, "a real completer error is visible");
    await React.act(async () => { current.invalidate(true); });
    assert.equal(current.error, false);
  } finally {
    await React.act(async () => { root.unmount(); });
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
