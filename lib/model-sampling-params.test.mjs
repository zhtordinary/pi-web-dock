import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  checkSamplingParams,
  parseSamplingParamsText,
  samplingParamsApply,
  samplingParamsText,
  syncSamplingParamsText,
  validSamplingParams,
  SamplingParamsError,
} = await createJiti(import.meta.url).import("./model-sampling-params.ts");

test("sampling parameters apply only to the supported OpenAI APIs", () => {
  assert.equal(samplingParamsApply(undefined), true);
  assert.equal(samplingParamsApply("openai-completions"), true);
  assert.equal(samplingParamsApply("openai-responses"), true);
  assert.equal(samplingParamsApply("anthropic-messages"), false);
});

test("sampling parameter text preserves invalid drafts and synchronizes parsed values", () => {
  const value = { temperature: 0.7, top_p: 0.8 };
  const formatted = samplingParamsText(value);
  assert.deepEqual(parseSamplingParamsText(formatted), value);
  assert.equal(parseSamplingParamsText("{ bad"), "{ bad");
  assert.equal(parseSamplingParamsText("[1, 2]"), "[1, 2]");
  assert.equal(syncSamplingParamsText(formatted, value), formatted);
  assert.equal(syncSamplingParamsText("{ bad", value), formatted);
});

test("base and per-thinking-level objects have separate validation rules", () => {
  assert.equal(validSamplingParams("samplingParams", { temperature: 0.7 }), true);
  assert.equal(validSamplingParams("samplingParams", ["bad"]), false);
  assert.equal(validSamplingParams("samplingParamsByThinkingLevel", { high: { top_k: 20 } }), true);
  assert.equal(validSamplingParams("samplingParamsByThinkingLevel", { high: 20 }), false);
  assert.equal(validSamplingParams("samplingParamsByThinkingLevel", { unknown: { top_k: 20 } }), false);
});

test("models-config admission names the provider and model on invalid sampling parameters", () => {
  assert.doesNotThrow(() => checkSamplingParams({ providers: { acme: { models: [{ id: "chat", samplingParams: { temperature: 0.7 } }] } } }));
  assert.doesNotThrow(() => checkSamplingParams({ providers: { managed: { modelOverrides: { chat: { samplingParams: { service_tier: "priority" } } } } } }));
  assert.throws(
    () => checkSamplingParams({ providers: { acme: { models: [{ id: "chat", samplingParamsByThinkingLevel: { high: 20 } }] } } }),
    (error) => error instanceof SamplingParamsError
      && error.message.includes("acme/chat")
      && error.message.includes("samplingParamsByThinkingLevel"),
  );
  assert.throws(
    () => checkSamplingParams({ providers: { managed: { modelOverrides: { chat: { samplingParams: [] } } } } }),
    (error) => error instanceof SamplingParamsError && error.message.includes("managed/chat"),
  );
});
