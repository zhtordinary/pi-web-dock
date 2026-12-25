import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const cssSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const dialogSource = source.slice(source.indexOf("function ExtensionDialog"));

test("Reader exposes one standard extension dialog implementation", () => {
  assert.match(source, /<ExtensionDialog/);
  assert.doesNotMatch(source, /ExtensionCustomPanel|ExtensionCustomRequest|extensionCustomUi|method: "custom"/);
  assert.doesNotMatch(source, /WebCard|webCard|PluginUiCard|useWebCards|web-plugins/);
  assert.doesNotMatch(source, /extension-custom-/);
});

test("standard extension dialog stays local to the selected chat session", () => {
  assert.match(dialogSource, /position: "absolute"[\s\S]*?inset: 0/);
  assert.match(dialogSource, /zIndex: 90/);
  assert.doesNotMatch(dialogSource, /createPortal/);
  assert.match(dialogSource, /pointerEvents: "none"/);
  assert.match(dialogSource, /pointerEvents: "auto"/);
});

test("standard dialog keeps the adaptive scrollable body and Reader controls", () => {
  assert.match(dialogSource, /className="extension-dialog-surface"/);
  assert.match(dialogSource, /maxHeight: "min\(680px, 100%\)"/);
  assert.match(dialogSource, /className="extension-dialog-body"[\s\S]*?overflowY: "auto"/);
  assert.match(dialogSource, /chat\.extensionNavigation/);
  assert.match(dialogSource, /chat\.extensionMoveUp/);
  assert.match(dialogSource, /chat\.extensionMoveDown/);
  assert.match(dialogSource, /chat\.extensionConfirm/);
  assert.match(dialogSource, /chat\.cancel/);
  assert.equal((dialogSource.match(/>Esc<\/span>/g) ?? []).length, 1);
});

test("custom panel styles are removed while standard dialog styles remain", () => {
  assert.doesNotMatch(cssSource, /extension-custom-/);
  assert.match(cssSource, /\.extension-dialog-surface/);
  assert.match(cssSource, /\.extension-dialog-question/);
});

test("chat renders the extension header and forwards a custom footer", () => {
  assert.match(source, /<ExtensionHeader lines=\{extensionHeader\} \/>/);
  assert.match(source, /<ExtensionStatusBar statuses=\{extensionStatuses\} widgets=\{extensionWidgets\} footer=\{extensionFooter\}/);
  assert.match(source, /extensionFooter !== null/);
});

test("chat forwards the shell-owned subagent opener to the shared status shelf", () => {
  assert.match(source, /onOpenSubagentSession\?: \(sessionId: string\) => void/);
  assert.equal((source.match(/onOpenSession=\{onOpenSubagentSession\}/g) ?? []).length, 2);
});
