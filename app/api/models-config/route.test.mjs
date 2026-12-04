import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = await mkdtemp(join(tmpdir(), "pi-web-models-config-route-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, PUT } = await jiti.import("./route.ts");
const { PATCH: setProviderHidden } = await jiti.import("./collapsed-providers/route.ts");
const { PUT: setHiddenModels } = await jiti.import("./hidden-models/route.ts");
const routeSource = await readFile(new URL("./route.ts", import.meta.url), "utf8");
const modelTestRouteSource = await readFile(new URL("./test/route.ts", import.meta.url), "utf8");
const modelsPath = join(testAgentDir, "models.json");

after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(testAgentDir, { recursive: true, force: true });
});

async function put(body) {
  const current = await GET();
  const revision = current.headers.get("etag");
  return new Request("http://localhost/api/models-config", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Host: "localhost",
      ...(revision ? { "If-Match": revision } : {}),
    },
    body: JSON.stringify(body),
  });
}

test("model-config saves do not create or rewrite enabledModels", () => {
  assert.doesNotMatch(routeSource, /getEnabledModels|setEnabledModels|migrateProviderReferences|detectRemovedModelReferences/);
  assert.match(routeSource, /migrateDefaultProvider/);
});

test("subscription preferences round-trip through models.json without changing Pi settings", async () => {
  const settingsPath = join(testAgentDir, "settings.json");
  const settings = JSON.stringify({ enabledModels: ["!{[o]penai-codex/two,@(two)}"], keep: true });
  const body = { providers: {}, subscriptionModels: { "openai-codex": { disabled: ["two"], order: ["three", "one", "two"] } } };
  await writeFile(settingsPath, settings);
  await writeFile(modelsPath, JSON.stringify({ providers: {} }));
  assert.equal((await PUT(await put(body))).status, 200);
  assert.deepEqual(await (await GET()).json(), body);
  assert.equal(await readFile(settingsPath, "utf8"), settings);
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const runtime = await ModelRuntime.create({ modelsPath, authPath: join(testAgentDir, "isolated-auth.json"), refreshOnCreate: false });
  assert.equal(runtime.getError(), undefined);
});

test("visibility row edits and editor saves commute, but unrelated stale drafts are refused", async () => {
  const url = "http://localhost/api/models-config?view=editor";
  const editor = () => GET(new Request(url));
  const provider = { baseUrl: "https://fixture.invalid/v1", api: "openai-completions", models: [{ id: "one" }] };
  await writeFile(modelsPath, JSON.stringify({ providers: { before: provider }, collapsedProviders: ["keep", "before"] }));
  const snapshot = await editor();
  const initialRevision = snapshot.headers.get("etag");
  assert.equal(Object.hasOwn(await snapshot.json(), "collapsedProviders"), false);
  const hide = await setProviderHidden(new Request("http://localhost/api/models-config/collapsed-providers", {
    method: "PATCH", body: JSON.stringify({ provider: "newly-hidden", hidden: true }),
  }));
  assert.equal(hide.status, 200);
  assert.deepEqual((await hide.json()).collapsedProviders, ["keep", "before", "newly-hidden"]);
  assert.equal((await editor()).headers.get("etag"), initialRevision);

  const hidden = await setHiddenModels(new Request("http://localhost/api/models-config/hidden-models?view=editor", {
    method: "PUT", headers: { "If-Match": initialRevision }, body: JSON.stringify({ hiddenModels: ["before/one"] }),
  }));
  assert.equal(hidden.status, 200);
  const body = { providers: { after: provider }, hiddenModels: ["after/one"], collapsedProviders: [] };
  const save = (revision) => PUT(new Request(url, { method: "PUT", headers: { "If-Match": revision }, body: JSON.stringify(body) }));
  assert.equal((await save(initialRevision)).status, 409);
  assert.equal((await save(hidden.headers.get("etag"))).status, 200);
  assert.deepEqual(await (await GET()).json(), { ...body, collapsedProviders: ["keep", "after", "newly-hidden"] });
});

test("model connectivity tests use ModelRuntime request preparation and a session identity", () => {
  assert.match(modelTestRouteSource, /modelRuntime\.completeSimple\(/);
  assert.match(modelTestRouteSource, /sessionId: `model-test-\$\{randomUUID\(\)\}`/);
  assert.doesNotMatch(modelTestRouteSource, /import \{ completeSimple/);
});

test("a models.json with a syntax error is reported instead of read as empty, and a save cannot replace it", async () => {
  const original = '{ "providers": { "acme": { "models": [ } } }';
  await writeFile(modelsPath, original);

  let response = await GET();
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /models\.json/);

  response = await PUT(await put({ providers: {} }));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /models\.json|revision/);
  assert.equal(await readFile(modelsPath, "utf8"), original);
});

test("a commented models.json loads with its providers", async () => {
  await writeFile(modelsPath, '{\n  // local models\n  "providers": { "acme": { "models": [{ "id": "a" },] } },\n}\n');

  const response = await GET();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { providers: { acme: { models: [{ id: "a" }] } } });
});

test("a provider entry pi would refuse to load is rejected before anything is written", async () => {
  const relay = { baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "TEST_ONLY_KEY", models: [{ id: "AURA-think" }] };
  const saved = { providers: { relay, "new-provider": { api: "openai-completions" } } };
  const original = JSON.stringify(saved);
  await writeFile(modelsPath, original);

  // An unrelated edit still carries the stub the Add-provider form left behind.
  const edited = structuredClone(saved);
  edited.providers.relay.models.push({ id: "b" });
  let response = await PUT(await put(edited));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Provider new-provider needs a Base URL or at least one model" });
  assert.equal(await readFile(modelsPath, "utf8"), original);

  delete edited.providers["new-provider"];
  assert.equal((await PUT(await put(edited))).status, 200);
  assert.deepEqual(await (await GET()).json(), edited);
});

test("an OAuth provider without a Base URL is rejected", async () => {
  await writeFile(modelsPath, JSON.stringify({ providers: {} }));

  const response = await PUT(await put({ providers: { oauthless: { oauth: { provider: "acme" }, models: [{ id: "a" }] } } }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Provider oauthless needs a Base URL" });
  assert.deepEqual(await (await GET()).json(), { providers: {} });
});

test("legitimate inherited and overrides-only entries still save", async () => {
  const body = {
    providers: {
      // No Base URL or API: pi resolves both from the built-in provider.
      inherited: { models: [{ id: "a" }] },
      "overrides-only": { modelOverrides: { a: { contextWindow: 1024 } } },
      keyed: { apiKey: "TEST_ONLY_KEY", models: [{ id: "b" }] },
      // A blank model id is dropped by the store, so this entry keeps its Base
      // URL and still loads in pi.
      "blank-model": { baseUrl: "https://blank.example.test/v1", models: [{ id: "  " }] },
    },
  };
  await writeFile(modelsPath, JSON.stringify({ providers: {} }));

  const response = await PUT(await put(body));
  assert.equal(response.status, 200);
  const saved = await (await GET()).json();
  assert.deepEqual(saved.providers.inherited, body.providers.inherited);
  assert.deepEqual(saved.providers["overrides-only"], body.providers["overrides-only"]);
  assert.deepEqual(saved.providers.keyed, body.providers.keyed);
  assert.deepEqual(saved.providers["blank-model"], { baseUrl: "https://blank.example.test/v1", models: [] });
});

test("invalid image resize limits are rejected without changing the config", async () => {
  const original = JSON.stringify({ providers: {} });
  await writeFile(modelsPath, original);
  for (const value of [0, -1, 1.5, "100", Number.MAX_SAFE_INTEGER + 1]) {
    const body = { providers: { relay: { models: [{ id: "vision", inputLimits: { images: { resize: { maxBytes: value } } } }] } } };
    const response = await PUT(await put(body));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /relay\/vision.*positive safe integer/);
    assert.equal(await readFile(modelsPath, "utf8"), original);
  }
});

test("model URLs and adaptive overrides round-trip through Pi SDK 1.5", async () => {
  const body = { providers: { relay: {
    api: "anthropic-messages", baseUrl: "https://provider.example.test", apiKey: "TEST_ONLY_KEY",
    compat: { forceAdaptiveThinking: true },
    models: [
      { id: "inherited", reasoning: true },
      { id: "override", reasoning: true, baseUrl: "https://model.example.test", compat: { forceAdaptiveThinking: false }, input: ["text", "image"], inputLimits: { images: { resize: { maxBytes: 1024, maxWidth: 512 } } } },
    ],
  } } };
  await writeFile(modelsPath, JSON.stringify({ providers: {} }));
  assert.equal((await PUT(await put(body))).status, 200);
  assert.deepEqual(await (await GET()).json(), body);
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const runtime = await ModelRuntime.create({ modelsPath, authPath: join(testAgentDir, "isolated-auth.json"), refreshOnCreate: false });
  assert.equal(runtime.getError(), undefined);
  assert.equal(runtime.getModel("relay", "inherited").baseUrl, "https://provider.example.test");
  assert.equal(runtime.getModel("relay", "inherited").compat.forceAdaptiveThinking, true);
  assert.equal(runtime.getModel("relay", "override").baseUrl, "https://model.example.test");
  assert.equal(runtime.getModel("relay", "override").compat.forceAdaptiveThinking, false);
  assert.equal(runtime.getModel("relay", "override").inputLimits.images.resize.maxBytes, 1024);
  assert.equal(runtime.getModel("relay", "override").inputLimits.images.resize.maxWidth, 512);
  delete body.providers.relay.models[1].baseUrl;
  delete body.providers.relay.models[1].compat;
  assert.equal((await PUT(await put(body))).status, 200);
  await runtime.refresh({ allowModelNetwork: false });
  assert.equal(runtime.getModel("relay", "override").baseUrl, "https://provider.example.test");
  assert.equal(runtime.getModel("relay", "override").compat.forceAdaptiveThinking, true);
});

test("a symlinked models.json keeps its link and a dangling one is refused", async () => {
  const { mkdir, readlink, symlink } = await import("node:fs/promises");
  const targetDir = join(testAgentDir, "shared");
  const targetPath = join(targetDir, "models-target.json");
  await mkdir(targetDir, { recursive: true });
  await writeFile(targetPath, JSON.stringify({ providers: {} }));
  await rm(modelsPath, { force: true });
  await symlink(targetPath, modelsPath);

  let response = await PUT(await put({ providers: { acme: { models: [{ id: "a" }] } } }));
  assert.equal(response.status, 200);
  assert.equal(await readlink(modelsPath), targetPath);
  assert.deepEqual(JSON.parse(await readFile(targetPath, "utf8")), { providers: { acme: { models: [{ id: "a" }] } } });

  await rm(targetPath);
  const before = await readlink(modelsPath);
  response = await PUT(await put({ providers: { acme: { models: [{ id: "b" }] } } }));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /models\.json|revision/);
  assert.equal(await readlink(modelsPath), before);
  await rm(modelsPath, { force: true });
});
