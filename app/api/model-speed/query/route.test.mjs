import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./route.ts", import.meta.url), "utf8");
function fixture({ trusted = true, json = true, live = true, query } = {}) {
  const model = { provider: "openai-codex", id: "gpt-6.2-sol", api: "openai-codex-responses" };
  const sessionRuntime = { getModel: () => model };
  const sharedRuntime = { getModel: () => model };
  const session = { inner: { model, modelRuntime: sessionRuntime }, isAlive: () => live, isShuttingDown: () => false };
  const calls = [];
  const dependencies = {
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "@/lib/request-security": { isApiRequestAllowed: () => trusted, hasJsonContentType: () => json },
    "@/lib/rpc-manager": { getLiveRpcSession: () => live ? session : undefined },
    "@/lib/model-runtime": { getModelRuntimeWithExtensions: async () => sharedRuntime },
    "@/lib/codex-speed-capabilities": { queryCodexSpeedCapabilities: async (runtime, selected) => {
      calls.push({ runtime, selected });
      return query ? query() : { fastModeSupported: true, ultrafastSupported: false };
    } },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(Object.hasOwn(dependencies, name), name); return dependencies[name]; }, mod, mod.exports);
  const post = (body) => mod.exports.POST(new Request("http://reader.test/api/model-speed/query", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { post, calls, model, session, sessionRuntime, sharedRuntime };
}

test("speed query requires trusted JSON and never starts a missing session", async () => {
  assert.equal((await fixture({ trusted: false }).post({ modelId: "gpt-6.2-sol" })).status, 403);
  assert.equal((await fixture({ json: false }).post({ modelId: "gpt-6.2-sol" })).status, 415);
  const cold = fixture({ live: false });
  assert.equal((await cold.post({ modelId: "gpt-6.2-sol", sessionId: "cold" })).status, 409);
  assert.equal(cold.calls.length, 0);
  assert.equal((await cold.post({ modelId: "" })).status, 400);
});

test("speed query uses the live session runtime or the draft runtime", async () => {
  const f = fixture();
  const live = await f.post({ modelId: "gpt-6.2-sol", sessionId: "session" });
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { provider: "openai-codex", modelId: "gpt-6.2-sol", fastModeSupported: true, ultrafastSupported: false });
  assert.equal(live.headers.get("cache-control"), "no-store");
  assert.equal(f.calls[0].runtime, f.sessionRuntime);
  assert.equal((await f.post({ modelId: "gpt-6.2-sol" })).status, 200);
  assert.equal(f.calls[1].runtime, f.sharedRuntime);
});

test("speed query rejects changed session identity and hides upstream errors", async () => {
  let f;
  f = fixture({ query: async () => { f.session.inner.model = { provider: "openai-codex", id: "other" }; return { fastModeSupported: true, ultrafastSupported: true }; } });
  assert.equal((await f.post({ modelId: "gpt-6.2-sol", sessionId: "session" })).status, 409);
  const failed = fixture({ query: async () => { throw new Error("private upstream detail"); } });
  const response = await failed.post({ modelId: "gpt-6.2-sol" });
  assert.equal(response.status, 503);
  assert.doesNotMatch(JSON.stringify(await response.json()), /private upstream detail/);
});
