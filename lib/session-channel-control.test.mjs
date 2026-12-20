import assert from "node:assert/strict";
import test from "node:test";
import { closeSiblingArchiveRuntimes, controlSiblingArchiveBarrier, controlSiblingSession, readSiblingExecution, readSiblingRuntimeGeneration, renameSiblingSession } from "./session-channel-control.ts";
const originalFetch = globalThis.fetch, originalPort = process.env.PI_WEB_BOUND_PORT;
test.after(() => { globalThis.fetch = originalFetch; if (originalPort === undefined) delete process.env.PI_WEB_BOUND_PORT; else process.env.PI_WEB_BOUND_PORT = originalPort; });
test("sibling control only uses the paired loopback port and bounded local scope", async () => {
  process.env.PI_WEB_BOUND_PORT = "30141";
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "http://127.0.0.1:30142/api/sessions/a%2Fb/stop?local=1");
    assert.equal(options.redirect, "error"); assert.equal(options.method, "POST");
    return Response.json({ protocol: 1, sessionId: "a/b", stopped: true });
  };
  assert.equal((await controlSiblingSession("a/b", "stop")).stopped, true);
});
test("sibling rename uses the paired local PATCH endpoint and exact identity", async () => {
  process.env.PI_WEB_BOUND_PORT = "30141";
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "http://127.0.0.1:30142/api/sessions/a%2Fb?local=1");
    assert.equal(options.method, "PATCH");
    assert.deepEqual(JSON.parse(options.body), { name: "Renamed" });
    return Response.json({ protocol: 1, sessionId: "a/b", ok: true });
  };
  assert.deepEqual(await renameSiblingSession("a/b", "Renamed"), { protocol: 1, sessionId: "a/b", ok: true });
});

test("paired control carries the configured web password without exposing it in the URL", async () => {
  process.env.PI_WEB_BOUND_PORT = "30141";
  const previousPassword = process.env.PI_WEB_PASSWORD;
  process.env.PI_WEB_PASSWORD = "fixture-password";
  try {
    globalThis.fetch = async (_url, options) => {
      assert.equal(options.headers.Authorization, "Basic " + Buffer.from("pi:fixture-password").toString("base64"));
      return Response.json({ protocol: 1, sessionId: "a", stopped: true });
    };
    assert.equal((await controlSiblingSession("a", "stop")).stopped, true);
  } finally {
    if (previousPassword === undefined) delete process.env.PI_WEB_PASSWORD;
    else process.env.PI_WEB_PASSWORD = previousPassword;
  }
});

test("sibling archive barriers carry the operation identity and require a valid observation", async () => {
  process.env.PI_WEB_BOUND_PORT = "30141";
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "http://127.0.0.1:30142/api/sessions/session-1/archive-barrier?local=1");
    assert.deepEqual(JSON.parse(options.body), { action: "prepare", operationId: "archive-1" });
    return Response.json({ protocol: 1, archiveBarrier: 2, sessionId: "session-1", hadRuntime: true, runtimeGeneration: "boot-1", observation: { participant: "session-recap-title", status: "busy", kind: "recap", workId: "work-1" }, execution: { active: false, parentActive: false, retrying: false, backgroundRunIds: [], queuedCount: 0 } });
  };
  const observed = await controlSiblingArchiveBarrier("session-1", "prepare", "archive-1");
  assert.equal(observed.hadRuntime, true);
  assert.equal(observed.observation.workId, "work-1");
  globalThis.fetch = async () => Response.json({ protocol: 1, archiveBarrier: 2, sessionId: "session-1", hadRuntime: true, runtimeGeneration: "boot-1", observation: { participant: "session-recap-title", status: "busy" }, execution: { active: false, parentActive: false, retrying: false, backgroundRunIds: [], queuedCount: 0 } });
  await assert.rejects(controlSiblingArchiveBarrier("session-1", "prepare", "archive-1"), /observation is unavailable/);
});

test("archive shutdown supplies exact generation identities and requires confirmation", async () => {
  process.env.PI_WEB_BOUND_PORT = "30141";
  globalThis.fetch = async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body), { action: "close", operationId: "archive-1", expected: [{ sessionId: "session-1", runtimeGeneration: "boot-1" }] });
    return Response.json({ protocol: 1, archiveBarrier: 2, sessionId: "session-1", hadRuntime: true, closed: true });
  };
  await closeSiblingArchiveRuntimes("session-1", "archive-1", new Map([["session-1", "boot-1"]]));
  globalThis.fetch = async () => Response.json({ protocol: 1, archiveBarrier: 2, sessionId: "session-1", hadRuntime: true });
  await assert.rejects(closeSiblingArchiveRuntimes("session-1", "archive-1", new Map([["session-1", "boot-1"]])), /not confirmed/);
});

test("an older sibling cannot use a disk guard or an absence snapshot as runtime proof", async () => {
  process.env.PI_WEB_BOUND_PORT = "30141";
  globalThis.fetch = async () => new Response("not found", { status: 404 });
  await assert.rejects(controlSiblingArchiveBarrier("session-1", "prepare", "archive-1"), /endpoint is unavailable/);
  globalThis.fetch = async () => Response.json({ protocol: 1, sessionId: "session-1", hadRuntime: false });
  await assert.rejects(controlSiblingArchiveBarrier("session-1", "prepare", "archive-1"), /compatible archive barrier/);
  globalThis.fetch = async () => { throw new Error("timeout"); };
  await assert.rejects(controlSiblingArchiveBarrier("session-1", "prepare", "archive-1"), /could not be confirmed/);
});

test("unconfigured channels do not guess another server", async () => {
  delete process.env.PI_WEB_BOUND_PORT;
  globalThis.fetch = async () => { throw new Error("must not fetch"); };
  assert.equal(await controlSiblingSession("a", "shutdown"), null);
});
test("only connection refusal establishes absence; timeouts and wrong identities stay errors", async () => {
  process.env.PI_WEB_BOUND_PORT = "30142";
  globalThis.fetch = async () => { throw Object.assign(new Error("refused"), { cause: { code: "ECONNREFUSED" } }); };
  assert.equal(await controlSiblingSession("a", "shutdown"), null);
  globalThis.fetch = async () => { throw new Error("timeout"); };
  await assert.rejects(controlSiblingSession("a", "shutdown"), /could not be confirmed/);
  globalThis.fetch = async () => Response.json({ protocol: 1, sessionId: "foreign", ok: true });
  await assert.rejects(controlSiblingSession("a", "shutdown"), /compatible/);
});
test("an HTTP acknowledgement without successful closure is not shutdown proof", async () => {
  process.env.PI_WEB_BOUND_PORT = "30142";
  for (const ok of [false, undefined]) {
    globalThis.fetch = async () => Response.json({ protocol: 1, sessionId: "a", ok });
    await assert.rejects(controlSiblingSession("a", "shutdown"), /not confirmed/);
  }
});
test("sibling runtime identity is read without starting a session", async () => {
  process.env.PI_WEB_BOUND_PORT = "30142";
  globalThis.fetch = async (url) => {
    assert.equal(url, "http://127.0.0.1:30141/api/agent/session-1/live?limit=1&maxBytes=4096");
    return Response.json({ runtimeStatus: "live", sessionId: "session-1", bootId: "boot-1", outcome: "unknown" }, { status: 503 });
  };
  assert.equal(await readSiblingRuntimeGeneration("session-1"), "boot-1");
  globalThis.fetch = async () => Response.json({ runtimeStatus: "not_live", sessionId: "session-1" }, { status: 404 });
  assert.equal(await readSiblingRuntimeGeneration("session-1"), null);
  globalThis.fetch = async () => Response.json({ runtimeStatus: "live", sessionId: "other", bootId: "boot-2" });
  await assert.rejects(readSiblingRuntimeGeneration("session-1"), /identity is incompatible/);
});

test("read-only observation tolerates the legacy running-session snapshot", async () => {
  process.env.PI_WEB_BOUND_PORT = "30142";
  globalThis.fetch = async () => Response.json({ sessionListVersion: 1, runningSessionIds: ["legacy"] });
  const snapshot = await readSiblingExecution();
  assert.equal(snapshot.complete, false);
  assert.deepEqual(snapshot.execution.legacy, { parentActive: true, retrying: false, unattended: false, backgroundRunIds: [], queuedCount: 0, active: true });
});
test("read-only observation degrades to an incomplete snapshot on timeout", async () => {
  process.env.PI_WEB_BOUND_PORT = "30142";
  globalThis.fetch = async () => { throw new Error("timeout"); };
  assert.deepEqual(await readSiblingExecution(), { execution: {}, complete: false });
});
