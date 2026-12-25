import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./ansi.ts");
}

test("strips ANSI escape sequences", async () => {
  const { stripAnsi } = await loadSubject();

  assert.equal(stripAnsi("\x1b[31mred\x1b[0m plain"), "red plain");
  assert.equal(stripAnsi("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"), "link");
  assert.equal(stripAnsi("\x1b]0;terminal title\x1b\\text"), "text");
  assert.equal(stripAnsi("answer\x1b_pi:c\x07"), "answer");
});

test("normalizes boxed custom panel lines while preserving ANSI codes", async () => {
  const { normalizeCustomPanelLines, stripAnsi } = await loadSubject();
  const lines = [
    "┌──────┐",
    "│ \x1b[32mOK\x1b[0m   │",
    "└──────┘",
  ];

  const normalized = normalizeCustomPanelLines(lines);

  assert.equal(normalized.length, 1);
  assert.equal(stripAnsi(normalized[0]), "OK");
  assert.match(normalized[0], /\x1b\[32m/);
});

test("keeps pi-tui cursor markers at normalized cursor position", async () => {
  const { normalizeCustomPanelLines, stripAnsi } = await loadSubject();

  const [line] = normalizeCustomPanelLines(["> value\x1b_pi:c\x07"]);
  assert.equal(stripAnsi(line), "> value");
  assert.match(line, /value\x1b_pi:c\x07$/);

  const [boxedLine] = normalizeCustomPanelLines(["│ value\x1b_pi:c\x07 │"]);
  assert.equal(stripAnsi(boxedLine), "value");
  assert.match(boxedLine, /value\x1b_pi:c\x07$/);
});

test("retains ANSI-painted blank rows at the panel edges", async () => {
  const { normalizeCustomPanelLines, isBlankAnsiLine, stripAnsi } = await loadSubject();
  assert.equal(isBlankAnsiLine("   "), true);
  assert.equal(isBlankAnsiLine("\x1b[44m   \x1b[0m"), false);
  const lines = normalizeCustomPanelLines(["\x1b[44m   \x1b[0m", "content", "\x1b[44m   \x1b[0m"]);
  assert.equal(lines.length, 3);
  assert.equal(stripAnsi(lines[0]).trim(), "");
  assert.equal(stripAnsi(lines[2]).trim(), "");
});

test("measures CJK and emoji in terminal cells and wraps only cell-sensitive markup", async () => {
  const { graphemeCells, terminalWidth, wrapTerminalCells } = await loadSubject();
  assert.equal(graphemeCells("界"), 2);
  assert.equal(terminalWidth("A界B"), 4);
  assert.match(wrapTerminalCells("A界✓"), /ansi-cell-2/);
  assert.match(wrapTerminalCells("A界✓"), /ansi-cell-1/);
  assert.match(wrapTerminalCells("<span>A界</span>"), /^<span>A<span class="ansi-cell-2">界<\/span><\/span>$/);
});
