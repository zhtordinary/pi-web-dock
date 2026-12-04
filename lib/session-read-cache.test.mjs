import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, promises as fsPromises, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter, once } from "node:events";
import { channel } from "node:diagnostics_channel";
import { createServer, get } from "node:http";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const {
  OVERSIZED_SESSION_CACHE_TTL_MS,
  getSessionReadAgentContext,
  getSessionReadBranch,
  getSessionReadCustomEntries,
  getSessionReadEntry,
  getSessionReadSnapshot,
  getSessionReadSnapshotAsync,
  getSessionReadTree,
  invalidateSessionReadCache,
  pruneExpiredSessionReadCache,
} = await jiti.import("./session-read-cache.ts");
const { createForegroundHttpYield, registerForegroundHttpPriority } = await jiti.import("./foreground-http-priority.ts");
const { isResumableQuestionAnalysisJob, latestQuestionAnalysisJobs } = await jiti.import("./question-analysis-jobs.ts");

async function holdHttpResponse(t) {
  let accept;
  const accepted = new Promise(resolve => { accept = resolve; });
  const server = createServer((_request, response) => accept(response));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const request = get(`http://127.0.0.1:${server.address().port}/fixture`, response => response.resume());
  request.on("error", () => {});
  const response = await accepted;
  t.after(async () => {
    if (!response.writableEnded) response.end();
    request.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { response, request };
}

function entry(id, parentId, timestamp, message) {
  return JSON.stringify({ type: "message", id, parentId, timestamp, message });
}

test("reuses one parsed snapshot and its derived read models per file version", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-session-read-cache-"));
  const path = join(root, "session.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  writeFileSync(path, [
    JSON.stringify({ type: "session", version: 3, id: "cache-test", timestamp, cwd: root }),
    entry("u1", null, timestamp, { role: "user", content: "hello" }),
    entry("a1", "u1", timestamp, { role: "assistant", content: [{ type: "text", text: "world" }] }),
  ].join("\n") + "\n");
  globalThis.__piSessionReadCache = undefined;
  t.after(() => {
    invalidateSessionReadCache();
    rmSync(root, { recursive: true, force: true });
  });

  const first = getSessionReadSnapshot(path);
  const second = getSessionReadSnapshot(path);

  assert.strictEqual(second, first);
  assert.equal(first.entries.length, 2);
  assert.equal(first.leafId, "a1");
  assert.strictEqual(getSessionReadAgentContext(first), getSessionReadAgentContext(second));
  assert.strictEqual(getSessionReadBranch(first), getSessionReadBranch(second));
  assert.strictEqual(getSessionReadTree(first), getSessionReadTree(second));

  const originalStat = statSync(path);
  // Coarse filesystem clocks stamp writes within one tick identically; wait for
  // the next tick so the rewrite below really carries a newer ctime.
  const tick = join(root, "tick");
  const deadline = Date.now() + 2_000;
  do writeFileSync(tick, ""); while (statSync(tick).ctimeMs <= originalStat.ctimeMs && Date.now() < deadline);
  assert.ok(statSync(tick).ctimeMs > originalStat.ctimeMs, "filesystem ctime did not advance");
  writeFileSync(path, [
    JSON.stringify({ type: "session", version: 3, id: "cache-test", timestamp, cwd: root }),
    entry("u1", null, timestamp, { role: "user", content: "hello" }),
    entry("a1", "u1", timestamp, { role: "assistant", content: [{ type: "text", text: "there" }] }),
  ].join("\n") + "\n");
  // Keep mtime and size unchanged: ctime must still invalidate the snapshot.
  utimesSync(path, originalStat.atime, originalStat.mtime);
  const sameSizeChanged = getSessionReadSnapshot(path);
  assert.notStrictEqual(sameSizeChanged, first);
  assert.equal(sameSizeChanged.entries[0].message.content, "hello");
  assert.equal(sameSizeChanged.entries[1].message.content[0].text, "there");

  appendFileSync(path, `${JSON.stringify({ type: "session_info", id: "info", parentId: "a1", timestamp, name: "renamed" })}\n`);
  const changed = getSessionReadSnapshot(path);
  assert.notStrictEqual(changed, first);
  assert.equal(changed.entries.length, 3);
  assert.equal(changed.name, "renamed");

  invalidateSessionReadCache();
  assert.notStrictEqual(getSessionReadSnapshot(path), changed);
});

test("async secondary reads share one non-blocking snapshot load", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-session-async-cache-"));
  const path = join(root, "session.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  writeFileSync(path, [
    JSON.stringify({ type: "session", version: 3, id: "async-cache-test", timestamp, cwd: root }),
    entry("u1", null, timestamp, { role: "user", content: "hello" }),
  ].join("\n") + "\n");
  globalThis.__piSessionReadCache = undefined;
  globalThis.__piSessionReadInFlight = undefined;
  t.after(() => { invalidateSessionReadCache(); rmSync(root, { recursive: true, force: true }); });
  const [first, second] = await Promise.all([getSessionReadSnapshotAsync(path), getSessionReadSnapshotAsync(path)]);
  assert.strictEqual(first, second);
  assert.equal(first.entries.length, 1);
  assert.equal(first.header?.id, "async-cache-test");
});

test("a cold large-session entry read honors escaped ids and avoids loading the rest of the file", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-session-cold-entry-"));
  const path = join(root, "session.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const MiB = 1024 * 1024;
  const first = entry("target", null, timestamp, { role: "user", content: "first match" });
  writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id: "cold-entry", timestamp, cwd: root })}\n`);
  appendFileSync(path, `${first.replace('"target"', '"\\u0074arget"')}\n`);
  appendFileSync(path, `${entry("target", null, timestamp, { role: "user", content: "duplicate" })}\n`);
  const job = (id, status) => ({ type: "custom", customType: "job-marker", id, parentId: null, timestamp, data: { status } });
  const pendingJob = job("pending", "pending");
  appendFileSync(path, `${JSON.stringify(pendingJob).replace('"job-marker"', '"job-\\u006darker"')}\n`);
  const filler = "x".repeat(MiB);
  for (let index = 0; index < 65; index += 1) {
    appendFileSync(path, `${entry(`filler-${index}`, "target", timestamp, { role: "assistant", content: [{ type: "text", text: filler }] })}\n`);
  }
  assert.ok(statSync(path).size > 64 * MiB);
  globalThis.__piSessionReadAsyncBytes = 0;
  t.after(() => {
    delete globalThis.__piSessionReadAsyncBytes;
    invalidateSessionReadCache();
    rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(await getSessionReadEntry(path, "target"), JSON.parse(first));
  assert.ok(globalThis.__piSessionReadAsyncBytes > 0 && globalThis.__piSessionReadAsyncBytes <= MiB);
  assert.equal(globalThis.__piSessionReadCache.has(path), false);
  const last = entry("last", "filler-64", timestamp, { role: "user", content: "unterminated" });
  appendFileSync(path, last);
  assert.deepEqual(await getSessionReadEntry(path, "last"), JSON.parse(last));
  assert.equal(await getSessionReadEntry(path, "missing"), undefined);
  const completedJob = job("completed", "completed");
  appendFileSync(path, `\n${JSON.stringify(completedJob)}`);
  const boundaryJob = { type: "custom", id: "boundary", parentId: null, timestamp, data: { padding: "" }, customType: "job-marker" };
  const template = JSON.stringify(boundaryJob);
  const literalOffset = template.indexOf('"job-marker"');
  const rowStart = statSync(path).size + 1;
  boundaryJob.data.padding = "x".repeat((MiB - 4 - (rowStart + literalOffset) % MiB + MiB) % MiB);
  const boundary = JSON.stringify(boundaryJob);
  assert.equal((rowStart + boundary.indexOf('"job-marker"')) % MiB, MiB - 4, "the custom type crosses a read block");
  appendFileSync(path, `\n${boundary}`);
  let decodedBytes = 0;
  const decode = StringDecoder.prototype.write;
  t.mock.method(StringDecoder.prototype, "write", function (chunk) { decodedBytes += chunk.length; return decode.call(this, chunk); });
  globalThis.__piSessionReadAsyncBytes = 0;
  assert.deepEqual(await getSessionReadCustomEntries(path, "job-marker"), [pendingJob, completedJob, boundaryJob]);
  assert.equal(decodedBytes, 0, "selective scanning does not decode unrelated transcript chunks");
  assert.equal(globalThis.__piSessionReadAsyncBytes, statSync(path).size, "one scan without constructing a full snapshot");
  assert.equal(globalThis.__piSessionReadCache.has(path), false);

  // Start a foreground reader while the recovery scan is already in progress.
  // It must reuse the resulting snapshot, not scan the full file again.
  const open = fsPromises.open.bind(fsPromises);
  let foreground;
  let hooked = false;
  t.mock.method(fsPromises, "open", async (...args) => {
    const handle = await open(...args);
    if (args[0] !== path || hooked) return handle;
    hooked = true;
    const read = handle.read.bind(handle);
    t.mock.method(handle, "read", async (...args) => {
      const block = await read(...args);
      foreground ??= getSessionReadSnapshotAsync(path);
      return block;
    });
    return handle;
  });
  globalThis.__piSessionReadAsyncBytes = 0;
  assert.deepEqual(await getSessionReadCustomEntries(path, "job-marker"), [pendingJob, completedJob, boundaryJob]);
  assert.equal((await foreground).entries.at(-1).id, "boundary");
  assert.equal(globalThis.__piSessionReadAsyncBytes, statSync(path).size + MiB, "recovery consumed only one chunk before joining");
});

test("startup recovery yields to foreground HTTP without starving on a long response", async (t) => {
  registerForegroundHttpPriority();
  registerForegroundHttpPriority();
  const root = mkdtempSync(join(tmpdir(), "pi-web-session-recovery-priority-"));
  const path = join(root, "session.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const pending = {
    type: "custom", customType: "question-terminology", id: "pending", parentId: null, timestamp,
    data: { version: 1, jobId: "job", targetEntryId: "user", status: "pending", question: "fixture", mode: "question", model: { provider: "fixture", modelId: "fixture" }, priorContext: "", requestedAt: 1 },
  };
  writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id: "priority", timestamp, cwd: root })}\n${JSON.stringify(pending)}\n`);
  invalidateSessionReadCache();
  globalThis.__piSessionReadAsyncBytes = 0;
  t.after(() => { delete globalThis.__piSessionReadAsyncBytes; invalidateSessionReadCache(); rmSync(root, { recursive: true, force: true }); });

  const { response: first } = await holdHttpResponse(t);
  const { response: second } = await holdHttpResponse(t);
  let opened;
  const openReached = new Promise(resolve => { opened = resolve; });
  let readStarted = false;
  const open = fsPromises.open.bind(fsPromises);
  t.mock.method(fsPromises, "open", async (...args) => {
    const handle = await open(...args);
    if (args[0] === path) {
      const read = handle.read.bind(handle);
      t.mock.method(handle, "read", async (...readArgs) => { readStarted = true; return read(...readArgs); });
      opened();
    }
    return handle;
  });
  const recovery = getSessionReadCustomEntries(path, "question-terminology");
  await openReached;
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(readStarted, false, "recovery waits for active HTTP requests");
  first.end();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(readStarted, false, "one response closing must not release another");
  second.end();
  assert.deepEqual(await recovery, [pending]);
  assert.equal(globalThis.__piSessionReadAsyncBytes, statSync(path).size);
  assert.equal(latestQuestionAnalysisJobs([pending]).filter(isResumableQuestionAnalysisJob).length, 1);

  const { response: stream } = await holdHttpResponse(t);
  globalThis.__piSessionReadAsyncBytes = 0;
  let timeout;
  try {
    const resumed = await Promise.race([
      getSessionReadCustomEntries(path, "question-terminology"),
      new Promise((_resolve, reject) => { timeout = setTimeout(() => reject(new Error("recovery starved behind a long HTTP response")), 4_000); }),
    ]);
    assert.deepEqual(resumed, [pending]);
    assert.equal(stream.writableEnded, false, "bounded priority does not wait forever for a stream");
    assert.equal(globalThis.__piSessionReadAsyncBytes, statSync(path).size);
  } finally {
    clearTimeout(timeout);
    stream.end();
  }
});

test("background reads wait through a short idle gap after the response ends", async (t) => {
  registerForegroundHttpPriority();
  let now = 10;
  t.mock.method(performance, "now", () => now);
  const response = new EventEmitter();
  channel("http.server.request.start").publish({ response });
  response.emit("finish");
  const yieldToForeground = createForegroundHttpYield();
  let released = false;
  const waiting = yieldToForeground().then(() => { released = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(released, false, "recovery does not overlap the tail of a completed response");
  now += 51;
  await waiting;
  assert.equal(globalThis.__piForegroundHttpState.waiters.size, 0);
});

test("repeated short idle gaps cannot starve background reads", async (t) => {
  registerForegroundHttpPriority();
  let now = 1;
  t.mock.method(performance, "now", () => now);
  const events = channel("http.server.request.start");
  const burst = () => { const response = new EventEmitter(); events.publish({ response }); response.emit("finish"); };
  burst();
  let released = false;
  const waiting = createForegroundHttpYield()().then(() => { released = true; });
  for (let i = 0; i < 3; i++) {
    now += 400;
    burst();
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await waiting;
  assert.equal(released, true);
  assert.equal(globalThis.__piForegroundHttpState.waiters.size, 0);
});

test("a new foreground request regains priority after the previous busy period ends", async (t) => {
  registerForegroundHttpPriority();
  const { response: first } = await holdHttpResponse(t);
  const yieldToForeground = createForegroundHttpYield();
  await yieldToForeground();
  const finished = once(first, "finish");
  first.end();
  await finished;
  const { response: second } = await holdHttpResponse(t);
  let released = false;
  const waiting = yieldToForeground().then(() => { released = true; });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(released, false, "a later request starts a fresh bounded priority window");
  second.end();
  await waiting;
  assert.equal(released, true);
});

test("priority resets when a request finishes and another begins before the waiter resumes", async (t) => {
  registerForegroundHttpPriority();
  let now = 1;
  t.mock.method(performance, "now", () => now);
  const events = channel("http.server.request.start");
  const first = new EventEmitter();
  const second = new EventEmitter();
  const yieldToForeground = createForegroundHttpYield();
  events.publish({ response: first });
  let released = false;
  const waiting = yieldToForeground().then(() => { released = true; });
  now = 1_000;
  first.emit("finish");
  events.publish({ response: second });
  try {
    await Promise.resolve();
    now = 1_002;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(released, false, "the replacement request must receive a fresh budget");
  } finally {
    second.emit("close");
    await waiting;
  }
  assert.equal(second.listenerCount("finish"), 0);
  assert.equal(second.listenerCount("close"), 0);
});

test("client disconnect releases a waiting recovery", async (t) => {
  registerForegroundHttpPriority();
  const { response, request } = await holdHttpResponse(t);
  const yieldToForeground = createForegroundHttpYield();
  const waiting = yieldToForeground();
  const closed = once(response, "close");
  request.destroy();
  await closed;
  await waiting;
  assert.equal(globalThis.__piForegroundHttpState.requests.has(response), false);
  assert.equal(globalThis.__piForegroundHttpState.waiters.size, 0);
});

test("branch-derived reads follow the resolved leaf, not a metadata-only offshoot", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-session-read-stale-leaf-"));
  const path = join(root, "session.jsonl");
  const at = (minute) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
  const custom = (id, parentId, minute, customType = "plan-mode-state") =>
    JSON.stringify({ type: "custom", customType, id, parentId, timestamp: at(minute), data: {} });
  writeFileSync(path, [
    JSON.stringify({ type: "session", version: 3, id: "stale-leaf", timestamp: at(0), cwd: root }),
    entry("u1", null, at(1), { role: "user", content: "first question" }),
    entry("a1", "u1", at(2), { role: "assistant", content: [{ type: "text", text: "first answer" }] }),
    // Fork right after the shared prefix: the main line continues below, while
    // a stale writer keeps appending metadata under the abandoned offshoot.
    custom("main1", "a1", 3),
    custom("side1", "a1", 4),
    entry("u2", "main1", at(5), { role: "user", content: "latest question" }),
    entry("a2", "u2", at(6), { role: "assistant", content: [{ type: "text", text: "latest answer" }] }),
    custom("recap2", "a2", 7, "session-recap-title:result"),
    custom("side2", "side1", 8),
    custom("side3", "side2", 9),
  ].join("\n") + "\n");
  globalThis.__piSessionReadCache = undefined;
  t.after(() => {
    invalidateSessionReadCache();
    rmSync(root, { recursive: true, force: true });
  });

  const snapshot = getSessionReadSnapshot(path);
  // The physical last line belongs to the metadata-only offshoot.
  assert.equal(snapshot.entries.at(-1).id, "side3");
  assert.equal(snapshot.leafId, "recap2", "the branch carrying real conversation wins");

  const branchIds = getSessionReadBranch(snapshot).map((item) => item.id);
  assert.deepEqual(branchIds, ["u1", "a1", "main1", "u2", "a2", "recap2"]);

  // Agent context comes from the same leaf, so it must not answer from the
  // metadata-only offshoot either.
  const contextUsers = getSessionReadAgentContext(snapshot).messages
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : ""));
  assert.deepEqual(contextUsers, ["first question", "latest question"]);
});

test("keeps the latest conversation branch when its leaf is a metadata entry", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-session-read-current-metadata-"));
  const path = join(root, "session.jsonl");
  const at = (minute) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
  const sessionInfo = (id, parentId, minute) =>
    JSON.stringify({ type: "session_info", id, parentId, timestamp: at(minute), name: "current" });
  writeFileSync(path, [
    JSON.stringify({ type: "session", version: 3, id: "current-metadata", timestamp: at(0), cwd: root }),
    entry("u1", null, at(1), { role: "user", content: "root question" }),
    entry("a1", "u1", at(2), { role: "assistant", content: [{ type: "text", text: "root answer" }] }),
    entry("oldQ", "a1", at(3), { role: "user", content: "older branch" }),
    entry("oldA", "oldQ", at(4), { role: "assistant", content: [{ type: "text", text: "older answer" }] }),
    entry("newQ", "a1", at(5), { role: "user", content: "current branch" }),
    entry("newA", "newQ", at(6), { role: "assistant", content: [{ type: "text", text: "current answer" }] }),
    sessionInfo("currentInfo", "newA", 7),
  ].join("\n") + "\n");
  globalThis.__piSessionReadCache = undefined;
  t.after(() => {
    invalidateSessionReadCache();
    rmSync(root, { recursive: true, force: true });
  });

  const snapshot = getSessionReadSnapshot(path);
  assert.equal(snapshot.entries.at(-1).id, "currentInfo");
  assert.equal(snapshot.leafId, "currentInfo", "metadata appended to the latest conversation branch must not switch to an older sibling");
  assert.deepEqual(getSessionReadBranch(snapshot).map((item) => item.id), ["u1", "a1", "newQ", "newA", "currentInfo"]);
});

test("among real conversation branches, the timeline-latest one is the current branch", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-session-read-latest-branch-"));
  const path = join(root, "session.jsonl");
  const at = (minute) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
  const custom = (id, parentId, minute, customType) =>
    JSON.stringify({ type: "custom", customType, id, parentId, timestamp: at(minute), data: {} });
  writeFileSync(path, [
    JSON.stringify({ type: "session", version: 3, id: "latest-branch", timestamp: at(0), cwd: root }),
    entry("u1", null, at(1), { role: "user", content: "root question" }),
    entry("a1", "u1", at(2), { role: "assistant", content: [{ type: "text", text: "root answer" }] }),
    // An older abandoned branch is written first...
    entry("oldQ", "a1", at(3), { role: "user", content: "abandoned question" }),
    entry("oldA", "oldQ", at(4), { role: "assistant", content: [{ type: "text", text: "abandoned answer" }] }),
    // ...then the branch the session actually continued on.
    entry("newQ", "a1", at(5), { role: "user", content: "current question" }),
    entry("newA", "newQ", at(6), { role: "assistant", content: [{ type: "text", text: "current answer" }] }),
    // A stale writer keeps appending metadata to the abandoned branch, making
    // it both the file's physical last line and the earliest-written sibling.
    custom("stale1", "oldA", 7, "plan-mode-state"),
    custom("stale2", "stale1", 8, "plan-mode-state"),
  ].join("\n") + "\n");
  globalThis.__piSessionReadCache = undefined;
  t.after(() => {
    invalidateSessionReadCache();
    rmSync(root, { recursive: true, force: true });
  });

  const snapshot = getSessionReadSnapshot(path);
  assert.equal(snapshot.entries.at(-1).id, "stale2");
  assert.equal(snapshot.leafId, "newA", "the latest conversation branch wins, not the first written sibling");
  assert.deepEqual(getSessionReadBranch(snapshot).map((item) => item.id), ["u1", "a1", "newQ", "newA"]);
  const contextUsers = getSessionReadAgentContext(snapshot).messages
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : ""));
  assert.deepEqual(contextUsers, ["root question", "current question"]);
});


test("an unknown dialogue timestamp cannot outrank a known conversation when resolving a metadata offshoot", t => {
  const root = mkdtempSync(join(tmpdir(), "reader-known-conversation-time-"));
  const file = join(root, "session.jsonl");
  const at = minute => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
  writeFileSync(file, [
    JSON.stringify({ type: "session", version: 3, id: "known-dialogue", timestamp: at(0), cwd: root }),
    entry("u1", null, at(1), { role: "user", content: "root" }),
    entry("a1", "u1", at(2), { role: "assistant", content: [{ type: "text", text: "root answer" }] }),
    entry("unknown", "a1", "not-a-time", { role: "user", content: "unknown timestamp branch" }),
    entry("known", "a1", at(5), { role: "user", content: "known timestamp branch" }),
    JSON.stringify({ type: "custom", id: "metadata", parentId: "a1", timestamp: at(6), customType: "plan-mode-state", data: {} }),
  ].join("\n") + "\n");
  t.after(() => { invalidateSessionReadCache(file); rmSync(root, { recursive: true, force: true }); });
  const snapshot = getSessionReadSnapshot(file);
  assert.ok(snapshot.entries.some(value => value.id === "unknown"));
  assert.equal(snapshot.leafId, "known");
});

test("oversized sessions share one active TTL-bounded snapshot, reuse appended prefixes, and evict on replacement or expiry", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-session-read-oversized-"));
  const fileA = join(root, "oversized-a.jsonl");
  const fileB = join(root, "oversized-b.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  // Cover both oversized triggers: >64 MiB raw size (fileA) and >42.67 MiB estimated 3x size (fileB).
  const writeOversized = (path, id, chunkLength) => {
    const header = JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: root });
    const chunkText = "x".repeat(chunkLength);
    const rows = [header];
    for (let i = 0; i < 100; i += 1) {
      rows.push(entry(`e${i}`, i === 0 ? null : `e${i - 1}`, timestamp, { role: "user", content: chunkText }));
    }
    writeFileSync(path, rows.join("\n") + "\n");
  };
  writeOversized(fileA, "oversized-a", 680_000);
  writeOversized(fileB, "oversized-b", 480_000);
  assert.ok(statSync(fileA).size > 64 * 1024 * 1024);
  assert.ok(statSync(fileB).size > 44 * 1024 * 1024 && statSync(fileB).size < 64 * 1024 * 1024);
  invalidateSessionReadCache();
  t.after(() => {
    invalidateSessionReadCache();
    rmSync(root, { recursive: true, force: true });
  });

  const firstA = getSessionReadSnapshot(fileA);
  assert.strictEqual(getSessionReadSnapshot(fileA), firstA, "repeated reads of an active oversized session must hit cache");
  assert.equal(globalThis.__piSessionReadCache.get(fileA)?.oversized, true);

  // Appending reuses the parsed prefix instead of re-parsing the entire oversized file.
  appendFileSync(fileA, entry("tail", "e99", timestamp, { role: "user", content: "appended" }) + "\n");
  const appendedA = getSessionReadSnapshot(fileA);
  assert.notStrictEqual(appendedA, firstA);
  assert.strictEqual(appendedA.entries[0], firstA.entries[0], "oversized append must reuse committed prefix entries");
  assert.equal(appendedA.entries.at(-1).id, "tail");

  // Opening a second oversized session immediately evicts the previous oversized slot.
  const firstB = getSessionReadSnapshot(fileB);
  assert.equal(globalThis.__piSessionReadCache.has(fileA), false, "at most one oversized snapshot may remain resident");
  assert.strictEqual(getSessionReadSnapshot(fileB), firstB);

  // Idle TTL expiry drops the oversized snapshot cleanly.
  assert.equal(pruneExpiredSessionReadCache(Date.now() + OVERSIZED_SESSION_CACHE_TTL_MS + 10), 1);
  assert.equal(globalThis.__piSessionReadCache.has(fileB), false);
});
