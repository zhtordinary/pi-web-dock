import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const route = await jiti.import("../app/api/sessions/[id]/archive/route.ts");
const archive = await jiti.import("./session-archive.ts");
const intents = await jiti.import("./session-archive-intent.ts");
const runtime = await jiti.import("./session-archive-runtime.ts");
const intentRoute = await jiti.import("../app/api/session-archive-intents/route.ts");
const previewRoute = await jiti.import("../app/api/sessions/[id]/lifecycle-preview/route.ts");

test("real archive admission deduplicates, waits, then verifies the complete session family", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reader-archive-e2e-"));
  const keys = ["PI_CODING_AGENT_DIR", "PI_WEB_CONTROL_RECEIPT_ROOT", "PI_WEB_SESSION_ACTIVITY_CONFIG", "PI_WEB_BOUND_PORT"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEB_CONTROL_RECEIPT_ROOT = join(root, "receipts");
  process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "e2e-device" }, peers: [] });
  delete process.env.PI_WEB_BOUND_PORT;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  });
  const { sessionsDir, archivedSessionsDir } = archive.getPiSessionRoots();
  const parent = join(sessionsDir, "project", "parent.jsonl"), side = join(sessionsDir, "project", "side.jsonl");
  const child = join(sessionsDir, "project", "parent", "run", "session.jsonl"), artifact = join(dirname(child), "artifact.bin");
  const target = join(archivedSessionsDir, "project", "parent.jsonl");
  mkdirSync(dirname(child), { recursive: true });
  mkdirSync(dirname(target), { recursive: true });
  const header = (id, parentSession) => ({ type: "session", version: 3, id, cwd: root, timestamp: "2026-01-01T00:00:00Z", ...(parentSession ? { parentSession } : {}) });
  writeFileSync(parent, `${JSON.stringify(header("parent"))}\n`);
  writeFileSync(side, `${JSON.stringify(header("side", parent))}\n${JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent", createdAt: "2026-01-01T00:00:00Z" } })}\n`);
  writeFileSync(child, `${JSON.stringify(header("child", parent))}\n`);
  writeFileSync(artifact, Buffer.from([0, 1, 2, 255]));
  const old = new Date(Date.now() - 120_000);
  for (const path of [parent, side, child]) utimesSync(path, old, old);
  const submit = operationId => route.POST(new Request("http://localhost/api/sessions/parent/archive", { method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ archived: true, operationId }) }), { params: Promise.resolve({ id: "parent" }) });
  const first = await submit("archive-e2e-1");
  assert.equal(first.status, 202, await first.clone().text());
  assert.equal((await first.json()).intent.phase, "waiting");
  const duplicate = await submit("archive-e2e-2");
  assert.equal(duplicate.status, 202);
  assert.equal((await duplicate.json()).intent.operationId, "archive-e2e-1");
  assert.equal(existsSync(parent), true, "acceptance is not a completed move");
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await runtime.recoverPendingArchives("e2e-device");
    const current = intents.readArchiveIntent("archive-e2e-1", "e2e-device");
    if (current?.phase === "completed" || current?.phase === "blocked") break;
    await delay(50);
  }
  const result = intents.readArchiveIntent("archive-e2e-1", "e2e-device");
  assert.ok(result);
  assert.equal(result.phase, "completed", result.reason ?? "archive did not complete");
  assert.equal(archive.verifyArchiveManifest(result.manifest, "target"), true);
  assert.equal(existsSync(parent), false);
  assert.equal(existsSync(side), false);
  assert.deepEqual(readFileSync(join(dirname(target), "parent", "run", "artifact.bin")), Buffer.from([0, 1, 2, 255]));
  assert.equal((await submit("archive-e2e-1")).status, 200);
});

test("delete moves native subagents and preserves a large independent fork unchanged", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reader-delete-family-e2e-"));
  const keys = ["PI_CODING_AGENT_DIR", "PI_WEB_CONTROL_RECEIPT_ROOT", "PI_WEB_SESSION_ACTIVITY_CONFIG", "PI_WEB_BOUND_PORT"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEB_CONTROL_RECEIPT_ROOT = join(root, "receipts");
  process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "delete-device" }, peers: [] });
  delete process.env.PI_WEB_BOUND_PORT;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  });
  const { sessionsDir, deletedSessionsDir } = archive.getPiSessionRoots();
  const parent = join(sessionsDir, "project", "parent.jsonl");
  const native = join(sessionsDir, "other-project", "native.jsonl");
  const fork = join(sessionsDir, "project", "fork.jsonl");
  mkdirSync(dirname(parent), { recursive: true });
  mkdirSync(dirname(native), { recursive: true });
  const header = (id, parentSession) => ({ type: "session", id, cwd: root, timestamp: "2026-01-01T00:00:00Z", ...(parentSession ? { parentSession } : {}) });
  writeFileSync(parent, `${JSON.stringify(header("delete-family-parent"))}\n`);
  writeFileSync(native, `${JSON.stringify(header("delete-family-native", parent))}\n${JSON.stringify({ type: "custom", customType: "pi-web:subagent", data: { version: 1, parentSessionId: "delete-family-parent", parentSessionPath: parent } })}\n`);
  const forkContent = `${JSON.stringify(header("delete-family-fork", parent))}\n${"x".repeat(17 * 1024 * 1024)}\n`;
  writeFileSync(fork, forkContent);
  const old = new Date(Date.now() - 120_000);
  for (const path of [parent, native, fork]) utimesSync(path, old, old);
  assert.equal(archive.readSessionArchiveMembers(parent, "delete-family-parent").size, 2);
  const preview = await previewRoute.GET(new Request("http://localhost/api/sessions/delete-family-parent/lifecycle-preview", { headers: { host: "localhost" } }), { params: Promise.resolve({ id: "delete-family-parent" }) });
  assert.equal(preview.status, 200, await preview.clone().text());
  assert.deepEqual((await preview.json()).members, ["delete-family-native", "delete-family-parent"]);
  const response = await intentRoute.POST(new Request("http://localhost/api/session-archive-intents", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "delete-family-parent", operationId: "delete-family-e2e", destination: "delete" }),
  }));
  assert.equal(response.status, 202, await response.clone().text());
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await runtime.recoverPendingArchives("delete-device");
    const current = intents.readArchiveIntent("delete-family-e2e", "delete-device");
    if (current?.phase === "completed" || current?.phase === "blocked") break;
    await delay(50);
  }
  const result = intents.readArchiveIntent("delete-family-e2e", "delete-device");
  assert.equal(result?.phase, "completed", result?.reason);
  assert.equal(existsSync(parent), false);
  assert.equal(existsSync(native), false);
  assert.equal(existsSync(join(deletedSessionsDir, "other-project", "native.jsonl")), true);
  assert.equal(readFileSync(fork, "utf8"), forkContent);
  assert.equal(result.manifest.reparentedChildren, undefined);
});

test("restart automatically adopts and completes waiting and legacy non-structural blocked archives", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reader-archive-restart-e2e-"));
  const keys = ["PI_CODING_AGENT_DIR", "PI_WEB_CONTROL_RECEIPT_ROOT", "PI_WEB_SESSION_ACTIVITY_CONFIG", "PI_WEB_BOUND_PORT"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEB_CONTROL_RECEIPT_ROOT = join(root, "receipts");
  process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "e2e-device" }, peers: [] });
  delete process.env.PI_WEB_BOUND_PORT;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  });
  const { sessionsDir, archivedSessionsDir } = archive.getPiSessionRoots();
  const folder = join(sessionsDir, "project"); mkdirSync(folder, { recursive: true });
  for (const id of ["known-empty", "unknown-paid", "legacy-blocked"]) {
    const path = join(folder, `${id}.jsonl`);
    writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id, cwd: root, timestamp: "2026-01-01T00:00:00Z" })}\n`);
    const old = new Date(Date.now() - 120_000); utimesSync(path, old, old);
  }
  const modulePath = fileURLToPath(new URL("./session-archive-intent.ts", import.meta.url));
  const reserveAfterRestart = (input, blockReason) => {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { createJiti } from "jiti";
      const store = await createJiti(${JSON.stringify(import.meta.url)}).import(${JSON.stringify(modulePath)});
      const { intent } = await store.reserveArchiveIntent(${JSON.stringify({ deviceId: "e2e-device", ...input })});
      ${blockReason ? `await store.transitionArchiveIntent({ deviceId: "e2e-device", operationId: intent.operationId, expectedRevision: intent.revision, phase: "blocked", reason: ${JSON.stringify(blockReason)} });` : ""}
      ${process.platform === "win32" ? "process.exit(0);" : 'process.kill(process.pid, "SIGKILL");'}
    `], { cwd: process.cwd(), encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, HOME: root,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_WEB_CONTROL_RECEIPT_ROOT: process.env.PI_WEB_CONTROL_RECEIPT_ROOT } });
    assert.equal(process.platform === "win32" ? child.status === 0 : child.signal === "SIGKILL", true, child.stderr);
  };
  reserveAfterRestart({ operationId: "empty-operation", sessionId: "known-empty", initialRuntimes: [] });
  reserveAfterRestart({ operationId: "unknown-operation", sessionId: "unknown-paid", initialRuntimes: [{ sessionId: "unknown-paid", location: "local", runtimeGeneration: "previous-runtime" }] });
  reserveAfterRestart({ operationId: "legacy-blocked-op", sessionId: "legacy-blocked", initialRuntimes: [{ sessionId: "legacy-blocked", location: "local", runtimeGeneration: "previous-runtime" }] }, "recap_extension_failed_to_load");
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await runtime.recoverPendingArchives("e2e-device");
    if (["empty-operation", "unknown-operation", "legacy-blocked-op"].every((op) => intents.readArchiveIntent(op, "e2e-device")?.phase === "completed")) break;
    await delay(50);
  }
  for (const [op, id] of [["empty-operation", "known-empty"], ["unknown-operation", "unknown-paid"], ["legacy-blocked-op", "legacy-blocked"]]) {
    const result = intents.readArchiveIntent(op, "e2e-device");
    assert.equal(result?.phase, "completed", `${op} stuck: ${result?.reason}`);
    assert.equal(existsSync(join(folder, `${id}.jsonl`)), false);
    assert.equal(existsSync(join(archivedSessionsDir, "project", `${id}.jsonl`)), true);
  }
});

test("cancellation succeeds immediately even while an intent is waiting with background metadata", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reader-archive-cancel-e2e-"));
  const keys = ["PI_CODING_AGENT_DIR", "PI_WEB_CONTROL_RECEIPT_ROOT", "PI_WEB_SESSION_ACTIVITY_CONFIG", "PI_WEB_BOUND_PORT"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEB_CONTROL_RECEIPT_ROOT = join(root, "receipts");
  process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "e2e-device" }, peers: [] });
  delete process.env.PI_WEB_BOUND_PORT;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  });
  const { sessionsDir } = archive.getPiSessionRoots();
  const folder = join(sessionsDir, "project"); mkdirSync(folder, { recursive: true });
  const path = join(folder, "cancel-target.jsonl");
  writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id: "cancel-target", cwd: root, timestamp: "2026-01-01T00:00:00Z" })}\n`);
  const { intent } = await intents.reserveArchiveIntent({ operationId: "cancel-op-1", deviceId: "e2e-device", sessionId: "cancel-target", initialRuntimes: [{ sessionId: "cancel-target", location: "local", runtimeGeneration: "g1" }] });
  const writing = await intents.transitionArchiveIntent({
    deviceId: "e2e-device", operationId: "cancel-op-1", expectedRevision: intent.revision, phase: "waiting", reason: "archive_background_writing",
    backgroundWork: { sessionId: "cancel-target", location: "local", runtimeGeneration: "g1", workId: "w1", kind: "recap" },
  });
  const res = await intentRoute.DELETE(new Request("http://localhost/api/session-archive-intents", {
    method: "DELETE", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ operationId: writing.operationId, revision: writing.revision }),
  }));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json()).intent.phase, "cancelled");
  assert.equal(existsSync(path), true);
});

test("archives a parent and retries a blocked manifest when a side session was already archived", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reader-archive-prearchived-side-e2e-"));
  const keys = ["PI_CODING_AGENT_DIR", "PI_WEB_CONTROL_RECEIPT_ROOT", "PI_WEB_SESSION_ACTIVITY_CONFIG", "PI_WEB_BOUND_PORT"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEB_CONTROL_RECEIPT_ROOT = join(root, "receipts");
  process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "e2e-device" }, peers: [] });
  delete process.env.PI_WEB_BOUND_PORT;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  });
  const { sessionsDir, archivedSessionsDir } = archive.getPiSessionRoots();
  const header = (id, parentSession) => ({ type: "session", version: 3, id, cwd: root, timestamp: "2026-01-01T00:00:00Z", ...(parentSession ? { parentSession } : {}) });
  const sideMeta = (parentSessionId) => ({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId, createdAt: "2026-01-01T00:00:00Z" } });
  const old = new Date(Date.now() - 120_000);

  // Case 1: Fresh archive admission with an already-archived side session.
  const p1 = join(sessionsDir, "project", "p1.jsonl"), s1Active = join(sessionsDir, "project", "p1-side-active.jsonl");
  const s1Archived = join(archivedSessionsDir, "project", "p1-side-archived.jsonl");
  const p1Target = join(archivedSessionsDir, "project", "p1.jsonl");
  mkdirSync(dirname(p1), { recursive: true });
  mkdirSync(dirname(p1Target), { recursive: true });
  writeFileSync(p1, `${JSON.stringify(header("p1"))}\n`);
  writeFileSync(s1Active, `${JSON.stringify(header("s1-active", p1))}\n${JSON.stringify(sideMeta("p1"))}\n`);
  writeFileSync(s1Archived, `${JSON.stringify(header("s1-archived", p1))}\n${JSON.stringify(sideMeta("p1"))}\nkeep\n`);
  for (const file of [p1, s1Active, s1Archived]) utimesSync(file, old, old);
  const res1 = await route.POST(new Request("http://localhost/api/sessions/p1/archive", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ archived: true, operationId: "archive-prearchived-fresh" }),
  }), { params: Promise.resolve({ id: "p1" }) });
  assert.equal(res1.status, 202, await res1.clone().text());
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await runtime.recoverPendingArchives("e2e-device");
    const current = intents.readArchiveIntent("archive-prearchived-fresh", "e2e-device");
    if (current?.phase === "completed" || current?.phase === "blocked") break;
    await delay(50);
  }
  const done1 = intents.readArchiveIntent("archive-prearchived-fresh", "e2e-device");
  assert.equal(done1?.phase, "completed", done1?.reason ?? "fresh archive did not complete");
  assert.equal(existsSync(p1), false);
  assert.equal(existsSync(s1Active), false);
  assert.equal(existsSync(p1Target), true);
  assert.equal(readFileSync(s1Archived, "utf8").includes("keep\n"), true);

  // Case 2: Retrying an existing blocked intent with a persisted manifest converges without SQLite edits.
  const p2 = join(sessionsDir, "project", "p2.jsonl"), s2Active = join(sessionsDir, "project", "p2-side-active.jsonl");
  const s2Archived = join(archivedSessionsDir, "project", "p2-side-archived.jsonl");
  const p2Target = join(archivedSessionsDir, "project", "p2.jsonl");
  writeFileSync(p2, `${JSON.stringify(header("p2"))}\n`);
  writeFileSync(s2Active, `${JSON.stringify(header("s2-active", p2))}\n${JSON.stringify(sideMeta("p2"))}\n`);
  writeFileSync(s2Archived, `${JSON.stringify(header("s2-archived", p2))}\n${JSON.stringify(sideMeta("p2"))}\nkeep2\n`);
  for (const file of [p2, s2Active, s2Archived]) utimesSync(file, old, old);
  const manifest2 = archive.prepareArchiveManifest(p2, p2Target);
  const { intent: reserved2 } = await intents.reserveArchiveIntent({ operationId: "archive-prearchived-retry", deviceId: "e2e-device", sessionId: "p2", initialRuntimes: [] });
  const moving2 = await intents.transitionArchiveIntent({ deviceId: "e2e-device", operationId: reserved2.operationId, expectedRevision: reserved2.revision, phase: "moving", manifest: manifest2 });
  const blocked2 = await intents.transitionArchiveIntent({ deviceId: "e2e-device", operationId: moving2.operationId, expectedRevision: moving2.revision, phase: "blocked", reason: "archive_bundle_partially_moved_or_changed" });
  const retryRes = await intentRoute.PATCH(new Request("http://localhost/api/session-archive-intents", {
    method: "PATCH", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ operationId: blocked2.operationId, revision: blocked2.revision }),
  }));
  assert.equal(retryRes.status, 200, await retryRes.clone().text());
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await runtime.recoverPendingArchives("e2e-device");
    const current = intents.readArchiveIntent("archive-prearchived-retry", "e2e-device");
    if (current?.phase === "completed" || current?.phase === "blocked") break;
    await delay(50);
  }
  const done2 = intents.readArchiveIntent("archive-prearchived-retry", "e2e-device");
  assert.equal(done2?.phase, "completed", done2?.reason ?? "retried archive did not complete");
  assert.equal(existsSync(p2), false);
  assert.equal(existsSync(s2Active), false);
  assert.equal(existsSync(p2Target), true);
  assert.equal(readFileSync(s2Archived, "utf8").includes("keep2\n"), true);
});
