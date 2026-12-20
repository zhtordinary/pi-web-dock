import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { acquireSessionLifecycleLease, acquireSessionStorageTransition } from "../bin/session-lifecycle-lease.cjs";
import { acquireStateWriteLock } from "./state-file-transaction";
import { clearSessionHidden } from "./hidden-state";
import { setFavorite } from "./favorite-state";
import { setSessionCategory } from "./session-category-state";
import { getPiSessionRoots, isSessionFileRecentlyChanged, listSideSessionFiles, movePiSessionFile, movePiSessionToDeleted, readSessionId, sessionFileWriteGuardRemainingMs, setTokenMonitorArchivedFlag, setTokenMonitorDeletedFlag, syncSessionMoveManifest, verifySessionMoveManifest } from "./session-archive";
import { invalidateSessionPathCache, publishSessionBundleMove } from "./session-reader";
import { invalidateSessionReadCache } from "./session-read-cache";
import { clearSessionCaches } from "./session-caches";
import { emitActivityEvent } from "./activity-events";
import { readArchiveIntent, sessionMoveDestination, transitionArchiveIntent, type ArchiveIntent, type ArchiveIntentManifest } from "./session-archive-intent";

export interface ArchiveRecoveryResult {
  intent: ArchiveIntent;
  action: "completed" | "blocked" | "deferred";
}

function isTransientLockError(error: unknown): boolean {
  const err = error as { code?: unknown; errcode?: unknown } | null;
  return err?.code === "ELOCKED" || err?.errcode === 5 || err?.errcode === 6;
}

function pathInside(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function confinedManifest(manifest: ArchiveIntentManifest, roots: ReturnType<typeof getPiSessionRoots>): boolean {
  const destination = manifest.destination ?? "archive";
  const sourceRoot = destination === "delete" && pathInside(manifest.sourcePath, roots.archivedSessionsDir)
    ? roots.archivedSessionsDir
    : roots.sessionsDir;
  const targetRoot = destination === "delete" ? roots.deletedSessionsDir : roots.archivedSessionsDir;
  const valid = (source: string, target: string) => {
    const rel = relative(resolve(sourceRoot), resolve(source));
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
      && resolve(target) === resolve(join(targetRoot, rel));
  };
  return valid(manifest.sourcePath, manifest.targetPath)
    && manifest.members.every((member) => valid(member.sourcePath, member.targetPath))
    && manifest.trees.every((tree) => valid(tree.sourcePath, tree.targetPath));
}

export function archiveRecoveryRetryDelayMs(intent: Pick<ArchiveIntent, "phase" | "manifest">): number | null {
  if (intent.phase !== "moving" && intent.phase !== "verifying") return null;
  if (!intent.manifest) return 5_000;
  let remaining = 0;
  for (const member of intent.manifest.members) {
    remaining = Math.max(remaining, sessionFileWriteGuardRemainingMs(member.sourcePath));
  }
  return remaining > 0 ? Math.max(100, Math.ceil(remaining) + 50) : 5_000;
}

/** Reconcile only a recorded session move manifest while holding its lifecycle locks. */
export async function recoverArchiveIntent(deviceId: string, operationId: string): Promise<ArchiveRecoveryResult | null> {
  let intent = readArchiveIntent(operationId, deviceId);
  if (!intent) return null;
  if (intent.phase !== "moving" && intent.phase !== "verifying") return { intent, action: "deferred" };
  const manifest = intent.manifest!;
  const destination = sessionMoveDestination(intent);
  const roots = getPiSessionRoots();
  const releases: Array<() => void> = [];
  const transition = async (phase: "verifying" | "completed" | "blocked", reason: string | null) => {
    const next = await transitionArchiveIntent({ deviceId, operationId, expectedRevision: intent!.revision, phase, reason });
    if (next && phase === "blocked") emitActivityEvent({ kind: "session", sessionId: next.sessionId });
    intent = next ?? readArchiveIntent(operationId, deviceId);
    return next;
  };
  try {
    releases.push(acquireSessionLifecycleLease(roots.agentDir, intent.sessionId, "exclusive"));
    releases.push(acquireSessionStorageTransition(roots.agentDir));
    const current = readArchiveIntent(operationId, deviceId);
    if (!current || current.revision !== intent.revision) return current ? { intent: current, action: "deferred" } : null;
    if (!confinedManifest(manifest, roots)) {
      const blocked = await transition("blocked", destination === "delete" ? "delete_manifest_outside_session_roots" : "archive_manifest_outside_session_roots");
      return intent ? { intent, action: blocked ? "blocked" : "deferred" } : null;
    }
    for (const id of [...new Set([
      ...manifest.members.map((member) => member.id),
      ...(manifest.reparentedChildren ?? []).map((change) => readSessionId(change.path)).filter((id): id is string => Boolean(id)),
    ])].sort()) {
      if (id !== intent.sessionId) releases.push(acquireSessionLifecycleLease(roots.agentDir, id, "exclusive"));
    }
    for (const path of [...new Set([
      ...manifest.members.flatMap((member) => [member.sourcePath, member.targetPath]),
      ...(manifest.reparentedChildren ?? []).map((change) => change.path),
    ])].sort()) {
      try { if (lstatSync(path).isFile()) releases.push(acquireStateWriteLock(path)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const sourcePresent = manifest.members.every((member) => {
      try { return lstatSync(member.sourcePath).isFile(); } catch { return false; }
    });
    if (sourcePresent && !intent.allowReaderOwnedRecentWrite && manifest.members.some((member) => isSessionFileRecentlyChanged(member.sourcePath))) return { intent, action: "deferred" };
    if (verifySessionMoveManifest(manifest, "source")) {
      const moved = destination === "delete"
        ? movePiSessionToDeleted(manifest.sourcePath, manifest.reparentedChildren ?? [])
        : movePiSessionFile(manifest.sourcePath, true);
      if (resolve(moved) !== resolve(manifest.targetPath)) throw new Error("Session move reached an unexpected target");
    }
    if (!verifySessionMoveManifest(manifest, "target")) {
      const blocked = await transition("blocked", destination === "delete" ? "delete_bundle_partially_moved_or_changed" : "archive_bundle_partially_moved_or_changed");
      return intent ? { intent, action: blocked ? "blocked" : "deferred" } : null;
    }
    if (intent.phase === "moving" && !await transition("verifying", null)) return intent ? { intent, action: "deferred" } : null;
    syncSessionMoveManifest(manifest);
    if (!verifySessionMoveManifest(manifest, "target")) {
      const blocked = await transition("blocked", destination === "delete" ? "delete_bundle_changed_during_verification" : "archive_bundle_changed_during_verification");
      return intent ? { intent, action: blocked ? "blocked" : "deferred" } : null;
    }
    publishSessionBundleMove(manifest.members.map((member) => ({ id: member.id, oldPath: member.sourcePath, path: member.targetPath })));
    if (destination === "delete") {
      for (const member of manifest.members) invalidateSessionPathCache(member.id);
      for (const change of manifest.reparentedChildren ?? []) invalidateSessionReadCache(change.path);
    }
    setTokenMonitorArchivedFlag(manifest.targetPath, true);
    for (const side of listSideSessionFiles(manifest.targetPath, intent.sessionId)) setTokenMonitorArchivedFlag(side, true);
    if (destination === "delete") {
      setTokenMonitorDeletedFlag(manifest.targetPath, true);
      for (const side of listSideSessionFiles(manifest.targetPath, intent.sessionId)) setTokenMonitorDeletedFlag(side, true);
    }
    // An archived bundle is always unclassified. Deletes use the same cleanup
    // so no storage label can survive a lifecycle move.
    for (const member of manifest.members) {
      clearSessionHidden(member.id);
      setFavorite(member.id, false);
      setSessionCategory(member.id, null);
    }
    for (const member of manifest.members) clearSessionCaches(member.id);
    const completed = await transition("completed", null);
    if (completed) emitActivityEvent({ kind: "session", sessionId: completed.sessionId });
    return intent ? { intent, action: completed ? "completed" : "deferred" } : null;
  } catch (error) {
    if (isTransientLockError(error)) return intent ? { intent, action: "deferred" } : null;
    if (intent && (intent.phase === "moving" || intent.phase === "verifying")) {
      const prefix = destination === "delete" ? "delete_recovery_failed" : "archive_recovery_failed";
      const blocked = await transition("blocked", `${prefix}: ${String(error)}`.slice(0, 2_000));
      return intent ? { intent, action: blocked ? "blocked" : "deferred" } : null;
    }
    return intent ? { intent, action: "deferred" } : null;
  } finally {
    for (const release of releases.reverse()) release();
  }
}
