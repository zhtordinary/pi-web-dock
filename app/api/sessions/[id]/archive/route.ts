import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { POST as admitArchive } from "@/app/api/session-archive-intents/route";
import { readJsonWithinLimit } from "@/lib/request-body";
import { assertArchiveRuntimeAllowed } from "@/lib/session-archive-admission";
import { publishSessionBundleMove, resolveSessionPath, SessionPathConflictError } from "@/lib/session-reader";
import { getPiSessionRoots, isSessionFileRecentlyChanged, listSideSessionFiles, movePiSessionFile, readNativeSubagentOwner, readSessionId, readSessionArchiveMembers, SessionArchiveConflictError, setTokenMonitorArchivedFlag, verifySessionMove } from "@/lib/session-archive";
import { acquireSessionLifecycleLease, acquireSessionStorageTransition } from "@/bin/session-lifecycle-lease.cjs";
import { resolvePiSubagentBundleRoot } from "@/lib/session-child-tree";
import { getRpcSession } from "@/lib/rpc-manager";
import { closeIdleSession } from "@/lib/session-close";
import { controlSiblingSession } from "@/lib/session-channel-control";
import { acquireStateWriteLock } from "@/lib/state-file-transaction";
import { emitActivityEvent } from "@/lib/activity-events";
import { clearSessionHidden } from "@/lib/hidden-state";
import { setFavorite } from "@/lib/favorite-state";
import { setSessionCategory } from "@/lib/session-category-state";
import { clearSessionCaches } from "@/lib/session-caches";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { isAbsolute, join, relative, resolve, sep } from "path";

function isPathInside(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Archive is an idle, exclusive file transition; it never starts or aborts work.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isApiRequestAllowed(req) || !hasJsonContentType(req)) return NextResponse.json({ error: "Request denied" }, { status: 403 });
  let releaseRestore: (() => void) | undefined;
  try {
    let body: { archived?: boolean; operationId?: string };
    try {
      body = await readJsonWithinLimit(req, 16 * 1024) as typeof body;
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid request");
    } catch { return NextResponse.json({ error: "Invalid archive request" }, { status: 400 }); }
    const archived = body.archived !== false;
    if (archived) {
      const headers = new Headers(req.headers);
      headers.delete("content-length");
      return admitArchive(new Request(req.url, { method: "POST", headers, body: JSON.stringify({
        sessionId: id, operationId: body.operationId ?? randomUUID(),
      }) }));
    }
    const restoring = !archived;
    const sourceArchived = restoring;
    const requestedSource = await resolveSessionPath(id, { archived: sourceArchived });
    const requestedTarget = requestedSource ? null : await resolveSessionPath(id, { archived });
    const requestedPath = requestedSource ?? requestedTarget;
    if (!requestedPath) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    await assertArchiveRuntimeAllowed(id, requestedPath);

    const roots = getPiSessionRoots();
    const bundleRoot = resolvePiSubagentBundleRoot(requestedPath, roots);
    if (resolve(bundleRoot) !== resolve(requestedPath) || readNativeSubagentOwner(requestedPath)) {
      return NextResponse.json({
        error: "Subagent sessions belong to the parent session bundle; archive or restore the parent session instead",
        code: "session_child_lifecycle_requires_parent",
      }, { status: 409 });
    }
    const sourceRoot = archived ? roots.sessionsDir : roots.archivedSessionsDir;
    const targetRoot = archived ? roots.archivedSessionsDir : roots.sessionsDir;
    const alreadyAt = isPathInside(bundleRoot, targetRoot);
    const source = bundleRoot;
    if (!alreadyAt && !isPathInside(source, sourceRoot)) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    const bundleId = readSessionId(source);
    if (bundleId !== id) throw new SessionArchiveConflictError("Session identity changed before archiving");
    releaseRestore = acquireSessionLifecycleLease(roots.agentDir, bundleId, "exclusive");
    await assertArchiveRuntimeAllowed(bundleId, source);
    const oldParent = alreadyAt ? join(sourceRoot, relative(targetRoot, source)) : source;
    const targetParent = alreadyAt ? source : join(targetRoot, relative(sourceRoot, source));
    const readSides = () => [...new Set([
      ...listSideSessionFiles(oldParent, bundleId),
      ...listSideSessionFiles(targetParent, bundleId),
    ])].sort();
    const sidePaths = readSides();
    const hadRuntime = !restoring && getRpcSession(bundleId)?.isAlive() === true;
    let sibling: Awaited<ReturnType<typeof controlSiblingSession>> | undefined;
    if (!restoring) {
      await closeIdleSession(bundleId, source);
      sibling = await controlSiblingSession(bundleId, "shutdown");
    }
    if (!alreadyAt && (restoring || (!hadRuntime && sibling?.hadRuntime !== true)) && isSessionFileRecentlyChanged(source)) {
      return NextResponse.json({ error: "Session was modified recently; close the other Pi instance before archiving", code: "session_recently_modified" }, { status: 409 });
    }
    for (const sidePath of sidePaths) {
      const sideId = readSessionId(sidePath);
      if (!sideId || sideId === bundleId) throw new SessionArchiveConflictError("Side session identity is unavailable");
      const sideHadRuntime = !restoring && getRpcSession(sideId)?.isAlive() === true;
      let sideSibling: Awaited<ReturnType<typeof controlSiblingSession>> | undefined;
      if (!restoring) {
        await closeIdleSession(sideId, sidePath);
        sideSibling = await controlSiblingSession(sideId, "shutdown");
      }
      if ((restoring || (!sideHadRuntime && sideSibling?.hadRuntime !== true)) && isSessionFileRecentlyChanged(sidePath)) {
        return NextResponse.json({ error: "Side session was modified recently; close the other Pi instance before archiving", code: "session_recently_modified" }, { status: 409 });
      }
    }
    // Runtime creation holds this same crash-released mutex until SDK disposal.
    const releases: Array<() => void> = [];
    try {
      releases.push(acquireSessionStorageTransition(roots.agentDir));
      await assertArchiveRuntimeAllowed(bundleId, source);
      if (JSON.stringify(readSides()) !== JSON.stringify(sidePaths)) {
        throw new SessionArchiveConflictError("Side session family changed; retry the operation");
      }
      const oldMembers = readSessionArchiveMembers(oldParent, bundleId);
      const targetMembers = readSessionArchiveMembers(targetParent, bundleId);
      if (!(alreadyAt ? targetMembers : oldMembers).has(source)) {
        throw new SessionArchiveConflictError("Session moved before its lifecycle lock was acquired");
      }
      const lockFiles = new Set([...oldMembers.keys(), ...targetMembers.keys()]);
      if (!alreadyAt && sibling?.hadRuntime !== true) {
        const recentFile = [...lockFiles].find(isSessionFileRecentlyChanged);
        if (recentFile) {
          return NextResponse.json({ error: "Session bundle was modified recently; close the other Pi instance before archiving", code: "session_recently_modified", path: recentFile }, { status: 409 });
        }
      }
      const expected = new Map([...targetMembers].map(([path, id]) => [path, { id, oldPath: path, path }]));
      for (const [oldPath, id] of oldMembers) {
        const path = join(targetRoot, relative(sourceRoot, oldPath));
        if (expected.has(path) && expected.get(path)?.id !== id) throw new SessionArchiveConflictError("Session bundle target belongs to another session");
        expected.set(path, { id, oldPath, path });
      }
      const sessionIds = new Set([...expected.values()].map(({ id }) => id));
      if (sessionIds.size !== expected.size) throw new SessionArchiveConflictError("Session bundle has duplicate identities");
      for (const sessionId of [...sessionIds].sort()) {
        if (sessionId !== bundleId) releases.push(acquireSessionLifecycleLease(roots.agentDir, sessionId, "exclusive"));
      }
      for (const file of lockFiles) releases.push(acquireStateWriteLock(file));
      if (oldMembers.size) {
        const moved = movePiSessionFile(source, archived);
        if (resolve(moved) !== resolve(targetParent)) throw new SessionArchiveConflictError("Session moved to an unexpected path");
        if (!alreadyAt) verifySessionMove(oldParent, targetParent);
      }
      const target = readSessionArchiveMembers(targetParent, bundleId);
      if (readSessionArchiveMembers(oldParent, bundleId).size || target.size !== expected.size
        || [...expected.values()].some(({ path, id }) => target.get(path) !== id)) {
        throw new SessionArchiveConflictError("Complete session bundle move could not be verified");
      }
      if (oldMembers.size) publishSessionBundleMove([...expected.values()]);
      setTokenMonitorArchivedFlag(targetParent, archived);
      for (const sidePath of listSideSessionFiles(targetParent, bundleId)) setTokenMonitorArchivedFlag(sidePath, archived);
      if (restoring) {
        for (const sessionId of sessionIds) {
          clearSessionHidden(sessionId);
          setFavorite(sessionId, false);
          setSessionCategory(sessionId, null);
        }
      }
      for (const sessionId of sessionIds) clearSessionCaches(sessionId);
      if (oldMembers.size) emitActivityEvent({ kind: "session", sessionId: bundleId });
      return NextResponse.json({ ok: true, archived, path: targetParent, ...(alreadyAt ? { already: true } : {}), executionClosed: !restoring });
    } finally { for (const release of releases.reverse()) release(); }
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (error instanceof SessionArchiveConflictError || error instanceof SessionPathConflictError
      || code === "session_busy" || code === "ELOCKED" || code === "session_runtime_owned" || code === "session_archive_pending") {
      return NextResponse.json({ error: String(error), code }, { status: 409 });
    }
    return NextResponse.json({ error: String(error) }, { status: 503 });
  } finally { releaseRestore?.(); }
}
