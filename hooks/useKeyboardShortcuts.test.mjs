import assert from "node:assert/strict";
import test from "node:test";
import { isNewSessionShortcut } from "./useKeyboardShortcuts.ts";


test("new session shortcut handles macOS dead keys without swallowing IME or AltGr", () => {
  const key = { key: "n", code: "KeyN", ctrlKey: true, altKey: true };
  assert.equal(isNewSessionShortcut(key), true);
  assert.equal(isNewSessionShortcut({ ...key, key: "N", code: "KeyL" }), true);
  assert.equal(isNewSessionShortcut({ ...key, key: "Dead" }), true);
  for (const change of [{ key: "Dead", code: "KeyM" }, { key: "ń" }, { key: "}" }, { isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }, { ctrlKey: false }, { altKey: false }]) {
    assert.equal(isNewSessionShortcut({ ...key, ...change }), false);
  }
});
