import { NextResponse } from "next/server";
import { resolve } from "node:path";
import { localDeviceId } from "@/lib/activity-peers";
import { isApiRequestAllowed, hasJsonContentType } from "@/lib/request-security";
import { readJsonWithinLimit } from "@/lib/request-body";
import { getPiSessionRoots, readNativeSubagentOwner, readSessionId } from "@/lib/session-archive";
import { resolvePiSubagentBundleRoot } from "@/lib/session-child-tree";
import { readSessionInfoReadOnly, resolveSessionPath } from "@/lib/session-reader";
import { listSessionMoveIntents, projectSessionMoveIntent, readArchiveIntent, sessionMoveDestination, type SessionMoveDestination } from "@/lib/session-archive-intent";
import { reserveObservedSessionMoveIntent } from "@/lib/session-archive-preflight";
import { advanceArchiveIntent } from "@/lib/session-archive-coordinator";
import { recoverArchiveIntent } from "@/lib/session-archive-recovery";
import { cancelArchiveIntent } from "@/lib/session-archive-cancel";
import { retryArchiveIntent } from "@/lib/session-archive-retry";
import { reviewUnknownArchiveIntent } from "@/lib/session-archive-review";
import { emitActivityEvent } from "@/lib/activity-events";
import { isHiddenInState, readHiddenState } from "@/lib/hidden-state";
import { readFavoriteState } from "@/lib/favorite-state";
import { readSessionCategoryState, sessionCategoryFromState } from "@/lib/session-category-state";
import { matchesSessionStorageScope } from "@/lib/session-storage-scope";
import { projectIdentityKey } from "@/lib/project-identity";

export const dynamic = "force-dynamic";
const headers = { "cache-control": "no-store" };

export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Request denied" }, { status: 403, headers });
  try {
    const deviceId = localDeviceId();
    const operationId = new URL(req.url).searchParams.get("operationId");
    if (operationId) {
      const intent = readArchiveIntent(operationId, deviceId);
      const session = intent ? await readSessionInfoReadOnly(intent.sessionId).catch(() => null) : null;
      return NextResponse.json({ intent: intent ? { ...projectSessionMoveIntent(intent), session } : null }, { headers });
    }
    const intents = listSessionMoveIntents(deviceId);
    const rows = await Promise.all(intents.map(async (intent) => ({ ...projectSessionMoveIntent(intent), session: await readSessionInfoReadOnly(intent.sessionId).catch(() => null) })));
    if (new URL(req.url).searchParams.get("scope") !== "normal") return NextResponse.json({ intents: rows }, { headers });
    const hidden = readHiddenState(), favoriteIds = new Set(readFavoriteState().sessions), categories = readSessionCategoryState();
    return NextResponse.json({ intents: rows.filter((row) => matchesSessionStorageScope("normal", {
      category: sessionCategoryFromState(categories, row.sessionId), favorite: favoriteIds.has(row.sessionId),
      hidden: isHiddenInState(hidden, deviceId, row.sessionId, row.session?.projectKey ?? (row.session?.cwd ? projectIdentityKey(row.session.cwd) : "")),
    })) }, { headers });
  } catch { return NextResponse.json({ error: "Archive status unavailable" }, { status: 503, headers }); }
}

async function changeIntent(req: Request, action: "cancel" | "retry" | "review") {
  if (!isApiRequestAllowed(req) || !hasJsonContentType(req)) return NextResponse.json({ error: "Request denied" }, { status: 403, headers });
  let body: { operationId?: unknown; revision?: unknown; confirmation?: unknown };
  try {
    body = await readJsonWithinLimit(req, 16 * 1024) as typeof body;
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.operationId !== "string" || !body.operationId.trim()
      || body.operationId.length > 200 || /[\0\r\n]/.test(body.operationId) || !Number.isSafeInteger(body.revision) || (body.revision as number) < 1
      || (action === "review" && body.confirmation !== "unknown-paid-result-reviewed-v1")) throw new Error("invalid identity");
  } catch { return NextResponse.json({ error: "Invalid archive change request" }, { status: 400, headers }); }
  try {
    const deviceId = localDeviceId();
    const operation = action === "cancel" ? cancelArchiveIntent : action === "retry" ? retryArchiveIntent : reviewUnknownArchiveIntent;
    const result = await operation(deviceId, body.operationId as string, body.revision as number);
    if (!result.intent) return NextResponse.json({ error: result.reason ?? "archive_change_unavailable" }, { status: 409, headers });
    if (result.intent.phase === "waiting") {
      void advanceArchiveIntent(deviceId, result.intent.operationId).catch((error) => {
        console.error("[archive] continuation after change failed:", error instanceof Error ? error.message : String(error));
      });
    } else if (result.intent.phase === "verifying") {
      void recoverArchiveIntent(deviceId, result.intent.operationId).catch((error) => {
        console.error("[archive] verification after change failed:", error instanceof Error ? error.message : String(error));
      });
    }
    return NextResponse.json({ intent: projectSessionMoveIntent(result.intent) }, { headers });
  } catch { return NextResponse.json({ error: "Archive change unavailable" }, { status: 503, headers }); }
}

export function DELETE(req: Request) { return changeIntent(req, "cancel"); }
export function PATCH(req: Request) { return changeIntent(req, "retry"); }
export function PUT(req: Request) { return changeIntent(req, "review"); }

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req) || !hasJsonContentType(req)) return NextResponse.json({ error: "Request denied" }, { status: 403, headers });
  let body: { operationId?: unknown; sessionId?: unknown; destination?: unknown; allowReaderOwnedRecentWrite?: unknown };
  try {
    body = await readJsonWithinLimit(req, 16 * 1024) as typeof body;
    if (!body || typeof body !== "object" || Array.isArray(body)
      || typeof body.operationId !== "string" || !body.operationId.trim() || body.operationId.length < 8 || body.operationId.length > 200 || /[\0\r\n]/.test(body.operationId)
      || typeof body.sessionId !== "string" || !body.sessionId.trim() || body.sessionId.length > 200 || /[\0\r\n]/.test(body.sessionId)
      || (body.destination !== undefined && body.destination !== "archive" && body.destination !== "delete")
      || (body.allowReaderOwnedRecentWrite !== undefined && typeof body.allowReaderOwnedRecentWrite !== "boolean")) throw new Error("invalid identity");
  } catch { return NextResponse.json({ error: "Invalid archive request" }, { status: 400, headers }); }
  try {
    const operationId = body.operationId as string;
    const sessionId = body.sessionId as string;
    const destination = (body.destination as SessionMoveDestination | undefined) ?? "archive";
    const deviceId = localDeviceId();
    const existing = readArchiveIntent(operationId, deviceId);
    if (existing) {
      if (existing.sessionId !== sessionId || sessionMoveDestination(existing) !== destination) return NextResponse.json({ error: "Session move operation belongs to another request" }, { status: 409, headers });
      return NextResponse.json({ intent: projectSessionMoveIntent(existing) }, { status: existing.phase === "completed" ? 200 : 202, headers });
    }
    const active = listSessionMoveIntents(deviceId).find((intent) => intent.sessionId === sessionId);
    if (active) {
      if (sessionMoveDestination(active) !== destination) return NextResponse.json({ error: "Another session move is already pending" }, { status: 409, headers });
      return NextResponse.json({ intent: projectSessionMoveIntent(active) }, { status: 202, headers });
    }
    const source = destination === "archive"
      ? await resolveSessionPath(sessionId, { archived: false })
      : await resolveSessionPath(sessionId);
    if (!source) return NextResponse.json({ error: destination === "archive" ? "Active session not found" : "Session not found" }, { status: 404, headers });
    if (resolve(resolvePiSubagentBundleRoot(source, getPiSessionRoots())) !== resolve(source) || readNativeSubagentOwner(source)) {
      return NextResponse.json({ error: `Child sessions must be moved with their parent`, code: "session_child_lifecycle_requires_parent" }, { status: 409, headers });
    }
    if (readSessionId(source) !== sessionId) return NextResponse.json({ error: "Session identity changed" }, { status: 409, headers });
    const { intent, created } = await reserveObservedSessionMoveIntent({ operationId, deviceId, sessionId, source, destination,
      allowReaderOwnedRecentWrite: body.allowReaderOwnedRecentWrite === true });
    if (created) {
      emitActivityEvent({ kind: "session", sessionId });
      if (intent.phase === "waiting") {
        void advanceArchiveIntent(deviceId, operationId).catch((error) => {
          console.error(`[${destination}] initial continuation failed:`, error instanceof Error ? error.message : String(error));
        });
      }
    }
    return NextResponse.json({ intent: projectSessionMoveIntent(intent) }, { status: 202, headers });
  } catch (error) {
    const conflict = error instanceof Error && error.message.includes("belongs to another session");
    return NextResponse.json({ error: "Archive admission unavailable" }, { status: conflict ? 409 : 503, headers });
  }
}
