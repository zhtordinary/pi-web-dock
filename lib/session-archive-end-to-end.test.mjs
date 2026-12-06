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

test("restart resumes a known-empty admission but requires review for an unknown paid request", async (t) => {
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
  for (const id of ["known-empty", "unknown-paid"]) {
    const path = join(folder, `${id}.jsonl`);
    writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id, cwd: root, timestamp: "2026-01-01T00:00:00Z" })}\n`);
    const old = new Date(Date.now() - 120_000); utimesSync(path, old, old);
  }
  const modulePath = fileURLToPath(new URL("./session-archive-intent.ts", import.meta.url));
  const reserveAfterRestart = (input) => {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { createJiti } from "jiti";
      const store = await createJiti(${JSON.stringify(import.meta.url)}).import(${JSON.stringify(modulePath)});
      await store.reserveArchiveIntent(${JSON.stringify({ deviceId: "e2e-device", ...input })});
      ${process.platform === "win32" ? "process.exit(0);" : 'process.kill(process.pid, "SIGKILL");'}
    `], { cwd: process.cwd(), encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, HOME: root,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_WEB_CONTROL_RECEIPT_ROOT: process.env.PI_WEB_CONTROL_RECEIPT_ROOT } });
    assert.equal(process.platform === "win32" ? child.status === 0 : child.signal === "SIGKILL", true, child.stderr);
  };
  reserveAfterRestart({ operationId: "empty-operation", sessionId: "known-empty", initialRuntimes: [] });
  reserveAfterRestart({ operationId: "unknown-operation", sessionId: "unknown-paid", initialRuntimes: [{ sessionId: "unknown-paid", location: "local", runtimeGeneration: "previous-runtime" }] });
  await runtime.recoverPendingArchives("e2e-device");
  assert.equal(intents.readArchiveIntent("empty-operation", "e2e-device").phase, "completed");
  const blocked = intents.readArchiveIntent("unknown-operation", "e2e-device");
  assert.equal(blocked.phase, "blocked");
  assert.equal(blocked.reason, "archive_background_result_unknown_after_restart");
  assert.equal(existsSync(join(archivedSessionsDir, "project", "unknown-paid.jsonl")), false);
  const review = await intentRoute.PUT(new Request("http://localhost/api/session-archive-intents", { method: "PUT", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ operationId: blocked.operationId, revision: blocked.revision, confirmation: "unknown-paid-result-reviewed-v1" }) }));
  assert.equal(review.status, 200, await review.clone().text());
  assert.equal(intents.readArchiveIntent("unknown-operation", "e2e-device").manualReviews.length, 1);
  let resumed;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await runtime.recoverPendingArchives("e2e-device");
    resumed = intents.readArchiveIntent("unknown-operation", "e2e-device");
    if (resumed?.phase === "completed" || resumed?.phase === "blocked") break;
    await delay(100);
  }
  assert.equal(resumed?.phase, "completed", resumed?.reason ?? "archive review did not complete");
});
