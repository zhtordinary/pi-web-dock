import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./session-lifecycle-preview.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const mod = { exports: {} };
new Function("require", "module", "exports", compiled)((name) => {
  assert.equal(name, "./file-api");
  return { apiPathForPeer: (peer, path) => peer ? `/remote/${path}&peer=${peer}` : `/api/${path}` };
}, mod, mod.exports);
const { confirmSessionLifecycleScope } = mod.exports;
const t = (key, params) => `${key}:${JSON.stringify(params ?? {})}`;

test("preview displays actual members for the selected device before confirmation", async (context) => {
  const originalFetch = globalThis.fetch, originalWindow = globalThis.window;
  context.after(() => { globalThis.fetch = originalFetch; globalThis.window = originalWindow; });
  let url, message;
  globalThis.fetch = async (input) => { url = input; return Response.json({ members: ["child", "parent"] }); };
  globalThis.window = { confirm: (text) => { message = text; return true; } };
  assert.equal(await confirmSessionLifecycleScope("parent", true, "device-b", t), true);
  assert.equal(url, "/remote/sessions/parent/lifecycle-preview?archived=1&peer=device-b");
  assert.match(message, /"count":2/);
  assert.match(message, /child\\nparent/);
});

test("preview failure or ambiguous identity cannot open a confirmation", async (context) => {
  const originalFetch = globalThis.fetch, originalWindow = globalThis.window;
  context.after(() => { globalThis.fetch = originalFetch; globalThis.window = originalWindow; });
  let confirms = 0;
  globalThis.window = { confirm: () => { confirms++; return true; } };
  globalThis.fetch = async () => Response.json({ members: ["child"] });
  await assert.rejects(confirmSessionLifecycleScope("parent", false, undefined, t), /lifecyclePreviewFailed/);
  globalThis.fetch = async () => Response.json({ error: "offline" }, { status: 503 });
  await assert.rejects(confirmSessionLifecycleScope("parent", false, undefined, t), /lifecyclePreviewFailed/);
  assert.equal(confirms, 0);
});
