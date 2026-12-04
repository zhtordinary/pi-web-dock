import { acquireSessionLifecycleLease } from "../bin/session-lifecycle-lease.cjs";
import { acquireStateWriteLock } from "./state-file-transaction";
import { getRpcSession, getRpcSessionTree } from "./rpc-manager";
import { getSessionBackgroundRunIds } from "./subagent-activity";
import { readSiblingExecution, readSiblingRuntimeGeneration } from "./session-channel-control";
import { getPiSessionRoots, readSessionArchiveMembers } from "./session-archive";
import { reserveArchiveIntent, type ArchiveInitialRuntime } from "./session-archive-intent";

/** Capture live owners before acknowledging admission; absent files stay locked until commit. */
export async function reserveObservedArchiveIntent(input: { operationId: string; deviceId: string; sessionId: string; source: string }) {
  const roots = getPiSessionRoots();
  const releases: Array<() => void> = [];
  const shared = new Set<string>();
  const lease = (id: string) => {
    try { releases.push(acquireSessionLifecycleLease(roots.agentDir, id, "exclusive")); }
    catch (error) {
      if ((error as { code?: string }).code !== "ELOCKED") throw error;
      try { releases.push(acquireSessionLifecycleLease(roots.agentDir, id, "shared")); }
      catch (sharedError) {
        if ((sharedError as { code?: string }).code !== "ELOCKED") throw sharedError;
        throw Object.assign(new Error("Archive lifecycle lease unavailable"), { code: "archive_lifecycle_unavailable" });
      }
      shared.add(id);
    }
  };
  try {
    lease(input.sessionId);
    const members = readSessionArchiveMembers(input.source, input.sessionId);
    if (members.get(input.source) !== input.sessionId || new Set(members.values()).size !== members.size) throw new Error("Archive bundle identity changed");
    const ids = new Set(members.values());
    for (const id of [...ids].filter((id) => id !== input.sessionId).sort()) {
      lease(id);
    }
    let blockedReason = getRpcSessionTree(input.source).some((session) => !ids.has(session.sessionId)) ? "archive_initial_runtime_unknown" : undefined;
    const locked = new Set<string>();
    for (const [path, id] of members) {
      if (getSessionBackgroundRunIds({ id, path }).length) blockedReason = "archive_initial_runtime_unknown";
      try { releases.push(acquireStateWriteLock(path)); locked.add(id); }
      catch (error) { if ((error as { code?: string }).code !== "ELOCKED") throw error; }
    }
    const sibling = await readSiblingExecution();
    if (!sibling.complete) blockedReason = "archive_initial_runtime_unknown";
    const initialRuntimes: ArchiveInitialRuntime[] = [];
    for (const id of ids) {
      const local = getRpcSession(id);
      const localAlive = local?.isAlive() === true;
      const remoteAlive = Object.hasOwn(sibling.execution, id);
      if (locked.has(id)) {
        if (localAlive || remoteAlive) blockedReason = "archive_initial_runtime_unknown";
        continue;
      }
      if (localAlive && remoteAlive) { blockedReason = "archive_initial_runtime_unknown"; continue; }
      if (localAlive) {
        initialRuntimes.push({ sessionId: id, location: "local", runtimeGeneration: local.getRuntimeGeneration() });
      } else if (remoteAlive) {
        try {
          const generation = await readSiblingRuntimeGeneration(id);
          if (generation) initialRuntimes.push({ sessionId: id, location: "sibling", runtimeGeneration: generation });
          else blockedReason = "archive_initial_runtime_unknown";
        } catch { blockedReason = "archive_initial_runtime_unknown"; }
      } else {
        blockedReason = "archive_initial_runtime_unknown";
      }
    }
    if ([...shared].some((id) => !initialRuntimes.some((runtime) => runtime.sessionId === id))) blockedReason = "archive_initial_runtime_unknown";
    return await reserveArchiveIntent({ operationId: input.operationId, deviceId: input.deviceId, sessionId: input.sessionId,
      initialRuntimes, ...(blockedReason ? { blockedReason } : {}) });
  } catch (error) {
    if ((error as { code?: string }).code !== "archive_lifecycle_unavailable") throw error;
    return await reserveArchiveIntent({ operationId: input.operationId, deviceId: input.deviceId, sessionId: input.sessionId,
      initialRuntimes: [], blockedReason: "archive_initial_runtime_unknown" });
  } finally { for (const release of releases.reverse()) release(); }
}
