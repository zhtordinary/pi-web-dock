import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";
import ts from "typescript";
import { refractor } from "refractor/core";

const { loadPrismLanguages, prismLanguagesLoaded, subscribePrismLanguages } = await createJiti(import.meta.url).import("./prism-languages.ts");

test("languages load into the core PrismLight renders with, aliases included", async () => {
  // PrismLight (react-syntax-highlighter/dist/esm/prism-light) highlights with refractor/core.
  assert.equal(prismLanguagesLoaded(), false);
  assert.equal(refractor.registered("typescript"), false);

  let notified = 0;
  const unsubscribe = subscribePrismLanguages(() => { notified += 1; });
  const first = loadPrismLanguages();
  assert.equal(loadPrismLanguages(), first, "one load for every caller");
  await first;
  unsubscribe();

  assert.equal(notified, 1, "all mounted listeners learn when a retry succeeds");
  assert.equal(prismLanguagesLoaded(), true);
  for (const name of ["typescript", "ts", "tsx", "javascript", "js", "bash", "sh", "shell", "python", "py", "json", "yaml", "yml", "css", "markup", "html", "diff", "rust", "go"]) {
    assert.equal(refractor.registered(name), true, `${name} is registered`);
  }
  const tree = refractor.highlight("const a: number = 1;", "ts");
  assert.ok(tree.children.some((node) => node.type === "element"), "ts is tokenized");
});

test("a failed shared language load can retry and notifies only active subscribers", async () => {
  const source = readFileSync(new URL("./prism-languages.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} }; let attempts = 0;
  new Function("require", "module", "exports", compiled)(name => {
    assert.equal(name, "react-syntax-highlighter/dist/esm/prism");
    if (++attempts === 1) throw new Error("fixture import failure");
    return {};
  }, mod, mod.exports);
  let active = 0, removed = 0;
  mod.exports.subscribePrismLanguages(() => { active += 1; });
  const unsubscribe = mod.exports.subscribePrismLanguages(() => { removed += 1; });
  const first = mod.exports.loadPrismLanguages();
  assert.strictEqual(mod.exports.loadPrismLanguages(), first);
  await assert.rejects(first, /fixture import failure/);
  assert.equal(mod.exports.prismLanguagesLoaded(), false);
  unsubscribe();
  await mod.exports.loadPrismLanguages();
  assert.equal(attempts, 2); assert.equal(active, 1); assert.equal(removed, 0);
  assert.equal(mod.exports.prismLanguagesLoaded(), true);
});
