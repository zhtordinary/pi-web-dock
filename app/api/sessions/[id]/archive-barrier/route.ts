import { NextResponse } from "next/server";
import { localDeviceId } from "@/lib/activity-peers";
import { isApiRequestAllowed, hasJsonContentType } from "@/lib/request-security";
import { readArchiveIntent } from "@/lib/session-archive-intent";
import { readSessionArchiveMembers } from "@/lib/session-archive";
import { resolveSessionPath } from "@/lib/session-reader";
import { getRpcSession } from "@/lib/rpc-manager";
import { closeIdleSession } from "@/lib/session-close";
import { readJsonWithinLimit } from "@/lib/request-body";

/** Process-local control; the paired Reader performs its own authenticated request. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isApiRequestAllowed(req) || !hasJsonContentType(req) || new URL(req.url).searchParams.get("local") !== "1") {
    return NextResponse.json({ error: "Request denied" }, { status: 403 });
  }
  let body: { action?: unknown; operationId?: unknown; expected?: unknown; allowUnreadyBarrier?: unknown };
  try {
    const value = await readJsonWithinLimit(req, 4 * 1024 * 1024);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid request body");
    body = value as typeof body;
  } catch { return NextResponse.json({ error: "Invalid archive barrier request" }, { status: 400 }); }
  try {
    if ((body.action !== "prepare" && body.action !== "release" && body.action !== "close") || typeof body.operationId !== "string"
      || !body.operationId.trim() || body.operationId.length > 200 || /[\0\r\n]/.test(body.operationId)
      || (body.allowUnreadyBarrier !== undefined && typeof body.allowUnreadyBarrier !== "boolean")) {
      return NextResponse.json({ error: "Invalid archive barrier request" }, { status: 400 });
    }
    let generations: Map<string, string> | undefined;
    if (body.action === "close") {
      if (!Array.isArray(body.expected) || !body.expected.length || body.expected.length > 10_000) return NextResponse.json({ error: "Invalid archive runtime generations" }, { status: 400 });
      generations = new Map();
      for (const entry of body.expected) {
        if (!entry || typeof entry.sessionId !== "string" || !entry.sessionId || entry.sessionId.length > 200
          || typeof entry.runtimeGeneration !== "string" || !entry.runtimeGeneration || entry.runtimeGeneration.length > 200 || generations.has(entry.sessionId)) {
          return NextResponse.json({ error: "Invalid archive runtime generations" }, { status: 400 });
        }
        generations.set(entry.sessionId, entry.runtimeGeneration);
      }
    }
    const intent = readArchiveIntent(body.operationId, localDeviceId());
    if (!intent || !["waiting", "blocked", ...(body.action === "release" ? ["cancelled"] : [])].includes(intent.phase)) {
      return NextResponse.json({ error: "Archive intent is unavailable" }, { status: 409 });
    }
    if (id !== intent.sessionId) {
      const parent = await resolveSessionPath(intent.sessionId, { archived: false });
      if (!parent || ![...readSessionArchiveMembers(parent, intent.sessionId).values()].includes(id)) {
        return NextResponse.json({ error: "Session is not in the archive bundle" }, { status: 409 });
      }
    }
    const session = getRpcSession(id);
    if (!session?.isAlive()) return NextResponse.json({ protocol: 1, archiveBarrier: 2, sessionId: id, hadRuntime: false });
    if (body.action === "close") {
      if (!session.sessionFile || !generations?.has(id)) return NextResponse.json({ error: "Archive runtime generation is unavailable" }, { status: 409 });
      await closeIdleSession(id, session.sessionFile, {
        operationId: body.operationId,
        generations,
        ...(body.allowUnreadyBarrier ? { allowUnreadyBarrier: true } : {}),
      });
      return NextResponse.json({ protocol: 1, archiveBarrier: 2, sessionId: id, hadRuntime: true, closed: true });
    }
    return NextResponse.json({ protocol: 1, archiveBarrier: 2, sessionId: id, hadRuntime: true, ...session.archiveBarrier(body.action, body.operationId) });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 503 });
  }
}
