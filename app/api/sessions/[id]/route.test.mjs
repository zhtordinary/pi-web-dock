import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const routeSource = await readFile(new URL("./route.ts", import.meta.url), "utf8");

test("live session rename uses RPC write admission", () => {
  assert.match(routeSource, /live\.send\(\{ type: "set_session_name"/);
  assert.match(routeSource, /SessionManager\.open\(filePath\)/);
});

test("a cold session rename takes the same physical ownership a runtime does", () => {
  // Writing a transcript without the runtime lock lets a starting Reader
  // append a different leaf, so one of the two names is silently lost.
  assert.match(routeSource, /acquireSessionRuntimeOwnership\(filePath\)/);
  assert.match(routeSource, /ownership\.release\(\)/);
  assert.match(routeSource, /code === "session_runtime_owned"/);
  assert.match(routeSource, /status: 409/);
  // Imported lazily so a metadata-only GET never loads runtime machinery.
  assert.doesNotMatch(routeSource, /^import .*session-runtime-ownership/m);
  assert.match(routeSource, /await import\("@\/lib\/session-runtime-ownership"\)/);
});

test("an empty name is rejected on both rename paths", () => {
  assert.match(routeSource, /const trimmedName = name\.trim\(\)/);
  assert.match(routeSource, /Session name cannot be empty/);
  assert.match(routeSource, /name: trimmedName/);
});

test("a shutting-down runtime is awaited before the rename falls back to disk", () => {
  assert.match(routeSource, /live\.isShuttingDown\?\.\(\)\) await live\.waitUntilDisposed\?\.\(\)/);
});

test("session detail projects Reader context source without treating it as a fork", () => {
  assert.match(routeSource, /parentSessionId,/);
  assert.match(routeSource, /contextSourceSessionId: \(header as unknown as ReaderSessionHeader \| null\)\?\.contextSourceSessionId/);
});

test("delete refuses direct lifecycle mutation of a persisted subagent", () => {
  assert.match(routeSource, /resolvePiSubagentBundleRoot\(filePath, getPiSessionRoots\(\)\)/);
  assert.match(routeSource, /session_child_lifecycle_requires_parent/);
  assert.match(routeSource, /delete the parent session instead/);
});

test("delete refuses a bundle with a recently changed transcript", () => {
  assert.match(routeSource, /sessionArchiveFiles\(persistedPath\)/);
  assert.match(routeSource, /isSessionFileRecentlyChanged\(path\)/);
  assert.match(routeSource, /Session file changed recently/);
  assert.match(routeSource, /code: error\.code/);
});

test("delete closes only idle runtimes and locks the session family before moving", () => {
  assert.match(routeSource, /closeIdleSession\(id, filePath\)/);
  assert.match(routeSource, /closeIdleSession\(sideId, sidePath\)/);
  assert.match(routeSource, /acquireSessionLifecycleLease\(getPiSessionRoots\(\)\.agentDir, id, "exclusive"\)/);
  const deletion = routeSource.slice(routeSource.indexOf("export async function DELETE"));
  assert.ok(deletion.indexOf("assertArchiveRuntimeAllowed(id, filePath)") < deletion.indexOf('controlSiblingSession(id, "shutdown")'));
  assert.match(routeSource, /Side session family changed/);
  assert.match(routeSource, /acquireStateWriteLock\(file\)/);
  assert.match(routeSource, /A child session changed/);
  assert.match(routeSource, /for \(const sessionId of deletedFamilyIds\) clearSessionCaches\(sessionId\)/);
});

test("delete confirms the paired Reader before moving the bundle", () => {
  assert.match(routeSource, /controlSiblingSession\(id, "shutdown"\)/);
  assert.match(routeSource, /session_cross_process_control_unconfirmed/);
});

test("runtime-only draft deletion does not require a paired transcript", () => {
  const deletion = routeSource.slice(routeSource.indexOf("export async function DELETE"));
  assert.match(deletion, /const hasPersistedFile = Boolean\(filePath && existsSync\(filePath\)\)/);
  assert.match(deletion, /if \(hasPersistedFile\) \{[\s\S]*?confirmSiblingShutdown/);
  assert.match(deletion, /if \(!hasPersistedFile\) \{[\s\S]*?closeIdleSession\(id, filePath\)[\s\S]*?confirmSiblingShutdown/);
});

test("delete moves the complete session bundle into TokenMonitor deleted_sessions", () => {
  assert.match(routeSource, /movePiSessionToDeleted\(persistedPath, reparentedChildren\)/);
  assert.match(routeSource, /setTokenMonitorDeletedFlag\(deletedPath, true\)/);
  assert.doesNotMatch(routeSource, /deletePiSessionTree\(filePath, reparentedChildren\)/);
  assert.doesNotMatch(routeSource, /writeFileSync/);
  assert.match(routeSource, /originalContent: content/);
  assert.match(routeSource, /nextContent: lines\.join/);
});


test("delete keeps side sessions in the parent lifecycle instead of reparenting them", () => {
  assert.match(routeSource, /listSideSessionFiles\(filePath\)/);
  assert.match(routeSource, /sideSessionPathKeys/);
  assert.match(routeSource, /if \(sideSessionPathKeys\.has\(sessionPathKey\(childPath\)\)\) continue/);
});

test("session deletion writes its assignment cleanup locally", () => {
  assert.match(routeSource, /mutateSessionAssignment/);
  assert.match(routeSource, /assignSession\(projectKey, sessionId, subprojectId\)/);
  assert.match(routeSource, /unassignSession\(sessionId, projectKey\)/);
});
