import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import ts from "typescript";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const cssSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");

test("PDF preview offers a user-initiated top-level link without changing the iframe", () => {
  const document = source.slice(source.indexOf("function DocumentViewer("), source.indexOf("export function FileViewer("));
  assert.match(document, /getFileApiUrl\(filePath, "read", sourceSessionId, bust \? \{ v: bust \} : undefined, remotePeer\)/);
  assert.match(document, /#page=\$\{initialPage\}/);
  assert.match(document, /isPdf && \([\s\S]*?<a href=\{previewUrl\} target="_blank" rel="noopener noreferrer"/);
  assert.match(document, /files\.openPdfInNewTab/);
  assert.match(document, /<iframe[\s\S]*?src=\{previewUrl\}/);
});

test("HTML picker retries its hello after the parent listener is installed", () => {
  assert.match(source, /const sendHtmlPickerHello = useCallback\(\(\) =>/);
  assert.match(source, /window\.addEventListener\("message", handleMessage\);[\s\S]*?sendHtmlPickerHello\(\);/);
  assert.match(source, /onLoad=\{sendHtmlPickerHello\}/);
});

test("every open-file viewer exposes a manual refresh control", () => {
  assert.match(source, /function RefreshButton\(/);
  assert.equal((source.match(/<RefreshButton onClick=\{onRefresh\}/g) ?? []).length, 6);
  assert.match(source, /const \[refreshRevision, setRefreshRevision\] = useState\(0\)/);
  assert.match(source, /refreshRevision=\{refreshRevision\} onRefresh=\{requestRefresh\}/);
  assert.match(source, /<RefreshButton onClick=\{onRefresh\} disabled=\{isEditing\} \/>/);
  assert.match(source, /\[filePath, fetchContent, refreshRevision, requestedInitialDisplayMode, sourceSessionId\]/);
});

test("large source previews bypass the per-line syntax highlighter", () => {
  assert.match(source, /const SOURCE_HIGHLIGHT_MAX_LINES = 1_000;/);
  assert.match(source, /const useLightweightSource = lineCount > SOURCE_HIGHLIGHT_MAX_LINES/);

  // Both source trees are memoized so unrelated re-renders (panel open/close,
  // selection changes) reuse them instead of rebuilding every line element.
  assert.match(source, /const highlightedSource = useMemo\(/);

  const lightweightStart = source.indexOf("const lightweightSourceLines = useMemo(");
  const lightweightEnd = source.indexOf("[sourceLines, useLightweightSource, wrapLines]", lightweightStart);
  assert.notEqual(lightweightStart, -1);
  assert.notEqual(lightweightEnd, -1);

  const lightweightSource = source.slice(lightweightStart, lightweightEnd);
  assert.match(lightweightSource, /useLightweightSource \? sourceLines\.map\(\(line, lineIndex\) =>/);
  assert.match(lightweightSource, /className="file-source-line"/);
  assert.match(lightweightSource, /className="file-source-line-content"/);
  assert.match(lightweightSource, /style=\{FILE_LINE_NUMBER_STYLE\}/);

  // The lightweight branch still wins over the syntax highlighter in the JSX.
  const branchStart = source.indexOf(") : useLightweightSource ? (");
  assert.notEqual(branchStart, -1);
  assert.match(source.slice(branchStart), /className="file-source-view is-lightweight"/);
  assert.notEqual(source.indexOf("highlightedSource", branchStart), -1);
});

test("source line numbers are an unselectable gutter separate from source text", () => {
  const rendererStart = source.indexOf("function SourceCodeRenderer(");
  const rendererEnd = source.indexOf("interface SourceMinimapProps", rendererStart);
  const renderer = source.slice(rendererStart, rendererEnd);

  assert.match(renderer, /className="file-source-line-number"/);
  assert.match(renderer, /aria-hidden="true"/);
  assert.match(renderer, /const contentNodes = hasLineNumber \? children\.slice\(1\) : children/);
  assert.doesNotMatch(renderer, /renderSyntaxNode\(\{[\s\S]*lineNumberNode/);
  assert.match(cssSource, /\.file-source-line-number,[\s\S]*?user-select:\s*none/);
  assert.match(cssSource, /\.file-source-line-content,[\s\S]*?user-select:\s*text/);
});

test("long source views expose a scroll-linked minimap and drag thumb", () => {
  assert.match(source, /function SourceMinimap\(/);
  assert.match(source, /new ResizeObserver\(syncMetrics\)/);
  assert.match(source, /setPointerCapture\(event\.pointerId\)/);
  assert.match(source, /<SourceMinimap lines=\{sourceLines\} scrollRef=\{contentRef\} layoutKey=\{wrapLines\} \/>/);
  assert.match(cssSource, /\.file-source-minimap\s*\{/);
  assert.match(cssSource, /\.file-source-minimap-thumb\s*\{/);
});

test("lightweight source rows are skipped for highlighted, diff, and preview views", () => {
  // Execute the source-view calculations without mounting the file-fetching component.
  const file = ts.createSourceFile("FileViewer.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const viewer = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "TextFileViewer");
  const calculations = viewer.body.statements.filter((node) =>
    ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) =>
      ["viewerContent", "isBinary", "sourceLines", "language", "isHtml", "isMarkdown", "hasPreview", "effectiveDisplayMode", "lineCount", "useLightweightSource", "lightweightSourceLines"].includes(declaration.name.getText(file)),
    ),
  ).map((node) => node.getText(file)).join("\n");
  const { outputText } = ts.transpileModule(`
    return (data, displayMode, hasGitDiff = false, isDeletedDiff = false, wrapLines = false, isEditing = false) => {
      const SOURCE_HIGHLIGHT_MAX_LINES = 1_000;
      const FILE_LINE_NUMBER_STYLE = {};
      function countLines(text) {
        let count = 1;
        for (let index = text.indexOf("\\n"); index !== -1; index = text.indexOf("\\n", index + 1)) count++;
        return count;
      }
      ${calculations}
      return lightweightSourceLines;
    };
  `, { compilerOptions: { jsx: ts.JsxEmit.React } });
  const render = new Function("React", "useMemo", outputText)(React, (calculate) => calculate());
  const large = { content: "line\n".repeat(1_000), language: "text" };

  assert.equal(render({ ...large, content: "line\n".repeat(999) }, "source"), null);
  assert.equal(render(large, "diff", true), null);
  assert.equal(render(large, "source", true, true), null);
  for (const language of ["html", "markdown"]) {
    assert.equal(render({ ...large, language }, "preview"), null);
  }
  for (const mode of ["source", "diff", "preview"]) {
    const rows = render(large, mode);
    assert.equal(rows.length, 1_001, `${mode} must retain its source fallback`);
    assert.equal(rows[0].props["data-line-number"], 1);
    assert.equal(rows[0].props.children[1].props.children, "line");
  }
  assert.equal(render(large, "source", false, false, true)[0].props.children[1].props.style.whiteSpace, "pre-wrap");
});
