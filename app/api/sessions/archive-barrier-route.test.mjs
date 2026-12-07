import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { readJsonWithinLimit } from "../../../lib/request-body.ts";

const source = await readFile(new URL("./[id]/archive-barrier/route.ts", import.meta.url), "utf8");
function fixture({ intent = { operationId: "archive-1", sessionId: "parent", phase: "waiting" }, member = true, alive = true } = {}) {
  const calls = [];
  const dependencies = {
    "next/server": { NextResponse: { json: (body, options) => Response.json(body, options) } },
    "@/lib/activity-peers": { localDeviceId: () => "device-a" },
    "@/lib/request-security": { isApiRequestAllowed: () => true, hasJsonContentType: () => true },
    "@/lib/request-body": { readJsonWithinLimit },
    "@/lib/session-archive-intent": { readArchiveIntent: (operation, device) => { calls.push(["intent", operation, device]); return intent; } },
    "@/lib/session-archive": { readSessionArchiveMembers: () => new Map([["/session", member ? "child" : "other"]]) },
    "@/lib/session-reader": { resolveSessionPath: async () => "/session" },
    "@/lib/session-close": { closeIdleSession: async (id, file, expected) => calls.push(["close", id, file, expected.operationId, [...expected.generations], Boolean(expected.allowUnreadyBarrier)]) },
    "@/lib/rpc-manager": { getRpcSession: () => alive ? { sessionFile: "/session", isAlive: () => true, archiveBarrier: (action, operation) => {
      calls.push(["barrier", action, operation]);
      return { runtimeGeneration: "boot-1", observation: { participant: "session-recap-title", status: "busy", kind: "recap", workId: "work-1" }, execution: { active: false, parentActive: false, retrying: false, backgroundRunIds: [], queuedCount: 0 } };
    } } : undefined },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(name in dependencies, name); return dependencies[name]; }, mod, mod.exports);
  return {
    calls,
    request: (id = "parent", body = { action: "prepare", operationId: "archive-1" }, suffix = "?local=1") => mod.exports.POST(
      new Request(`http://localhost/api/sessions/${id}/archive-barrier${suffix}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ id }) },
    ),
  };
}

test("archive barrier observes only the local runtime of a persisted intent", async () => {
  const f = fixture();
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { protocol: 1, archiveBarrier: 2, sessionId: "parent", hadRuntime: true, runtimeGeneration: "boot-1", observation: { participant: "session-recap-title", status: "busy", kind: "recap", workId: "work-1" }, execution: { active: false, parentActive: false, retrying: false, backgroundRunIds: [], queuedCount: 0 } });
  assert.deepEqual(f.calls, [["intent", "archive-1", "device-a"], ["barrier", "prepare", "archive-1"]]);
});

test("archive barrier rejects missing intent, wrong child and non-local calls", async () => {
  assert.equal((await fixture({ intent: null }).request()).status, 409);
  assert.equal((await fixture({ member: false }).request("child")).status, 409);
  assert.equal((await fixture().request("parent", { action: "prepare", operationId: "archive-1" }, "")).status, 403);
  assert.equal((await fixture().request("parent", { action: "stop", operationId: "archive-1" })).status, 400);
});

test("archive shutdown carries the exact observed runtime generations", async () => {
  const f = fixture();
  const response = await f.request("parent", { action: "close", operationId: "archive-1", expected: [{ sessionId: "parent", runtimeGeneration: "boot-1" }], allowUnreadyBarrier: true });
  assert.deepEqual(await response.json(), { protocol: 1, archiveBarrier: 2, sessionId: "parent", hadRuntime: true, closed: true });
  assert.deepEqual(f.calls.at(-1), ["close", "parent", "/session", "archive-1", [["parent", "boot-1"]], true]);
  assert.equal((await f.request("parent", { action: "close", operationId: "archive-1", expected: [] })).status, 400);
  assert.equal((await f.request("parent", { action: "close", operationId: "archive-1", expected: [{ sessionId: "parent", runtimeGeneration: "boot-1" }], allowUnreadyBarrier: "yes" })).status, 400);
});

test("absent runtimes are reported without inventing a ready acknowledgement", async () => {
  const response = await fixture({ alive: false }).request("child");
  assert.deepEqual(await response.json(), { protocol: 1, archiveBarrier: 2, sessionId: "child", hadRuntime: false });
});
