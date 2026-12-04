import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  try {
    const { createJiti } = await import("jiti");
    return createJiti(import.meta.url).import("./model-catalog.ts");
  } catch {
    return import("./model-catalog.ts");
  }
}

const {
  flattenModelsDevCatalog,
  recommendModelCatalogPreset,
  searchModelCatalog,
} = await loadSubject();

const catalog = flattenModelsDevCatalog({
  openai: {
    name: "OpenAI",
    models: {
      "gpt-5": {
        id: "gpt-5",
        name: "GPT-5",
        reasoning: true,
        modalities: { input: ["text", "image", "pdf"], output: ["text"] },
        limit: { context: 400_000, output: 128_000 },
        cost: { input: 1.25, output: 10, cache_read: 0.125 },
      },
    },
  },
  openrouter: {
    name: "OpenRouter",
    api: "https://openrouter.ai/api/v1",
    models: {
      "openai/gpt-5": {
        id: "openai/gpt-5",
        name: "GPT-5 via OpenRouter",
        limit: { context: 400_000, output: 128_000 },
        cost: { input: 1.3, output: 10.5, cache_write: 2 },
      },
      "missing-price": {
        id: "missing-price",
        name: "No Price",
        limit: { context: 32_000, output: 8_000 },
      },
    },
  },
});


test("flattens supported models.dev metadata without prices", () => {
  assert.deepEqual(catalog[0], {
    key: "openai/gpt-5",
    providerId: "openai",
    providerName: "OpenAI",
    id: "gpt-5",
    name: "GPT-5",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 400_000,
    maxTokens: 128_000,
  });
  assert.equal("cost" in catalog[0], false);
  assert.equal(catalog[2].contextWindow, 32_000);
  assert.equal(catalog.length, 3);
});

test("ranks exact model IDs and provider hints first", () => {
  assert.equal(searchModelCatalog(catalog, "gpt-5", "openai")[0].providerId, "openai");
  assert.equal(searchModelCatalog(catalog, "openai/gpt-5", "openrouter")[0].providerId, "openrouter");
});

test("prefers an exact Pi provider match", () => {
  const recommendation = recommendModelCatalogPreset(
    catalog,
    "openai/gpt-5",
    "openrouter",
    "https://proxy.example.com/v1",
  );
  assert.equal(recommendation.metadataMethod, "provider");
  assert.equal(recommendation.matchedProviderId, "openrouter");
  assert.equal("price" in recommendation, false);
});

test("matches canonical and catalog Base URLs by hostname", () => {
  const openai = recommendModelCatalogPreset(
    catalog,
    "openai/gpt-5",
    "custom-provider",
    "https://api.openai.com/v1",
  );
  assert.equal(openai.metadataMethod, "base-url");
  assert.equal(openai.matchedProviderId, "openai");
  const openrouter = recommendModelCatalogPreset(
    catalog,
    "openai/gpt-5",
    "custom-provider",
    "https://api.openrouter.ai/api/v1",
  );
  assert.equal(openrouter.matchedProviderId, "openrouter");

  const lookalike = recommendModelCatalogPreset(
    catalog,
    "openai/gpt-5",
    "custom-provider",
    "https://openrouter.ai.example.com/v1",
  );
  assert.equal(lookalike.metadataMethod, "consensus");
});

test("uses stable metadata and ignores catalog prices", () => {
  const consensusCatalog = flattenModelsDevCatalog({
    alpha: {
      models: {
        shared: {
          id: "shared",
          name: "Shared Model",
          reasoning: true,
          modalities: { input: ["text", "image"] },
          limit: { context: 128_000, output: 16_000 },
          cost: { input: 2, output: 8, cache_read: 0.2, cache_write: 2 },
        },
      },
    },
    beta: {
      models: {
        shared: {
          id: "shared",
          name: "Shared Model",
          reasoning: true,
          modalities: { input: ["text", "image"] },
          limit: { context: 128_000, output: 16_000 },
          cost: { input: 2, output: 8, cache_read: 0.2, cache_write: 2 },
        },
      },
    },
    delta: {
      models: {
        shared: {
          id: "shared",
          name: "Shared Model",
          reasoning: true,
          modalities: { input: ["text", "image"] },
          limit: { context: 128_000, output: 16_000 },
          cost: { input: 2, output: 8, cache_read: 0.3, cache_write: 3 },
        },
      },
    },
    gamma: {
      models: {
        shared: {
          id: "shared",
          name: "Other Name",
          reasoning: false,
          modalities: { input: ["text"] },
          limit: { context: 64_000, output: 8_000 },
          cost: { input: 3, output: 9, cache_read: 0.4, cache_write: 4 },
        },
      },
    },
  });
  const recommendation = recommendModelCatalogPreset(consensusCatalog, "shared", "custom", "");
  assert.equal(recommendation.metadataMethod, "consensus");
  assert.deepEqual(recommendation.preset, {
    name: "Shared Model",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 128_000,
    maxTokens: 16_000,
  });
});

const { createJiti } = await import("jiti");
const { GET } = await createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
}).import("../app/api/models-config/catalog/route.ts");

function isolateCatalogRoute(t) {
  const previousOffline = process.env.PI_OFFLINE;
  const previousFetch = globalThis.fetch;
  const previousCache = globalThis.__piModelsDevCatalogCache;
  t.after(() => {
    if (previousOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousOffline;
    globalThis.fetch = previousFetch;
    if (previousCache === undefined) delete globalThis.__piModelsDevCatalogCache;
    else globalThis.__piModelsDevCatalogCache = previousCache;
  });
  delete globalThis.__piModelsDevCatalogCache;
}

const catalogRequest = () => new Request("http://reader.invalid/api/models-config/catalog?q=gpt-5&provider=openai");

test("offline catalog never fetches and serves even expired cached entries", async (t) => {
  isolateCatalogRoute(t);
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("simulated offline network"); };

  for (const value of ["1", "", "0"]) {
    process.env.PI_OFFLINE = value;
    delete globalThis.__piModelsDevCatalogCache;
    const cold = await GET(catalogRequest());
    assert.equal(cold.status, 503);
    assert.match((await cold.json()).error, /PI_OFFLINE/);
    assert.equal(calls, 0);

    globalThis.__piModelsDevCatalogCache = { entries: catalog, expiresAt: 0 };
    const warm = await GET(catalogRequest());
    assert.equal(warm.status, 200);
    assert.equal((await warm.json()).recommendation.matchedProviderId, "openai");
    assert.equal(calls, 0);
  }
});

test("online catalog fetches, caches, and retains its stale-cache fallback", async (t) => {
  isolateCatalogRoute(t);
  delete process.env.PI_OFFLINE;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    assert.equal(String(url), "https://models.dev/api.json");
    return Response.json({ openai: { name: "OpenAI", models: { "gpt-5": { id: "gpt-5", name: "GPT-5" } } } });
  };

  assert.equal((await GET(catalogRequest())).status, 200);
  assert.equal((await GET(catalogRequest())).status, 200);
  assert.equal(calls, 1);
  globalThis.__piModelsDevCatalogCache.expiresAt = 0;
  globalThis.fetch = async () => { calls++; throw new Error("simulated offline network"); };
  assert.equal((await GET(catalogRequest())).status, 200);
  delete globalThis.__piModelsDevCatalogCache;
  const failed = await GET(catalogRequest());
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /simulated offline network/);
  assert.equal(calls, 3);
});
