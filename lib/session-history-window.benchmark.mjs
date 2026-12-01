// Debian-only isolated benchmark. It creates a synthetic 150 MiB+ JSONL file in
// tmpdir and never resolves or opens a user session path.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, fsCache: false });
const cache = await jiti.import("./session-read-cache.ts");
const asyncSnapshotReader = typeof cache.getSessionReadSnapshotAsync === "function" ? cache.getSessionReadSnapshotAsync : null;
const history = await jiti.import("./session-history.ts");
let tailReader;
try { tailReader = await jiti.import("./session-tail-reader.ts"); } catch { tailReader = null; }
const timestamp = "2026-01-01T00:00:00.000Z";
const root = mkdtempSync(join(tmpdir(), "reader-large-history-benchmark-"));
const file = join(root, "synthetic-150mb.jsonl");

function row(id, parentId, role, text) {
  return JSON.stringify({
    type: "message", id, parentId, timestamp,
    message: role === "user"
      ? { role, content: text }
      : { role, content: [{ type: "text", text }], provider: "fixture", model: "fixture-model", stopReason: "stop" },
  }) + "\n";
}

function createFixture() {
  const chunk = "tool-output-" + "x".repeat(250_000);
  const pieces = [JSON.stringify({ type: "session", version: 3, id: "synthetic-150mb", timestamp, cwd: root }) + "\n"];
  let parent = null;
  for (let turn = 0; turn < 650; turn += 1) {
    const question = `q${turn}`;
    pieces.push(row(question, parent, "user", `question ${turn}`));
    const answer = `a${turn}`;
    pieces.push(row(answer, question, "assistant", `${chunk}-${turn}`));
    parent = answer;
  }
  writeFileSync(file, pieces.join(""));
  assert.ok(statSync(file).size >= 150 * 1024 * 1024, `fixture is only ${statSync(file).size} bytes`);
}

function sourceIdentity() {
  const sourceSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  let productionSha = null;
  try { productionSha = execFileSync("git", ["rev-parse", "HEAD^"], { encoding: "utf8" }).trim(); } catch {}
  return { sourceSha, productionSha };
}

function cpuCounter() {
  return typeof process.threadCpuUsage === "function" ? process.threadCpuUsage() : process.cpuUsage();
}

function cpuDelta(start) {
  const current = cpuCounter();
  return current.user - start.user + current.system - start.system;
}

function installCounters() {
  const fs = process.getBuiltinModule("node:fs");
  const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
  const originalReadSync = fs.readSync;
  const originalParse = JSON.parse;
  const counters = { readBytes: 0, parsedRows: 0, parseCpuUs: 0 };
  fs.readSync = (...args) => {
    const count = originalReadSync(...args);
    counters.readBytes += count;
    return count;
  };
  syncBuiltinESMExports();
  JSON.parse = (...args) => {
    const started = cpuCounter();
    try { return originalParse(...args); }
    finally {
      counters.parseCpuUs += cpuDelta(started);
      counters.parsedRows += 1;
    }
  };
  return {
    counters,
    remove() {
      fs.readSync = originalReadSync;
      syncBuiltinESMExports();
      JSON.parse = originalParse;
    },
  };
}

async function runOperation(mode) {
  cache.invalidateSessionReadCache();
  tailReader?.invalidateSessionTailReadCache();
  global.gc?.();
  const heapStart = process.memoryUsage().heapUsed;
  let heapPeak = heapStart;
  globalThis.__piSessionReadAsyncBytes = 0;
  const counterState = installCounters();
  const { counters, remove: removeCounters } = counterState;
  const cpuStart = cpuCounter();
  const started = performance.now();
  let eventLoopTicks = 0;
  let maxEventLoopDelayMs = 0;
  let usedAsyncSnapshotReader = false;
  let lastHeartbeat = started;
  const heartbeat = setInterval(() => {
    const now = performance.now();
    eventLoopTicks += 1;
    maxEventLoopDelayMs = Math.max(maxEventLoopDelayMs, now - lastHeartbeat - 10);
    lastHeartbeat = now;
  }, 10);
  heartbeat.unref?.();
  try {
    if (mode === "tail") {
      assert.ok(tailReader, "tail reader is required for optimized mode");
      const tail = await tailReader.getSessionHistoryTailRead(file);
      counters.readBytes = Math.max(counters.readBytes, tail.readBytes);
      const projection = history.createHistoryProjection(tail.entries, {
        sessionId: "synthetic-150mb", currentLeafId: tail.effectiveLeafId, cwd: root,
        physicalOrdinalBase: tail.physicalOrdinalBase, firstUserEntryIdOverride: tail.firstUserEntryId,
        nodeCountOverride: tail.nodeCount, totalMessagesOverride: tail.totalMessages,
        displayInputsOverride: tail.displayInputs, clientMessageIdsOverride: tail.clientMessageIds,
        sourceRevision: JSON.stringify(["tail", tail.fileSize, tail.fileMtimeMs, tail.fileCtimeMs]),
        partial: { beforeEntryId: tail.beforeEntryId, totalMessages: tail.totalMessages, atEnd: true },
      });
      const page = history.getHistoryWindow(projection);
      assert.ok(page.items.length > 0);
    } else {
      usedAsyncSnapshotReader = mode === "async-full" && asyncSnapshotReader !== null;
      const snapshot = usedAsyncSnapshotReader
        ? await asyncSnapshotReader(file)
        : cache.getSessionReadSnapshot(file);
      const projection = history.createHistoryProjection(snapshot.entries, {
        sessionId: "synthetic-150mb", currentLeafId: snapshot.leafId, cwd: root,
      });
      const page = history.getHistoryWindow(projection);
      assert.ok(page.items.length > 0);
    }
    heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
  } finally {
    clearInterval(heartbeat);
    removeCounters();
  }
  const elapsedMs = performance.now() - started;
  const cpuUs = cpuDelta(cpuStart);
  const gcStarted = performance.now();
  global.gc?.();
  const gcElapsedMs = performance.now() - gcStarted;
  const totalCpuUs = cpuDelta(cpuStart);
  return {
    name: mode === "tail" ? "optimized-bounded-tail-window" : mode === "async-full" ? "async-full-snapshot" : "baseline-full-snapshot",
    mode,
    fileBytes: statSync(file).size,
    readBytes: usedAsyncSnapshotReader ? globalThis.__piSessionReadAsyncBytes : counters.readBytes,
    parsedRows: counters.parsedRows,
    cpuUs,
    parseCpuUs: counters.parseCpuUs,
    elapsedMs,
    gcElapsedMs,
    totalElapsedMs: elapsedMs + gcElapsedMs,
    gcCpuUs: totalCpuUs - cpuUs,
    cpuMetric: typeof process.threadCpuUsage === "function" ? "threadCpuUs" : "processCpuUs",
    heapStart,
    heapPeak,
    heapRetained: process.memoryUsage().heapUsed,
    actualConcurrency: false,
    requestCount: 1,
    eventLoopTicks,
    maxEventLoopDelayMs,
  };
}

const workerSource = `
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
(async () => {
  const { createJiti } = await import("jiti");
  const jiti = createJiti(workerData.entryUrl, { alias: { "@": process.cwd() }, fsCache: false });
  const cache = await jiti.import("./session-read-cache.ts");
  const history = await jiti.import("./session-history.ts");
  let tailReader;
  try { tailReader = await jiti.import("./session-tail-reader.ts"); } catch { tailReader = null; }
  const fs = process.getBuiltinModule("node:fs");
  const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
  const originalReadSync = fs.readSync;
  const originalParse = JSON.parse;
  const cpuCounter = () => typeof process.threadCpuUsage === "function" ? process.threadCpuUsage() : process.cpuUsage();
  const cpuDelta = start => { const now = cpuCounter(); return now.user - start.user + now.system - start.system; };
  const counters = { readBytes: 0, parsedRows: 0, parseCpuUs: 0 };
  fs.readSync = (...args) => { const count = originalReadSync(...args); counters.readBytes += count; return count; };
  syncBuiltinESMExports();
  JSON.parse = (...args) => {
    const started = cpuCounter();
    try { return originalParse(...args); }
    finally { counters.parseCpuUs += cpuDelta(started); counters.parsedRows += 1; }
  };
  cache.invalidateSessionReadCache();
  tailReader?.invalidateSessionTailReadCache();
  global.gc?.();
  const heapStart = process.memoryUsage().heapUsed;
  let heapPeak = heapStart;
  const cpuStart = cpuCounter();
  const started = performance.now();
  try {
    if (workerData.mode === "tail") {
      const tail = await tailReader.getSessionHistoryTailRead(workerData.file);
      counters.readBytes = Math.max(counters.readBytes, tail.readBytes);
      const projection = history.createHistoryProjection(tail.entries, { sessionId: "synthetic-150mb", currentLeafId: tail.effectiveLeafId, cwd: workerData.root, physicalOrdinalBase: tail.physicalOrdinalBase, firstUserEntryIdOverride: tail.firstUserEntryId, nodeCountOverride: tail.nodeCount, totalMessagesOverride: tail.totalMessages, displayInputsOverride: tail.displayInputs, clientMessageIdsOverride: tail.clientMessageIds, sourceRevision: JSON.stringify(["tail", tail.fileSize, tail.fileMtimeMs, tail.fileCtimeMs]), partial: { beforeEntryId: tail.beforeEntryId, totalMessages: tail.totalMessages, atEnd: true } });
      assertPage(history.getHistoryWindow(projection));
    } else {
      const snapshot = cache.getSessionReadSnapshot(workerData.file);
      const projection = history.createHistoryProjection(snapshot.entries, { sessionId: "synthetic-150mb", currentLeafId: snapshot.leafId, cwd: workerData.root });
      assertPage(history.getHistoryWindow(projection));
    }
    heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
  } finally {
    fs.readSync = originalReadSync; syncBuiltinESMExports(); JSON.parse = originalParse;
  }
  const elapsedMs = performance.now() - started;
  const cpuUs = cpuDelta(cpuStart);
  const gcStarted = performance.now();
  global.gc?.();
  const gcElapsedMs = performance.now() - gcStarted;
  const totalCpuUs = cpuDelta(cpuStart);
  parentPort.postMessage({ name: workerData.mode === "tail" ? "optimized-bounded-tail-window" : "baseline-full-snapshot", mode: workerData.mode, fileBytes: process.getBuiltinModule("node:fs").statSync(workerData.file).size, readBytes: counters.readBytes, parsedRows: counters.parsedRows, cpuUs, parseCpuUs: counters.parseCpuUs, elapsedMs, gcElapsedMs, totalElapsedMs: elapsedMs + gcElapsedMs, gcCpuUs: totalCpuUs - cpuUs, cpuMetric: typeof process.threadCpuUsage === "function" ? "threadCpuUs" : "processCpuUs", heapStart, heapPeak, heapRetained: process.memoryUsage().heapUsed, actualConcurrency: true, requestCount: 1 });
})().catch(error => { parentPort.postMessage({ error: String(error?.stack || error) }); process.exitCode = 1; });
function assertPage(page) { if (!page.items.length) throw new Error("empty history page"); }
`;

function runConcurrent(mode) {
  const started = performance.now();
  return Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const worker = new Worker(workerSource, { eval: true, workerData: { file, root, mode, entryUrl: import.meta.url } });
    worker.once("message", value => value?.error ? reject(new Error(value.error)) : resolve(value));
    worker.once("error", reject);
  }))).then(samples => {
    const first = samples[0];
    return {
      name: mode === "tail" ? "concurrent-bounded-tail-window" : "concurrent-full-snapshot",
      mode,
      fileBytes: first.fileBytes,
      readBytes: samples.reduce((total, sample) => total + sample.readBytes, 0),
      parsedRows: samples.reduce((total, sample) => total + sample.parsedRows, 0),
      cpuUs: samples.reduce((total, sample) => total + sample.cpuUs, 0),
      parseCpuUs: samples.reduce((total, sample) => total + sample.parseCpuUs, 0),
      elapsedMs: performance.now() - started,
      heapStart: samples.reduce((total, sample) => total + sample.heapStart, 0),
      heapPeak: samples.reduce((total, sample) => total + sample.heapPeak, 0),
      heapRetained: samples.reduce((total, sample) => total + sample.heapRetained, 0),
      actualConcurrency: samples.every(sample => sample.actualConcurrency === true),
      requestCount: samples.length,
      workerSamples: samples,
    };
  });
}

try {
  createFixture();
  const fileBytes = statSync(file).size;
  const baseline = await runOperation("full");
  const asyncFull = await runOperation("async-full");
  const baselineConcurrent = await runConcurrent("full");
  const optimized = tailReader ? await runOperation("tail") : null;
  const concurrent = tailReader ? await runConcurrent("tail") : baselineConcurrent;
  console.log(JSON.stringify({
    schemaVersion: 2,
    sourceIdentity: sourceIdentity(),
    productionPath: tailReader ? "bounded-tail" : "full-snapshot-only",
    fileBytes,
    baseline,
    asyncFull,
    baselineConcurrent,
    optimized,
    concurrent,
    reductions: optimized ? {
      parsedRows: baseline.parsedRows - optimized.parsedRows,
      readBytes: baseline.readBytes - optimized.readBytes,
      elapsedMs: baseline.elapsedMs - optimized.elapsedMs,
      concurrentReadBytes: baselineConcurrent.readBytes - concurrent.readBytes,
      concurrentParsedRows: baselineConcurrent.parsedRows - concurrent.parsedRows,
    } : null,
  }));
} finally {
  cache.invalidateSessionReadCache();
  tailReader?.invalidateSessionTailReadCache();
  rmSync(root, { recursive: true, force: true });
}
