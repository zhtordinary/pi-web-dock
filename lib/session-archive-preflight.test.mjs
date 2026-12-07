import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./session-archive-preflight.ts", import.meta.url), "utf8");
function fixture({ lockedByOther = false, local = false, sibling = false, siblingComplete = true, siblingGeneration = "remote-1", child = false, background = false, withSide = false, sharedLease = false, exclusiveLease = false } = {}) {
  const calls = [], leases = [];
  let admission;
  const deps = {
    "../bin/session-lifecycle-lease.cjs": { acquireSessionLifecycleLease: (_root, id, mode) => {
      leases.push(id); calls.push(`family-${mode}`);
      if (exclusiveLease || (sharedLease && mode === "exclusive")) throw Object.assign(new Error("locked"), { code: "ELOCKED" });
      return () => calls.push("family-unlock");
    } },
    "./state-file-transaction": { acquireStateWriteLock: () => { calls.push("file-lock"); if (lockedByOther) throw Object.assign(new Error("locked"), { code: "ELOCKED" }); return () => calls.push("file-unlock"); } },
    "./rpc-manager": {
      getRpcSession: () => local ? { isAlive: () => true, getRuntimeGeneration: () => "local-1" } : undefined,
      getRpcSessionTree: () => child ? [{ sessionId: "unpersisted" }] : [],
    },
    "./subagent-activity": { getSessionBackgroundRunIds: () => background ? ["run"] : [] },
    "./session-channel-control": {
      readSiblingExecution: async () => { calls.push("sibling-snapshot"); return { complete: siblingComplete, execution: sibling ? { parent: {} } : {} }; },
      readSiblingRuntimeGeneration: async () => siblingGeneration,
    },
    "./session-archive": { getPiSessionRoots: () => ({ agentDir: "/agent" }), readSessionArchiveMembers: () => new Map([["/active/parent.jsonl", "parent"], ...(withSide ? [["/active/side.jsonl", "side"]] : [])]) },
    "./session-archive-intent": { reserveArchiveIntent: async (input) => { calls.push("persist"); admission = input; return { intent: input }; } },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  return { calls, leases, run: () => mod.exports.reserveObservedArchiveIntent({ operationId: "archive-1", deviceId: "device-a", sessionId: "parent", source: "/active/parent.jsonl" }), result: () => admission };
}

test("an absent runtime stays write-locked until its archive intent is committed", async () => {
  const f = fixture(); await f.run();
  assert.deepEqual(f.result().initialRuntimes, []);
  assert.equal(f.result().reason, undefined);
  assert.ok(f.calls.indexOf("file-lock") < f.calls.indexOf("sibling-snapshot"));
  assert.ok(f.calls.indexOf("persist") < f.calls.indexOf("file-unlock"));
});

test("admission locks the whole known family before accepting the intent", async () => {
  const f = fixture({ withSide: true }); await f.run();
  assert.deepEqual(f.leases, ["parent", "side"]);
  assert.ok(f.calls.lastIndexOf("family-exclusive") < f.calls.indexOf("persist"));
  assert.ok(f.calls.indexOf("persist") < f.calls.indexOf("family-unlock"));
});

test("a live local or sibling runtime is durably bound to its generation", async () => {
  for (const [options, expected] of [
    [{ lockedByOther: true, local: true }, { sessionId: "parent", location: "local", runtimeGeneration: "local-1" }],
    [{ lockedByOther: true, sibling: true }, { sessionId: "parent", location: "sibling", runtimeGeneration: "remote-1" }],
  ]) {
    const f = fixture(options); await f.run();
    assert.deepEqual(f.result().initialRuntimes, [expected]);
    assert.equal(f.result().reason, undefined);
  }
});

test("busy writers, missing generations and incomplete sibling snapshots stay waiting rather than blocked", async () => {
  for (const [options, expectedReason] of [
    [{ lockedByOther: true }, "archive_session_busy"],
    [{ lockedByOther: true, sibling: true, siblingGeneration: null }, "archive_coordination_unavailable"],
    [{ siblingComplete: false }, "archive_coordination_unavailable"],
    [{ child: true }, "archive_child_runtime_not_persisted"],
    [{ background: true }, "archive_session_busy"],
    [{ sharedLease: true }, "archive_session_busy"],
    [{ exclusiveLease: true }, "archive_session_busy"],
  ]) {
    const f = fixture(options); await f.run();
    assert.equal(f.result().reason, expectedReason);
    assert.equal(f.result().blockedReason, undefined);
  }
});

test("a known live runtime holding a shared lifecycle lease can be admitted without losing its identity", async () => {
  const f = fixture({ sharedLease: true, lockedByOther: true, local: true });
  await f.run();
  assert.deepEqual(f.result().initialRuntimes, [{ sessionId: "parent", location: "local", runtimeGeneration: "local-1" }]);
  assert.equal(f.result().reason, undefined);
  assert.ok(f.calls.indexOf("family-shared") < f.calls.indexOf("persist"));
  assert.ok(f.calls.indexOf("persist") < f.calls.indexOf("family-unlock"));
});
