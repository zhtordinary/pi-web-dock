import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./session-archive-retry.ts", import.meta.url), "utf8");
function fixture({ intent = { operationId: "archive-1", sessionId: "session", deviceId: "device", phase: "blocked", revision: 1 }, owner = "current", locked = false } = {}) {
  const calls = [];
  const deps = {
    "../bin/session-lifecycle-lease.cjs": { acquireSessionLifecycleLease: () => { if (locked) throw Object.assign(new Error("busy"), { code: "ELOCKED" }); return () => calls.push("release"); } },
    "./activity-events": { emitActivityEvent: event => calls.push(event) },
    "./session-archive": { getPiSessionRoots: () => ({ agentDir: "/fixture" }) },
    "./session-archive-intent": { readArchiveIntent: () => intent, archiveIntentOwnerStatus: () => owner,
      transitionArchiveIntent: async input => { calls.push(input); return { ...intent, phase: input.phase, revision: intent.revision + 1 }; } },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)(name => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  return { calls, run: (revision = 1) => mod.exports.retryArchiveIntent("device", "archive-1", revision) };
}

test("an explicit retry rechecks the saved manifest rather than resending work", async () => {
  const intent = { operationId: "archive-1", sessionId: "session", deviceId: "device", phase: "blocked", revision: 1, manifest: {} };
  const f = fixture({ intent, owner: "gone" });
  assert.equal((await f.run()).intent.phase, "verifying");
  assert.equal(f.calls[0].phase, "verifying");
  assert.equal(f.calls.at(-1), "release");
});

test("retry never clears unknown paid work or adopts a lost owner", async () => {
  for (const options of [{ owner: "gone" }, { intent: { phase: "blocked", revision: 1, reason: "archive_background_result_unknown" } },
    { intent: { phase: "blocked", revision: 1, backgroundWork: { workId: "paid-work" } } }]) {
    const f = fixture(options);
    assert.equal((await f.run()).reason, "archive_background_result_unknown");
    assert.deepEqual(f.calls, ["release"]);
  }
});

test("retry enforces revision, phase and operation lock", async () => {
  assert.equal((await fixture().run(2)).reason, "archive_revision_changed");
  assert.equal((await fixture({ intent: { phase: "waiting", revision: 1 } }).run()).reason, "archive_not_blocked");
  assert.equal((await fixture({ locked: true }).run()).reason, "archive_retry_busy");
  assert.equal((await fixture().run()).intent.phase, "waiting");
});
