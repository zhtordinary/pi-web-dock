import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { configuredPeerList, localDeviceIdentity, peerUrlForLocalChannel, readActivityConfig } from "./activity-peers";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const core = require("../bin/session-wait-core.cjs") as typeof import("../bin/session-wait-core.cjs");

const LIVE_FRAME_TIMEOUT_MS = 75_000;
const MAX_LIVE_FRAME_BYTES = 2 * 1024 * 1024;

function sessionWaitRoot(): string {
  return process.env.PI_WEB_SESSION_WAIT_STATE_ROOT?.trim() || join(getAgentDir(), "session-control-waits");
}
function sessionWaitChannel(channel?: string): string {
  return channel?.trim() || process.env.PI_WEB_SESSION_WAIT_CHANNEL?.trim() || "reader";
}
function localDevice(): ReturnType<typeof localDeviceIdentity> {
  return localDeviceIdentity(readActivityConfig(), new Date().toISOString());
}
function trustedPeerConfig(deviceId: string) {
  const config = readActivityConfig();
  const local = localDeviceIdentity(config, new Date().toISOString());
  const peer = configuredPeerList(config, local).find(candidate => candidate.id === deviceId);
  if (!peer) throw new Error(`Unknown trusted Reader device: ${deviceId}`);
  return peer;
}
function allowlistedPeerUrl(deviceId: string, value: string, channel?: string): URL {
  const configured = trustedPeerConfig(deviceId);
  let candidate: URL;
  let expected: URL;
  try { candidate = new URL(value); expected = new URL(peerUrlForLocalChannel(configured.url, channel)); } catch { throw new Error("Invalid trusted Reader URL"); }
  if (candidate.origin !== expected.origin || candidate.username || candidate.password || candidate.search || candidate.hash || !["http:", "https:"].includes(candidate.protocol)) throw new Error("Invalid trusted Reader URL");
  return candidate;
}

export function trustedSessionPeer(deviceId: string, channel?: string) {
  const peer = trustedPeerConfig(deviceId);
  const selectedChannel = sessionWaitChannel(channel);
  if (core.isPeerRevoked(sessionWaitRoot(), selectedChannel, deviceId)) throw new Error("Trusted Reader device is revoked");
  const url = allowlistedPeerUrl(deviceId, peerUrlForLocalChannel(peer.url, selectedChannel), selectedChannel);
  return { ...peer, url: url.toString().replace(/\/$/u, "") };
}

function bindAbort(signal: AbortSignal | undefined, controller: AbortController): () => void {
  if (!signal) return () => {};
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return () => signal.removeEventListener("abort", abort);
}
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  const controller = new AbortController();
  const remove = bindAbort(signal, controller);
  const timer = setTimeout(() => controller.abort(new Error("remote request timed out")), timeoutMs);
  try { return await fetch(url, { ...init, signal: controller.signal, redirect: "error" }); }
  finally { clearTimeout(timer); remove(); }
}
async function jsonResponse(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > MAX_LIVE_FRAME_BYTES) throw new Error("Remote session response exceeds the frame limit");
  try {
    const value = JSON.parse(text) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Remote session response is not an object");
    return value as Record<string, unknown>;
  } catch (error) { throw new Error(`Invalid remote session response: ${error instanceof Error ? error.message : String(error)}`); }
}

export async function requestRemoteSessionControl(
  deviceId: string,
  params: Record<string, unknown>,
  caller: { deviceId: string; sessionId: string },
  signal?: AbortSignal,
) {
  const channel = sessionWaitChannel();
  const peer = trustedSessionPeer(deviceId, channel);
  if (!caller.sessionId.trim() || caller.deviceId === deviceId) throw new Error("Remote live control caller identity is invalid");
  const target = typeof params.target === "string" && params.target.trim() ? params.target.trim() : undefined;
  if (params.action !== "list_sessions" && !target) throw new Error("Remote live control requires an exact target session id");
  const url = `${peer.url}/api/session-control/live`;
  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ protocol: 1, channel, targetDeviceId: deviceId, caller, params: target ? { ...params, target } : { ...params } }),
  }, params.action === "wait_for" ? Math.min(35_000, Math.max(5_000, Number(params.timeoutMs) || 10_000) + 5_000) : 15_000, signal);
  const payload = await jsonResponse(response);
  if (!response.ok) throw new Error(typeof payload.reason === "string" ? payload.reason : typeof payload.error === "string" ? payload.error : `Remote session operation failed with HTTP ${response.status}`);
  if (payload.deviceId !== deviceId || payload.channel !== channel || payload.accepted !== true || payload.status !== "processed") throw new Error("Remote session response authority mismatch");
  if (!payload.live || typeof payload.live !== "object") throw new Error("Remote session operation receipt is unavailable");
  return payload.live as { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> };
}

export type RemoteSessionPeerProbe = {
  online: boolean;
  channelMatch: boolean;
  liveDirect: boolean;
  error?: string;
  checkedAt: string;
};

export async function probeRemoteSessionPeer(deviceId: string, channel = sessionWaitChannel(), signal?: AbortSignal): Promise<RemoteSessionPeerProbe> {
  const checkedAt = new Date().toISOString();
  try {
    const peer = trustedSessionPeer(deviceId, channel);
    const local = localDevice();
    const url = new URL(`${peer.url}/api/session-control/live`);
    url.searchParams.set("channel", channel);
    url.searchParams.set("targetDeviceId", deviceId);
    url.searchParams.set("callerDeviceId", local.id);
    const response = await fetchWithTimeout(url.toString(), { headers: { Accept: "application/json" } }, 3_000, signal);
    const payload = await jsonResponse(response);
    const channelMatch = payload.channel === channel;
    const liveDirect = payload.liveDirect === true && payload.protocol === 1;
    return { online: response.ok && payload.ok === true && payload.deviceId === deviceId, channelMatch, liveDirect, ...(response.ok ? {} : { error: `HTTP ${response.status}` }), checkedAt };
  } catch (error) {
    return { online: false, channelMatch: false, liveDirect: false, error: error instanceof Error ? error.message : String(error), checkedAt };
  }
}

export type RemoteUiSnapshot = {
  deviceId: string;
  channel: string;
  sessionId: string;
  sessionFile: string;
  runtimeGeneration: string;
  runtimeStatus: "live" | "closed";
  revision?: number;
  requests: Array<{ id: string; method: string; expiresAt?: number }>;
  peerRevoked?: boolean;
};

/** Observe one remote runtime through its direct, bounded SSE stream. */
export async function watchRemoteSessionUi(deviceId: string, sessionId: string, channel: string, signal: AbortSignal, onSnapshot: (snapshot: RemoteUiSnapshot) => void) {
  const selectedChannel = sessionWaitChannel(channel);
  const peer = trustedSessionPeer(deviceId, selectedChannel);
  const local = localDevice();
  const url = new URL(`${peer.url}/api/session-control/live/events`);
  url.searchParams.set("sessionId", sessionId);
  url.searchParams.set("channel", selectedChannel);
  url.searchParams.set("targetDeviceId", deviceId);
  url.searchParams.set("callerDeviceId", local.id);
  url.searchParams.set("callerSessionId", "session-wait-ui-observer");
  const controller = new AbortController();
  const removeAbort = bindAbort(signal, controller);
  let timedOut = false;
  let heartbeat: ReturnType<typeof setTimeout> | null = null;
  const armWatchdog = () => {
    if (heartbeat) clearTimeout(heartbeat);
    heartbeat = setTimeout(() => { timedOut = true; controller.abort(new Error("remote UI stream heartbeat timeout")); }, LIVE_FRAME_TIMEOUT_MS);
  };
  armWatchdog();
  try {
    const response = await fetchWithTimeout(url.toString(), { headers: { Accept: "text/event-stream" } }, LIVE_FRAME_TIMEOUT_MS, controller.signal);
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(body && body.length < 1000 ? body : `Remote UI stream failed with HTTP ${response.status}`);
    }
    if (!response.body) throw new Error("Remote UI stream has no body");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "message";
    let dataLines: string[] = [];
    const consume = (block: string) => {
      let data = "";
      for (const line of block.split(/\r?\n/u)) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim() || "message";
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
      data = dataLines.join("\n");
      const name = eventName; eventName = "message"; dataLines = [];
      if (!data) return;
      if (new TextEncoder().encode(data).byteLength > MAX_LIVE_FRAME_BYTES) throw new Error("Remote UI stream frame exceeds the limit");
      let value: Record<string, unknown>;
      try { value = JSON.parse(data) as Record<string, unknown>; } catch { throw new Error("Invalid remote UI stream frame"); }
      if (name === "ping" || value.type === "ping") return;
      if (value.deviceId !== deviceId || value.channel !== selectedChannel) throw new Error("Remote UI stream authority mismatch");
      if (value.type === "peer_revoked") {
        onSnapshot({ deviceId, channel: selectedChannel, sessionId, sessionFile: "", runtimeGeneration: "", runtimeStatus: "closed", requests: [], peerRevoked: true });
        controller.abort(new Error("peer_revoked"));
        return;
      }
      if (value.type !== "ui_snapshot" || value.sessionId !== sessionId || typeof value.sessionFile !== "string" || typeof value.runtimeGeneration !== "string" || !["live", "closed"].includes(String(value.runtimeStatus)) || !Array.isArray(value.requests)) throw new Error("Invalid remote UI snapshot");
      if (value.requests.some(request => !request || typeof request !== "object" || typeof (request as Record<string, unknown>).id !== "string" || typeof (request as Record<string, unknown>).method !== "string")) throw new Error("Invalid remote UI request snapshot");
      onSnapshot({ deviceId, channel: selectedChannel, sessionId, sessionFile: value.sessionFile, runtimeGeneration: value.runtimeGeneration, runtimeStatus: value.runtimeStatus as "live" | "closed", revision: typeof value.revision === "number" ? value.revision : undefined, requests: value.requests as RemoteUiSnapshot["requests"] });
    };
    while (!controller.signal.aborted) {
      const result = await reader.read();
      if (result.done) break;
      armWatchdog();
      buffer += decoder.decode(result.value, { stream: true });
      if (new TextEncoder().encode(buffer).byteLength > MAX_LIVE_FRAME_BYTES) throw new Error("Remote UI stream frame exceeds the limit");
      let separator = buffer.search(/\r?\n\r?\n/u);
      while (separator >= 0) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + (buffer[separator] === "\r" ? 4 : 2));
        consume(block);
        separator = buffer.search(/\r?\n\r?\n/u);
      }
    }
    if (buffer.trim()) consume(buffer);
  } catch (error) {
    if (signal.aborted) return;
    if (timedOut) throw new Error("Remote UI stream heartbeat timeout");
    if (error instanceof Error && /device is revoked/i.test(error.message)) {
      onSnapshot({ deviceId, channel: selectedChannel, sessionId, sessionFile: "", runtimeGeneration: "", runtimeStatus: "closed", requests: [], peerRevoked: true });
      return;
    }
    if (error instanceof Error && error.message === "peer_revoked") return;
    if (error instanceof Error && error.name === "AbortError") return;
    throw error;
  } finally {
    if (heartbeat) clearTimeout(heartbeat);
    removeAbort();
  }
}
