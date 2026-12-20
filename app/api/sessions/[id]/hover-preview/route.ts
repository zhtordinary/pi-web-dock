import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPath, resolveSessionPathAtPath } from "@/lib/session-reader";
import { getSessionReadBranch, getSessionReadSnapshot } from "@/lib/session-read-cache";
import { buildSessionHoverPreview, effectiveUserQuestions } from "@/lib/session-hover-preview";
import { localDeviceIdentity, readActivityConfig, resolvePeerUrlForRequest } from "@/lib/activity-peers";

export const dynamic = "force-dynamic";

const HOVER_PREVIEW_PEER_TIMEOUT_MS = 3_000;

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const searchParams = new URL(_req.url).searchParams;
    const requestedDeviceId = searchParams.get("deviceId")?.trim();
    const questionOnly = searchParams.get("section") === "user-question";
    if (requestedDeviceId) {
      const local = localDeviceIdentity(readActivityConfig(), new Date().toISOString());
      if (requestedDeviceId !== local.id) {
        const peerUrl = resolvePeerUrlForRequest(requestedDeviceId, _req.url, _req.headers);
        if (!peerUrl) return NextResponse.json({ error: "Device not found" }, { status: 404 });
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), HOVER_PREVIEW_PEER_TIMEOUT_MS);
        try {
          const peerPath = `${peerUrl.replace(/\/$/, "")}/api/sessions/${encodeURIComponent(id)}/hover-preview`;
          const peerParams = new URLSearchParams();
          if (questionOnly) peerParams.set("section", "user-question");
          const requestedSessionPath = searchParams.get("sessionPath");
          if (requestedSessionPath !== null) peerParams.set("sessionPath", requestedSessionPath);
          const peerQuery = peerParams.toString() ? `?${peerParams}` : "";
          const response = await fetch(`${peerPath}${peerQuery}`, {
            cache: "no-store",
            headers: { Accept: "application/json" },
            signal: controller.signal,
          });
          const payload = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
          return NextResponse.json(payload, { status: response.status, headers: { "Cache-Control": "no-store" } });
        } finally {
          clearTimeout(timeout);
        }
      }
    }

    const rpc = getRpcSession(id);
    const liveRpc = rpc?.isAlive() ? rpc : undefined;
    const requestedSessionPath = searchParams.has("sessionPath") ? searchParams.get("sessionPath") ?? "" : undefined;
    // A catalog-selected path is authoritative even while a runtime is alive:
    // the live manager's physical leaf may be a metadata-only side branch.
    let resolvedPath: string | null = null;
    if (requestedSessionPath !== undefined) resolvedPath = resolveSessionPathAtPath(id, requestedSessionPath);
    else if (!liveRpc) resolvedPath = await resolveSessionPath(id);
    if (!liveRpc && !resolvedPath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const readSnapshot = resolvedPath ? getSessionReadSnapshot(resolvedPath) : undefined;
    let branch;
    if (readSnapshot) branch = getSessionReadBranch(readSnapshot);
    else if (liveRpc) branch = liveRpc.inner.sessionManager.getBranch();
    else return NextResponse.json({ error: "Session not found" }, { status: 404 });
    return NextResponse.json(
      questionOnly
        ? { sessionId: id, userQuestions: effectiveUserQuestions(branch) }
        : { sessionId: id, ...buildSessionHoverPreview(branch) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
