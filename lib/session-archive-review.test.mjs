import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./session-archive-review.ts", import.meta.url), "utf8");
function fixture({ owner = "gone", locked = false, live = false, sibling = {}, complete = true, background = false, changed = false, phase = "blocked", reason, initialRuntimes = [] } = {}) {
  const calls = [], intent = { operationId: "archive-1", sessionId: "parent", deviceId: "device", phase, revision: 1, reason, initialRuntimes };
  let reads = 0;
  const deps = {
    "../bin/session-lifecycle-lease.cjs": { acquireSessionLifecycleLease: () => () => calls.push("unlock") },
    "./activity-events": { emitActivityEvent: event => calls.push(event) },
    "./rpc-manager": { getRpcSession: () => live ? { isAlive: () => true } : undefined, getRpcSessionTree: () => [] },
    "./session-archive": { getPiSessionRoots: () => ({ agentDir: "/fixture" }), readSessionArchiveMembers: () => {
      reads++; return new Map([["/active/parent.jsonl", "parent"], ...(changed && reads > 1 ? [["/active/late.jsonl", "late"]] : [])]); } },
    "./session-archive-intent": { readArchiveIntent: () => intent, archiveIntentOwnerStatus: () => owner,
      adoptArchiveIntentAfterReview: async input => { calls.push({ adopt: input }); return { ...intent, phase: "waiting", revision: 2 }; },
      adoptArchiveIntentAfterRestart: async input => { calls.push({ adopt: input }); return { ...intent, phase: "waiting", revision: 2 }; } },
    "./session-channel-control": { readSiblingExecution: async () => ({ complete, execution: sibling }) },
    "./session-reader": { resolveSessionPath: async () => "/active/parent.jsonl" },
    "./subagent-activity": { getSessionBackgroundRunIds: () => background ? ["work"] : [] },
    "./state-file-transaction": { acquireStateWriteLock: () => { if (locked) throw Object.assign(new Error("locked"), { code: "ELOCKED" }); return () => calls.push("file-unlock"); } },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)(name => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  return { calls, run: (revision = 1) => mod.exports.reviewUnknownArchiveIntent("device", "archive-1", revision),
    restart: () => mod.exports.recoverUnownedWaitingArchive("device", "archive-1", 1) };
}

test("manual review resumes only after all writers are confirmed absent", async () => {
  const f = fixture();
  assert.equal((await f.run()).intent.phase, "waiting");
  assert.equal(f.calls.filter(call => call.adopt).length, 1);
  assert.ok(f.calls.includes("file-unlock"));
});

test("restart adopts only an unchanged, known-empty pre-move admission", async () => {
  assert.equal((await fixture({ phase: "waiting" }).restart()).intent.phase, "waiting");
  for (const options of [{ owner: "alive" }, { reason: "archive_session_busy" }, { initialRuntimes: [{ sessionId: "parent" }] }, { complete: false }]) {
    const f = fixture({ phase: "waiting", ...options });
    assert.ok((await f.restart()).reason);
    assert.equal(f.calls.some(call => call.adopt), false);
  }
});

test("manual review fails closed for live, unobserved or changed writers", async () => {
  for (const options of [{ owner: "alive" }, { locked: true }, { live: true }, { background: true },
    { complete: false }, { sibling: { parent: {} } }, { changed: true }]) {
    const f = fixture(options);
    assert.ok((await f.run()).reason);
    assert.equal(f.calls.some(call => call.adopt), false);
  }
  const stale = fixture();
  assert.equal((await stale.run(2)).reason, "archive_revision_changed");
  assert.equal(stale.calls.some(call => call.adopt), false);
});
