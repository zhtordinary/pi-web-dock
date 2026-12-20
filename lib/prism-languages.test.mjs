import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";
import { refractor } from "refractor/core";

const { loadPrismLanguage, prismLanguageReady } = await createJiti(import.meta.url).import("./prism-languages.ts");

test("languages load one at a time into the PrismLight core, aliases included", async () => {
  assert.equal(prismLanguageReady("typescript"), false);
  await loadPrismLanguage("typescript");
  assert.equal(prismLanguageReady("typescript"), true);
  assert.equal(prismLanguageReady("ts"), true);
  const tree = refractor.highlight("const a: number = 1;", "ts");
  assert.ok(tree.children.some((node) => node.type === "element"), "ts is tokenized");

  for (const name of ["javascript", "js", "bash", "sh", "shell", "python", "py", "json", "yaml", "yml", "css", "markup", "html", "diff", "rust", "go"]) {
    await loadPrismLanguage(name);
    assert.equal(prismLanguageReady(name), true, `${name} is ready`);
  }
});

test("the Prism loader has no eager all-language import", () => {
  const source = readFileSync(new URL("./prism-languages.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /react-syntax-highlighter\/dist\/esm\/prism["']/);
  assert.match(source, /refractor\/core/);
  assert.match(source, /PRISM_LANGUAGE_MODULES/);
});
