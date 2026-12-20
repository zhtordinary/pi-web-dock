import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { acquireSessionLifecycleLease, acquireSessionStorageTransition } from "../bin/session-lifecycle-lease.cjs";
import { acquireStateWriteLock } from "./state-file-transaction";
import { closeSiblingArchiveRuntimes, controlSiblingArchiveBarrier } from "./session-channel-control";
import { closeIdleSession } from "./session-close";
import { getSessionBackgroundRunIds } from "./subagent-activity";
import { getRpcSession, getRpcSessionTree } from "./rpc-manager";
import { resolvePiSubagentBundleRoot } from "./session-child-tree";
import { getPiSessionRoots, prepareSessionMoveManifest, readNativeSubagentOwner, readSessionArchiveMembers, SessionArchiveConflictError } from "./session-archive";
import { resolveSessionPath, SessionPathConflictError } from "./session-reader";
import { emitActivityEvent } from "./activity-events";
import { archiveIntentOwnerStatus, readArchiveIntent, sessionMoveDestination, transitionArchiveIntent, type ArchiveBackgroundWork, type ArchiveInitialRuntime, type ArchiveIntent } from "./session-archive-intent";
import { recoverArchiveIntent } from "./session-archive-recovery";

export const ARCHIVE_BACKGROUND_WAIT_TIMEOUT_MS = 210_000;

function pathInside(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const inFlight = new Map<string, { promise: Promise<void>; rerun: boolean }>();

function isBackgroundWaitTimedOut(work: Pick<ArchiveBackgroundWork, "startedAt"> | undefined, nowMs = Date.now()): boolean {
  if (!work?.startedAt) return false;
  const startedAt = Date.parse(work.startedAt);
  return Number.isFinite(startedAt) && nowMs - startedAt >= ARCHIVE_BACKGROUND_WAIT_TIMEOUT_MS;
}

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
  let destination = sessionMoveDestination(intent);
  const roots = getPiSessionRoots();
  let releaseOperation: () => void;
  try { releaseOperation = acquireSessionLifecycleLease(roots.agentDir, `archive-intent:${operationId}`, "exclusive"); }
  catch (error) { if ((error as { code?: string }).code === "ELOCKED") return; throw error; }
  const update = async (phase: "waiting" | "blocked", reason: string, backgroundWork?: ArchiveBackgroundWork | null, initialRuntimes?: ArchiveInitialRuntime[]) => {
    const normalizedReason = destination === "delete" ? reason.replace(/^archive_/, "delete_") : reason;
    if (!intent || (intent.phase === phase && intent.reason === normalizedReason
      && (backgroundWork === undefined || JSON.stringify(intent.backgroundWork ?? null) === JSON.stringify(backgroundWork))
      && (initialRuntimes === undefined || JSON.stringify(intent.initialRuntimes) === JSON.stringify(initialRuntimes)))) return;
    const next = await transitionArchiveIntent({ deviceId, operationId, expectedRevision: intent.revision, phase, reason: normalizedReason,
      ...(backgroundWork !== undefined ? { backgroundWork } : {}), ...(initialRuntimes ? { initialRuntimes } : {}) });
    intent = next ?? readArchiveIntent(operationId, deviceId);
    if (next) emitActivityEvent({ kind: "session", sessionId: next.sessionId });
  };
  const current = () => {
    const latest = readArchiveIntent(operationId, deviceId);
    return Boolean(intent && latest && latest.phase === "waiting" && latest.revision === intent.revision);
  };
  try {
    intent = readArchiveIntent(operationId, deviceId);
    if (!intent || intent.phase !== "waiting" || archiveIntentOwnerStatus(intent) !== "current") return;
    destination = sessionMoveDestination(intent);
    const source = destination === "delete"
      ? await resolveSessionPath(intent.sessionId)
      : await resolveSessionPath(intent.sessionId, { archived: false });
    if (!source) { await update("blocked", destination === "delete" ? "delete_source_unavailable" : "archive_source_unavailable"); return; }
    const sourceRoot = destination === "delete" && pathInside(source, roots.archivedSessionsDir)
      ? roots.archivedSessionsDir
      : roots.sessionsDir;
    const targetRoot = destination === "delete" ? roots.deletedSessionsDir : roots.archivedSessionsDir;
    const sourceRelative = relative(resolve(sourceRoot), resolve(source));
    if (!sourceRelative || sourceRelative === ".." || sourceRelative.startsWith(`..${sep}`) || isAbsolute(sourceRelative)) {
      await update("blocked", destination === "delete" ? "delete_source_outside_session_root" : "archive_source_outside_session_root"); return;
    }
    const bundleRoot = resolvePiSubagentBundleRoot(source, roots);
    if (resolve(bundleRoot) !== resolve(source) || readNativeSubagentOwner(source)) {
      await update("blocked", "archive_child_requires_parent"); return;
    }
    const parentSessionId = intent.sessionId;
    const members = readSessionArchiveMembers(source, parentSessionId);
    if (members.get(source) !== parentSessionId || new Set(members.values()).size !== members.size) {
      await update("blocked", "archive_bundle_identity_changed"); return;
    }
    const runtimeIds = new Set([...members.values()]);
    const runtimeTree = getRpcSessionTree(source);
    if (runtimeTree.some((session) => !runtimeIds.has(session.sessionId))) {
      await update("waiting", "archive_child_runtime_not_persisted"); return;
    }
    const allowUnready = new Set<string>();
    const pending = intent.backgroundWork;
    let backgroundWaitStartedAt = pending?.startedAt;
    if (pending) {
      if (!runtimeIds.has(pending.sessionId)) {
        console.warn(`[archive] background session ${pending.sessionId} left bundle; continuing ${operationId}`);
        await update("waiting", "archive_background_ready", null, intent.initialRuntimes.filter((item) => item.sessionId !== pending.sessionId));
        if (!current()) return;
      } else {
        const local = pending.location === "local" ? getRpcSession(pending.sessionId) : undefined;
        const observed = pending.location === "local"
          ? local?.isAlive() ? local.archiveBarrier("prepare", operationId) : null
          : await controlSiblingArchiveBarrier(pending.sessionId, "prepare", operationId);
        if (!current()) return;
        if (!observed || !("runtimeGeneration" in observed) || observed.runtimeGeneration !== pending.runtimeGeneration) {
          console.warn(`[archive] background runtime ${pending.sessionId} exited or rotated; continuing ${operationId}`);
          const pruned = intent.initialRuntimes.filter((item) => !(item.sessionId === pending.sessionId && item.location === pending.location));
          await update("waiting", "archive_background_ready", null, pruned);
          if (!current()) return;
        } else {
          if (observed.execution.active || observed.execution.queuedCount > 0) {
            await update("waiting", "archive_session_busy"); return;
          }
          const barrier = observed.observation;
          const pendingRelease = barrier.status === "blocked" && barrier.reason === "another_archive_operation"
            && pending.location === "local" && Boolean(local?.hasPendingArchiveRelease?.());
          if (barrier.status === "busy" || pendingRelease) {
            if (!isBackgroundWaitTimedOut(pending)) {
              const workId = (barrier.status === "busy" ? barrier.workId : undefined) ?? pending.workId;
              const kind = (barrier.status === "busy" ? barrier.kind : undefined) ?? pending.kind;
              await update("waiting", "archive_background_writing", { ...pending, workId, kind, startedAt: pending.startedAt ?? new Date().toISOString() });
              return;
            }
            console.warn(`[archive] background work timed out after ${ARCHIVE_BACKGROUND_WAIT_TIMEOUT_MS}ms for ${pending.sessionId}; closing idle runtime`);
            allowUnready.add(pending.sessionId);
            backgroundWaitStartedAt = undefined;
            await update("waiting", "archive_background_ready", null);
            if (!current()) return;
          } else if (barrier.status === "ready" || barrier.status === "not_present") {
            backgroundWaitStartedAt = undefined;
            await update("waiting", "archive_background_ready", null);
            if (!current()) return;
          } else if (barrier.reason === "session_runtime_shutting_down") {
            await update("waiting", "archive_session_busy"); return;
          } else {
            console.warn(`[archive] proceeding past barrier state (${barrier.reason ?? barrier.status}) for ${pending.sessionId}`);
            allowUnready.add(pending.sessionId);
            backgroundWaitStartedAt = undefined;
            await update("waiting", "archive_background_ready", null);
            if (!current()) return;
          }
        }
      }
    }
    const localGenerations = new Map<string, string>();
    const remoteGenerations = new Map<string, string>();
    const observedRuntimes: ArchiveInitialRuntime[] = [];
    const upsertRuntime = (sessionId: string, location: "local" | "sibling", runtimeGeneration: string) => {
      if (!observedRuntimes.some((item) => item.sessionId === sessionId && item.location === location && item.runtimeGeneration === runtimeGeneration)) {
        observedRuntimes.push({ sessionId, location, runtimeGeneration });
      }
    };
    const handleBarrier = async (
      location: "local" | "sibling",
      id: string,
      runtimeGeneration: string,
      barrier: ReturnType<NonNullable<ReturnType<typeof getRpcSession>>["archiveBarrier"]>["observation"],
      hasPendingRelease = false,
    ): Promise<"proceed" | "wait"> => {
      if (allowUnready.has(id)) return "proceed";
      const waitingForRelease = barrier.status === "blocked" && barrier.reason === "another_archive_operation" && hasPendingRelease;
      if (barrier.status === "busy" || waitingForRelease) {
        const startedAt = backgroundWaitStartedAt ?? new Date().toISOString();
        const work: ArchiveBackgroundWork = {
          sessionId: id,
          location,
          runtimeGeneration,
          workId: (barrier.status === "busy" ? barrier.workId : undefined) ?? "release-pending",
          kind: (barrier.status === "busy" ? barrier.kind : undefined) ?? "recap",
          startedAt,
        };
        if (!isBackgroundWaitTimedOut(work)) {
          upsertRuntime(id, location, runtimeGeneration);
          await update("waiting", "archive_background_writing", work, observedRuntimes);
          return "wait";
        }
        console.warn(`[archive] background work timed out after ${ARCHIVE_BACKGROUND_WAIT_TIMEOUT_MS}ms for ${id}; closing idle runtime`);
        allowUnready.add(id);
        return "proceed";
      }
      if (barrier.status === "blocked" || barrier.status === "unavailable") {
        if (barrier.reason === "session_runtime_shutting_down") {
          await update("waiting", "archive_session_busy");
          return "wait";
        }
        console.warn(`[archive] proceeding past barrier state (${barrier.reason ?? barrier.status}) for ${id}`);
        allowUnready.add(id);
      }
      return "proceed";
    };
    for (const [path, id] of members) {
      if (getSessionBackgroundRunIds({ id, path }).length) { await update("waiting", "archive_session_busy"); return; }
      const local = getRpcSession(id);
      const localAlive = local?.isAlive() === true;
      if (localAlive) {
        if (!local.sessionFile || resolve(local.sessionFile) !== resolve(path)) { await update("blocked", "archive_runtime_identity_changed"); return; }
        await local.waitUntilReady();
        if (!current()) return;
        const state = local.getExecutionState();
        if (local.isRunning() || state.active || state.queuedCount > 0) { await update("waiting", "archive_session_busy"); return; }
        const runtimeGeneration = local.getRuntimeGeneration();
        if (allowUnready.has(id)) {
          upsertRuntime(id, "local", runtimeGeneration);
          localGenerations.set(id, runtimeGeneration);
        } else {
          const observed = local.archiveBarrier("prepare", operationId);
          upsertRuntime(id, "local", observed.runtimeGeneration);
          if (await handleBarrier("local", id, observed.runtimeGeneration, observed.observation, Boolean(local.hasPendingArchiveRelease?.())) === "wait") return;
          localGenerations.set(id, observed.runtimeGeneration);
        }
      }
      const sibling = await controlSiblingArchiveBarrier(id, "prepare", operationId);
      if (!current()) return;
      if (sibling?.hadRuntime) {
        if (sibling.execution.active || sibling.execution.queuedCount > 0) { await update("waiting", "archive_session_busy"); return; }
        upsertRuntime(id, "sibling", sibling.runtimeGeneration);
        if (await handleBarrier("sibling", id, sibling.runtimeGeneration, sibling.observation) === "wait") return;
        remoteGenerations.set(id, sibling.runtimeGeneration);
      }
    }
    if (!current()) return;
    if (JSON.stringify(intent.initialRuntimes) !== JSON.stringify(observedRuntimes)) {
      await update("waiting", intent.reason ?? "archive_runtime_observed", undefined, observedRuntimes);
      if (!current()) return;
    }
    const allowUnreadySubtree = [...localGenerations.keys()].some((id) => allowUnready.has(id));
    for (const [path, id] of members) {
      if (!localGenerations.has(id)) continue;
      await closeIdleSession(id, path, {
        operationId,
        generations: localGenerations,
        ...(allowUnreadySubtree ? { allowUnreadyBarrier: true } : {}),
      });
      if (!current()) return;
    }
    for (const id of remoteGenerations.keys()) {
      await closeSiblingArchiveRuntimes(id, operationId, remoteGenerations, allowUnready.has(id));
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
      const target = join(targetRoot, sourceRelative);
      const manifest = prepareSessionMoveManifest(source, target, destination);
      moving = await transitionArchiveIntent({ deviceId, operationId, expectedRevision: intent.revision, phase: "moving", reason: null, initialRuntimes: [], backgroundWork: null, manifest });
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
