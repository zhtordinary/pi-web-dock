import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./session-archive-cancel.ts", import.meta.url), "utf8");
function fixture({ phase = "waiting", reason, backgroundWork, initialRuntimes = [], status = "ready", siblingFailure = false, manifest } = {}) {
  let intent = { deviceId: "device-a", operationId: "archive-1", sessionId: "parent", revision: 1, phase, reason, backgroundWork, manifest, initialRuntimes };
  const calls = [];
  const deps = {
    "../bin/session-lifecycle-lease.cjs": { acquireSessionLifecycleLease: () => { calls.push("lease"); return () => calls.push("release"); } },
    "./session-channel-control": { controlSiblingArchiveBarrier: async (id, action) => { calls.push(["sibling", id, action]); if (siblingFailure) throw new Error("timeout"); return { hadRuntime: false }; } },
    "./rpc-manager": { getRpcSession: () => ({ isAlive: () => true, archiveBarrier: (action) => { calls.push(["local", action]); return { observation: { status } }; } }) },
    "./session-archive": { getPiSessionRoots: () => ({ agentDir: "/agent" }), readSessionArchiveMembers: () => new Map([["/active/parent.jsonl", "parent"]]) },
    "./session-reader": { resolveSessionPath: async () => "/active/parent.jsonl" },
    "./activity-events": { emitActivityEvent: () => calls.push("event") },
    "./session-archive-intent": {
      readArchiveIntent: () => intent,
      transitionArchiveIntent: async (input) => { calls.push(["cancel", input.backgroundWork, input.initialRuntimes]); intent = { ...intent, phase: input.phase, revision: intent.revision + 1 }; return intent; },
    },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  return { calls, cancel: (revision = 1) => mod.exports.cancelArchiveIntent("device-a", "archive-1", revision), getIntent: () => intent };
}

test("cancellation succeeds unconditionally before move starts even when background work is busy or unconfirmed", async () => {
  for (const options of [
    {},
    { backgroundWork: { sessionId: "parent", location: "local", runtimeGeneration: "g1", workId: "work-1", kind: "recap" } },
    { status: "busy" },
    { siblingFailure: true },
    { phase: "blocked", reason: "archive_background_result_unknown_after_restart", initialRuntimes: [{ sessionId: "parent", location: "local", runtimeGeneration: "g1" }] },
    { phase: "blocked", reason: "archive_source_unavailable" },
  ]) {
    const f = fixture(options);
    const result = await f.cancel();
    assert.equal(result.intent.phase, "cancelled");
    assert.ok(f.calls.some((call) => Array.isArray(call) && call[0] === "cancel" && call[1] === null && Array.isArray(call[2]) && call[2].length === 0));
    assert.equal(f.calls.at(-1), "release");
  }
});

test("cancellation refuses only started moves and stale revisions", async () => {
  for (const options of [{ phase: "moving", manifest: {} }, { phase: "verifying", manifest: {} }, { phase: "blocked", manifest: {} }]) {
    const f = fixture(options); const result = await f.cancel();
    assert.equal(result.reason, "archive_move_already_started");
    assert.notEqual(f.getIntent().phase, "cancelled");
  }
  const stale = fixture(); assert.equal((await stale.cancel(2)).reason, "archive_revision_changed");
});
