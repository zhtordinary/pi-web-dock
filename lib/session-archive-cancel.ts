import { acquireSessionLifecycleLease } from "../bin/session-lifecycle-lease.cjs";
import { controlSiblingArchiveBarrier } from "./session-channel-control";
import { getRpcSession, getRpcSessionTree } from "./rpc-manager";
import { getPiSessionRoots, readSessionArchiveMembers } from "./session-archive";
import { resolveSessionPath } from "./session-reader";
import { emitActivityEvent } from "./activity-events";
import { readArchiveIntent, transitionArchiveIntent, type ArchiveIntent } from "./session-archive-intent";

const UNKNOWN_BACKGROUND = new Set([
  "archive_initial_runtime_unknown", "archive_background_result_unknown_after_restart", "archive_background_result_unknown", "background_request_result_unknown",
  "background_request_interrupted", "background_retry_requires_confirmation", "background_work_unconfirmed",
]);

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
    if (intent.backgroundWork) return { reason: intent.phase === "waiting" ? "archive_background_writing" : "archive_background_result_unknown" };
    if (intent.reason && UNKNOWN_BACKGROUND.has(intent.reason)) return { reason: "archive_background_result_unknown" };
    const parent = await resolveSessionPath(intent.sessionId, { archived: false });
    if (!parent) return { reason: "archive_source_unavailable" };
    const members = readSessionArchiveMembers(parent, intent.sessionId);
    if (members.get(parent) !== intent.sessionId || new Set(members.values()).size !== members.size) return { reason: "archive_bundle_identity_changed" };
    const ids = new Set(members.values());
    if (getRpcSessionTree(parent).some((rpc) => !ids.has(rpc.sessionId))) return { reason: "archive_child_runtime_not_persisted" };
    for (const initial of intent.initialRuntimes) {
      if (!ids.has(initial.sessionId)) return { reason: "archive_background_result_unknown" };
      const local = initial.location === "local" ? getRpcSession(initial.sessionId) : undefined;
      const observed = initial.location === "local"
        ? local?.isAlive() ? local.archiveBarrier("prepare", operationId) : null
        : await controlSiblingArchiveBarrier(initial.sessionId, "prepare", operationId);
      if (!observed || !("runtimeGeneration" in observed) || observed.runtimeGeneration !== initial.runtimeGeneration) return { reason: "archive_background_result_unknown" };
      if (observed.execution.active || observed.execution.queuedCount > 0) return { reason: "archive_session_busy" };
      if (observed.observation.status === "busy") return { reason: "archive_background_writing" };
      if (observed.observation.status !== "ready" && observed.observation.status !== "not_present") return { reason: "archive_background_result_unknown" };
    }
    for (const id of ids) {
      const expectedLocal = intent.initialRuntimes.find((runtime) => runtime.sessionId === id && runtime.location === "local");
      const local = getRpcSession(id);
      if (local?.isAlive()) {
        const observed = local.archiveBarrier("release", operationId);
        if (expectedLocal && observed.runtimeGeneration !== expectedLocal.runtimeGeneration) return { reason: "archive_background_result_unknown" };
        if (observed.observation.status !== "ready" && observed.observation.status !== "not_present") return { reason: "archive_background_not_ready" };
      } else if (expectedLocal) return { reason: "archive_background_result_unknown" };
      const expectedRemote = intent.initialRuntimes.find((runtime) => runtime.sessionId === id && runtime.location === "sibling");
      const remote = await controlSiblingArchiveBarrier(id, "release", operationId);
      if (expectedRemote && (!remote?.hadRuntime || remote.runtimeGeneration !== expectedRemote.runtimeGeneration)) return { reason: "archive_background_result_unknown" };
      if (remote?.hadRuntime && remote.observation.status !== "ready" && remote.observation.status !== "not_present") {
        return { reason: "archive_background_not_ready" };
      }
    }
    const cancelled = await transitionArchiveIntent({ deviceId, operationId, expectedRevision, phase: "cancelled", reason: null, initialRuntimes: [] });
    if (!cancelled) return { reason: "archive_revision_changed" };
    emitActivityEvent({ kind: "session", sessionId: cancelled.sessionId });
    return { intent: cancelled };
  } catch { return { reason: "archive_cancellation_unavailable" }; }
  finally { release(); }
}
