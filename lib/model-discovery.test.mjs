import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function loadSubject(path) {
  try {
    const { createJiti } = await import("jiti");
    return createJiti(import.meta.url).import(path);
  } catch {
    return import(path);
  }
}

const {
  buildModelsListUrl,
  hasModelsListEndpoint,
  discoveredModelToConfig,
  mergeDiscoveredModelMetadata,
  modelDiscoveryKey,
  parseDiscoveredModels,
} = await loadSubject("./model-discovery.ts");
const { resolveModelDiscoveryAuth } = await loadSubject("./model-discovery-auth.ts");
const { getSupportedThinkingLevels } = await loadSubject("@earendil-works/pi-ai");

test("builds protocol-appropriate model list URLs", () => {
  assert.equal(buildModelsListUrl("https://api.example.com/v1/", "openai-completions").toString(), "https://api.example.com/v1/models");
  assert.equal(buildModelsListUrl("https://api.anthropic.com", "anthropic-messages").toString(), "https://api.anthropic.com/v1/models?limit=1000");
  assert.equal(buildModelsListUrl("https://generativelanguage.googleapis.com", "google-generative-ai").toString(), "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
  assert.equal(buildModelsListUrl("https://api.example.com/custom/models", "openai-responses").toString(), "https://api.example.com/custom/models");
});

test("only HTTP model-list endpoints can be imported", () => {
  assert.equal(buildModelsListUrl("http://127.0.0.1:8080/v1", "openai-completions").toString(), "http://127.0.0.1:8080/v1/models");
  assert.throws(() => buildModelsListUrl("agy-bridge://antigravity", "agy-bridge"), /HTTP or HTTPS/);
  assert.throws(() => buildModelsListUrl("file:///tmp/models", "openai-completions"), /HTTP or HTTPS/);
  assert.equal(hasModelsListEndpoint([{ api: "agy-bridge", baseUrl: "agy-bridge://antigravity" }]), false);
  assert.equal(hasModelsListEndpoint([{ api: "openai-completions" }]), false);
  assert.equal(hasModelsListEndpoint([{ api: "agy-bridge", baseUrl: "agy-bridge://antigravity" }, { api: "openai-completions", baseUrl: "https://example.invalid/v1" }]), true);
});

test("parses OpenAI, Anthropic, Google, and string model lists", () => {
  assert.deepEqual(parseDiscoveredModels({ data: [{ id: "gpt-5" }, { id: "claude", display_name: "Claude" }] }), [
    { id: "claude", name: "Claude" },
    { id: "gpt-5" },
  ]);
  assert.deepEqual(parseDiscoveredModels({ models: [{ name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro" }] }), [
    { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
  ]);
  assert.deepEqual(parseDiscoveredModels(["zeta", "alpha", "alpha"]), [
    { id: "alpha" },
    { id: "zeta" },
  ]);
});

test("preserves explicit capability metadata from OpenAI, Anthropic, and Google shaped entries", () => {
  const models = parseDiscoveredModels({ data: [
    {
      id: "reasoning-gateway",
      display_name: "Reasoning Gateway",
      capabilities: {
        reasoning: false,
        input_modalities: ["text", "image", "unsupported"],
        context_window: 131072,
        max_output_tokens: 16384,
        pricing: { currency: "USD", inputPerMillion: 1.2, outputPerMillion: 4.8, cacheReadPerMillion: 0.2, cacheWritePerMillion: 0 },
      },
    },
    {
      id: "claude-synthetic",
      name: "Claude Synthetic",
      reasoning: true,
      contextWindow: 200000,
      maxOutputTokens: 8192,
      input: ["text"],
      cost: { currency: "USD", inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0, cacheWritePerMillion: 3.75 },
    },
    {
      name: "models/gemini-synthetic",
      displayName: "Gemini Synthetic",
      inputTokenLimit: 1048576,
      outputTokenLimit: 8192,
      capabilities: { vision: true, thinking: true, supportedEfforts: ["low", "high", "xhigh"] },
    },
  ] });

  assert.deepEqual(models, [
    {
      id: "claude-synthetic",
      name: "Claude Synthetic",
      reasoning: true,
      input: ["text"],
      contextWindow: 200000,
      maxTokens: 8192,
      cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 3.75 },
    },
    {
      id: "gemini-synthetic",
      name: "Gemini Synthetic",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1048576,
      maxTokens: 8192,
      thinkingLevelMap: { minimal: null, medium: null, xhigh: "xhigh", max: null },
    },
    {
      id: "reasoning-gateway",
      name: "Reasoning Gateway",
      reasoning: false,
      input: ["text", "image"],
      contextWindow: 131072,
      maxTokens: 16384,
      cost: { input: 1.2, output: 4.8, cacheRead: 0.2, cacheWrite: 0 },
    },
  ]);
});

test("ignores gateway prices and token limits with ambiguous units or meaning", () => {
  const models = parseDiscoveredModels({ data: [
    { id: "per-token", max_tokens: 160000, maxTokens: 160000, pricing: { input: 0.000001, output: 0.000005 } },
    { id: "per-million", pricing: { prompt: 1, completion: 5 }, max_output_tokens: 4096 },
    { id: "explicit", max_tokens: 200000, max_output_tokens: 8192, cost: { input: 0.000001 }, pricing: { currency: "USD", inputPerMillion: null, input_per_million: 1, output_per_million: 5, cacheRead: 0.1, cache_read_per_million: 0.2, cache_write_per_million: 0 } },
    { id: "no-currency", cost: { inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0, cacheWritePerMillion: 0 } },
    { id: "foreign-currency", cost: { currency: "EUR", inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0, cacheWritePerMillion: 0 } },
    { id: "partial", cost: { currency: "USD", inputPerMillion: 1, outputPerMillion: 5 } },
    { id: "split-sources", cost: { currency: "USD", inputPerMillion: 1, outputPerMillion: 5 }, pricing: { currency: "USD", cacheReadPerMillion: 0, cacheWritePerMillion: 0 } },
    { id: "conflicting", cost: { currency: "USD", inputPerMillion: 1, input_per_million: 2, outputPerMillion: 5, cacheReadPerMillion: 0, cacheWritePerMillion: 0 } },
    { id: "cross-conflict", cost: { currency: "USD", inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0, cacheWritePerMillion: 0 }, pricing: { currency: "USD", inputPerMillion: 2 } },
    { id: "free", cost: { currency: "USD", inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0, cacheWritePerMillion: 0 } },
  ] });
  assert.deepEqual(models, [
    { id: "conflicting" },
    { id: "cross-conflict" },
    { id: "explicit", maxTokens: 8192, cost: { input: 1, output: 5, cacheRead: 0.2, cacheWrite: 0 } },
    { id: "foreign-currency" },
    { id: "free", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    { id: "no-currency" },
    { id: "partial" },
    { id: "per-million", maxTokens: 4096 },
    { id: "per-token" },
    { id: "split-sources" },
  ]);
  const configured = { id: "explicit", maxTokens: 2048, cost: { input: 7, output: 8 } };
  const merged = mergeDiscoveredModelMetadata(configured, models.find((model) => model.id === "explicit"));
  assert.equal(merged.maxTokens, 2048);
  assert.deepEqual(merged.cost, { input: 7, output: 8, cacheRead: 0.2, cacheWrite: 0 }, "discovery must not overwrite user configuration");
});

test("duplicate discovered identities discard conflicting prices in either order", () => {
  const rates = (input) => ({ currency: "USD", inputPerMillion: input, outputPerMillion: 5, cacheReadPerMillion: 0.2, cacheWritePerMillion: 1.2 });
  const first = { id: "same", api: "openai-completions", baseUrl: "https://fixture.invalid/v1", cost: rates(1) };
  const second = { ...first, cost: rates(2) };
  for (const records of [[first, second, first], [second, first, second]]) {
    const [model] = parseDiscoveredModels({ data: records });
    assert.equal(model.cost, undefined, "a later duplicate must not restore a contested price");
  }
  const conflicted = { ...first, cost: { ...rates(1), input_per_million: 2 } };
  const partialConflict = { ...first, cost: { currency: "USD", inputPerMillion: 2 } };
  for (const records of [[conflicted, first], [first, conflicted, first], [partialConflict, first], [first, partialConflict, first]]) {
    assert.equal(parseDiscoveredModels({ data: records })[0].cost, undefined, "a conflicted record must taint the whole discovered identity");
  }
  const partialMatch = { ...first, cost: { currency: "USD", inputPerMillion: 1 } };
  assert.deepEqual(parseDiscoveredModels({ data: [partialMatch, first] })[0].cost, { input: 1, output: 5, cacheRead: 0.2, cacheWrite: 1.2 });
  const [same] = parseDiscoveredModels({ data: [first, { ...first, cost: { ...rates(1), cacheWrite1hPerMillion: 2.4 } }] });
  assert.deepEqual(same.cost, { input: 1, output: 5, cacheRead: 0.2, cacheWrite: 1.2, cacheWrite1h: 2.4 });
});

test("normalizes endpoint identity before checking price conflicts", () => {
  const api = "openai-completions";
  const baseUrl = "https://fixture.invalid/v1";
  const rates = (input) => ({ currency: "USD", inputPerMillion: input, outputPerMillion: 5, cacheReadPerMillion: 0.2, cacheWritePerMillion: 1.2 });
  const bare = { id: "same", cost: rates(1) };
  const named = { id: "same", api, baseUrl, cost: rates(2) };
  const partial = { id: "same", cost: { currency: "USD", inputPerMillion: 3 } };
  for (const records of [[bare, named, bare], [named, bare, named], [partial, named], [named, partial, named]]) {
    for (const identity of [{ api, baseUrl }, { api, baseUrl, override: true }]) {
      const models = parseDiscoveredModels({ data: records }, identity);
      assert.equal(models.length, 1);
      assert.equal(models[0].cost, undefined, "normalized duplicate conflicts must not restore a price");
    }
  }
  const separate = parseDiscoveredModels({ data: [bare, { ...named, baseUrl: "https://other.invalid/v1" }] }, { api, baseUrl });
  assert.equal(separate.length, 2, "ordinary discovery retains explicitly distinct endpoints");
});

test("discovered missing, partial and zero prices load and run through the SDK without non-finite usage", async () => {
  const { ModelRuntime } = await loadSubject("@earendil-works/pi-coding-agent");
  const { calculateCost, createModels, fauxAssistantMessage, fauxProvider, fauxText, InMemoryCredentialStore, InMemoryModelsStore } = await loadSubject("@earendil-works/pi-ai");
  const { summarizeTurnUsage } = await loadSubject("./turn-usage.ts");
  const root = await mkdtemp(join(tmpdir(), "reader-discovery-pricing-"));
  const modelsPath = join(root, "models.json");
  const fake = fauxProvider({ provider: "discovery-fixture", api: "openai-completions", models: [{ id: "placeholder" }] });
  const models = parseDiscoveredModels({ data: [
    { id: "missing" },
    { id: "partial", cost: { currency: "USD", inputPerMillion: 1 } },
    { id: "zero", cost: { currency: "USD", inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0, cacheWritePerMillion: 0 } },
    { id: "priced", cost: { currency: "USD", inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.2, cacheWritePerMillion: 1.2 } },
  ] });
  let runtime;
  try {
    await writeFile(modelsPath, JSON.stringify({ providers: { "discovery-fixture": { api: "openai-completions", baseUrl: "https://fixture.invalid/v1", apiKey: "synthetic-not-a-real-key", models: models.map(discoveredModelToConfig) } } }));
    runtime = await ModelRuntime.create({ modelsPath, credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), refreshOnCreate: false, allowModelNetwork: false });
    const offlineModels = createModels({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore() });
    offlineModels.setProvider(fake.provider);
    for (const id of ["missing", "partial", "zero", "priced"]) {
      const model = runtime.getModel("discovery-fixture", id);
      assert.ok(model, `SDK must load ${id}`);
      const usage = { input: 100, output: 10, cacheRead: 20, cacheWrite: 5, totalTokens: 135, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      calculateCost(model, usage);
      assert.ok(Number.isFinite(usage.cost.total), `${id} must have finite SDK usage`);
      if (id === "priced") assert.ok(usage.cost.total > 0);
      else {
        assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
        assert.equal(usage.cost.total, 0, "SDK represents missing rates as zero; Reader billing must retain unknown status");
        const summary = summarizeTurnUsage([{ role: "assistant", usage }], ["entry"], {});
        assert.equal(summary.costAvailable, false, "native zero is not a confirmed Reader charge");
      }
      fake.setResponses([() => fauxAssistantMessage([fauxText("offline")])]);
      const result = await offlineModels.streamSimple(model, { systemPrompt: "", messages: [] }, { apiKey: "synthetic-not-a-real-key" }).result();
      assert.equal(result.stopReason, "stop");
      assert.ok(Number.isFinite(result.usage.cost.total), `${id} offline request must return finite usage`);
    }
    assert.equal(fake.state.callCount, 4);
  } finally {
    await runtime?.settleCredentialWrites();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("reads nested gateway input modalities and effort levels", () => {
  assert.deepEqual(parseDiscoveredModels({ data: [
    { id: "router", architecture: { input_modalities: ["text", "image", "audio"] }, effort: { supported_levels: ["low", "high"] } },
    { id: "catalog", modalities: { input: ["image"] }, effort: { supportedLevels: ["medium"] } },
  ] }), [
    { id: "catalog", input: ["image"], reasoning: true, thinkingLevelMap: { minimal: null, low: null, high: null, xhigh: null, max: null } },
    { id: "router", input: ["text", "image"], reasoning: true, thinkingLevelMap: { minimal: null, medium: null, xhigh: null, max: null } },
  ]);
});

test("deduplicates on provider endpoint identity and fills missing fields without replacing false", () => {
  const first = { id: "same", api: "openai-completions", baseUrl: "https://one.example/v1", reasoning: false };
  const second = { id: "same", api: "openai-completions", baseUrl: "https://one.example/v1/", contextWindow: 32768 };
  const otherEndpoint = { id: "same", api: "openai-completions", baseUrl: "https://two.example/v1", reasoning: true };
  const models = parseDiscoveredModels({ data: [first, second, otherEndpoint] });
  assert.equal(models.length, 2);
  assert.deepEqual(models.find((model) => model.baseUrl?.includes("one.example")), {
    id: "same",
    api: "openai-completions",
    baseUrl: "https://one.example/v1",
    reasoning: false,
    contextWindow: 32768,
  });
  assert.notEqual(modelDiscoveryKey(models[0]), modelDiscoveryKey(models[1]));

  const merged = mergeDiscoveredModelMetadata(
    { id: "same", reasoning: false, name: "User name", cost: { input: 1 } },
    { id: "same", reasoning: true, name: "Upstream name", maxTokens: 4096, cost: { input: 2, output: 3 } },
  );
  assert.deepEqual(merged, {
    id: "same",
    reasoning: false,
    name: "User name",
    maxTokens: 4096,
    cost: { input: 1, output: 3 },
  });
  assert.deepEqual(discoveredModelToConfig({
    id: "same",
    api: "openai-completions",
    baseUrl: "https://one.example/v1",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 32768,
    maxTokens: 4096,
    cost: { input: 1 },
  }), {
    id: "same",
    api: "openai-completions",
    baseUrl: "https://one.example/v1",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 32768,
    maxTokens: 4096,
    cost: { input: 1 },
  });
});

test("retains SDK-disabled thinking levels when same-endpoint entries merge", () => {
  const base = {
    provider: "synthetic",
    id: "same",
    api: "openai-completions",
    baseUrl: "https://same.example/v1",
    reasoning: true,
    thinkingLevelMap: { high: "high" },
    cost: { input: 1 },
  };
  const incoming = {
    ...base,
    thinkingLevelMap: { minimal: null, low: null, medium: null, high: null, xhigh: null, max: null },
  };
  const merged = mergeDiscoveredModelMetadata(base, incoming);
  assert.deepEqual(getSupportedThinkingLevels(merged), ["off", "high"]);

  const models = parseDiscoveredModels({ data: [
    { ...base, cost: { currency: "USD", inputPerMillion: 1, outputPerMillion: 3, cacheReadPerMillion: 0, cacheWritePerMillion: 0 } },
    {
      ...incoming,
      reasoning: false,
      cost: { currency: "USD", inputPerMillion: null, outputPerMillion: 3 },
    },
  ] });

  assert.deepEqual(models, [{
    id: "same",
    api: "openai-completions",
    baseUrl: "https://same.example/v1",
    reasoning: true,
    thinkingLevelMap: { high: "high", minimal: null, low: null, medium: null, xhigh: null, max: null },
    cost: { input: 1, output: 3, cacheRead: 0, cacheWrite: 0 },
  }]);
});

test("resolves environment-backed headers without an API key", async () => {
  process.env.PI_WEB_DISCOVERY_TEST_TOKEN = "resolved-token";
  try {
    const auth = await resolveModelDiscoveryAuth("pi-web-header-only-test", {
      baseUrl: "https://example.invalid/v1",
      api: "openai-completions",
      headers: { "X-Discovery-Token": "$PI_WEB_DISCOVERY_TEST_TOKEN" },
    });
    assert.equal(auth.apiKey, undefined);
    assert.deepEqual(auth.headers, { "X-Discovery-Token": "resolved-token" });
  } finally {
    delete process.env.PI_WEB_DISCOVERY_TEST_TOKEN;
  }
});

test("resolves the effective base URL and API for the requested provider", async () => {
  const configured = await resolveModelDiscoveryAuth("pi-web-baseurl-test", {
    baseUrl: "https://example.invalid/v1/",
    api: "anthropic-messages",
  });
  assert.equal(configured.baseUrl, "https://example.invalid/v1/");
  assert.equal(configured.api, "anthropic-messages");

  // A models-only entry keeps the endpoint and protocol pi ships for that
  // provider, so discovery does not depend on models.json repeating the base URL.
  const builtin = await resolveModelDiscoveryAuth("deepseek", {
    models: [{ id: "deepseek-flash" }],
  });
  assert.equal(builtin.baseUrl, "https://api.deepseek.com");
  assert.equal(builtin.api, "openai-completions");
});

test("ordinary discovery applies provider identity before price conflict checks", async () => {
  const { createJiti } = await import("jiti");
  const { POST } = await createJiti(import.meta.url, { tsconfigPaths: true })
    .import("../app/api/models-config/discover/route.ts");
  const originalFetch = globalThis.fetch;
  const baseUrl = "https://discovery-fixture.invalid/v1";
  const api = "openai-completions";
  const rates = (input) => ({ currency: "USD", inputPerMillion: input, outputPerMillion: 5, cacheReadPerMillion: 0, cacheWritePerMillion: 0 });
  try {
    globalThis.fetch = async (url) => {
      assert.equal(String(url), `${baseUrl}/models`);
      return Response.json({ data: [{ id: "same", cost: rates(1) }, { id: "same", api, baseUrl, cost: rates(2) }] });
    };
    const response = await POST(new Request("http://localhost/api/models-config/discover", {
      method: "POST", headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ providerName: "discovery-fixture", provider: { api, baseUrl } }),
    }));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.models.length, 1);
    assert.equal(body.models[0].cost, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("asks for a Base URL when a custom provider has none and pi ships no endpoint", async () => {
  const { createJiti } = await import("jiti");
  const { POST } = await createJiti(import.meta.url, { tsconfigPaths: true })
    .import("../app/api/models-config/discover/route.ts");
  const response = await POST(new Request("http://localhost/api/models-config/discover", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
    },
    body: JSON.stringify({ providerName: "pi-web-no-baseurl-test", provider: {} }),
  }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Base URL is required" });
});
