import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createContext, Script } from "node:vm";
import ts from "typescript";
import { parseTerminalTheme, TERMINAL_THEME_DEFAULT, TERMINAL_THEME_STORAGE_KEY, TERMINAL_XTERM_THEMES } from "./terminal-theme.ts";

test("a missing or unknown stored terminal theme falls back to dark", () => {
  assert.equal(parseTerminalTheme("light"), "light");
  assert.equal(parseTerminalTheme("dark"), "dark");
  assert.equal(parseTerminalTheme(null), "dark");
  assert.equal(parseTerminalTheme("pine"), "dark");
});

test("an unsaved terminal theme survives remount and still follows a later storage event", () => {
  const source = readFileSync(new URL("../hooks/useTerminalTheme.ts", import.meta.url), "utf8");
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  let stored = "dark";
  let blocked = true;
  let listener;
  let unsubscribe;
  const window = {
    localStorage: {
      getItem: () => stored,
      setItem: (_key, value) => { if (blocked) throw new Error("blocked"); stored = value; },
    },
    addEventListener: (_type, fn) => { listener = fn; },
    removeEventListener: () => { listener = undefined; },
  };
  const react = { useSyncExternalStore: (subscribe, snapshot) => { unsubscribe ??= subscribe(() => {}); return snapshot(); } };
  const exports = {};
  const require = (id) => id === "react" ? react : { parseTerminalTheme, TERMINAL_THEME_DEFAULT, TERMINAL_THEME_STORAGE_KEY };
  new Script(`(function(exports, require) { ${output} })`).runInContext(createContext({ window }))(exports, require);
  assert.equal(exports.useTerminalTheme(), "dark");
  exports.setTerminalTheme("light");
  unsubscribe(); unsubscribe = undefined;
  assert.equal(exports.useTerminalTheme(), "light");
  blocked = false;
  stored = "dark";
  listener({ key: TERMINAL_THEME_STORAGE_KEY });
  assert.equal(exports.useTerminalTheme(), "dark");
  exports.setTerminalTheme("light");
  unsubscribe(); unsubscribe = undefined;
  assert.equal(exports.useTerminalTheme(), "light");
  assert.equal(stored, "light");
  unsubscribe();
});

test("Enter-to-send follows other tabs and retains an unsaved choice across remounts", () => {
  const source = readFileSync(new URL("../hooks/useEnterSendMode.ts", import.meta.url), "utf8");
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  let stored = "enter";
  let blocked = true;
  let listener;
  let unsubscribe;
  let notifications = 0;
  const window = {
    localStorage: {
      getItem: () => stored,
      setItem: (_key, value) => { if (blocked) throw new Error("blocked"); stored = value; },
    },
    addEventListener: (_type, fn) => { listener = fn; },
    removeEventListener: () => { listener = undefined; },
  };
  const react = { useSyncExternalStore: (subscribe, snapshot) => { unsubscribe ??= subscribe(() => { notifications += 1; }); return snapshot(); } };
  const exports = {};
  const require = (id) => id === "react" ? react : id === "./useIsMobile" ? { useIsMobile: () => false } : {};
  new Script(`(function(exports, require) { ${output} })`).runInContext(createContext({ window }))(exports, require);
  assert.equal(exports.effectiveEnterSendMode("unset", false), "enter");
  assert.equal(exports.effectiveEnterSendMode("unset", true), "ctrlEnter");
  assert.equal(exports.useEnterSendMode(), "enter");
  exports.setEnterSendMode("ctrlEnter");
  unsubscribe(); unsubscribe = undefined;
  assert.equal(exports.useEnterSendMode(), "ctrlEnter");
  listener({ key: "unrelated" });
  assert.equal(exports.useEnterSendMode(), "ctrlEnter");
  blocked = false;
  stored = "enter";
  listener({ key: exports.ENTER_SEND_MODE_STORAGE_KEY });
  assert.equal(exports.useEnterSendMode(), "enter");
  assert.equal(notifications, 2);
  exports.setEnterSendMode("ctrlEnter");
  unsubscribe(); unsubscribe = undefined;
  assert.equal(exports.useEnterSendMode(), "ctrlEnter");
  assert.equal(stored, "ctrlEnter");
  stored = "enter";
  listener({ key: null });
  assert.equal(exports.useEnterSendMode(), "enter");
  unsubscribe();
});

test("both terminal palettes define every ANSI color", () => {
  const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
  for (const theme of Object.values(TERMINAL_XTERM_THEMES)) {
    for (const name of names) {
      assert.match(theme[name], /^#[0-9a-f]{6}$/);
      assert.match(theme[`bright${name[0].toUpperCase()}${name.slice(1)}`], /^#[0-9a-f]{6}$/);
    }
  }
});
