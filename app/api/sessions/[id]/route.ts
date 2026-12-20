import type { SessionEntry } from "@/lib/types";
import { computeSessionStats } from "@/lib/session-stats";
import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "fs";
import { resolve, sep } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionHeader as ReaderSessionHeader } from "@/lib/types";
import {
  resolveSessionPath,
  resolveSessionPathAtPath,
  resolveSessionPathReadOnly,
  resolveSessionIdByPath,
  resolveParentSessionIdReadOnly,
  resolveEffectiveParentSessionPath,
  forkRelation,
  invalidateSessionPathCache,
  invalidateSessionListCache,
  buildSessionContext,
  getSessionBranchEntries,
  getSessionBranchSettings,
  buildSessionHistoryInfo,
  getQuestionAnalysisJobsForBranch,
  getQuestionDraftViewsForBranch,
  readSessionHeader,
  attachSessionProjectInfo,
  readSubagentRun,
  detectPiSubagentRelation,
  readSideRelation,
  sideFirstMessageEntryId,
  sideUserMessageCount,
} from "@/lib/session-reader";
import {
  getSessionReadBranch,
  getSessionReadSnapshotAsync,
  getSessionReadTree,
  invalidateSessionReadCache,
  type SessionReadSnapshot,
} from "@/lib/session-read-cache";
import { sessionPathKey } from "@/lib/session-path";
import { getRpcSession } from "@/lib/rpc-manager";
import { projectTreeForResponse } from "@/lib/project-tree";
import { loadSessionTiming } from "@/lib/session-timing.server";
import { windowSessionTiming } from "@/lib/session-timing";
import { readSessionContextUsageFromFile } from "@/lib/session-context-usage";
import { computeSessionRevision } from "@/lib/session-revision";
import { emitActivityEvent } from "@/lib/activity-events";
import { clearSessionCaches } from "@/lib/session-caches";
import { clearSessionHidden } from "@/lib/hidden-state";
import { setFavorite } from "@/lib/favorite-state";
import { setSessionCategory } from "@/lib/session-category-state";
import { getPiSessionRoots, readNativeSubagentOwner } from "@/lib/session-archive";
import { acquireSessionLifecycleLease } from "@/bin/session-lifecycle-lease.cjs";
import { closeIdleSession } from "@/lib/session-close";
import { POST as admitSessionMove } from "@/app/api/session-archive-intents/route";
import { advanceArchiveIntent } from "@/lib/session-archive-coordinator";
import { projectSessionMoveIntent, readArchiveIntent } from "@/lib/session-archive-intent";
import { resolvePiSubagentBundleRoot } from "@/lib/session-child-tree";
import { assignmentForSession, applySubprojectAssignments, assignSession, unassignSession } from "@/lib/subproject-state";
import { readSessionFastMode } from "@/lib/fast-mode";
import { safeHistoryResponse } from "@/lib/safe-history-http";
import { firstSessionControlDisplayText } from "@/lib/session-control-display";
import { renameSiblingSession } from "@/lib/session-channel-control";
import { assertArchiveRuntimeAllowed } from "@/lib/session-archive-admission";

type DetailProjection = {
  tree: ReturnType<typeof getSessionReadTree>;
  stats: ReturnType<typeof computeSessionStats>;
  page?: { key: string; context: ReturnType<typeof buildSessionContext>; history: ReturnType<typeof buildSessionHistoryInfo> };
};
const detailProjections = new WeakMap<SessionReadSnapshot, DetailProjection>();

function detailProjection(snapshot: SessionReadSnapshot): DetailProjection {
  let projection = detailProjections.get(snapshot);
  if (!projection) {
    projection = {
      tree: projectTreeForResponse(getSessionReadTree(snapshot)),
      stats: computeSessionStats(snapshot.entries),
    };
    detailProjections.set(snapshot, projection);
  }
  return projection;
}

async function mutateSessionAssignment(
  req: Request,
  sessionId: string,
  projectKey: string,
  subprojectId: string | null,
): Promise<Response | null> {
  if (subprojectId === null) unassignSession(sessionId, projectKey);
  else assignSession(projectKey, sessionId, subprojectId);
  return null;
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const requestedUrl = new URL(req.url);
    if (requestedUrl.searchParams.get("safeRead") === "1") {
      return safeHistoryResponse(req, id);
    }
    const requestedSessionPath = requestedUrl.searchParams.has("sessionPath") ? requestedUrl.searchParams.get("sessionPath") ?? "" : undefined;
    const resolvedPath = requestedSessionPath === undefined
      ? await resolveSessionPathReadOnly(id)
      : resolveSessionPathAtPath(id, requestedSessionPath);
    if (!resolvedPath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    const readSnapshot = await getSessionReadSnapshotAsync(resolvedPath);
    const filePath = readSnapshot.path;
    const searchParams = new URL(req.url).searchParams;
    const hasLeafIdParam = searchParams.has("leafId");
    const rawLeafIdParam = searchParams.get("leafId");
    const leafIdParam = hasLeafIdParam && rawLeafIdParam?.trim() === "" ? null : rawLeafIdParam?.trim() || null;
    const metadataOnly = searchParams.get("metadataOnly") === "1";
    const entries = readSnapshot.entries;
    const leafId = hasLeafIdParam ? leafIdParam : readSnapshot.leafId;
    // Snapshot-derived projections are stable; timing and project state remain live below.
    const projection = detailProjection(readSnapshot);
    const { tree, stats } = projection;
    // SAFETY: SDK and Reader share the persisted SessionEntry wire shape; read-only branch projection only inspects standard entry fields.
    const branchEntries = leafId === readSnapshot.leafId
      ? (getSessionReadBranch(readSnapshot) as unknown as SessionEntry[])
      : getSessionBranchEntries(entries as never, leafId);
    if (metadataOnly) {
      const settings = getSessionBranchSettings(entries as never, leafId, branchEntries);
      return NextResponse.json({
        sessionId: id,
        filePath,
        info: null,
        leafId,
        tree,
        context: { messages: [], entryIds: [], thinkingLevel: settings.thinkingLevel, model: settings.model },
        stats: {
          ...stats,
          sessionId: id,
          sessionFile: filePath,
          sessionName: readSnapshot.name,
          // Metadata is intentionally not Reader's priced mainCost. Keep the
          // producer-side file cost out of this first paint snapshot.
          cost: 0,
          costStatus: "unavailable",
          costState: "loading",
          statsSource: "reader-file",
          statsScope: "Reader persisted session file; excludes child sessions and Reader-priced total",
        },
        contextUsage: await readSessionContextUsageFromFile(filePath, leafId, readSnapshot),
        questionAnalysisJobs: getQuestionAnalysisJobsForBranch(entries as never, leafId, branchEntries),
        questionDraftViews: getQuestionDraftViewsForBranch(entries as never, leafId, branchEntries),
        metadataOnly: true,
        snapshotRevision: computeSessionRevision({
          filePath,
          sourceId: "disk",
          entryCount: entries.length,
          latestEntryId: (entries[entries.length - 1] as { id?: string } | undefined)?.id ?? null,
          leafId: leafId ?? null,
        }),
        fastMode: readSessionFastMode(entries as never),
        // Timing reads the persisted session, so it is available whether or not a runtime is live.
        timing: await loadSessionTiming({
          filePath,
          header: readSnapshot.header,
          branch: branchEntries as never,
          entries: entries as never,
        }),
      });
    }
    const deferThinking = searchParams.has("deferThinking");
    const deferToolResultImages = searchParams.has("deferMedia");
    const deferToolResultText = searchParams.has("deferToolResultText");
    const before = searchParams.get("before")?.trim() || null;
    const rawTail = Number(searchParams.get("tail"));
    const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
    const pageKey = JSON.stringify([id, leafId, tail, deferThinking, deferToolResultImages, deferToolResultText]);
    let page = projection.page;
    if (!page || page.key !== pageKey) {
      const context = buildSessionContext(entries as never, leafId, {
        deferThinking,
        deferToolResultImages,
        deferToolResultText,
        tail,
        sessionId: id,
      });
      page = { key: pageKey, context, history: buildSessionHistoryInfo(entries as never, leafId, context) };
      projection.page = page;
    }
    const { context, history } = page;
    const questionAnalysisJobs = getQuestionAnalysisJobsForBranch(entries as never, leafId, branchEntries);
    const questionDraftViews = getQuestionDraftViewsForBranch(entries as never, leafId, branchEntries);
    const header = readSnapshot.header;
    const timing = await loadSessionTiming({
      filePath,
      header,
      branch: branchEntries as never,
      entries: entries as never,
    });
    let modified = header?.timestamp ?? new Date().toISOString();
    try { modified = statSync(filePath).mtime.toISOString(); } catch { /* use header timestamp */ }
    const effectiveParentPath = resolveEffectiveParentSessionPath(filePath, header?.parentSession);
    const parentSessionId = effectiveParentPath
      ? (resolveParentSessionIdReadOnly(effectiveParentPath) ?? await resolveSessionIdByPath(effectiveParentPath))
      : undefined;
    const firstMessage = context.messages.find((m) => m.role === "user")
      ? (() => {
          const msg = context.messages.find((m) => m.role === "user")!;
          const c = (msg as { content: unknown }).content;
          return typeof c === "string" ? c : (Array.isArray(c) ? (c.find((b: { type: string }) => b.type === "text") as { text: string } | undefined)?.text ?? "" : "") || "(no messages)";
        })()
      : firstSessionControlDisplayText(branchEntries) ?? "(no messages)";
    const subagentRun = readSubagentRun(entries as never, id, filePath);
    const sideRelation = subagentRun ? null : readSideRelation(entries as never);
    const piSubagentRelation = (!subagentRun && !sideRelation)
      ? detectPiSubagentRelation(filePath, firstMessage, effectiveParentPath, parentSessionId, entries as never)
      : undefined;
    const fork = forkRelation(header?.parentSession, parentSessionId);
    const subagentRelation = subagentRun
      ? {
          kind: "subagent" as const,
          parentSessionId: subagentRun.parentSessionId,
          profile: subagentRun.profile,
          description: subagentRun.description,
          ...(subagentRun.model ? { model: subagentRun.model } : {}),
          status: subagentRun.status,
        }
      : piSubagentRelation;
    const info = header ? {
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name: readSnapshot.name,
      created: header.timestamp,
      modified,
      messageCount: stats.totalMessages,
      firstMessage,
      parentSessionId,
      ...(subagentRelation ? {
        relation: subagentRelation,
      } : sideRelation ? {
        relation: { kind: "side" as const, parentSessionId: sideRelation.parentSessionId },
        sideFirstEntryId: sideFirstMessageEntryId(entries as never),
        sideMessageCount: sideUserMessageCount(entries as never),
      } : fork ? { relation: fork } : {}),
      // SAFETY: header may include Reader-specific extension fields
      contextSourceSessionId: (header as unknown as ReaderSessionHeader | null)?.contextSourceSessionId,
      transient: !filePath || !existsSync(filePath),
    } : null;

    const hydratedInfo = info
      ? applySubprojectAssignments(await attachSessionProjectInfo([info]))[0]
      : null;
    return NextResponse.json({
      sessionId: id,
      filePath,
      info: hydratedInfo,
      leafId,
      tree,
      context,
      stats,
      questionAnalysisJobs,
      questionDraftViews,
      history,
      // Opaque freshness token for the client view cache. A switch back to an
      // unchanged session can then reuse what is already loaded instead of
      // flashing an empty transcript and re-rendering the bounded page.
      snapshotRevision: computeSessionRevision({
        filePath,
        sourceId: "disk",
        entryCount: entries.length,
        latestEntryId: (entries[entries.length - 1] as { id?: string } | undefined)?.id ?? null,
        leafId: leafId ?? null,
      }),
      fastMode: readSessionFastMode(entries as never),
      // Per-turn timing grows with the whole branch; a transcript page carries only its own turns.
      timing: windowSessionTiming(timing, context.entryIds),
      tail: tail ?? null,
      before: before ?? null,
    });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
    return NextResponse.json({ error: String(error), ...(code ? { code } : {}) }, { status: code === "session_inventory_changed" || code === "session_path_selection_changed" ? 409 : 500 });
  }
}

// PATCH /api/sessions/[id]  body: { name: string }
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  let releaseRename: (() => void) | undefined;
  try {
    const { name } = await req.json() as { name?: string };
    if (typeof name !== "string") {
      return NextResponse.json({ error: "name is required" }, { status: 400 });
    }
    // The live path and the cold path must agree on what a name is; an empty
    // rename is rejected here so it cannot clear a title on one path only.
    const trimmedName = name.trim();
    if (!trimmedName) {
      return NextResponse.json({ error: "Session name cannot be empty" }, { status: 400 });
    }
    const localOnly = new URL(req.url).searchParams.get("local") === "1";
    const live = getRpcSession(id);
    const livePath = live?.sessionFile || live?.inner?.sessionManager?.getSessionFile?.() || "";
    if (live?.isAlive()) {
      // Live runtimes already hold a shared lifecycle lease for their extension
      // guards; a shared lease lets the RPC-owned write proceed without racing
      // archive moves. An exclusive lease here rejects every running session.
      releaseRename = acquireSessionLifecycleLease(getPiSessionRoots().agentDir, id, "shared");
      await assertArchiveRuntimeAllowed(id, livePath);
      // A runtime that is already shutting down must finish first, otherwise
      // this write races the teardown of the SessionManager that owns the transcript.
      if (live.isShuttingDown?.()) {
        await live.waitUntilDisposed?.();
        releaseRename();
        releaseRename = undefined;
      } else {
        await live.send({ type: "set_session_name", name: trimmedName });
        invalidateSessionListCache({ contentOnly: true });
        emitActivityEvent({ kind: "session", sessionId: id });
        return NextResponse.json({ protocol: 1, sessionId: id, ok: true });
      }
    }
    if (!localOnly) {
      const sibling = await renameSiblingSession(id, trimmedName);
      if (sibling) return NextResponse.json(sibling);
    }
    releaseRename = acquireSessionLifecycleLease(getPiSessionRoots().agentDir, id, "exclusive");
    const knownPath = livePath || await resolveSessionPath(id) || "";
    await assertArchiveRuntimeAllowed(id, knownPath);
    const filePath = knownPath;
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    // A cold rename writes the transcript file, so it needs the same physical
    // ownership a runtime takes. Without it, another Reader that is starting
    // this session can append a different leaf and one of the two names wins
    // silently. Imported here so a metadata-only GET never loads runtime
    // ownership machinery.
    const { acquireSessionRuntimeOwnership } = await import("@/lib/session-runtime-ownership");
    let ownership: ReturnType<typeof acquireSessionRuntimeOwnership>;
    try {
      ownership = acquireSessionRuntimeOwnership(filePath);
    } catch (error) {
      if ((error as { code?: unknown }).code === "session_runtime_owned") {
        return NextResponse.json({ error: (error as Error).message }, { status: 409 });
      }
      throw error;
    }
    try {
      const sm = SessionManager.open(filePath);
      sm.appendSessionInfo(trimmedName);
      const SESSION_TITLE_SOURCE_CUSTOM_TYPE = "pi-web:session-title-source";
      sm.appendCustomEntry(SESSION_TITLE_SOURCE_CUSTOM_TYPE, {
        version: 1,
        source: "manual",
        title: trimmedName,
      });
    } finally {
      ownership.release();
    }
    invalidateSessionListCache({ contentOnly: true, archived: sessionPathKey(filePath).startsWith(sessionPathKey(getPiSessionRoots().archivedSessionsDir) + sep) });
    emitActivityEvent({ kind: "session", sessionId: id });
    return NextResponse.json({ protocol: 1, sessionId: id, ok: true });
  } catch (error) {
    const code = (error as { code?: string }).code;
    return NextResponse.json({ error: String(error), ...(code ? { code } : {}) }, { status: code === "ELOCKED" || code === "session_archive_pending" ? 409 : 500 });
  } finally { releaseRename?.(); }
}

// DELETE /api/sessions/[id]
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const rpc = getRpcSession(id);
    const live = rpc?.isAlive() ? rpc : undefined;
    const resolvedPath = live ? null : await resolveSessionPath(id);
    const filePath = live?.sessionFile
      || live?.inner?.sessionManager?.getSessionFile?.()
      || resolvedPath
      || "";
    if (filePath) {
      const bundleRoot = resolvePiSubagentBundleRoot(filePath, getPiSessionRoots());
      if (resolve(bundleRoot) !== resolve(filePath) || (existsSync(filePath) && readNativeSubagentOwner(filePath))) {
        return NextResponse.json({
          error: "Subagent sessions belong to the parent session bundle; move the parent session instead",
          code: "session_child_lifecycle_requires_parent",
          parentPath: bundleRoot,
        }, { status: 409 });
      }
    }
    const hasPersistedFile = Boolean(filePath && existsSync(filePath));

    // A runtime-only draft has no transcript to move. Preserve its local
    // cleanup path; persisted sessions use the same durable move coordinator
    // as archive, with deleted_sessions as the destination.
    if (!live && !hasPersistedFile) {
      const orphanAssignment = assignmentForSession(id);
      if (orphanAssignment) {
        const assignmentError = await mutateSessionAssignment(req, id, orphanAssignment.projectKey, null);
        if (assignmentError) return assignmentError;
      }
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    const operationId = new URL(req.url).searchParams.get("operationId")?.trim() || randomUUID();
    const headers = new Headers(req.headers);
    // Keep the external authority for proxied same-origin admission checks.
    if (!headers.has("host")) headers.set("host", new URL(req.url).host);
    headers.set("content-type", "application/json");
    headers.delete("content-length");
    const continueDelete = async (allowReaderOwnedRecentWrite: boolean) => {
      const admission = await admitSessionMove(new Request(new URL("/api/session-archive-intents", req.url), {
        method: "POST",
        headers,
        body: JSON.stringify({ operationId, sessionId: id, destination: "delete", allowReaderOwnedRecentWrite }),
      }));
      const body = await admission.json().catch(() => null) as { intent?: { operationId?: unknown; deviceId?: unknown; phase?: unknown } } | null;
      if (!admission.ok) return NextResponse.json(body ?? { error: `HTTP ${admission.status}` }, { status: admission.status });
      if (body?.intent?.phase === "completed" && typeof body.intent.deviceId === "string") {
        const completed = readArchiveIntent(operationId, body.intent.deviceId);
        return NextResponse.json({ ok: true, deleted: true, operationId, path: completed?.manifest?.targetPath }, { status: 200 });
      }
      if (admission.status === 202 && body?.intent?.operationId === operationId && typeof body.intent.deviceId === "string" && body.intent.phase === "waiting") {
        try { await advanceArchiveIntent(body.intent.deviceId, operationId); } catch { /* the durable intent remains available for recovery */ }
      }
      const latest = typeof body?.intent?.deviceId === "string" ? readArchiveIntent(operationId, body.intent.deviceId) : null;
      if (latest?.phase === "completed") {
        return NextResponse.json({ ok: true, deleted: true, operationId, path: latest.manifest?.targetPath }, { status: 200 });
      }
      return NextResponse.json({ ok: true, accepted: true, operationId, intent: latest ? projectSessionMoveIntent(latest) : body?.intent ?? null }, { status: admission.status === 200 ? 200 : 202 });
    };

    if (!hasPersistedFile) {
      await assertArchiveRuntimeAllowed(id, filePath);
      await closeIdleSession(id, filePath);
      if (!existsSync(filePath)) {
        clearSessionHidden(id);
        setFavorite(id, false);
        setSessionCategory(id, null);
        invalidateSessionReadCache(filePath);
        invalidateSessionPathCache(id);
        invalidateSessionListCache();
        clearSessionCaches(id);
        emitActivityEvent({ kind: "session", sessionId: id });
        return NextResponse.json({ ok: true, deleted: true });
      }
      // A draft can create its first transcript during shutdown; hand it to the
      // same durable move coordinator while allowing that Reader-owned write.
      return continueDelete(true);
    }

    return continueDelete(false);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ELOCKED" || code === "session_busy" || code === "session_archive_pending") return NextResponse.json({ error: String(error), code }, { status: 409 });
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
