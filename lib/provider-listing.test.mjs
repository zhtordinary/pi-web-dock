import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  try {
    const { createJiti } = await import("jiti");
    return createJiti(import.meta.url).import("./provider-listing.ts");
  } catch {
    return import("./provider-listing.ts");
  }
}

const { buildApiKeyProviderList, buildOAuthProviderList, configuredManagedProviderIds } = await loadSubject();

const provider = (overrides) => ({
  id: "anthropic",
  name: "Anthropic",
  hasApiKeyLogin: true,
  hasOAuth: true,
  oauthName: "Anthropic (Claude Pro/Max)",
  status: { configured: false },
  modelCount: 12,
  ...overrides,
});

test("lists an API-key-configured dual-auth provider in the API-key list (#309)", () => {
  const providers = [provider({ status: { configured: true, source: "stored" }, credentialType: "api_key" })];

  const apiKey = buildApiKeyProviderList(providers);
  assert.deepEqual(apiKey, [{
    id: "anthropic",
    displayName: "Anthropic",
    configured: true,
    source: "stored",
    modelCount: 12,
    supportsOAuth: true,
  }]);

  // …and only as a not-logged-in entry in the OAuth list, so it renders once.
  const oauth = buildOAuthProviderList(providers);
  assert.equal(oauth.length, 1);
  assert.equal(oauth[0].loggedIn, false);
  assert.equal(oauth[0].name, "Anthropic (Claude Pro/Max)");
  assert.equal(oauth[0].supportsApiKey, true);
});

test("an OAuth-authenticated provider counts as configured only in the OAuth list", () => {
  const providers = [provider({ status: { configured: true, source: "stored" }, credentialType: "oauth" })];

  assert.deepEqual(buildApiKeyProviderList(providers).map((p) => [p.id, p.configured, p.source]), [
    ["anthropic", false, undefined],
  ]);
  assert.deepEqual(buildOAuthProviderList(providers).map((p) => [p.id, p.loggedIn]), [["anthropic", true]]);
});

test("switching auth method moves the provider between lists in both directions", () => {
  // API key → OAuth: the API-key row goes inactive as the OAuth row lights up.
  const afterOAuthLogin = [provider({ status: { configured: true, source: "stored" }, credentialType: "oauth" })];
  assert.equal(buildApiKeyProviderList(afterOAuthLogin)[0].configured, false);
  assert.equal(buildOAuthProviderList(afterOAuthLogin)[0].loggedIn, true);

  // OAuth → API key: and back again.
  const afterKeySaved = [provider({ status: { configured: true, source: "stored" }, credentialType: "api_key" })];
  assert.equal(buildApiKeyProviderList(afterKeySaved)[0].configured, true);
  assert.equal(buildOAuthProviderList(afterKeySaved)[0].loggedIn, false);
});

test("an unresolved stored API key remains distinguishable without exposing its value", () => {
  const inputs = [provider({ status: { configured: false, source: "stored" }, credentialType: "api_key" })];
  assert.deepEqual(buildApiKeyProviderList(inputs), [{
    id: "anthropic", displayName: "Anthropic", configured: false, unresolved: true, modelCount: 12, supportsOAuth: true,
  }]);
  assert.equal(buildApiKeyProviderList([provider({ status: { configured: false, source: "stored" }, credentialType: "oauth" })])[0].unresolved, undefined);
  assert.equal(buildApiKeyProviderList([provider({ status: { configured: false }, credentialType: "api_key" })])[0].unresolved, undefined);
  assert.equal(buildApiKeyProviderList([provider({ status: { configured: true, source: "stored" }, credentialType: "api_key" })])[0].unresolved, undefined);
});

test("environment-provided keys are reported as configured", () => {
  const providers = [provider({ id: "openai", name: "OpenAI", hasOAuth: false, oauthName: undefined, status: { configured: true, source: "environment" } })];

  const apiKey = buildApiKeyProviderList(providers);
  assert.equal(apiKey[0].configured, true);
  assert.equal(apiKey[0].source, "environment");
  assert.equal(apiKey[0].supportsOAuth, false);
  assert.deepEqual(buildOAuthProviderList(providers), []);
});

test("custom models.json providers stay out of the API-key list", () => {
  const providers = [
    provider({ id: "acme-gateway", name: "acme-gateway", hasOAuth: false, oauthName: undefined, status: { configured: true, source: "models_json_key" } }),
    provider({ id: "acme-cmd", name: "acme-cmd", hasOAuth: false, oauthName: undefined, status: { configured: true, source: "models_json_command" } }),
  ];

  assert.deepEqual(buildApiKeyProviderList(providers), []);
});

test("providers without an API-key login method are excluded", () => {
  const providers = [provider({ id: "subscription-only", name: "Subscription Only", hasApiKeyLogin: false, oauthName: undefined })];

  assert.deepEqual(buildApiKeyProviderList(providers), []);
  assert.deepEqual(buildOAuthProviderList(providers).map((p) => p.name), ["Subscription Only"]);
});

test("keeps friendlier OAuth labels and falls back to the provider name", () => {
  const providers = [
    provider({ id: "openai-codex", name: "OpenAI Codex", hasApiKeyLogin: false, oauthName: "Sign in with ChatGPT", status: { configured: true, source: "stored" }, credentialType: "oauth" }),
    provider({ id: "github-copilot", name: "GitHub Copilot Provider", oauthName: "Copilot" }),
    provider({ id: "xai", name: "xAI", oauthName: undefined }),
  ];

  assert.deepEqual(buildOAuthProviderList(providers).map((p) => p.name), [
    "ChatGPT Plus/Pro",
    "GitHub Copilot",
    "xAI",
  ]);
});

test("offers Pi's native OpenAI API key and Codex OAuth logins", () => {
  const providers = [
    provider({ id: "openai", name: "OpenAI", oauthName: "OpenAI (ChatGPT subscription)" }),
    provider({ id: "openai-codex", name: "OpenAI Codex", hasApiKeyLogin: false, oauthName: "Sign in with ChatGPT" }),
  ];

  assert.deepEqual(buildApiKeyProviderList(providers).map((entry) => entry.id), ["openai"]);
  assert.deepEqual(buildOAuthProviderList(providers).map((entry) => entry.id), ["openai", "openai-codex"]);
  assert.equal(buildOAuthProviderList(providers)[1].loggedIn, false);
});

test("an existing openai credential stays visible so it can be removed", () => {
  const oauth = [provider({ id: "openai", name: "OpenAI", oauthName: "OpenAI (ChatGPT subscription)", credentialType: "oauth", status: { configured: true, source: "stored" } })];
  assert.deepEqual(buildOAuthProviderList(oauth).map((entry) => [entry.id, entry.loggedIn]), [["openai", true]]);

  const apiKey = [provider({ id: "openai", name: "OpenAI", credentialType: "api_key", status: { configured: true, source: "stored" } })];
  assert.deepEqual(buildApiKeyProviderList(apiKey).map((entry) => [entry.id, entry.configured]), [["openai", true]]);

  // The stored kind decides which method is configured; the other remains available.
  assert.equal(buildApiKeyProviderList(oauth)[0].configured, false);
  assert.equal(buildOAuthProviderList(apiKey)[0].loggedIn, false);
});

test("retired OpenAI aliases are not offered as new auth choices", () => {
  const providers = [
    provider({ id: "openai-subscription", name: "openai-subscription" }),
    provider({ id: "openai-api", name: "openai-api" }),
  ];

  assert.deepEqual(buildApiKeyProviderList(providers), []);
  assert.deepEqual(buildOAuthProviderList(providers), []);
});

test("configured model preferences cover managed OAuth and API keys, not custom providers", () => {
  const providers = [
    provider({ id: "openai-codex", hasApiKeyLogin: false, credentialType: "oauth", status: { configured: true, source: "stored" } }),
    provider({ id: "openai", hasOAuth: false, credentialType: "api_key", status: { configured: true, source: "stored" } }),
    provider({ id: "antigravity", hasOAuth: false, credentialType: "api_key", status: { configured: true, source: "stored" } }),
    provider({ id: "custom", hasOAuth: false, credentialType: "api_key", status: { configured: true, source: "models_json_key" } }),
    provider({ id: "unused", hasOAuth: false, status: { configured: false } }),
  ];
  assert.deepEqual([...configuredManagedProviderIds(providers)].sort(), ["antigravity", "openai", "openai-codex"]);
});

test("runtime model preferences follow configured UI identities and leave custom entries untouched", async () => {
  const { createJiti } = await import("jiti");
  const { configuredManagedModelPreferences } = await createJiti(import.meta.url, { alias: { "@": process.cwd() } }).import("./provider-listing-runtime.ts");
  const entries = [
    { id: "openai-codex", credential: "oauth", source: "stored", oauth: true, api: false },
    { id: "openai", credential: "api_key", source: "stored", oauth: false, api: true },
    { id: "antigravity", credential: "api_key", source: "stored", oauth: false, api: true },
    { id: "custom", credential: "api_key", source: "models_json_key", oauth: false, api: true },
  ];
  const runtime = {
    getModels: () => [],
    getProviders: () => entries.map((entry) => ({ id: entry.id, name: entry.id, auth: { ...(entry.api ? { apiKey: { login() {} } } : {}), ...(entry.oauth ? { oauth: { name: entry.id } } : {}) } })),
    getProviderAuthStatus: (id) => ({ configured: true, source: entries.find((entry) => entry.id === id).source }),
    listCredentials: async () => entries.map((entry) => ({ providerId: entry.id, type: entry.credential })),
  };
  const value = Object.fromEntries(entries.map((entry) => [entry.id, { disabled: ["two"], order: ["one"] }]));
  assert.deepEqual(Object.keys(await configuredManagedModelPreferences(runtime, value)).sort(), ["antigravity", "openai", "openai-codex"]);
});

test("duplicate provider ids are collapsed", () => {
  const providers = [provider({}), provider({ status: { configured: true, source: "stored" }, credentialType: "api_key" })];

  assert.deepEqual(buildApiKeyProviderList(providers).map((p) => [p.id, p.configured]), [["anthropic", false]]);
  assert.equal(buildOAuthProviderList(providers).length, 1);
});
