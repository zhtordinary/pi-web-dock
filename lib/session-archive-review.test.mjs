import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./session-archive-review.ts", import.meta.url), "utf8");
function fixture({ owner = "gone", locked = false, phase = "blocked", reason, initialRuntimes = [], backgroundWork, manifest } = {}) {
  const calls = [], intent = { operationId: "archive-1", sessionId: "parent", deviceId: "device", phase, revision: 1, reason, initialRuntimes, backgroundWork, manifest };
  const deps = {
    "../bin/session-lifecycle-lease.cjs": { acquireSessionLifecycleLease: () => { if (locked) throw Object.assign(new Error("locked"), { code: "ELOCKED" }); return () => calls.push("unlock"); } },
    "./activity-events": { emitActivityEvent: event => calls.push(event) },
    "./session-archive": { getPiSessionRoots: () => ({ agentDir: "/fixture" }) },
    "./session-archive-intent": {
      readArchiveIntent: () => intent,
      archiveIntentOwnerStatus: () => owner,
      reopenBlockedArchiveIntent: async input => { calls.push({ reopen: input }); return { ...intent, phase: "waiting", revision: 2 }; },
      adoptArchiveIntentAfterRestart: async input => { calls.push({ adopt: input }); return { ...intent, phase: "waiting", revision: 2 }; },
    },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)(name => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  return { calls, run: (revision = 1) => mod.exports.reviewUnknownArchiveIntent("device", "archive-1", revision),
    restart: (revision = 1) => mod.exports.recoverUnownedWaitingArchive("device", "archive-1", revision) };
}

test("restart adopts any unowned waiting archive regardless of dead-process background metadata", async () => {
  for (const extra of [{}, { reason: "archive_session_busy" }, { initialRuntimes: [{ sessionId: "parent", location: "local", runtimeGeneration: "g1" }] }, { backgroundWork: { workId: "w1" } }]) {
    const f = fixture({ phase: "waiting", owner: "gone", ...extra });
    assert.equal((await f.restart()).intent.phase, "waiting");
    assert.equal(f.calls.filter(call => call.adopt).length, 1);
  }
  for (const options of [{ owner: "alive" }, { owner: "current" }, { phase: "blocked" }, { manifest: {} }, { locked: true }]) {
    const f = fixture({ phase: "waiting", ...options });
    assert.ok((await f.restart()).reason);
    assert.equal(f.calls.some(call => call.adopt), false);
  }
});

test("legacy review endpoint reopens any blocked intent under revision control", async () => {
  const f = fixture({ phase: "blocked", owner: "alive" });
  assert.equal((await f.run()).intent.phase, "waiting");
  assert.equal(f.calls.filter(call => call.reopen).length, 1);
  assert.equal((await fixture({ phase: "waiting" }).run()).reason, "archive_review_unavailable");
  assert.equal((await fixture({ phase: "blocked" }).run(2)).reason, "archive_revision_changed");
});
