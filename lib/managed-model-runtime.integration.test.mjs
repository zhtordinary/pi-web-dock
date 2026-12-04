import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const agentDir = await mkdtemp(join(tmpdir(), "pi-web-managed-model-runtime-"));
console.log(JSON.stringify({ resource: agentDir, purpose: "offline managed model runtime with fixture credentials", cleanup: "after test" }));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
const settingsPath = join(agentDir, "settings.json"), modelsPath = join(agentDir, "models.json");
const settings = JSON.stringify({ enabledModels: ["openai/*", "anthropic/*"], defaultProvider: "openai", defaultModel: "fixture-default", unrelated: "preserve" });
await writeFile(settingsPath, settings);
await writeFile(join(agentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "fixture-key" }, anthropic: { type: "api_key", key: "fixture-key" } }));
await writeFile(modelsPath, JSON.stringify({ providers: {} }));
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { createReaderAgentSessionServices } = await jiti.import("./model-runtime.ts");
const { configuredManagedModelPreferences } = await jiti.import("./provider-listing-runtime.ts");
const { applySubscriptionModelPreferences } = await jiti.import("./subscription-model-preferences.ts");
const { resolveVisibleModels, orderModelScope, selectInitialModelScope } = await jiti.import("./model-scope.ts");
const { readModelsConfig } = await jiti.import("./models-config-store.ts");
const { GET: selectorModels } = await jiti.import("../app/api/models/route.ts");

after(async () => {
  await rm(agentDir, { recursive: true, force: true });
  console.log(JSON.stringify({ cleanedFixtureHome: agentDir }));
});

test("real offline SDK runtime honors persisted API-key provider preferences", async () => {
  const services = await createReaderAgentSessionServices({
    cwd: agentDir, agentDir,
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true },
  });
  await services.modelRuntime.refresh({ allowNetwork: false });
  const available = await services.modelRuntime.getAvailable();
  const preferences = {};
  for (const provider of ["openai", "anthropic"]) {
    const ids = available.filter((model) => model.provider === provider).map((model) => model.id);
    assert.ok(ids.length >= 2, `${provider} has at least two fixture-available models`);
    preferences[provider] = { disabled: ids.slice(2), order: [ids[1], ids[0], ...ids.slice(2)] };
  }
  await writeFile(modelsPath, JSON.stringify({ providers: {}, subscriptionModels: preferences, unrelated: "preserve" }));
  await services.modelRuntime.refresh({ allowNetwork: false });
  const config = readModelsConfig();
  const managed = await configuredManagedModelPreferences(services.modelRuntime, config.subscriptionModels);
  assert.deepEqual(Object.keys(managed).sort(), ["anthropic", "openai"]);
  const piScope = await resolveVisibleModels(services.modelRuntime, services.settingsManager.getEnabledModels());
  const scope = orderModelScope(applySubscriptionModelPreferences(piScope, await services.modelRuntime.getAvailable(), managed, () => true), { ...config, subscriptionModels: managed });
  const url = new URL("http://localhost/api/models");
  url.searchParams.set("cwd", agentDir);
  const response = await selectorModels(new Request(url));
  assert.equal(response.status, 200);
  const { modelList } = await response.json();
  for (const provider of ["openai", "anthropic"]) {
    const ordered = scope.visible.filter((model) => model.provider === provider).map((model) => model.id);
    assert.deepEqual(ordered, preferences[provider].order.slice(0, 2));
    assert.deepEqual(modelList.filter((model) => model.provider === provider).map((model) => model.id), ordered);
    assert.deepEqual(scope.scopedModels.filter(({ model }) => model.provider === provider).map(({ model }) => model.id), ordered);
    assert.equal(selectInitialModelScope(scope, { requestedModel: { provider, modelId: ordered[0] } }).model.id, ordered[0]);
    if (preferences[provider].disabled.length) assert.throws(() => selectInitialModelScope(scope, { requestedModel: { provider, modelId: preferences[provider].disabled[0] } }), /not available/);
  }
  assert.equal(await readFile(settingsPath, "utf8"), settings);
  assert.equal(JSON.parse(await readFile(modelsPath, "utf8")).unrelated, "preserve");
});
