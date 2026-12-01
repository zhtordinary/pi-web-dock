import { createRequire } from "node:module";
import { isApiRequestAllowed } from "@/lib/request-security";
import { localDeviceIdentity, readActivityConfig, resolvePeerUrl } from "@/lib/activity-peers";
import { getSessionWaitChannel, getSessionWaitStateRoot } from "@/lib/session-waits";
import { getRpcSession } from "@/lib/rpc-manager";
import { createReaderEventStream } from "@/lib/reader-event-stream";
import { subscribeActivityEvents } from "@/lib/activity-events";
import { subscribeSessionWaitChanges } from "@/lib/session-wait-events";
const require = createRequire(import.meta.url);
const core = require("../../../../../bin/session-wait-core.cjs") as typeof import("../../../../../bin/session-wait-core.cjs");
export const dynamic = "force-dynamic";
function blocked(reason: string, status = 403) { return Response.json({ accepted: false, status: "blocked", reason }, { status }); }
function directPeerAllowed(callerDeviceId: unknown, expectedTarget: unknown, channel: unknown, callerSessionId: unknown): { deviceId: string; channel: string; callerDeviceId: string } {
  const deviceId = localDeviceIdentity(readActivityConfig(), new Date().toISOString()).id;
  if (typeof channel !== "string" || channel !== getSessionWaitChannel()) throw new Error("channel mismatch");
  if (typeof expectedTarget !== "string" || expectedTarget !== deviceId) throw new Error("target device mismatch");
  if (typeof callerDeviceId !== "string" || !callerDeviceId.trim() || callerDeviceId === deviceId) throw new Error("caller device identity is invalid");
  if (typeof callerSessionId !== "string" || !callerSessionId.trim()) throw new Error("caller session identity is invalid");
  if (!resolvePeerUrl(callerDeviceId)) throw new Error("caller device is not a configured trusted peer");
  if (core.isPeerRevoked(getSessionWaitStateRoot(), getSessionWaitChannel(), callerDeviceId)) throw new Error("caller device is revoked");
  return { deviceId, channel: getSessionWaitChannel(), callerDeviceId };
}
function snapshotFrame(deviceId: string, channel: string, sessionId: string, session: NonNullable<ReturnType<typeof getRpcSession>>) {
  const snapshot = session.getPendingUiRequestsSnapshot();
  return { type: "ui_snapshot", deviceId, channel, sessionId, sessionFile: session.sessionFile, runtimeGeneration: snapshot.runtimeGeneration, runtimeStatus: snapshot.runtimeStatus, revision: snapshot.revision, requests: snapshot.requests };
}
export async function GET(request: Request) {
  if (!isApiRequestAllowed(request)) return blocked("untrusted_api_request");
  const url = new URL(request.url);
  try {
    const authority = directPeerAllowed(url.searchParams.get("callerDeviceId"), url.searchParams.get("targetDeviceId"), url.searchParams.get("channel"), url.searchParams.get("callerSessionId"));
    const sessionId = url.searchParams.get("sessionId");
    if (!sessionId) return blocked("sessionId is required");
    const session = getRpcSession(sessionId);
    if (!session?.isAlive()) return blocked("target session is not live", 404);
    const internal = new AbortController();
    const stopOnRequest = () => internal.abort();
    request.signal.addEventListener("abort", stopOnRequest, { once: true });
    const streamRequest = new Request(request.url, { method: request.method, headers: request.headers, signal: internal.signal });
    const stream = createReaderEventStream(streamRequest, {
      subscribe(emit, register) {
        const unsubscribeUi = session.subscribeUiRequests(snapshot => {
          emit({ type: "ui_snapshot", deviceId: authority.deviceId, channel: authority.channel, sessionId, sessionFile: session.sessionFile, runtimeGeneration: snapshot.runtimeGeneration, runtimeStatus: snapshot.runtimeStatus, revision: snapshot.revision, requests: snapshot.requests });
          if (snapshot.runtimeStatus === "closed") queueMicrotask(() => internal.abort());
        });
        register(unsubscribeUi);
        const checkRevocation = () => {
          if (core.isPeerRevoked(getSessionWaitStateRoot(), getSessionWaitChannel(), authority.callerDeviceId)) {
            emit({ type: "peer_revoked", deviceId: authority.deviceId, channel: authority.channel });
            queueMicrotask(() => internal.abort());
          }
        };
        register(subscribeActivityEvents(event => { if (event.kind === "wait") checkRevocation(); }));
        register(subscribeSessionWaitChanges(getSessionWaitStateRoot(), getSessionWaitChannel()));
        checkRevocation();
      },
      snapshot: () => [snapshotFrame(authority.deviceId, authority.channel, sessionId, session)],
    }, { kind: "ui-requests", sessionId, holder: authority.callerDeviceId });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" } });
  } catch (error) { return blocked(error instanceof Error ? error.message : String(error), error instanceof Error && /not live/.test(error.message) ? 404 : 403); }
}
