import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const rpcSource = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");

const {
  applyFastModeToPayload,
  assertFastModeAvailable,
  fastModeStatus,
  installFastModePayloadHook,
  isFastModeDefault,
  isFastModeSupported,
  isUltrafastSupported,
  modelResponseSpeedCapabilities,
  readSessionFastMode,
  setModelResponseSpeed,
  createFastModeExtension,
} = await jiti("./fast-mode.ts");

const responseModel = {
  provider: "CPA GPT",
  id: "gpt-5.6-luna",
  api: "openai-responses",
  samplingParams: { top_p: 0.8, service_tier: "priority" },
};

const cpaUltra = { ...responseModel, id: "gpt-6.2-sol", samplingParams: undefined };
const codexUltra = { ...cpaUltra, provider: "openai-codex", api: "openai-codex-responses" };
const openaiUltra = { ...cpaUltra, provider: "openai" };

test("recognizes Fast-capable models and model defaults", () => {
  assert.equal(isFastModeSupported(responseModel), true);
  assert.equal(isFastModeSupported({ ...responseModel, provider: "Sub2API GPT" }), true);
  assert.equal(isFastModeSupported({ ...responseModel, provider: "third-party-openai" }), true);
  assert.equal(isFastModeSupported({ provider: "CPA GPT", id: "gpt-5.5", api: "openai-responses" }), true);
  assert.equal(isFastModeSupported({ provider: "CPA GPT", id: "vendor-GPT-preview", api: "openai-responses" }), true);
  assert.equal(isFastModeSupported({ provider: "Codex", id: "gpt-6-preview", api: "openai-codex-responses" }), true);
  assert.equal(isFastModeSupported({ provider: "CPA GPT", id: "claude-opus-4-6-thinking", api: "openai-responses" }), false);
  assert.equal(isFastModeSupported({ api: "openai-completions", id: "gpt-5.6-luna" }), false);
  assert.equal(isFastModeDefault(responseModel), true);
  assert.equal(isFastModeDefault({ ...responseModel, provider: "Sub2API GPT" }), true);
  assert.equal(isFastModeDefault({ provider: "Sub2API GPT", id: "gpt-5.5", api: "openai-responses", samplingParams: { service_tier: "priority" } }), true);
  assert.deepEqual(fastModeStatus("default", responseModel), {
    mode: "default",
    enabled: true,
    supported: true,
    ultrafastSupported: false,
    defaultMode: "fast",
  });
  assert.deepEqual(fastModeStatus("standard", responseModel), {
    mode: "standard",
    enabled: false,
    supported: true,
    ultrafastSupported: false,
    defaultMode: "fast",
  });
});

test("Ultrafast is admitted only for known provider, adapter and model combinations", () => {
  for (const model of [cpaUltra, codexUltra, openaiUltra]) {
    for (const id of ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol"]) {
      assert.equal(isUltrafastSupported({ ...model, id }), true);
      if (model.provider === "CPA GPT") assert.throws(() => assertFastModeAvailable("ultrafast", { ...model, id }), /could not be confirmed/);
      else assert.doesNotThrow(() => assertFastModeAvailable("ultrafast", { ...model, id }));
    }
  }
  for (const model of [
    { ...codexUltra, id: "gpt-6.1-terra" },
    { ...codexUltra, api: "openai-responses" },
    { ...cpaUltra, api: "openai-completions" },
    { ...cpaUltra, provider: "another proxy" },
    { ...openaiUltra, provider: "openai-api" },
    { ...openaiUltra, id: "gpt-6.1-terra" },
    null,
  ]) {
    assert.throws(() => assertFastModeAvailable("ultrafast", model), /Ultrafast mode is not available/);
    const payload = { model: model?.id };
    if (model?.provider === "openai-codex" && model.api === "openai-codex-responses") {
      assert.deepEqual(applyFastModeToPayload(payload, "ultrafast", model), { ...payload, service_tier: "ultrafast" });
    } else {
      assert.equal(applyFastModeToPayload(payload, "ultrafast", model), payload);
    }
  }
  assert.equal(modelResponseSpeedCapabilities(cpaUltra).ultrafastSupported, false);
  assert.equal(fastModeStatus("ultrafast", cpaUltra).ultrafastSupported, false);
  assert.deepEqual(applyFastModeToPayload({ model: cpaUltra.id }, "ultrafast", cpaUltra), { model: cpaUltra.id, service_tier: "ultrafast" });
  assert.equal(fastModeStatus("ultrafast", codexUltra).ultrafastSupported, true);
  assert.equal(fastModeStatus("ultrafast", codexUltra).enabled, false, "Fast and Ultrafast are distinct modes");
  const sample = { service_tier: "ultrafast" };
  assert.equal(fastModeStatus("default", { ...cpaUltra, samplingParams: sample }).defaultMode, "ultrafast");
  assert.equal(fastModeStatus("default", { ...openaiUltra, samplingParams: sample }).defaultMode, "ultrafast");
  assert.equal(fastModeStatus("default", { ...codexUltra, samplingParams: sample }).defaultMode, "ultrafast");
  const unrelated = { model: "gpt-6.1-terra" };
  assert.equal(applyFastModeToPayload(unrelated, "ultrafast", codexUltra), unrelated);
});

test("model speed defaults preserve unrelated sampling parameters", () => {
  for (const [mode, tier] of [["default", undefined], ["standard", "default"], ["fast", "priority"], ["ultrafast", "ultrafast"]]) {
    const next = setModelResponseSpeed(responseModel, mode);
    assert.deepEqual(next.samplingParams, { top_p: 0.8, ...(tier && { service_tier: tier }) });
  }
  assert.equal(setModelResponseSpeed({ ...responseModel, samplingParams: { service_tier: "flex" } }, "default").samplingParams.service_tier, "flex");
});

test("session mode transforms only the request tier", () => {
  const payload = { model: "gpt-5.6-luna", service_tier: "priority", temperature: 0.2 };
  assert.deepEqual(applyFastModeToPayload(payload, "fast", responseModel), payload);
  assert.deepEqual(applyFastModeToPayload(payload, "default", responseModel), payload);
  assert.deepEqual(applyFastModeToPayload({ model: "gpt-5.6-luna", service_tier: "fast" }, "default", responseModel), {
    model: "gpt-5.6-luna",
    service_tier: "priority",
  });
  assert.deepEqual(applyFastModeToPayload(payload, "standard", responseModel), {
    model: "gpt-5.6-luna",
    temperature: 0.2,
  });
  assert.deepEqual(applyFastModeToPayload({ model: "other" }, "fast", { api: "anthropic-messages" }), { model: "other" });
});

test("OpenAI Standard overrides project defaults; Codex inherits configured Fast only in default mode", () => {
  const payload = { model: openaiUltra.id, service_tier: "ultrafast", marker: "kept" };
  assert.deepEqual(applyFastModeToPayload(payload, "standard", openaiUltra), { ...payload, service_tier: "default" });
  assert.equal(applyFastModeToPayload(payload, "default", openaiUltra), payload);

  const model = setModelResponseSpeed(codexUltra, "fast");
  const base = { model: model.id };
  assert.equal(fastModeStatus("default", model).defaultMode, "fast");
  assert.deepEqual(applyFastModeToPayload(base, "default", model), { ...base, service_tier: "priority" });
  assert.deepEqual(applyFastModeToPayload(base, "default", setModelResponseSpeed(codexUltra, "ultrafast")), { ...base, service_tier: "ultrafast" });
  assert.equal(applyFastModeToPayload(payload, "default", model), payload);
  assert.deepEqual(applyFastModeToPayload(base, "standard", model), base);
  const other = { model: "gpt-6.1-terra" };
  assert.equal(applyFastModeToPayload(other, "default", model), other);
});

test("the response-tier observer keeps a stable extension identity", () => {
  const extension = createFastModeExtension();
  assert.equal(extension.name, "pi-web-fast-mode");
  assert.equal(extension.hidden, true);
  const events = [];
  extension.factory({ on: (event) => events.push(event) });
  assert.ok(events.includes("provider_stream_event"));
  assert.ok(events.includes("message_end"));
});

test("the SDK adapters honor model defaults and explicit Fast tiers", async () => {
  const sdk = dirname(findPackageJSON("@earendil-works/pi-ai", import.meta.url));
  const fakeJwt = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64")}.fixture`;
  for (const model of [codexUltra, cpaUltra, openaiUltra]) {
    const { streamSimple } = await import(pathToFileURL(join(sdk, "dist", "api", `${model.api}.js`)).href);
    const state = { mode: "default" };
    const agent = { onPayload: async (input) => ({ ...input, fixture: "kept" }) };
    installFastModePayloadHook(agent, state);
    const sent = [];
    for (const mode of ["ultrafast", "fast", "standard", "default"]) {
      state.mode = mode;
      const stream = streamSimple({
        ...model, name: model.id, baseUrl: "http://127.0.0.1:9", input: ["text"], reasoning: true,
        contextWindow: 10000, maxTokens: 100,
        ...(model === codexUltra && { samplingParams: { service_tier: "priority" } }),
      }, { messages: [] }, {
        transport: "sse",
        apiKey: model === codexUltra ? fakeJwt : "fixture",
        onPayload: agent.onPayload,
        maxRetries: 0,
        fetch: async (_url, { body }) => {
          const parsed = JSON.parse(typeof body === "string" ? body : zstdDecompressSync(body).toString("utf8"));
          sent.push({ tier: parsed.service_tier, fixture: parsed.fixture });
          return new Response('{"error":{"message":"synthetic stop"}}', { status: 400, headers: { "content-type": "application/json" } });
        },
      });
      await stream.result();
    }
    const modelDefault = model === codexUltra ? "priority" : undefined;
    const standard = model === openaiUltra ? "default" : undefined;
    assert.deepEqual(sent, ["ultrafast", "priority", standard, modelDefault].map(tier => ({ tier, fixture: "kept" })), model.provider);
  }
});

test("plugin tier bridge rewrites only the requested tier and removes it on Standard", () => {
  const listeners = new Map();
  const handlers = new Map();
  createFastModeExtension().factory({
    events: { on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); } },
    on(name, fn) { handlers.set(name, fn); },
  });
  const tier = listeners.get("pi-web:response-speed-tier:v1");
  const request = { provider: "openai-codex", modelId: "gpt-6.2-sol", api: "openai-codex-responses", serviceTier: "priority" };
  for (const [mode, expected] of [["standard", null], ["ultrafast", "ultrafast"]]) {
    const next = { ...request, mode };
    tier(next);
    assert.equal(next.tierOverride, expected);
  }
  const other = { ...request, mode: "ultrafast", modelId: "gpt-5.6-luna" };
  tier(other);
  assert.equal(other.tierOverride, "ultrafast", "Codex availability is checked against the live account rather than a static model list");
  handlers.get("session_shutdown")();
  assert.equal(listeners.size, 0);
});

test("model defaults remain the runtime default until an explicit session override exists", () => {
  assert.match(rpcSource, /const nextSpeed = requestedSpeed \?\? "default"/);
  assert.match(rpcSource, /this\.setResponseSpeed\(nextSpeed\)/);
  assert.match(rpcSource, /const fastModeState = \{ mode: fastMode \?\? readSessionFastMode/);
  assert.doesNotMatch(rpcSource, /normalizeFastModeSelection\(fastMode \?\? readSessionFastMode/);
});

test("RPC owns the Fast mode request and session state bridge", () => {
  assert.match(rpcSource, /installFastModePayloadHook\(inner\.agent, fastModeState\)/);
  assert.match(rpcSource, /fastMode: this\.getFastModeStatus\(\)/);
  assert.match(rpcSource, /case "set_fast_mode":/);
  assert.match(rpcSource, /appendSessionFastMode\(this\.inner\.sessionManager, normalizedMode\)/);
});

test("reads the newest valid persisted session mode", () => {
  assert.equal(readSessionFastMode([]), "default");
  assert.equal(readSessionFastMode([
    { type: "custom", customType: "pi-web:fast-mode", data: { version: 1, mode: "default" } },
  ]), "default");
  assert.equal(readSessionFastMode([
    { type: "custom", customType: "pi-web:fast-mode", data: { version: 1, mode: "fast" } },
    { type: "custom", customType: "pi-web:fast-mode", data: { version: 1, mode: "ultrafast" } },
  ]), "ultrafast");
  assert.equal(readSessionFastMode([
    { type: "custom", customType: "pi-web:fast-mode", data: { version: 1, mode: "fast" } },
    { type: "custom", customType: "pi-web:fast-mode", data: { version: 2, mode: "standard" } },
  ]), "fast");
});
