import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { clearDraft, consumeSubmittedDraft, getDraft, hasMemoryDraftContent, restoreDraftSubmission, setDraft } = await createJiti(import.meta.url, { moduleCache: false }).import("./draft-store.ts");

test("draft submission identity survives refresh and retires with the draft", t => {
  t.after(() => {
    clearDraft("intent-fixture");
  });
  setDraft("intent-fixture", { value: "first", images: [], intentId: "identity-1" });
  setDraft("intent-fixture", { value: "edited", images: [] });
  assert.equal(getDraft("intent-fixture").intentId, "identity-1");
  clearDraft("intent-fixture");
  setDraft("intent-fixture", { value: "first", images: [], intentId: "identity-2" });
  assert.equal(getDraft("intent-fixture").intentId, "identity-2");
});

test("a unique legacy new-session draft migrates to the stable workspace key", t => {
  const previous = globalThis.localStorage;
  const values = new Map([
    ["pi-web-draft:new:/legacy-migrate:instance:7", JSON.stringify({ value: "old draft", images: [], intentId: "old-intent" })],
  ]);
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
  };
  t.after(() => {
    clearDraft("new:/legacy-migrate");
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  });

  assert.deepEqual(getDraft("new:/legacy-migrate"), { value: "old draft", images: [], intentId: "old-intent" });
  assert.equal(values.has("pi-web-draft:new:/legacy-migrate"), true);
  assert.equal(values.has("pi-web-draft:new:/legacy-migrate:instance:7"), false);
});

test("ambiguous legacy new-session drafts remain untouched", t => {
  const previous = globalThis.localStorage;
  const values = new Map([
    ["pi-web-draft:new:/legacy-ambiguous:instance:1", JSON.stringify({ value: "first", images: [] })],
    ["pi-web-draft:new:/legacy-ambiguous:instance:2", JSON.stringify({ value: "second", images: [] })],
  ]);
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
  };
  t.after(() => {
    clearDraft("new:/legacy-ambiguous");
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  });

  assert.equal(getDraft("new:/legacy-ambiguous"), null);
  assert.equal(values.size, 2);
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

test("a late rejected submission cannot alter a newer draft intent", t => {
  const key = "new:/late-rejected-owner";
  t.after(() => clearDraft(key));
  const newer = { value: "newer input", images: [], intentId: "newer" };
  setDraft(key, newer);
  assert.equal(restoreDraftSubmission(key, "older input", [], undefined, "older"), null);
  assert.deepEqual(getDraft(key), newer);
  assert.deepEqual(restoreDraftSubmission(key, "newer input", [], undefined, "newer"), newer);
  assert.deepEqual(getDraft(key), newer, "restoring an already visible submission must not duplicate it");
  const edited = { value: "edited while sending", images: [], intentId: "older" };
  setDraft(key, edited);
  assert.equal(restoreDraftSubmission(key, "older input", [], undefined, "older"), null);
  assert.deepEqual(getDraft(key), edited, "matching intent does not permit overwriting later edits");
});

test("a concurrent tab cannot overwrite a newer durable draft", t => {
  const previous = globalThis.localStorage;
  const key = "new:/cross-tab-conflict";
  const storageKey = "pi-web-draft:new:/cross-tab-conflict";
  const values = new Map();
  globalThis.localStorage = {
    getItem: name => values.get(name) ?? null,
    setItem: (name, value) => values.set(name, String(value)),
    removeItem: name => values.delete(name),
  };
  t.after(() => {
    clearDraft(key);
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  });

  assert.equal(setDraft(key, { value: "tab A", images: [] }), true);
  values.set(storageKey, JSON.stringify({ value: "tab B", images: [] }));
  assert.equal(setDraft(key, { value: "tab C", images: [] }), false);
  assert.equal(JSON.parse(values.get(storageKey)).value, "tab B");
  assert.equal(clearDraft(key), false);
  assert.equal(getDraft(key).value, "tab C");
  assert.equal(JSON.parse(values.get(storageKey)).value, "tab B");
});

test("two tabs cannot both commit against the same durable snapshot", async t => {
  const previous = globalThis.localStorage;
  const key = "new:/interleaved-writes";
  const storageKey = `pi-web-draft:${key}`;
  const original = { value: "original", images: [], intentId: "original" };
  const values = new Map([[storageKey, JSON.stringify(original)]]);
  let interleave = false;
  let second;
  globalThis.localStorage = {
    getItem: name => {
      const snapshot = values.get(name) ?? null;
      if (interleave && name === storageKey) {
        interleave = false;
        assert.equal(second.setDraft(key, { value: "tab B", images: [], intentId: "tab-b" }), true);
      }
      return snapshot;
    },
    setItem: (name, value) => values.set(name, String(value)),
    removeItem: name => values.delete(name),
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  });
  const first = await createJiti(import.meta.url, { moduleCache: false }).import("./draft-store.ts");
  second = await createJiti(import.meta.url, { moduleCache: false }).import("./draft-store.ts");
  assert.deepEqual(first.getDraft(key), original);
  assert.deepEqual(second.getDraft(key), original);
  interleave = true;
  const firstWrite = first.setDraft(key, { value: "tab A", images: [], intentId: "tab-a" });
  assert.equal(firstWrite, false, "the stale writer must not commit after another tab");
  assert.equal(JSON.parse(values.get(storageKey)).value, "tab B");
});

test("admitted intent cleanup preserves newer drafts and refuses storage conflicts", t => {
  const previous = globalThis.localStorage;
  const key = "new:/admitted-owner";
  const storageKey = `pi-web-draft:${key}`;
  const values = new Map();
  globalThis.localStorage = {
    getItem: name => values.get(name) ?? null,
    setItem: (name, value) => values.set(name, String(value)),
    removeItem: name => values.delete(name),
  };
  t.after(() => {
    clearDraft(key);
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  });
  const submitted = { value: "sent", images: [], intentId: "sent-intent" };
  const newer = { value: "new", images: [], intentId: "new-intent" };
  assert.equal(setDraft(key, newer), true);
  assert.equal(consumeSubmittedDraft(key, submitted), false);
  assert.deepEqual(getDraft(key), newer);
  assert.equal(setDraft(key, submitted), true);
  values.set(storageKey, JSON.stringify({ ...submitted, autoCompactionEnabled: true }));
  assert.equal(consumeSubmittedDraft(key, submitted), false);
  assert.deepEqual(getDraft(key), submitted);
  assert.equal(JSON.parse(values.get(storageKey)).intentId, "sent-intent");
});

test("a quota failure keeps the previous durable draft", t => {
  const previous = globalThis.localStorage;
  const key = "new:/quota-preserves-draft";
  const storageKey = "pi-web-draft:new:/quota-preserves-draft";
  const old = JSON.stringify({ value: "durable", images: [] });
  const values = new Map([[storageKey, old]]);
  let failWrites = false;
  globalThis.localStorage = {
    getItem: name => values.get(name) ?? null,
    setItem: (name, value) => { if (failWrites) throw new Error("quota"); values.set(name, String(value)); },
    removeItem: name => values.delete(name),
  };
  t.after(() => {
    failWrites = false;
    setDraft(key, { value: "", images: [] });
    clearDraft(key);
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  });

  assert.equal(getDraft(key).value, "durable");
  failWrites = true;
  assert.equal(setDraft(key, { value: "new", images: [] }), false);
  assert.equal(values.get(storageKey), old);
  assert.equal(clearDraft(key), false, "the last readable durable copy needs a safe backup before removal");
  assert.equal(values.get(storageKey), old);
  assert.equal(getDraft(key).value, "new", "the unsaved input remains available in memory");
});
