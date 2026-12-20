import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
const routeSource = await readFile(new URL("./[id]/archive/route.ts", import.meta.url), "utf8");
const closeSource = await readFile(new URL("../../../lib/session-close.ts", import.meta.url), "utf8");
const shutdownSource = await readFile(new URL("./[id]/shutdown/route.ts", import.meta.url), "utf8");
function compile(source, dependencies) {
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)(name => { assert.ok(name in dependencies, name); return dependencies[name]; }, mod, mod.exports);
  return mod.exports;
}
const security = compile(await readFile(new URL("../../../lib/request-security.ts", import.meta.url), "utf8"), { "node:net": await import("node:net") });
const pathModule = await import("node:path");
const cryptoModule = await import("node:crypto");
const requestBody = compile(await readFile(new URL("../../../lib/request-body.ts", import.meta.url), "utf8"), {});
const { sessionMutationRequest } = compile(await readFile(new URL("../../../lib/session-mutation-command.ts", import.meta.url), "utf8"), {});
function fixture({ background = [], busy = false, queued = 0, siblingError, siblingHadRuntime = false, recent = false, conflict = false, lifecycleConflict = false, closingOwner = false, already = false, child = false, incomplete = false, family = false, pendingAtGuard = 0 } = {}) {
  const activeRoot = pathModule.resolve("active");
  const archiveRoot = pathModule.resolve("archive");
  let sourceRoot, targetRoot, moved = false, guardCalls = 0;
  const calls = [], rpc = {
    sessionFile: pathModule.join(activeRoot, "session.jsonl"), isAlive: () => true, isRunning: () => busy,
    getExecutionState: () => ({ active: busy, queuedCount: queued }),
    setUnattendedEnabled: value => calls.push(["unattended", value]),
    shutdown: async () => { calls.push("shutdown"); },
  };
  const dependencies = {
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "node:crypto": cryptoModule,
    "@/lib/request-body": requestBody,
    "@/lib/session-archive-admission": { assertArchiveRuntimeAllowed: async () => {
      if (++guardCalls === pendingAtGuard) throw Object.assign(new Error("Archive is pending"), { code: "session_archive_pending" });
    } },
    "@/app/api/session-archive-intents/route": { POST: async req => {
      const body = await req.json(); calls.push(["admit", body]);
      if (child) return Response.json({ code: "session_child_lifecycle_requires_parent" }, { status: 409 });
      return Response.json({ intent: { ...body, phase: "waiting" } }, { status: 202 });
    } },
    path: pathModule,
    "@/lib/request-security": { ...security, isApiRequestAllowed: req => security.isApiRequestAllowed(req, ["reader.test"]) },
    "@/lib/rpc-manager": { getRpcSession: () => recent ? undefined : rpc, getRpcSessionTree: () => [] },
    "@/lib/session-reader": {
      resolveSessionPathReadOnly: async () => pathModule.join(activeRoot, "session.jsonl"),
      resolveSessionPath: async (_id, options) => {
        calls.push(["resolve", options.archived]);
        const root = options.archived ? archiveRoot : activeRoot;
        sourceRoot ??= root;
        targetRoot ??= options.archived ? activeRoot : archiveRoot;
        return already && root === sourceRoot ? null : pathModule.join(root, "session.jsonl");
      },
      SessionPathConflictError: class extends Error {}, publishSessionBundleMove: (members) => calls.push(["cache", members]),
    },
    "@/lib/session-child-tree": { resolvePiSubagentBundleRoot: path => child ? pathModule.join(activeRoot, "parent.jsonl") : path },
    "@/lib/session-archive": { getPiSessionRoots: () => ({ agentDir: pathModule.resolve("agent"), sessionsDir: activeRoot, archivedSessionsDir: archiveRoot }), isSessionFileRecentlyChanged: () => recent, listSideSessionFiles: () => [],
      readSessionId: () => "fixture",
      readNativeSubagentOwner: () => undefined,
      readSessionArchiveMembers: (path) => {
        const root = moved || already ? targetRoot : sourceRoot;
        if (path !== pathModule.join(root, "session.jsonl")) return new Map();
        return new Map([[path, "fixture"], ...(family ? [
          ...(!moved || !incomplete ? [[pathModule.join(root, "session", "reviewer", "run-0", "session.jsonl"), "child"]] : []),
          [pathModule.join(root, "side.jsonl"), "side"],
        ] : [])]);
      },
      movePiSessionFile: () => { calls.push("move"); moved = true; return pathModule.join(targetRoot, "session.jsonl"); }, verifySessionMove: () => calls.push("verify"),
      SessionArchiveConflictError: class extends Error {}, setTokenMonitorArchivedFlag: () => calls.push("monitor"),
    },
    "@/lib/session-channel-control": { controlSiblingSession: async () => { calls.push("sibling"); if (siblingError) throw new Error(siblingError); return { ok: true, hadRuntime: siblingHadRuntime }; } },
    "@/lib/state-file-transaction": { acquireStateWriteLock: () => { calls.push("lock"); if (conflict) throw Object.assign(new Error("owned"), { code: "ELOCKED" }); return () => calls.push("unlock"); } },
    "@/bin/session-lifecycle-lease.cjs": { acquireSessionStorageTransition: () => () => {}, acquireSessionLifecycleLease: () => { calls.push("family-lock"); if (lifecycleConflict) throw Object.assign(new Error("owned"), { code: "ELOCKED" }); return () => calls.push("family-unlock"); } },
    "@/lib/activity-events": { emitActivityEvent: () => calls.push("event") },
    "@/lib/hidden-state": { clearSessionHidden: id => calls.push(["clear-hidden", id]) },
    "@/lib/favorite-state": { setFavorite: (id, favorite) => calls.push(["favorite", id, favorite]) },
    "@/lib/session-category-state": { setSessionCategory: (id, category) => calls.push(["category", id, category]) },
    "@/lib/session-caches": { clearSessionCaches: () => calls.push("clear") },
  };
  const close = compile(closeSource, { "./rpc-manager": dependencies["@/lib/rpc-manager"], "./subagent-activity": { getSessionBackgroundRunIds: () => background },
    "./state-file-transaction": { acquireStateWriteLock: () => { calls.push("runtime-lock"); if (closingOwner) throw Object.assign(new Error("native writer still owns transcript"), { code: "ELOCKED" }); return () => calls.push("runtime-unlock"); } },
  });
  dependencies["@/lib/session-close"] = close;
  const route = compile(routeSource, dependencies);
  const shutdown = compile(shutdownSource, dependencies);
  const archive = (req = new Request("http://localhost/api/sessions/fixture/archive", { method: "POST", headers: { host: "localhost", "Content-Type": "application/json" }, body: "{}" })) => route.POST(req, { params: Promise.resolve({ id: "fixture" }) });
  const restore = () => archive(new Request("http://localhost/api/sessions/fixture/archive", { method: "POST", headers: { host: "localhost", "Content-Type": "application/json" }, body: '{"archived":false}' }));
  return { calls, shutdown: () => shutdown.POST(new Request("http://localhost/api/sessions/fixture/shutdown?local=1", { method: "POST", headers: { host: "localhost" } }), { params: Promise.resolve({ id: "fixture" }) }), archive, restore };
}
for (const origin of ["http://localhost:30141", "http://127.0.0.1:30142", "http://[::1]:30141", "https://reader.test:30144"]) {
  for (const op of ["archive", "unarchive"]) {
    test(`forwarded ${op} from ${origin} preserves request security and operation identity`, async () => {
      const req = sessionMutationRequest({ operationId: "archive-forwarding-fixture", deviceId: "fixture-device", sessionId: "fixture", op, force: false }, origin);
      const f = fixture(); const response = await f.archive(req);
      if (op === "archive") {
        assert.equal(response.status, 202);
        assert.deepEqual(f.calls[0], ["admit", { sessionId: "fixture", operationId: "archive-forwarding-fixture" }]);
        assert.ok(!f.calls.includes("move"));
      } else {
        assert.equal(response.status, 200);
        assert.equal((await response.json()).archived, false);
        assert.deepEqual(f.calls[0], ["resolve", true]);
        assert.ok(f.calls.includes("move"));
      }
    });
  }
}
test("archive rejects child lifecycle mutations before effects", async () => {
  const f = fixture({ child: true });
  const response = await f.archive();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "session_child_lifecycle_requires_parent");
  assert.equal(f.calls[0][0], "admit");
  assert.ok(!f.calls.includes("shutdown") && !f.calls.includes("move"));
});

test("restore cannot move a pending bundle, including an archive admitted during shutdown", async () => {
  for (const pendingAtGuard of [1, 2, 3]) {
    const f = fixture({ pendingAtGuard });
    const response = await f.restore();
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "session_archive_pending");
    assert.ok(!f.calls.includes("move"));
  }
});

test("archive rejects missing Host, untrusted hosts, cross-origin requests and non-JSON before effects", async () => {
  for (const overrides of [{ host: undefined }, { host: "evil.invalid" }, { origin: "https://evil.invalid" }, { "sec-fetch-site": "cross-site" }, { "content-type": "text/plain" }]) {
    const headers = new Headers({ host: "localhost", "content-type": "application/json" });
    for (const [key, value] of Object.entries(overrides)) { if (value === undefined) headers.delete(key); else headers.set(key, value); }
    const f = fixture();
    const response = await f.archive(new Request("http://localhost/api/sessions/fixture/archive", { method: "POST", headers, body: "{}" }));
    assert.equal(response.status, 403);
    assert.deepEqual(f.calls, []);
  }
});
for (const [label, values] of [["parent", { busy: true }], ["background child", { background: ["child"] }], ["queue", { queued: 1 }]]) {
  test(`restore does not inspect nonexistent ${label} runtime state`, async () => {
    const f = fixture(values); const response = await f.restore();
    assert.equal(response.status, 200);
    assert.ok(f.calls.includes("move"));
    assert.ok(!f.calls.includes("shutdown") && !f.calls.includes("sibling"));
  });
}
test("restore moves archived history without starting or shutting down a runtime", async () => {
  const f = fixture(); const response = await f.restore();
  assert.equal(response.status, 200); assert.equal((await response.json()).executionClosed, false);
  const indices = ["lock", "move", "verify", "unlock"].map(value => f.calls.indexOf(value));
  assert.ok(indices.every((value, index) => value >= 0 && (index === 0 || value > indices[index - 1])));
  assert.ok(!f.calls.includes("shutdown") && !f.calls.includes("sibling"));
});
test("restore clears every collection label for the moved session", async () => {
  const f = fixture();
  assert.equal((await f.restore()).status, 200);
  assert.deepEqual(f.calls.filter(call => Array.isArray(call) && ["clear-hidden", "favorite", "category"].includes(call[0])), [
    ["clear-hidden", "fixture"],
    ["favorite", "fixture", false],
    ["category", "fixture", null],
  ]);
});
test("restore publishes the whole verified family once and refuses an incomplete move", async () => {
  const valid = fixture({ family: true });
  assert.equal((await valid.restore()).status, 200);
  const moves = valid.calls.filter(call => Array.isArray(call) && call[0] === "cache");
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0][1].map(member => member.id).sort(), ["child", "fixture", "side"]);
  const archiveRoot = pathModule.resolve("archive") + pathModule.sep;
  const activeRoot = pathModule.resolve("active") + pathModule.sep;
  assert.ok(moves[0][1].every(member => member.oldPath.startsWith(archiveRoot) && member.path.startsWith(activeRoot)));
  const invalid = fixture({ family: true, incomplete: true });
  assert.equal((await invalid.restore()).status, 409);
  assert.ok(!invalid.calls.some(call => call === "event" || Array.isArray(call) && call[0] === "cache"));
});

test("restore ignores sibling shutdown failures but still honors move locks", async () => {
  const sibling = fixture({ siblingError: "timeout" });
  assert.equal((await sibling.restore()).status, 200);
  assert.ok(sibling.calls.includes("move"));
  assert.ok(!sibling.calls.includes("sibling"));
  for (const values of [{ conflict: true }, { lifecycleConflict: true }]) {
    const f = fixture(values); assert.equal((await f.restore()).status, 409); assert.ok(!f.calls.includes("move"));
  }
});
test("an already-moved archive does not require runtime closure", async () => {
  const f = fixture({ already: true, background: ["child"] }); const response = await f.restore();
  assert.equal(response.status, 200); assert.equal((await response.json()).executionClosed, false);
  assert.ok(!f.calls.includes("sibling") && !f.calls.includes("shutdown") && !f.calls.includes("move"));
});
test("external recent writes keep their refusal boundary without runtime shutdown", async () => {
  const f = fixture({ recent: true }); assert.equal((await f.restore()).status, 409);
  assert.ok(!f.calls.includes("move")); assert.ok(!f.calls.includes("shutdown") && !f.calls.includes("sibling"));
});
test("shutdown reports an actual prior runtime only after successful closure", async () => {
  const closed = fixture(); assert.equal((await (await closed.shutdown()).json()).hadRuntime, true);
  const absent = fixture({ recent: true }); assert.equal((await (await absent.shutdown()).json()).hadRuntime, false);
  const busy = fixture({ busy: true }); const response = await busy.shutdown();
  assert.equal(response.status, 409); assert.notEqual((await response.json()).hadRuntime, true);
});
test("UI shutdown still reports an unconfirmed native writer", async () => {
  const closing = fixture({ closingOwner: true }); const response = await closing.shutdown();
  assert.equal(response.status, 503); assert.notEqual((await response.json()).hadRuntime, true);
});
