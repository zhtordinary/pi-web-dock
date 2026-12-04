import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  applySubscriptionModelPreferences,
  moveSubscriptionModel,
  orderSubscriptionModels,
  seedSubscriptionModelPreference,
  subscriptionModelPreferences,
} = await jiti.import("./subscription-model-preferences.ts");
const { orderModelScope, resolveVisibleModels, selectInitialModelScope } = await jiti.import("./model-scope.ts");

const models = [
  { provider: "subscription", id: "one", name: "One" },
  { provider: "subscription", id: "two", name: "Two" },
  { provider: "subscription", id: "three", name: "Three" },
  { provider: "gateway", id: "one", name: "Gateway One" },
];
const runtime = { getAvailable: async () => models };
const refs = (scope) => scope.visible.map(({ provider, id }) => `${provider}/${id}`);

test("subscription preference seeds existing disabled models, including unavailable exclusions", () => {
  const preference = seedSubscriptionModelPreference("subscription", [
    { id: "one", enabled: true }, { id: "two", enabled: false },
  ], ["!{[s]ubscription/two,@(two),[s]ubscription/offline,@(offline),[g]ateway/one,@(one)}"]);
  assert.deepEqual(preference, { disabled: ["two", "offline"], order: ["one", "two"] });
});

test("enabled models sort before disabled models using the saved order", () => {
  const items = [
    { id: "one", enabled: false }, { id: "two", enabled: true },
    { id: "three", enabled: true }, { id: "new", enabled: true },
  ];
  assert.deepEqual(orderSubscriptionModels(items, { disabled: ["one"], order: ["one", "three", "two"] }).map((m) => m.id), ["three", "two", "new", "one"]);
});

test("moving enabled models preserves disabled and unavailable order", () => {
  const items = [{ id: "one", enabled: true }, { id: "two", enabled: true }, { id: "three", enabled: false }];
  const preference = { disabled: ["three", "offline"], order: ["one", "two", "three", "offline"] };
  assert.deepEqual(moveSubscriptionModel(items, preference, "two", "one", false), {
    disabled: ["three", "offline"], order: ["two", "one", "three", "offline"],
  });
  assert.equal(moveSubscriptionModel(items, preference, "three", "one", false), preference);
  assert.equal(moveSubscriptionModel(items, preference, "one", "missing", false), preference);
});

test("saved preferences override Pi scope only for the matching OAuth provider", async () => {
  const original = await resolveVisibleModels(runtime, ["subscription/one:high", "gateway/one"]);
  const preferences = subscriptionModelPreferences({ subscription: { disabled: ["one"], order: ["three", "two", "one"] } });
  const effective = applySubscriptionModelPreferences(original, models, preferences, (provider) => provider === "subscription");
  const ordered = orderModelScope(effective, { subscriptionModels: preferences });
  assert.deepEqual(refs(ordered), ["subscription/three", "subscription/two", "gateway/one"]);
  assert.deepEqual(ordered.scopedModels.map(({ model }) => `${model.provider}/${model.id}`), refs(ordered));
  assert.throws(() => selectInitialModelScope(ordered, { requestedModel: { provider: "subscription", modelId: "one" } }), /not available/);
  assert.equal(selectInitialModelScope(ordered, { requestedModel: { provider: "subscription", modelId: "two" } }).model.id, "two");
  assert.deepEqual(refs(applySubscriptionModelPreferences(original, models, preferences, () => false)), refs(original));
});

test("absent preferences preserve Pi settings and thinking pins", async () => {
  const original = await resolveVisibleModels(runtime, ["subscription/one:high", "gateway/one"]);
  assert.equal(applySubscriptionModelPreferences(original, models, {}, () => true), original);
  const preference = subscriptionModelPreferences({ subscription: { disabled: ["two"], order: ["one"] } });
  const applied = applySubscriptionModelPreferences(original, models, preference, (provider) => provider === "subscription");
  assert.equal(applied.scopedModels.find(({ model }) => model.id === "one" && model.provider === "subscription").thinkingLevel, "high");
  assert.deepEqual(refs(applied), ["subscription/one", "subscription/three", "gateway/one"]);
});

test("managed API-key preferences control selector and session order without changing custom providers", async () => {
  const available = ["openai", "antigravity", "gateway"].flatMap((provider) => ["one", "two", "three"].map((id) => ({ provider, id, name: `${provider}-${id}` })));
  const original = await resolveVisibleModels({ getAvailable: async () => available }, ["openai/one", "antigravity/one", "gateway/one"]);
  const preferences = subscriptionModelPreferences({
    openai: { disabled: ["one"], order: ["three", "two", "one"] },
    antigravity: { disabled: ["two"], order: ["three", "one", "two"] },
    gateway: { disabled: ["one"], order: ["three", "two", "one"] },
  });
  const eligible = Object.fromEntries(Object.entries(preferences).filter(([provider]) => provider !== "gateway"));
  const scope = orderModelScope(applySubscriptionModelPreferences(original, available, eligible, () => true), { subscriptionModels: eligible });
  assert.deepEqual(refs(scope), ["openai/three", "openai/two", "antigravity/three", "antigravity/one", "gateway/one"]);
  assert.deepEqual(scope.scopedModels.map(({ model }) => `${model.provider}/${model.id}`), refs(scope));
  assert.throws(() => selectInitialModelScope(scope, { requestedModel: { provider: "openai", modelId: "one" } }), /not available/);
  assert.equal(selectInitialModelScope(scope, { requestedModel: { provider: "antigravity", modelId: "three" } }).model.id, "three");
});

test("normalization preserves provider identities and ignores malformed values", () => {
  const input = JSON.parse('{"__proto__":{"disabled":["x","x",3],"order":["y"]},"bad":null}');
  const normalized = subscriptionModelPreferences(input);
  assert.equal(Object.hasOwn(normalized, "__proto__"), true);
  assert.deepEqual(normalized.__proto__, { disabled: ["x"], order: ["y"] });
  assert.equal(Object.getPrototypeOf(normalized), Object.prototype);
  assert.equal(Object.hasOwn(normalized, "bad"), false);
});
