import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { acquireSessionLifecycleLease, acquireSessionStorageTransition } from "../bin/session-lifecycle-lease.cjs";
import { acquireStateWriteLock } from "./state-file-transaction";
import { closeSiblingArchiveRuntimes, controlSiblingArchiveBarrier } from "./session-channel-control";
import { closeIdleSession } from "./session-close";
import { getSessionBackgroundRunIds } from "./subagent-activity";
import { getRpcSession, getRpcSessionTree } from "./rpc-manager";
import { resolvePiSubagentBundleRoot } from "./session-child-tree";
import { getPiSessionRoots, prepareArchiveManifest, readSessionArchiveMembers, SessionArchiveConflictError } from "./session-archive";
import { resolveSessionPath, SessionPathConflictError } from "./session-reader";
import { emitActivityEvent } from "./activity-events";
import { archiveIntentOwnerStatus, readArchiveIntent, transitionArchiveIntent, type ArchiveBackgroundWork, type ArchiveInitialRuntime, type ArchiveIntent } from "./session-archive-intent";
import { recoverArchiveIntent } from "./session-archive-recovery";

const inFlight = new Map<string, { promise: Promise<void>; rerun: boolean }>();

/** Coalesce recovery/event callers while re-running if a wake-up arrived mid-flight. */
export function advanceArchiveIntent(deviceId: string, operationId: string): Promise<void> {
  const key = `${deviceId}\0${operationId}`;
  const existing = inFlight.get(key);
  if (existing) { existing.rerun = true; return existing.promise; }
  const entry = { rerun: false, promise: Promise.resolve() };
  entry.promise = (async () => {
    do {
      entry.rerun = false;
      await advanceArchiveIntentOnce(deviceId, operationId);
    } while (entry.rerun);
  })().finally(() => {
    if (inFlight.get(key) === entry) inFlight.delete(key);
  });
  inFlight.set(key, entry);
  return entry.promise;
}

/** Prepare every live runtime before closing any of them or recording a move. */
async function advanceArchiveIntentOnce(deviceId: string, operationId: string): Promise<void> {
  let intent = readArchiveIntent(operationId, deviceId);
  if (!intent || intent.phase !== "waiting" || archiveIntentOwnerStatus(intent) !== "current") return;
  const roots = getPiSessionRoots();
  let releaseOperation: () => void;
  try { releaseOperation = acquireSessionLifecycleLease(roots.agentDir, `archive-intent:${operationId}`, "exclusive"); }
  catch (error) { if ((error as { code?: string }).code === "ELOCKED") return; throw error; }
  const update = async (phase: "waiting" | "blocked", reason: string, backgroundWork?: ArchiveBackgroundWork | null, initialRuntimes?: ArchiveInitialRuntime[]) => {
    if (!intent || (intent.phase === phase && intent.reason === reason
      && (backgroundWork === undefined || JSON.stringify(intent.backgroundWork ?? null) === JSON.stringify(backgroundWork))
      && (initialRuntimes === undefined || JSON.stringify(intent.initialRuntimes) === JSON.stringify(initialRuntimes)))) return;
    const next = await transitionArchiveIntent({ deviceId, operationId, expectedRevision: intent.revision, phase, reason,
      ...(backgroundWork !== undefined ? { backgroundWork } : {}), ...(initialRuntimes ? { initialRuntimes } : {}) });
    intent = next ?? readArchiveIntent(operationId, deviceId);
    if (next) emitActivityEvent({ kind: "session", sessionId: next.sessionId });
  };
  const current = () => {
    const latest = readArchiveIntent(operationId, deviceId);
    return Boolean(intent && latest && latest.phase === "waiting" && latest.revision === intent.revision);
  };
  try {
    const source = await resolveSessionPath(intent.sessionId, { archived: false });
    if (!source) { await update("blocked", "archive_source_unavailable"); return; }
    const sourceRelative = relative(roots.sessionsDir, source);
    if (!sourceRelative || sourceRelative === ".." || sourceRelative.startsWith(`..${sep}`) || isAbsolute(sourceRelative)) {
      await update("blocked", "archive_source_outside_session_root"); return;
    }
    if (resolve(resolvePiSubagentBundleRoot(source, roots)) !== resolve(source)) {
      await update("blocked", "archive_child_requires_parent"); return;
    }
    const members = readSessionArchiveMembers(source, intent.sessionId);
    if (members.get(source) !== intent.sessionId || new Set(members.values()).size !== members.size) {
      await update("blocked", "archive_bundle_identity_changed"); return;
    }
    const runtimeIds = new Set([...members.values()]);
    if (getRpcSessionTree(source).some((session) => !runtimeIds.has(session.sessionId))) {
      await update("waiting", "archive_child_runtime_not_persisted"); return;
    }
    const pending = intent.backgroundWork;
    if (pending) {
      if (!runtimeIds.has(pending.sessionId)) { await update("blocked", "archive_background_result_unknown"); return; }
      const local = pending.location === "local" ? getRpcSession(pending.sessionId) : undefined;
      const observed = pending.location === "local"
        ? local?.isAlive() ? local.archiveBarrier("prepare", operationId) : null
        : await controlSiblingArchiveBarrier(pending.sessionId, "prepare", operationId);
      if (!current()) return;
      if (!observed || !("runtimeGeneration" in observed) || observed.runtimeGeneration !== pending.runtimeGeneration) {
        await update("blocked", "archive_background_result_unknown"); return;
      }
      const barrier = observed.observation;
      if (barrier.status === "busy") {
        if (!barrier.workId || !barrier.kind) { await update("blocked", "archive_background_result_unknown"); return; }
        await update("waiting", "archive_background_writing", { ...pending, workId: barrier.workId, kind: barrier.kind });
        return;
      }
      if (barrier.status !== "ready") { await update("blocked", "archive_background_result_unknown"); return; }
      await update("waiting", "archive_background_ready", null);
      if (!current()) return;
    }
    for (const initial of intent.initialRuntimes) {
      if (!runtimeIds.has(initial.sessionId)) { await update("blocked", "archive_background_result_unknown"); return; }
      const local = initial.location === "local" ? getRpcSession(initial.sessionId) : undefined;
      if (local?.isAlive()) await local.waitUntilReady();
      const observed = initial.location === "local"
        ? local?.isAlive() ? local.archiveBarrier("prepare", operationId) : null
        : await controlSiblingArchiveBarrier(initial.sessionId, "prepare", operationId);
      if (!current()) return;
      if (!observed || !("runtimeGeneration" in observed) || observed.runtimeGeneration !== initial.runtimeGeneration) {
        await update("blocked", "archive_background_result_unknown"); return;
      }
      if (observed.execution.active || observed.execution.queuedCount > 0) { await update("waiting", "archive_session_busy"); return; }
      const barrier = observed.observation;
      if (barrier.status === "busy") {
        if (!barrier.workId || !barrier.kind) { await update("blocked", "archive_background_result_unknown"); return; }
        await update("waiting", "archive_background_writing", { ...initial, workId: barrier.workId, kind: barrier.kind });
        return;
      }
      if (barrier.status !== "ready" && barrier.status !== "not_present") {
        await update("blocked", barrier.reason || "archive_background_unavailable"); return;
      }
    }
    const localGenerations = new Map<string, string>();
    const remoteGenerations = new Map<string, string>();
    for (const [path, id] of members) {
      if (getSessionBackgroundRunIds({ id, path }).length) { await update("waiting", "archive_session_busy"); return; }
      const local = getRpcSession(id);
      const localAlive = local?.isAlive() === true;
      if (localAlive) {
        if (!local.sessionFile || resolve(local.sessionFile) !== resolve(path)) { await update("blocked", "archive_runtime_identity_changed"); return; }
        const known = intent.initialRuntimes.find((item) => item.sessionId === id && item.location === "local");
        if (!known) {
          await update("waiting", "archive_runtime_observed", undefined, [...intent.initialRuntimes, { sessionId: id, location: "local", runtimeGeneration: local.getRuntimeGeneration() }]);
          if (!current()) return;
        }
        await local.waitUntilReady();
        if (!current()) return;
        const state = local.getExecutionState();
        if (local.isRunning() || state.active || state.queuedCount > 0) { await update("waiting", "archive_session_busy"); return; }
        const observed = local.archiveBarrier("prepare", operationId);
        const barrier = observed.observation;
        if (barrier.status === "busy") {
          if (!barrier.workId || !barrier.kind) { await update("blocked", "archive_background_result_unknown"); return; }
          await update("waiting", "archive_background_writing", { sessionId: id, location: "local", runtimeGeneration: observed.runtimeGeneration, workId: barrier.workId, kind: barrier.kind }); return;
        }
        if (barrier.status === "blocked" || barrier.status === "unavailable") { await update("blocked", barrier.reason || "archive_background_unavailable"); return; }
        localGenerations.set(id, observed.runtimeGeneration);
      }
      const sibling = await controlSiblingArchiveBarrier(id, "prepare", operationId);
      if (!current()) return;
      if (sibling?.hadRuntime) {
        if (localAlive) { await update("blocked", "archive_duplicate_runtime_owners"); return; }
        const known = intent.initialRuntimes.find((item) => item.sessionId === id && item.location === "sibling");
        if (!known) {
          await update("waiting", "archive_runtime_observed", undefined, [...intent.initialRuntimes, { sessionId: id, location: "sibling", runtimeGeneration: sibling.runtimeGeneration }]);
          if (!current()) return;
        }
        const barrier = sibling.observation;
        if (barrier.status === "busy") {
          if (!barrier.workId || !barrier.kind) { await update("blocked", "archive_background_result_unknown"); return; }
          await update("waiting", "archive_background_writing", { sessionId: id, location: "sibling", runtimeGeneration: sibling.runtimeGeneration, workId: barrier.workId, kind: barrier.kind }); return;
        }
        if (barrier.status === "blocked" || barrier.status === "unavailable") { await update("blocked", barrier.reason || "archive_background_unavailable"); return; }
        remoteGenerations.set(id, sibling.runtimeGeneration);
      }
    }
    for (const initial of intent.initialRuntimes) {
      const generation = (initial.location === "local" ? localGenerations : remoteGenerations).get(initial.sessionId);
      if (generation !== initial.runtimeGeneration) { await update("blocked", "archive_background_result_unknown"); return; }
    }
    if (!current()) return;
    for (const [path, id] of members) {
      if (!localGenerations.has(id)) continue;
      await closeIdleSession(id, path, { operationId, generations: localGenerations });
      if (!current()) return;
    }
    for (const id of remoteGenerations.keys()) {
      await closeSiblingArchiveRuntimes(id, operationId, remoteGenerations);
      if (!current()) return;
    }
    const releases: Array<() => void> = [];
    let moving: ArchiveIntent | null = null;
    try {
      releases.push(acquireSessionLifecycleLease(roots.agentDir, intent.sessionId, "exclusive"));
      releases.push(acquireSessionStorageTransition(roots.agentDir));
      const latestMembers = readSessionArchiveMembers(source, intent.sessionId);
      if (latestMembers.size !== members.size || [...members].some(([path, id]) => latestMembers.get(path) !== id)) {
        await update("waiting", "archive_bundle_changed"); return;
      }
      for (const id of [...runtimeIds].sort()) if (id !== intent.sessionId) releases.push(acquireSessionLifecycleLease(roots.agentDir, id, "exclusive"));
      for (const path of [...members.keys()].sort()) releases.push(acquireStateWriteLock(path));
      if ([...members].some(([path, id]) => getSessionBackgroundRunIds({ id, path }).length)) { await update("waiting", "archive_session_busy"); return; }
      if (!current()) return;
      const target = join(roots.archivedSessionsDir, sourceRelative);
      const manifest = prepareArchiveManifest(source, target);
      moving = await transitionArchiveIntent({ deviceId, operationId, expectedRevision: intent.revision, phase: "moving", reason: null, initialRuntimes: [], manifest });
      if (moving) emitActivityEvent({ kind: "session", sessionId: moving.sessionId });
    } finally { for (const release of releases.reverse()) release(); }
    if (moving) await recoverArchiveIntent(deviceId, operationId);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (error instanceof SessionArchiveConflictError || error instanceof SessionPathConflictError) {
      await update("blocked", "archive_bundle_conflict");
    } else if (code === "sibling_control_unsupported" || code === "sibling_archive_unsupported") {
      await update("blocked", "archive_sibling_upgrade_required");
    } else if (code === "ELOCKED" || code === "session_busy" || code === "session_runtime_owned") {
      await update("waiting", "archive_session_busy");
    } else {
      await update("waiting", "archive_coordination_unavailable");
    }
  } finally { releaseOperation(); }
}
