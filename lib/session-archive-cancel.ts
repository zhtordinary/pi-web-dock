import { acquireSessionLifecycleLease } from "../bin/session-lifecycle-lease.cjs";
import { controlSiblingArchiveBarrier } from "./session-channel-control";
import { getRpcSession } from "./rpc-manager";
import { getPiSessionRoots, readSessionArchiveMembers } from "./session-archive";
import { resolveSessionPath } from "./session-reader";
import { emitActivityEvent } from "./activity-events";
import { readArchiveIntent, transitionArchiveIntent, type ArchiveIntent } from "./session-archive-intent";

export async function cancelArchiveIntent(deviceId: string, operationId: string, expectedRevision: number): Promise<{ intent?: ArchiveIntent; reason?: string }> {
  const roots = getPiSessionRoots();
  let release: () => void;
  try { release = acquireSessionLifecycleLease(roots.agentDir, `archive-intent:${operationId}`, "exclusive"); }
  catch (error) {
    if ((error as { code?: string }).code === "ELOCKED") return { reason: "archive_cancellation_busy" };
    throw error;
  }
  try {
    const intent = readArchiveIntent(operationId, deviceId);
    if (!intent || intent.revision !== expectedRevision) return { reason: "archive_revision_changed" };
    if (!["waiting", "blocked"].includes(intent.phase) || intent.manifest) return { reason: "archive_move_already_started" };
    // Best-effort release of barrier holds; cancellation never depends on barrier readiness.
    const ids = new Set<string>([intent.sessionId, ...intent.initialRuntimes.map((item) => item.sessionId)]);
    if (intent.backgroundWork) ids.add(intent.backgroundWork.sessionId);
    try {
      const parent = await resolveSessionPath(intent.sessionId, { archived: false });
      if (parent) {
        for (const id of readSessionArchiveMembers(parent, intent.sessionId).values()) ids.add(id);
      }
    } catch { /* Source lookup failures must not prevent cancellation. */ }
    for (const id of ids) {
      try {
        const local = getRpcSession(id);
        if (local?.isAlive()) local.archiveBarrier("release", operationId);
      } catch { /* Best-effort release only. */ }
      try {
        await controlSiblingArchiveBarrier(id, "release", operationId);
      } catch { /* Best-effort sibling release only. */ }
    }
    const cancelled = await transitionArchiveIntent({
      deviceId,
      operationId,
      expectedRevision,
      phase: "cancelled",
      reason: null,
      initialRuntimes: [],
      backgroundWork: null,
    });
    if (!cancelled) return { reason: "archive_revision_changed" };
    emitActivityEvent({ kind: "session", sessionId: cancelled.sessionId });
    return { intent: cancelled };
  } finally { release(); }
}
