import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
});
const { AgentCommandError, isPromptRejectedError, isSessionMissingError, sendAgentCommand, sendManagedPrompt, reloadAllAgentSessions } = await jiti.import("./agent-client.ts");

test("agent command HTTP rejections are distinguishable from transport failures", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async () => new Response(
    JSON.stringify({
      error: "Authentication failed",
      code: "prompt_rejected",
      accepted: false,
    }),
    { status: 500, headers: { "Content-Type": "application/json" } },
  );

  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "hello" }),
    (error) => {
      assert.equal(error instanceof AgentCommandError, true);
      assert.equal(error.status, 500);
      assert.equal(error.message, "Authentication failed");
      assert.equal(error.code, "prompt_rejected");
      assert.equal(error.accepted, false);
      assert.equal(isPromptRejectedError(error), true);
      return true;
    },
  );

  const transportError = new TypeError("connection reset");
  globalThis.fetch = async () => {
    throw transportError;
  };

  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "hello" }),
    (error) => {
      assert.equal(error, transportError);
      assert.equal(error instanceof AgentCommandError, false);
      assert.equal(isPromptRejectedError(error), false);
      return true;
    },
  );
});

for (const [code, status] of [["session_runtime_owned", 409], ["session_archived", 409], ["session_missing", 404], ["request_denied", 403]]) {
  test(`a ${code} acknowledgement is a definitive rejection of the prompt`, async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    globalThis.fetch = async () => Response.json({ error: "Prompt was not admitted", code, accepted: false }, { status });
    await assert.rejects(sendAgentCommand("session-id", { type: "prompt", message: "hello" }), (error) => {
      assert.equal(error instanceof AgentCommandError, true);
      assert.equal(error.accepted, false);
      assert.equal(isPromptRejectedError(error), true);
      return true;
    });
    assert.equal(isPromptRejectedError(new AgentCommandError("Not confirmed", status, code)), false);
    assert.equal(isPromptRejectedError(new AgentCommandError("Already accepted", status, code, true)), false);
  });
}

test("state inspection has a bounded abort signal without imposing a deadline on prompts", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify({ success: true, data: { autoCompactionEnabled: false } }),
      { headers: { "Content-Type": "application/json" } });
  };
  assert.equal((await sendAgentCommand("one", { type: "get_state" }, "peer")).autoCompactionEnabled, false);
  assert.equal(requests[0].url, "/api/remote/agent/one?peer=peer");
  assert.equal(requests[0].options.signal instanceof AbortSignal, true);
  assert.equal(requests[0].options.signal.aborted, false);
  await sendAgentCommand("one", { type: "prompt", message: "hello" });
  assert.equal(requests[1].options.signal, undefined);
  assert.notEqual(requests[1].options.keepalive, true);
  await sendAgentCommand("one", { type: "edit_history", message: "hello", images: [{ type: "image", mimeType: "image/png", data: "A".repeat(100_000) }] });
  assert.notEqual(requests[2].options.keepalive, true);
});

test("managed prompt distinguishes admission from a reservation or unknown replay", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const command = { type: "prompt", idempotencyKey: "managed-identity-1" };
  for (const response of [
    { success: true, accepted: true, outcome: "accepted", receipt: { outcome: "running" } },
    { success: true, accepted: true, replayed: true, outcome: "running", receipt: { outcome: "running" } },
    { success: true, accepted: true, replayed: true, outcome: "completed", receipt: { outcome: "completed" } },
  ]) {
    globalThis.fetch = async () => Response.json(response);
    assert.equal((await sendManagedPrompt("session", command)).accepted, true);
  }
  for (const response of [
    { success: true, accepted: true, replayed: true, outcome: "accepted", receipt: { outcome: "accepted" } },
    { success: false, accepted: true, replayed: true, outcome: "unknown", receipt: { outcome: "unknown" } },
    { success: true, data: null },
  ]) {
    globalThis.fetch = async () => Response.json(response, { status: 202 });
    await assert.rejects(sendManagedPrompt("session", command), (error) => error instanceof AgentCommandError && error.accepted !== false);
  }
});

test("managed prompt preserves a handled extension-command admission", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => Response.json({
    success: true,
    accepted: true,
    outcome: "accepted",
    data: { handled: true },
    receipt: { outcome: "completed" },
  });
  assert.deepEqual(
    await sendManagedPrompt("session", { type: "prompt", message: "/recap" }),
    { accepted: true, handled: true },
  );
});

test("remote command and reload-all encode the complete peer identity", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    return Response.json({ success: true, data: {} });
  };
  await sendAgentCommand("session/one", { type: "reload" }, "peer&name=#1");
  await reloadAllAgentSessions("peer&name=#1");
  assert.deepEqual(urls, [
    "/api/remote/agent/session%2Fone?peer=peer%26name%3D%231",
    "/api/remote/agent/reload-all?peer=peer%26name%3D%231",
  ]);
});

test("argument completion keeps both the exact peer and cancellation signal", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const controller = new AbortController();
  let seen;
  globalThis.fetch = async (url, options) => { seen = { url, options }; return Response.json({ success: true, data: [] }); };
  await sendAgentCommand("session/one", { type: "get_argument_completions", name: "deploy", prefix: "sta" }, "peer-a", controller.signal);
  assert.equal(seen.url, "/api/remote/agent/session%2Fone?peer=peer-a");
  assert.equal(seen.options.signal, controller.signal);
});

test("only a definitive session-missing acknowledgement enables transient recovery", () => {
  assert.equal(
    isSessionMissingError(new AgentCommandError("Session not found", 404, "session_missing", false)),
    true,
  );
  assert.equal(
    isSessionMissingError(new AgentCommandError("Authentication failed", 500, "session_missing", false)),
    false,
  );
  assert.equal(
    isSessionMissingError(new AgentCommandError("Session not found", 404, "prompt_rejected", false)),
    false,
  );
  assert.equal(
    isSessionMissingError(new TypeError("connection reset")),
    false,
  );
});

test("only an explicit negative prompt acknowledgement is definitive", () => {
  assert.equal(
    isPromptRejectedError(new AgentCommandError("proxy failure", 502)),
    false,
  );
  assert.equal(
    isPromptRejectedError(new AgentCommandError("generic API failure", 500, "internal_error", false)),
    false,
  );
});
