import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./turn-usage.ts");
}

const usage = (input, output, cacheRead, cacheWrite, total) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
});

const assistant = (messageUsage) => ({
  role: "assistant",
  content: [],
  model: "model",
  provider: "provider",
  usage: messageUsage,
});

test("sums all assistant entries in one user turn", async () => {
  const { summarizeTurnUsage } = await loadSubject();
  const messages = [
    { role: "user", content: "first" },
    assistant(usage(100, 20, 80, 2, 0.1)),
    { role: "toolResult", toolCallId: "call-1", content: [] },
    assistant(usage(300, 40, 240, 4, 0.2)),
    { role: "user", content: "second" },
    assistant(usage(900, 90, 700, 8, 0.9)),
  ];

  assert.deepEqual(
    summarizeTurnUsage(messages, ["u1", "a1", "tool", "a2", "u2", "a3"], { a1: 0.11, a2: 0.22, a3: 0.33 }, 0, 4),
    {
      input: 400,
      output: 60,
      cacheRead: 320,
      cacheWrite: 6,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.33 },
      costAvailable: true,
    },
  );
});

test("does not use native producer cost when shared cost is unavailable", async () => {
  const { summarizeTurnUsage } = await loadSubject();
  const messages = [assistant(usage(1, 2, 3, 4, 0.5))];
  const result = summarizeTurnUsage(messages, ["a1"], {}, 0, 1);
  assert.equal(result?.cost.total, 0);
  assert.equal(result?.costAvailable, false);
});

test("ignores synthetic agy-bridge intermediate estimates while preserving real usage and other providers", async () => {
  const { isSyntheticAgyBridgeUsage, summarizeTurnUsage } = await loadSubject();
  const { turnCacheHitRate } = await import("./turn-resources.ts");
  const agyStep = (stopReason, messageUsage) => ({
    role: "assistant",
    content: [],
    model: "gemini-4-hydrogen",
    provider: "antigravity",
    api: "agy-bridge",
    stopReason,
    usage: messageUsage,
  });

  // Synthetic client estimates on non-terminal agy-bridge messages must not dilute the final usage.
  const messages = [
    { role: "user", content: "turn 0" },
    agyStep("toolUse", usage(13930, 73, 0, 0, 0)),
    { role: "toolResult", toolCallId: "t1", content: [] },
    agyStep("toolUse", usage(0, 0, 0, 0, 0)),
    { role: "toolResult", toolCallId: "t2", content: [] },
    agyStep("toolUse", usage(13930, 458, 0, 0, 0)),
    { role: "toolResult", toolCallId: "t3", content: [] },
    agyStep("stop", usage(44354, 5365, 170519, 0, 0)),
  ];
  assert.equal(isSyntheticAgyBridgeUsage(messages[1]), true);
  assert.equal(isSyntheticAgyBridgeUsage(messages[3]), true);
  assert.equal(isSyntheticAgyBridgeUsage(messages[7]), false);
  assert.equal(isSyntheticAgyBridgeUsage({ ...agyStep("toolUse", usage(100, 10, Number.NaN, 0, 0)) }), true);
  assert.equal(isSyntheticAgyBridgeUsage({ role: "user", api: "agy-bridge", stopReason: "toolUse", usage: usage(100, 10, 0, 0, 0) }), false);
  assert.equal(isSyntheticAgyBridgeUsage(agyStep("length", usage(100, 10, 0, 0, 0))), false);

  const summary = summarizeTurnUsage(messages, ["u0", "a1", "r1", "a2", "r2", "a3", "r3", "a4"], {}, 0, messages.length);
  assert.deepEqual(summary, {
    input: 44354,
    output: 5365,
    cacheRead: 170519,
    cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costAvailable: false,
  });
  assert.equal(turnCacheHitRate(summary).toFixed(1), "79.4");

  // Interrupted/stalled turns with only synthetic agy-bridge estimates yield undefined.
  assert.equal(summarizeTurnUsage([
    { role: "user", content: "stalled" },
    agyStep("toolUse", usage(13773, 606, 0, 0, 0)),
    agyStep("error", usage(19825, 0, 0, 0, 0)),
  ], ["u", "a1", "a2"], {}), undefined);

  // Real PromptResponse usage carried onto toolUse/aborted via late-delivery handoff or cancel is retained.
  const handoff = agyStep("toolUse", usage(22461, 4312, 1737853, 0, 0));
  assert.equal(isSyntheticAgyBridgeUsage(handoff), false);
  assert.equal(summarizeTurnUsage([handoff], ["h1"], {})?.cacheRead, 1737853);

  // Other providers (e.g. openai-responses) with zero cacheRead on toolUse are real and remain summed.
  const openaiToolUse = {
    role: "assistant",
    content: [],
    model: "gpt-5.6-luna",
    provider: "CPA GPT",
    api: "openai-responses",
    stopReason: "toolUse",
    usage: usage(133950, 439, 0, 0, 0),
  };
  assert.equal(isSyntheticAgyBridgeUsage(openaiToolUse), false);
  assert.equal(summarizeTurnUsage([openaiToolUse], ["o1"], {})?.input, 133950);
});
