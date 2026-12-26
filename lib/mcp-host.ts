import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  CONFIG_DIR_NAME,
  type ExtensionAPI,
  type ExtensionContext,
  type InlineExtension,
  type McpExposure,
  type McpServerConfig,
  type McpServerEntry,
  type McpTransportFactory,
} from "@earendil-works/pi-coding-agent";
import type { McpHostInactiveInfo, McpScope, McpSessionState, McpSessionStatus } from "./api-types";
import { hasExternalMcpOwner, isBuiltinMcpCommand, isMcpExtensionCommand } from "./mcp-command";
import { canonicalJson, mcpConfigKey, mcpEntryConfigKey } from "./mcp-config-key";
import { forgetMcpExtensionServers, recordMcpExtensionServers } from "./mcp-extension-registry";
import { scrubMcpLoadError } from "./mcp-json-error";
import {
  forgetMcpHostInactive,
  forgetMcpStatus,
  isCurrentMcpStatus,
  mcpStatusKey,
  onMcpTestConnected,
  recordMcpHostInactive,
  recordMcpStatus,
  replaceMcpStatus,
  type McpStatusEntry,
} from "./mcp-status";
import { createTestRedactor, maskStatusError, maskStatusStderr } from "./mcp-test";
import { hasParentDirectorySegment, isPathWithinRoots, resolveRealRoots } from "./path-security";
import type { McpTransport, PiSdkInternals } from "./pi-sdk-internals";
import { mayReadProjectConfigNow } from "./project-trust";

export { canonicalJson };

// Pi Web decides which MCP servers a session connects (ADR 0006). The SDK's
// MCP extension is created with a `loadConfig` that returns no servers; this
// host reads `mcp.json` itself and hands the servers it wants to the extension
// through `pi.registerMcpServer()`:
//
// - Nothing connects until a session prompts. Browsing, switching sessions,
//   auto-naming and forking build wrappers that never prompt.
// - Before every prompt the wrapper asks the host to sync. Servers whose entry
//   changed are unregistered and registered again, so a change made anywhere
//   (the panel, `pi mcp add`, an editor, `git pull`) reaches every open session
//   on its next message without a reload. The prompt then waits up to 10 s for
//   servers with `direct` tools still connecting, and Stop ends that wait;
//   other servers connect in the background, and the SDK's extension waits
//   for them when a codemode script or `tool_search` needs them.
// - A host that has not prompted for PI_WEB_MCP_IDLE_MS unregisters its servers.
// - Project trust is read fresh on every sync too, never taken from the
//   wrapper (see desiredServers()).
//
// The extension does not report connection state, so the host watches the
// transports it creates through the factory pi-web gives it. A transport exists
// only once the extension has assigned the server's connection, which is what
// makes unregistering safe: before that, the extension's removal finds no
// connection to close, then connects the server anyway and loses it. What the
// host sees — every transport of a server, reconnects included, and what
// stops it registering one — goes to the status store (`lib/mcp-status.ts`)
// for Settings › MCP, keyed by the entry as its file holds it.

export const MCP_HOST_EXTENSION_NAME = "pi-web-mcp-host";
const MCP_HOST_EXTENSION_SOURCE = `<inline:${MCP_HOST_EXTENSION_NAME}>`;

const DEFAULT_MCP_IDLE_MS = 10 * 60 * 1000;
const PROMPT_WAIT_MS = 10_000;
/**
 * How long an unregister waits for the extension to start a connection it can
 * close. One that starts later is refused its transport (`refuseAbandoned()`).
 * In practice the gap is a few microtasks: `lib/pi-sdk-internals.ts` imports the
 * SDK's `runtime.js` (the same module instance) before any host exists, so the
 * extension's own runtime load is a cache hit.
 */
const REPLACE_WAIT_MS = 5_000;
const LIST_METHODS = new Set(["tools/list"]);
/** MCP 2026-07-28, the stateless revision (pi-mcp's `STATELESS_PROTOCOL_VERSION`). */
const STATELESS_PROTOCOL_VERSION = "2026-07-28";

/**
 * PI_WEB_MCP_IDLE_MS: how long a session's MCP servers stay connected after its
 * last run. Unset or blank is 10 minutes, `0` keeps them until the session
 * closes, and invalid values fall back to the default with a warning.
 */
export function resolveMcpIdleMs(rawValue: string | undefined = process.env.PI_WEB_MCP_IDLE_MS): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_MCP_IDLE_MS "${rawValue}", falling back to 10 minutes`);
  }
  return DEFAULT_MCP_IDLE_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Protocol validation portions: @earendil-works/pi-mcp 1.11.0, Copyright (c) 2026 Earendil Inc., MIT; see LICENSE.
function normalizeOwnRequestId(id: string | number): string | number {
  return typeof id === "string" && /^(0|[1-9]\d*)$/.test(id) ? Number(id) : id;
}

/** Match pi-mcp's isJsonRpcResponse() and normalizeOwnRequestId(). */
function responseId(message: Record<string, unknown>): string | number | undefined {
  const id = message.id;
  if (message.jsonrpc !== "2.0" || !(typeof id === "string" || (typeof id === "number" && Number.isFinite(id)))) return undefined;
  if ("result" in message) {
    if ("error" in message) return undefined;
  } else if (!("error" in message) || !isRecord(message.error)
    || typeof message.error.code !== "number" || typeof message.error.message !== "string") return undefined;
  return normalizeOwnRequestId(id);
}

/** Match pi-mcp's validateInitializeResult(): invalid results become an McpError rejection. */
function isInitializeResult(value: unknown): value is { protocolVersion: string; capabilities: Record<string, unknown>; serverInfo: { name: string; version: string }; instructions?: string } {
  return isRecord(value) && typeof value.protocolVersion === "string" && isRecord(value.capabilities)
    && isRecord(value.serverInfo) && typeof value.serverInfo.name === "string" && typeof value.serverInfo.version === "string"
    && (value.instructions === undefined || typeof value.instructions === "string");
}

/** Match pi-mcp's validateDiscoverResult(). */
function isDiscoverResult(value: unknown): value is { supportedVersions: string[]; capabilities: Record<string, unknown>; instructions?: string } {
  return isRecord(value) && Array.isArray(value.supportedVersions) && value.supportedVersions.every((version) => typeof version === "string")
    && isRecord(value.capabilities) && (value.instructions === undefined || typeof value.instructions === "string");
}

/** The list-page failures that prevent the SDK from registering tools. */
function toolsListError(value: unknown, stateless: boolean): string | undefined {
  if (!isRecord(value)) return "Invalid MCP tools/list result";
  if (stateless && value.resultType !== undefined && value.resultType !== "complete") return "Unsupported MCP tools/list result type";
  if (!Array.isArray(value.tools)) return "Invalid MCP tools/list result";
  if (!value.tools.every((tool) => isRecord(tool) && typeof tool.name === "string" && isRecord(tool.inputSchema))) {
    return "Invalid entry in MCP tools/list result";
  }
  if (value.nextCursor !== undefined && value.nextCursor !== null && typeof value.nextCursor !== "string") return "Invalid MCP tools/list cursor";
  return undefined;
}

function sendSignal(options: unknown): AbortSignal | undefined {
  return isRecord(options) && options.signal instanceof AbortSignal ? options.signal : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Hot reload re-evaluates this module; globalThis keeps one log line per error per process.
const CONFIG_ERRORS_LOGGED_KEY: symbol = Symbol.for("pi-web:mcp-config-errors-logged");
const CONFIG_ERRORS_LOGGED_MAX = 200;
/** How many of `loadMcpConfig().errors` one sync logs; well below what the set holds. */
const CONFIG_ERRORS_LOGGED_PER_SYNC = 20;

/**
 * Log an `mcp.json` problem once. Every open session syncs twice per prompt,
 * and a file that stays broken would otherwise repeat the same line each time.
 */
function logConfigErrorOnce(message: string): void {
  const store = globalThis as Record<symbol, Set<string> | undefined>;
  const logged = (store[CONFIG_ERRORS_LOGGED_KEY] ??= new Set());
  if (logged.has(message)) return;
  // The oldest goes, never the whole set: a file with more errors than the set holds
  // would otherwise log every one of them again at each sync.
  if (logged.size >= CONFIG_ERRORS_LOGGED_MAX) logged.delete(logged.values().next().value as string);
  logged.add(message);
  console.warn(`[pi-web] MCP config: ${message}`);
}

/**
 * How many of an untrusted project's entries a sync reports as `not-trusted`.
 * Every one is a record in the status store, which holds 500 across all
 * entries, and a repository can declare tens of thousands: reporting each would
 * evict every other record (the user's Tests, other sessions' reports) and
 * block the event loop on every prompt. Settings lists at most 200 entries of a
 * project file (`MCP_PROJECT_MAX_SERVERS`), and reads trust itself.
 */
export const MCP_UNTRUSTED_REPORT_MAX = 100;

const PROJECT_CONFIG_MAX_BYTES = 1024 * 1024;
/** Windows defines neither flag; it has no FIFOs, and the realpath check still refuses a link that leads outside. */
const NAMES_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0);

/**
 * The entries an untrusted project's `.pi/mcp.json` declares, so the host can
 * report why they do not connect: each name with its raw value, which is only
 * hashed into the key its status is recorded under (`mcpConfigKey()`), never
 * validated, resolved, or run. The file is repository-controlled and read
 * before anyone trusted it, so only a regular file of at most 1 MiB that
 * resolves inside the project is parsed. The resolved path is opened once,
 * without following a link swapped in since and without blocking on a FIFO,
 * and the checks run on what was opened rather than on the path again: a link
 * to a file elsewhere on the disk is refused before opening, and a FIFO or a
 * device is opened without blocking and never read.
 */
export function untrustedProjectServerEntries(cwd: string): [name: string, value: unknown][] {
  const path = join(cwd, CONFIG_DIR_NAME, "mcp.json");
  let fd: number | undefined;
  try {
    if (hasParentDirectorySegment(path)) return [];
    const realPath = realpathSync(path);
    if (!isPathWithinRoots(realPath, resolveRealRoots(new Set([cwd])))) return [];
    fd = openSync(realPath, NAMES_OPEN_FLAGS);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > PROJECT_CONFIG_MAX_BYTES) return [];
    // One byte past the size it reported: a file still growing is not parsed.
    const buffer = Buffer.alloc(stats.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > stats.size) return [];
    // Match the SDK loader: only a leading UTF-8 BOM is ignored.
    const parsed: unknown = JSON.parse(buffer.toString("utf8", 0, length).replace(/^\uFEFF/, ""));
    return isRecord(parsed) && isRecord(parsed.mcpServers) ? Object.entries(parsed.mcpServers) : [];
  } catch {
    // Missing, unreadable, swapped for a link, or not JSON: there are no names to report.
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Without a working codemode sandbox, tools only scripts can reach would be
 * unreachable; `deferred` offers them through `tool_search` instead. The
 * config is `loadMcpConfig()`'s, whose validator already resolved the
 * `codemode-deferred` alias to `codemode`.
 */
export function withReachableExposure(config: McpServerConfig, codemodeAvailable: boolean): McpServerConfig {
  if (codemodeAvailable) return config;
  const reachable = (value: McpExposure): McpExposure => (value === "codemode" ? "deferred" : value);
  const toolExposure = config.toolExposure
    ? Object.fromEntries(Object.entries(config.toolExposure).map(([tool, value]) => [tool, reachable(value)]))
    : undefined;
  return {
    ...config,
    exposure: reachable(config.exposure ?? "codemode"),
    ...(toolExposure ? { toolExposure } : {}),
  };
}

// ---------------------------------------------------------------------------
// Watching a connection through its transport
// ---------------------------------------------------------------------------

/** The part of pi-mcp's `McpTransport` the host observes. */
interface ObservedTransport {
  send(message: unknown, ...args: unknown[]): Promise<void>;
  start?(): Promise<void>;
  close?(): Promise<void>;
  onMessage(listener: (message: unknown) => void): () => void;
  onClose(listener: () => void): () => void;
  /** A stdio transport's stderr so far (pi-mcp keeps at most 64 KiB). */
  readonly stderr?: unknown;
}

/**
 * Report when a connection is ready, meaning the extension has registered its
 * tools, or when its transport closed first. The client sends `initialize`,
 * then `notifications/initialized`; on MCP 2026-07-28 (pi 1.8), which has no
 * handshake, the answer to `server/discover` takes their place. Then it lists
 * tools when the server's capabilities offer them, a page at a time
 * (resources only when a resource tool asks, since pi 1.2); the extension
 * registers the tools in the same microtask chain that settles the last page.
 * The SDK starts notification-triggered refreshes inside its message listener;
 * their async pages carry a transport-local scope and do not decide readiness.
 * Listening adds instance methods, so the transport keeps its SDK class.
 */
export function watchConnection(
  transport: ObservedTransport,
  done: (outcome: "ready" | "closed") => void,
  onListFailure?: (error: unknown) => void,
  refreshContext = new AsyncLocalStorage<boolean>(),
): void {
  let finished = false;
  let initialized = false;
  let stateless = false;
  let expectsLists: boolean | undefined;
  let listsSent = 0;
  let listFailed = false;
  let initializeId: unknown;
  let initializeSignal: AbortSignal | undefined;
  let initializeAnswered = false;
  const pending = new Map<unknown, AbortSignal | undefined>();
  const nextPages = new Map<string, number>();
  const discoverIds = new Map<unknown, AbortSignal | undefined>();
  const finish = (outcome: "ready" | "closed") => {
    if (finished) return;
    finished = true;
    done(outcome);
  };
  const check = () => {
    setImmediate(() => {
      if (finished || !initialized || expectsLists === undefined || pending.size > 0 || nextPages.size > 0 || listFailed) return;
      if (expectsLists && listsSent === 0) return;
      finish("ready");
    });
  };
  const send = transport.send;
  transport.send = (message: unknown, ...args: unknown[]) => {
    if (!finished && isRecord(message) && typeof message.method === "string") {
      if (message.id !== undefined && LIST_METHODS.has(message.method) && !refreshContext.getStore()) {
        pending.set(message.id, sendSignal(args[0]));
        listsSent += 1;
        const cursor = isRecord(message.params) ? message.params.cursor : undefined;
        if (typeof cursor === "string") {
          const count = nextPages.get(cursor) ?? 0;
          if (count > 1) nextPages.set(cursor, count - 1);
          else if (count === 1) nextPages.delete(cursor);
        }
      } else if (message.id !== undefined && message.method === "server/discover") {
        discoverIds.set(message.id, sendSignal(args[0]));
      } else if (message.id !== undefined && message.method === "initialize") {
        initializeId = message.id;
        initializeSignal = sendSignal(args[0]);
      } else if (message.id === undefined && message.method === "notifications/initialized") {
        initialized = true;
        check();
      } else if (message.id === undefined && message.method === "notifications/cancelled" && isRecord(message.params)) {
        discoverIds.delete(message.params.requestId);
        if (pending.has(message.params.requestId)) {
          listFailed = true;
          if (typeof message.params.reason === "string") onListFailure?.(message.params.reason);
        }
      }
    }
    return send.call(transport, message, ...args);
  };
  transport.onMessage((message) => {
    if (finished || !isRecord(message)) return;
    const id = responseId(message);
    if (id === undefined) return;
    if (id === initializeId) {
      if (!initializeAnswered && !initializeSignal?.aborted) {
        initializeAnswered = true;
        if (isInitializeResult(message.result) && message.result.protocolVersion !== STATELESS_PROTOCOL_VERSION) {
          expectsLists = Boolean(message.result.capabilities.tools);
          check();
        }
      }
      return;
    }
    if (discoverIds.has(id)) {
      if (!discoverIds.get(id)?.aborted) {
        discoverIds.delete(id);
        if (isDiscoverResult(message.result) && message.result.supportedVersions.includes(STATELESS_PROTOCOL_VERSION)) {
          initialized = true;
          stateless = true;
          expectsLists = Boolean(message.result.capabilities.tools);
          check();
        }
      }
      return;
    }
    if (pending.has(id) && !pending.get(id)?.aborted) {
      pending.delete(id);
      const error = isRecord(message.error) ? message.error.message : toolsListError(message.result, stateless);
      if (error !== undefined) {
        listFailed = true;
        onListFailure?.(error);
      } else if (isRecord(message.result) && typeof message.result.nextCursor === "string" && message.result.nextCursor !== "") {
        const cursor = message.result.nextCursor;
        nextPages.set(cursor, (nextPages.get(cursor) ?? 0) + 1);
      }
      check();
    }
  });
  let closed = false;
  const onMessage = transport.onMessage;
  const ownOnMessage = Object.getOwnPropertyDescriptor(transport, "onMessage");
  const restoreOnMessage = () => {
    if (transport.onMessage !== registerClientListener) return;
    if (ownOnMessage) Object.defineProperty(transport, "onMessage", ownOnMessage);
    else Reflect.deleteProperty(transport, "onMessage");
  };
  function registerClientListener(this: ObservedTransport, listener: (message: unknown) => void): () => void {
    if (this !== transport) return onMessage.call(this, listener);
    restoreOnMessage();
    return onMessage.call(this, function (this: unknown, message: unknown) {
      if (!closed && isRecord(message) && message.jsonrpc === "2.0" && !("id" in message)
        && message.method === "notifications/tools/list_changed") {
        // The SDK starts refreshTools synchronously here; its async pages inherit this scope.
        return refreshContext.run(true, () => listener.call(this, message));
      }
      return listener.call(this, message);
    });
  }
  // The factory returns directly to McpClient.connect(), which installs this listener first.
  transport.onMessage = registerClientListener;
  transport.onClose(() => {
    closed = true;
    restoreOnMessage();
    refreshContext.disable();
    finish("closed");
  });
}

/** What one transport of a server did, as `watchTransport()` reports it. */
export type McpTransportEvent =
  | { type: "ready" }
  /**
   * It closed before the server was ready: the connection failed, or the server
   * asked for a sign-in. `restarts`: the server rejected `initialize`, and the
   * SDK starts it once more with MCP 2026-07-28 (see `watchTransport()`).
   */
  | { type: "failed"; authRequired: boolean; error?: unknown; stderr?: string; restarts?: boolean }
  /**
   * It closed after it was ready: `dropped` when it closed by itself (a stdio
   * server that exited), not when the client closed it (a session ending, a
   * reconnect, a sign-in asked for by a later request, which `authRequired` says).
   */
  | { type: "closed"; dropped: boolean; authRequired: boolean; stderr?: string };

function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

/**
 * Whether a request failed because the server wants an OAuth sign-in, as the
 * SDK's `McpServerConnection.needsSignIn()` decides: the auth provider gave
 * up (`McpOAuthAuthorizationRequiredError`), or an OAuth server still answered
 * 401 (`McpAuthRequiredError`). A server with an `Authorization` header gets
 * no auth provider, and its 401 is a failure. Told by name: neither class is
 * among the SDK modules Pi Web loads, and a second module copy would defeat
 * `instanceof` anyway.
 */
function asksForSignIn(error: unknown, usesOAuth: boolean): boolean {
  const name = errorName(error);
  return name === "McpOAuthAuthorizationRequiredError" || (usesOAuth && name === "McpAuthRequiredError");
}

/**
 * Follow one transport for its whole life: ready or failed, as
 * `watchConnection()` decides, then whether it closes afterwards. Like that,
 * it adds listeners and own `start`, `send` and `close` properties on the
 * instance, never a wrapper object. What it notes along the way:
 * - the first error `start` or a request's `send` rejected with (a spawn
 *   failure, an HTTP error), or the server's error answer to `initialize` or
 *   to `server/discover` (MCP 2026-07-28, which has no `initialize`); SDK
 *   background refresh failures and requests on a closed transport are skipped;
 * - whether one of those asked for a sign-in;
 * - whether anything called `close()`: a transport closing on its own is a
 *   drop, one the client closed is not news;
 * - a stdio server's stderr, read when it closes.
 *
 * `mayRestart` is set for a stdio server without `protocol`. The SDK (pi 1.8)
 * asks a server that rejects `initialize` (including an invalid result) for
 * `server/discover`, and starts it once more with 2026-07-28 when that failure
 * is restartable and did not time out. Some servers exit after rejecting
 * `initialize`. Such a failure `restarts`: the next transport speaks for the
 * server. A matching cancellation means discovery was given up on; an
 * unanswered discovery closed by the client is otherwise a restart only
 * when its send failed with a connection-lost error the SDK recognizes.
 */
export function watchTransport(
  transport: ObservedTransport,
  usesOAuth: boolean,
  report: (event: McpTransportEvent) => void,
  mayRestart = false,
  ConnectionClosedError?: PiSdkInternals["McpConnectionClosedError"],
): void {
  let ready = false;
  let authRequired = false;
  let failure: unknown;
  let initializeFailure: unknown;
  let closeCalled = false;
  let initializeId: unknown;
  let initializeSignal: AbortSignal | undefined;
  let initializeAnswered = false;
  let initializeRejected = false;
  let statelessRejection = false;
  let discoverId: unknown;
  let discoverSignal: AbortSignal | undefined;
  /** Undefined until `server/discover` is answered, then whether the answer was a result. */
  let discovered: boolean | undefined;
  let discoverLost = false;
  let discoverCancelled = false;
  const refreshContext = new AsyncLocalStorage<boolean>();
  const onMessage = transport.onMessage;
  const restarts = () => mayRestart && initializeRejected && discovered !== true && !discoverCancelled
    && !(closeCalled && discoverId !== undefined && discovered === undefined && !discoverLost);
  const note = (error: unknown, initialize = false) => {
    if (asksForSignIn(error, usesOAuth)) authRequired = true;
    else if (errorName(error) !== "McpConnectionClosedError") {
      if (initialize && initializeFailure === undefined) initializeFailure = error;
      else if (!initialize && failure === undefined) failure = error;
    }
  };
  const stderr = () => {
    const text = typeof transport.stderr === "string" ? transport.stderr.trim() : "";
    return text ? { stderr: text } : {};
  };
  watchConnection(transport, (outcome) => {
    if (outcome === "ready") {
      ready = true;
      report({ type: "ready" });
    } else {
      const reportedFailure = initializeFailure ?? failure;
      report({
        type: "failed",
        authRequired,
        ...(reportedFailure === undefined ? {} : { error: reportedFailure }),
        ...stderr(),
        ...(restarts() ? { restarts: true } : {}),
      });
    }
  }, note, refreshContext);
  if (typeof transport.start === "function") {
    const start = transport.start;
    transport.start = () => start.call(transport).catch((error: unknown) => {
      note(error);
      throw error;
    });
  }
  // watchConnection's own `send`, which this one calls in turn.
  const send = transport.send;
  transport.send = (message: unknown, ...args: unknown[]) => {
    const background = refreshContext.getStore() === true;
    const discovery = isRecord(message) && message.id !== undefined && message.method === "server/discover";
    if (isRecord(message) && message.id !== undefined) {
      if (message.method === "initialize") {
        initializeId = message.id;
        initializeSignal = sendSignal(args[0]);
      } else if (discovery && discoverId === undefined) {
        discoverId = message.id;
        discoverSignal = sendSignal(args[0]);
      }
    } else if (isRecord(message) && message.method === "notifications/cancelled" && discoverId !== undefined
      && isRecord(message.params) && message.params.requestId === discoverId) {
      discoverCancelled = true;
    }
    return send.call(transport, message, ...args).catch((error: unknown) => {
      if (discovery && isRecord(message) && message.id === discoverId && error instanceof Error
        && (("code" in error && error.code === "EPIPE") || (ConnectionClosedError !== undefined && error instanceof ConnectionClosedError))) {
        discoverLost = true;
      }
      if (!background) {
        if (isRecord(message) && message.method === "initialize") {
          if (!initializeAnswered && !initializeSignal?.aborted) note(error, true);
        } else note(error);
      }
      throw error;
    });
  };
  if (typeof transport.close === "function") {
    const close = transport.close;
    transport.close = () => {
      closeCalled = true;
      return close.call(transport);
    };
  }
  onMessage.call(transport, (message) => {
    if (!isRecord(message)) return;
    const id = responseId(message);
    if (id === undefined) return;
    if (id === initializeId && !initializeAnswered && !initializeSignal?.aborted) {
      initializeAnswered = true;
      if (isRecord(message.error)) {
        initializeRejected = true;
        const code = message.error.code;
        statelessRejection = typeof code === "number" && [-32020, -32021, -32022].includes(code);
        initializeFailure = message.error.message;
      } else if (!isInitializeResult(message.result)) {
        initializeRejected = true;
        initializeFailure = "Invalid MCP initialize result";
      } else if (message.result.protocolVersion === STATELESS_PROTOCOL_VERSION) {
        initializeRejected = true;
        statelessRejection = true;
      }
    } else if (id === discoverId && discovered === undefined && !discoverCancelled && !discoverSignal?.aborted) {
      if (isRecord(message.error)) {
        discovered = false;
        note(message.error.message);
      } else if (!isDiscoverResult(message.result)) {
        discovered = false;
        note("Invalid MCP server/discover result");
      } else if (message.result.supportedVersions.includes(STATELESS_PROTOCOL_VERSION)) {
        discovered = true;
        initializeFailure = undefined;
      } else {
        // The SDK wraps this plain Error only for an unknown initialize rejection.
        discovered = statelessRejection;
      }
    }
  });
  // After watchConnection's listener, which reports a close before ready itself.
  transport.onClose(() => {
    if (ready) report({ type: "closed", dropped: !closeCalled, authRequired, ...stderr() });
  });
}

// ---------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------

export type McpHostServerState =
  | "connecting"
  | "ready"
  | "failed"
  /** The server asked for an OAuth sign-in. */
  | "needs-auth"
  /** It was ready, then its transport closed by itself; the extension reconnects at the next call. */
  | "disconnected"
  /** Another extension registered the name first (`conflict` names it), or the extension refused the config. */
  | "not-registered"
  /** The project's `.pi/mcp.json` declares it, but the project is not trusted, so it is not read. */
  | "not-trusted";

export interface McpHostServerStatus {
  name: string;
  scope: McpScope;
  state: McpHostServerState;
  error?: string;
  /** A stdio server's stderr tail, masked, when it failed or dropped. */
  stderr?: string;
  /** `not-registered`: the extension that registered a server of this name first. */
  conflict?: string;
}

/** Which entry a status is about (`lib/mcp-status.ts`), with the `mcpConfigKey()` of the entry as its file holds it. */
type StatusTarget = McpStatusEntry & { configKey: string };

/** What a session reports to the status store, before the session, folder and time are added. */
type SessionReport = Pick<McpSessionStatus, "state" | "error" | "stderr" | "conflict">;

type AttemptState = "connecting" | "ready" | "failed" | "needs-auth" | "disconnected";

const SESSION_STATES: Record<AttemptState, McpSessionState> = {
  connecting: "connecting",
  ready: "connected",
  failed: "failed",
  "needs-auth": "needs-auth",
  disconnected: "disconnected",
};

/** For a transport that closed before the server was ready, when nothing said why. */
const NOT_READY_MESSAGE = "The connection closed before the server was ready";

/** One registration of a server, and every transport the extension opens for it until the host lets it go. */
class ConnectAttempt {
  /** Set once the extension created the server's transport, or the attempt ended. */
  started = false;
  /** Set at its first outcome other than connecting, which is what a prompt waits for. */
  settled = false;
  /** A prompt already waited for this attempt until the deadline; later prompts do not. */
  waited = false;
  /**
   * Some of the server's tools are declared to the model (`direct` exposure, of
   * the server or a `toolExposure` entry), so a prompt waits for it. The SDK's
   * extension decides the same way (`hasDirectTools()`): other tools are not in
   * the request, and scripts and `tool_search` wait for their servers.
   */
  readonly declaresTools: boolean;
  /** Deferred tools loaded through tool_search before an idle release. */
  restoreTools: Set<string> | undefined;
  /** Set by a successful MCP test for a previously failed unchanged entry. */
  retry = false;
  readonly hasDynamicSummary: boolean;
  /**
   * The host let it go (unregistered it, or the session ended): whatever its
   * transports do afterwards is the extension closing them, not news.
   */
  released = false;
  state: AttemptState = "connecting";
  error: string | undefined;
  stderr: string | undefined;
  /** The transport the extension opened last; an older one that closes late no longer says how the server is. */
  current: object | undefined;
  /** What this attempt last wrote to the status store. */
  recorded: McpSessionStatus | undefined;
  /**
   * The failure of a transport whose server rejected `initialize`, while the
   * SDK starts the server once more (`watchTransport()`): what the attempt
   * reads if that fails too, as the SDK reports it.
   */
  rejection: { error: string; stderr?: string } | undefined;
  private readonly startedListeners = new Set<() => void>();
  private readonly settledListeners = new Set<() => void>();

  constructor(readonly configKey: string, readonly scope: McpScope, readonly target: StatusTarget, config: McpServerConfig) {
    this.declaresTools = (config.exposure ?? "codemode") === "direct"
      || Object.values(config.toolExposure ?? {}).includes("direct");
    this.hasDynamicSummary = !config.description?.trim();
  }

  markStarted(): void {
    if (this.started) return;
    this.started = true;
    for (const listener of this.startedListeners) listener();
    this.startedListeners.clear();
  }

  update(state: AttemptState, details: { error?: string; stderr?: string } = {}): void {
    this.state = state;
    this.error = details.error;
    this.stderr = details.stderr;
    if (state === "connecting" || this.settled) return;
    this.settled = true;
    this.markStarted();
    for (const listener of this.settledListeners) listener();
    this.settledListeners.clear();
  }

  whenStarted(): Promise<void> {
    return this.started ? Promise.resolve() : new Promise((resolve) => this.startedListeners.add(resolve));
  }

  whenSettled(): Promise<void> {
    return this.settled ? Promise.resolve() : new Promise((resolve) => this.settledListeners.add(resolve));
  }
}

/** Something that keeps a server from being registered, as `serverStates()` lists it and the status store gets it. */
interface HostProblem {
  status: McpHostServerStatus;
  target: StatusTarget;
  report: SessionReport;
}

/** `pi.registerMcpServer()`'s words when another extension holds the name (SDK `loader.js`). */
const ALREADY_REGISTERED = /is already registered by extension "(.+)"$/;

function sessionIdOf(ctx: ExtensionContext): string {
  try {
    return ctx.sessionManager?.getSessionId() ?? "";
  } catch {
    return "";
  }
}

function delay(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

/** A server the host wants registered: its config as registered, and the entry its status is about. */
interface DesiredServer {
  config: McpServerConfig;
  scope: McpScope;
  target: StatusTarget;
}

/** One load of the host extension; a reload binds a new one. */
class HostInstance {
  private ctx: ExtensionContext | undefined;
  private sessionIdentity: { id: string; cwd: string } | undefined;
  private active = false;
  /** Disposed: its session is closing, or a reload replaced it. Nothing it hears afterwards is recorded. */
  private disposed = false;
  private readonly attempts = new Map<string, ConnectAttempt>();
  /** Connections opened for servers registered by package extensions. Pi owns their registration, so the host only watches them. */
  private readonly extensionAttempts = new Map<string, ConnectAttempt>();
  /**
   * Registrations unregistered before the extension opened their connection
   * (`unregister()` gave up waiting), by `name\0configKey`, counted. The
   * extension assigns a connection only after loading the MCP runtime, and
   * its unregister closes only one already assigned, so a connection it
   * assigns later is never closed. It still asks this host's factory for a
   * transport, which is refused, so nothing is started.
   */
  private readonly abandoned = new Map<string, number>();
  /** Keyed by scope and name: an untrusted project entry may share its name with a global one. */
  private problems = new Map<string, HostProblem>();
  /** What each problem last wrote to the status store, by status key, so a sync repeats a report only once it was replaced. */
  private readonly problemReports = new Map<string, { signature: string; target: StatusTarget; status: McpSessionStatus }>();
  /** The record saying this session's `/mcp` is another extension's, while it is. */
  private inactiveReport: { sessionId: string; info: McpHostInactiveInfo } | undefined;
  private queue: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | undefined;
  /** Deferred tools loaded from released servers, keyed by unchanged config. */
  private readonly loadedTools = new Map<string, { configKey: string; tools: Set<string> }>();
  /** Between agent_start and agent_end; the idle timer never runs meanwhile. */
  private runActive = false;
  /** Prompts waiting in prepareForPrompt(); nor does it run while one waits. */
  private preparing = 0;
  /** Ends the global test-connected subscription held by this open session. */
  private stopListeningTestConnected: (() => void) | undefined;

  constructor(private readonly pi: ExtensionAPI, private readonly options: Required<McpHostOptions>) {
    pi.on("session_start", (_event, ctx) => {
      if (this.disposed) return;
      this.ctx = ctx;
      this.sessionIdentity = { id: sessionIdOf(ctx), cwd: ctx.cwd };
      // Subscribe only once a real session exists; an extension load that never reaches
      // session_start has no wrapper lifecycle with which to unsubscribe.
      this.stopListeningTestConnected ??= onMcpTestConnected((entry, configKey) => this.testConnected(entry, configKey));
      // The built-in MCP extension may be switched off (-builtin:mcp) or replaced by one that
      // registers /mcp (several are named mcp:1, mcp:2, …); such an extension would connect
      // these servers its own way, so the host hands it nothing.
      const commands = pi.getCommands().filter(isMcpExtensionCommand);
      // A third-party owner takes precedence even if a host exposes both
      // command entries while resources are being replaced. Never register
      // another connection beside that owner's MCP implementation.
      const externalOwner = commands.find((command) => !isBuiltinMcpCommand(command));
      this.active = !hasExternalMcpOwner(commands) && commands.some(isBuiltinMcpCommand);
      // `-builtin:mcp` leaves no /mcp at all, which Settings reads from the files; a prompt
      // template named mcp is no owner. Another extension's /mcp only a session can see, by
      // loading the extensions.
      this.reportActivity(ctx, externalOwner
        ? externalOwner.sourceInfo?.path ?? `extension:${externalOwner.name}`
        : undefined);
      this.forgetLoadedTools();
      this.syncExtensionRegistry(ctx);
    });
    pi.on("before_agent_start", () => {
      this.clearIdle();
      // Prompts that do not come through the wrapper, such as an extension's, still connect.
      void this.sync();
    });
    pi.on("agent_start", () => {
      this.runActive = true;
      this.clearIdle();
    });
    pi.on("agent_end", () => {
      this.runActive = false;
      this.armIdle();
    });
    pi.on("session_tree", () => this.forgetLoadedTools());
    pi.on("session_shutdown", () => {
      // The wrapper disposes the host when it starts closing (`McpHost.dispose()`), before any
      // extension hears session_shutdown, so this is a repeat: handlers run one after another,
      // this one after the MCP extension's and every other extension's, and a close of theirs
      // that never returns (a stdio grandchild holding stdout, a refresh in flight) would
      // otherwise leave this session's records describing connections nobody holds.
      this.dispose();
    });
  }

  /**
   * Called by the transport factory for every connection the extension opens,
   * the first and every one after: a reconnect after a drop or a sign-in, an
   * HTTP retry. Each belongs to the registration it was opened for, until the
   * host lets that go.
   */
  attemptFor(entry: McpServerEntry): ConnectAttempt | undefined {
    const attempt = this.attempts.get(entry.name);
    if (attempt && !attempt.released && attempt.configKey === canonicalJson(entry.config)) return attempt;
    // The host's own registrations are tracked in `attempts`; one missing there was withdrawn and must stay refused.
    if (entry.scope !== "extension" || entry.source === MCP_HOST_EXTENSION_SOURCE || !this.ctx) return undefined;

    const previous = this.extensionAttempts.get(entry.name);
    if (
      previous
      && !previous.released
      && previous.configKey === canonicalJson(entry.config)
      && previous.target.sourcePath === entry.source
    ) return previous;
    if (previous) {
      this.extensionAttempts.delete(entry.name);
      this.letGo(previous);
    }
    const target: StatusTarget = {
      scope: "extension",
      sourcePath: entry.source,
      name: entry.name,
      configKey: this.entryConfigKey(entry.name, entry.config),
    };
    const next = new ConnectAttempt(canonicalJson(entry.config), "extension", target, entry.config);
    this.extensionAttempts.set(entry.name, next);
    return next;
  }

  /**
   * Whether a transport is asked for a registration this host unregistered
   * before the extension opened its connection, and no registration of it
   * now claims it: that connection is out of the extension's reach, so its
   * transport is refused. Counted: each abandoned registration refuses one.
   */
  refuseAbandoned(entry: McpServerEntry): boolean {
    const key = `${entry.name}\0${canonicalJson(entry.config)}`;
    const count = this.abandoned.get(key);
    if (!count) return false;
    if (count > 1) this.abandoned.set(key, count - 1);
    else this.abandoned.delete(key);
    console.warn(`[pi-web] MCP server "${entry.name}" was unregistered before its connection opened; its transport is refused`);
    return true;
  }

  /** The factory could not build a transport (a PI_WEB_PASSWORD reference, a failing `!command`). */
  transportFailed(attempt: ConnectAttempt, entry: McpServerEntry, error: unknown): void {
    attempt.current = undefined;
    const redact = createTestRedactor(entry.config, [], { isCommandConfigValue: this.isCommandValue });
    this.update(attempt, "failed", { error: maskStatusError(errorMessage(error), redact) });
  }

  /** Follow a transport the extension opened for `attempt`; the latest one speaks for the server. */
  watch(attempt: ConnectAttempt, entry: McpServerEntry, transport: McpTransport, usesOAuth: boolean): void {
    attempt.markStarted();
    attempt.current = transport;
    this.update(attempt, "connecting");
    let redactor: ((text: string) => string) | undefined;
    const redact = (text: string) => {
      redactor ??= createTestRedactor(entry.config, [transport], { isCommandConfigValue: this.isCommandValue });
      return redactor(text);
    };
    const stderr = (text: string | undefined) => (text === undefined ? {} : { stderr: maskStatusStderr(text, redact) });
    const mayRestart = !("url" in entry.config) && entry.config.protocol === undefined;
    // SAFETY: createDefaultTransport returns the same transport object observed by watchTransport; the local type only omits its private SDK fields.
    watchTransport(transport as unknown as ObservedTransport, usesOAuth, (event) => {
      // An attempt the host let go still settles, for a prompt still waiting on it; `update()` records nothing for it.
      if (attempt.current !== transport) return;
      if (event.type === "ready") {
        attempt.rejection = undefined;
        // Before the update, which lets a waiting prompt go on.
        if (!attempt.released) this.restoreLoadedTools(entry.name, attempt);
        this.update(attempt, "ready");
      } else if (event.type === "failed") {
        const error = event.error === undefined ? NOT_READY_MESSAGE : errorMessage(event.error);
        const failure = { error: maskStatusError(error, redact), ...stderr(event.stderr) };
        if (event.restarts && !event.authRequired && !attempt.released) {
          // Still connecting: the SDK starts the server once more, and reports this rejection if that fails too.
          attempt.rejection = failure;
          return;
        }
        const rejection = attempt.rejection;
        attempt.rejection = undefined;
        if (event.authRequired) this.update(attempt, "needs-auth");
        else this.update(attempt, "failed", rejection ? { ...rejection, ...(failure.stderr ? { stderr: failure.stderr } : {}) } : failure);
      } else if (event.authRequired) {
        // A later request asked for a sign-in, and the SDK dropped the client to wait for one.
        this.update(attempt, "needs-auth");
      } else if (event.dropped) {
        this.update(attempt, "disconnected", stderr(event.stderr));
      }
      // Closed by the client otherwise: a reconnect opens the next transport, and a session that ends lets go first.
    }, mayRestart, this.options.internals.McpConnectionClosedError);
  }

  sync(): Promise<void> {
    const synced = this.enqueue(async () => {
      if (!this.active || !this.ctx) return;
      this.syncExtensionRegistry(this.ctx);
      const desired = this.desiredServers(this.ctx);
      for (const [name, saved] of [...this.loadedTools]) {
        const wanted = desired.get(name);
        if (!wanted || canonicalJson(wanted.config) !== saved.configKey) this.loadedTools.delete(name);
      }
      for (const [name, attempt] of [...this.attempts]) {
        const wanted = desired.get(name);
        const unchanged = wanted !== undefined && canonicalJson(wanted.config) === attempt.configKey;
        if (unchanged && !attempt.retry) continue;
        await this.unregister(name, { keepLoadedTools: unchanged && attempt.retry && attempt.state === "failed" });
      }
      for (const [name, wanted] of desired) {
        if (!this.attempts.has(name)) this.register(name, wanted);
      }
      this.reportProblems();
    });
    // A prompt can register servers and then start no run: Stop during the wait, a
    // slash command, a preflight that rejects it. None reaches agent_end, so the idle
    // timer starts once the servers are registered, also when the sync finishes after
    // the prompt gave up on it. A run that does start stops the timer at agent_start.
    void synced.then(() => this.armIdle());
    return synced;
  }

  async prepareForPrompt(signal: AbortSignal, wait: boolean, summaryNamespaces?: ReadonlySet<string>, requiredNamespaces?: ReadonlySet<string>): Promise<void> {
    this.clearIdle();
    // The wrapper prepares only prompts sent while no run is going, so none is running
    // now; this also recovers from a run whose agent_end never arrived.
    this.runActive = false;
    this.preparing += 1;
    try {
      await this.waitForServers(signal, wait, summaryNamespaces, requiredNamespaces);
    } finally {
      this.preparing -= 1;
      // Started now in case the prompt starts no run; agent_start stops it if one does.
      this.armIdle();
    }
  }

  private async waitForServers(signal: AbortSignal, wait: boolean, summaryNamespaces?: ReadonlySet<string>, requiredNamespaces?: ReadonlySet<string>): Promise<void> {
    const stopped = aborted(signal);
    await Promise.race([this.sync(), stopped]);
    if (signal.aborted || !wait) return;
    const namespace = (name: string) => `mcp__${name.replace(/-/g, "_")}`;
    const needsSummary = (name: string) => summaryNamespaces?.has("*") || summaryNamespaces?.has(namespace(name));
    const required = (name: string) => requiredNamespaces?.has(namespace(name));
    if (summaryNamespaces?.size || requiredNamespaces?.size) {
      for (const entry of this.extensionEntries()) {
        if (required(entry.name) || (!entry.config.description?.trim() && needsSummary(entry.name))) this.attemptFor(entry);
      }
    }
    const connecting = [...this.attempts.values(), ...this.extensionAttempts.values()]
      .filter((attempt) => (attempt.declaresTools || attempt.restoreTools !== undefined || required(attempt.target.name)
        || needsSummary(attempt.target.name)) && !attempt.settled && !attempt.waited);
    if (connecting.length === 0) return;
    const deadline = delay(this.options.promptWaitMs);
    const timedOut = await Promise.race([
      Promise.all(connecting.map((attempt) => attempt.whenSettled())).then(() => false),
      deadline.promise.then(() => true),
      stopped.then(() => false),
    ]);
    deadline.cancel();
    // A server that outlasted one full wait is not waited for again; its tools arrive when it connects.
    if (timedOut) for (const attempt of connecting) attempt.waited = true;
  }

  /** Mark a failed unchanged registration for the next safe sync after a successful test. */
  private testConnected(entry: McpStatusEntry, configKey: string): void {
    if (this.disposed || !this.active) return;
    const attempt = this.attempts.get(entry.name);
    if (!attempt || attempt.released || attempt.state !== "failed") return;
    if (mcpStatusKey(entry) !== mcpStatusKey(attempt.target) || configKey !== attempt.target.configKey) return;
    attempt.retry = true;
    if (!this.runActive && this.preparing === 0) void this.sync();
  }

  serverStates(): McpHostServerStatus[] {
    const states: McpHostServerStatus[] = [...this.problems.values()].map((problem) => problem.status);
    for (const attempts of [this.attempts, this.extensionAttempts]) {
      for (const [name, attempt] of attempts) {
        states.push({
          name,
          scope: attempt.scope,
          state: attempt.state,
          ...(attempt.error ? { error: attempt.error } : {}),
          ...(attempt.stderr ? { stderr: attempt.stderr } : {}),
        });
      }
    }
    return states.sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));
  }

  /** Unregister file-backed servers and release observation of extension servers. */
  release(): Promise<void> {
    return this.enqueue(async () => {
      for (const name of [...this.attempts.keys()]) await this.unregister(name, { keepLoadedTools: true });
      for (const [name, attempt] of this.extensionAttempts) {
        this.extensionAttempts.delete(name);
        this.letGo(attempt);
      }
    });
  }

  /**
   * Lets go of everything this host reported: its attempts, its problem
   * records and its host-inactive record. Safe to repeat, and in any order
   * with the MCP extension closing the connections: a released attempt
   * records nothing its transports do afterwards.
   */
  dispose(): void {
    this.disposed = true;
    this.active = false;
    this.stopListeningTestConnected?.();
    this.stopListeningTestConnected = undefined;
    this.clearIdle();
    this.forgetLoadedTools();
    this.letGoOfAll();
    this.reportActivity(undefined, undefined);
  }

  private readonly isCommandValue = (value: string): boolean =>
    // The SDK's rule (`isCommandConfigValue()`), for hosts given no value parser, such as tests'.
    this.options.internals.isCommandConfigValue?.(value) ?? value.startsWith("!");

  /**
   * The status key of an entry `loadMcpConfig()` did not hand over (an
   * untrusted project's): the validator's copy when it accepts the entry, as
   * Settings keys it (`readMcpServerConfigs()`), else the entry as written.
   */
  private entryConfigKey(name: string, value: unknown): string {
    return mcpEntryConfigKey(value, this.options.internals.validateMcpServerConfig?.(name, value));
  }

  /** Writes what this session sees of `target` to the status store, and returns the record. */
  private write(target: StatusTarget, report: SessionReport): McpSessionStatus | undefined {
    const ctx = this.ctx;
    if (!ctx) return undefined;
    const status: McpSessionStatus = {
      origin: "session",
      state: report.state,
      sessionId: sessionIdOf(ctx),
      cwd: ctx.cwd,
      updatedAt: Date.now(),
      ...(report.error ? { error: report.error } : {}),
      ...(report.stderr ? { stderr: report.stderr } : {}),
      ...(report.conflict ? { conflict: report.conflict } : {}),
    };
    recordMcpStatus(target, target.configKey, status);
    return status;
  }

  /** A change of `attempt`'s state, recorded unless the host let it go. */
  private update(attempt: ConnectAttempt, state: AttemptState, details: { error?: string; stderr?: string } = {}): void {
    attempt.update(state, details);
    if (attempt.released) return;
    attempt.recorded = this.write(attempt.target, { state: SESSION_STATES[state], ...details });
  }

  /**
   * The host no longer follows `attempt`, and the extension is about to close
   * its connection. Its last state stays recorded as the last thing this
   * session saw, unless someone wrote another since, with two exceptions that
   * would describe a connection nobody holds: "connecting", which nothing would
   * ever finish, goes, and "connected" is marked closed (`closedAt`), so a
   * session that idled out or ended does not read as connected for as long as
   * the server process runs. A failure, a sign-in asked for, or a drop is
   * still true of the server afterwards and stays as it is.
   */
  private letGo(attempt: ConnectAttempt): void {
    attempt.released = true;
    const { target, recorded } = attempt;
    if (!recorded) return;
    if (attempt.state === "connecting") forgetMcpStatus(target, target.configKey, recorded);
    else if (attempt.state === "ready") replaceMcpStatus(target, target.configKey, recorded, { ...recorded, closedAt: Date.now() });
  }

  /**
   * For a host that stops: its session ended, or a reload replaces it. Besides
   * its attempts, the problems it reported go: unlike what a connection did,
   * they are found again at every sync, and a host that no longer syncs no
   * longer sees them (another extension holding the name is that session's).
   */
  private letGoOfAll(): void {
    for (const attempt of this.attempts.values()) this.letGo(attempt);
    for (const attempt of this.extensionAttempts.values()) this.letGo(attempt);
    if (this.sessionIdentity) forgetMcpExtensionServers(this.sessionIdentity.id, this.sessionIdentity.cwd);
    for (const { target, status } of this.problemReports.values()) forgetMcpStatus(target, target.configKey, status);
    this.problemReports.clear();
  }

  /**
   * Records the problems of the last sync. Each sync finds them again (a
   * registration is retried, trust is read again), so one is written only when
   * it changed, or when its record was replaced since (by a test, or another
   * session), which makes it the latest report again.
   */
  private reportProblems(): void {
    const reported = new Set<string>();
    for (const { target, report } of this.problems.values()) {
      const key = mcpStatusKey(target);
      reported.add(key);
      const signature = [target.configKey, report.state, report.conflict ?? "", report.error ?? ""].join("\0");
      const previous = this.problemReports.get(key);
      if (previous?.signature === signature && isCurrentMcpStatus(target, target.configKey, previous.status)) continue;
      const status = this.write(target, report);
      if (status) this.problemReports.set(key, { signature, target, status });
    }
    for (const key of [...this.problemReports.keys()]) if (!reported.has(key)) this.problemReports.delete(key);
  }

  /** Records (`owner`) or forgets that this session's `/mcp` is another extension's. */
  private reportActivity(ctx: ExtensionContext | undefined, owner: string | undefined): void {
    if (this.inactiveReport) forgetMcpHostInactive(this.inactiveReport.sessionId, this.inactiveReport.info);
    this.inactiveReport = undefined;
    if (!ctx) return;
    const sessionId = sessionIdOf(ctx);
    if (!owner) {
      // A host of this session before a reload may have recorded one.
      forgetMcpHostInactive(sessionId);
      return;
    }
    const info: McpHostInactiveInfo = { owner, cwd: ctx.cwd, updatedAt: Date.now() };
    recordMcpHostInactive(sessionId, info);
    this.inactiveReport = { sessionId, info };
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const run = this.queue.then(operation);
    this.queue = run.catch((error: unknown) => {
      console.error("[pi-web] MCP host operation failed:", errorMessage(error));
    });
    return this.queue;
  }

  private extensionEntries(): McpServerEntry[] {
    const hostEntries = new Set(
      [...this.attempts.values()].map((attempt) => `${attempt.target.name}\0${attempt.configKey}`),
    );
    try {
      return (this.pi.getMcpServers?.() ?? []).flatMap((entry) => {
        if (hostEntries.has(`${entry.name}\0${canonicalJson(entry.config)}`)) return [];
        const extensionPath = entry.extensionPath;
        return typeof extensionPath === "string"
          ? [{ name: entry.name, config: entry.config, source: extensionPath, scope: "extension" as const }]
          : [];
      });
    } catch {
      return [];
    }
  }

  private syncExtensionRegistry(ctx: ExtensionContext): void {
    const entries = this.extensionEntries();
    const current = new Map(entries.map((entry) => [entry.name, entry]));
    for (const [name, attempt] of this.extensionAttempts) {
      const entry = current.get(name);
      if (entry && attempt.configKey === canonicalJson(entry.config) && attempt.target.sourcePath === entry.source) continue;
      this.extensionAttempts.delete(name);
      this.letGo(attempt);
    }
    recordMcpExtensionServers(sessionIdOf(ctx), ctx.cwd, entries);
  }

  private desiredServers(ctx: ExtensionContext): Map<string, DesiredServer> {
    this.problems = new Map();
    const desired = new Map<string, DesiredServer>();
    // Project entries follow the project's trust, as in the pi CLI: the SDK reads
    // `.pi/mcp.json` only once the project is trusted (ADR 0006). Trust is read
    // fresh here, never from ctx.isProjectTrusted(): that is the wrapper's
    // SettingsManager flag, fixed when the wrapper was built (true for a folder that
    // needed no trust then) and refreshed only on reload, so a `.pi/mcp.json` that
    // appeared since would connect on the next prompt with no trust decision. The
    // default read also answers false for a folder that needs no trust: the SDK
    // reads the file again itself, and a file landing between the two reads would
    // otherwise be read without a decision.
    const projectReadable = this.options.mayReadProjectConfig(ctx.cwd);
    let loaded: ReturnType<McpHostOptions["internals"]["loadMcpConfig"]> | undefined;
    try {
      loaded = this.options.internals.loadMcpConfig({
        agentDir: this.options.agentDir,
        cwd: ctx.cwd,
        projectTrusted: projectReadable,
      });
    } catch (error) {
      logConfigErrorOnce(`cannot read mcp.json: ${errorMessage(error)}`);
    }
    // The path the SDK reads the project's entries from, which Settings lists them under.
    const projectPath = join(ctx.cwd, CONFIG_DIR_NAME, "mcp.json");
    // After the SDK's read, so a file that landed since the trust read is reported too.
    if (!projectReadable) {
      const entries = untrustedProjectServerEntries(ctx.cwd);
      for (const [name, value] of entries.slice(0, MCP_UNTRUSTED_REPORT_MAX)) {
        // One entry the host cannot key (`mcpConfigKey()` is total, so this is a guard) never drops the others.
        try {
          this.problems.set(`project\0${name}`, {
            status: { name, scope: "project", state: "not-trusted" },
            target: { scope: "project", sourcePath: projectPath, name, configKey: this.entryConfigKey(name, value) },
            report: { state: "not-trusted" },
          });
        } catch (error) {
          logConfigErrorOnce(`${projectPath}: server "${name}" is not reported: ${errorMessage(error)}`);
        }
      }
      if (entries.length > MCP_UNTRUSTED_REPORT_MAX) {
        logConfigErrorOnce(`${projectPath}: ${entries.length - MCP_UNTRUSTED_REPORT_MAX} more servers of this untrusted project are not reported`);
      }
    }
    if (!loaded) return desired;
    // Each names its file: an unparsable file, or an entry the SDK refused and skipped. A parse
    // error quotes the file around the bad token, often part of a secret, so it is reworded.
    // At most a few per sync: errors past what the dedupe set holds would each be logged again
    // at every sync, so the rest are one line with their count.
    const loadedPaths = [join(this.options.agentDir, "mcp.json"), projectPath];
    for (const error of loaded.errors.slice(0, CONFIG_ERRORS_LOGGED_PER_SYNC)) logConfigErrorOnce(scrubMcpLoadError(error, loadedPaths));
    if (loaded.errors.length > CONFIG_ERRORS_LOGGED_PER_SYNC) {
      logConfigErrorOnce(`${loaded.errors.length - CONFIG_ERRORS_LOGGED_PER_SYNC} more errors in mcp.json are not logged`);
    }
    for (const entry of loaded.servers) {
      if (entry.config.enabled === false) continue;
      const scope = entry.scope === "project" ? "project" : "global";
      // Each entry is keyed in its own try: one the host cannot key never stops the others,
      // global servers included, from connecting.
      try {
        desired.set(entry.name, {
          config: withReachableExposure(entry.config, this.options.codemodeAvailable()),
          scope,
          // The validator's copy of the entry (aliases resolved), which Settings keys it by too.
          target: { scope, sourcePath: entry.source, name: entry.name, configKey: mcpConfigKey(entry.config) },
        });
      } catch (error) {
        logConfigErrorOnce(`${entry.source}: server "${entry.name}" is not connected: ${errorMessage(error)}`);
      }
    }
    return desired;
  }

  private register(name: string, wanted: DesiredServer): void {
    const { config, scope, target } = wanted;
    const attempt = new ConnectAttempt(canonicalJson(config), scope, target, config);
    this.attempts.set(name, attempt);
    const saved = this.loadedTools.get(name);
    this.loadedTools.delete(name);
    if (saved?.configKey === attempt.configKey) attempt.restoreTools = saved.tools;
    try {
      this.pi.registerMcpServer(name, config);
    } catch (error) {
      this.attempts.delete(name);
      const message = errorMessage(error);
      const owner = this.registeredOwner(name) ?? ALREADY_REGISTERED.exec(message)?.[1];
      const redact = createTestRedactor(config, [], { isCommandConfigValue: this.isCommandValue });
      this.problems.set(`${scope}\0${name}`, {
        status: { name, scope, state: "not-registered", error: message, ...(owner ? { conflict: owner } : {}) },
        target,
        report: owner ? { state: "conflict", conflict: owner } : { state: "failed", error: maskStatusError(message, redact) },
      });
    }
  }

  /** The extension a server of this name is registered by, read from the registry rather than from words. */
  private registeredOwner(name: string): string | undefined {
    try {
      return this.pi.getMcpServers?.().find((server) => server.name === name)?.extensionPath;
    } catch {
      return undefined;
    }
  }

  /** Return deferred tools loaded from a server while its registration is active. */
  private loadedToolsOf(server: string, among?: Set<string>): string[] {
    const active = new Set(this.pi.getActiveTools());
    return this.pi.getAllTools()
      .filter((tool) => tool.exposure === "deferred" && (among ? among.has(tool.name) : active.has(tool.name))
        && tool.namespace?.aliases?.includes(server) === true)
      .map((tool) => tool.name);
  }

  private forgetLoadedTools(): void {
    this.loadedTools.clear();
    for (const attempt of this.attempts.values()) attempt.restoreTools = undefined;
  }

  private restoreLoadedTools(server: string, attempt: ConnectAttempt): void {
    const wanted = attempt.restoreTools;
    attempt.restoreTools = undefined;
    if (!wanted || this.disposed) return;
    try {
      const active = this.pi.getActiveTools();
      const missing = this.loadedToolsOf(server, wanted).filter((tool) => !active.includes(tool));
      if (missing.length > 0) this.pi.setActiveTools([...active, ...missing]);
    } catch (error) {
      console.warn(`[pi-web] cannot restore MCP server "${server}" tools:`, errorMessage(error));
    }
  }

  private async unregister(name: string, options: { keepLoadedTools?: boolean } = {}): Promise<void> {
    const attempt = this.attempts.get(name);
    if (attempt && !attempt.started) {
      const deadline = delay(this.options.replaceWaitMs);
      await Promise.race([attempt.whenStarted(), deadline.promise]);
      deadline.cancel();
    }
    this.attempts.delete(name);
    if (attempt && !attempt.started) {
      const key = `${name}\0${attempt.configKey}`;
      this.abandoned.set(key, (this.abandoned.get(key) ?? 0) + 1);
    }
    // Capture deferred tools before the extension hides this server's tools.
    if (attempt && options.keepLoadedTools) {
      try {
        const tools = new Set([...this.loadedToolsOf(name), ...(attempt.restoreTools ?? [])]);
        if (tools.size > 0) this.loadedTools.set(name, { configKey: attempt.configKey, tools });
      } catch (error) {
        console.warn(`[pi-web] cannot read loaded tools for MCP server "${name}":`, errorMessage(error));
      }
    }
    // Before the extension closes it: that close is the host's doing, not a drop.
    if (attempt) this.letGo(attempt);
    try {
      this.pi.unregisterMcpServer(name);
    } catch (error) {
      console.error(`[pi-web] cannot unregister MCP server "${name}":`, errorMessage(error));
    }
  }

  private clearIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private armIdle(): void {
    this.clearIdle();
    if (this.runActive || this.preparing > 0 || this.options.idleMs <= 0 || this.attempts.size + this.extensionAttempts.size === 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.ctx && !this.ctx.isIdle()) return;
      void this.release();
    }, this.options.idleMs);
    this.idleTimer.unref?.();
  }
}

export interface McpHostOptions {
  agentDir: string;
  /**
   * `loadMcpConfig`; the SDK's `!command` test for masking what servers say
   * (else a leading `!`, as the SDK decides); and its validator, which keys an
   * untrusted project's entries as Settings does (else as written).
   */
  internals: Pick<PiSdkInternals, "loadMcpConfig"> & Partial<Pick<PiSdkInternals, "isCommandConfigValue" | "validateMcpServerConfig" | "McpConnectionClosedError">>;
  /** Whether codemode can run scripts; servers it cannot reach become `deferred`. */
  codemodeAvailable: () => boolean;
  /**
   * Whether the project's `.pi/mcp.json` may be read, asked on every sync.
   * Defaults to a fresh read of the folder and `trust.json`
   * (`mayReadProjectConfigNow()`): true only while a decision trusts a folder
   * that requires trust. While it is false, the names the file declares are
   * reported as `not-trusted`.
   */
  mayReadProjectConfig?: (cwd: string) => boolean;
  idleMs?: number;
  promptWaitMs?: number;
  /** How long an unregister waits for the extension to open the connection it will close. */
  replaceWaitMs?: number;
}

/**
 * The MCP host of one session wrapper. Its extension is loaded beside the
 * SDK's MCP extension, and its transport factory wraps the one that extension
 * connects through.
 */
export class McpHost {
  private readonly options: Required<McpHostOptions>;
  private current: HostInstance | undefined;

  constructor(options: McpHostOptions) {
    this.options = {
      idleMs: resolveMcpIdleMs(),
      promptWaitMs: PROMPT_WAIT_MS,
      replaceWaitMs: REPLACE_WAIT_MS,
      ...options,
      mayReadProjectConfig: options.mayReadProjectConfig ?? ((cwd) => mayReadProjectConfigNow(cwd, options.agentDir)),
    };
  }

  extension(): InlineExtension {
    return {
      name: MCP_HOST_EXTENSION_NAME,
      hidden: true,
      factory: (pi) => {
        this.current?.dispose();
        this.current = new HostInstance(pi, this.options);
      },
    };
  }

  wrapTransportFactory(factory: McpTransportFactory): McpTransportFactory {
    return (entry, cwd, authProvider) => {
      const host = this.current;
      const attempt = host?.attemptFor(entry);
      if (!attempt && host?.refuseAbandoned(entry)) {
        throw new Error(`MCP server "${entry.name}" was removed before it connected, so Pi Web did not start it`);
      }
      let transport: ReturnType<McpTransportFactory>;
      try {
        transport = factory(entry, cwd, authProvider);
      } catch (error) {
        if (host && attempt) host.transportFailed(attempt, entry, error);
        throw error;
      }
      // The connection passes an auth provider exactly when the server signs in with OAuth.
      if (host && attempt) host.watch(attempt, entry, transport as McpTransport, authProvider !== undefined);
      return transport;
    };
  }

  /**
   * For a wrapper that starts closing: the host lets go of what it reported
   * before extensions hear `session_shutdown`, whose handlers run in order and
   * whose MCP connection closes have no upper bound. The wrapper disposes the
   * SDK session after `PI_WEB_SHUTDOWN_DEADLINE_MS` either way, and nothing
   * else would reach the host then.
   */
  dispose(): void {
    this.current?.dispose();
  }

  /**
   * Sync the session's servers with `mcp.json`, then wait for the ones still
   * connecting, unless `wait` is false (the built-in `/mcp`, which starts no
   * run but acts on the registered servers; `mcpPromptPreparation()`).
   */
  prepareForPrompt(signal: AbortSignal, options: { wait?: boolean; summaryNamespaces?: ReadonlySet<string>; requiredNamespaces?: ReadonlySet<string> } = {}): Promise<void> {
    return this.current?.prepareForPrompt(signal, options.wait ?? true, options.summaryNamespaces, options.requiredNamespaces) ?? Promise.resolve();
  }

  serverStates(): McpHostServerStatus[] {
    return this.current?.serverStates() ?? [];
  }

  /** Unregister every server now, as the idle timer does. */
  release(): Promise<void> {
    return this.current?.release() ?? Promise.resolve();
  }
}
