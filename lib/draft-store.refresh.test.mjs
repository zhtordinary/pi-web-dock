import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { advanceNewDraftInstance, clearDraft, getDraft, hasMemoryDraftContent, initialNewDraftInstance, setDraft } = await createJiti(import.meta.url, { moduleCache: false }).import("./draft-store.ts");

test("draft instance and submission identity survive refresh and retire with the draft", t => {
  const previous = globalThis.sessionStorage;
  const values = new Map();
  globalThis.sessionStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  t.after(() => {
    clearDraft("intent-fixture");
    if (previous === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = previous;
  });
  assert.equal(initialNewDraftInstance(), 1);
  assert.equal(advanceNewDraftInstance({ current: 4 }), 5);
  assert.equal(initialNewDraftInstance(), 5);
  setDraft("intent-fixture", { value: "first", images: [], intentId: "identity-1" });
  setDraft("intent-fixture", { value: "edited", images: [] });
  assert.equal(getDraft("intent-fixture").intentId, "identity-1");
  clearDraft("intent-fixture");
  setDraft("intent-fixture", { value: "first", images: [], intentId: "identity-2" });
  assert.equal(getDraft("intent-fixture").intentId, "identity-2");
});

test("memory-only drafts remain refresh risks even when browser storage fails", t => {
  const previous = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => { throw new Error("quota"); },
    removeItem() {},
  };
  t.after(() => {
    clearDraft("other-session");
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  });

  assert.equal(hasMemoryDraftContent(), false);
  setDraft("other-session", { value: "", images: [], autoCompactionEnabled: true });
  assert.equal(hasMemoryDraftContent(), false);
  for (const draft of [
    { value: " ", images: [] },
    { value: "", images: [{ data: "AAAA", mimeType: "image/png" }] },
    { value: "", images: [], quotes: [{ id: "q", text: "quote" }] },
  ]) {
    setDraft("other-session", draft);
    assert.equal(hasMemoryDraftContent(), true);
    clearDraft("other-session");
    assert.equal(hasMemoryDraftContent(), false);
  }
});
