import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";
import ts from "typescript";

process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(userInfo().homedir,
  process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
const { chromium } = await import("playwright");
const compile = async (path) => ts.transpileModule(await readFile(new URL(path, import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const scripts = await Promise.all(["../lib/prompt-outbox.ts", "../lib/agent-client.ts", "../lib/prompt-submission.ts", "../lib/image-attachments.ts", "../lib/draft-store.ts"].map(compile));
const receipts = new Map(), calls = [], sent = [];
const json = (response, value, status = 200) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(value)); };
const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://fixture.invalid");
  if (request.method === "GET" && url.pathname.endsWith("/receipt")) {
    const session = url.pathname.split("/")[3];
    const result = receipts.get(`${session}:${url.searchParams.get("idempotencyKey")}`);
    return result ? json(response, { outcome: result.outcome, receipt: result }) : json(response, { code: "receipt_not_found" }, 404);
  }
  if (request.method === "POST" && url.pathname.startsWith("/api/agent/")) {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const session = url.pathname.split("/")[3], key = `${session}:${body.idempotencyKey}`;
    calls.push({ session, key, message: body.message });
    const previous = receipts.get(key);
    if (previous && previous.fingerprint !== JSON.stringify(body)) return json(response, { error: "conflict", code: "idempotency_conflict", accepted: false }, 409);
    if (previous) return json(response, { success: true, accepted: true, replayed: true, outcome: previous.outcome, receipt: previous });
    if (session === "new") {
      const creation = { success: true, sessionId: "created-session", branchPosition: { leafId: null, pending: false } };
      const receipt = { outcome: "completed", createdSessionId: creation.sessionId, response: creation, fingerprint: JSON.stringify(body) };
      receipts.set(key, receipt);
      return json(response, { ...creation, accepted: true, outcome: "completed", receipt });
    }
    const receipt = { outcome: "running", fingerprint: JSON.stringify(body) };
    receipts.set(key, receipt); sent.push({ session, body });
    return json(response, { success: true, accepted: true, outcome: "accepted", receipt });
  }
  response.writeHead(200, { "Content-Type": "text/html" }); response.end("<!doctype html><title>isolated outbox fixture</title>");
});
let browser;
try {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const loadModules = async () => page.evaluate((sources) => {
    const make = (source, deps = {}) => {
      const exports = {};
      new Function("require", "exports", source)((name) => {
        if (!Object.hasOwn(deps, name)) throw new Error(`Unexpected fixture dependency ${name}`);
        return deps[name];
      }, exports);
      return exports;
    };
    const fileApi = { apiPathForPeer: (peer, path) => peer ? `/api/remote/${path}?peer=${encodeURIComponent(peer)}` : `/api/${path}` };
    const imageAttachments = make(sources[3]);
    const draftStore = make(sources[4], { "./image-attachments": imageAttachments });
    const outbox = make(sources[0], { "./image-attachments": imageAttachments, "./draft-store": draftStore });
    const client = make(sources[1], { "./file-api.ts": fileApi, "./missing-cwd.ts": { missingCwdFromBody: () => null } });
    const submission = make(sources[2], { "./agent-client": client, "./file-api": fileApi, "./prompt-outbox": outbox });
    window.fixtureOutbox = { ...outbox, ...submission };
  }, scripts);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open("pi-web-prompt-outbox", 2);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("submissions", { keyPath: "id" });
      store.createIndex("intent", "intentKey", { unique: true });
      store.add({ id: "legacy", intentKey: "legacy-intent", peer: null, phase: "unknown", createdAt: 1,
        sessionId: "session-1", command: { type: "prompt", message: "migrated", images: [{ data: "AAAA", mimeType: "image/png" }] } });
    };
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
  }));
  await loadModules();
  const intentGate = await page.evaluate(() => {
    const key = "new:/fixture";
    const old = { draftKey: key, draftIntentId: "old-intent" };
    return {
      empty: window.fixtureOutbox.pendingPromptMatchesDraft(old, key, null),
      newer: window.fixtureOutbox.pendingPromptMatchesDraft(old, key, { value: "new", images: [], intentId: "new-intent" }),
      same: window.fixtureOutbox.pendingPromptMatchesDraft(old, key, { value: "old", images: [], intentId: "old-intent" }),
      explicitEmpty: window.fixtureOutbox.pendingPromptMatchesDraft(old, key, null, { allowEmptyCurrentDraft: true }),
    };
  });
  assert.deepEqual(intentGate, { empty: false, newer: false, same: true, explicitEmpty: true });
  const migrated = await page.evaluate(() => window.fixtureOutbox.listPendingPromptSummaries());
  assert.equal(migrated[0].id, "legacy");
  assert.equal(migrated[0].preview, "migrated");
  assert.equal(JSON.stringify(migrated).includes("AAAA"), false, "summary scans never clone image payloads");
  await page.evaluate(() => window.fixtureOutbox.removePendingPrompt("legacy"));
  const image = { type: "image", data: "A".repeat(100_000), mimeType: "image/png" };
  const record = (id, message, extra = {}) => ({ id, intentKey: `intent-${id}`, peer: null, sessionId: "session-1", expectedLeafId: null,
    phase: "saved", createdAt: 1, command: { type: "prompt", message, clientMessageId: id, images: [image] }, ...extra });
  const first = record("submission-1", "first", { draft: { value: "first", intentId: "draft-1", quotes: [] } });
  await page.evaluate((value) => window.fixtureOutbox.savePendingPrompt(value), first);
  await page.reload(); await loadModules();
  assert.deepEqual(await page.evaluate(() => window.fixtureOutbox.readPendingPrompt("submission-1")), first);
  const summaries = await page.evaluate(() => window.fixtureOutbox.listPendingPromptSummaries());
  assert.equal(summaries[0].preview, "first");
  assert.equal(JSON.stringify(summaries).includes(image.data), false);
  const restored = await page.evaluate(async () => window.fixtureOutbox.pendingPromptDraft(await window.fixtureOutbox.readPendingPrompt("submission-1")));
  assert.equal(restored.intentId, "draft-1");
  assert.deepEqual(restored.images, [{ data: image.data, mimeType: image.mimeType }]);
  assert.equal(await page.evaluate(async (value) => {
    try { await window.fixtureOutbox.savePendingPrompt({ ...value, command: { message: "different" } }); return false; } catch { return true; }
  }, first), true);
  assert.equal((await page.evaluate(() => window.fixtureOutbox.submitSavedPrompt("submission-1"))).status, "pending", "a saved-but-not-dispatched request needs explicit continuation after reload");
  assert.equal(calls.length, 0);
  assert.deepEqual(await page.evaluate(() => window.fixtureOutbox.submitSavedPrompt("submission-1", { startSaved: true })), { status: "confirmed", sessionId: "session-1" });
  assert.equal(sent[0].body.images[0].data.length, 100_000);
  const dropped = record("submission-2", "drop-response");
  await page.evaluate((value) => window.fixtureOutbox.savePendingPrompt(value), dropped);
  await page.route("**/api/agent/session-1", async route => { await route.fetch(); await route.abort("failed"); }, { times: 1 });
  assert.equal((await page.evaluate(() => window.fixtureOutbox.submitSavedPrompt("submission-2", { startSaved: true }))).status, "pending");
  await page.reload(); await loadModules();
  assert.equal((await page.evaluate(() => window.fixtureOutbox.readPendingPrompt("submission-2"))).phase, "unknown");
  assert.equal((await page.evaluate(() => window.fixtureOutbox.submitSavedPrompt("submission-2"))).status, "confirmed");
  assert.equal(calls.filter(item => item.key === "session-1:prompt-submission-2").length, 1, "receipt recovery must not replay a lost response");
  const duplicate = record("submission-3", "same intent");
  const reservations = await page.evaluate(async (value) => Promise.all([
    window.fixtureOutbox.reservePendingPrompt(value),
    window.fixtureOutbox.reservePendingPrompt({ ...value, id: "other-id" }),
  ]), duplicate);
  assert.equal(reservations[0].id, reservations[1].id);
  const results = await page.evaluate((id) => Promise.all([window.fixtureOutbox.submitSavedPrompt(id, { startSaved: true }), window.fixtureOutbox.submitSavedPrompt(id, { startSaved: true })]), reservations[0].id);
  assert.equal(results.every(result => result.status === "confirmed"), true);
  assert.equal(calls.filter(item => item.message === "same intent").length, 1);
  const newRecord = record("submission-4", "new session", { sessionId: undefined, expectedLeafId: undefined, create: { type: "ensure_session", cwd: "/fixture" } });
  await page.evaluate((value) => window.fixtureOutbox.savePendingPrompt(value), newRecord);
  assert.deepEqual(await page.evaluate(() => window.fixtureOutbox.submitSavedPrompt("submission-4", { startSaved: true })), { status: "confirmed", sessionId: "created-session" });
  assert.equal(sent.filter(item => item.session === "created-session").length, 1);
  const missing = record("submission-5", "not yet sent", { phase: "unknown" });
  await page.evaluate((value) => window.fixtureOutbox.savePendingPrompt(value), missing);
  assert.equal((await page.evaluate(() => window.fixtureOutbox.submitSavedPrompt("submission-5"))).status, "pending");
  assert.equal(calls.filter(item => item.message === "not yet sent").length, 0);
  assert.equal((await page.evaluate(() => window.fixtureOutbox.submitSavedPrompt("submission-5", { retryMissing: true }))).status, "confirmed");
  assert.equal(calls.filter(item => item.message === "not yet sent").length, 1);
  const moving = record("submission-6", "promoted draft", { sessionId: undefined, expectedLeafId: undefined,
    create: { type: "ensure_session", cwd: "/fixture" }, draft: { value: "promoted draft", intentId: "moving-draft" } });
  await page.evaluate((value) => window.fixtureOutbox.reservePendingPrompt(value), moving);
  await page.evaluate(() => window.fixtureOutbox.updatePendingPrompt("submission-6", entry => ({ ...entry, sessionId: "created-session", expectedLeafId: null })));
  const promoted = { ...moving, id: "new-attempt", sessionId: "created-session", expectedLeafId: null, create: undefined,
    command: { ...moving.command, clientMessageId: "new-attempt" } };
  assert.equal((await page.evaluate(value => window.fixtureOutbox.reservePendingPrompt(value), promoted)).id, "submission-6");
  const stopped = record("submission-7", "stopped", { cancelRequested: true });
  await page.evaluate((value) => window.fixtureOutbox.savePendingPrompt(value), stopped);
  assert.equal((await page.evaluate(() => window.fixtureOutbox.submitSavedPrompt("submission-7"))).status, "rejected");
  const stoppedSummary = (await page.evaluate(() => window.fixtureOutbox.listPendingPromptSummaries())).find(item => item.id === "submission-7");
  assert.equal(stoppedSummary.cancelRequested, true, "cancellation remains distinguishable from a transport failure");
  assert.equal(calls.filter(item => item.message === "stopped").length, 0);
  const terminal = record("submission-9", "terminal", { phase: "rejected", error: "denied" });
  await page.evaluate((value) => window.fixtureOutbox.savePendingPrompt(value), terminal);
  assert.equal(await page.evaluate(() => window.fixtureOutbox.removeRejectedPendingPrompt("submission-9")), true);
  assert.equal(await page.evaluate(() => window.fixtureOutbox.readPendingPrompt("submission-9")), undefined);
  const retried = { ...stopped, id: "submission-8", cancelRequested: false, command: { ...stopped.command, clientMessageId: "submission-8" } };
  assert.equal((await page.evaluate(value => window.fixtureOutbox.reservePendingPrompt(value), retried)).id, "submission-8");
  assert.equal(await page.evaluate(() => window.fixtureOutbox.readPendingPrompt("submission-7")), undefined);
  assert.equal((await page.evaluate(() => window.fixtureOutbox.submitSavedPrompt("submission-8", { startSaved: true }))).status, "confirmed");
  assert.equal(calls.filter(item => item.message === "stopped").length, 1);
  console.log(JSON.stringify({ fixture: "isolated-browser-prompt-outbox", reloaded: true, duplicateRejected: true, imageBytes: 100_000, lostResponseReconciled: true }));
} finally {
  await browser?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
