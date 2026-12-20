import { NextResponse } from "next/server";
import { existsSync, lstatSync, readFileSync, statSync, utimesSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readJsonWithinLimit } from "@/lib/request-body";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { assertArchiveRuntimeAllowed } from "@/lib/session-archive-admission";
import {
  attachSessionProjectInfo,
  invalidateSessionListCache,
  publishSessionBundleMove,
  readSessionHeader,
  readSessionInfoReadOnly,
  resolveSessionPath,
  sessionDirectoryForCwd,
  SessionPathConflictError,
} from "@/lib/session-reader";
import {
  getPiSessionRoots,
  isSessionFileRecentlyChanged,
  listSideSessionFiles,
  movePiSessionFileToPath,
  readNativeSubagentOwner,
  readSessionArchiveMembers,
  readSessionId,
  rewriteSessionCwd,
  SessionArchiveConflictError,
} from "@/lib/session-archive";
import { resolvePiSubagentBundleRoot } from "@/lib/session-child-tree";
import { getRpcSession } from "@/lib/rpc-manager";
import { closeIdleSession } from "@/lib/session-close";
import { controlSiblingSession } from "@/lib/session-channel-control";
import { acquireSessionLifecycleLease, acquireSessionStorageTransition } from "@/bin/session-lifecycle-lease.cjs";
import { acquireStateWriteLock } from "@/lib/state-file-transaction";
import { emitActivityEvent } from "@/lib/activity-events";
import { clearSessionCaches } from "@/lib/session-caches";
import { applySubprojectAssignments, setSubprojectForSessions } from "@/lib/subproject-state";
import { projectIdentityKey } from "@/lib/project-identity";
import { resolveProject } from "@/lib/worktree";
import { writePrivateFileAtomicSync } from "@/lib/atomic-file";
import type { SessionInfo } from "@/lib/types";

function isPathInside(filePath: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(filePath));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function restoreFile(filePath: string, content: string, mode: number, atime: Date, mtime: Date): void {
  writePrivateFileAtomicSync(filePath, content, mode);
  utimesSync(filePath, atime, mtime);
}

/** Move one idle local parent session to another project without starting it. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isApiRequestAllowed(req) || !hasJsonContentType(req)) {
    return NextResponse.json({ error: "Request denied" }, { status: 403 });
  }

  try {
    const body = await readJsonWithinLimit(req, 16 * 1024).catch(() => null) as { targetCwd?: unknown } | null;
    if (!body || typeof body.targetCwd !== "string" || !body.targetCwd.trim()) {
      return NextResponse.json({ error: "targetCwd is required" }, { status: 400 });
    }

    const targetCwd = resolve(body.targetCwd.trim());
    let targetStat;
    try {
      targetStat = statSync(targetCwd);
    } catch {
      return NextResponse.json({ error: "Target project directory does not exist", code: "project_not_found" }, { status: 400 });
    }
    if (!targetStat.isDirectory()) {
      return NextResponse.json({ error: "Target project path is not a directory", code: "project_not_directory" }, { status: 400 });
    }

    const source = await resolveSessionPath(id);
    if (!source) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    const roots = getPiSessionRoots();
    const sourceLifecycleRoot = [roots.sessionsDir, roots.archivedSessionsDir]
      .find((root) => isPathInside(source, root));
    if (!sourceLifecycleRoot) {
      return NextResponse.json({ error: "Deleted sessions cannot be moved between projects", code: "session_deleted_move_forbidden" }, { status: 409 });
    }

    await assertArchiveRuntimeAllowed(id, source);
    const bundleRoot = resolvePiSubagentBundleRoot(source, roots);
    if (resolve(bundleRoot) !== resolve(source) || readNativeSubagentOwner(source)) {
      return NextResponse.json({
        error: "Subagent sessions belong to the parent session bundle; move the parent session instead",
        code: "session_child_lifecycle_requires_parent",
      }, { status: 409 });
    }

    const header = readSessionHeader(source);
    const sourceCwd = typeof header?.cwd === "string" && header.cwd.trim() ? header.cwd : "";
    if (!sourceCwd) {
      return NextResponse.json({ error: "Session project is unknown", code: "session_project_unknown" }, { status: 409 });
    }
    const sourceProject = await resolveProject(sourceCwd);
    const targetProject = await resolveProject(targetCwd);
    if (projectIdentityKey(sourceProject.projectRoot) === projectIdentityKey(targetProject.projectRoot)) {
      return NextResponse.json({ error: "Target directory belongs to the same project", code: "project_same" }, { status: 409 });
    }

    const bundleId = readSessionId(source);
    if (bundleId !== id) throw new SessionArchiveConflictError("Session identity changed before project move");
    const sourceInfo = await readSessionInfoReadOnly(bundleId).catch(() => null);
    const targetProjectDir = sessionDirectoryForCwd(targetCwd);
    const targetParent = join(sourceLifecycleRoot, basename(targetProjectDir), basename(source));
    if (resolve(targetParent) === resolve(source)) {
      return NextResponse.json({ error: "Session is already in the target project", code: "project_same" }, { status: 409 });
    }

    const sourceIsActive = isPathInside(source, roots.sessionsDir);
    const hadRuntime = getRpcSession(bundleId)?.isAlive() === true;
    let sibling: Awaited<ReturnType<typeof controlSiblingSession>> | undefined;
    if (sourceIsActive) {
      await closeIdleSession(bundleId, source);
      sibling = await controlSiblingSession(bundleId, "shutdown");
    }
    if ((!hadRuntime && sibling?.hadRuntime !== true) && isSessionFileRecentlyChanged(source)) {
      return NextResponse.json({
        error: "Session was modified recently; close the other Pi instance before moving",
        code: "session_recently_modified",
      }, { status: 409 });
    }

    const sidePaths = listSideSessionFiles(source, bundleId);
    for (const sidePath of sidePaths) {
      const targetSidePath = join(dirname(targetParent), basename(sidePath));
      if (existsSync(targetSidePath)) throw new SessionArchiveConflictError("Target project already contains a Side session with this name");
      const sideId = readSessionId(sidePath);
      if (!sideId || sideId === bundleId) throw new SessionArchiveConflictError("Side session identity is unavailable");
      const sideHadRuntime = getRpcSession(sideId)?.isAlive() === true;
      let sideSibling: Awaited<ReturnType<typeof controlSiblingSession>> | undefined;
      if (sourceIsActive) {
        await closeIdleSession(sideId, sidePath);
        sideSibling = await controlSiblingSession(sideId, "shutdown");
      }
      if ((!sideHadRuntime && sideSibling?.hadRuntime !== true) && isSessionFileRecentlyChanged(sidePath)) {
        return NextResponse.json({
          error: "Side session was modified recently; close the other Pi instance before moving",
          code: "session_recently_modified",
        }, { status: 409 });
      }
    }

    const releases: Array<() => void> = [];
    let moved = false;
    let moveCommitted = false;
    let cwdRewritten = false;
    const originalContent = readFileSync(source, "utf8");
    const originalStat = lstatSync(source);
    try {
      releases.push(acquireSessionStorageTransition(roots.agentDir));
      await assertArchiveRuntimeAllowed(bundleId, source);
      const oldMembers = readSessionArchiveMembers(source, bundleId);
      const targetMembers = readSessionArchiveMembers(targetParent, bundleId);
      if (!oldMembers.has(source)) throw new SessionArchiveConflictError("Session moved before its project move lock was acquired");
      if (targetMembers.size) throw new SessionArchiveConflictError("Target project already contains a session bundle with this path");
      const sessionIds = new Set(oldMembers.values());
      if (sessionIds.size !== oldMembers.size) throw new SessionArchiveConflictError("Session bundle has duplicate identities");
      const lockFiles = new Set([...oldMembers.keys(), ...targetMembers.keys()]);
      for (const sessionId of [...sessionIds].sort()) {
        if (sessionId !== bundleId) releases.push(acquireSessionLifecycleLease(roots.agentDir, sessionId, "exclusive"));
      }
      for (const file of lockFiles) releases.push(acquireStateWriteLock(file));
      const recentMember = [...oldMembers].find(([file, memberId]) =>
        (memberId !== bundleId || (!hadRuntime && sibling?.hadRuntime !== true)) && isSessionFileRecentlyChanged(file));
      if (recentMember) {
        return NextResponse.json({ error: "Session bundle was modified recently; close the other Pi instance before moving", code: "session_recently_modified" }, { status: 409 });
      }

      cwdRewritten = rewriteSessionCwd(source, targetCwd);
      const movedPath = movePiSessionFileToPath(source, targetParent, true);
      if (resolve(movedPath) !== resolve(targetParent)) throw new SessionArchiveConflictError("Session moved to an unexpected project path");
      moved = true;

      const remainingSourceMembers = readSessionArchiveMembers(source, bundleId);
      const nextMembers = readSessionArchiveMembers(targetParent, bundleId);
      if (remainingSourceMembers.size || nextMembers.size !== oldMembers.size) {
        throw new SessionArchiveConflictError("Complete session bundle project move could not be verified");
      }
      const targetPathById = new Map([...nextMembers].map(([path, memberId]) => [memberId, path]));
      const publishedMembers = [...oldMembers].map(([oldPath, memberId]) => {
        const path = targetPathById.get(memberId);
        if (!path) throw new SessionArchiveConflictError(`Moved session member is missing: ${memberId}`);
        return { id: memberId, oldPath, path };
      });
      if (readSessionHeader(targetParent)?.cwd !== targetCwd) {
        throw new SessionArchiveConflictError("Moved session CWD does not match the target project");
      }
      moveCommitted = true;
      try {
        publishSessionBundleMove(publishedMembers);
      } catch (error) {
        console.error("Failed to publish session bundle project move:", error);
      }
      try {
        setSubprojectForSessions(projectIdentityKey(sourceProject.projectRoot), [...sessionIds], null);
      } catch (error) {
        console.error("Failed to clear subproject assignments after project move:", error);
      }
      try {
        for (const sessionId of sessionIds) clearSessionCaches(sessionId);
        invalidateSessionListCache();
        emitActivityEvent({ kind: "session", sessionId: bundleId });
      } catch (error) {
        console.error("Failed to refresh session caches after project move:", error);
      }

      let session: SessionInfo | undefined;
      try {
        const nextInfo = await readSessionInfoReadOnly(bundleId);
        const attached = nextInfo ? (await attachSessionProjectInfo([nextInfo]))[0] : undefined;
        session = attached ? applySubprojectAssignments([attached])[0] : undefined;
      } catch (error) {
        console.error("Failed to read moved session metadata:", error);
      }
      if (!session && sourceInfo) {
        session = {
          ...sourceInfo,
          path: targetParent,
          cwd: targetCwd,
          projectRoot: targetProject.projectRoot,
          projectKey: projectIdentityKey(targetProject.projectRoot),
          isGit: targetProject.isGit,
          ...(targetProject.branch ? { branch: targetProject.branch } : {}),
          ...(targetProject.worktreePath ? { worktreePath: targetProject.worktreePath } : {}),
          isWorktree: targetProject.isWorktree,
          subprojectId: undefined,
        };
      }
      return NextResponse.json({
        ok: true,
        sessionId: bundleId,
        sourcePath: source,
        path: targetParent,
        cwd: targetCwd,
        projectRoot: targetProject.projectRoot,
        projectKey: projectIdentityKey(targetProject.projectRoot),
        movedSessionIds: [...sessionIds],
        executionClosed: hadRuntime || sibling?.hadRuntime === true,
        ...(session ? { session } : {}),
      });
    } catch (error) {
      const restoreErrors: string[] = [];
      try {
        if (!moveCommitted && moved && existsSync(targetParent)) {
          restoreFile(targetParent, originalContent, originalStat.mode & 0o777, originalStat.atime, originalStat.mtime);
          movePiSessionFileToPath(targetParent, source, true);
        } else if (!moveCommitted && cwdRewritten && existsSync(source)) {
          restoreFile(source, originalContent, originalStat.mode & 0o777, originalStat.atime, originalStat.mtime);
        }
      } catch (restoreError) {
        restoreErrors.push(String(restoreError));
      }
      if (restoreErrors.length) {
        throw new SessionArchiveConflictError(`Project move failed and rollback was incomplete: ${String(error)}; ${restoreErrors.join("; ")}`);
      }
      throw error;
    } finally {
      for (const release of releases.reverse()) release();
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (error instanceof SessionArchiveConflictError || error instanceof SessionPathConflictError
      || code === "session_busy" || code === "ELOCKED" || code === "session_runtime_owned"
      || code === "session_archive_pending" || code === "session_recently_modified"
      || code === "project_same" || code === "session_deleted_move_forbidden") {
      return NextResponse.json({ error: String(error), code }, { status: 409 });
    }
    return NextResponse.json({ error: String(error) }, { status: 503 });
  }
}
