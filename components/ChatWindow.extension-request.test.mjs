import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const cssSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const dialogHelperSource = source.slice(
  source.indexOf("function normalizeExtensionDialogText"),
  source.indexOf("function ExtensionWaitingCount"),
);
const dialogSource = source.slice(source.indexOf("function ExtensionDialog"));

test("standard extension request rendering has no custom-panel fallback", () => {
  assert.match(source, /<ExtensionDialog\s+key=\{extensionDialog\.id\}\s+request=\{extensionDialog\}\s+waitingCount=\{waitingExtensionDialogCount\}/);
  assert.doesNotMatch(source, /ExtensionCustomPanel|extensionCustomUi|ExtensionCustomRequest/);
  assert.doesNotMatch(source, /webCard|WebCard|web-plugins/);
  assert.doesNotMatch(cssSource, /extension-custom-/);
});

test("standard dialog renders confirmation, markdown previews, and options", () => {
  assert.match(dialogSource, /<MarkdownBody>\{activePreview\.text\}<\/MarkdownBody>/);
  assert.match(dialogSource, /<MarkdownBody>\{request\.message\}<\/MarkdownBody>/);
  assert.match(dialogSource, /data-extension-option/);
  assert.match(dialogSource, /className="extension-dialog-stepper"/);
  assert.match(dialogSource, /onClick=\{\(\) => moveSelection\(-1\)\}/);
  assert.match(dialogSource, /onClick=\{\(\) => moveSelection\(1\)\}/);
});

test("dialog title parser preserves badges, previews, and escaped newlines", () => {
  const fnBody = dialogHelperSource
    .replace(/interface ExtensionDialogPreviewSection \{[\s\S]*?\}\n\n/, "")
    .replace(/function normalizeExtensionDialogText\(text: string\): string/g, "function normalizeExtensionDialogText(text)")
    .replace(/function addSlashBreakOpportunities\(text: string\): string/g, "function addSlashBreakOpportunities(text)")
    .replace(/function parseExtensionDialogTitle\(rawTitle: string\): \{[\s\S]*?\} \{/g, "function parseExtensionDialogTitle(rawTitle) {")
    .replace(/const previews: ExtensionDialogPreviewSection\[\] = \[\];/, "const previews = [];");
  const parseTitle = new Function(`${fnBody}\nreturn parseExtensionDialogTitle;`)();
  const parsed = parseTitle([
    "[下一步] 选择后续处理方式",
    "",
    "--- 1. 保留候选 (推荐) preview ---",
    "当前状态: \\n\\n保留候选",
    "",
    "--- 2. 立即发布 preview ---",
    "立即发布",
  ].join("\n"));
  assert.equal(parsed.badge, "下一步");
  assert.equal(parsed.title, "选择后续处理方式");
  assert.equal(parsed.previews.length, 2);
  assert.equal(parsed.previews[0].optionIndex, 0);
  assert.equal(parsed.previews[0].text, "当前状态: \n\n保留候选");
});
