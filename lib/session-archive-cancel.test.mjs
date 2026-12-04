import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./session-archive-cancel.ts", import.meta.url), "utf8");
function fixture({ phase = "waiting", reason, backgroundWork, status = "ready", siblingFailure = false, manifest } = {}) {
  let intent = { deviceId: "device-a", operationId: "archive-1", sessionId: "parent", revision: 1, phase, reason, backgroundWork, manifest, initialRuntimes: [] };
  const calls = [];
  const deps = {
    "../bin/session-lifecycle-lease.cjs": { acquireSessionLifecycleLease: () => { calls.push("lease"); return () => calls.push("release"); } },
    "./session-channel-control": { controlSiblingArchiveBarrier: async () => { if (siblingFailure) throw new Error("timeout"); return { hadRuntime: false }; } },
    "./rpc-manager": { getRpcSession: () => ({ isAlive: () => true, archiveBarrier: () => ({ observation: { status } }) }), getRpcSessionTree: () => [] },
    "./session-archive": { getPiSessionRoots: () => ({ agentDir: "/agent" }), readSessionArchiveMembers: () => new Map([["/active/parent.jsonl", "parent"]]) },
    "./session-reader": { resolveSessionPath: async () => "/active/parent.jsonl" },
    "./activity-events": { emitActivityEvent: () => calls.push("event") },
    "./session-archive-intent": {
      readArchiveIntent: () => intent,
      transitionArchiveIntent: async (input) => { calls.push("cancel"); intent = { ...intent, phase: input.phase, revision: intent.revision + 1 }; return intent; },
    },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  return { calls, cancel: (revision = 1) => mod.exports.cancelArchiveIntent("device-a", "archive-1", revision), getIntent: () => intent };
}

test("cancellation releases only quiescent participants and keeps the original session", async () => {
  const f = fixture(); const result = await f.cancel();
  assert.equal(result.intent.phase, "cancelled");
  assert.deepEqual(f.calls, ["lease", "cancel", "event", "release"]);
});

test("cancellation never forgets unresolved background work or a started move", async () => {
  for (const options of [
    { backgroundWork: { workId: "work-1" } }, { phase: "blocked", reason: "archive_background_result_unknown_after_restart" },
    { status: "busy" }, { siblingFailure: true }, { phase: "moving", manifest: {} },
  ]) {
    const f = fixture(options); const result = await f.cancel();
    assert.ok(result.reason);
    assert.notEqual(f.getIntent().phase, "cancelled");
    assert.ok(!f.calls.includes("cancel"));
  }
  const stale = fixture(); assert.equal((await stale.cancel(2)).reason, "archive_revision_changed");
});
