import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { streamSimple as streamResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { streamSimple as streamCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as streamGoogle } from "@earendil-works/pi-ai/api/google-generative-ai";
import { providerStreamEvents } from "./__fixtures__/provider-stream-events.mjs";

const { applyPromptCacheLineage } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./prompt-cache-lineage.ts");
const context = { systemPrompt: "Synthetic stable system", messages: [{ role: "user", content: "Synthetic request", timestamp: 1 }] };
const modelBase = { baseUrl: "http://127.0.0.1:1/v1", reasoning: false, input: ["text"], contextWindow: 32000, maxTokens: 256,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const cases = [
  { api: "openai-responses", provider: "synthetic-responses", id: "gpt-fixture", stream: streamResponses },
  { api: "openai-completions", provider: "synthetic-completions", id: "chat-fixture", stream: streamCompletions },
  { api: "anthropic-messages", provider: "synthetic-anthropic", id: "claude-fixture", stream: streamAnthropic },
  { api: "google-generative-ai", provider: "synthetic-google", id: "gemini-fixture", stream: streamGoogle },
];

async function request(spec, lineage, cacheRetention = "short") {
  const model = { ...modelBase, provider: spec.provider, api: spec.api, id: spec.id };
  const captures = [];
  let unchanged = false;
  const result = await spec.stream(model, context, {
    apiKey: "synthetic-test-only", sessionId: "child-session", cacheRetention, maxRetries: 0,
    onPayload(payload, selected) {
      const changed = applyPromptCacheLineage(payload, lineage, selected);
      unchanged = changed === payload;
      return changed;
    },
    async fetch(input, init) {
      const req = input instanceof Request ? input : new Request(input, init);
      assert.equal(new URL(req.url).origin, "http://127.0.0.1:1");
      captures.push({ headers: Object.fromEntries(req.headers), body: JSON.parse(await req.text()) });
      return new Response(providerStreamEvents(spec.api, spec.id), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(captures.length, 1);
  assert.equal(result.usage.cacheRead, 32);
  return { ...captures[0], unchanged };
}

for (const spec of cases) {
  test(`${spec.api} applies only its own cache contract on an isolated SDK request`, async () => {
    const original = await request(spec, undefined);
    const inherited = await request(spec, "parent-session");
    const affinityHeaders = ["session-id", "x-session-id", "x-client-request-id"];
    for (const name of affinityHeaders) assert.equal(inherited.headers[name], original.headers[name], name);
    if (spec.api === "openai-responses") {
      assert.equal(original.body.prompt_cache_key, "child-session");
      assert.equal(inherited.body.prompt_cache_key, "parent-session");
      assert.equal(inherited.headers["session-id"], "child-session");
      assert.equal(inherited.headers["x-client-request-id"], "child-session");
      const disabled = await request(spec, "parent-session", "none");
      assert.equal(Object.hasOwn(disabled.body, "prompt_cache_key"), false);
    } else {
      assert.equal(inherited.unchanged, true);
      assert.deepEqual(inherited.body, original.body);
    }
  });
}
