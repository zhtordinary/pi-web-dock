import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";
import { fileURLToPath } from "node:url";
import { closeTerminal, createTerminalWriter, terminalEventPath, terminalRequest } from "../lib/terminal-client.ts";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true, alias: { "@": fileURLToPath(new URL("../", import.meta.url)) } });
const {
  computeTerminalTextEdit,
  resolveTouchTerminalKeyData,
  createTouchTerminalInput,
  attachTouchTerminalController,
} = await jiti.import("../lib/terminal-touch-paste.ts");
const { TerminalExtraKeys } = await jiti.import("./TerminalExtraKeys.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

test("terminal prefers patched local fonts for Powerlevel10k glyphs and waits for font metrics", async () => {
  const [source, css] = await Promise.all([
    readFile(new URL("./TerminalPanel.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);
  assert.match(source, /--terminal-font-mono/);
  assert.match(source, /await document\.fonts\?\.ready/);
  assert.match(css, /\.terminal-xterm-host \{[\s\S]*--terminal-font-mono: "MesloLGS NF"/);
  assert.match(css, /--terminal-font-mono:[\s\S]*"Symbols Nerd Font Mono"/);
});

test("touch terminals leave keyboard focus to a real tap", async () => {
  const source = await readFile(new URL("./TerminalPanel.tsx", import.meta.url), "utf8");
  assert.match(source, /function shouldAutofocusTerminal\(\) \{[\s\S]*?window\.matchMedia\("\(pointer: fine\)"\)\.matches/);
  assert.match(source, /function shouldUseTerminalScreenReaderMode\(\) \{[\s\S]*?window\.matchMedia\("\(pointer: fine\)"\)\.matches/);
  assert.match(source, /screenReaderMode: shouldUseTerminalScreenReaderMode\(\)/);
  assert.match(source, /if \(shouldAutofocusTerminal\(\) && container\.offsetWidth && container\.offsetHeight\) terminal\.focus\(\)/);
  assert.match(source, /if \(active && shouldAutofocusTerminal\(\)\) terminalRef\.current\?\.focus\(\)/);
  assert.doesNotMatch(source, /if \(container\.offsetWidth && container\.offsetHeight\) terminal\.focus\(\)/);
});

test("mobile terminal keeps Safari clipboard gesture, fallback paste bar, and native output selection paths", async () => {
  const [panel, keys, css] = await Promise.all([
    readFile(new URL("./TerminalPanel.tsx", import.meta.url), "utf8"),
    readFile(new URL("./TerminalExtraKeys.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);
  assert.match(panel, /attachTouchTerminalController\(/);
  assert.match(panel, /cursorBlink: shouldAutofocusTerminal\(\)/);
  assert.match(panel, /terminal-paste-bar/);
  assert.match(keys, /onClick=\{onPaste\}/);
  assert.doesNotMatch(keys, /onPointerDown=[\s\S]*?onPaste\(\)/);
  assert.match(css, /\.terminal-xterm \.xterm,[\s\S]*?user-select: text !important;[\s\S]*?-webkit-user-select: text !important;/);
  assert.match(css, /\.terminal-xterm \.xterm-rows \{ pointer-events: auto !important; \}/);
  assert.match(css, /\.terminal-xterm \.xterm-rows span \{ display: inline !important; \}/);
  assert.match(css, /\.terminal-xterm \.xterm-helper-textarea \{[\s\S]*?font-size: 16px !important;[\s\S]*?pointer-events: none !important;/);
  assert.match(css, /\.terminal-extra-keys\.has-paste \{[\s\S]*?grid-template-columns: repeat\(8, minmax\(0, 1fr\)\);/);
});

test("touch terminal input delivers iOS English, QuickType, autocorrect, Chinese IME, punctuation, emoji, and backspace", async () => {
  const sent = [];
  const pasted = [];
  let modifierResetCount = 0;
  let activeModifier = false;
  const textarea = { value: "", selectionStart: 0, selectionEnd: 0 };
  const input = createTouchTerminalInput({
    textarea,
    isEnabled: () => true,
    getApplicationCursorKeys: () => false,
    hasActiveModifier: () => activeModifier,
    onData: (data) => sent.push(data),
    onPasteText: (text) => pasted.push(text),
    onResetModifiers: () => { modifierResetCount++; },
  });

  // Uppercase first letter + lowercase + space + punctuation (iOS Shift auto-on + composed input).
  for (const [key, next] of [["L", "L"], ["s", "Ls"], [" ", "Ls "], ["-", "Ls -"], ["l", "Ls -l"], ["a", "Ls -la"]]) {
    const kd = input.handleKeyDown({ key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: key === "L" });
    assert.equal(kd.handled, false);
    textarea.value = next;
    textarea.selectionStart = textarea.selectionEnd = next.length;
    input.handleInput({ inputType: "insertText", data: key, isComposing: false });
  }
  assert.equal(sent.join(""), "Ls -la");

  // Enter clears textarea and submits CR once; trailing beforeinput/input in the same turn is ignored,
  // while a subsequent virtual insertLineBreak without keydown still submits CR after the turn settles.
  const enter = input.handleKeyDown({ key: "Enter", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false });
  assert.equal(enter.preventDefault, true);
  assert.equal(textarea.value, "");
  assert.equal(input.handleBeforeInput({ inputType: "insertLineBreak" }).preventDefault, true);
  input.handleInput({ inputType: "insertLineBreak" });
  assert.equal(sent.filter((item) => item === "\r").length, 1);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(input.handleBeforeInput({ inputType: "insertLineBreak" }).preventDefault, true);
  input.handleInput({ inputType: "insertLineBreak" });
  assert.equal(sent.filter((item) => item === "\r").length, 2);

  // QuickType suggestion completion ("comp" -> "complete") and autocorrect ("wrld" -> "world ").
  sent.length = 0;
  textarea.value = "comp";
  input.handleInput({ inputType: "insertText", data: "comp", isComposing: false });
  textarea.value = "complete";
  input.handleInput({ inputType: "insertReplacementText", data: "complete", isComposing: false });
  assert.deepEqual(sent, ["comp", "lete"]);
  input.reset();
  sent.length = 0;
  textarea.value = "wrld";
  input.handleInput({ inputType: "insertText", data: "wrld", isComposing: false });
  textarea.value = "world ";
  input.handleInput({ inputType: "insertReplacementText", data: "world ", isComposing: false });
  assert.deepEqual(sent, ["wrld", "\x7f\x7f\x7forld "]);

  // Chinese Pinyin composition (preedit ignored, committed text sent once in both event orders),
  // followed by Chinese punctuation without composition events.
  input.reset();
  sent.length = 0;
  input.handleCompositionStart();
  textarea.value = "ni";
  input.handleCompositionUpdate();
  input.handleInput({ inputType: "insertCompositionText", data: "ni", isComposing: true });
  assert.deepEqual(sent, []);
  textarea.value = "你";
  input.handleCompositionEnd({ data: "你" });
  input.handleInput({ inputType: "insertFromComposition", data: "你", isComposing: false });
  assert.deepEqual(sent, ["你"]);

  // Delayed input after compositionend (no preedit leak).
  input.handleCompositionStart();
  textarea.value = "你hao";
  input.handleCompositionUpdate();
  input.handleCompositionEnd({ data: "好" });
  assert.deepEqual(sent, ["你"]);
  textarea.value = "你好";
  input.handleInput({ inputType: "insertFromComposition", data: "你好", isComposing: false });
  textarea.value = "你好，";
  input.handleInput({ inputType: "insertText", data: "，", isComposing: false });
  assert.deepEqual(sent, ["你", "好", "，"]);

  // Emoji grapheme cluster and single-DEL deletion (never split VS16).
  input.reset();
  sent.length = 0;
  textarea.value = "❤️";
  input.handleInput({ inputType: "insertText", data: "❤️", isComposing: false });
  textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
  const nonEmptyBs = input.handleKeyDown({ key: "Backspace", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false });
  assert.equal(nonEmptyBs.preventDefault, false);
  textarea.value = "";
  textarea.selectionStart = textarea.selectionEnd = 0;
  input.handleInput({ inputType: "deleteContentBackward", isComposing: false });
  // Empty textarea Backspace via keydown and via keyCode=229 + beforeinput (no double DEL).
  const emptyBs = input.handleKeyDown({ key: "Backspace", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false });
  assert.equal(emptyBs.preventDefault, true);
  input.handleBeforeInput({ inputType: "deleteContentBackward" });
  input.handleKeyDown({ key: "Unidentified", keyCode: 229, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false });
  input.handleBeforeInput({ inputType: "deleteContentBackward" });
  assert.deepEqual(sent, ["❤️", "\x7f", "\x7f", "\x7f"]);

  // One-shot modifier consumes and clears textarea so subsequent Backspace works on empty line.
  sent.length = 0;
  activeModifier = true;
  textarea.value = "c";
  input.handleInput({ inputType: "insertText", data: "c", isComposing: false });
  activeModifier = false;
  assert.equal(textarea.value, "");
  assert.deepEqual(sent, ["c"]);

  // Native paste and insertFromPaste route through onPasteText once and clear modifiers.
  textarea.value = "stale";
  let defaultPrevented = false;
  assert.equal(input.handlePaste({ clipboardData: { getData: () => "echo hi" }, preventDefault: () => { defaultPrevented = true; } }), true);
  assert.equal(defaultPrevented, true);
  assert.equal(textarea.value, "");
  textarea.value = "pasted";
  input.handleInput({ inputType: "insertFromPaste", data: "pasted", isComposing: false });
  assert.deepEqual(pasted, ["echo hi", "pasted"]);
  assert.equal(modifierResetCount, 2);
  assert.deepEqual(computeTerminalTextEdit("abc", "a"), { deletes: 2, insert: "", data: "\x7f\x7f" });
  assert.equal(resolveTouchTerminalKeyData({ key: "ArrowUp", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }, { applicationCursorKeys: true, textareaEmpty: true })?.data, "\x1bOA");
  input.dispose();
});

test("touch controller protects native selection from xterm mousedown/writes and opens keyboard on clean tap", async () => {
  const dom = new JSDOM(`<!doctype html><html><body><div id="container"><div class="xterm"><div class="xterm-rows"><span>hello world</span></div><textarea class="xterm-helper-textarea"></textarea></div></div></body></html>`);
  const { document, Event } = dom.window;
  const container = document.getElementById("container");
  const xterm = container.querySelector(".xterm");
  const spanText = container.querySelector(".xterm-rows span").firstChild;
  const textarea = container.querySelector(".xterm-helper-textarea");

  let xtermMouseDownReached = 0;
  let xtermContextMenuReached = 0;
  xterm.addEventListener("mousedown", () => { xtermMouseDownReached++; });
  xterm.addEventListener("contextmenu", () => { xtermContextMenuReached++; });

  let focusCalls = 0;
  let blurCalls = 0;
  const origFocus = textarea.focus.bind(textarea);
  const origBlur = textarea.blur.bind(textarea);
  textarea.focus = (opts) => { focusCalls++; origFocus(opts); };
  textarea.blur = () => { blurCalls++; origBlur(); };

  const sent = [];
  const deferredStates = [];
  let keydownReachedXterm = 0;
  xterm.addEventListener("keydown", () => { keydownReachedXterm++; });
  xterm.addEventListener("input", () => { keydownReachedXterm++; });

  const controller = attachTouchTerminalController({
    container,
    textarea,
    isEnabled: () => true,
    getApplicationCursorKeys: () => false,
    onData: (data) => sent.push(data),
    onPasteText: () => {},
    onDeferOutputChange: (deferred) => deferredStates.push(deferred),
  });

  // Touch tap: mousedown/contextmenu never reach xterm SelectionService/rightClickHandler, click focuses textarea.
  const pd = Object.assign(new Event("pointerdown", { bubbles: true, cancelable: true }), { pointerType: "touch", clientX: 20, clientY: 20 });
  spanText.parentElement.dispatchEvent(pd);
  const md = new Event("mousedown", { bubbles: true, cancelable: true });
  spanText.parentElement.dispatchEvent(md);
  const cm = new Event("contextmenu", { bubbles: true, cancelable: true });
  spanText.parentElement.dispatchEvent(cm);
  assert.equal(xtermMouseDownReached, 0);
  assert.equal(xtermContextMenuReached, 0);
  assert.equal(md.defaultPrevented, false);
  assert.equal(cm.defaultPrevented, false);

  // Touch start/end tracks container-owned changedTouches identifiers even if another finger exists outside.
  spanText.parentElement.dispatchEvent(Object.assign(new Event("touchstart", { bubbles: true, cancelable: true }), { changedTouches: [{ identifier: 1 }], touches: [{ identifier: 1 }] }));
  assert.equal(controller.isSelectionDeferred(), true);
  spanText.parentElement.dispatchEvent(Object.assign(new Event("touchend", { bubbles: true, cancelable: true }), { changedTouches: [{ identifier: 1 }], touches: [{ identifier: 2 }] }));
  assert.equal(controller.isSelectionDeferred(), false);
  deferredStates.length = 0;

  spanText.parentElement.dispatchEvent(Object.assign(new Event("click", { bubbles: true, cancelable: true }), { clientX: 20, clientY: 20 }));
  assert.equal(document.activeElement, textarea);
  assert.equal(focusCalls, 1);

  // If iOS dismissed keyboard while activeElement stayed textarea, tapping again blurs+refocuses to reopen keyboard.
  delete document.documentElement.dataset.keyboardOpen;
  spanText.parentElement.dispatchEvent(pd);
  spanText.parentElement.dispatchEvent(Object.assign(new Event("click", { bubbles: true, cancelable: true }), { clientX: 21, clientY: 20 }));
  assert.equal(blurCalls, 1);
  assert.equal(focusCalls, 2);

  // Native selection inside terminal defers terminal writes and blocks click from stealing focus.
  const range = document.createRange();
  range.setStart(spanText, 0);
  range.setEnd(spanText, 5);
  const selection = document.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  assert.equal(controller.isSelectionDeferred(), true);

  spanText.parentElement.dispatchEvent(pd);
  spanText.parentElement.dispatchEvent(Object.assign(new Event("click", { bubbles: true, cancelable: true }), { clientX: 20, clientY: 20 }));
  assert.equal(focusCalls, 2, "tapping while selection is active must not steal focus");

  selection.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
  assert.equal(controller.isSelectionDeferred(), false);
  assert.deepEqual(deferredStates, [true, false]);

  // Input events on textarea stop before xterm's handlers and route through touch controller.
  textarea.value = "ls";
  textarea.dispatchEvent(new dom.window.InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: "s", isComposing: false }));
  assert.equal(keydownReachedXterm, 0);
  assert.deepEqual(sent, ["ls"]);

  controller.dispose();
  dom.window.close();
});

test("TerminalExtraKeys keeps PASTE in click activation while extra keys preserve focus on pointerdown", async (t) => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const restore = [];
  for (const [name, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  t.after(() => {
    dom.window.close();
    for (const [name, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  });

  const mount = dom.window.document.getElementById("root");
  const root = createRoot(mount);
  const events = [];
  await React.act(async () => {
    root.render(React.createElement(
      I18nProvider,
      { initialLocale: "en" },
      React.createElement(TerminalExtraKeys, {
        modifiers: { ctrl: false, alt: false },
        disabled: false,
        onKey: (key) => events.push(["key", key]),
        onToggleModifier: (mod) => events.push(["mod", mod]),
        onPaste: () => events.push(["paste"]),
      }),
    ));
  });

  const pasteBtn = mount.querySelector(".terminal-extra-keys-paste");
  const enterBtn = mount.querySelector('button[aria-label="Enter"]');
  assert.ok(pasteBtn && enterBtn);

  const pastePointerDown = new dom.window.Event("pointerdown", { bubbles: true, cancelable: true });
  pasteBtn.dispatchEvent(pastePointerDown);
  assert.equal(pastePointerDown.defaultPrevented, false);
  assert.deepEqual(events, []);

  pasteBtn.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
  assert.deepEqual(events, [["paste"]]);

  const enterPointerDown = new dom.window.Event("pointerdown", { bubbles: true, cancelable: true });
  enterBtn.dispatchEvent(enterPointerDown);
  assert.equal(enterPointerDown.defaultPrevented, true);
  enterBtn.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
  assert.deepEqual(events, [["paste"], ["key", "Enter"]]);

  await React.act(async () => { root.unmount(); });
});

test("terminal errors preserve server diagnostics and explain non-JSON responses", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch");
  for (const body of [null, "<html>Server error</html>", "null"]) {
    fetch.mock.mockImplementation(async () => new Response(body, { status: 500 }));
    await assert.rejects(terminalRequest("/api/terminal"), /HTTP 500.*pi-web server log/);
  }
  fetch.mock.mockImplementation(async () => Response.json({ error: "Native module missing; run npm rebuild node-pty" }, { status: 500 }));
  await assert.rejects(terminalRequest("/api/terminal"), /Native module missing; run npm rebuild node-pty/);
});

test("a delayed input request cannot be overtaken by typing or resize", async (t) => {
  const received = [];
  let finishFirst;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    received.push(JSON.parse(options.body));
    if (received.length === 1) await new Promise((resolve) => { finishFirst = resolve; });
    return Response.json({ success: true });
  });
  const writer = createTerminalWriter("id", assert.fail);
  writer.write("a");
  writer.resize(100, 30);
  writer.write("b\r");
  await setImmediate();
  assert.equal(received.length, 1);
  finishFirst();
  await setImmediate();
  assert.deepEqual(received, [
    { type: "input", data: "a" },
    { type: "resize", cols: 100, rows: 30 },
    { type: "input", data: "b\r" },
  ]);
  await writer.stop();
});

test("large Unicode pastes preserve characters while bounding input requests", async (t) => {
  const chunks = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    chunks.push(JSON.parse(options.body).data);
    return Response.json({ success: true });
  });
  const writer = createTerminalWriter("id", assert.fail);
  const text = "a".repeat(32767) + "\u{1f600}".repeat(40000);
  writer.write(text);
  await setImmediate();
  assert.equal(chunks.join(""), text);
  assert.ok(chunks.every((chunk) => chunk.length <= 65536 && chunk.isWellFormed()));
  await writer.stop();
});

test("typing during a slow request is batched into the next ordered write", async (t) => {
  const received = [];
  let release;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    received.push(JSON.parse(options.body).data);
    if (received.length === 1) await new Promise((resolve) => { release = resolve; });
    return Response.json({ success: true });
  });
  const writer = createTerminalWriter("id", assert.fail);
  writer.write("first");
  await setImmediate();
  for (const character of "a long command\r") writer.write(character);
  assert.deepEqual(received, ["first"]);
  release();
  await setImmediate();
  assert.deepEqual(received, ["first", "a long command\r"]);
  await writer.stop();
});

test("failed or stopped delivery discards queued input without retrying commands", async (t) => {
  const errors = [];
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ error: "gone" }, { status: 404 }));
  const writer = createTerminalWriter("id", (error) => errors.push(error.message));
  writer.write("first");
  writer.write("second");
  await setImmediate();
  assert.deepEqual(errors, ["gone"]);
  assert.equal(fetch.mock.callCount(), 1);
  await writer.stop();
  writer.write("third");
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 1);
});


test("peer terminal URLs keep the same peer on events and commands", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    return Response.json({ success: true });
  });
  const writer = createTerminalWriter("a".repeat(32), assert.fail, "peer-a");
  writer.write("pwd\r");
  await setImmediate();
  await writer.stop();
  assert.equal(calls[0].url, `/api/remote/terminal/${"a".repeat(32)}?peer=peer-a`);
  assert.equal(terminalEventPath("a".repeat(32), "peer-a", 12), `/api/remote/terminal/${"a".repeat(32)}/events?after=12&peer=peer-a`);
});

test("stopping a terminal aborts in-flight input and does not report expected disposal as a failure", async (t) => {
  const errors = [];
  let signal;
  t.mock.method(globalThis, "fetch", async (_url, options) => new Promise((_resolve, reject) => {
    signal = options.signal;
    options.signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
  }));
  const writer = createTerminalWriter("id", (error) => errors.push(error));
  writer.write("one");
  await setImmediate();
  await writer.stop();
  assert.equal(signal.aborted, true);
  assert.deepEqual(errors, []);
});

test("failed creation and an already absent terminal can still close", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Terminal not found" }, { status: 404 }));
  await closeTerminal("id", Promise.reject(new Error("Fetch is aborted")), null);
});

test("closing propagates a cleanup failure instead of declaring the shell stopped", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "offline" }, { status: 503 }));
  await assert.rejects(closeTerminal("id", Promise.resolve(), null), /offline/);
});
