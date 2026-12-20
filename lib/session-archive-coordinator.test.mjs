import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import * as path from "node:path";

const source = await readFile(new URL("./session-archive-coordinator.ts", import.meta.url), "utf8");
function fixture({ localStatus = "ready", remoteStatus = "absent", changed = false, childRuntime = false, cancelDuringObservation = false, omitInitialRuntimes = false, pendingRelease = false, blockedReason = "background_retry_requires_confirmation", destination = "archive" } = {}) {
  const initialRuntimes = omitInitialRuntimes ? []
    : localStatus !== "absent" ? [{ sessionId: "parent", location: "local", runtimeGeneration: "local-1" }]
    : remoteStatus === "ready" ? [{ sessionId: "parent", location: "sibling", runtimeGeneration: "remote-1" }] : [];
  let intent = { operationId: "archive-1", deviceId: "device-a", sessionId: "parent", destination, phase: "waiting", revision: 1, initialRuntimes };
  const calls = [];
  let reads = 0, currentLocalStatus = localStatus, localAlive = true, localGeneration = "local-1", hasPendingRelease = pendingRelease;
  const local = localStatus === "absent" ? undefined : {
    sessionId: "parent", sessionFile: "/active/project/parent.jsonl", isAlive: () => localAlive, getRuntimeGeneration: () => localGeneration,
    waitUntilReady: async () => {}, isRunning: () => false, getExecutionState: () => ({ active: false, queuedCount: 0 }),
    hasPendingArchiveRelease: () => hasPendingRelease,
    archiveBarrier: () => ({ runtimeGeneration: localGeneration, execution: { active: false, queuedCount: 0 }, observation: currentLocalStatus === "busy"
      ? { participant: "session-recap-title", status: "busy", kind: "recap", workId: "work-1" }
      : currentLocalStatus === "blocked"
        ? { participant: "session-recap-title", status: "blocked", reason: blockedReason }
        : { participant: "session-recap-title", status: currentLocalStatus } }),
  };
  class ArchiveConflict extends Error {}
  class PathConflict extends Error {}
  const deps = {
    "node:path": path,
    "../bin/session-lifecycle-lease.cjs": {
      acquireSessionLifecycleLease: (_dir, id) => { calls.push(["lease", id]); return () => calls.push(["release", id]); },
      acquireSessionStorageTransition: () => { calls.push("storage"); return () => calls.push("storage-release"); },
    },
    "./state-file-transaction": { acquireStateWriteLock: (file) => { calls.push(["lock", file]); return () => calls.push(["unlock", file]); } },
    "./session-channel-control": {
      controlSiblingArchiveBarrier: async (id) => {
        calls.push(["sibling-barrier", id]);
        if (cancelDuringObservation) intent = { ...intent, phase: "cancelled", revision: intent.revision + 1 };
        if (remoteStatus === "error") throw new Error("timeout");
        if (remoteStatus === "old") throw Object.assign(new Error("old sibling"), { code: "sibling_archive_unsupported" });
        return remoteStatus === "absent" ? { sessionId: id, hadRuntime: false }
          : { sessionId: id, hadRuntime: true, runtimeGeneration: "remote-1", execution: { active: false, queuedCount: 0 }, observation: { participant: "session-recap-title", status: remoteStatus } };
      },
      closeSiblingArchiveRuntimes: async (id, operationId, generations, allowUnready) => { calls.push(["sibling-close", id, operationId, [...generations], Boolean(allowUnready)]); },
    },
    "./session-close": { closeIdleSession: async (id, _path, expected) => calls.push(["close", id, [...expected.generations], Boolean(expected.allowUnreadyBarrier)]) },
    "./subagent-activity": { getSessionBackgroundRunIds: () => [] },
    "./rpc-manager": { getRpcSession: () => local, getRpcSessionTree: () => childRuntime ? [{ sessionId: "unpersisted-child" }] : [] },
    "./session-child-tree": { resolvePiSubagentBundleRoot: (file) => file },
    "./session-archive": {
      SessionArchiveConflictError: ArchiveConflict,
      readNativeSubagentOwner: () => undefined,
      getPiSessionRoots: () => ({ agentDir: "/agent", sessionsDir: "/active", archivedSessionsDir: "/archive", deletedSessionsDir: "/deleted" }),
      readSessionArchiveMembers: () => { reads++; return new Map([["/active/project/parent.jsonl", changed && reads > 1 ? "changed" : "parent"]]); },
      prepareSessionMoveManifest: (sourcePath, targetPath, destination) => { calls.push("manifest"); return { sourcePath, targetPath, destination, members: [], trees: [] }; },
    },
    "./session-reader": { SessionPathConflictError: PathConflict, resolveSessionPath: async () => "/active/project/parent.jsonl" },
    "./activity-events": { emitActivityEvent: () => {} },
    "./session-archive-intent": {
      archiveIntentOwnerStatus: () => "current", readArchiveIntent: () => intent, sessionMoveDestination: () => destination,
      transitionArchiveIntent: async (change) => {
        if (intent.revision !== change.expectedRevision) return null;
        calls.push(["phase", change.phase, change.reason]);
        intent = { ...intent, phase: change.phase, revision: intent.revision + 1, reason: change.reason, ...(change.manifest ? { manifest: change.manifest } : {}) };
        if (change.backgroundWork === null) delete intent.backgroundWork;
        else if (change.backgroundWork !== undefined) intent.backgroundWork = change.backgroundWork;
        if (change.initialRuntimes !== undefined) intent.initialRuntimes = change.initialRuntimes;
        return intent;
      },
    },
    "./session-archive-recovery": { recoverArchiveIntent: async () => calls.push("recover") },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  return { calls, advance: () => mod.exports.advanceArchiveIntent("device-a", "archive-1"), getIntent: () => intent, setIntent: (next) => { intent = next; },
    setLocalStatus: (value) => { currentLocalStatus = value; }, setLocalAlive: (value) => { localAlive = value; }, setLocalGeneration: (value) => { localGeneration = value; },
    setPendingRelease: (value) => { hasPendingRelease = value; } };
}

test("concurrent recovery callers share one coordinator run", async () => {
  const f = fixture();
  await Promise.all([f.advance(), f.advance()]);
  assert.equal(f.getIntent().phase, "moving");
  assert.equal(f.calls.filter((call) => call === "manifest").length, 1);
  assert.equal(f.calls.filter((call) => call === "recover").length, 1);
});

test("active recap keeps the intent waiting without closing the session", async () => {
  const f = fixture({ localStatus: "busy" }); await f.advance();
  assert.equal(f.getIntent().reason, "archive_background_writing");
  assert.equal(f.getIntent().backgroundWork.sessionId, "parent");
  assert.equal(f.getIntent().backgroundWork.workId, "work-1");
  assert.equal(f.getIntent().backgroundWork.kind, "recap");
  assert.ok(typeof f.getIntent().backgroundWork.startedAt === "string");
  assert.ok(!f.calls.some((call) => Array.isArray(call) && call[0] === "close"));
  assert.ok(!f.calls.includes("manifest"));
});

test("an admitted runtime disappearing before its first barrier prunes cleanly and proceeds", async () => {
  const f = fixture();
  f.setLocalAlive(false);
  await f.advance();
  assert.equal(f.getIntent().phase, "moving");
  assert.ok(f.calls.includes("manifest"));
  assert.ok(f.calls.includes("recover"));
});

test("a disappeared or replaced background runtime recovers and continues without blocking", async () => {
  for (const change of ["gone", "replaced"]) {
    const f = fixture({ localStatus: "busy" }); await f.advance();
    if (change === "gone") f.setLocalAlive(false); else { f.setLocalStatus("ready"); f.setLocalGeneration("new-runtime"); }
    await f.advance();
    assert.equal(f.getIntent().phase, "moving");
    assert.equal(f.getIntent().backgroundWork, undefined);
    assert.ok(f.calls.includes("recover"));
  }
});

test("timed-out background work closes the idle runtime safely and continues", async () => {
  const f = fixture({ localStatus: "busy" });
  f.setIntent({
    ...f.getIntent(),
    backgroundWork: { sessionId: "parent", location: "local", runtimeGeneration: "local-1", workId: "work-1", kind: "recap", startedAt: "2020-01-01T00:00:00.000Z" },
  });
  await f.advance();
  assert.equal(f.getIntent().phase, "moving");
  assert.equal(f.getIntent().backgroundWork, undefined);
  assert.deepEqual(f.calls.find((call) => Array.isArray(call) && call[0] === "close"), ["close", "parent", [["parent", "local-1"]], true]);
  assert.ok(f.calls.includes("recover"));
});

test("blocked or incompatible barrier states close the idle runtime instead of trapping in blocked", async () => {
  for (const localStatus of ["blocked", "unavailable"]) {
    const f = fixture({ localStatus });
    await f.advance();
    assert.equal(f.getIntent().phase, "moving");
    assert.deepEqual(f.calls.find((call) => Array.isArray(call) && call[0] === "close"), ["close", "parent", [["parent", "local-1"]], true]);
    assert.ok(f.calls.includes("recover"));
  }
});

test("a pending prior release waits briefly for its background work before proceeding", async () => {
  const f = fixture({ localStatus: "blocked", blockedReason: "another_archive_operation", pendingRelease: true });
  await f.advance();
  assert.equal(f.getIntent().phase, "waiting");
  assert.equal(f.getIntent().reason, "archive_background_writing");
  assert.ok(!f.calls.some((call) => Array.isArray(call) && call[0] === "close"));
  f.setPendingRelease(false);
  f.setLocalStatus("ready");
  await f.advance();
  assert.equal(f.getIntent().phase, "moving");
});

test("duplicate live local and sibling runtimes both close cleanly", async () => {
  const f = fixture({ localStatus: "ready", remoteStatus: "ready" });
  await f.advance();
  assert.equal(f.getIntent().phase, "moving");
  assert.ok(f.calls.some((call) => Array.isArray(call) && call[0] === "close"));
  assert.ok(f.calls.some((call) => Array.isArray(call) && call[0] === "sibling-close"));
});

test("the same background runtime must report ready before its checkpoint is cleared", async () => {
  const f = fixture({ localStatus: "busy" }); await f.advance();
  f.setLocalStatus("ready"); await f.advance();
  assert.equal(f.getIntent().phase, "moving");
  assert.equal(f.getIntent().backgroundWork, undefined);
  assert.ok(f.calls.includes("recover"));
});

test("a delete move uses the same coordinator and records deleted_sessions as its target", async () => {
  const f = fixture({ destination: "delete" }); await f.advance();
  assert.equal(f.getIntent().destination, "delete");
  assert.match(f.getIntent().manifest.targetPath, /[\\/]deleted[\\/]project[\\/]parent\.jsonl$/);
  assert.ok(f.calls.includes("recover"));
});

test("a ready bundle is closed, locked and recorded before recovery moves it", async () => {
  const f = fixture(); await f.advance();
  const close = f.calls.findIndex((call) => Array.isArray(call) && call[0] === "close");
  const lease = f.calls.findIndex((call) => Array.isArray(call) && call[0] === "lease" && call[1] === "parent");
  const moving = f.calls.findIndex((call) => Array.isArray(call) && call[0] === "phase" && call[1] === "moving");
  assert.ok(close >= 0 && close < lease && lease < moving && moving < f.calls.indexOf("recover"));
  assert.equal(f.getIntent().phase, "moving");
  assert.equal(f.getIntent().manifest.targetPath, path.normalize("/archive/project/parent.jsonl"));
});

test("unknown sibling, missing child and cancellation never close the session", async () => {
  for (const [options, reason] of [[{ remoteStatus: "error" }, "archive_coordination_unavailable"], [{ childRuntime: true }, "archive_child_runtime_not_persisted"]]) {
    const f = fixture(options); await f.advance();
    assert.equal(f.getIntent().reason, reason);
    assert.ok(!f.calls.some((call) => Array.isArray(call) && call[0] === "close"));
  }
  const cancelled = fixture({ cancelDuringObservation: true }); await cancelled.advance();
  assert.equal(cancelled.getIntent().phase, "cancelled");
  assert.ok(!cancelled.calls.some((call) => Array.isArray(call) && call[0] === "close"));
});

test("an incompatible sibling leaves an explicit upgrade-required intent", async () => {
  const f = fixture({ remoteStatus: "old" }); await f.advance();
  assert.equal(f.getIntent().phase, "blocked");
  assert.equal(f.getIntent().reason, "archive_sibling_upgrade_required");
  assert.ok(!f.calls.some((call) => Array.isArray(call) && call[0] === "close"));
});

test("a sibling runtime is shut down only after it reports a ready barrier", async () => {
  const f = fixture({ localStatus: "absent", remoteStatus: "ready" }); await f.advance();
  assert.ok(f.calls.some((call) => Array.isArray(call) && call[0] === "sibling-close"));
  assert.equal(f.getIntent().phase, "moving");
});

test("a changed family never gets a move manifest", async () => {
  const f = fixture({ changed: true }); await f.advance();
  assert.equal(f.getIntent().reason, "archive_bundle_changed");
  assert.ok(!f.calls.includes("manifest"));
  assert.ok(!f.calls.includes("recover"));
});

test("observing an unrecorded runtime persists it and proceeds without stalling", async () => {
  const f = fixture({ omitInitialRuntimes: true }); await f.advance();
  assert.equal(f.getIntent().phase, "moving");
  assert.ok(f.calls.includes("recover"));
});

test("a wake-up arriving mid-flight reruns coordination after the active pass finishes", async () => {
  const f = fixture({ localStatus: "busy" });
  const first = f.advance();
  f.setLocalStatus("ready");
  const second = f.advance();
  await Promise.all([first, second]);
  assert.equal(f.getIntent().phase, "moving");
  assert.equal(f.calls.filter((call) => call === "recover").length, 1);
});
