import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

const source = await readFile(new URL("./useResizablePanel.ts", import.meta.url), "utf8");

test("vertical panels use vertical pointer movement, cursor, keys, and separator orientation", () => {
  assert.match(source, /axis === "vertical" \? event\.clientY : event\.clientX/);
  assert.match(source, /axis === "vertical" \? "row-resize" : "col-resize"/);
  assert.match(source, /axis === "vertical" \? "ArrowDown" : "ArrowRight"/);
  assert.match(source, /axis === "vertical" \? "ArrowUp" : "ArrowLeft"/);
  assert.match(source, /axis === "vertical" \? "horizontal" as const : "vertical" as const/);
});

test("resized values continue to persist and reset through the shared panel contract", () => {
  assert.match(source, /writeStoredWidth\("sessionStorage", storageKey, preferredRef\.current\)/);
  assert.match(source, /writeStoredWidth\("localStorage", storageKey, preferredRef\.current\)/);
  assert.match(source, /onDoubleClick: resetWidth/);
  assert.match(source, /event\.key === "Enter"/);
  assert.match(source, /window\.addEventListener\("resize", onResize\)/);
});

const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useResizablePanel } = await jiti.import("./useResizablePanel.ts");

function emitter(extra = {}) {
  const listeners = new Map();
  return {
    ...extra,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    emit(type, event = {}) { for (const fn of [...(listeners.get(type) ?? [])]) fn(event); },
  };
}

const KEY = "test-panel-width";
const local = new Map();
const session = new Map();
globalThis.window = emitter({
  localStorage: {
    getItem: (key) => local.get(key) ?? null,
    setItem: (key, value) => local.set(key, value),
  },
  sessionStorage: {
    getItem: (key) => session.get(key) ?? null,
    setItem: (key, value) => session.set(key, value),
  },
});
globalThis.document = emitter({ body: { style: { cursor: "", userSelect: "" } } });
let mounted = null;

function mount({ room = 800, persistClamp = true } = {}) {
  mounted?.unmount();
  const space = { room };
  const widthRef = { current: 0 };
  const view = renderHook(() => useResizablePanel({
    ariaLabel: "Resize",
    cssVariable: "--test-width",
    defaultWidth: 240,
    getMaxWidth: () => space.room,
    growthDirection: "right",
    maxWidth: 800,
    minWidth: 120,
    persistClamp,
    storageKey: KEY,
    widthRef,
  }));
  mounted = view;
  return {
    view,
    resize(nextRoom) {
      space.room = nextRoom;
      window.emit("resize");
      view.flush();
    },
    key(name, shiftKey = false) {
      view.result.separatorProps.onKeyDown({ key: name, shiftKey, preventDefault() {} });
      view.flush();
    },
    shown: () => view.result.width,
  };
}

test("restores the current tab before the shared default and keeps clamp out of localStorage", () => {
  local.clear();
  session.clear();
  local.set(KEY, "400");
  const panel = mount({ room: 300 });
  assert.equal(panel.shown(), 300);
  assert.equal(local.get(KEY), "400");
  assert.equal(session.get(KEY), "300");

  mounted.unmount();
  session.clear();
  const freshTab = mount({ room: 600 });
  assert.equal(freshTab.shown(), 400, "a new tab inherits the explicit browser default");
});

test("a window clamp does not overwrite the browser default when clamp persistence is disabled", () => {
  local.clear();
  session.clear();
  local.set(KEY, "400");
  const panel = mount({ room: 300, persistClamp: false });
  assert.equal(panel.shown(), 300);
  panel.resize(600);
  assert.equal(panel.shown(), 400);
  assert.equal(local.get(KEY), "400");
  panel.key("ArrowRight");
  assert.equal(local.get(KEY), "412");
});

test("explicit reset updates both the current tab and the browser default", () => {
  local.clear();
  session.clear();
  const panel = mount({ room: 600 });
  panel.key("ArrowRight");
  assert.equal(local.get(KEY), "252");
  panel.key("Enter");
  assert.equal(panel.shown(), 240);
  assert.equal(local.get(KEY), "240");
  assert.equal(session.get(KEY), "240");
});
