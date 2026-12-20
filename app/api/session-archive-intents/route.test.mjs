import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";
import { readJsonWithinLimit } from "../../../lib/request-body.ts";

const source = await readFile(new URL("./route.ts", import.meta.url), "utf8");
function fixture({ missing = false, child = false, hidden = false, blocked = false, allowRetry = false, allowReview = false } = {}) {
  let intent;
  const events = [];
  const advances = [];
  const recoveries = [];
  const deps = {
    "next/server": { NextResponse: { json: (body, options) => Response.json(body, options) } },
    "node:path": path,
    "@/lib/activity-peers": { localDeviceId: () => "device-a" },
    "@/lib/hidden-state": { readHiddenState: () => ({}), isHiddenInState: () => hidden },
    "@/lib/favorite-state": { readFavoriteState: () => ({ sessions: [] }) },
    "@/lib/session-category-state": { readSessionCategoryState: () => ({}), sessionCategoryFromState: () => undefined },
    "@/lib/session-storage-scope": { matchesSessionStorageScope: (_scope, state) => !state.hidden && !state.favorite && !state.category },
    "@/lib/project-identity": { projectIdentityKey: value => value },
    "@/lib/request-security": { isApiRequestAllowed: () => true, hasJsonContentType: () => true },
    "@/lib/request-body": { readJsonWithinLimit },
    "@/lib/session-archive": { getPiSessionRoots: () => ({}), readNativeSubagentOwner: () => undefined, readSessionId: () => "parent" },
    "@/lib/session-child-tree": { resolvePiSubagentBundleRoot: (file) => child ? "/active/other.jsonl" : file },
    "@/lib/session-reader": { resolveSessionPath: async () => missing ? null : "/active/parent.jsonl", readSessionInfoReadOnly: async () => null },
    "@/lib/session-archive-intent": {
      listSessionMoveIntents: () => intent ? [intent] : [],
      readArchiveIntent: (operation) => intent?.operationId === operation ? intent : null,
      sessionMoveDestination: (row) => row.destination ?? "archive",
      projectSessionMoveIntent: (row) => ({ operation: row.destination ?? "archive",
        operationId: row.operationId,
        sessionId: row.sessionId,
        deviceId: row.deviceId,
        phase: row.phase,
        revision: row.revision,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ...(row.reason ? { reason: row.reason } : {}),
        allowedActions: row.phase === "waiting" ? (row.manifest ? [] : ["cancel"]) : row.phase === "blocked" ? (row.manifest ? ["retry"] : ["retry", "cancel"]) : [],
      }),
    },
    "@/lib/session-archive-preflight": { reserveObservedSessionMoveIntent: async ({ source: _source, ...input }) => ({ intent: intent ??= { ...input, phase: blocked ? "blocked" : "waiting", ...(blocked ? { reason: "archive_initial_runtime_unknown" } : {}), revision: 1, createdAt: "t1", updatedAt: "t1" }, created: true }) },
    "@/lib/session-archive-coordinator": { advanceArchiveIntent: async (...args) => { advances.push(args); } },
    "@/lib/session-archive-recovery": { recoverArchiveIntent: async (...args) => { recoveries.push(args); return null; } },
    "@/lib/activity-events": { emitActivityEvent: (event) => events.push(event) },
    "@/lib/session-archive-cancel": { cancelArchiveIntent: async (_device, operation, revision) => intent?.operationId === operation && intent.revision === revision
      ? { intent: intent = { ...intent, phase: "cancelled", revision: revision + 1 } } : { reason: "archive_revision_changed" } },
    "@/lib/session-archive-retry": { retryArchiveIntent: async (_device, operation, revision) => allowRetry && intent?.operationId === operation && intent.revision === revision
      ? { intent: intent = { ...intent, phase: allowRetry === "verifying" ? "verifying" : "waiting", reason: undefined, revision: revision + 1 } }
      : { reason: "archive_not_blocked" } },
    "@/lib/session-archive-review": { reviewUnknownArchiveIntent: async (_device, operation, revision) => allowReview && intent?.operationId === operation && intent.revision === revision
      ? { intent: intent = { ...intent, phase: "waiting", reason: "archive_manual_review_confirmed", revision: revision + 1 } }
      : { reason: "archive_writer_still_active" } },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  return {
    events,
    advances,
    recoveries,
    post: (body) => mod.exports.POST(new Request("http://localhost/api/session-archive-intents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })),
    cancel: (body) => mod.exports.DELETE(new Request("http://localhost/api/session-archive-intents", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })),
    retry: (body) => mod.exports.PATCH(new Request("http://localhost/api/session-archive-intents", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })),
    review: (body) => mod.exports.PUT(new Request("http://localhost/api/session-archive-intents", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })),
    get: (query = "") => mod.exports.GET(new Request(`http://localhost/api/session-archive-intents${query}`)),
  };
}

test("archive admission returns a durable pending identity, not completed", async () => {
  const f = fixture();
  const response = await f.post({ operationId: "archive-1", sessionId: "parent" });
  assert.equal(response.status, 202);
  const first = (await response.json()).intent;
  assert.equal(first.phase, "waiting");
  assert.equal(first.deviceId, "device-a");
  assert.deepEqual(first.allowedActions, ["cancel"]);
  assert.deepEqual(f.advances, [["device-a", "archive-1"]]);
  assert.deepEqual((await (await f.post({ operationId: "archive-1", sessionId: "parent" })).json()).intent, first);
  assert.deepEqual((await (await f.post({ operationId: "archive-2", sessionId: "parent" })).json()).intent, first);
  assert.equal((await f.post({ operationId: "archive-1", sessionId: "different" })).status, 409);
  assert.deepEqual((await (await f.get()).json()).intents, [{ ...first, session: null }]);
  assert.deepEqual(f.events, [{ kind: "session", sessionId: "parent" }]);
});

test("delete admission records a direct deleted-session move", async () => {
  const f = fixture();
  const response = await f.post({ operationId: "delete-1", sessionId: "parent", destination: "delete" });
  assert.equal(response.status, 202);
  const intent = (await response.json()).intent;
  assert.equal(intent.operation, "delete");
  assert.deepEqual(f.advances, [["device-a", "delete-1"]]);
});

test("blocked admission does not auto-continue an uncertain result", async () => {
  const f = fixture({ blocked: true });
  const response = await f.post({ operationId: "archive-1", sessionId: "parent" });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).intent.phase, "blocked");
  assert.deepEqual(f.advances, []);
});

test("normal sidebar scope does not reveal hidden archive intents", async () => {
  const f = fixture({ hidden: true }); await f.post({ operationId: "archive-1", sessionId: "parent" });
  assert.equal((await (await f.get()).json()).intents.length, 1);
  assert.deepEqual((await (await f.get("?scope=normal")).json()).intents, []);
});

test("cancellation requires the exact pending revision", async () => {
  const f = fixture(); await f.post({ operationId: "archive-1", sessionId: "parent" });
  assert.equal((await f.cancel({ operationId: "archive-1", revision: 2 })).status, 409);
  const response = await f.cancel({ operationId: "archive-1", revision: 1 });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).intent.phase, "cancelled");
});

test("retry refuses an intent which is not blocked", async () => {
  const f = fixture(); await f.post({ operationId: "archive-1", sessionId: "parent" });
  const response = await f.retry({ operationId: "archive-1", revision: 1 });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "archive_not_blocked");
});

test("manual review requires explicit confirmation and still checks for writers", async () => {
  const f = fixture(); await f.post({ operationId: "archive-1", sessionId: "parent" });
  assert.equal((await f.review({ operationId: "archive-1", revision: 1 })).status, 400);
  const response = await f.review({ operationId: "archive-1", revision: 1, confirmation: "unknown-paid-result-reviewed-v1" });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "archive_writer_still_active");
});

test("accepted retry and review trigger archive continuation immediately", async () => {
  const reviewed = fixture({ blocked: true, allowReview: true });
  await reviewed.post({ operationId: "archive-1", sessionId: "parent" });
  assert.equal((await reviewed.review({ operationId: "archive-1", revision: 1, confirmation: "unknown-paid-result-reviewed-v1" })).status, 200);
  assert.deepEqual(reviewed.advances, [["device-a", "archive-1"]]);

  const retriedWaiting = fixture({ blocked: true, allowRetry: "waiting" });
  await retriedWaiting.post({ operationId: "archive-1", sessionId: "parent" });
  assert.equal((await retriedWaiting.retry({ operationId: "archive-1", revision: 1 })).status, 200);
  assert.deepEqual(retriedWaiting.advances, [["device-a", "archive-1"]]);

  const retriedVerifying = fixture({ blocked: true, allowRetry: "verifying" });
  await retriedVerifying.post({ operationId: "archive-1", sessionId: "parent" });
  assert.equal((await retriedVerifying.retry({ operationId: "archive-1", revision: 1 })).status, 200);
  assert.deepEqual(retriedVerifying.recoveries, [["device-a", "archive-1"]]);
});

test("archive admission rejects invalid, missing and child sessions", async () => {
  assert.equal((await fixture().post({ operationId: "short", sessionId: "parent" })).status, 400);
  assert.equal((await fixture({ missing: true }).post({ operationId: "archive-1", sessionId: "parent" })).status, 404);
  const response = await fixture({ child: true }).post({ operationId: "archive-1", sessionId: "parent" });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "session_child_lifecycle_requires_parent");
});
