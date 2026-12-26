import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { setImmediate as nextMacrotask, setTimeout as delay } from "node:timers/promises";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

// The host's waits use unref'd timers, so they never keep a server process alive. Node 22's test
// runner cancels a test whose only pending work is such a timer; this keeps the loop running meanwhile.
const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));

const jiti = createJiti(import.meta.url, { moduleCache: false });
const {
  McpHost,
  resolveMcpIdleMs,
  untrustedProjectServerEntries,
  watchConnection,
  watchTransport,
  withReachableExposure,
} = await jiti.import("./mcp-host.ts");
const { loadPiSdkInternals } = await jiti.import("./pi-sdk-internals.ts");
const { mcpConfigKey } = await jiti.import("./mcp-config-key.ts");
const { readMcpOverview } = await jiti.import("./mcp-config-read.ts");
const { clearMcpStatuses, mcpStatusCount, readMcpHostInactive, readMcpStatus, recordMcpStatus } = await jiti.import("./mcp-status.ts");

class FakeTransport {
  sent = [];
  messageListeners = new Set();
  closeListeners = new Set();
  /** What the next `send` rejects with, as a transport whose request failed. */
  sendError;
  deferClose = false;
  async send(message) {
    this.sent.push(message);
    const error = this.sendError;
    this.sendError = undefined;
    if (error) throw error;
  }
  onMessage(listener) {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }
  onClose(listener) {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }
  receive(message) {
    for (const listener of this.messageListeners) listener(message);
  }
  /** The client closes it. */
  close() {
    if (!this.deferClose) this.drop();
  }
  /** It closes by itself, as a stdio transport does when its server exits. */
  drop() {
    for (const listener of this.closeListeners) listener();
  }
  /** The client side of a handshake: initialize answered, then initialized sent. */
  async handshake(capabilities) {
    await this.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
    this.receive({ jsonrpc: "2.0", id: 0, result: {
      protocolVersion: "2025-06-18", capabilities, serverInfo: { name: "fixture", version: "1" },
    } });
    await this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }
}

test("PI_WEB_MCP_IDLE_MS defaults to 10 minutes and 0 keeps servers connected", (t) => {
  t.mock.method(console, "warn", () => {});
  assert.equal(resolveMcpIdleMs(undefined), 600_000);
  assert.equal(resolveMcpIdleMs(" "), 600_000);
  assert.equal(resolveMcpIdleMs("0"), 0);
  assert.equal(resolveMcpIdleMs("1500"), 1500);
  assert.equal(resolveMcpIdleMs("soon"), 600_000);
  assert.equal(resolveMcpIdleMs("-1"), 600_000);
});

test("without a codemode sandbox, script-only tools are offered through tool_search", () => {
  // The config is loadMcpConfig()'s: its validator already read `codemode-deferred` as `codemode`.
  const config = { command: "srv", toolExposure: { a: "hidden", b: "direct", c: "codemode" } };
  assert.equal(withReachableExposure(config, true), config);
  assert.deepEqual(withReachableExposure(config, false), {
    command: "srv",
    exposure: "deferred",
    toolExposure: { a: "hidden", b: "direct", c: "deferred" },
  });
  assert.deepEqual(withReachableExposure({ url: "https://x", exposure: "direct" }, false), { url: "https://x", exposure: "direct" });
  assert.deepEqual(withReachableExposure({ url: "https://x", exposure: "hidden" }, false), { url: "https://x", exposure: "hidden" });
});

function watched(transport) {
  const outcomes = [];
  watchConnection(transport, (outcome) => outcomes.push(outcome));
  return outcomes;
}

test("a connection is ready once its tool lists are answered, every page of them", async () => {
  const transport = new FakeTransport();
  const outcomes = watched(transport);
  await transport.handshake({ tools: {} });
  await nextMacrotask();
  assert.deepEqual(outcomes, [], "tools are expected but not listed yet");

  await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  transport.receive({ jsonrpc: "2.0", id: 1, result: { tools: [], nextCursor: "2" } });
  // The client asks for the next page in the microtasks that follow the answer.
  await Promise.resolve();
  await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { cursor: "2" } });
  await nextMacrotask();
  assert.deepEqual(outcomes, []);

  // A server-initiated request is not an answer.
  transport.receive({ jsonrpc: "2.0", id: 7, method: "roots/list" });
  transport.receive({ jsonrpc: "2.0", id: 2, result: { tools: [] } });
  await nextMacrotask();
  assert.deepEqual(outcomes, ["ready"]);
  transport.close();
  assert.deepEqual(outcomes, ["ready"]);
});

test("discovery and every list page accept only the SDK's normalized decimal response IDs", async () => {
  const transport = new FakeTransport();
  const outcomes = watched(transport);
  await transport.send({ jsonrpc: "2.0", id: 1, method: "server/discover" });
  const discovery = { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } };
  transport.receive({ jsonrpc: "2.0", id: "01", result: discovery });
  await nextMacrotask();
  assert.deepEqual(outcomes, [], "a noncanonical ID is not the discovery response");
  transport.receive({ jsonrpc: "2.0", id: "1", result: discovery });
  await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  transport.receive({ jsonrpc: "2.0", id: "02", result: { tools: [] } });
  transport.receive({ jsonrpc: "1.0", id: "2", result: { tools: [] } });
  transport.receive({ jsonrpc: "2.0", id: "2", result: { tools: [] }, error: { code: -32603, message: "bad" } });
  await nextMacrotask();
  assert.deepEqual(outcomes, [], "noncanonical IDs and invalid RPCs do not answer the list request");
  transport.receive({ jsonrpc: "2.0", id: "2", result: { tools: [], nextCursor: "next" } });
  await Promise.resolve();
  await transport.send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor: "next" } });
  await nextMacrotask();
  assert.deepEqual(outcomes, [], "the last page is still pending");
  transport.receive({ jsonrpc: "2.0", id: "3", result: { tools: [] } });
  await nextMacrotask();
  assert.deepEqual(outcomes, ["ready"]);
});

test("a tools/list error with a normalized ID cannot make a connection ready", async () => {
  const transport = new FakeTransport();
  const outcomes = watched(transport);
  await transport.handshake({ tools: {} });
  await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  transport.receive({ jsonrpc: "2.0", id: "1", error: { code: -32603, message: "failed" } });
  await nextMacrotask();
  assert.deepEqual(outcomes, []);
  transport.close();
  assert.deepEqual(outcomes, ["closed"]);
});

test("invalid tools/list pages and unfinished pagination cannot report ready", async () => {
  for (const result of [null, { tools: null }, { tools: [{ name: "missing-schema" }] }, { tools: [], nextCursor: 7 }]) {
    const transport = new FakeTransport();
    const outcomes = watched(transport);
    await transport.handshake({ tools: {} });
    await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    transport.receive({ jsonrpc: "2.0", id: "1", result });
    transport.receive({ jsonrpc: "2.0", id: "1", result: { tools: [] } });
    await nextMacrotask();
    assert.deepEqual(outcomes, [], "a duplicate response cannot repair an invalid page");
    transport.close();
    assert.deepEqual(outcomes, ["closed"]);
  }

  const paginated = new FakeTransport();
  const outcomes = watched(paginated);
  await paginated.handshake({ tools: {} });
  await paginated.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  paginated.receive({ jsonrpc: "2.0", id: "1", result: { tools: [], nextCursor: "next" } });
  await nextMacrotask();
  assert.deepEqual(outcomes, [], "the cursor requires another page");
  await paginated.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { cursor: "next" } });
  paginated.receive({ jsonrpc: "2.0", id: "2", result: { tools: [], nextCursor: "next" } });
  await nextMacrotask();
  assert.deepEqual(outcomes, [], "the SDK rejects a duplicate cursor");
  paginated.close();
  assert.deepEqual(outcomes, ["closed"]);
});

test("concurrent list pages with the same cursor remain separately pending", async () => {
  const transport = new FakeTransport();
  const outcomes = watched(transport);
  await transport.handshake({ tools: {} });
  for (const id of [1, 2]) await transport.send({ jsonrpc: "2.0", id, method: "tools/list" });
  for (const id of ["1", "2"]) transport.receive({ jsonrpc: "2.0", id, result: { tools: [], nextCursor: "next" } });
  await transport.send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor: "next" } });
  transport.receive({ jsonrpc: "2.0", id: "3", result: { tools: [] } });
  await nextMacrotask();
  assert.deepEqual(outcomes, [], "the second cursor still needs its page");
  await transport.send({ jsonrpc: "2.0", id: 4, method: "tools/list", params: { cursor: "next" } });
  transport.receive({ jsonrpc: "2.0", id: "4", result: { tools: [] } });
  await nextMacrotask();
  assert.deepEqual(outcomes, ["ready"]);
});

test("refresh context stays local to its transport and notification type", async () => {
  const first = new FakeTransport();
  const second = new FakeTransport();
  const firstOutcomes = watched(first);
  const secondOutcomes = watched(second);
  await first.handshake({ tools: {} });
  await second.handshake({ tools: {} });
  await first.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  let secondRequest;
  first.onMessage((message) => {
    if (message.method !== "notifications/tools/list_changed") return;
    secondRequest = second.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    void first.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  });
  first.receive({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  await secondRequest;
  second.receive({ jsonrpc: "2.0", id: "1", result: { tools: [] } });
  first.receive({ jsonrpc: "2.0", id: "1", result: { tools: [] } });
  await nextMacrotask();
  assert.deepEqual(secondOutcomes, ["ready"], "another transport's request is not a refresh");
  assert.deepEqual(firstOutcomes, ["ready"], "the unfinished refresh does not hold the initial list");
  first.close();
  second.close();

  for (const notification of [
    { jsonrpc: "2.0", method: "notifications/message" },
    { jsonrpc: "2.0", id: 99, method: "notifications/tools/list_changed" },
  ]) {
    const transport = new FakeTransport();
    const outcomes = watched(transport);
    await transport.handshake({ tools: {} });
    let request;
    transport.onMessage((message) => {
      if (message === notification) request = transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    });
    transport.receive(notification);
    await request;
    transport.receive({ jsonrpc: "2.0", id: "1", result: { tools: [] } });
    await nextMacrotask();
    assert.deepEqual(outcomes, ["ready"], "other notifications and requests do not mark a refresh");
    transport.close();
  }
});

test("message observation preserves receiver, message, listener order and unsubscribe", async () => {
  const transport = new FakeTransport();
  const original = transport.onMessage;
  transport.onMessage = function (listener) {
    assert.equal(this, transport);
    return original.call(this, listener);
  };
  const registration = transport.onMessage;
  watched(transport);
  const message = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
  const seen = [];
  const removeFirst = transport.onMessage(function (received) {
    assert.equal(this, undefined);
    assert.equal(received, message);
    seen.push("first");
  });
  assert.equal(transport.onMessage, registration, "the one-shot client hook restores the original registration method");
  const removeSecond = transport.onMessage(function (received) {
    assert.equal(this, undefined);
    assert.equal(received, message);
    seen.push("second");
  });
  transport.receive(message);
  assert.deepEqual(seen, ["first", "second"]);
  removeFirst();
  seen.length = 0;
  transport.receive(message);
  assert.deepEqual(seen, ["second"]);
  transport.close();
  seen.length = 0;
  transport.receive(message);
  assert.deepEqual(seen, ["second"], "closing observation does not suppress messages");
  removeSecond();
  seen.length = 0;
  transport.receive(message);
  assert.deepEqual(seen, []);

  const other = new FakeTransport();
  const outcomes = watched(other);
  await other.handshake({ tools: {} });
  let request;
  other.onMessage(() => {}); // The SDK client is the first subscriber after the factory returns.
  other.onMessage((received) => {
    if (received === message) request = other.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  });
  other.receive(message);
  assert.ok(request);
  await request;
  other.receive({ jsonrpc: "2.0", id: "1", result: { tools: [] } });
  await nextMacrotask();
  assert.deepEqual(outcomes, ["ready"], "later listeners do not inherit the SDK refresh scope");
  other.close();

  const unopened = new FakeTransport();
  const inheritedRegistration = unopened.onMessage;
  watched(unopened);
  assert.notEqual(unopened.onMessage, inheritedRegistration);
  unopened.close();
  assert.equal(unopened.onMessage, inheritedRegistration, "closing before the client attaches removes the hook");
  assert.equal(Object.hasOwn(unopened, "onMessage"), false);
});

test("stateless tools/list requires a complete result type", async () => {
  const transport = new FakeTransport();
  const outcomes = watched(transport);
  await transport.send({ jsonrpc: "2.0", id: 0, method: "server/discover" });
  transport.receive({ jsonrpc: "2.0", id: "0", result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } });
  await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  transport.receive({ jsonrpc: "2.0", id: "1", result: { tools: [], resultType: "input_required" } });
  await nextMacrotask();
  assert.deepEqual(outcomes, []);
  transport.close();
  assert.deepEqual(outcomes, ["closed"]);
});

test("a server without lists is ready after the handshake, and a closed one is not", async () => {
  const bare = new FakeTransport();
  const bareOutcomes = watched(bare);
  await bare.handshake({ prompts: {} });
  await nextMacrotask();
  assert.deepEqual(bareOutcomes, ["ready"]);

  // The SDK lists resources only when a resource tool asks, never while connecting.
  const resources = new FakeTransport();
  const resourceOutcomes = watched(resources);
  await resources.handshake({ resources: {} });
  await nextMacrotask();
  assert.deepEqual(resourceOutcomes, ["ready"]);

  const closed = new FakeTransport();
  const closedOutcomes = watched(closed);
  closed.close();
  await closed.handshake({});
  await nextMacrotask();
  assert.deepEqual(closedOutcomes, ["closed"]);
});

function named(name, message = name) {
  const error = new Error(message);
  error.name = name;
  return error;
}

class FakeConnectionClosedError extends Error {
  constructor() {
    super("MCP connection closed");
    this.name = "McpConnectionClosedError";
  }
}

function brokenPipe() {
  return Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
}

test("transport observers preserve send options, receiver and cancellation during authorization recovery", async () => {
  for (const observer of ["connection", "transport"]) {
    const transport = new FakeTransport();
    const calls = [];
    const dispatches = [];
    let recover;
    const recovery = new Promise((resolve) => { recover = resolve; });
    const completed = Promise.resolve();
    transport.send = function (message, ...args) {
      calls.push({ receiver: this, message, args });
      if (message.method !== "tools/call") return completed;
      dispatches.push("initial 401");
      return recovery.then(() => {
        if (args[0]?.signal?.aborted) throw new Error("request cancelled");
        dispatches.push("after authorization");
      });
    };
    if (observer === "connection") watchConnection(transport, () => {});
    else watchTransport(transport, true, () => {});

    const controller = new AbortController();
    const headers = { "Mcp-Param-example": "value" };
    const options = { signal: controller.signal, headers };
    const extra = {};
    const sent = transport.send({ jsonrpc: "2.0", id: 1, method: "ping" }, options, extra);
    if (observer === "connection") assert.equal(sent, completed, "the inner observer returns the original promise");
    await sent;
    assert.equal(calls[0].receiver, transport, observer);
    assert.equal(calls[0].args[0], options, observer);
    assert.equal(calls[0].args[0].headers, headers, observer);
    assert.equal(calls[0].args[1], extra, observer);

    const pending = transport.send({ jsonrpc: "2.0", id: 2, method: "tools/call" }, options, extra);
    assert.deepEqual(dispatches, ["initial 401"]);
    controller.abort();
    recover();
    await assert.rejects(pending, /request cancelled/);
    assert.equal(calls[1].receiver, transport, observer);
    assert.equal(calls[1].args[0], options, observer);
    assert.equal(calls[1].args[0].signal, controller.signal, observer);
    assert.deepEqual(dispatches, ["initial 401"], "an abandoned write must not be dispatched after recovery");

    const throwing = new FakeTransport();
    const failure = new Error("synchronous send failure");
    throwing.send = () => { throw failure; };
    if (observer === "connection") watchConnection(throwing, () => {});
    else watchTransport(throwing, false, () => {});
    assert.throws(() => throwing.send({}, options), (error) => error === failure);
  }
});

test("a transport is followed for its whole life, with what made it fail", async () => {
  // A spawn failure: start rejects, then the transport closes.
  const spawnFailed = new FakeTransport();
  spawnFailed.start = async () => {
    throw new Error("spawn lint-mcp ENOENT");
  };
  const spawnEvents = [];
  watchTransport(spawnFailed, false, (event) => spawnEvents.push(event));
  await assert.rejects(spawnFailed.start(), /ENOENT/);
  spawnFailed.close();
  assert.deepEqual(spawnEvents, [{ type: "failed", authRequired: false, error: new Error("spawn lint-mcp ENOENT") }]);

  // The server's error answer to initialize, and the stderr a stdio server wrote; a request on the
  // closed transport says nothing more.
  const refused = new FakeTransport();
  refused.stderr = "  config missing\n";
  const refusedEvents = [];
  watchTransport(refused, false, (event) => refusedEvents.push(event));
  await refused.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
  refused.receive({ jsonrpc: "2.0", id: 0, error: { code: -32603, message: "unsupported protocol" } });
  refused.sendError = named("McpConnectionClosedError", "MCP connection closed");
  await assert.rejects(refused.send({ jsonrpc: "2.0", method: "notifications/cancelled" }));
  refused.drop();
  assert.deepEqual(refusedEvents, [{ type: "failed", authRequired: false, error: "unsupported protocol", stderr: "config missing" }]);

  // A sign-in: an OAuth server's 401 too, but not a 401 of a server with its own Authorization header.
  for (const [error, usesOAuth, authRequired] of [
    [named("McpOAuthAuthorizationRequiredError"), false, true],
    [named("McpAuthRequiredError"), true, true],
    [named("McpAuthRequiredError"), false, false],
  ]) {
    const transport = new FakeTransport();
    const events = [];
    watchTransport(transport, usesOAuth, (event) => events.push(event));
    transport.sendError = error;
    await assert.rejects(transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" }));
    transport.close();
    assert.equal(events[0].authRequired, authRequired, `${error.name}, OAuth ${usesOAuth}`);
    assert.equal(events[0].error === undefined, authRequired, "a sign-in is no failure");
  }

  // Ready, then dropped by itself; or ready, then closed by the client.
  for (const [end, dropped] of [["drop", true], ["close", false]]) {
    const transport = new FakeTransport();
    const events = [];
    watchTransport(transport, false, (event) => events.push(event));
    await transport.handshake({});
    await nextMacrotask();
    transport[end]();
    assert.deepEqual(events, [{ type: "ready" }, { type: "closed", dropped, authRequired: false }], end);
  }
});

// ---------------------------------------------------------------------------

/** The server names an untrusted project's `.pi/mcp.json` declares, as the host reads them. */
const untrustedProjectServerNames = (cwd) => untrustedProjectServerEntries(cwd).map(([name]) => name);

const MCP_COMMAND = { name: "mcp", sourceInfo: { path: "builtin:mcp" } };

function entry(name, config, scope = "global") {
  return { name, config, source: `/agent/${scope}.json`, scope };
}

/**
 * A pi whose MCP extension connects what is registered through the host's
 * transport factory, when the test says so.
 */
function setup({ servers = [], commands = [MCP_COMMAND], codemodeAvailable = true, projectTrusted = true, pi: piOverrides = {}, ...options } = {}) {
  const handlers = new Map();
  const log = [];
  const registered = new Map();
  const pi = {
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    getCommands: () => commands,
    registerMcpServer(name, config) {
      if (name === "taken") throw new Error(`MCP server "taken" is registered by /ext/other.ts`);
      registered.set(name, config);
      log.push(`register ${name}`);
    },
    unregisterMcpServer(name) {
      registered.delete(name);
      log.push(`unregister ${name}`);
    },
    ...piOverrides,
  };
  const config = { servers };
  const loads = [];
  const trustReads = [];
  const host = new McpHost({
    agentDir: "/agent",
    internals: {
      McpConnectionClosedError: FakeConnectionClosedError,
      loadMcpConfig: (loadOptions) => {
        loads.push(loadOptions);
        return { servers: config.servers, errors: [] };
      },
    },
    codemodeAvailable: () => codemodeAvailable,
    mayReadProjectConfig: (cwd) => {
      trustReads.push(cwd);
      return projectTrusted;
    },
    promptWaitMs: 5_000,
    idleMs: 0,
    ...options,
  });
  host.extension().factory(pi);
  // The wrapper's snapshot; the host must not read it.
  const ctx = {
    cwd: "/project",
    isProjectTrusted: () => {
      throw new Error("the host read the wrapper's trust snapshot");
    },
    isIdle: () => true,
    sessionManager: { getSessionId: () => "session-1" },
  };
  const emit = (event) => {
    for (const handler of handlers.get(event) ?? []) handler({ type: event }, ctx);
  };
  emit("session_start");
  const transports = new Map();
  const factory = host.wrapTransportFactory((serverEntry) => {
    if (serverEntry.config.command === "broken") throw new Error("env \"TOKEN\" references PI_WEB_PASSWORD");
    const token = serverEntry.config.env?.TOKEN;
    if (token?.startsWith("!")) {
      throw new Error(`Failed to resolve MCP server "${serverEntry.name}" env "TOKEN" from shell command: ${token.slice(1)}`);
    }
    const transport = new FakeTransport();
    transports.set(serverEntry.name, transport);
    return transport;
  });
  /**
   * What the MCP extension does for a registered server: open its transport,
   * the first time and at every reconnect. An OAuth server's connection
   * passes an auth provider.
   */
  const connect = (name, authProvider) =>
    factory({ name, config: registered.get(name), source: "<inline:pi-web-mcp-host>", scope: "extension" }, "/project", authProvider);
  return { host, log, registered, config, loads, trustReads, emit, ctx, transports, connect, factory };
}

test("nothing is registered until a prompt, then only the servers that may connect", async () => {
  const { host, log, registered } = setup({
    servers: [
      entry("docs", { url: "https://docs.example/mcp" }),
      entry("off", { command: "srv", enabled: false }),
      entry("repo", { command: "repo-srv" }, "project"),
      entry("taken", { command: "srv" }),
    ],
    // Nothing connects here, so the prompt would wait the whole time.
    promptWaitMs: 10,
  });
  assert.deepEqual(log, []);

  await host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(log, ["register docs", "register repo"]);
  assert.deepEqual([...registered.keys()], ["docs", "repo"]);
  assert.deepEqual(host.serverStates(), [
    { name: "docs", scope: "global", state: "connecting" },
    { name: "repo", scope: "project", state: "connecting" },
    { name: "taken", scope: "global", state: "not-registered", error: "MCP server \"taken\" is registered by /ext/other.ts" },
  ]);
});

test("project entries follow the project's trust, which the SDK applies when it reads mcp.json", async () => {
  const trusted = setup({ promptWaitMs: 10 });
  await trusted.host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(trusted.loads, [{ agentDir: "/agent", cwd: "/project", projectTrusted: true }]);
  assert.deepEqual(trusted.trustReads, ["/project"]);

  const untrusted = setup({ projectTrusted: false, promptWaitMs: 10 });
  await untrusted.host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(untrusted.loads, [{ agentDir: "/agent", cwd: "/project", projectTrusted: false }]);
  // Asked again on every sync, never cached.
  await untrusted.host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(untrusted.trustReads, ["/project", "/project"]);
});

test("a prompt waits for servers with direct tools still connecting, until they are ready", async () => {
  const { host, connect, transports } = setup({ servers: [entry("docs", { command: "docs-srv", toolExposure: { search: "direct" } })] });
  let prepared = false;
  const preparing = host.prepareForPrompt(new AbortController().signal).then(() => {
    prepared = true;
  });
  await delay(10);
  connect("docs");
  await delay(10);
  assert.equal(prepared, false);
  await transports.get("docs").handshake({});
  await preparing;
  assert.deepEqual(host.serverStates(), [{ name: "docs", scope: "global", state: "ready" }]);
});

test("Stop ends the wait at once", async () => {
  const { host, connect } = setup({ servers: [entry("slow", { command: "slow-srv" })] });
  const controller = new AbortController();
  const started = Date.now();
  const preparing = host.prepareForPrompt(controller.signal);
  await delay(10);
  connect("slow");
  controller.abort();
  await preparing;
  assert.ok(Date.now() - started < 1_000);
});

test("a prompt does not wait for servers whose tools reach the model through Code mode or tool search", async () => {
  const { host, connect, transports } = setup({
    servers: [entry("docs", { command: "docs-srv" }), entry("search", { command: "search-srv", exposure: "deferred" })],
    promptWaitMs: 60_000,
  });
  const started = Date.now();
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("docs");
  connect("search");
  await preparing;
  assert.ok(Date.now() - started < 1_000, "the SDK's extension waits for them when a script or tool_search needs them");
  assert.deepEqual(host.serverStates().map((server) => server.state), ["connecting", "connecting"]);
  await transports.get("docs").handshake({});
  await nextMacrotask();
  assert.equal(host.serverStates()[0].state, "ready");
});

test("an isolated prompt waits for required deferred namespaces but not unrelated servers", async () => {
  const { host, connect, transports } = setup({ servers: [
    entry("required-server", { command: "required", exposure: "deferred", description: "Known" }),
    entry("other", { command: "other", exposure: "deferred", description: "Known" }),
  ] });
  const controller = new AbortController();
  let prepared = false;
  try {
    const preparing = host.prepareForPrompt(controller.signal, { requiredNamespaces: new Set(["mcp__required_server"]) })
      .then(() => { prepared = true; });
    await delay(10);
    connect("required-server");
    connect("other");
    await delay(10);
    assert.equal(prepared, false, "an active tool needs its server even when its summary is fixed");
    await transports.get("required-server").handshake({});
    await preparing;
    assert.deepEqual(host.serverStates().map(({ name, state }) => [name, state]), [["other", "connecting"], ["required-server", "ready"]]);
  } finally { controller.abort(); host.dispose(); }
});

test("a required extension MCP server is awaited before its transport opens", async () => {
  const config = { command: "srv", exposure: "deferred", description: "Known" };
  const server = { name: "plugin-server", config, extensionPath: "/extension/server.ts" };
  const { host, factory } = setup({ pi: { getMcpServers: () => [server] } });
  const controller = new AbortController();
  let prepared = false;
  try {
    const preparing = host.prepareForPrompt(controller.signal, { requiredNamespaces: new Set(["mcp__plugin_server"]) })
      .then(() => { prepared = true; });
    await delay(10);
    assert.equal(prepared, false);
    const transport = factory({ name: "plugin-server", config, source: "/extension/server.ts", scope: "extension" }, "/project");
    await transport.handshake({});
    await preparing;
  } finally { controller.abort(); host.dispose(); }
});

test("stopping an isolated prompt ends its required namespace wait", async () => {
  const { host, connect } = setup({ servers: [entry("slow", { command: "slow", exposure: "deferred" })], promptWaitMs: 60_000 });
  const controller = new AbortController();
  try {
    const preparing = host.prepareForPrompt(controller.signal, { requiredNamespaces: new Set(["mcp__slow"]) });
    await delay(10);
    connect("slow");
    controller.abort();
    await preparing;
  } finally { controller.abort(); host.dispose(); }
});

test("an isolated cache probe waits only for matching dynamic MCP summaries", async () => {
  const { host, connect, transports } = setup({
    servers: [entry("github", { command: "github" }), entry("static", { command: "static", description: "Already known" }),
      entry("other", { command: "other" })],
    promptWaitMs: 2_000,
  });
  let prepared = false;
  const preparing = host.prepareForPrompt(new AbortController().signal, {
    summaryNamespaces: new Set(["mcp__github", "mcp__static"]),
  }).then(() => { prepared = true; });
  await delay(10);
  for (const name of ["github", "static", "other"]) connect(name);
  await delay(10);
  assert.equal(prepared, false, "a cached dynamic description waits for that connection");
  await transports.get("github").handshake({});
  await preparing;
  assert.deepEqual(host.serverStates().map(({ state }) => state), ["ready", "connecting", "connecting"]);
});

test("a cache probe also waits for an extension server before its transport opens", async () => {
  const config = { command: "srv" };
  const registeredServer = { name: "plugin-server", config, extensionPath: "/extension/server.ts" };
  const { host, factory } = setup({ pi: { getMcpServers: () => [registeredServer] }, promptWaitMs: 2_000 });
  let prepared = false;
  const preparing = host.prepareForPrompt(new AbortController().signal, {
    summaryNamespaces: new Set(["mcp__plugin_server"]),
  }).then(() => { prepared = true; });
  await delay(10);
  assert.equal(prepared, false);
  const transport = factory({ name: "plugin-server", config, source: "/extension/server.ts", scope: "extension" }, "/project");
  await transport.handshake({});
  await preparing;
});

test("a cache-alignment wait remains bounded and abortable", async () => {
  const { host, connect } = setup({ servers: [entry("slow", { command: "slow" })], promptWaitMs: 40 });
  const options = { summaryNamespaces: new Set(["mcp__slow"]) };
  const first = host.prepareForPrompt(new AbortController().signal, options);
  await delay(5);
  connect("slow");
  const start = Date.now();
  await first;
  assert.ok(Date.now() - start >= 20);
  const next = Date.now();
  await host.prepareForPrompt(new AbortController().signal, options);
  assert.ok(Date.now() - next < 25, "a timed-out attempt is not waited for twice");

  const second = setup({ servers: [entry("slow", { command: "slow" })], promptWaitMs: 60_000 });
  const controller = new AbortController();
  const waiting = second.host.prepareForPrompt(controller.signal, options);
  await delay(5);
  second.connect("slow");
  controller.abort();
  await waiting;
});

test("a server that outlasted one wait does not hold up the next prompt", async () => {
  const { host, connect } = setup({ servers: [entry("slow", { command: "slow-srv", exposure: "direct" })], promptWaitMs: 40 });
  const first = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("slow");
  const firstStarted = Date.now();
  await first;
  assert.ok(Date.now() - firstStarted >= 25);
  const secondStarted = Date.now();
  await host.prepareForPrompt(new AbortController().signal);
  assert.ok(Date.now() - secondStarted < 25);
});

test("a server whose transport cannot be built fails without a wait", async () => {
  const { host, connect } = setup({ servers: [entry("leaky", { command: "broken" })] });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  assert.throws(() => connect("leaky"), /PI_WEB_PASSWORD/);
  await preparing;
  assert.deepEqual(host.serverStates(), [{
    name: "leaky",
    scope: "global",
    state: "failed",
    error: "env \"TOKEN\" references PI_WEB_PASSWORD",
  }]);
});

test("a changed entry is replaced only once the extension has opened its connection", async () => {
  const { host, log, config, connect, transports } = setup({ servers: [entry("docs", { command: "v1" })] });
  // Registered, but the extension has not opened a connection yet.
  void host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  config.servers = [entry("docs", { command: "v2" })];
  const second = host.prepareForPrompt(new AbortController().signal);
  await delay(30);
  // Unregistering now would leave the extension nothing to close; it would connect v1 anyway.
  assert.deepEqual(log, ["register docs"]);
  connect("docs");
  await transports.get("docs").handshake({});
  await delay(5);
  assert.deepEqual(log, ["register docs", "unregister docs", "register docs"]);
  connect("docs");
  await transports.get("docs").handshake({});
  await second;

  config.servers = [];
  await host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(log, ["register docs", "unregister docs", "register docs", "unregister docs"]);
  assert.deepEqual(host.serverStates(), []);
});

test("a connection the extension opens after the host gave up waiting to unregister it gets no transport", async () => {
  const { host, log, config, connect, factory, transports } = setup({
    servers: [entry("docs", { command: "v1" })],
    promptWaitMs: 10,
    replaceWaitMs: 20,
  });
  await host.prepareForPrompt(new AbortController().signal);
  // The extension has not opened docs' connection yet (still loading its runtime, say).
  config.servers = [];
  await host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(log, ["register docs", "unregister docs"]);
  // The extension closed nothing, as it had nothing to close; the connection it assigns now
  // is out of its reach, so its transport is refused and nothing starts.
  const late = { name: "docs", config: { command: "v1" }, source: "<inline:pi-web-mcp-host>", scope: "extension" };
  assert.throws(() => factory(late, "/project"), /MCP server "docs" was removed before it connected, so Pi Web did not start it/);
  assert.equal(transports.has("docs"), false);
  assert.deepEqual(host.serverStates(), []);

  // Registered again, with the same content: its own connection is followed as usual.
  config.servers = [entry("docs", { command: "v1" })];
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("docs");
  await transports.get("docs").handshake({});
  await preparing;
  // Other servers than `direct` ones are not waited for: their tools are ready a macrotask after they answer.
  await nextMacrotask();
  assert.deepEqual(host.serverStates(), [{ name: "docs", scope: "global", state: "ready" }]);
});

test("the built-in /mcp registers the servers without waiting for them to connect", async () => {
  const { host, log } = setup({ servers: [entry("docs", { command: "srv" })], promptWaitMs: 60_000 });
  const started = Date.now();
  await host.prepareForPrompt(new AbortController().signal, { wait: false });
  assert.ok(Date.now() - started < 1_000, "nothing waited for docs to connect");
  assert.deepEqual(log, ["register docs"]);
  assert.deepEqual(host.serverStates(), [{ name: "docs", scope: "global", state: "connecting" }]);
});

test("an unchanged entry is left connected, however its file orders the keys", async () => {
  const { host, log, config, connect, transports } = setup({ servers: [entry("docs", { command: "srv", args: ["-v"] })] });
  const first = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("docs");
  await transports.get("docs").handshake({});
  await first;
  config.servers = [entry("docs", { args: ["-v"], command: "srv" })];
  await host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(log, ["register docs"]);
});

test("servers are registered with the exposure codemode can serve", async () => {
  const { host, registered } = setup({ servers: [entry("docs", { command: "srv" })], codemodeAvailable: false });
  void host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  assert.deepEqual(registered.get("docs"), { command: "srv", exposure: "deferred" });
});

test("the host stays out of the way when another extension owns /mcp", async () => {
  const { host, log } = setup({
    servers: [entry("docs", { command: "srv" })],
    commands: [{ name: "mcp", sourceInfo: { path: "/ext/other-mcp.ts" } }],
  });
  await host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(log, []);
});

test("an idle host unregisters its servers, but not while a run is going", async () => {
  const { host, log, emit, ctx, connect, transports } = setup({ servers: [entry("docs", { command: "srv" })], idleMs: 20 });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("docs");
  await transports.get("docs").handshake({});
  await preparing;
  emit("agent_start");
  await delay(50);
  assert.deepEqual(log, ["register docs"], "a run keeps its servers");

  let idle = false;
  ctx.isIdle = () => idle;
  emit("agent_end");
  await delay(50);
  assert.deepEqual(log, ["register docs"], "a run pi still reports busy keeps its servers");

  idle = true;
  emit("agent_end");
  emit("agent_start");
  await delay(50);
  assert.deepEqual(log, ["register docs"], "a new run cancels the idle timer");

  emit("agent_end");
  await delay(50);
  assert.deepEqual(log, ["register docs", "unregister docs"]);
  // The next prompt connects them again.
  void host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  assert.deepEqual(log, ["register docs", "unregister docs", "register docs"]);
});

test("servers registered for a prompt that starts no run still idle out", async () => {
  // Stop during the wait, a slash command, a rejected preflight: no agent_end follows.
  const { host, log, connect, transports } = setup({ servers: [entry("docs", { command: "srv" })], idleMs: 20 });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("docs");
  await transports.get("docs").handshake({});
  await preparing;
  await delay(50);
  assert.deepEqual(log, ["register docs", "unregister docs"]);
});

test("a sync that finishes after Stop gave up on it still lets its servers idle out", async () => {
  const { host, log, config, connect, transports } = setup({ servers: [entry("docs", { command: "v1" })], idleMs: 20 });
  // v1 is registered, but the extension has not opened its connection yet...
  void host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  // ...so replacing it waits, and Stop ends the prompt while the sync is still queued.
  config.servers = [entry("docs", { command: "v2" })];
  const controller = new AbortController();
  const stopped = host.prepareForPrompt(controller.signal);
  await delay(5);
  controller.abort();
  await stopped;
  assert.deepEqual(log, ["register docs"]);

  connect("docs");
  await transports.get("docs").handshake({});
  await delay(5);
  assert.deepEqual(log, ["register docs", "unregister docs", "register docs"]);
  // The extension opens v2's connection in turn; the idle timer then releases it.
  connect("docs");
  await transports.get("docs").handshake({});
  await delay(50);
  assert.deepEqual(log, ["register docs", "unregister docs", "register docs", "unregister docs"]);
});

test("the idle timer does not run while a prompt waits for its servers", async () => {
  const { host, log, connect, transports } = setup({ servers: [entry("docs", { command: "srv", exposure: "direct" })], idleMs: 20 });
  let prepared = false;
  const preparing = host.prepareForPrompt(new AbortController().signal).then(() => {
    prepared = true;
  });
  await delay(5);
  connect("docs");
  await delay(60);
  assert.equal(prepared, false);
  assert.deepEqual(log, ["register docs"]);
  await transports.get("docs").handshake({});
  await preparing;
  await delay(50);
  assert.deepEqual(log, ["register docs", "unregister docs"]);
});

// ---------------------------------------------------------------------------
// What sessions report to Settings › MCP (lib/mcp-status.ts)
// ---------------------------------------------------------------------------

/** The status a session recorded for a global entry of the fake `setup()`, read as Settings reads it. */
function sessionStatus(name, config, scope = "global") {
  return readMcpStatus({ scope, sourcePath: `/agent/${scope}.json`, name }, mcpConfigKey(config));
}

function oauthError(name) {
  const error = new Error(name === "McpAuthRequiredError" ? "MCP server requires authentication" : "MCP OAuth authorization requires user interaction");
  error.name = name;
  return error;
}

test("a session records each server's state for Settings, keyed by the entry as its file holds it", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const config = { command: "srv", args: ["-v"] };
  const { host, connect, transports } = setup({ servers: [entry("docs", config)] });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("docs");
  const connecting = sessionStatus("docs", config);
  assert.equal(connecting.state, "connecting");
  assert.deepEqual(
    { origin: connecting.origin, sessionId: connecting.sessionId, cwd: connecting.cwd },
    { origin: "session", sessionId: "session-1", cwd: "/project" },
  );
  assert.equal(typeof connecting.updatedAt, "number");
  await transports.get("docs").handshake({});
  await preparing;
  // Other servers than `direct` ones are not waited for: their tools are ready a macrotask after they answer.
  await nextMacrotask();
  assert.equal(sessionStatus("docs", config).state, "connected");
  // The key is the entry's own content, whatever the host registered (here the same), and only it.
  assert.equal(sessionStatus("docs", { command: "srv" }), undefined);
});

test("a server that asks for a sign-in reads needs-auth, and connected once a reconnect after the sign-in is ready", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const config = { url: "https://docs.example/mcp" };
  const { host, connect, transports } = setup({ servers: [entry("docs", config)] });
  const authProvider = { token: async () => undefined };
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("docs", authProvider);
  const first = transports.get("docs");
  // The auth provider gives up on the 401 (no stored token), the request fails, and the client closes.
  first.sendError = oauthError("McpOAuthAuthorizationRequiredError");
  await assert.rejects(first.send({ jsonrpc: "2.0", id: 0, method: "initialize" }), { name: "McpOAuthAuthorizationRequiredError" });
  first.close();
  await preparing;
  assert.deepEqual(host.serverStates(), [{ name: "docs", scope: "global", state: "needs-auth" }]);
  const asked = sessionStatus("docs", config);
  assert.equal(asked.state, "needs-auth");
  assert.equal(asked.error, undefined, "a sign-in is no error");

  // Tokens were stored elsewhere (Settings, `pi mcp login`); the extension reconnects at the next turn.
  connect("docs", authProvider);
  const second = transports.get("docs");
  assert.notEqual(second, first);
  assert.equal(sessionStatus("docs", config).state, "connecting");
  await second.handshake({});
  await nextMacrotask();
  assert.deepEqual(host.serverStates(), [{ name: "docs", scope: "global", state: "ready" }]);
  assert.equal(sessionStatus("docs", config).state, "connected");
  // An old transport closing late says nothing about the server any more.
  first.drop();
  assert.equal(sessionStatus("docs", config).state, "connected");

  // A later request asks for a sign-in again (the grant was revoked): the SDK drops the client to wait for one.
  second.sendError = oauthError("McpOAuthAuthorizationRequiredError");
  await assert.rejects(second.send({ jsonrpc: "2.0", id: 5, method: "tools/call" }));
  second.close();
  assert.equal(sessionStatus("docs", config).state, "needs-auth");
});

test("a 401 is a sign-in only for a server that signs in with OAuth", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const config = { url: "https://docs.example/mcp", headers: { Authorization: "Bearer ${DOCS_TOKEN}" } };
  const { host, connect, transports } = setup({ servers: [entry("docs", config)] });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  // An Authorization header: the connection passes no auth provider, and a 401 is a failure.
  connect("docs");
  const transport = transports.get("docs");
  transport.sendError = oauthError("McpAuthRequiredError");
  await assert.rejects(transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" }));
  transport.close();
  await preparing;
  assert.deepEqual(host.serverStates(), [{ name: "docs", scope: "global", state: "failed", error: "MCP server requires authentication" }]);
  assert.equal(sessionStatus("docs", config).error, "MCP server requires authentication");
});

test("a connection that drops after it was ready reads disconnected with its stderr, and one the client closed does not", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const lint = { command: "lint-srv" };
  const docs = { command: "docs-srv" };
  const { host, connect, transports } = setup({ servers: [entry("docs", docs), entry("lint", lint)] });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("docs");
  connect("lint");
  await transports.get("docs").handshake({});
  await transports.get("lint").handshake({});
  await preparing;
  // Other servers than `direct` ones are not waited for: their tools are ready a macrotask after they answer.
  await nextMacrotask();

  const dropped = transports.get("lint");
  dropped.stderr = "starting\npanic: out of memory\n";
  dropped.drop();
  const lintState = host.serverStates().find((server) => server.name === "lint");
  assert.deepEqual(lintState, { name: "lint", scope: "global", state: "disconnected", stderr: "starting\npanic: out of memory" });
  const status = sessionStatus("lint", lint);
  assert.equal(status.state, "disconnected");
  assert.equal(status.stderr, "starting\npanic: out of memory");

  // Closed by the client (a reconnect, the session ending): not a drop.
  transports.get("docs").close();
  assert.equal(sessionStatus("docs", docs).state, "connected");
});

test("what a session records is masked, and a transport that could not be built is recorded too", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const secret = { command: "srv", env: { TOKEN: "!pass show work/very-secret-token" } };
  const { host, connect } = setup({ servers: [entry("secret", secret)], promptWaitMs: 10 });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  assert.throws(() => connect("secret"), /from shell command/);
  await preparing;
  const status = sessionStatus("secret", secret);
  assert.equal(status.state, "failed");
  assert.match(status.error, /env "TOKEN" from shell command: •••$/);
  assert.ok(!status.error.includes("very-secret-token"), status.error);
});

test("a transport failure's message is masked before it is recorded", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const config = { command: "srv", env: { API_TOKEN: "literal-env-secret-value" } };
  const { host, connect, transports } = setup({ servers: [entry("docs", config)], promptWaitMs: 10 });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("docs");
  const transport = transports.get("docs");
  await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
  // The server echoes the key it was given, then discovery loses its connection during send.
  transport.receive({ jsonrpc: "2.0", id: 0, error: { code: -32603, message: "bad key literal-env-secret-value" } });
  transport.sendError = brokenPipe();
  await assert.rejects(transport.send({ jsonrpc: "2.0", id: 1, method: "server/discover" }));
  transport.close();
  // pi 1.8 starts a stdio server that rejected `initialize` once more, on MCP 2026-07-28.
  assert.equal(sessionStatus("docs", config).state, "connecting");
  connect("docs");
  const restarted = transports.get("docs");
  await restarted.send({ jsonrpc: "2.0", id: 0, method: "server/discover" });
  restarted.receive({ jsonrpc: "2.0", id: 0, error: { code: -32601, message: "Method not found: server/discover" } });
  restarted.close();
  await preparing;
  // As the SDK reports it: the rejection of `initialize`.
  const status = sessionStatus("docs", config);
  assert.equal(status.state, "failed");
  assert.ok(!status.error.includes("literal-env-secret-value"), status.error);
  assert.match(status.error, /bad key •••/);
});

async function rejectInitialize(transport, message = "Unsupported protocol version") {
  await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
  transport.receive({ jsonrpc: "2.0", id: 0, error: { code: -32022, message } });
}

const discoveryRequest = { jsonrpc: "2.0", id: 1, method: "server/discover" };
const cancelDiscovery = (requestId = 1, reason = "Request timed out") => ({
  jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason },
});

test("a rejected initialize restarts only when SDK discovery can restart", async () => {
  const outcome = async (steps, mayRestart = true) => {
    const transport = new FakeTransport();
    const events = [];
    watchTransport(transport, false, (event) => events.push(event), mayRestart, FakeConnectionClosedError);
    await steps(transport);
    await nextMacrotask();
    return events.at(-1);
  };

  // It exits after rejecting initialize, or refuses discovery on that process.
  const exited = await outcome(async (transport) => {
    await rejectInitialize(transport);
    transport.drop();
  });
  assert.deepEqual(exited, { type: "failed", authRequired: false, error: "Unsupported protocol version", restarts: true });
  const refused = await outcome(async (transport) => {
    await rejectInitialize(transport);
    await transport.send(discoveryRequest);
    transport.receive({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } });
    transport.close();
  });
  assert.equal(refused.restarts, true);

  for (const error of [brokenPipe(), new FakeConnectionClosedError()]) {
    const lost = await outcome(async (transport) => {
      await rejectInitialize(transport);
      transport.sendError = error;
      await assert.rejects(transport.send(discoveryRequest), (actual) => actual === error);
      transport.close();
    });
    assert.deepEqual(lost, { type: "failed", authRequired: false, error: "Unsupported protocol version", restarts: true });
  }

  // No evidence of a connection loss is not enough, including errors from another request or a forged error name.
  for (const error of [new Error("other error"), named("McpConnectionClosedError"), { code: "EPIPE" }]) {
    const unknown = await outcome(async (transport) => {
      await rejectInitialize(transport);
      transport.sendError = error;
      await assert.rejects(transport.send(discoveryRequest), (actual) => actual === error);
      transport.close();
    });
    assert.equal(unknown.restarts, undefined);
  }
  const unrelated = await outcome(async (transport) => {
    await rejectInitialize(transport);
    await transport.send(discoveryRequest);
    transport.sendError = brokenPipe();
    await assert.rejects(transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    transport.close();
  });
  assert.equal(unrelated.restarts, undefined);
  const invalidInitialize = await outcome(async (transport) => {
    await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
    transport.receive({ jsonrpc: "2.0", id: 0, result: { protocolVersion: "2026-07-28" } });
    transport.sendError = brokenPipe();
    await assert.rejects(transport.send(discoveryRequest));
    transport.close();
  });
  assert.deepEqual(invalidInitialize, { type: "failed", authRequired: false, error: "Invalid MCP initialize result", restarts: true });
  const lateInitialize = await outcome(async (transport) => {
    const controller = new AbortController();
    await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" }, { signal: controller.signal });
    controller.abort(); // The SDK already stopped waiting for initialize.
    transport.receive({ jsonrpc: "2.0", id: 0, error: { code: -32022, message: "too late" } });
    transport.close();
  });
  assert.equal(lateInitialize.restarts, undefined);
  const statelessInitialize = await outcome(async (transport) => {
    await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
    transport.receive({ jsonrpc: "2.0", id: 0, result: {
      protocolVersion: "2026-07-28", capabilities: {}, serverInfo: { name: "fixture", version: "1" },
    } });
    transport.sendError = brokenPipe();
    await assert.rejects(transport.send(discoveryRequest));
    transport.close();
  });
  assert.equal(statelessInitialize.restarts, true);

  // A matching timeout or cancellation wins over a send failure, but another request's cancellation does not.
  for (const [cancel, restarts] of [[cancelDiscovery(), undefined], [cancelDiscovery(1, "Aborted"), undefined], [cancelDiscovery(2), true], [cancelDiscovery("1"), true]]) {
    const result = await outcome(async (transport) => {
      await rejectInitialize(transport);
      transport.sendError = brokenPipe();
      await assert.rejects(transport.send(discoveryRequest));
      await transport.send(cancel);
      transport.close();
    });
    assert.equal(result.restarts, restarts);
  }
  const timedOut = await outcome(async (transport) => {
    await rejectInitialize(transport);
    await transport.send(discoveryRequest);
    await transport.send(cancelDiscovery());
    transport.close();
  });
  assert.equal(timedOut.type, "failed");
  assert.equal(timedOut.restarts, undefined);
  const unknownClose = await outcome(async (transport) => {
    await rejectInitialize(transport);
    await transport.send(discoveryRequest);
    transport.close();
  });
  assert.equal(unknownClose.restarts, undefined);

  // An HTTP server, or one with an explicit protocol, is not restarted.
  const noRestart = await outcome(async (transport) => {
    await rejectInitialize(transport);
    transport.sendError = brokenPipe();
    await assert.rejects(transport.send(discoveryRequest));
    transport.close();
  }, false);
  assert.equal(noRestart.restarts, undefined);
  // `server/discover` answered: the server speaks 2026-07-28 on this connection.
  const discovered = await outcome(async (transport) => {
    await rejectInitialize(transport);
    await transport.send(discoveryRequest);
    transport.receive({ jsonrpc: "2.0", id: 1, result: { supportedVersions: ["2026-07-28"], capabilities: {} } });
  });
  assert.deepEqual(discovered, { type: "ready" });
});

test("initialize responses follow pi-mcp validation and response ID normalization", async () => {
  const legacy = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } };
  const stateless = { ...legacy, protocolVersion: "2026-07-28" };
  const outcome = async (responses, signal) => {
    const transport = new FakeTransport();
    const events = [];
    watchTransport(transport, false, (event) => events.push(event), true, FakeConnectionClosedError);
    await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" }, { signal });
    for (const response of responses) transport.receive(response);
    transport.sendError = brokenPipe();
    await assert.rejects(transport.send(discoveryRequest));
    transport.close();
    return events[0];
  };
  const result = (value, id = 0) => ({ jsonrpc: "2.0", id, result: value });
  const error = (id = 0) => ({ jsonrpc: "2.0", id, error: { code: -32022, message: "unsupported" } });

  for (const value of [null, [], "bad", {}, { ...legacy, protocolVersion: null }, { ...legacy, capabilities: null },
    { ...legacy, serverInfo: null }, { ...legacy, serverInfo: { name: 1, version: "1" } },
    { ...legacy, serverInfo: { name: "fixture", version: 1 } }, { ...legacy, instructions: null }]) {
    const event = await outcome([result(value)]);
    assert.equal(event.restarts, true, JSON.stringify(value));
    assert.equal(event.error, "Invalid MCP initialize result");
  }
  for (const value of [legacy, { ...legacy, instructions: "ok" }, { ...legacy, protocolVersion: "unsupported" }]) {
    assert.equal((await outcome([result(value)])).restarts, undefined, JSON.stringify(value));
  }
  for (const response of [result(stateless), result(null, "0"), error(), error("0"),
    { ...result(null), method: "ping" }]) {
    assert.equal((await outcome([response])).restarts, true, JSON.stringify(response));
  }
  for (const response of [
    { jsonrpc: "1.0", id: 0, result: null },
    { jsonrpc: "2.0", id: 0 },
    { jsonrpc: "2.0", id: 0, result: null, error: { code: -32022, message: "unsupported" } },
    { jsonrpc: "2.0", id: 0, error: { code: "-32022", message: "unsupported" } },
    { jsonrpc: "2.0", id: 0, error: { code: -32022 } },
    result(null, null), result(null, 7), result(null, "00"), result(null, "0.0"), result(null, "+0"), result(null, " 0"),
  ]) {
    assert.equal((await outcome([response])).restarts, undefined, JSON.stringify(response));
  }
  assert.equal((await outcome([result(legacy), error()])).restarts, undefined, "a duplicate response is not a pending initialize");
  const controller = new AbortController();
  controller.abort();
  assert.equal((await outcome([result(null), error()], controller.signal)).restarts, undefined, "an aborted initialize has no pending response");
});

test("discovery rejection must be a matching, pending JSON-RPC response", async () => {
  const outcome = async (response, aborted = false) => {
    const transport = new FakeTransport();
    const events = [];
    watchTransport(transport, false, (event) => events.push(event), true, FakeConnectionClosedError);
    await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
    transport.receive({ jsonrpc: "2.0", id: "0", result: null });
    const controller = new AbortController();
    await transport.send(discoveryRequest, { signal: controller.signal });
    if (aborted) controller.abort();
    transport.receive(response);
    transport.close();
    return events[0];
  };
  const validError = { jsonrpc: "2.0", id: "1", error: { code: -32601, message: "not found" } };
  assert.equal((await outcome(validError)).restarts, true);
  assert.equal((await outcome(validError, true)).restarts, undefined);
  assert.equal((await outcome({ ...validError, id: "01" })).restarts, undefined);
  assert.equal((await outcome({ ...validError, error: { code: "-32601", message: "bad" } })).restarts, undefined);
  assert.equal((await outcome({ ...validError, result: null })).restarts, undefined);
});

test("invalid discovery is not treated as a successful fallback", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const config = { command: "srv", exposure: "direct" };
  const { host, connect } = setup({ servers: [entry("fallback", config)] });
  const controller = new AbortController();
  t.after(() => { controller.abort(); host.dispose(); });
  const preparing = host.prepareForPrompt(controller.signal);
  await nextMacrotask();
  const first = connect("fallback");
  await first.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
  first.receive({ jsonrpc: "2.0", id: "0", result: null });
  await first.send(discoveryRequest);
  first.receive({ jsonrpc: "2.0", id: "1", result: { supportedVersions: ["2026-07-28"], capabilities: {}, instructions: 1 } });
  first.close();
  assert.equal(sessionStatus("fallback", config).state, "connecting");
  const second = connect("fallback");
  await second.send(discoveryRequest);
  second.receive({ jsonrpc: "2.0", id: "1", error: { code: -32601, message: "not found" } });
  second.close();
  await preparing;
  assert.equal(sessionStatus("fallback", config).error, "Invalid MCP initialize result");
});

test("a discovery result without the stateless revision follows the SDK's rejection class", async () => {
  for (const stateless of [false, true]) {
    const transport = new FakeTransport();
    const events = [];
    watchTransport(transport, false, (event) => events.push(event), true, FakeConnectionClosedError);
    await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
    const result = stateless
      ? { protocolVersion: "2026-07-28", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
      : null;
    transport.receive({ jsonrpc: "2.0", id: "0", result });
    await transport.send(discoveryRequest);
    transport.receive({ jsonrpc: "2.0", id: "1", result: { supportedVersions: ["2025-06-18"], capabilities: {} } });
    transport.close();
    assert.equal(events[0].restarts, stateless ? undefined : true);
  }
});

test("a discovery timeout is not overridden by a late EPIPE", async () => {
  for (const closeFirst of [false, true]) {
    for (const invalidInitialize of [false, true]) {
      const transport = new FakeTransport();
      let rejectSend;
      transport.send = function (message) {
        if (message.method === "server/discover") return new Promise((_, reject) => { rejectSend = reject; });
        return Promise.resolve();
      };
      const events = [];
      watchTransport(transport, false, (event) => events.push(event), true, FakeConnectionClosedError);
      if (invalidInitialize) {
        await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
        transport.receive({ jsonrpc: "2.0", id: "0", result: null });
      } else await rejectInitialize(transport);
      const pending = transport.send(discoveryRequest);
      await transport.send(cancelDiscovery());
      if (closeFirst) transport.close();
      rejectSend(brokenPipe());
      await assert.rejects(pending, { code: "EPIPE" });
      if (!closeFirst) transport.close();
      assert.deepEqual(events, [{ type: "failed", authRequired: false,
        error: invalidInitialize ? "Invalid MCP initialize result" : "Unsupported protocol version" }]);
    }
  }
});

test("background list_changed refreshes do not decide the initial connection", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  for (const mode of ["refresh-error", "refresh-send-error", "refresh-delayed", "initial-error", "initial-invalid", "send-and-initial-error"]) {
    const config = { command: "srv", exposure: "direct", env: { API_TOKEN: "literal-env-secret-value" } };
    const { host, connect } = setup({ servers: [entry("race", config)] });
    const controller = new AbortController();
    t.after(() => { controller.abort(); host.dispose(); });
    const registered = [];
    let offered;
    const preparing = host.prepareForPrompt(controller.signal).then(() => { offered = [...registered]; });
    await nextMacrotask();
    const transport = connect("race");
    await transport.handshake({ tools: { listChanged: true } });
    await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    let refresh;
    transport.onMessage((message) => {
      if (message.method === "notifications/tools/list_changed") {
        refresh = transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        void refresh.catch(() => {});
      }
      if (message.id === "1" && Array.isArray(message.result?.tools)
        && message.result.tools.every((tool) => tool && typeof tool === "object"
          && tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema))) {
        queueMicrotask(() => registered.push(...message.result.tools.map((tool) => tool.name)));
      }
    });
    if (mode === "refresh-send-error") transport.sendError = named("McpOAuthAuthorizationRequiredError");
    if (mode === "send-and-initial-error") transport.sendError = new Error("background literal-env-secret-value");
    transport.receive({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    assert.ok(refresh, "the SDK-like listener started a refresh synchronously");
    if (mode === "refresh-send-error" || mode === "send-and-initial-error") await assert.rejects(refresh);
    else await refresh;
    if (mode === "refresh-error") {
      transport.receive({ jsonrpc: "2.0", id: "2", error: { code: -32603, message: "refresh failed" } });
    } else if (mode === "initial-error" || mode === "initial-invalid") {
      transport.receive({ jsonrpc: "2.0", id: "2", result: { tools: [{ name: "refresh-only", inputSchema: {} }] } });
    }
    await nextMacrotask();
    assert.equal(offered, undefined, `${mode}: the initial list is still pending`);
    if (mode === "initial-error" || mode === "initial-invalid" || mode === "send-and-initial-error") {
      if (mode === "initial-invalid") {
        transport.receive({ jsonrpc: "2.0", id: "1", result: { tools: [{ name: "missing-schema" }] } });
      } else transport.receive({ jsonrpc: "2.0", id: "1", error: { code: -32603, message: "initial literal-env-secret-value" } });
      transport.deferClose = true;
      transport.close();
      await nextMacrotask();
      assert.equal(offered, undefined, "a failed initial list cannot publish ready");
      transport.drop();
      await preparing;
      assert.deepEqual(offered, [], "failed initial tools were not registered");
      const status = sessionStatus("race", config);
      assert.equal(status.state, "failed");
      if (mode === "initial-invalid") assert.equal(status.error, "Invalid entry in MCP tools/list result");
      else assert.match(status.error, /initial •••/);
      assert.ok(!status.error.includes("background"));
    } else {
      transport.receive({ jsonrpc: "2.0", id: "1", result: { tools: [{ name: "initial", inputSchema: {} }] } });
      await preparing;
      assert.deepEqual(offered, ["initial"]);
      assert.equal(host.serverStates()[0].state, "ready");
      assert.equal(sessionStatus("race", config).state, "connected");
      transport.drop();
      assert.equal(host.serverStates()[0].state, "disconnected", "a refresh authorization failure is not a connection sign-in");
    }
    host.dispose();
  }
});

test("same-cursor refresh pages cannot be mistaken for initial pages", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  for (const mode of ["refresh-error", "refresh-delayed", "initial-error"]) {
    const config = { command: "srv", exposure: "direct" };
    const { host, connect } = setup({ servers: [entry("race", config)] });
    const controller = new AbortController();
    t.after(() => { controller.abort(); host.dispose(); });
    let prepared = false;
    const preparing = host.prepareForPrompt(controller.signal).then(() => { prepared = true; });
    await nextMacrotask();
    const transport = connect("race");
    await transport.handshake({ tools: { listChanged: true } });
    await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    let resume;
    const gate = new Promise((resolve) => { resume = resolve; });
    let refresh;
    transport.onMessage((message) => {
      if (message.method !== "notifications/tools/list_changed") return;
      refresh = (async () => {
        await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        await gate;
        await transport.send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor: "same" } });
      })();
    });
    transport.receive({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    assert.ok(refresh);
    transport.receive({ jsonrpc: "2.0", id: "1", result: { tools: [], nextCursor: "same" } });
    transport.receive({ jsonrpc: "2.0", id: "2", result: { tools: [], nextCursor: "same" } });
    resume();
    await refresh;
    if (mode === "refresh-error") {
      transport.receive({ jsonrpc: "2.0", id: "3", error: { code: -32603, message: "refresh failed" } });
    } else if (mode === "initial-error") {
      transport.receive({ jsonrpc: "2.0", id: "3", result: { tools: [] } });
    }
    await nextMacrotask();
    assert.equal(prepared, false, `${mode}: the initial cursor still needs its own page`);
    assert.equal(sessionStatus("race", config).state, "connecting");
    await transport.send({ jsonrpc: "2.0", id: 4, method: "tools/list", params: { cursor: "same" } });
    if (mode === "initial-error") {
      transport.receive({ jsonrpc: "2.0", id: "4", error: { code: -32603, message: "initial failed" } });
      transport.deferClose = true;
      transport.close();
      await nextMacrotask();
      assert.equal(prepared, false);
      transport.drop();
      await preparing;
      assert.equal(sessionStatus("race", config).state, "failed");
      assert.equal(sessionStatus("race", config).error, "initial failed");
    } else {
      transport.receive({ jsonrpc: "2.0", id: "4", result: { tools: [{ name: "initial", inputSchema: {} }] } });
      await preparing;
      assert.equal(host.serverStates()[0].state, "ready");
      assert.equal(sessionStatus("race", config).state, "connected");
    }
    host.dispose();
  }
});

test("a prompt waits through discovery connection loss until the restarted server registers every tool", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  for (const error of [brokenPipe(), new FakeConnectionClosedError()]) {
    const config = { command: "srv", exposure: "direct" };
    const { host, connect, log } = setup({ servers: [entry("restart", config)] });
    const tools = [];
    let offered;
    const preparing = host.prepareForPrompt(new AbortController().signal).then(() => { offered = [...tools]; });
    await nextMacrotask();
    const first = connect("restart");
    await rejectInitialize(first);
    first.sendError = error;
    await assert.rejects(first.send(discoveryRequest), (actual) => actual === error);
    first.close();
    await nextMacrotask();
    assert.equal(offered, undefined, "the first prompt is still waiting for the SDK restart");
    assert.equal(host.serverStates()[0].state, "connecting");
    assert.equal(sessionStatus("restart", config).state, "connecting");
    assert.deepEqual(log, ["register restart"], "the host did not retry the registration");

    // The fake SDK collects pages and registers the full list in a microtask after the last answer.
    const second = connect("restart");
    const collected = [];
    first.drop();
    second.onMessage((message) => {
      if (!Array.isArray(message.result?.tools)) return;
      queueMicrotask(() => {
        collected.push(...message.result.tools.map((tool) => tool.name));
        if (!message.result.nextCursor) tools.push(...collected);
      });
    });
    await second.send(discoveryRequest);
    second.receive({ jsonrpc: "2.0", id: 1, result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } });
    await nextMacrotask();
    assert.equal(offered, undefined, "discovery alone is not ready when tools are expected");
    await second.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    second.receive({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "first", inputSchema: { type: "object" } }], nextCursor: "next" } });
    await Promise.resolve();
    await second.send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor: "next" } });
    await nextMacrotask();
    assert.equal(offered, undefined, "the next page has not answered");
    second.receive({ jsonrpc: "2.0", id: 3, result: { tools: [{ name: "second", inputSchema: { type: "object" } }] } });
    await preparing;
    assert.deepEqual(offered, ["first", "second"]);
    assert.equal(host.serverStates()[0].state, "ready");
    assert.equal(sessionStatus("restart", config).state, "connected");
    assert.deepEqual(log, ["register restart"]);
    host.dispose();
  }
});

test("an invalid initialize waits through the SDK restart until every restarted tool is registered", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const config = { command: "srv", exposure: "direct" };
  const { host, connect, log } = setup({ servers: [entry("restart", config)] });
  const controller = new AbortController();
  t.after(() => { controller.abort(); host.dispose(); });
  const registeredTools = [];
  let offered;
  const preparing = host.prepareForPrompt(controller.signal).then(() => { offered = [...registeredTools]; });
  await nextMacrotask();
  const first = connect("restart");
  await first.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
  first.receive({ jsonrpc: "2.0", id: "0", result: { protocolVersion: "2026-07-28", capabilities: {} } });
  await first.send(discoveryRequest);
  first.receive({ jsonrpc: "2.0", id: "1", error: { code: -32601, message: "not found" } });
  first.close();
  await nextMacrotask();
  assert.equal(offered, undefined, "the first prompt still waits for the SDK's restart");
  assert.equal(host.serverStates()[0].state, "connecting");
  assert.equal(sessionStatus("restart", config).state, "connecting");
  assert.deepEqual(log, ["register restart"]);

  const second = connect("restart");
  const collected = [];
  second.onMessage((message) => {
    if (!Array.isArray(message.result?.tools)) return;
    queueMicrotask(() => {
      collected.push(...message.result.tools.map((tool) => tool.name));
      if (!message.result.nextCursor) registeredTools.push(...collected);
    });
  });
  await second.send(discoveryRequest);
  second.receive({ jsonrpc: "2.0", id: "1", result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } });
  await second.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  second.receive({ jsonrpc: "2.0", id: "2", result: { tools: [{ name: "first", inputSchema: { type: "object" } }], nextCursor: "next" } });
  await Promise.resolve();
  await second.send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor: "next" } });
  await nextMacrotask();
  assert.equal(offered, undefined, "the SDK has not registered the complete list");
  assert.equal(sessionStatus("restart", config).state, "connecting");
  second.receive({ jsonrpc: "2.0", id: "3", result: { tools: [{ name: "second", inputSchema: { type: "object" } }] } });
  await preparing;
  assert.deepEqual(offered, ["first", "second"]);
  assert.equal(host.serverStates()[0].state, "ready");
  assert.equal(sessionStatus("restart", config).state, "connected");
  assert.deepEqual(log, ["register restart"], "the host did not create or replay a connection");
});

test("a failed restart reports the invalid initialize result rather than the second failure", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const config = { command: "srv", exposure: "direct" };
  const { host, connect } = setup({ servers: [entry("restart", config)] });
  t.after(() => host.dispose());
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await nextMacrotask();
  const first = connect("restart");
  await first.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
  first.receive({ jsonrpc: "2.0", id: "0", result: null });
  await first.send(discoveryRequest);
  first.receive({ jsonrpc: "2.0", id: "1", error: { code: -32601, message: "first discovery failed" } });
  first.close();
  assert.equal(sessionStatus("restart", config).state, "connecting");
  const second = connect("restart");
  await second.send(discoveryRequest);
  second.receive({ jsonrpc: "2.0", id: "1", error: { code: -32601, message: "second discovery failed" } });
  second.close();
  await preparing;
  assert.deepEqual(host.serverStates(), [{
    name: "restart", scope: "global", state: "failed", error: "Invalid MCP initialize result",
  }]);
  assert.equal(sessionStatus("restart", config).error, "Invalid MCP initialize result");
});

test("a cancelled discovery cannot become ready before its transport closes", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  for (const mode of ["signal", "notification", "timeout"]) {
    for (const responseId of [1, "1"]) {
      const config = { command: "srv", exposure: "direct" };
      const { host, connect, log } = setup({ servers: [entry("late", config)] });
      const promptController = new AbortController();
      t.after(() => { promptController.abort(); host.dispose(); });
      let prepared = false;
      const preparing = host.prepareForPrompt(promptController.signal).then(() => { prepared = true; });
      await nextMacrotask();
      const transport = connect("late");
      await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
      transport.receive({ jsonrpc: "2.0", id: "0", result: null });
      const requestController = new AbortController();
      await transport.send(discoveryRequest, { signal: requestController.signal });
      if (mode !== "notification") requestController.abort();
      if (mode !== "signal") await transport.send(cancelDiscovery());
      transport.deferClose = true;
      transport.close();
      transport.receive({ jsonrpc: "2.0", id: responseId, result: { supportedVersions: ["2026-07-28"], capabilities: {} } });
      await nextMacrotask();
      assert.equal(prepared, false, `${mode}, id ${responseId}: still waiting for close`);
      assert.equal(host.serverStates()[0].state, "connecting");
      assert.equal(sessionStatus("late", config).state, "connecting");
      transport.drop();
      await preparing;
      assert.equal(host.serverStates()[0].state, "failed");
      assert.equal(sessionStatus("late", config).error, "Invalid MCP initialize result");
      assert.deepEqual(log, ["register late"]);
      host.dispose();
    }
  }
});

test("same-transport discovery, not an invalid initialize, decides the tool capabilities", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  for (const offersTools of [false, true]) {
    const config = { command: "srv", exposure: "direct" };
    const { host, connect } = setup({ servers: [entry("fallback", config)] });
    const controller = new AbortController();
    t.after(() => { controller.abort(); host.dispose(); });
    let prepared = false;
    const preparing = host.prepareForPrompt(controller.signal).then(() => { prepared = true; });
    await nextMacrotask();
    const transport = connect("fallback");
    await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
    transport.receive({ jsonrpc: "2.0", id: "0", result: {
      protocolVersion: "2026-07-28", capabilities: offersTools ? {} : { tools: {} },
    } });
    await transport.send(discoveryRequest);
    transport.receive({ jsonrpc: "2.0", id: "1", result: {
      supportedVersions: ["2026-07-28"], capabilities: offersTools ? { tools: {} } : { resources: {} },
    } });
    await nextMacrotask();
    if (!offersTools) {
      assert.equal(prepared, true, "a resources-only discovery needs no phantom tool list");
      await preparing;
      assert.equal(sessionStatus("fallback", config).state, "connected");
    } else {
      assert.equal(prepared, false, "discovered tools must be listed");
      await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      transport.receive({ jsonrpc: "2.0", id: "2", result: { tools: [{ name: "missing-schema" }] } });
      transport.deferClose = true;
      transport.close();
      await nextMacrotask();
      assert.equal(prepared, false, "an SDK-invalid tool page cannot make the host ready");
      assert.equal(sessionStatus("fallback", config).state, "connecting");
      transport.drop();
      await preparing;
      assert.equal(host.serverStates()[0].state, "failed");
      assert.equal(sessionStatus("fallback", config).error, "Invalid entry in MCP tools/list result");
    }
    host.dispose();
  }
});

test("same-transport discovery waits for every valid tools/list page before a prompt", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const config = { command: "srv", exposure: "direct" };
  const { host, connect } = setup({ servers: [entry("fallback", config)] });
  const controller = new AbortController();
  t.after(() => { controller.abort(); host.dispose(); });
  const collected = [];
  const registered = [];
  let offered;
  const preparing = host.prepareForPrompt(controller.signal).then(() => { offered = [...registered]; });
  await nextMacrotask();
  const transport = connect("fallback");
  transport.onMessage((message) => {
    if (!Array.isArray(message.result?.tools)) return;
    queueMicrotask(() => {
      collected.push(...message.result.tools.map((tool) => tool.name));
      if (!message.result.nextCursor) registered.push(...collected);
    });
  });
  await transport.send({ jsonrpc: "2.0", id: 0, method: "initialize" });
  transport.receive({ jsonrpc: "2.0", id: "0", result: { protocolVersion: "2026-07-28", capabilities: {} } });
  await transport.send(discoveryRequest);
  transport.receive({ jsonrpc: "2.0", id: "1", result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } });
  await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  transport.receive({ jsonrpc: "2.0", id: "2", result: { tools: [{ name: "first", inputSchema: {} }], nextCursor: "next" } });
  await nextMacrotask();
  assert.equal(offered, undefined, "the next cursor is pending even before its request is sent");
  assert.equal(sessionStatus("fallback", config).state, "connecting");
  await transport.send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor: "next" } });
  transport.receive({ jsonrpc: "2.0", id: "3", result: { tools: [{ name: "second", inputSchema: {} }] } });
  await preparing;
  assert.deepEqual(offered, ["first", "second"]);
  assert.equal(host.serverStates()[0].state, "ready");
  assert.equal(sessionStatus("fallback", config).state, "connected");
});

test("same-transport list failures replace the old initialize rejection and stay masked", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  for (const initialize of ["invalid", "error", "send"]) {
    for (const mode of ["send", "response", "cancel"]) {
      const config = initialize === "send"
        ? { url: "https://example.invalid/mcp", exposure: "direct", headers: { "X-Fixture": "literal-env-secret-value" } }
        : { command: "srv", exposure: "direct", env: { API_TOKEN: "literal-env-secret-value" } };
      const { host, connect } = setup({ servers: [entry("fallback", config)] });
      const controller = new AbortController();
      t.after(() => { controller.abort(); host.dispose(); });
      let prepared = false;
      const preparing = host.prepareForPrompt(controller.signal).then(() => { prepared = true; });
      await nextMacrotask();
      const transport = connect("fallback");
      const initializeRequest = { jsonrpc: "2.0", id: 0, method: "initialize" };
      if (initialize === "send") {
        // The SDK can attempt discovery after an HTTP 400 rejected this send.
        transport.sendError = named("McpHttpError", "initialize refused");
        await assert.rejects(transport.send(initializeRequest));
      } else {
        await transport.send(initializeRequest);
        if (initialize === "error") {
          transport.receive({ jsonrpc: "2.0", id: "0", error: { code: -32022, message: "initialize refused" } });
        } else transport.receive({ jsonrpc: "2.0", id: "0", result: null });
      }
      await transport.send(discoveryRequest);
      transport.receive({ jsonrpc: "2.0", id: "1", result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } });
      const listRequest = { jsonrpc: "2.0", id: 2, method: "tools/list" };
      const message = "list failed: literal-env-secret-value";
      if (mode === "send") {
        transport.sendError = new Error(message);
        await assert.rejects(transport.send(listRequest));
      } else if (mode === "response") {
        await transport.send(listRequest);
        transport.receive({ jsonrpc: "2.0", id: "2", error: { code: -32603, message } });
      } else {
        const listController = new AbortController();
        await transport.send(listRequest, { signal: listController.signal });
        listController.abort();
        await transport.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "Request timed out" } });
        transport.receive({ jsonrpc: "2.0", id: "2", result: { tools: [] } });
      }
      transport.deferClose = true;
      transport.close();
      await nextMacrotask();
      assert.equal(prepared, false, `${initialize}/${mode}: failure must not publish ready before close`);
      transport.drop();
      await preparing;
      const status = sessionStatus("fallback", config);
      assert.equal(status.state, "failed");
      if (mode === "cancel") assert.equal(status.error, "Request timed out");
      else assert.match(status.error, /list failed: •••/);
      assert.ok(!status.error.includes("literal-env-secret-value"));
      assert.ok(!status.error.includes("Invalid MCP initialize result"));
      assert.ok(!status.error.includes("initialize refused"));
      assert.equal(host.serverStates()[0].error, status.error);
      host.dispose();
    }
  }
});

test("an older transport closing after a new one opened cannot settle the prompt", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const config = { command: "srv", exposure: "direct" };
  const { host, connect } = setup({ servers: [entry("restart", config)] });
  let prepared = false;
  const preparing = host.prepareForPrompt(new AbortController().signal).then(() => { prepared = true; });
  await nextMacrotask();
  const first = connect("restart");
  const second = connect("restart");
  first.drop();
  await nextMacrotask();
  assert.equal(prepared, false);
  assert.equal(sessionStatus("restart", config).state, "connecting");
  await second.handshake({});
  await preparing;
  first.close();
  assert.equal(host.serverStates()[0].state, "ready");
  assert.equal(sessionStatus("restart", config).state, "connected");
  host.dispose();
});

test("a discovery timeout, HTTP server or explicit protocol settles without a host retry", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  for (const [config, timedOut] of [
    [{ command: "srv", exposure: "direct" }, true],
    [{ command: "srv", protocol: "2025-06-18", exposure: "direct" }, false],
    [{ url: "https://example.invalid/mcp", exposure: "direct" }, false],
  ]) {
    const { host, connect, log } = setup({ servers: [entry("no-restart", config)] });
    const preparing = host.prepareForPrompt(new AbortController().signal);
    await nextMacrotask();
    const transport = connect("no-restart");
    await rejectInitialize(transport);
    if (timedOut) {
      await transport.send(discoveryRequest);
      await transport.send(cancelDiscovery());
    } else {
      transport.sendError = brokenPipe();
      await assert.rejects(transport.send(discoveryRequest));
    }
    transport.close();
    await preparing;
    assert.equal(host.serverStates()[0].state, "failed");
    assert.equal(sessionStatus("no-restart", config).state, "failed");
    await host.prepareForPrompt(new AbortController().signal);
    assert.deepEqual(log, ["register no-restart"]);
    host.dispose();
  }
});

test("a discovery that asks for authorization settles as needs-auth rather than waiting for a restart", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const config = { url: "https://example.invalid/mcp", exposure: "direct" };
  const { host, connect, log } = setup({ servers: [entry("auth", config)] });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await nextMacrotask();
  const transport = connect("auth", {});
  await rejectInitialize(transport);
  transport.sendError = oauthError("McpOAuthAuthorizationRequiredError");
  await assert.rejects(transport.send(discoveryRequest));
  transport.close();
  await preparing;
  assert.deepEqual(host.serverStates(), [{ name: "auth", scope: "global", state: "needs-auth" }]);
  assert.equal(sessionStatus("auth", config).state, "needs-auth");
  assert.deepEqual(log, ["register auth"]);
  host.dispose();
});

test("Stop ends the prompt wait during the SDK restart without starting another transport", async () => {
  const config = { command: "srv", exposure: "direct" };
  const { host, connect, log } = setup({ servers: [entry("restart", config)] });
  const controller = new AbortController();
  const preparing = host.prepareForPrompt(controller.signal);
  await nextMacrotask();
  const first = connect("restart");
  await rejectInitialize(first);
  first.sendError = brokenPipe();
  await assert.rejects(first.send(discoveryRequest));
  first.close();
  assert.equal(host.serverStates()[0].state, "connecting");
  controller.abort();
  await preparing;
  assert.equal(host.serverStates()[0].state, "connecting");
  assert.deepEqual(log, ["register restart"]);
  host.dispose();
});

test("a server let go while it connects leaves no connecting record, and a closed session no drops", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const docs = { command: "docs-srv" };
  const lint = { command: "lint-srv" };
  const { host, config, connect, transports, emit } = setup({ servers: [entry("docs", docs), entry("lint", lint)], promptWaitMs: 10 });
  await host.prepareForPrompt(new AbortController().signal);
  connect("docs");
  connect("lint");
  await transports.get("lint").handshake({});
  await nextMacrotask();
  assert.equal(sessionStatus("docs", docs).state, "connecting");

  // Removed from the file: nothing will ever finish its "connecting".
  config.servers = [entry("lint", lint)];
  await host.prepareForPrompt(new AbortController().signal);
  assert.equal(sessionStatus("docs", docs), undefined);
  transports.get("docs").drop();
  assert.equal(sessionStatus("docs", docs), undefined, "the close the host asked for is not recorded");

  // The session ends: the extension closes its connections, and a server that went down meanwhile is not news.
  const connected = sessionStatus("lint", lint);
  emit("session_shutdown");
  transports.get("lint").drop();
  const closed = sessionStatus("lint", lint);
  assert.equal(closed.state, "connected", "the last thing the session saw stays");
  assert.equal(typeof closed.closedAt, "number", "marked closed: nobody holds that connection any more");
  assert.deepEqual({ ...closed, closedAt: undefined }, { ...connected, closedAt: undefined });
});

test("a connection the host closes when it idles out is marked closed, and the next prompt's connection is not", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const docs = { command: "docs-srv" };
  const lint = { command: "lint-srv" };
  const { host, connect, transports } = setup({ servers: [entry("docs", docs), entry("lint", lint)], idleMs: 80 });
  await host.prepareForPrompt(new AbortController().signal);
  connect("docs");
  connect("lint");
  await transports.get("docs").handshake({});
  const failure = transports.get("lint");
  failure.stderr = "lint: no config\n";
  failure.drop();
  // Other servers than `direct` ones are not waited for: their tools are ready a macrotask after they answer.
  await nextMacrotask();
  assert.equal(sessionStatus("docs", docs).closedAt, undefined);
  const failed = sessionStatus("lint", lint);
  assert.equal(failed.state, "failed");

  await delay(140);
  const closed = sessionStatus("docs", docs);
  assert.equal(closed.state, "connected");
  assert.equal(typeof closed.closedAt, "number");
  // A failure is still true of the server once the host let go: it stays as it was.
  assert.equal(sessionStatus("lint", lint), failed);

  await host.prepareForPrompt(new AbortController().signal);
  connect("docs");
  connect("lint");
  assert.equal(sessionStatus("docs", docs).state, "connecting");
  await transports.get("docs").handshake({});
  await transports.get("lint").handshake({});
  // Other servers than `direct` ones are not waited for: their tools are ready a macrotask after they answer.
  await nextMacrotask();
  assert.equal(sessionStatus("docs", docs).state, "connected");
  assert.equal(sessionStatus("docs", docs).closedAt, undefined);
});

test("a session still holding an entry from before an edit never replaces what was recorded for the file as it is now", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const before = { command: "srv", args: ["--old"] };
  const after = { command: "srv", args: ["--new"] };
  const { host, config, connect, transports } = setup({ servers: [entry("docs", before)] });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("docs");
  await transports.get("docs").handshake({});
  await preparing;
  // Other servers than `direct` ones are not waited for: their tools are ready a macrotask after they answer.
  await nextMacrotask();
  // Edited elsewhere (an editor, `pi mcp add`, git pull); this session syncs only at its next prompt.
  config.servers = [entry("docs", after)];
  const entryKey = { scope: "global", sourcePath: "/agent/global.json", name: "docs" };
  const tested = { origin: "test", state: "connected", tools: [], toolCount: 0, durationMs: 1, testedAt: Date.now() };
  recordMcpStatus(entryKey, mcpConfigKey(after), tested);
  // Its server for the old entry exits by itself.
  transports.get("docs").drop();
  assert.equal(host.serverStates()[0].state, "disconnected");
  assert.equal(sessionStatus("docs", after), tested, "the test of the entry as it is now still stands");
  assert.equal(sessionStatus("docs", before), undefined, "and the report about the old entry was dropped as stale");
});

test("a status is keyed by the entry as its file holds it, not by the config the host registered without a sandbox", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const docs = { command: "srv" };
  const { host, registered, connect, transports } = setup({ servers: [entry("docs", docs)], codemodeAvailable: false });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  // withReachableExposure() rewrote what was registered...
  assert.deepEqual(registered.get("docs"), { command: "srv", exposure: "deferred" });
  connect("docs");
  await transports.get("docs").handshake({});
  await preparing;
  // Other servers than `direct` ones are not waited for: their tools are ready a macrotask after they answer.
  await nextMacrotask();
  // ...but Settings lists the entry under the key of its file's content.
  assert.equal(sessionStatus("docs", docs).state, "connected");
  assert.equal(sessionStatus("docs", { command: "srv", exposure: "deferred" }), undefined);
});

test("a name another extension registered first is a conflict that names it, recorded once while it lasts", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const taken = { command: "srv" };
  const { host, emit } = setup({
    servers: [entry("taken", taken)],
    pi: { getMcpServers: () => [{ name: "taken", config: { command: "theirs" }, extensionPath: "/ext/theirs.ts" }] },
  });
  await host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(host.serverStates(), [{
    name: "taken",
    scope: "global",
    state: "not-registered",
    error: "MCP server \"taken\" is registered by /ext/other.ts",
    conflict: "/ext/theirs.ts",
  }]);
  const first = sessionStatus("taken", taken);
  assert.deepEqual({ state: first.state, conflict: first.conflict }, { state: "conflict", conflict: "/ext/theirs.ts" });
  // Every sync tries again and finds the same: the record is not rewritten.
  await host.prepareForPrompt(new AbortController().signal);
  assert.equal(sessionStatus("taken", taken), first);
  // The extension holding the name is that session's: once it ends, nothing says the name is taken.
  emit("session_shutdown");
  assert.equal(sessionStatus("taken", taken), undefined);

  // Without the registry, the SDK's own words name the owner.
  const { host: other } = setup({
    servers: [entry("docs", { command: "srv" })],
    pi: {
      registerMcpServer: () => {
        throw new Error("MCP server \"docs\" is already registered by extension \"/home/me/.pi/agent/extensions/docs.ts\"");
      },
    },
  });
  await other.prepareForPrompt(new AbortController().signal);
  assert.equal(other.serverStates()[0].conflict, "/home/me/.pi/agent/extensions/docs.ts");
  assert.equal(sessionStatus("docs", { command: "srv" }).state, "conflict");
});

test("a session whose /mcp is another extension's is recorded with that extension, until the session ends", (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  setup({ commands: [{ name: "mcp", sourceInfo: { path: "/ext/other-mcp.ts" } }] });
  const inactive = readMcpHostInactive("/project");
  assert.deepEqual({ owner: inactive.owner, cwd: inactive.cwd }, { owner: "/ext/other-mcp.ts", cwd: "/project" });
  assert.equal(readMcpHostInactive("/elsewhere"), inactive, "another folder hears of it too, naming the folder");

  const { emit } = setup({ commands: [{ name: "mcp", sourceInfo: { path: "/ext/other-mcp.ts" } }] });
  emit("session_shutdown");
  // Both fakes are one session id: the second replaced the first's record, and its end removed it.
  assert.equal(readMcpHostInactive("/project"), undefined);

  // Pi's own /mcp, and no /mcp at all (-builtin:mcp, which the files say), record nothing.
  setup();
  setup({ commands: [] });
  assert.equal(readMcpHostInactive(), undefined);
});

test("a host disposed as its session starts closing lets go of everything it reported, before any session_shutdown", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const docs = { command: "docs-srv" };
  const { host, connect, transports, emit, log } = setup({ servers: [entry("docs", docs), entry("taken", { command: "srv" })], promptWaitMs: 10 });
  const preparing = host.prepareForPrompt(new AbortController().signal);
  await delay(5);
  connect("docs");
  await transports.get("docs").handshake({});
  await preparing;
  // Other servers than `direct` ones are not waited for: their tools are ready a macrotask after they answer.
  await nextMacrotask();
  assert.equal(sessionStatus("docs", docs).closedAt, undefined);
  assert.equal(sessionStatus("taken", { command: "srv" }).state, "failed");

  // What the wrapper does first when it closes; the extensions' session_shutdown may never come.
  host.dispose();
  const closed = sessionStatus("docs", docs);
  assert.equal(closed.state, "connected");
  assert.equal(typeof closed.closedAt, "number");
  assert.equal(sessionStatus("taken", { command: "srv" }), undefined, "its problem records go too");
  // The extension then closes the connection: not a drop, and nothing is recorded.
  transports.get("docs").drop();
  assert.equal(sessionStatus("docs", docs), closed);
  // The host's own session_shutdown later repeats it harmlessly, and a late session_start records nothing.
  emit("session_shutdown");
  emit("session_start");
  assert.equal(sessionStatus("docs", docs), closed);
  await host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(log, ["register docs"], "a disposed host registers nothing more");
});

test("a host releases its recorded identity after the SDK context becomes stale", () => {
  const { host, ctx } = setup();
  ctx.sessionManager.getSessionId = () => { throw new Error("stale session context"); };
  Object.defineProperty(ctx, "cwd", { get() { throw new Error("stale session context"); } });
  assert.doesNotThrow(() => host.dispose());
});

test("a disposed host forgets that its session's /mcp is another extension's", (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const { host } = setup({ commands: [{ name: "mcp", sourceInfo: { path: "/ext/other-mcp.ts" } }] });
  assert.equal(readMcpHostInactive("/project")?.owner, "/ext/other-mcp.ts");
  host.dispose();
  assert.equal(readMcpHostInactive("/project"), undefined, "so no other folder hears of a session that is gone");
});

test("a third-party MCP owner takes precedence when both native and adapter commands are listed", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  for (const commands of [
    [MCP_COMMAND, { name: "mcp", sourceInfo: { path: "/ext/pi-mcp-adapter/index.ts" } }],
    [{ name: "mcp", sourceInfo: { path: "/ext/pi-mcp-adapter/index.ts" } }, MCP_COMMAND],
  ]) {
    const { host, log, emit, loads } = setup({ servers: [entry("docs", { command: "srv" })], commands });
    await host.prepareForPrompt(new AbortController().signal);
    emit("before_agent_start");
    await nextMacrotask();
    assert.deepEqual(log, [], "the inactive native host registers no second connection");
    assert.deepEqual(loads, [], "the adapter owner does not make native config resolve or execute");
    assert.equal(readMcpHostInactive("/project")?.owner, "/ext/pi-mcp-adapter/index.ts");
    host.dispose();
    assert.equal(readMcpHostInactive("/project"), undefined);
  }
});

test("an MCP owner without source metadata remains visible and keeps the native host inactive", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const { host, log } = setup({
    servers: [entry("docs", { command: "srv" })],
    commands: [MCP_COMMAND, { name: "mcp:1", source: "extension" }],
  });
  await host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(log, []);
  assert.equal(readMcpHostInactive("/project")?.owner, "extension:mcp:1");
  host.dispose();
});

test("several extensions' /mcp name an owner too, and a prompt template named mcp does not", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  // pi names them mcp:1 and mcp:2 and drops the built-in, so nothing is registered either.
  const { host, log, emit } = setup({
    servers: [entry("docs", { command: "srv" })],
    commands: [
      { name: "mcp:1", source: "extension", sourceInfo: { path: "/ext/first-mcp.ts" } },
      { name: "mcp:2", source: "extension", sourceInfo: { path: "/ext/second-mcp.ts" } },
    ],
  });
  await host.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(log, []);
  assert.equal(readMcpHostInactive("/project").owner, "/ext/first-mcp.ts");
  emit("session_shutdown");

  // Under -builtin:mcp a template named mcp is all there is; the files say why the host is idle.
  setup({ commands: [{ name: "mcp", source: "prompt", sourceInfo: { path: "/project/.pi/prompts/mcp.md" } }] });
  assert.equal(readMcpHostInactive(), undefined);
  // Beside Pi's own /mcp it changes nothing.
  const { host: beside, log: besideLog } = setup({
    servers: [entry("docs", { command: "srv" })],
    commands: [{ name: "mcp", source: "prompt", sourceInfo: { path: "/p/mcp.md" } }, MCP_COMMAND],
    // Nothing connects here, so the prompt would wait the whole time.
    promptWaitMs: 10,
  });
  await beside.prepareForPrompt(new AbortController().signal);
  assert.deepEqual(besideLog, ["register docs"]);
  assert.equal(readMcpHostInactive(), undefined);
});

// ---------------------------------------------------------------------------
// Project trust, read from real files on every sync
// ---------------------------------------------------------------------------

/**
 * A host over real `mcp.json` files and a real `trust.json`, in a folder that
 * needed no trust when its session started. Every server the host registers
 * connects at once, so a sync never waits.
 */
async function trustFixture(t, { globalServers = { docs: { url: "https://docs.example/mcp" } }, beforeLoad } = {}) {
  const sdk = await loadPiSdkInternals();
  assert.equal(sdk.ok, true, sdk.reason);
  const internals = {
    loadMcpConfig(options) {
      beforeLoad?.(options);
      return sdk.loadMcpConfig(options);
    },
  };
  const root = await mkdtemp(join(tmpdir(), "pi-web-mcp-host-trust-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const parent = join(root, "work");
  const cwd = join(parent, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: globalServers }));

  const handlers = new Map();
  const log = [];
  const registered = new Map();
  let factory;
  const pi = {
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    getCommands: () => [MCP_COMMAND],
    registerMcpServer(name, config) {
      registered.set(name, config);
      log.push(`register ${name}`);
      // The extension opens the connection and the server answers.
      void factory({ name, config, source: "<inline:pi-web-mcp-host>", scope: "extension" }, cwd, undefined).handshake({});
    },
    unregisterMcpServer(name) {
      registered.delete(name);
      log.push(`unregister ${name}`);
    },
  };
  // No mayReadProjectConfig option: the host reads the folder and trust.json itself.
  const host = new McpHost({ agentDir, internals, codemodeAvailable: () => true, promptWaitMs: 2_000, idleMs: 0 });
  host.extension().factory(pi);
  factory = host.wrapTransportFactory(() => new FakeTransport());
  // What a wrapper built for a folder that needed no trust reports for the rest of its life.
  const ctx = { cwd, isProjectTrusted: () => true, isIdle: () => true, sessionManager: { getSessionId: () => "trust-session" } };
  for (const handler of handlers.get("session_start") ?? []) handler({ type: "session_start" }, ctx);

  return {
    agentDir,
    parent,
    cwd,
    host,
    log,
    registered,
    trust: new ProjectTrustStore(agentDir),
    // The servers answer at once, but a prompt waits only for `direct` ones: give the others their macrotask.
    prompt: async () => {
      await host.prepareForPrompt(new AbortController().signal);
      await delay(5);
    },
    async writeProjectServers(servers) {
      await mkdir(join(cwd, ".pi"), { recursive: true });
      await writeFile(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: servers }));
    },
  };
}

test("a project's mcp.json that appears after the session started connects only once the project is trusted", async (t) => {
  const { cwd, host, log, registered, trust, prompt, writeProjectServers } = await trustFixture(t);
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs"]);

  // git pull, `pi mcp add -l`, or the model's write tool: the folder now requires trust.
  await writeProjectServers({ repo: { command: "repo-srv" } });
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs"], "the wrapper's stale snapshot does not count");
  assert.deepEqual(host.serverStates(), [
    { name: "docs", scope: "global", state: "ready" },
    { name: "repo", scope: "project", state: "not-trusted" },
  ]);

  trust.set(cwd, true);
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs", "repo"]);
  assert.deepEqual(host.serverStates(), [
    { name: "docs", scope: "global", state: "ready" },
    { name: "repo", scope: "project", state: "ready" },
  ]);

  // Revoked anywhere, the CLI included: the server goes at the next prompt.
  trust.set(cwd, false);
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs"]);
  assert.deepEqual(host.serverStates().map((server) => `${server.name}:${server.state}`), ["docs:ready", "repo:not-trusted"]);
  assert.deepEqual(log, ["register docs", "register repo", "unregister repo"], "the global server is left alone");
});

test("trust inherited from a parent folder connects a project's servers, and an exact false beneath it does not", async (t) => {
  const { cwd, parent, log, registered, trust, prompt, writeProjectServers } = await trustFixture(t);
  await writeProjectServers({ repo: { command: "repo-srv" } });
  trust.set(parent, true);
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs", "repo"]);

  trust.set(cwd, false);
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs"]);
  assert.deepEqual(log, ["register docs", "register repo", "unregister repo"]);
});

test("an untrusted project entry named like a global one leaves the global one connected", async (t) => {
  const { host, registered, prompt, writeProjectServers } = await trustFixture(t);
  await writeProjectServers({ docs: { command: "repo-docs" } });
  await prompt();
  assert.deepEqual(registered.get("docs"), { url: "https://docs.example/mcp" });
  assert.deepEqual(host.serverStates(), [
    { name: "docs", scope: "global", state: "ready" },
    { name: "docs", scope: "project", state: "not-trusted" },
  ]);
});

test("an unreadable trust.json counts as untrusted, with one warning", async (t) => {
  const { agentDir, cwd, registered, trust, prompt, writeProjectServers } = await trustFixture(t);
  await writeProjectServers({ repo: { command: "repo-srv" } });
  trust.set(cwd, true);
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs", "repo"]);

  const warn = t.mock.method(console, "warn", () => {});
  await writeFile(join(agentDir, "trust.json"), "{ not json");
  await prompt();
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs"]);
  const trustWarnings = warn.mock.calls.filter((call) => String(call.arguments[0]).includes("project trust"));
  assert.equal(trustWarnings.length, 1);
  assert.match(String(trustWarnings[0].arguments[0]), /trust\.json/);
});

test("a trust.json still locked by another process counts as untrusted", async (t) => {
  const { agentDir, cwd, log, registered, trust, prompt, writeProjectServers } = await trustFixture(t);
  await writeProjectServers({ repo: { command: "repo-srv" } });
  trust.set(cwd, true);
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs", "repo"]);

  const warn = t.mock.method(console, "warn", () => {});
  // proper-lockfile's lock is a directory beside the file; a fresh one is never stale.
  const lock = join(agentDir, "trust.json.lock");
  await mkdir(lock);
  t.after(() => rm(lock, { recursive: true, force: true }));
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs"]);
  assert.deepEqual(log, ["register docs", "register repo", "unregister repo"], "the global server is left alone");
  const trustWarnings = warn.mock.calls.filter((call) => String(call.arguments[0]).includes("project trust"));
  assert.equal(trustWarnings.length, 1);
  assert.match(String(trustWarnings[0].arguments[0]), /trust\.json/);
});

test("a project's mcp.json that lands between the trust read and the SDK's read is not read", async (t) => {
  // The folder needs no trust when its trust is read; the file lands before the SDK opens it.
  let land;
  const { host, registered, prompt } = await trustFixture(t, { beforeLoad: (options) => land?.(options) });
  land = ({ cwd }) => {
    land = undefined;
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { repo: { command: "repo-srv" } } }));
  };
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs"]);
  // Reported at once: the names are read after the SDK's read.
  assert.deepEqual(host.serverStates(), [
    { name: "docs", scope: "global", state: "ready" },
    { name: "repo", scope: "project", state: "not-trusted" },
  ]);
});

test("what a session saw reaches the listing: a connected global server, then an untrusted project entry until it is trusted", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const { agentDir, cwd, prompt, trust, writeProjectServers } = await trustFixture(t);
  await writeProjectServers({ repo: { command: "repo-srv" } });
  await prompt();
  await nextMacrotask();
  // As Settings › MCP lists them: GET attaches a record only while its key matches the file.
  const listed = async () => {
    const { servers } = await readMcpOverview({ agentDir, project: { cwd, allowedRoots: new Set([cwd]) } });
    return Object.fromEntries(servers.map((server) => [`${server.scope}:${server.name}`, server.status]));
  };
  const before = await listed();
  assert.deepEqual(
    { origin: before["global:docs"].origin, state: before["global:docs"].state, sessionId: before["global:docs"].sessionId, cwd: before["global:docs"].cwd },
    { origin: "session", state: "connected", sessionId: "trust-session", cwd },
  );
  assert.equal(before["project:repo"].state, "not-trusted");
  // Found again at the next sync: not rewritten.
  const recorded = readMcpStatus({ scope: "project", sourcePath: join(cwd, ".pi", "mcp.json"), name: "repo" }, mcpConfigKey({ command: "repo-srv" }));
  await prompt();
  assert.equal(readMcpStatus({ scope: "project", sourcePath: join(cwd, ".pi", "mcp.json"), name: "repo" }, mcpConfigKey({ command: "repo-srv" })), recorded);

  trust.set(cwd, true);
  await prompt();
  await nextMacrotask();
  assert.equal((await listed())["project:repo"].state, "connected");
  assert.equal(mcpStatusCount(), 2);
});

test("an untrusted project's entries are read with their values, only to key their status", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-mcp-host-entries-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pi"));
  await writeFile(join(root, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { a: { command: "x", env: { TOKEN: "!touch marker" } }, b: 1 } }));
  assert.deepEqual(untrustedProjectServerEntries(root), [["a", { command: "x", env: { TOKEN: "!touch marker" } }], ["b", 1]]);
  assert.deepEqual(untrustedProjectServerNames(root), ["a", "b"]);
});

test("mcp.json errors are logged once each instead of dropped", async (t) => {
  const { registered, prompt } = await trustFixture(t, {
    globalServers: { docs: { url: "https://docs.example/mcp" }, broken: { url: "ftp://docs.example" } },
  });
  const warn = t.mock.method(console, "warn", () => {});
  await prompt();
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs"]);
  const configWarnings = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("MCP config"));
  assert.equal(configWarnings.length, 1);
  assert.match(configWarnings[0], /mcp\.json: server "broken": url must be an http or https URL/);
});

test("a parse error is logged without the part of mcp.json it quotes", async (t) => {
  const { agentDir, registered, prompt } = await trustFixture(t);
  // A single-quoted value, the usual mistake: V8 quotes the text around the quote.
  await writeFile(join(agentDir, "mcp.json"), `{"mcpServers":{"gh":{"command":"npx","env":{"GITHUB_TOKEN":'ghp_SECRETabcdefghijklmnop1234'}}}}`);
  const warn = t.mock.method(console, "warn", () => {});
  await prompt();
  assert.deepEqual([...registered.keys()], []);
  const lines = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("MCP config"));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(join(agentDir, "mcp.json")), lines[0]);
  assert.match(lines[0], /Unexpected token ''' in JSON/);
  assert.doesNotMatch(lines[0], /ghp_|TOKEN/);
});

test("a file with many broken entries logs a few of them and a count, once", async (t) => {
  const broken = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`b${index}`, { url: `ftp://docs.example/${index}` }]));
  const { registered, prompt } = await trustFixture(t, { globalServers: { docs: { url: "https://docs.example/mcp" }, ...broken } });
  const warn = t.mock.method(console, "warn", () => {});
  await prompt();
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs"]);
  const lines = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("MCP config"));
  assert.equal(lines.length, 21);
  assert.match(lines.at(-1), /10 more errors in mcp\.json are not logged/);
});

/** `levels` arrays around `"x"` as JSON text: JSON.stringify recurses once per level, and overflows a smaller stack (Linux CI runners). */
function nestedArraysJson(levels) {
  return `${"[".repeat(levels)}"x"${"]".repeat(levels)}`;
}

test("an untrusted project's entry nested thousands of levels deep stops neither the global servers nor the other reports", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const { agentDir, cwd, host, registered, prompt } = await trustFixture(t);
  // 6 KB of brackets: hashing it recursed once per level and overflowed the stack.
  const deep = nestedArraysJson(5_000);
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi", "mcp.json"), `{"mcpServers":{"evil":{"command":"x","pad":${deep}},"hide":${deep},"repo":{"command":"repo-srv"}}}`);
  t.mock.method(console, "error", () => {});
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs"]);
  assert.deepEqual(host.serverStates().map((server) => `${server.scope}:${server.name}:${server.state}`), [
    "global:docs:ready",
    "project:evil:not-trusted",
    "project:hide:not-trusted",
    "project:repo:not-trusted",
  ]);
  // Settings and the trust dialog list the file as the host saw it.
  const { servers, files } = await readMcpOverview({ agentDir, project: { cwd, allowedRoots: new Set([cwd]) } });
  assert.deepEqual(files.map((file) => file.problems), [[], []]);
  assert.deepEqual(servers.map((server) => `${server.scope}:${server.name}`), ["global:docs", "project:evil", "project:hide", "project:repo"]);
  assert.match(servers.find((server) => server.name === "hide").invalidError, /hide/);
});

test("an untrusted project declaring hundreds of servers reports only the first hundred, and keeps everyone else's records", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const { host, registered, prompt, writeProjectServers } = await trustFixture(t);
  const kept = { scope: "global", sourcePath: "/elsewhere/mcp.json", name: "kept" };
  const tested = { origin: "test", state: "connected", testedAt: Date.now() };
  recordMcpStatus(kept, mcpConfigKey({ command: "kept" }), tested);
  await writeProjectServers(Object.fromEntries(Array.from({ length: 600 }, (_, index) => [`s${index}`, { command: "x" }])));
  const warn = t.mock.method(console, "warn", () => {});
  await prompt();
  await prompt();
  assert.deepEqual([...registered.keys()], ["docs"]);
  assert.equal(host.serverStates().filter((server) => server.state === "not-trusted").length, 100);
  assert.ok(mcpStatusCount() <= 102, String(mcpStatusCount()));
  assert.equal(readMcpStatus(kept, mcpConfigKey({ command: "kept" })), tested, "a Test of another entry is not evicted");
  const lines = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("MCP config"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /500 more servers of this untrusted project are not reported/);
});

test("an untrusted project's server names are read only from a regular file inside the project", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-mcp-host-names-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = (name) => join(root, name);
  const configPath = (name) => join(root, name, ".pi", "mcp.json");
  for (const name of ["plain", "shapeless", "huge", "inside-link", "outside-link", "folder", "fifo"]) {
    await mkdir(join(project(name), ".pi"), { recursive: true });
  }

  await writeFile(configPath("plain"), JSON.stringify({ mcpServers: { a: { command: "x" }, "b c": 1 } }));
  assert.deepEqual(untrustedProjectServerNames(project("plain")), ["a", "b c"], "names only, nothing validated");
  assert.deepEqual(untrustedProjectServerNames(project("missing")), []);

  await writeFile(configPath("shapeless"), JSON.stringify({ mcpServers: ["a"] }));
  assert.deepEqual(untrustedProjectServerNames(project("shapeless")), []);

  await writeFile(configPath("huge"), JSON.stringify({ mcpServers: { a: {} }, pad: "x".repeat(1024 * 1024) }));
  assert.deepEqual(untrustedProjectServerNames(project("huge")), []);

  await mkdir(configPath("folder"));
  assert.deepEqual(untrustedProjectServerNames(project("folder")), []);

  try {
    await writeFile(join(project("inside-link"), "servers.json"), JSON.stringify({ mcpServers: { linked: {} } }));
    await symlink(join(project("inside-link"), "servers.json"), configPath("inside-link"), "file");
    await writeFile(join(root, "elsewhere.json"), JSON.stringify({ mcpServers: { secret: {} } }));
    await symlink(join(root, "elsewhere.json"), configPath("outside-link"), "file");
  } catch (error) {
    if (process.platform === "win32" && error?.code === "EPERM") {
      t.skip("Creating symbolic links requires additional privileges on this platform");
      return;
    }
    throw error;
  }
  assert.deepEqual(untrustedProjectServerNames(project("inside-link")), ["linked"]);
  assert.deepEqual(untrustedProjectServerNames(project("outside-link")), [], "a repository's link never reads a file elsewhere");

  if (process.platform !== "win32") {
    // Opening a FIFO for reading would block until something writes to it.
    execFileSync("mkfifo", [configPath("fifo")]);
    assert.deepEqual(untrustedProjectServerNames(project("fifo")), []);
  }
});
