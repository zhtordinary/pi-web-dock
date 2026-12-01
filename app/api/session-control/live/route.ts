import { NextResponse } from "next/server";
import { createRequire } from "node:module";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { executeLiveSessionControl, LIVE_SESSION_CONTROL_ACTIONS } from "@/lib/session-control";
import { localDeviceIdentity, readActivityConfig, resolvePeerUrl } from "@/lib/activity-peers";
import { getSessionWaitChannel, getSessionWaitStateRoot } from "@/lib/session-waits";

const require = createRequire(import.meta.url);
const core = require("../../../../bin/session-wait-core.cjs") as typeof import("../../../../bin/session-wait-core.cjs");
export const dynamic = "force-dynamic";

function blocked(reason: string, status = 403) {
  return NextResponse.json({ accepted: false, status: "blocked", reason }, { status });
}
function authFailure(reason: string): Error & { status: number } {
  return Object.assign(new Error(reason), { status: 403 });
}
function errorStatus(error: unknown, fallback: number): number {
  const status = (error as { status?: unknown })?.status;
  return typeof status === "number" && status >= 400 && status <= 599 ? status : fallback;
}
function localId(): string { return localDeviceIdentity(readActivityConfig(), new Date().toISOString()).id; }
function directPeerAllowed(callerDeviceId: unknown, expectedTarget: unknown, channel: unknown, callerSessionId?: unknown, requireCallerSession = false): { deviceId: string; channel: string; callerDeviceId: string; callerSessionId?: string } {
  const deviceId = localId();
  if (typeof channel !== "string" || channel !== getSessionWaitChannel()) throw authFailure("channel mismatch");
  if (typeof expectedTarget !== "string" || expectedTarget !== deviceId) throw authFailure("target device mismatch");
  if (typeof callerDeviceId !== "string" || !callerDeviceId.trim() || callerDeviceId === deviceId) throw authFailure("caller device identity is invalid");
  if (requireCallerSession && (typeof callerSessionId !== "string" || !callerSessionId.trim())) throw authFailure("caller session identity is invalid");
  if (!requireCallerSession && callerSessionId !== undefined && (typeof callerSessionId !== "string" || !callerSessionId.trim())) throw authFailure("caller session identity is invalid");
  if (!resolvePeerUrl(callerDeviceId)) throw authFailure("caller device is not a configured trusted peer");
  if (core.isPeerRevoked(getSessionWaitStateRoot(), getSessionWaitChannel(), callerDeviceId)) throw authFailure("caller device is revoked");
  return { deviceId, channel: getSessionWaitChannel(), callerDeviceId, ...(typeof callerSessionId === "string" ? { callerSessionId } : {}) };
}
function preflight(envelope: Record<string, unknown>, local: string): Record<string, unknown> {
  const sender = envelope.sender && typeof envelope.sender === "object" ? envelope.sender as Record<string, unknown> : null;
  const body = envelope.body && typeof envelope.body === "object" ? envelope.body as Record<string, unknown> : null;
  if (!sender || typeof sender.deviceId !== "string" || typeof sender.sessionId !== "string" || !sender.sessionId.trim()) throw new Error("sender identity is required");
  if (!body) throw new Error("signed live body is required");
  if (!Array.isArray(envelope.scope) || !envelope.scope.includes("live_session_control")) throw new Error("live_session_control scope is not authorized");
  const target = body.target && typeof body.target === "object" ? body.target as Record<string, unknown> : null;
  const params = body.params && typeof body.params === "object" ? body.params as Record<string, unknown> : null;
  if (!target || target.deviceId !== local || typeof target.sessionId !== "string" || !target.sessionId) throw new Error("live target must match local recipient");
  if (!params || typeof params.action !== "string" || params.target !== target.sessionId) throw new Error("live params must bind the exact target session");
  return params;
}
export async function GET(request: Request) {
  if (!isApiRequestAllowed(request)) return blocked("untrusted_api_request");
  try {
    const url = new URL(request.url);
    const authority = directPeerAllowed(url.searchParams.get("callerDeviceId"), url.searchParams.get("targetDeviceId"), url.searchParams.get("channel"));
    return NextResponse.json({ ok: true, deviceId: authority.deviceId, channel: authority.channel, protocol: 1, liveDirect: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return blocked(error instanceof Error ? error.message : String(error), errorStatus(error, 403)); }
}

export async function POST(request: Request) {
  if (!isApiRequestAllowed(request)) return blocked("untrusted_api_request");
  if (!hasJsonContentType(request)) return blocked("content_type_required", 415);
  try {
    const body = await request.json() as Record<string, unknown>;
    if (body.operation === "live_control" && typeof body.signature === "string") {
      const local = localId();
      const params = preflight(body, local);
      if (!LIVE_SESSION_CONTROL_ACTIONS.includes(params.action as typeof LIVE_SESSION_CONTROL_ACTIONS[number])) return blocked("live action is not allowed");
      const accepted = core.acceptPeerEnvelope(getSessionWaitStateRoot(), getSessionWaitChannel(), body, { recipient: local, requirePersistentPin: true });
      if (!accepted.accepted) return blocked(accepted.reason || "peer_message_rejected");
      const messageId = typeof body.messageId === "string" ? body.messageId : "";
      const receipt = accepted.receipt as Record<string, unknown> | undefined;
      if (accepted.duplicate) {
        const status = receipt?.status === "processed" ? "processed" : receipt?.status === "blocked" ? "blocked" : "unknown";
        return NextResponse.json({ accepted: true, duplicate: true, status, receipt, ...(receipt?.liveResponse ? { live: receipt.liveResponse } : {}) }, { headers: { "Cache-Control": "no-store" } });
      }
      const sender = body.sender as Record<string, unknown>;
      try {
        const live = await executeLiveSessionControl(params, String(sender.sessionId), String(sender.deviceId), request.signal);
        core.completeInbox(getSessionWaitStateRoot(), getSessionWaitChannel(), messageId, "processed", { liveResponse: live });
        return NextResponse.json({ accepted: true, duplicate: false, status: "processed", receipt, live }, { headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        core.completeInbox(getSessionWaitStateRoot(), getSessionWaitChannel(), messageId, "blocked", { reason });
        return blocked(reason, 422);
      }
    }
    if (body.protocol !== 1) return blocked("protocol_required");
    const caller = body.caller && typeof body.caller === "object" ? body.caller as Record<string, unknown> : null;
    const authority = directPeerAllowed(caller?.deviceId, body.targetDeviceId, body.channel, caller?.sessionId, true);
    const params = body.params && typeof body.params === "object" ? body.params as Record<string, unknown> : null;
    if (!params || typeof params.action !== "string" || !LIVE_SESSION_CONTROL_ACTIONS.includes(params.action as typeof LIVE_SESSION_CONTROL_ACTIONS[number])) return blocked("live action is not allowed");
    if (params.action !== "list_sessions" && (typeof params.target !== "string" || !params.target.trim())) return blocked("live target is required");
    const live = await executeLiveSessionControl(params, authority.callerSessionId, authority.callerDeviceId, request.signal);
    return NextResponse.json({ accepted: true, status: "processed", deviceId: authority.deviceId, channel: authority.channel, live }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return blocked(error instanceof Error ? error.message : String(error), errorStatus(error, 400)); }
}
