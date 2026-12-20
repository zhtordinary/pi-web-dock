import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { acquireSessionLifecycleLease } from "../../../../bin/session-lifecycle-lease.cjs";

const routeSource = await readFile(new URL("./route.ts", import.meta.url), "utf8");

test("live session rename uses RPC write admission", () => {
  assert.match(routeSource, /live\.send\(\{ type: "set_session_name"/);
  assert.match(routeSource, /acquireSessionLifecycleLease\(getPiSessionRoots\(\)\.agentDir, id, "shared"\)/);
  assert.match(routeSource, /SessionManager\.open\(filePath\)/);
});

test("rename forwards to the paired Reader before taking a cold exclusive lease", () => {
  assert.match(routeSource, /const localOnly = new URL\(req\.url\)\.searchParams\.get\("local"\) === "1"/);
  assert.match(routeSource, /if \(!localOnly\) \{[\s\S]*?renameSiblingSession\(id, trimmedName\)/);
  assert.match(routeSource, /renameSiblingSession/);
  assert.ok(routeSource.indexOf('renameSiblingSession(id, trimmedName)') < routeSource.indexOf('acquireSessionLifecycleLease(getPiSessionRoots().agentDir, id, "exclusive")'));
});

test("a cold session rename takes the same physical ownership a runtime does", () => {
  assert.match(routeSource, /acquireSessionRuntimeOwnership\(filePath\)/);
  assert.match(routeSource, /ownership\.release\(\)/);
  assert.match(routeSource, /code === "session_runtime_owned"/);
  assert.match(routeSource, /status: 409/);
  assert.doesNotMatch(routeSource, /^import .*session-runtime-ownership/m);
  assert.match(routeSource, /await import\("@\/lib\/session-runtime-ownership"\)/);
});

test("an empty name is rejected on both rename paths", () => {
  assert.match(routeSource, /const trimmedName = name\.trim\(\)/);
  assert.match(routeSource, /Session name cannot be empty/);
});

test("a shutting-down runtime is awaited before the rename falls back to disk", () => {
  assert.match(routeSource, /live\.isShuttingDown\?\.\(\)\) \{/);
  assert.match(routeSource, /await live\.waitUntilDisposed\?\.\(\)/);
});

test("live and paired rename paths coexist with a runtime shared lifecycle lease", async t => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousBoundPort = process.env.PI_WEB_BOUND_PORT;
  const previousSessions = globalThis.__piSessions;
  const previousFetch = globalThis.fetch;
  const root = await mkdtemp(join(tmpdir(), "reader-rename-route-"));
  const agentDir = join(root, "agent");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_WEB_BOUND_PORT = "30142";
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousBoundPort === undefined) delete process.env.PI_WEB_BOUND_PORT; else process.env.PI_WEB_BOUND_PORT = previousBoundPort;
    globalThis.__piSessions = previousSessions;
    globalThis.fetch = previousFetch;
    await rm(root, { recursive: true, force: true });
  });
  const route = await createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false }).import("./route.ts");
  const liveCalls = [];
  globalThis.__piSessions = new Map([["live", {
    sessionFile: "",
    isAlive: () => true,
    isShuttingDown: () => false,
    send: async event => { liveCalls.push(event); },
  }]]);
  const liveLease = acquireSessionLifecycleLease(agentDir, "live", "shared");
  try {
    const liveResponse = await route.PATCH(new Request("http://localhost/api/sessions/live", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Live rename" }),
    }), { params: Promise.resolve({ id: "live" }) });
    assert.equal(liveResponse.status, 200, await liveResponse.clone().text());
    assert.deepEqual(liveCalls, [{ type: "set_session_name", name: "Live rename" }]);
  } finally {
    liveLease();
  }

  globalThis.__piSessions = new Map();
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "http://127.0.0.1:30141/api/sessions/sibling?local=1");
    assert.equal(options.method, "PATCH");
    assert.deepEqual(JSON.parse(options.body), { name: "Sibling rename" });
    return Response.json({ protocol: 1, sessionId: "sibling", ok: true });
  };
  const siblingLease = acquireSessionLifecycleLease(agentDir, "sibling", "shared");
  try {
    const siblingResponse = await route.PATCH(new Request("http://localhost/api/sessions/sibling", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Sibling rename" }),
    }), { params: Promise.resolve({ id: "sibling" }) });
    assert.equal(siblingResponse.status, 200, await siblingResponse.clone().text());
    assert.deepEqual(await siblingResponse.json(), { protocol: 1, sessionId: "sibling", ok: true });
  } finally {
    siblingLease();
  }
});

test("session detail projects Reader context source without treating it as a fork", () => {
  assert.match(routeSource, /parentSessionId,/);
  assert.match(routeSource, /contextSourceSessionId: \(header as unknown as ReaderSessionHeader \| null\)\?\.contextSourceSessionId/);
});

test("persisted deletion is admitted as a direct deleted-session move", () => {
  const deletion = routeSource.slice(routeSource.indexOf("export async function DELETE"));
  assert.match(routeSource, /POST as admitSessionMove/);
  assert.match(deletion, /destination: "delete"/);
  assert.match(deletion, /operationId/);
  assert.match(deletion, /status: admission\.status === 200 \? 200 : 202/);
  const persistedPath = deletion.slice(deletion.indexOf("const operationId"));
  assert.doesNotMatch(persistedPath, /movePiSessionToDeleted/);
  assert.doesNotMatch(persistedPath, /controlSiblingSession/);
  assert.doesNotMatch(deletion, /writeFileSync/);
});

test("proxied deletion preserves the incoming Host for internal admission", () => {
  const deletion = routeSource.slice(routeSource.indexOf("export async function DELETE"));
  assert.match(deletion, /if \(!headers\.has\("host"\)\) headers\.set\("host", new URL\(req\.url\)\.host\)/);
  assert.doesNotMatch(deletion, /\n\s*headers\.set\("host", new URL\(req\.url\)\.host\);\n/);
});

test("runtime-only draft deletion keeps the local no-transcript cleanup path", () => {
  const deletion = routeSource.slice(routeSource.indexOf("export async function DELETE"));
  assert.match(deletion, /const hasPersistedFile = Boolean\(filePath && existsSync\(filePath\)\)/);
  assert.match(deletion, /if \(!hasPersistedFile\) \{[\s\S]*?closeIdleSession\(id, filePath\)/);
  assert.match(deletion, /if \(!existsSync\(filePath\)\) \{[\s\S]*?deleted: true/);
});

test("the delete route leaves runtime coordination and deleted_sessions moving to the move coordinator", () => {
  assert.match(routeSource, /destination: "delete"/);
  assert.doesNotMatch(routeSource, /sessionArchiveFiles/);
  assert.doesNotMatch(routeSource, /acquireStateWriteLock/);
  assert.doesNotMatch(routeSource, /deletePiSessionTree\(filePath/);
});
