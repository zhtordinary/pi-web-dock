import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { acquireSessionLifecycleLease, acquireSessionStorageTransition } from "../bin/session-lifecycle-lease.cjs";
import { acquireStateWriteLock } from "./state-file-transaction";
import { getPiSessionRoots, isSessionFileRecentlyChanged, listSideSessionFiles, movePiSessionFile, sessionFileWriteGuardRemainingMs, setTokenMonitorArchivedFlag, syncArchiveManifest, verifyArchiveManifest } from "./session-archive";
import { publishSessionBundleMove } from "./session-reader";
import { clearSessionCaches } from "./session-caches";
import { emitActivityEvent } from "./activity-events";
import { archiveIntentOwnerStatus, readArchiveIntent, transitionArchiveIntent, type ArchiveIntent, type ArchiveIntentManifest } from "./session-archive-intent";

export interface ArchiveRecoveryResult {
  intent: ArchiveIntent;
  action: "completed" | "blocked" | "deferred";
}

function isTransientLockError(error: unknown): boolean {
  const err = error as { code?: unknown; errcode?: unknown } | null;
  return err?.code === "ELOCKED" || err?.errcode === 5 || err?.errcode === 6;
}

function confinedManifest(manifest: ArchiveIntentManifest, sessionsDir: string, archivedSessionsDir: string): boolean {
  const valid = (source: string, target: string) => {
    const rel = relative(resolve(sessionsDir), resolve(source));
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
      && resolve(target) === resolve(join(archivedSessionsDir, rel));
  };
  return valid(manifest.sourcePath, manifest.targetPath)
    && manifest.members.every((member) => valid(member.sourcePath, member.targetPath))
    && manifest.trees.every((tree) => valid(tree.sourcePath, tree.targetPath));
}

export function archiveRecoveryRetryDelayMs(intent: ArchiveIntent): number | null {
  if (intent.phase !== "moving" && intent.phase !== "verifying") return null;
  if (!intent.manifest) return 5_000;
  let remaining = 0;
  for (const member of intent.manifest.members) {
    remaining = Math.max(remaining, sessionFileWriteGuardRemainingMs(member.sourcePath));
  }
  return remaining > 0 ? Math.max(100, Math.ceil(remaining) + 50) : 5_000;
}

/** Reconcile only a recorded manifest while holding the bundle's lifecycle locks. */
export async function recoverArchiveIntent(deviceId: string, operationId: string): Promise<ArchiveRecoveryResult | null> {
  let intent = readArchiveIntent(operationId, deviceId);
  if (!intent) return null;
  if (intent.phase === "waiting" && archiveIntentOwnerStatus(intent) === "gone") {
    const blocked = await transitionArchiveIntent({ deviceId, operationId, expectedRevision: intent.revision, phase: "blocked", reason: "archive_background_result_unknown_after_restart" });
    if (blocked) emitActivityEvent({ kind: "session", sessionId: blocked.sessionId });
    intent = blocked ?? readArchiveIntent(operationId, deviceId);
    return intent ? { intent, action: blocked ? "blocked" : "deferred" } : null;
  }
  if (intent.phase !== "moving" && intent.phase !== "verifying") return { intent, action: "deferred" };
  const manifest = intent.manifest!;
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
    if (!confinedManifest(manifest, roots.sessionsDir, roots.archivedSessionsDir)) {
      const blocked = await transition("blocked", "archive_manifest_outside_session_roots");
      return intent ? { intent, action: blocked ? "blocked" : "deferred" } : null;
    }
    for (const id of [...new Set(manifest.members.map((member) => member.id))].sort()) {
      if (id !== intent.sessionId) releases.push(acquireSessionLifecycleLease(roots.agentDir, id, "exclusive"));
    }
    for (const path of [...new Set(manifest.members.flatMap((member) => [member.sourcePath, member.targetPath]))].sort()) {
      try { if (lstatSync(path).isFile()) releases.push(acquireStateWriteLock(path)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const sourcePresent = manifest.members.every((member) => {
      try { return lstatSync(member.sourcePath).isFile(); } catch { return false; }
    });
    if (sourcePresent && manifest.members.some((member) => isSessionFileRecentlyChanged(member.sourcePath))) return { intent, action: "deferred" };
    if (verifyArchiveManifest(manifest, "source")) {
      const moved = movePiSessionFile(manifest.sourcePath, true);
      if (resolve(moved) !== resolve(manifest.targetPath)) throw new Error("Archive moved to an unexpected target");
    }
    if (!verifyArchiveManifest(manifest, "target")) {
      const blocked = await transition("blocked", "archive_bundle_partially_moved_or_changed");
      return intent ? { intent, action: blocked ? "blocked" : "deferred" } : null;
    }
    if (intent.phase === "moving" && !await transition("verifying", null)) return intent ? { intent, action: "deferred" } : null;
    syncArchiveManifest(manifest);
    if (!verifyArchiveManifest(manifest, "target")) {
      const blocked = await transition("blocked", "archive_bundle_changed_during_verification");
      return intent ? { intent, action: blocked ? "blocked" : "deferred" } : null;
    }
    publishSessionBundleMove(manifest.members.map((member) => ({ id: member.id, oldPath: member.sourcePath, path: member.targetPath })));
    setTokenMonitorArchivedFlag(manifest.targetPath, true);
    for (const side of listSideSessionFiles(manifest.targetPath, intent.sessionId)) setTokenMonitorArchivedFlag(side, true);
    for (const member of manifest.members) clearSessionCaches(member.id);
    const completed = await transition("completed", null);
    if (completed) emitActivityEvent({ kind: "session", sessionId: completed.sessionId });
    return intent ? { intent, action: completed ? "completed" : "deferred" } : null;
  } catch (error) {
    if (isTransientLockError(error)) {
      return intent ? { intent, action: "deferred" } : null;
    }
    if (intent && (intent.phase === "moving" || intent.phase === "verifying")) {
      const blocked = await transition("blocked", `archive_recovery_failed: ${String(error)}`.slice(0, 2_000));
      return intent ? { intent, action: blocked ? "blocked" : "deferred" } : null;
    }
    return intent ? { intent, action: "deferred" } : null;
  } finally {
    for (const release of releases.reverse()) release();
  }
}
