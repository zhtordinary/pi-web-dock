import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  try {
    const { createJiti } = await import("jiti");
    return createJiti(import.meta.url).import("./model-visibility-preference.ts");
  } catch {
    return import("./model-visibility-preference.ts");
  }
}

const { filterHiddenProviderNames, setCollapsedProvidersRevision, writeCollapsedProviderNames } = await loadSubject();

test("filters hidden providers while retaining the current selection", () => {
  const names = ["visible", "hidden", "other-hidden"];
  const hidden = new Set(["hidden", "other-hidden"]);

  assert.deepEqual(filterHiddenProviderNames(names, hidden), ["visible"]);
  assert.deepEqual(filterHiddenProviderNames(names, hidden, "hidden"), ["visible", "hidden"]);
});

test("provider visibility writes resolve with the revision needed by the next full save", async () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  const firstRevision = "a".repeat(64);
  const savedRevision = "b".repeat(64);
  const nextRevision = "c".repeat(64);
  const calls = [];
  const response = (body, revision, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name.toLowerCase() === "etag" ? `"${revision}"` : null },
    json: async () => body,
  });

  globalThis.window = { dispatchEvent() {} };
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (init.method === "PUT") return response({ success: true }, savedRevision);
    return response({ collapsedProviders: [] }, firstRevision);
  };

  try {
    assert.equal(await writeCollapsedProviderNames(["acme"]), savedRevision);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "/api/models-config/collapsed-providers");
    assert.equal(calls[1].init.headers["If-Match"], `"${firstRevision}"`);
    assert.equal(calls[1].init.body, JSON.stringify({ collapsedProviders: ["acme"] }));

    setCollapsedProvidersRevision(nextRevision);
    await writeCollapsedProviderNames(["other"]);
    assert.equal(calls[2].init.headers["If-Match"], `"${nextRevision}"`);
  } finally {
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  }
});
