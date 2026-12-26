import { readCatalogMetadata } from "@/lib/catalog-metadata";
import { projectSessionRuns } from "@/lib/session-run-projection";
import { readActivityConfig, localDeviceIdentity, configuredPeerList, peerUrlForChannel } from "@/lib/activity-peers";
import { NextResponse } from "next/server";
import { attachSessionProjectInfo, createSessionIdentityRead, mergeSessionLists, readSessionCatalogRows, readSessionInfoReadOnly, resolveParentSessionIdReadOnly, SessionInventoryError, SessionPathConflictError } from "@/lib/session-reader";
import { listSessionMoveIntents, projectSessionMoveIntent } from "@/lib/session-archive-intent";
import { pendingArchiveSessionIds } from "@/lib/session-archive-visibility";
import { isSessionArchiveIntentView, type SessionArchiveStatusUnavailableReason } from "@/lib/session-activity-types";
import { recordScannedSessionActivityMetadata, type ScannedSessionActivityMetadata } from "@/lib/session-list-scanner";
import { getSessionTailReadAsync } from "@/lib/session-tail-reader";
import { compactSessionListInfo } from "@/lib/session-list-payload";
import { lineageParentId, resolveNearestLineageAncestorAsync } from "@/lib/session-lineage";
import { isHiddenRelation } from "@/lib/session-family";
import { getRpcSession, getRpcSessionInfos, getWaitingForUserRpcSessionIds, getWaitingForUserRequests, getRunningRpcSessionIds, restorePersistedQuestionAnalysisJobs } from "@/lib/rpc-manager";
import { getProjectIdentity, projectIdentityKey } from "@/lib/project-identity";
import { peekProject } from "@/lib/worktree";
import { listKnownProjects } from "@/lib/known-projects";
import { readSessionActivitySnapshot } from "@/lib/session-activity";
import { shouldShowRetryingStatus } from "@/lib/session-activity-status";
import { readSiblingExecution } from "@/lib/session-channel-control";
import type { SessionExecutionState } from "@/lib/session-execution";
import { getSubagentActivityForSessions, readSubagentActivitySnapshot, type SubagentActivitySnapshot, type SubagentSessionActivity } from "@/lib/subagent-activity";
import { isHiddenInState, readHiddenState, type HiddenState } from "@/lib/hidden-state";
import { readFavoriteState } from "@/lib/favorite-state";
import { filterSessionsByCategory, readSessionCategoryState, sessionCategoryFromState, type SessionStorageCategory } from "@/lib/session-category-state";
import { isSessionStorageCategory, sessionStorageScopeFor, type SessionStorageScope } from "@/lib/session-storage-scope";
import { readViewedState } from "@/lib/viewed-state";
import { applySubprojectAssignments, listSubprojectSortSettings, listSubprojects } from "@/lib/subproject-state";
import { readEffectiveSessionRecap } from "@/lib/session-recap-branch";
import { isContinuationPrompt, textContent } from "@/lib/user-question";
import { startServerPerf } from "@/lib/perf";
import type {
  KnownProjectEntry,
  SessionActivityDevice,
  SessionActivityItem,
  SessionActivityResponse,
  SessionArchiveIntentView,
  SessionRunRecord,
  SessionActivitySubproject,
} from "@/lib/session-activity-types";
import type { SessionInfo } from "@/lib/types";

export const dynamic = "force-dynamic";

const JUST_COMPLETED_MS = 5 * 60 * 1000;
// Allow for transient peer delays; successful results are retained briefly between polls.
const PEER_TIMEOUT_MS = 3000;
interface PeerResult {
  metadataWarnings?: SessionActivityResponse["metadataWarnings"];
  device: SessionActivityDevice;
  sessions: SessionActivityItem[];
  archiveIntents: SessionArchiveIntentView[];
  archiveStatusUnavailable?: SessionArchiveStatusUnavailableReason;
  knownProjects: KnownProjectEntry[];
  subprojects: SessionActivitySubproject[];
  subprojectSortSettings: NonNullable<SessionActivityResponse["subprojectSortSettings"]>;
  /** 该 peer 自述的隐藏清单（含设备自身是否被隐藏）。 */
  hidden?: HiddenState;
}

type PeerResponseFailureReason = "protocol_unavailable" | "invalid_response";
type PeerResponseError = Error & { peerReason: PeerResponseFailureReason };

function peerResponseError(reason: PeerResponseFailureReason, message: string): PeerResponseError {
  return Object.assign(new Error(message), { peerReason: reason });
}

const readConfig = readActivityConfig;
const localDevice = localDeviceIdentity;
const configuredPeers = configuredPeerList;

// Cost is deliberately omitted here. Activity rows load it from the dedicated
// cost route only after entering the viewport, so the session list never prices
// every JSONL file during its initial refresh.
type SessionEntryWithMetadata = {
  type?: string;
  customType?: unknown;
  data?: unknown;
  modelId?: unknown;
  provider?: unknown;
  timestamp?: unknown;
  message?: {
    role?: unknown;
    provider?: unknown;
    model?: unknown;
    stopReason?: unknown;
    content?: unknown;
  };
};

async function sessionMetadata(session: SessionInfo, persist: boolean, scanned?: ScannedSessionActivityMetadata): Promise<ScannedSessionActivityMetadata> {
  if (scanned) return scanned;
  if (session.transient) return {};
  // Old indexes can lack activity metadata. Backfill from a bounded, identity-checked tail.
  const tail = await getSessionTailReadAsync(session.path).catch(() => undefined);
  if (!tail || tail.header.id !== session.id) return {};
  const entries = tail.entries;
  let modelName: string | undefined;
  let lastUserMessage: string | undefined;
  let lastAskedAt: string | undefined;
  let newestMessageRole: string | undefined;
  let hasErrorTail = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as SessionEntryWithMetadata;
    if (!modelName && entry.type === "message" && entry.message?.role === "assistant") {
      const provider = typeof entry.message.provider === "string" ? entry.message.provider.trim() : "";
      const model = typeof entry.message.model === "string" ? entry.message.model.trim() : "";
      if (model) modelName = provider ? `${provider}/${model}` : model;
    }
    if (!modelName && entry.type === "model_change" && typeof entry.modelId === "string" && entry.modelId.trim()) {
      const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
      modelName = provider ? `${provider}/${entry.modelId.trim()}` : entry.modelId.trim();
    }
    if (!modelName && entry.type === "custom" && entry.customType === "pi-web:subagent" && entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)) {
      const model = (entry.data as { model?: unknown }).model;
      if (typeof model === "string" && model.trim()) modelName = model.trim();
    }
    if (entry.type !== "message" || !entry.message) continue;
    // The newest message decides whether the session is stuck behind a
    // failed assistant turn: an assistant error entry newer than the last
    // user message means the tail is a pending retry (auto or manual), not
    // a fresh turn already answered by a newer user message.
    if (newestMessageRole === undefined) {
      newestMessageRole = String(entry.message.role);
      hasErrorTail = entry.message.role === "assistant" && entry.message.stopReason === "error";
    }
    if (!lastUserMessage && entry.message.role === "user") {
      const message = textContent(entry.message.content);
      if (message && !isContinuationPrompt(message)) {
        lastUserMessage = message;
        if (typeof entry.timestamp === "string") lastAskedAt = entry.timestamp;
      }
    }
  }
  const fingerprint = { size: tail.fileSize, mtimeMs: tail.fileMtimeMs, ctimeMs: tail.fileCtimeMs, dev: tail.fileDev, ino: tail.fileIno };
  try {
    const lastRecap = await readEffectiveSessionRecap(session.path, session.id, fingerprint, tail);
    const metadata = { modelName, lastUserMessage, lastAskedAt, lastRecap, hasErrorTail };
    if (persist) recordScannedSessionActivityMetadata(session.path, fingerprint, metadata);
    return metadata;
  } catch {
    // A changed or unreadable file cannot safely provide a branch recap.
    return { modelName, lastUserMessage, lastAskedAt, hasErrorTail };
  }
}

function sessionActivity(
  session: SessionInfo,
  device: SessionActivityDevice,
  records: SessionRunRecord[],
  runningSessionIds: Set<string>,
  waitingForUserSessionIds: Set<string>,
  waitingRequestIdsBySession: ReadonlyMap<string, string[]>,
  subagentActivity: SubagentSessionActivity | undefined,
  nowMs: number,
  favoriteSessionIds: ReadonlySet<string>,
  categoryBySessionId: ReadonlyMap<string, SessionStorageCategory>,
  metadata: Awaited<ReturnType<typeof sessionMetadata>>,
  siblingExecution: SessionExecutionState | undefined,
  unattendedSessionIds: ReadonlySet<string>,
  subagentSnapshot?: SubagentActivitySnapshot,
): SessionActivityItem {
  const projectRoot = session.projectRoot || session.cwd;
  const project = getProjectIdentity(projectRoot);
  const rpc = getRpcSession(session.id);
  const execution = rpc?.getExecutionState(subagentSnapshot) ?? siblingExecution;
  const persistedSubagentStatus = session.relation?.kind === "subagent" ? session.relation.status : undefined;
  // A terminal runtime observation is newer evidence than a stale relation status
  // inferred from a child transcript that may have been interrupted or oversized.
  const subagentTerminalObserved = subagentActivity?.active !== true && subagentActivity?.terminalState !== undefined;
  const persistedSubagentActive = !subagentTerminalObserved
    && (persistedSubagentStatus === "starting" || persistedSubagentStatus === "queued" || persistedSubagentStatus === "running");
  const subagentTerminalFailure = subagentActivity?.terminalState === "failed"
    || subagentActivity?.terminalState === "partial"
    || subagentActivity?.terminalState === "rejected"
    || persistedSubagentStatus === "failed";
  const subagentTerminalAbort = subagentActivity?.terminalState === "stopped"
    || persistedSubagentStatus === "aborted"
    || persistedSubagentStatus === "interrupted";
  const subagentJustCompleted = subagentActivity?.terminalState === "completed"
    && typeof subagentActivity.terminalAt === "number"
    && nowMs - subagentActivity.terminalAt >= 0
    && nowMs - subagentActivity.terminalAt <= JUST_COMPLETED_MS;
  const active = runningSessionIds.has(session.id) || subagentActivity?.active === true || persistedSubagentActive || execution?.active === true;
  // Only pending extension UI requests (ask_user/select/confirm/input/editor)
  // are user-facing waits. A child supervisor request is internal activity.
  const waitingForUser = waitingForUserSessionIds.has(session.id);
  // Current runtime activity must never rewrite a historical run or invent an ID.
  const liveExecuting = rpc?.isStreaming === true || rpc?.isPromptRunning === true || subagentActivity?.active === true || persistedSubagentActive
    || execution?.parentActive === true || Boolean(execution?.backgroundRunIds.length);
  const { runs: sessionRuns, currentActivity } = projectSessionRuns(records, session.id, liveExecuting);
  const latestRun = sessionRuns[0] ?? null;
  const completedAt = latestRun?.completedAt ? Date.parse(latestRun.completedAt) : NaN;
  // A retry label describes queued retry work. Once the provider has resumed
  // an actual stream, show the ordinary running state even for a retry attempt.
  const schedulerActive = Boolean(execution?.retrying ?? (rpc?.getSchedulerState()?.active === true));
  const retryInFlight = rpc?.isRetryInFlight() === true;
  const userPromptActive = rpc?.isUserPromptActive() === true;
  const retrying = shouldShowRetryingStatus({
    streaming: rpc?.isStreaming === true || Boolean(!rpc && execution?.parentActive && !execution.retrying),
    retryInFlight: retryInFlight || Boolean(!rpc && execution?.retrying),
    userPromptActive,
    schedulerActive,
    active,
    hasErrorTail: !execution && !subagentActivity?.active && metadata.hasErrorTail === true,
    latestRunStatus: latestRun?.status ?? null,
  });
  let status: SessionActivityItem["status"] = "idle";
  if (waitingForUser) status = "waiting_user";
  else if (retrying) status = "retrying";
  else if (liveExecuting || latestRun?.status === "running") status = "running";
  // A parent's persisted run is authoritative. Child terminal observations fill
  // a row with no parent run, but cannot rewrite the parent's own outcome.
  else if (latestRun?.status === "failed") status = "failed";
  else if (latestRun?.status === "aborted") status = "aborted";
  else if (latestRun?.status === "unknown" && metadata.hasErrorTail) status = "failed";
  else if (latestRun?.status === "unknown") status = "unknown";
  else if (Number.isFinite(completedAt) && nowMs - completedAt <= JUST_COMPLETED_MS) status = "just_completed";
  else if (!latestRun && subagentTerminalFailure) status = "failed";
  else if (!latestRun && subagentTerminalAbort) status = "aborted";
  else if (!latestRun && subagentJustCompleted) status = "just_completed";

  // SessionInfo.modified is the timestamp of the newest user or assistant message.
  const lastActivityAt = session.modified;

  const unattended = execution?.unattended ?? (rpc?.getUnattendedConfigured()
    ? rpc.getUnattendedEnabled()
    : unattendedSessionIds.has(session.id));
  return {
    device,
    // Activity rows only need bounded display/session identity metadata. Keep
    // the full transcript available through the session history endpoint.
    session: compactSessionListInfo(session),
    favorite: !session.archived && favoriteSessionIds.has(session.id),
    category: session.archived ? undefined : categoryBySessionId.get(session.id),
    // Keep activity project identity aligned with SessionInfo and mutation routes.
    projectKey: session.projectKey ?? project.key,
    projectLabel: project.label,
    status,
    unattended,
    modelName: metadata.modelName,
    lastUserMessage: metadata.lastUserMessage,
    lastAskedAt: metadata.lastAskedAt,
    lastRecap: metadata.lastRecap,
    lastActivityAt,
    latestRun,
    currentActivity,
    execution,
    runs: sessionRuns,
    ...(subagentActivity?.terminalState ? {
      subagentTerminalState: subagentActivity.terminalState,
      ...(typeof subagentActivity.terminalAt === "number" ? { subagentTerminalAt: subagentActivity.terminalAt } : {}),
    } : {}),
    waitingRequestIds: waitingForUser ? waitingRequestIdsBySession.get(session.id) : undefined,
  };
}

type LocalActivityScope = "local" | "hidden" | "favorites" | "to_discuss" | "to_revise" | "to_verify" | "completed";

async function buildLocalResponse(includeArchived: boolean, scope: LocalActivityScope, force = false, observeOnly = false, completionView = false, peersSettled?: Promise<unknown>): Promise<SessionActivityResponse> {
  const generatedAt = new Date().toISOString();
  const identityRead = createSessionIdentityRead();
  const config = readConfig();
  const device = localDevice(config, generatedAt);
  const projectPathIdentityKeys = (value: string): string[] => {
    const path = value.trim();
    if (!path) return [];
    const key = projectIdentityKey(path);
    return [...new Set([path, key, `path:${key}`])];
  };
  let preliminaryFavorites: Set<string> | null = null;
  if (scope === "favorites" && !completionView) {
    preliminaryFavorites = new Set();
    try { preliminaryFavorites = new Set(readFavoriteState().sessions); } catch { /* catalog reports the final read failure */ }
  }
  const listOptions = { force, ...(observeOnly ? { readOnly: true } : {}), ...(preliminaryFavorites ? { projectSessionIds: preliminaryFavorites } : {}) };
  const [catalog, runtimeSessions] = await Promise.all([
    readSessionCatalogRows(includeArchived, listOptions, identityRead),
    includeArchived ? Promise.resolve([]) : attachSessionProjectInfo(getRpcSessionInfos(), preliminaryFavorites ?? undefined, identityRead),
  ]);
  const sessions = applySubprojectAssignments(mergeSessionLists(catalog.sessions, runtimeSessions, { includeArchived }));
  // Context-source lineage is not a native fork parent and must not become one.
  const canProjectNativeParentSessionId = (session: Pick<SessionInfo, "parentSessionId" | "contextSourceSessionId">): boolean => Boolean(session.parentSessionId) || !session.contextSourceSessionId;
  const loadMetadata = (session: SessionInfo) => sessionMetadata(session, !observeOnly, catalog.activity.get(session.path));

  // Reparent orphaned active sessions to their nearest active ancestor if the
  // direct parent was archived or removed, preserving session hierarchy.
  const activeIds = new Set(sessions.map((session) => session.id));
  const nearestAncestorByMissingId = new Map<string, string | undefined>();
  let storedParents: ReturnType<typeof identityRead.readArchived> | undefined;
  const parentPaths = new Map<string, string | null>();
  const storedParent = async (id: string) => {
    const lookup = await (storedParents ??= identityRead.readArchived());
    const parent = lookup.find(id);
    return parent?.contextSourceSessionId || (parent?.parentSessionPath
      ? resolveParentSessionIdReadOnly(parent.parentSessionPath, undefined, parentPaths) : undefined);
  };
  for (const session of sessions) {
    const directParentId = lineageParentId(session);
    if (!directParentId || activeIds.has(directParentId)) continue;
    if (!nearestAncestorByMissingId.has(directParentId)) {
      const nearest = await resolveNearestLineageAncestorAsync(
        directParentId,
        storedParent,
        (id) => activeIds.has(id),
      );
      nearestAncestorByMissingId.set(directParentId, nearest);
    }
    const nearest = nearestAncestorByMissingId.get(directParentId);
    if (nearest && canProjectNativeParentSessionId(session)) {
      session.parentSessionId = nearest;
      if (session.relation?.kind === "fork") {
        session.relation.originSessionId = nearest;
      }
    }
  }
  // Favorites are the only sessions that can appear in this view.
  const metadataSessions = preliminaryFavorites ? sessions.filter((session) => preliminaryFavorites.has(session.id)) : sessions;
  const metadataById = new Map(await Promise.all(metadataSessions.map(async session => [session.id, await loadMetadata(session)] as const)));
  let siblingObservation = await readSiblingExecution();
  const metadata = readCatalogMetadata(device.id, {hidden:readHiddenState, favorites:readFavoriteState, categories:readSessionCategoryState, viewed:readViewedState});
  const visibilityAvailable = metadata.hidden !== null;
  const hidden = metadata.hidden ?? {sessions:[],projects:[],devices:[device.id],visibleSessions:[]};
  const favoriteSessionIds = new Set(metadata.favorites.sessions);
  if (preliminaryFavorites) {
    const newlyFavorited = sessions.filter((session) => favoriteSessionIds.has(session.id) && !metadataById.has(session.id));
    if (newlyFavorited.length) {
      const enriched = applySubprojectAssignments(await attachSessionProjectInfo(newlyFavorited, undefined, identityRead));
      const enrichedById = new Map(enriched.map((session) => [session.id, session]));
      for (let index = 0; index < sessions.length; index += 1) {
        sessions[index] = enrichedById.get(sessions[index].id) ?? sessions[index];
      }
      await Promise.all(enriched.map(async (session) => metadataById.set(session.id, await loadMetadata(session))));
      siblingObservation = await readSiblingExecution();
    }
  }
  await peersSettled;
  const archiveLookup = storedParents && await storedParents;
  await identityRead.verify(catalog.verify);
  const intents = listSessionMoveIntents(device.id);
  const pendingIds = pendingArchiveSessionIds(intents, sessions);
  // Complete asynchronous enrichment before taking the runtime/queue/run-history cut.
  const siblingExecution = siblingObservation.execution;
  const categoryState = metadata.categories;
  const categoryBySessionId = new Map<string, SessionStorageCategory>();
  const categorizedIds = new Set([...(categoryState?.to_discuss ?? []), ...(categoryState?.to_revise ?? []), ...(categoryState?.to_verify ?? []), ...(categoryState?.completed ?? [])]);
  for (const id of categorizedIds) {
    const category = sessionCategoryFromState(categoryState, id);
    if (category) categoryBySessionId.set(id, category);
  }
  const categoryScope: SessionStorageCategory | null | undefined = scope === "local"
    ? null : scope === "to_discuss" || scope === "to_revise" || scope === "to_verify" || scope === "completed" ? scope : undefined;
  const storageScope: SessionStorageScope = scope === "local" ? "normal" : scope;
  const scopedSessions = includeArchived || completionView || categoryScope === undefined
    ? sessions
    : filterSessionsByCategory(sessions, categoryState, categoryScope);
  const scopedIds = new Set(scopedSessions.map(session => session.id));
  const byId = new Map(sessions.map(session => [session.id, session]));
  for (const session of scopedSessions) {
    let parentId = lineageParentId(session);
    const seen = new Set<string>([session.id]);
    while (parentId && !scopedIds.has(parentId) && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      parentId = lineageParentId(parent);
    }
    if (parentId && scopedIds.has(parentId) && canProjectNativeParentSessionId(session)) {
      session.parentSessionId = parentId;
      if (session.relation?.kind === "fork") session.relation.originSessionId = parentId;
    }
  }
  if (!observeOnly && !includeArchived) void restorePersistedQuestionAnalysisJobs(scopedSessions.filter(session => !pendingIds.has(session.id)).map(session => ({ id: session.id, path: session.path })));
  const deviceHidden = hidden.devices.includes(device.id);
  const { records, unattendedSessionIds } = readSessionActivitySnapshot();
  const runningSessionIds = new Set(getRunningRpcSessionIds());
  const waitingForUserSessionIds = new Set(getWaitingForUserRpcSessionIds());
  const waitingRequestIdsBySession = new Map(getWaitingForUserRequests().map((entry) => [entry.sessionId, entry.requestIds]));
  const subagentSnapshot = sessions.length ? readSubagentActivitySnapshot() : undefined;
  const subagentActivityBySession = getSubagentActivityForSessions(sessions, subagentSnapshot);
  const nowMs = Date.now();
  // 隐藏语义（联动）：设备被隐藏 → 全部活动会话隐藏；项目 key 被隐藏 → 该项目活动会话隐藏。
  // 归档会话独立于这些收纳状态，只在归档视图按生命周期展示。
  // scope=local 只返回未隐藏项；scope=hidden 只返回被隐藏项；scope=favorites 只返回收藏会话；
  // scope=to_discuss / to_revise / to_verify / completed 返回对应收纳分类会话。
  const activitySessions = preliminaryFavorites ? scopedSessions.filter((session) => favoriteSessionIds.has(session.id)) : scopedSessions;
  const activities = activitySessions.map((session) => {
    const item = sessionActivity(session, device, records, runningSessionIds, waitingForUserSessionIds, waitingRequestIdsBySession, subagentActivityBySession.get(session.id), nowMs, favoriteSessionIds, categoryBySessionId, metadataById.get(session.id)!, siblingExecution[session.id], unattendedSessionIds, subagentSnapshot);
    const classification = sessionStorageScopeFor({
      archived: item.session.archived,
      category: item.category,
      favorite: item.favorite === true,
      hidden: isHiddenInState(hidden, device.id, item.session.id, item.projectKey, item.session.archived),
    });
    return { item, classification };
  })
    .filter(({ item, classification }) => !pendingIds.has(item.session.id) && visibilityAvailable && (completionView || classification === storageScope))
    .map(({ item, classification }) => ({
      ...item,
      projectHidden: !item.session.archived && hidden.projects.includes(item.projectKey),
      favorite: classification === "favorites",
      category: isSessionStorageCategory(classification) ? classification : undefined,
    }))
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));

  const archiveIntents = (await Promise.all(intents.map(async (intent): Promise<SessionArchiveIntentView | null> => {
    const session = byId.get(intent.sessionId) ?? await readSessionInfoReadOnly(intent.sessionId).catch(() => null);
    const projectKey = session?.projectKey ?? (session?.cwd ? projectIdentityKey(session.cwd) : "");
    const classification = sessionStorageScopeFor({ archived: session?.archived,
      category: categoryBySessionId.get(intent.sessionId),
      favorite: favoriteSessionIds.has(intent.sessionId),
      hidden: isHiddenInState(hidden, device.id, intent.sessionId, projectKey, session?.archived) });
    if (!visibilityAvailable || (!completionView && classification !== storageScope)) return null;
    return { ...projectSessionMoveIntent(intent), session: session ? compactSessionListInfo(session) : null, device };
  }))).filter((intent): intent is SessionArchiveIntentView => intent !== null);

  const scopedProjectKeys = new Set(
    activities
      .filter((item) => !isHiddenRelation(item.session.relation))
      .flatMap((item) => [
        item.projectKey,
        ...projectPathIdentityKeys(item.session.projectRoot ?? item.session.cwd ?? ""),
      ]),
  );
  const visibleKnownProjects = listKnownProjects().filter((project) => {
    if (!visibilityAvailable) return false;
    const keys = projectPathIdentityKeys(project.path);
    if (scope === "hidden") return deviceHidden || keys.some((candidate) => hidden.projects.includes(candidate));
    if (scope === "favorites" || scope === "to_discuss" || scope === "to_revise" || scope === "to_verify" || scope === "completed") {
      return keys.some((candidate) => scopedProjectKeys.has(candidate));
    }
    return !(deviceHidden || keys.some((candidate) => hidden.projects.includes(candidate)));
  });
  // Git state is display-only; an unprobed project remains unknown until its background lookup completes.
  const knownProjects = visibleKnownProjects.map((project) => {
    const projectInfo = peekProject(project.path);
    return {
      deviceId: device.id,
      path: project.path,
      addedAt: project.addedAt,
      key: projectIdentityKey(project.path),
      hidden: hidden.projects.includes(projectIdentityKey(project.path)),
      label: getProjectIdentity(project.path).label,
      ...(projectInfo ? { isGit: projectInfo.isGit } : {}),
    };
  });

  return {
    metadataWarnings: [
      ...metadata.warnings,
      ...(catalog.hasHeaderlessMetadata || archiveLookup?.hasHeaderlessMetadata
        ? [{ deviceId: device.id, domain: "inventory" as const, code: "headerless_session_metadata" as const }] : []),
      ...(siblingObservation.complete ? [] : [{ deviceId: device.id, domain: "execution" as const, code: "execution_observation_incomplete" as const }]),
    ],
    schemaVersion: 1,
    ...(completionView ? { view: "completion" as const } : {}),
    scope,
    generatedAt,
    device,
    devices: [device],
    sessions: activities,
    archiveIntents,
    archiveStatusUnavailable: [],
    knownProjects,
    subprojects: (visibilityAvailable ? listSubprojects() : []).map((subproject) => ({ ...subproject, deviceId: device.id })),
    subprojectSortSettings: (visibilityAvailable ? listSubprojectSortSettings() : []).map((setting) => ({ ...setting, deviceId: device.id })),
    viewedAt: metadata.viewed,
    hidden,
  };
}

const LOCAL_RESPONSE_RETRY_ATTEMPTS = 2;

/** A catalog can change while metadata is being enriched; retry one complete snapshot before failing closed. */
async function buildLocalResponseWithRetry(
  includeArchived: boolean,
  scope: LocalActivityScope,
  force = false,
  observeOnly = false,
  completionView = false,
  peersSettled?: Promise<unknown>,
): Promise<SessionActivityResponse> {
  for (let attempt = 0; attempt < LOCAL_RESPONSE_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await buildLocalResponse(includeArchived, scope, force, observeOnly, completionView, peersSettled);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      const retryable = code === "session_inventory_changed" || code === "session_inventory_unavailable";
      if (!retryable || attempt + 1 >= LOCAL_RESPONSE_RETRY_ATTEMPTS) throw error;
    }
  }
  throw new Error("Session activity snapshot retry exhausted");
}

// Peers are fetched on demand by activity events and the visible-page snapshot
// fallback; each live fetch waits for the slowest peer. A short TTL keeps
// concurrent panels bounded without hiding an event-targeted refresh, while a
// brief failure cooldown prevents unreachable peers from stalling every poll.
const peerResultCache = new Map<string, { fetchedAt: number; result: PeerResult; failed?: boolean }>();
const peerInFlight = new Map<string, Promise<PeerResult>>();
const PEER_RESULT_CACHE_TTL_MS = 4_000;
const PEER_FAILURE_COOLDOWN_MS = 15_000;

async function fetchPeer(peer: { id: string; name: string; url: string }, fetchUrl: string, scope: LocalActivityScope = "local", includeArchived = false, force = false, observeOnly = false, completionView = false): Promise<PeerResult> {
  const baseUrl = fetchUrl.replace(/\/$/, "");
  const cacheKey = `${peer.id}:${baseUrl}:${scope}:${includeArchived ? "archived" : "active"}:${observeOnly ? "observe" : "activity"}:${completionView ? "completion" : "list"}`;
  const cachedPeer = peerResultCache.get(cacheKey);
  const cacheTtl = cachedPeer?.failed ? PEER_FAILURE_COOLDOWN_MS : PEER_RESULT_CACHE_TTL_MS;
  if (!force && cachedPeer && Date.now() - cachedPeer.fetchedAt < cacheTtl) return cachedPeer.result;
  if (!force) {
    const existing = peerInFlight.get(cacheKey);
    if (existing) return existing;
  }
  const request = (async (): Promise<PeerResult> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PEER_TIMEOUT_MS);
    const device: SessionActivityDevice = { id: peer.id, name: peer.name, url: peer.url };
    try {
      // 对端永远返回本机视角，不继续聚合；否则请求会递归拉 peers。
      const scopeQuery = scope === "hidden"
        ? "hidden&local=1"
        : scope === "favorites"
          ? "favorites&local=1"
          : scope === "to_discuss"
            ? "to_discuss&local=1"
            : scope === "to_revise"
              ? "to_revise&local=1"
              : scope === "to_verify"
                ? "to_verify&local=1"
                : scope === "completed"
                  ? "completed&local=1"
                  : "local";
      // Older peers cannot prove the observe-only contract. Do not fall back to
      // session-runs: that endpoint may resume pending analysis jobs.
      const route = observeOnly ? "/api/reader/session-catalog" : "/api/session-runs";
      const response = await fetch(`${baseUrl}${route}?scope=${scopeQuery}${includeArchived ? "&archived=1" : ""}${force ? "&force=1" : ""}${completionView ? "&view=completion" : ""}`, {
        cache: "no-store",
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (!response.ok) throw peerResponseError("invalid_response", `HTTP ${response.status}`);
      let payload: Partial<SessionActivityResponse> & {
        observation?: { schemaVersion?: number; readOnly?: boolean; runtimeStartAttempted?: boolean; writeSideEffects?: boolean };
      };
      try {
        payload = await response.json() as Partial<SessionActivityResponse> & {
          observation?: { schemaVersion?: number; readOnly?: boolean; runtimeStartAttempted?: boolean; writeSideEffects?: boolean };
        };
      } catch {
        throw peerResponseError("invalid_response", "invalid response");
      }
      if (payload.schemaVersion !== 1 || !Array.isArray(payload.sessions)) throw peerResponseError("invalid_response", "invalid response");
      if (!payload.device || payload.device.id !== peer.id) throw peerResponseError("invalid_response", "peer identity mismatch");
      if (completionView && payload.view !== "completion") throw peerResponseError("protocol_unavailable", "peer completion view unavailable");
      if (observeOnly && (payload.observation?.schemaVersion !== 1 || payload.observation.readOnly !== true
        || payload.observation.runtimeStartAttempted !== false || payload.observation.writeSideEffects !== false)) {
        throw peerResponseError("protocol_unavailable", "peer observe-only contract unavailable");
      }
      const onlineDevice = { ...device, online: true, lastSeenAt: new Date().toISOString() };
      const archiveStatusUnavailable: SessionArchiveStatusUnavailableReason | undefined = payload.archiveIntents === undefined
        ? "protocol_unavailable"
        : !Array.isArray(payload.archiveIntents) || !payload.archiveIntents.every((intent) => isSessionArchiveIntentView(intent, peer.id))
          ? "invalid_response"
          : undefined;
      const archiveStatusAvailable = archiveStatusUnavailable === undefined;
      const result: PeerResult = {
        device: onlineDevice,
        metadataWarnings: (payload.metadataWarnings ?? []).filter(warning => warning.deviceId === peer.id),
        sessions: archiveStatusAvailable ? payload.sessions.map((item) => ({ ...item, device: onlineDevice })) : [],
        archiveIntents: archiveStatusAvailable ? payload.archiveIntents!.map((intent) => ({ ...intent, device: onlineDevice })) : [],
        ...(archiveStatusUnavailable ? { archiveStatusUnavailable } : {}),
        knownProjects: (payload.knownProjects ?? []).map((entry) => ({ ...entry, deviceId: device.id })),
        subprojects: (payload.subprojects ?? []).map((entry) => ({ ...entry, deviceId: device.id })),
        subprojectSortSettings: (payload.subprojectSortSettings ?? []).map((entry) => ({ ...entry, deviceId: device.id })),
        hidden: payload.hidden,
      };
      peerResultCache.set(cacheKey, { fetchedAt: Date.now(), result });
      return result;
    } catch (error) {
      const peerReason = error instanceof Error && "peerReason" in error
        && (error.peerReason === "protocol_unavailable" || error.peerReason === "invalid_response")
        ? error.peerReason
        : undefined;
      const reason: SessionArchiveStatusUnavailableReason = peerReason
        ?? (error instanceof Error && error.name === "AbortError" ? "timeout" : "offline");
      const online = reason === "protocol_unavailable" || reason === "invalid_response";
      const result: PeerResult = {
        device: online
          ? { ...device, online: true, lastSeenAt: new Date().toISOString() }
          : { ...device, online: false, error: reason === "timeout" ? "timeout" : "offline" },
        sessions: [],
        archiveIntents: [],
        archiveStatusUnavailable: reason,
        knownProjects: [],
        subprojects: [],
        subprojectSortSettings: [],
        hidden: { sessions: [], projects: [], devices: [], visibleSessions: [] },
      };
      peerResultCache.set(cacheKey, { fetchedAt: Date.now(), result, failed: !online });
      return result;
    } finally {
      clearTimeout(timeout);
    }
  })();
  if (!force) peerInFlight.set(cacheKey, request);
  try {
    return await request;
  } finally {
    if (peerInFlight.get(cacheKey) === request) peerInFlight.delete(cacheKey);
  }
}

export async function GET(req: Request) {
  const perf = startServerPerf("GET /api/session-runs");
  let observeOnly = false;
  let observation: {
    schemaVersion: number; readOnly: boolean; runtimeStartAttempted: boolean; writeSideEffects: boolean;
  } | undefined;
  try {
    const url = new URL(req.url);
    const completionView = url.searchParams.get("view") === "completion";
    observeOnly = completionView || url.searchParams.get("observeOnly") === "1";
    if (observeOnly) {
      observation = {
        schemaVersion: 1, readOnly: true, runtimeStartAttempted: false, writeSideEffects: false,
      };
    }
    const params = url.searchParams;
    const includeArchived = params.get("archived") === "1";
    const force = params.get("force") === "1";
    // 事件驱动刷新带 &refresh=<deviceId>：只绕过**变更设备**的 peer 缓存；
    // 通用 &refresh=1 刷新在线对端，保留近期超时/离线冷却，避免轮询反复卡死。
    const refreshPeer = params.get("refresh");
    if (refreshPeer) {
      if (refreshPeer === "1") {
        for (const [key, entry] of [...peerResultCache.entries()]) {
          if (entry.failed) continue;
          if (!completionView || key.endsWith(":completion")) peerResultCache.delete(key);
        }
      } else {
        const peerId = decodeURIComponent(refreshPeer);
        for (const key of [...peerResultCache.keys()]) {
          if (key.startsWith(`${peerId}:`)) peerResultCache.delete(key);
        }
      }
    }
    const scopeParam = params.get("scope");
    const validScopes: LocalActivityScope[] = ["local", "hidden", "favorites", "to_discuss", "to_revise", "to_verify", "completed"];
    const scope = validScopes.includes(scopeParam as LocalActivityScope) ? (scopeParam as LocalActivityScope) : "all";
    const hiddenScope = scope === "hidden";
    const collectionScope = hiddenScope || scope === "favorites" || scope === "to_discuss" || scope === "to_revise" || scope === "to_verify" || scope === "completed";
    const localScope: LocalActivityScope = hiddenScope ? "hidden" : collectionScope ? (scope as LocalActivityScope) : "local";
    const localOnly = params.get("local") === "1";
    const aggregatePeers = scope !== "local" && !localOnly;
    const config = aggregatePeers ? readConfig() : null;
    const peers = config ? configuredPeers(config, localDevice(config, new Date().toISOString())) : [];
    const refreshedPeerId = refreshPeer && refreshPeer !== "1" ? decodeURIComponent(refreshPeer) : null;
    // Start peer requests alongside local assembly so remote round-trips overlap local work.
    const peerPromise = aggregatePeers
      ? Promise.allSettled(peers.map((peer) => fetchPeer(
        peer,
        peerUrlForChannel(peer.url, req.url, req.headers),
        collectionScope ? localScope : "local",
        includeArchived,
        force && (!refreshPeer || refreshPeer === "1" || peer.id === refreshedPeerId),
        observeOnly,
        completionView,
      )))
      : null;
    const local = {
      ...await buildLocalResponseWithRetry(includeArchived, localScope, force, observeOnly, completionView, peerPromise ?? undefined),
      ...(observation ? { observation } : {}),
    };
    perf?.span("local");
    if (scope === "local") {
      const response = NextResponse.json(local, { headers: { "Cache-Control": "no-store" } });
      perf?.span("assemble");
      return perf?.attach(response) ?? response;
    }
    // 对端视角请求（fetchPeer 带 &local=1）：只回本机数据，不聚合 peers。
    if (localOnly || !peerPromise || !config) {
      const response = NextResponse.json(local, { headers: { "Cache-Control": "no-store" } });
      perf?.span("assemble");
      return perf?.attach(response) ?? response;
    }

    const peerResults = await peerPromise;
    perf?.span("peer-fetch");
    const normalizedPeerResults: PeerResult[] = peerResults.map((result, index) => {
      if (result.status === "fulfilled") return result.value;
      const peer = peers[index];
      return {
        device: { id: peer.id, name: peer.name, url: peer.url, online: false, error: "offline" },
        sessions: [],
        archiveIntents: [],
        archiveStatusUnavailable: "offline",
        knownProjects: [],
        subprojects: [],
        subprojectSortSettings: [],
        hidden: { sessions: [], projects: [], devices: [], visibleSessions: [] },
      };
    });
    perf?.span("peer-normalize");
    const sessions = [...local.sessions, ...normalizedPeerResults.flatMap((result) => result.sessions)]
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    // 设备展示顺序由本机配置的 order 字段决定（全部设备 → order 升序），
    // 缺省按名称排序，保证下拉顺序不随服务端返回顺序/字典序漂移。
    const orderOf = new Map<string, number>();
    if (config.device?.order != null) orderOf.set(local.device.id, config.device.order);
    for (const peer of Array.isArray(config.peers) ? config.peers : []) {
      if (peer.order != null) orderOf.set(peer.id, peer.order);
    }
    // 隐藏清单合并：正常视图剔除被隐藏设备（其会话/项目已被源端联动过滤）；
    // 隐藏页视图保留全部设备，供「隐藏设备」区块渲染与恢复。
    const hiddenUnion: HiddenState = { sessions: [], projects: [], devices: [], visibleSessions: [] };
    for (const result of [local, ...normalizedPeerResults]) {
      for (const kind of ["sessions", "projects", "devices", "visibleSessions"] as const) {
        for (const id of result.hidden?.[kind] ?? []) {
          if (!hiddenUnion[kind].includes(id)) hiddenUnion[kind].push(id);
        }
      }
    }
    const devices = [local.device, ...normalizedPeerResults.map((result) => result.device)]
      .filter((device) => completionView || collectionScope || !hiddenUnion.devices.includes(device.id))
      .sort((a, b) => (orderOf.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (orderOf.get(b.id) ?? Number.MAX_SAFE_INTEGER)
        || a.name.localeCompare(b.name));
    const knownProjects = [...(local.knownProjects ?? []), ...normalizedPeerResults.flatMap((result) => result.knownProjects ?? [])];
    const subprojects = [...(local.subprojects ?? []), ...normalizedPeerResults.flatMap((result) => result.subprojects ?? [])];
    const subprojectSortSettings = [...(local.subprojectSortSettings ?? []), ...normalizedPeerResults.flatMap((result) => result.subprojectSortSettings ?? [])];
    // scope=all 响应不带本机隐藏清单（客户端正常视图不消费）；隐藏页响应才带合并后的清单。
    const localBase = { ...local };
    Reflect.deleteProperty(localBase, "hidden");
    const response: SessionActivityResponse = {
      ...localBase,
      metadataWarnings: [...(local.metadataWarnings ?? []), ...normalizedPeerResults.flatMap(result => result.metadataWarnings ?? [])],
      scope,
      devices,
      sessions,
      archiveIntents: [...(local.archiveIntents ?? []), ...normalizedPeerResults.flatMap((result) => result.archiveIntents)],
      archiveStatusUnavailable: normalizedPeerResults.flatMap((result) => result.archiveStatusUnavailable
        ? [{ deviceId: result.device.id, reason: result.archiveStatusUnavailable }]
        : []),
      knownProjects,
      subprojects,
      subprojectSortSettings,
    };
    if (hiddenScope) response.hidden = hiddenUnion;
    const output = NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
    perf?.span("assemble");
    return perf?.attach(output) ?? output;
  } catch (error) {
    const inventoryCode = error instanceof SessionInventoryError || error instanceof SessionPathConflictError ? error.code : undefined;
    const status = inventoryCode === "session_inventory_unavailable" ? 503 : inventoryCode ? 409 : 500;
    // Do not include file paths or JSON from session/state parsing in observer diagnostics.
    const errorKind = error instanceof SyntaxError ? "invalid_json"
      : error instanceof Error && "code" in error && typeof error.code === "string" && /^E[A-Z_]+$/.test(error.code)
        ? error.code : "unexpected_failure";
    console.error("[pi-web] /api/session-runs", inventoryCode ?? errorKind);
    const output = NextResponse.json(
      { error: observeOnly ? "Reader session catalog unavailable" : String(error), ...(inventoryCode ? { code: inventoryCode } : {}), ...(observation ? { observation } : {}) },
      { status, headers: { "Cache-Control": "no-store" } },
    );
    perf?.span("error");
    return perf?.attach(output) ?? output;
  }
}
