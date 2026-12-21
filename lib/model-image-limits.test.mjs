import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  checkModelImageLimits,
  imageModelInputFailureForSelection,
  imageModelMaxImagesForSelection,
  modelImageMessageLimit,
  modelImageResizeLimit,
  withModelImageResizeLimit,
} = await createJiti(import.meta.url).import("./model-image-limits.ts");

test("image limit edits preserve unknown nested data and remove only empty containers", () => {
  const original = { id: "a", inputLimits: { maxRequestBytes: 9000, images: { maxPerMessage: 3, resize: { maxWidth: 1200, jpegQuality: 90, maxBytes: 4000 } } } };
  const edited = withModelImageResizeLimit(original, "8000");
  assert.equal(edited.inputLimits.images.resize.maxBytes, 8000);
  assert.equal(original.inputLimits.images.resize.maxBytes, 4000);
  const cleared = withModelImageResizeLimit(edited, "");
  assert.deepEqual(cleared, { id: "a", inputLimits: { maxRequestBytes: 9000, images: { maxPerMessage: 3, resize: { maxWidth: 1200, jpegQuality: 90 } } } });
  assert.deepEqual(withModelImageResizeLimit({ inputLimits: { images: { resize: { maxBytes: 5 } } } }, ""), { inputLimits: undefined });
  const malformed = { inputLimits: { images: "custom" } };
  assert.equal(modelImageResizeLimit(malformed).editable, false);
  assert.equal(withModelImageResizeLimit(malformed, "500"), malformed);
});

test("model image capability and per-message limits are enforced", () => {
  const models = [{
    id: "vision",
    provider: "relay",
    name: "Vision",
    input: ["text", "image"],
    inputLimits: { images: { maxPerMessage: 3 } },
  }, {
    id: "text-only",
    provider: "relay",
    name: "Text only",
    input: ["text"],
  }];
  assert.equal(imageModelMaxImagesForSelection({ provider: "relay", modelId: "vision" }, models), 3);
  assert.deepEqual(imageModelInputFailureForSelection({ provider: "relay", modelId: "vision" }, models, 3), null);
  assert.deepEqual(imageModelInputFailureForSelection({ provider: "relay", modelId: "vision" }, models, 4), {
    kind: "too-many", model: "Vision", maxImages: 3, count: 4,
  });
  assert.deepEqual(imageModelInputFailureForSelection({ provider: "relay", modelId: "text-only" }, models, 1), {
    kind: "unsupported", model: "Text only",
  });
  assert.equal(modelImageMessageLimit(models[0]).value, 3);
  assert.equal(modelImageMessageLimit({ inputLimits: { images: { maxPerRequest: 20 } } }).value, 20);
});

test("resize and message limits require positive safe integers in models and overrides", () => {
  const config = value => ({ providers: { relay: { models: [{ id: "a", inputLimits: { images: { resize: { maxBytes: value } } } }] } } });
  checkModelImageLimits(config(1));
  checkModelImageLimits(config(Number.MAX_SAFE_INTEGER));
  for (const value of [0, -1, 1.5, null, "10", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => checkModelImageLimits(config(value)), /relay\/a.*positive safe integer/);
  }
  const draft = withModelImageResizeLimit({}, "1e3");
  assert.throws(() => checkModelImageLimits({ providers: { p: { models: [{ id: "x", ...draft }] } } }), /p\/x/);
  assert.throws(() => checkModelImageLimits({ providers: { p: { modelOverrides: { x: { inputLimits: { images: { resize: { maxBytes: 0 } } } } } } } }), /p\/x/);
  const messageConfig = value => ({ providers: { relay: { models: [{ id: "vision", inputLimits: { images: { maxPerMessage: value } } }] } } });
  checkModelImageLimits(messageConfig(1));
  checkModelImageLimits(messageConfig(Number.MAX_SAFE_INTEGER));
  for (const value of [0, -1, 1.5, null, "10", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => checkModelImageLimits(messageConfig(value)), /relay\/vision.*positive safe integer/);
  }
  checkModelImageLimits({ providers: { relay: { models: [{ id: "request", inputLimits: { images: { maxPerRequest: 20 } } }] } } });
});
