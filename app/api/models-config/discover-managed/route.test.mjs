import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = await mkdtemp(join(tmpdir(), "pi-web-managed-discovery-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST } = await jiti.import("./route.ts");
const { collectModelEndpointConflicts } = await jiti.import("../../../../lib/model-discovery.ts");
const modelsPath = join(testAgentDir, "models.json");
const routeSource = await readFile(new URL("./route.ts", import.meta.url), "utf8");

after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(testAgentDir, { recursive: true, force: true });
});

test("managed discovery rejects damaged config before runtime or upstream access", async () => {
  const original = '{ "providers": { "synthetic": { "models": [ } } }';
  await writeFile(modelsPath, original);

  const response = await POST(new Request("http://localhost/api/models-config/discover-managed", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({ providerName: "synthetic" }),
  }));

  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /models\.json/);
  assert.equal(await readFile(modelsPath, "utf8"), original);
});

test("managed discovery rejects conflicting prices after endpoint normalization", async () => {
  const originalFetch = globalThis.fetch;
  const api = "openai-completions";
  const baseUrl = "https://discovery-fixture.invalid/v1";
  const rates = (input) => ({ currency: "USD", inputPerMillion: input, outputPerMillion: 5, cacheReadPerMillion: 0.2, cacheWritePerMillion: 1.2 });
  const bare = { id: "target", cost: rates(1) };
  const named = { id: "target", api, baseUrl, cost: rates(2) };
  try {
    for (const records of [[bare, named, bare], [named, bare, named]]) {
      await writeFile(modelsPath, JSON.stringify({ providers: { synthetic: { api, baseUrl, apiKey: "synthetic-not-a-real-key", models: [{ id: "seed" }] } } }));
      globalThis.fetch = async (url) => {
        assert.equal(String(url), `${baseUrl}/models`);
        return Response.json({ data: records });
      };
      const response = await POST(new Request("http://localhost/api/models-config/discover-managed", {
        method: "POST", headers: { "Content-Type": "application/json", Host: "localhost" },
        body: JSON.stringify({ providerName: "synthetic" }),
      }));
      assert.equal(response.status, 200, await response.clone().text());
      const body = await response.json();
      assert.equal(body.models.find((model) => model.id === "target")?.cost, undefined);
      const saved = JSON.parse(await readFile(modelsPath, "utf8"));
      assert.equal(saved.providers.synthetic.models.find((model) => model.id === "target")?.cost, undefined);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("managed discovery rejects non-HTTP plugin endpoints without fetching or writing", async () => {
  const originalFetch = globalThis.fetch;
  const original = JSON.stringify({ providers: { bridge: { api: "openai-completions", baseUrl: "agy-bridge://fixture", apiKey: "fixture-not-a-credential", models: [{ id: "one" }] } } });
  await writeFile(modelsPath, original);
  let requests = 0;
  globalThis.fetch = async () => { requests += 1; throw new Error("unexpected fetch"); };
  try {
    const response = await POST(new Request("http://localhost/api/models-config/discover-managed", {
      method: "POST", headers: { "Content-Type": "application/json", Host: "localhost" },
      body: JSON.stringify({ providerName: "bridge" }),
    }));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /No model-list endpoint/);
    assert.equal(requests, 0);
    assert.equal(await readFile(modelsPath, "utf8"), original);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("managed discovery exposes and rejects same-provider IDs at different endpoints", () => {
  const conflicts = collectModelEndpointConflicts("synthetic", [
    { id: "shared", api: "openai-completions", baseUrl: "https://east.example/v1" },
    { id: "shared", api: "openai-completions", baseUrl: "https://west.example/v1" },
  ], { api: "openai-completions", baseUrl: "https://default.example/v1" });

  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0], /synthetic\/shared/);
  assert.match(conflicts[0], /east\.example/);
  assert.match(conflicts[0], /west\.example/);
  assert.match(routeSource, /throwOnModelEndpointConflicts\(providerName, \[\s*\.\.\.currentModels,\s*\.\.\.runtimeModels,\s*\.\.\.discovered/);
  assert.match(routeSource, /ModelIdentityConflictError/);
});

test("managed discovery keeps model-only entries on the provider default endpoint", () => {
  const conflicts = collectModelEndpointConflicts("synthetic", [
    { id: "shared" },
    { id: "shared" },
  ], { api: "openai-completions", baseUrl: "https://default.example/v1" });

  assert.deepEqual(conflicts, []);
  assert.match(routeSource, /runtime\.getProvider\(providerName\)/);
  assert.match(routeSource, /identityProvider\.api/);
  assert.match(routeSource, /identityProvider\.baseUrl/);
});
