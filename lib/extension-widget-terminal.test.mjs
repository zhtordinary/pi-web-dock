import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./extension-widget-terminal.ts");
}

test("headless extension widgets expose stable terminal dimensions", async () => {
  const { createHeadlessExtensionWidgetTui, DEFAULT_EXTENSION_WIDGET_COLUMNS, DEFAULT_EXTENSION_WIDGET_ROWS } = await loadSubject();
  const tui = createHeadlessExtensionWidgetTui(() => {});

  assert.deepEqual(tui.terminal, {
    columns: DEFAULT_EXTENSION_WIDGET_COLUMNS,
    rows: DEFAULT_EXTENSION_WIDGET_ROWS,
    kittyProtocolActive: false,
  });
  assert.equal(Object.isFrozen(tui), true);
  assert.equal(Object.isFrozen(tui.terminal), true);
});

test("headless extension widgets support render requests", async () => {
  const { createHeadlessExtensionWidgetTui } = await loadSubject();
  let renders = 0;
  const tui = createHeadlessExtensionWidgetTui(() => { renders += 1; }, 80, 24);
  const widget = {
    render: (width) => [`${width}:${tui.terminal.columns}x${tui.terminal.rows}`],
  };

  assert.deepEqual(widget.render(80), ["80:80x24"]);
  tui.requestRender();
  assert.equal(renders, 1);
});
