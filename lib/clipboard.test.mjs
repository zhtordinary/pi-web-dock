import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createContext, Script } from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("./clipboard.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;

function fixture({ writeText, copyResult = true, copyError } = {}) {
  let removed = 0;
  const textarea = { value: "", style: {}, select() {}, remove() { removed += 1; } };
  const document = { createElement: () => textarea, body: { appendChild() {} }, execCommand: () => {
    if (copyError) throw copyError;
    return copyResult;
  } };
  const exports = {};
  new Script(`(function(exports) { ${code} })`).runInContext(createContext({ navigator: { clipboard: writeText ? { writeText } : undefined }, document }))(exports);
  return { copyText: exports.copyText, textarea, removed: () => removed };
}

test("clipboard fallback succeeds only when the browser confirms the copy", async () => {
  const success = fixture();
  assert.equal(await success.copyText("hello"), true);
  assert.equal(success.textarea.value, "hello");
  assert.equal(success.removed(), 1);
  const refused = fixture({ writeText: async () => { throw new Error("denied"); }, copyResult: false });
  await assert.rejects(refused.copyText("hello"), /Clipboard copy failed/);
  assert.equal(refused.removed(), 1);
  const broken = fixture({ copyError: new Error("unavailable") });
  await assert.rejects(broken.copyText("hello"), /unavailable/);
  assert.equal(broken.removed(), 1);
});
