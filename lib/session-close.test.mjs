import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./session-close.ts", import.meta.url), "utf8");

test("closure rechecks each child after awaiting an earlier runtime shutdown", async () => {
  const calls = [];
  let childBusy = false;
  const child = {
    sessionId: "child", sessionFile: "/active/parent/run/session.jsonl", isAlive: () => true,
    isRunning: () => childBusy, getExecutionState: () => ({ active: childBusy, queuedCount: 0 }),
    setUnattendedEnabled: () => {}, shutdown: async () => calls.push("child"),
  };
  const parent = {
    sessionId: "parent", sessionFile: "/active/parent.jsonl", isAlive: () => true,
    isRunning: () => false, getExecutionState: () => ({ active: false, queuedCount: 0 }),
    setUnattendedEnabled: () => {}, shutdown: async () => { calls.push("parent"); childBusy = true; },
  };
  const deps = {
    "./rpc-manager": { getRpcSession: () => parent, getRpcSessionTree: () => [parent, child] },
    "./subagent-activity": { getSessionBackgroundRunIds: () => [] },
    "./state-file-transaction": { acquireStateWriteLock: () => () => {} },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  await assert.rejects(mod.exports.closeIdleSession("parent", parent.sessionFile), /became busy/);
  assert.deepEqual(calls, ["parent"]);
});

test("archive closure refuses an unobserved runtime before shutting down any session", async () => {
  const calls = [];
  const makeRuntime = (sessionId, file, generation) => ({
    sessionId, sessionFile: file, isAlive: () => true, isRunning: () => false,
    getRuntimeGeneration: () => generation, getExecutionState: () => ({ active: false, queuedCount: 0 }),
    archiveBarrier: () => ({ observation: { status: "ready" } }), setUnattendedEnabled: () => {},
    shutdown: async () => calls.push(sessionId),
  });
  const parent = makeRuntime("parent", "/active/parent.jsonl", "p1");
  const child = makeRuntime("child", "/active/parent/run/session.jsonl", "new-child");
  const deps = {
    "./rpc-manager": { getRpcSession: (id) => id === "parent" ? parent : child, getRpcSessionTree: () => [parent, child] },
    "./subagent-activity": { getSessionBackgroundRunIds: () => [] },
    "./state-file-transaction": { acquireStateWriteLock: () => () => {} },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  await assert.rejects(mod.exports.closeIdleSession("parent", parent.sessionFile, {
    operationId: "archive-1", generations: new Map([["parent", "p1"], ["child", "old-child"]]),
  }), /runtime changed/);
  assert.deepEqual(calls, []);
});
