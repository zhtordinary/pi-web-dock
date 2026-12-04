import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  filterHiddenProviderNames,
  loadCollapsedProviderNames,
  mirrorCollapsedProviderNames,
  readCollapsedProviderNames,
  setCollapsedProviderHidden,
} = await createJiti(import.meta.url).import("./model-visibility-preference.ts");

test("filters hidden providers while retaining the current selection", () => {
  const names = ["visible", "hidden", "other-hidden"];
  const hidden = new Set(["hidden", "other-hidden"]);
  assert.deepEqual(filterHiddenProviderNames(names, hidden), ["visible"]);
  assert.deepEqual(filterHiddenProviderNames(names, hidden, "hidden"), ["visible", "hidden"]);
});

test("loading or mirroring is read-only, and only a confirmed row action changes the mirror", async () => {
  const originalWindow = globalThis.window, originalFetch = globalThis.fetch;
  const calls = [], messages = [];
  globalThis.window = { dispatchEvent() {}, parent: { postMessage: (data) => messages.push(data) } };
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body });
    if (init.method !== "PATCH") return Response.json({ collapsedProviders: ["persisted"] });
    if (JSON.parse(init.body).provider === "failure") return Response.json({}, { status: 503 });
    return Response.json({ success: true, collapsedProviders: ["persisted", "remote", "mine"] });
  };
  try {
    await loadCollapsedProviderNames();
    assert.deepEqual(readCollapsedProviderNames(), ["persisted"]);
    mirrorCollapsedProviderNames([]);
    assert.deepEqual(readCollapsedProviderNames(), []);
    assert.deepEqual(calls.map(({ method }) => method), ["GET"]);
    assert.deepEqual(messages, []);
    await setCollapsedProviderHidden("mine", true);
    assert.deepEqual(calls[1], {
      url: "/api/models-config/collapsed-providers", method: "PATCH", body: JSON.stringify({ provider: "mine", hidden: true }),
    });
    assert.deepEqual(readCollapsedProviderNames(), ["persisted", "remote", "mine"]);
    assert.deepEqual(messages[0].providers, readCollapsedProviderNames());
    await assert.rejects(setCollapsedProviderHidden("failure", true), /503/);
    assert.deepEqual(readCollapsedProviderNames(), ["persisted", "remote", "mine"]);
    assert.equal(messages.length, 1);
  } finally {
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  }
});
