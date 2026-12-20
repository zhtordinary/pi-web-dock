import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  createAgentSessionFromServices,
  createEventBus,
  getAgentDir,
  initTheme,
  SessionManager,
  SettingsManager,
  type EventBus,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { createPiWebBuiltinExtensions } from "./builtin-extensions";
import { createReaderAgentSessionServices } from "./model-runtime";
import { appendSessionFastMode, assertFastModeAvailable, createFastModeExtension, getModelResponseSpeedSelection, installFastModePayloadHook, type FastModeSelection } from "./fast-mode";
import { createCompactionModelExtension } from "./compaction-model-extension";
import { createProjectCommandPowerShellExtension, preferUserPowerShellExtension } from "./project-command-env";
import { acquireSessionRuntimeOwnership, type SessionRuntimeOwnership } from "./session-runtime-ownership";
import type { McpHost } from "./mcp-host";
import type { AgentSessionLike } from "./pi-types";
import {
  subagentNotificationText,
  subagentToolDetails,
  type ResumeSubagentRequest,
  type StartSubagentRequest,
  type SubagentExecution,
  type SubagentExtensionRuntime,
} from "./subagent-extension";
import {
  readSubagentRun,
  hasSubagentResourceSnapshot,
  readSubagentSessionResources,
  resolveSubagentProfile,
  subagentExtensionLoaderOptions,
  configuredPackageRoots,
  subagentToolOptions,
  SUBAGENT_CONTROL_TOOL_NAMES,
  SUBAGENT_META_TYPE,
  SUBAGENT_STATUS_TYPE,
  SUBAGENT_RESULT_TYPE,
  selectSubagentExtensionTools,
  subagentNameList,
  withSubagentExtensionTools,
  type SubagentMetadata,
  type SubagentResultMetadata,
  type SubagentRunInfo,
} from "./subagents";
import type { SessionEntry } from "./types";
import { buildSubagentPromptPlan, subagentPromptLoaderOptions } from "./subagent-prompt";
import { createSubagentSkillsBinding } from "./subagent-skills";
import { appendSubagentInputFiles, loadSubagentInputFiles, subagentInputLimits } from "./subagent-input";
import { getProjectTrustStatus } from "./project-trust";
import { prepareLegacySettingsProjection } from "./project-resource-policy";
import { createSubagentMcpPolicyExtension, isReadOnlySelection, isWriteCapableTool } from "./mcp-read-only-policy";
import { readSessionToolSelection } from "./session-tool-selection";
import { resolveShellTools } from "./powershell-settings";
import {
  filterRuntimeSkills,
  loadSkillPolicyCatalog,
  resolveRuntimeSkillPolicy,
  type RuntimeSkillLike,
  type RuntimeSkillPolicyContext,
} from "./skill-runtime-policy";
import { getSkillInvocationModes } from "./skill-policy";
import { applySubagentRetrySettings, getSubagentSettingsPath, isBuiltInSubagentsEnabled, readSubagentSettings } from "./subagent-settings";
import { SubagentQueue } from "./subagent-queue";
import { removeWorktree } from "./worktree";
import { createManagedWorktree } from "./worktree-managed";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { writeUnflushedSession } from "./session-file-write";
import { SESSION_TITLE_SOURCE_CUSTOM_TYPE } from "./session-title";
import {
  assertRemoteClaudeHost,
  createRemoteClaudeHostGuardExtension,
  installRemoteClaudeHost,
  REMOTE_CLAUDE_PROVIDER_ID,
  resolveRemoteClaudeHost,
  revokeRemoteClaudeHost,
  type RemoteClaudeHostBinding,
} from "./remote-claude-host";

export interface HostSession {
  readonly agentDir?: string;
  readonly inner: AgentSessionLike;
  readonly sessionFile: string;
  readonly cwd: string;
  isAlive(): boolean;
  isRunning(): boolean;
  isStopRequested?(): boolean;
  waitUntilReady(): Promise<void>;
  waitForCompactionContinuation?(): Promise<void> | undefined;
  admitSubagentExecution?(completion: Promise<unknown>, cancel: () => void): void;
  prepareMcpForRun?(signal: AbortSignal): Promise<boolean>;
}

import { readerRuntimeProjectRoot } from './reader-execution-cwd';

export interface SubagentRuntimeDependencies {
  getSession(sessionId: string): HostSession | undefined;
  getSessionAgentDir?(sessionId: string): string | undefined;
  registerSession(
    inner: AgentSessionLike,
    options?: {
      exactSystemPrompt?: () => string;
      chatOnly?: boolean;
      remoteHost?: RemoteClaudeHostBinding;
      mcpHost?: McpHost;
      skillRuntimeContext?: RuntimeSkillPolicyContext;
      projectTrusted?: boolean;
      runtimeOwnership?: SessionRuntimeOwnership;
      agentDir?: string;
      fastModeState?: { mode: FastModeSelection };
      archiveEventBus?: EventBus;
    },
  ): HostSession | void;
  reopenSession(
    sessionId: string,
    sessionFile: string,
    options?: { parentModelRuntime?: ModelRuntime; parentSessionId?: string } | string,
  ): Promise<HostSession>;
  resolveSessionPath(sessionId: string): Promise<string | null>;
  invalidateSessionList(): void;
  isBuiltInSubagentsEnabled?(agentDir?: string): boolean;
}

export interface SubagentController {
  readonly extensionRuntime: SubagentExtensionRuntime;
  get(sessionId: string, parentContext?: StartSubagentRequest["parentContext"]): Promise<SubagentRunInfo | null>;
  steer(sessionId: string, message: string, parentContext?: StartSubagentRequest["parentContext"]): Promise<void>;
  abort(sessionId: string, parentContext?: StartSubagentRequest["parentContext"]): Promise<void>;
}

type StoredSubagentExecution = {
  run: SubagentRunInfo;
  completion: Promise<SubagentRunInfo>;
  abortRequested: boolean;
  /** Set once the turn limit closes the run; later steering must not reopen it. */
  turnLimitReached?: boolean;
  /** Once max_turns is consumed, background reports must not buy another turn. */
  turnsUsed?: boolean;
  cancelQueued?: () => boolean;
  remoteHost?: RemoteClaudeHostBinding;
  mcpWait?: AbortController;
};

declare global {
  var __piSubagentRuns: Map<string, StoredSubagentExecution> | undefined;
  var __piSubagentQueue: SubagentQueue<SubagentRunInfo> | undefined;
  var __piSubagentConsumedResults: Map<string, string> | undefined;
  /** Session IDs whose resume admission is already in flight, before a run is registered. */
  var __piSubagentResumeReservations: Set<string> | undefined;
}
const SUBAGENT_CONTEXT_LIMIT = 50_000;
const PARENT_IDLE_POLL_MS = 200;
const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const TURN_LIMIT_INSTRUCTION = "You have reached your turn limit. Wrap up immediately and provide your final answer now.";

/** Wait for child MCP servers through the same wrapper path as a direct prompt. */
async function prepareChildMcp(session: HostSession | void, stored: StoredSubagentExecution): Promise<void> {
  if (!session?.prepareMcpForRun) return;
  const controller = new AbortController();
  stored.mcpWait = controller;
  try {
    if (stored.abortRequested) controller.abort();
    const ready = await session.prepareMcpForRun(controller.signal);
    if (ready && !stored.abortRequested && !controller.signal.aborted) return;
    stored.abortRequested = true;
    throw new Error("Stopped while connecting MCP servers");
  } finally {
    if (stored.mcpWait === controller) stored.mcpWait = undefined;
  }
}

/** SDK 1.1 resolves prompt() for provider stops; inspect the persisted assistant message. */
function lastAssistantStop(sessionManager: { getEntries?: () => unknown }): { aborted?: true; error?: string } | undefined {
  const entries = sessionManager.getEntries?.();
  if (!Array.isArray(entries)) return undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as { type?: unknown; message?: { role?: unknown; stopReason?: unknown; errorMessage?: unknown } };
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    if (entry.message.stopReason === "aborted") return { aborted: true };
    if (entry.message.stopReason !== "error") return undefined;
    return { error: typeof entry.message.errorMessage === "string" && entry.message.errorMessage ? entry.message.errorMessage : "Provider returned an error" };
  }
  return undefined;
}

type RunMessage = { role?: unknown; stopReason?: unknown; content?: unknown };
type RunEntry = {
  type?: unknown;
  id?: unknown;
  targetId?: unknown;
  replacement?: { content?: unknown } | null;
  message?: RunMessage;
};

function runMessageText(message: RunMessage): string {
  if (typeof message.content === "string") return message.content.trim();
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((block: { type?: unknown; text?: unknown }) => block?.type === "text" && typeof block.text === "string" ? block.text : "")
    .join("")
    .trim();
}

/** Read only this run's assistant output through Pi's context-edit projection. */
function runResultText(sessionManager: { getEntries?: () => unknown }, from: number): string | undefined {
  const entries = sessionManager.getEntries?.();
  if (!Array.isArray(entries)) return undefined;
  // SAFETY: SessionManager returns the persisted SessionEntry wire shape; this local view only reads
  // the fields needed to project assistant messages and context_edit replacements.
  const runEntries = entries.slice(from) as RunEntry[];
  const edits = new Map<unknown, RunEntry["replacement"]>();
  for (const entry of runEntries) if (entry?.type === "context_edit") edits.set(entry.targetId, entry.replacement);
  const messages = runEntries.flatMap((entry): RunMessage[] => {
    if (entry?.type !== "message" || entry.message?.role !== "assistant") return [];
    if (!edits.has(entry.id)) return [entry.message];
    const replacement = edits.get(entry.id);
    if (!replacement) return [];
    const content = typeof replacement.content === "string" ? [{ type: "text", text: replacement.content }] : replacement.content;
    return [{ ...entry.message, content }];
  });
  let last = messages.length - 1;
  while (last >= 0) {
    const message = messages[last];
    if (!message || message.stopReason !== "aborted" || !Array.isArray(message.content) || message.content.length !== 0) break;
    last -= 1;
  }
  const texts = messages.flatMap((message, index) => {
    const complete = index === last || (message.stopReason !== "error" && message.stopReason !== "aborted"
      && !(Array.isArray(message.content) && message.content.some((block: { type?: unknown }) => block?.type === "toolCall")));
    const text = complete ? runMessageText(message) : "";
    return text ? [text] : [];
  });
  return texts.length ? texts.join("\n\n") : undefined;
}

function turnLimitError(turnLimit: number, undelivered: readonly string[]): string {
  const error = `Subagent reached its turn limit (${turnLimit}) without completing the task.`;
  if (undelivered.length === 0) return error;
  return `${error} These queued messages were not delivered:\n${undelivered.map((text) => `- ${text}`).join("\n")}`;
}

interface TurnLimitGuard {
  reached(): boolean;
  undelivered(): readonly string[];
  dispose(): void;
}

type SteeringOverride = { forced: boolean; restore: "one-at-a-time" | "all" };
declare global {
  var __piSubagentSteeringOverrides: WeakMap<AgentSessionLike, SteeringOverride> | undefined;
}

function steeringOverrides(): WeakMap<AgentSessionLike, SteeringOverride> {
  return globalThis.__piSubagentSteeringOverrides ??= new WeakMap();
}

export function applySessionSteeringMode(inner: AgentSessionLike, mode: "one-at-a-time" | "all"): void {
  const override = steeringOverrides().get(inner);
  if (override) override.restore = mode;
  if (!override?.forced) inner.agent.steeringMode = mode;
}

function installTurnLimitGuard(
  inner: AgentSessionLike,
  turnLimit: number | undefined,
  stored: StoredSubagentExecution,
): TurnLimitGuard {
  if (!turnLimit) return { reached: () => false, undelivered: () => [], dispose: () => {} };
  // SAFETY: AgentSessionLike exposes the SDK Agent only through a reduced Reader type;
  // Pi 1.1's runtime Agent still owns the public finishTurn/queue-mode hooks used here.
  const turnLimitAgent = inner.agent as unknown as {
    finishTurn?: (turn: { message: { stopReason?: string }; toolResults: Array<{ toolCallId: string }> }, signal?: AbortSignal) => Promise<{ action?: string } | undefined> | { action?: string } | undefined;
    steeringMode?: unknown;
    hasQueuedMessages?: () => boolean;
  };
  const previousFinishTurn = turnLimitAgent.finishTurn;
  const steeringOverride = { forced: false, restore: inner.agent.steeringMode };
  steeringOverrides().set(inner, steeringOverride);
  const terminatingTools = new Set<string>();
  let turnCount = 0;
  let hardLimitReached = false;
  let undelivered: string[] = [];
  const unsubscribeTools = inner.subscribe((event) => {
    // SAFETY: AgentSessionLike's event union is intentionally narrower than the
    // SDK 1.1 event payload; these fields are read only after checking the type.
    const candidate = event as unknown as { type?: string; toolCallId?: string; result?: { terminate?: boolean } };
    if (candidate.type === "tool_execution_end" && candidate.toolCallId && candidate.result?.terminate === true) {
      terminatingTools.add(candidate.toolCallId);
    }
  });
  turnLimitAgent.finishTurn = async (turn, signal) => {
    const decision = previousFinishTurn
      ? await previousFinishTurn(turn, signal)
      : undefined;
    const toolsContinue = turn.toolResults.some((message) => !terminatingTools.has(message.toolCallId));
    terminatingTools.clear();
    if (signal?.aborted || decision?.action === "end"
      || turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return decision;
    const needsAnotherTurn = toolsContinue || decision?.action === "continue" || turnLimitAgent.hasQueuedMessages?.() === true;
    if (!needsAnotherTurn) return decision;
    turnCount += 1;
    if (turnCount >= turnLimit) stored.turnsUsed = true;
    if (turnCount < turnLimit) return decision;
    if (turnCount > turnLimit) {
      hardLimitReached = true;
      stored.turnLimitReached = true;
      const queue = inner.clearQueue();
      undelivered = [...queue.steering, ...queue.followUp];
      return { action: "end" };
    }
    steeringOverride.forced = true;
    turnLimitAgent.steeringMode = "all";
    await inner.steer(TURN_LIMIT_INSTRUCTION);
    return decision;
  };
  return {
    reached: () => hardLimitReached,
    undelivered: () => undelivered,
    dispose: () => {
      turnLimitAgent.finishTurn = previousFinishTurn;
      turnLimitAgent.steeringMode = steeringOverride.restore;
      if (steeringOverrides().get(inner) === steeringOverride) steeringOverrides().delete(inner);
      unsubscribeTools();
    },
  };
}
export function activeSubagentIdsForParent(parentSessionId: string): string[] {
  return [...(globalThis.__piSubagentRuns?.values() ?? [])]
    .filter(({ run }) => run.parentSessionId === parentSessionId && (run.status === "running" || run.status === "queued"))
    .map(({ run }) => run.sessionId);
}

function getSubagentRuns(): Map<string, StoredSubagentExecution> {
  if (!globalThis.__piSubagentRuns) globalThis.__piSubagentRuns = new Map();
  return globalThis.__piSubagentRuns;
}

function getSubagentResumeReservations(): Set<string> {
  if (!(globalThis.__piSubagentResumeReservations instanceof Set)) globalThis.__piSubagentResumeReservations = new Set();
  return globalThis.__piSubagentResumeReservations;
}

function getSubagentQueue(): SubagentQueue<SubagentRunInfo> {
  if (!globalThis.__piSubagentQueue) globalThis.__piSubagentQueue = new SubagentQueue();
  return globalThis.__piSubagentQueue;
}

type SubagentRunIdentity = Pick<SubagentRunInfo, "sessionId" | "completedAt">;

/**
 * Background runs whose terminal result the parent already collected with `get_subagent_result`,
 * keyed by subagent session ID and holding the collected run's `completedAt`. `resume` reruns
 * the same session ID, so the mark must name the run: a parent that polls *after* a run's
 * notification was delivered leaves a mark nothing consumes, and a bare session ID would let it
 * swallow the next run's notification (#987). `resume` deliberately does not clear the entry:
 * the parent can collect a run and resume it in the same turn while that run's notification is
 * still held, and the mark must keep suppressing it. Only background runs are recorded — a
 * foreground run never notifies — and each session holds at most one entry.
 */
function getConsumedSubagentResults(): Map<string, string> {
  // A hot reload can leave the pre-#987 Set on globalThis; replace it rather than call Map methods on it.
  if (!(globalThis.__piSubagentConsumedResults instanceof Map)) globalThis.__piSubagentConsumedResults = new Map();
  return globalThis.__piSubagentConsumedResults;
}

function markResultConsumed(run: SubagentRunIdentity): void {
  // A terminal run without `completedAt` (interrupted) never notifies, so there is nothing to drop.
  if (!run.completedAt) return;
  getConsumedSubagentResults().set(run.sessionId, run.completedAt);
}

/** Take the mark only when it names this very run; a mark left by an earlier run is ignored. */
function takeResultConsumed(run: SubagentRunIdentity): boolean {
  const consumed = getConsumedSubagentResults();
  if (!run.completedAt || consumed.get(run.sessionId) !== run.completedAt) return false;
  consumed.delete(run.sessionId);
  return true;
}

/**
 * A run lives in `getSubagentRuns()` from dispatch until its result entry is written, so a
 * persisted `running` / `queued` status reaching `get()` without that entry (and without a running
 * wrapper) was left by a process that stopped mid-run and will never be finished. Report it as
 * `interrupted` so `get_subagent_result({ wait: true })` returns instead of polling forever, and
 * `resume` can pick the session up again.
 */
function settleOrphanedRun(run: SubagentRunInfo): SubagentRunInfo {
  return run.status === "running" || run.status === "queued" ? { ...run, status: "interrupted" } : run;
}

function findSubagentModel(runtime: ModelRuntime, reference: string) {
  const slash = reference.indexOf("/");
  // A slash may belong to the model ID itself; provider/modelId is tried first,
  // then the full reference is matched as a bare ID.
  const named = slash > 0 ? runtime.getModel(reference.slice(0, slash), reference.slice(slash + 1)) : undefined;
  if (named) return named;
  const matches = runtime.getModels().filter((model) => model.id === reference);
  if (matches.length > 1) throw new Error(`Subagent model is ambiguous; use provider/modelId: ${reference}`);
  return matches[0];
}

/** Resolve a full model ID before treating the final colon as a thinking suffix. */
export function parseSubagentModel(runtime: ModelRuntime, value: string | undefined) {
  if (!value?.trim()) return undefined;
  const requested = value.trim();
  const exact = findSubagentModel(runtime, requested);
  if (exact) return { model: exact };
  const colon = requested.lastIndexOf(":");
  const level = requested.slice(colon + 1) as ThinkingLevel;
  if (colon > 0 && THINKING_LEVELS.has(level)) {
    const model = findSubagentModel(runtime, requested.slice(0, colon));
    if (model) return { model, thinkingLevel: level };
  }
  throw new Error(`Subagent model not found: ${requested}`);
}

/**
 * The model the child is expected to run (the call's, else the profile's, else the parent's),
 * looked up early to size `input_files` before a worktree or child session exists (#1199). It
 * never throws: the child's model is resolved for real, and a bad reference refused, only after
 * the child's services have refreshed the shared runtime from models.json and registered its
 * extensions' providers. A reference this lookup misses leaves the files the flat limit.
 */
function expectedSubagentModel(
  runtime: ModelRuntime,
  callModel: string | undefined,
  profileModel: string | undefined,
  parentModel: AgentSessionLike["model"],
) {
  try {
    const reference = callModel?.trim() || profileModel?.trim();
    return reference ? parseSubagentModel(runtime, reference)?.model : parentModel;
  } catch {
    return undefined;
  }
}

function childModelRuntime(parent: HostSession): ModelRuntime {
  // SAFETY: Reader's AgentSessionLike intentionally omits modelRuntime, but the
  // session wrapper supplies the SDK runtime used to construct the live session.
  return (parent.inner as unknown as { modelRuntime: ModelRuntime }).modelRuntime;
}

function refuseWriteCapableChild(parentContext: StartSubagentRequest["parentContext"], name: string, tools: () => readonly string[]): void {
  // SAFETY: SessionManager entries use the same persisted SessionEntry wire shape
  // consumed by the Reader tool-selection parser.
  const getEntries = (parentContext.sessionManager as unknown as { getEntries?: () => unknown }).getEntries;
  // Older/fake parent contexts used by recovery paths may not expose entries;
  // the live SDK SessionManager does, and only that authoritative snapshot can
  // opt a parent into the read-only child guard.
  if (typeof getEntries !== "function") return;
  const selection = readSessionToolSelection(getEntries.call(parentContext.sessionManager) as SessionEntry[]);
  if (!isReadOnlySelection(selection)) return;
  const writing = tools().filter(isWriteCapableTool);
  if (writing.length === 0) return;
  throw new Error(`This session uses a read-only tool selection, so it cannot run the "${name}" subagent, whose tools can change files or run commands (${writing.join(", ")}). Use a read-only profile such as "explore" or "plan", or switch the session to a preset that allows changes.`);
}

function parentContextText(parent: HostSession): string {
  const messages = parent.inner.sessionManager.buildSessionContext().messages;
  const serialized = JSON.stringify(messages);
  if (serialized.length <= SUBAGENT_CONTEXT_LIMIT) return serialized;
  return `${serialized.slice(0, SUBAGENT_CONTEXT_LIMIT)}\n[Parent context truncated]`;
}

export async function createSubagentSkillRuntimeContext(options: {
  cwd: string;
  agentDir: string;
  settingsManager: SettingsManager;
  loadSkills: boolean;
  projectTrusted: boolean;
}): Promise<RuntimeSkillPolicyContext> {
  const scope = options.projectTrusted ? ("project" as const) : ("global" as const);
  const base = {
    scope,
    cwd: options.cwd,
    agentDir: options.agentDir,
  } satisfies Pick<RuntimeSkillPolicyContext, "scope" | "cwd" | "agentDir">;
  if (!options.loadSkills) {
    // A noSkills/chatOnly child still receives the SDK boundary patch, but its
    // capability is explicitly closed. Do not let a parent catalog or mode map
    // make a new child discoverable by accident.
    return {
      ...base,
      runtimeSkillsEnabled: false,
      runtimeCatalogAvailable: false,
      requireRuntimeCatalog: true,
      entries: [],
      policies: [],
      stale: [],
      catalogSkills: [],
      globalInvocationModes: {},
      projectInvocationModes: {},
    };
  }

  let catalog: Awaited<ReturnType<typeof loadSkillPolicyCatalog>>;
  try {
    catalog = await loadSkillPolicyCatalog(options.cwd, scope);
  } catch (error) {
    throw new Error(`Reader Skill runtime policy unavailable for subagent: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    ...base,
    runtimeSkillsEnabled: true,
    runtimeCatalogAvailable: true,
    requireRuntimeCatalog: true,
    entries: [],
    policies: catalog.skills.map((skill) => skill.policy),
    stale: catalog.stale,
    catalogSkills: catalog.skills as RuntimeSkillLike[],
    globalInvocationModes: getSkillInvocationModes(options.settingsManager.getGlobalSettings(), "global"),
    projectInvocationModes: options.projectTrusted
      ? getSkillInvocationModes(options.settingsManager.getProjectSettings(), "project", options.cwd)
      : {},
  };
}

export function permittedSubagentSkillNames(
  names: readonly string[] | undefined,
  context: RuntimeSkillPolicyContext,
): string[] | undefined {
  if (names === undefined) return undefined;
  const candidates = context.catalogSkills ?? [];
  return subagentNameList(names).filter((name) => {
    const matches = candidates.filter((skill) => skill.name === name);
    return matches.length === 1 && resolveRuntimeSkillPolicy(matches[0], context).runtimeLoaded;
  });
}

async function cleanupWorktree(
  parentCwd: string,
  worktree: { path: string; branch: string } | undefined,
): Promise<string | undefined> {
  if (!worktree) return undefined;
  try {
    await removeWorktree(parentCwd, worktree.path);
    return undefined;
  } catch (error) {
    return `Worktree retained at ${worktree.path}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * pi creates a session file only once the session holds a user or assistant message, so a run
 * that ended before its prompt reached the model (stopped while queued or connecting MCP servers,
 * a provider without credentials) kept its metadata and result in memory only. Once the idle
 * child's wrapper was released, `get_subagent_result` and `resume` answered `Subagent not found`
 * for an id the parent had been given, and the session left the sidebar. Write the file when the
 * child is dispatched; `setSessionFile()` reloads it, so pi appends every later entry to it.
 */
function persistChildSession(sessionManager: SessionManager): void {
  const sessionFile = sessionManager.getSessionFile();
  if (!sessionFile || existsSync(sessionFile)) return;
  if (!writeUnflushedSession(sessionManager, sessionFile)) return;
  sessionManager.setSessionFile(sessionFile);
}

/**
 * Writes a settled run's result entry, which `readSubagentRun()` reads back, and returns the run as
 * recorded. An isolated run's entry keeps whether its worktree path still exists now, which decides
 * what the parent is told about it, live and read back alike (#1202): a checkout removed during
 * the run is gone though git's removal then failed, and a resumed run removes nothing.
 */
function recordResult(sessionManager: SessionManager, run: SubagentRunInfo): SubagentRunInfo {
  const recorded = run.worktreePath ? { ...run, worktreeExists: existsSync(run.worktreePath) } : run;
  const entry: SubagentResultMetadata = {
    version: 1,
    status: recorded.status as SubagentResultMetadata["status"],
    completedAt: recorded.completedAt!,
    ...(recorded.result ? { result: recorded.result } : {}),
    ...(recorded.error ? { error: recorded.error } : {}),
    ...(recorded.worktreeCleanupError ? { worktreeCleanupError: recorded.worktreeCleanupError } : {}),
    ...(recorded.worktreeExists !== undefined ? { worktreeExists: recorded.worktreeExists } : {}),
  };
  sessionManager.appendCustomEntry(SUBAGENT_RESULT_TYPE, entry);
  return recorded;
}

export function createSubagentController(
  dependencies: SubagentRuntimeDependencies,
): SubagentController {
  async function start(request: StartSubagentRequest): Promise<SubagentExecution> {
    const parentSessionId = request.parentContext.sessionManager.getSessionId();
    const parentAgentDir = dependencies.getSessionAgentDir?.(parentSessionId);
    const enabled = dependencies.isBuiltInSubagentsEnabled ?? ((agentDir?: string) =>
      isBuiltInSubagentsEnabled(getSubagentSettingsPath(agentDir)));
    if (!enabled(parentAgentDir)) throw new Error("Pi Web built-in sub-agents are disabled");
    const parent = dependencies.getSession(parentSessionId);
    if (!parent?.isAlive()) throw new Error("Parent session is no longer available");
    if (!parent.sessionFile) throw new Error("Parent session must be persisted before starting a subagent");

    let isolatedWorktree: { path: string; branch: string } | undefined;
    let childRemoteHost: RemoteClaudeHostBinding | undefined;
    let runtimeOwnership: SessionRuntimeOwnership | undefined;
    let unregisteredInner: AgentSessionLike | undefined;
    try {
      const parentUsesRemoteClaude = parent.inner.model?.provider === REMOTE_CLAUDE_PROVIDER_ID;
      const parentRemoteHost = parentUsesRemoteClaude ? resolveRemoteClaudeHost(parentSessionId) : undefined;
      if (parentUsesRemoteClaude && !parentRemoteHost) {
        throw new Error("capability-unavailable: remote Claude parent host binding is unavailable");
      }
      const profile = resolveSubagentProfile(parent.cwd, request.profile, parent.agentDir ?? parentAgentDir);
      if (!profile) throw new Error(`Unknown or disabled subagent profile: ${request.profile}`);
      refuseWriteCapableChild(request.parentContext, profile.name, () => profile.tools);

      const runInBackground = request.runInBackground ?? profile.runInBackground;
      const isolation = profile.isolation === "off" ? undefined : request.isolation ?? profile.isolation;
      const inheritContext = request.inheritContext ?? profile.inheritContext;
      const parentModelRuntime = childModelRuntime(parent);
      const callModel = request.model?.trim() ? parseSubagentModel(parentModelRuntime, request.model) : undefined;
      const profileModel = !callModel ? parseSubagentModel(parentModelRuntime, profile.model) : undefined;
      const selectedModel = callModel?.model ?? profileModel?.model;
      const selectedModelName = selectedModel
        ? `${selectedModel.provider}/${selectedModel.id}`
        : parent.inner.model ? `${parent.inner.model.provider}/${parent.inner.model.id}` : undefined;
      const rawMaxTurns = request.maxTurns ?? profile.maxTurns;
      const effectiveProfileTools = parentRemoteHost
        ? profile.tools.filter((tool) => parentRemoteHost.policy.orchestration.childTools.includes(tool))
        : profile.tools;
      if (parentRemoteHost) {
        assertRemoteClaudeHost(parentRemoteHost, "start-child", {
          readerMarker: parentRemoteHost.readerMarker,
          parentSessionId,
          parentToolCallId: request.parentToolCallId,
          toolName: "Agent",
        });
        if (!parentRemoteHost.policy.orchestration.allowedProfiles.includes(profile.name)) {
          throw new Error("profile-denied: subagent profile is not approved for claude-remote");
        }
        if (selectedModelName && parentRemoteHost.policy.orchestration.allowedModels.length > 0
          && !parentRemoteHost.policy.orchestration.allowedModels.includes(selectedModelName)) {
          throw new Error("model-denied: subagent model is not approved for claude-remote");
        }
        if (rawMaxTurns !== undefined && (!Number.isSafeInteger(rawMaxTurns) || rawMaxTurns < 1
          || rawMaxTurns > parentRemoteHost.policy.orchestration.maxTurns)) {
          throw new Error("invalid-request: max_turns must be a finite positive integer within the parent limit");
        }
        if (inheritContext && !parentRemoteHost.policy.orchestration.allowInheritedContext) {
          throw new Error("policy-denied: inherited context is not allowed for this parent");
        }
        if (isolation === "worktree" && !parentRemoteHost.policy.orchestration.allowWorktree) {
          throw new Error("policy-denied: isolated worktrees are not allowed for this parent");
        }
      } else if (rawMaxTurns !== undefined && (!Number.isFinite(rawMaxTurns) || rawMaxTurns < 0)) {
        throw new Error("max_turns must be a non-negative number");
      }
      const turnLimit = parentRemoteHost
        ? (rawMaxTurns ?? parentRemoteHost.policy.orchestration.maxTurns)
        : rawMaxTurns && rawMaxTurns > 0 ? Math.floor(rawMaxTurns) : undefined;
      if (isolation === "worktree") {
        isolatedWorktree = await createManagedWorktree(
          parent.cwd,
          `pi-web-agent-${randomUUID()}`,
          parent.inner.sessionManager,
          () => parent.isAlive() && dependencies.getSession(parentSessionId) === parent,
          request.signal,
        );
      }
      const childCwd = isolatedWorktree?.path ?? parent.cwd;
      const childProjectRoot = await readerRuntimeProjectRoot(childCwd);

      const agentDir = parent.agentDir ?? parentAgentDir ?? getAgentDir();
      // A child uses the live parent's trust decision in memory. An isolated worktree has no
      // decision of its own and must not silently become trusted or write trust.json.
      const projectTrusted = typeof parent.inner.settingsManager?.isProjectTrusted === "function"
        ? parent.inner.settingsManager.isProjectTrusted()
        : getProjectTrustStatus(parent.cwd, agentDir).trusted;
      const settingsManager = SettingsManager.create(childCwd, agentDir, { projectTrusted });
      applySubagentRetrySettings(settingsManager, readSubagentSettings(getSubagentSettingsPath(agentDir)).retry);
      await prepareLegacySettingsProjection(settingsManager, childCwd);
      const childSkillRuntimeContext = await createSubagentSkillRuntimeContext({
        cwd: childCwd,
        agentDir,
        settingsManager,
        loadSkills: profile.loadSkills,
        projectTrusted,
      });
      const inheritedParentContext = inheritContext
        ? `The following is the active conversation context from the parent session. Use it only as background for the delegated task:\n${parentContextText(parent)}`
        : undefined;
      const inputFiles = loadSubagentInputFiles(childCwd, request.inputFiles ?? []);
      const promptPlan = buildSubagentPromptPlan({
        profileSystemPrompt: profile.systemPrompt,
        tools: effectiveProfileTools,
        loadSkills: profile.loadSkills,
        loadExtensions: profile.loadExtensions,
        promptMode: profile.promptMode,
        task: appendSubagentInputFiles(request.task, inputFiles),
        inheritedParentContext,
      });
      const parentCodemodeEnabled = parent.inner.getActiveToolNames().includes("codemode");
      const wantsCodemode = profile.codemode === "on"
        || (profile.codemode === "inherit" && parentCodemodeEnabled);
      if (promptPlan.chatOnly && profile.codemode === "on") {
        throw new Error("Code mode cannot be enabled for a chat-only subagent profile");
      }
      // Inherit follows the parent only when the profile already has ordinary tools;
      // tools:none remains chat-only and cannot gain a script capability.
      const codemodeEnabled = !promptPlan.chatOnly && wantsCodemode;
      if (promptPlan.chatOnly && profile.mcp === "on") {
        throw new Error("MCP cannot be enabled for a chat-only subagent profile");
      }
      const mcpEnabled = profile.mcp === "on";
      const selectedSkillNames = permittedSubagentSkillNames(profile.skills, childSkillRuntimeContext);
      const subagentSkillsBinding = createSubagentSkillsBinding({
        loadSkills: profile.loadSkills,
        skills: selectedSkillNames,
        exactSystemPrompt: promptPlan.exactSystemPrompt,
      });
      const originalSkillsOverride = subagentSkillsBinding.loaderOptions.skillsOverride;
      const runtimeSkillsOverride = profile.loadSkills
        ? ((base: Parameters<NonNullable<typeof originalSkillsOverride>>[0]) => {
            const projected = originalSkillsOverride ? originalSkillsOverride(base) : base;
            return {
              ...projected,
              skills: filterRuntimeSkills(projected.skills as RuntimeSkillLike[], childSkillRuntimeContext) as typeof projected.skills,
            };
          })
        : undefined;
      const childSkillLoaderOptions = runtimeSkillsOverride
        ? { ...subagentSkillsBinding.loaderOptions, skillsOverride: runtimeSkillsOverride }
        : subagentSkillsBinding.loaderOptions;
      const { chatOnly, appendSystemPrompt, delegatedTask } = promptPlan;
      const builtinResources = codemodeEnabled || mcpEnabled
        ? await createPiWebBuiltinExtensions({ agentDir })
        : undefined;
      const builtinExtensionNames = new Set<string>([
        ...(codemodeEnabled ? ["codemode"] : []),
        ...(mcpEnabled ? ["tool-search", "mcp", "pi-web-mcp-host"] : []),
      ]);
      const childBuiltinFactories = builtinResources?.extensions.filter((extension) => builtinExtensionNames.has(extension.name)) ?? [];
      const mcpScope: { tools: readonly string[]; allExtensionTools?: boolean } = { tools: [] };
      const childInnerRef: { current?: AgentSessionLike } = {};
      if (!chatOnly) initTheme();
      const childExtensionFactories = [
        createCompactionModelExtension(settingsManager),
        createFastModeExtension(),
        ...(resolveShellTools(effectiveProfileTools, settingsManager.getDefaultTools()).includes("powershell")
          ? [createProjectCommandPowerShellExtension({ cwd: childCwd })] : []),
        ...childBuiltinFactories,
        ...(subagentSkillsBinding.loaderOptions.extensionFactories ?? []),
        ...(parentRemoteHost ? [createRemoteClaudeHostGuardExtension()] : []),
        ...(mcpEnabled ? [createSubagentMcpPolicyExtension(() => ({
          tools: childInnerRef.current?.getActiveToolNames() ?? mcpScope.tools,
          ...(mcpScope.allExtensionTools ? { allExtensionTools: true } : {}),
        }))] : []),
      ];
      const childExtensionOptions = subagentExtensionLoaderOptions(
        { ...profile, mcp: mcpEnabled, codemode: codemodeEnabled },
        configuredPackageRoots(childCwd, agentDir, settingsManager),
      );
      const archiveEventBus = createEventBus();
      const services = await createReaderAgentSessionServices({
        cwd: childCwd,
        agentDir,
        modelRuntime: parentModelRuntime,
        settingsManager,
        resourceLoaderOptions: {
          ...childExtensionOptions,
          eventBus: archiveEventBus,
          extensionsOverride: (base) => {
            const scoped = preferUserPowerShellExtension(childExtensionOptions.extensionsOverride?.(base) ?? base);
            return scoped;
          },
          ...childSkillLoaderOptions,
          ...subagentPromptLoaderOptions({
            appendSystemPrompt,
            exactSystemPrompt: promptPlan.exactSystemPrompt,
          }),
          extensionFactories: childExtensionFactories,
        },
        ...((profile.loadExtensions || profile.loadSkills || codemodeEnabled || mcpEnabled)
          ? { resourceLoaderReloadOptions: { resolveProjectTrust: async () => projectTrusted } }
          : {}),
      });

      if (codemodeEnabled && !services.resourceLoader.getExtensions().extensions.some((extension) => extension.tools.has("codemode"))) {
        throw new Error("Code mode is unavailable: builtin:codemode was not registered");
      }

      const allExtensionTools = profile.loadExtensions && profile.extensionTools === undefined;
      const extensionToolNames = profile.loadExtensions
        ? profile.extensionTools !== undefined
          ? selectSubagentExtensionTools(
            services.resourceLoader.getExtensions().extensions,
            profile.extensionTools,
            profile.disallowedExtensionTools,
          )
          : services.resourceLoader.getExtensions().extensions.flatMap((extension) => [...extension.tools.keys()])
        : [];
      const activeTools = resolveShellTools(
        withSubagentExtensionTools(effectiveProfileTools, extensionToolNames),
        settingsManager.getDefaultTools(),
      ).filter((tool) => !SUBAGENT_CONTROL_TOOL_NAMES.includes(tool as typeof SUBAGENT_CONTROL_TOOL_NAMES[number]));
      if (codemodeEnabled && !activeTools.includes("codemode")) activeTools.push("codemode");
      mcpScope.tools = activeTools;
      mcpScope.allExtensionTools = allExtensionTools;
      subagentSkillsBinding.setActiveToolsGetter(() => activeTools);

      const sessionManager = isolatedWorktree
        ? SessionManager.create(childCwd, undefined, { parentSession: parent.sessionFile })
        : SessionManager.create(parent.cwd, undefined, { parentSession: parent.sessionFile });
      const childSessionFile = sessionManager.getSessionFile()!;
      mkdirSync(dirname(childSessionFile), { recursive: true });
      runtimeOwnership = acquireSessionRuntimeOwnership(childSessionFile);
      const createdAt = new Date().toISOString();
      const metadata: SubagentMetadata = {
        version: 1,
        parentSessionId,
        parentSessionPath: parent.sessionFile,
        parentToolCallId: request.parentToolCallId,
        profile: profile.name,
        description: request.description.trim() || profile.displayName,
        ...(selectedModelName ? { model: selectedModelName } : {}),
        task: request.task,
        runInBackground,
        createdAt,
        resourceSnapshot: {
          version: 1,
          appendSystemPrompt: [...appendSystemPrompt],
          tools: [...activeTools],
          loadSkills: profile.loadSkills,
          loadExtensions: profile.loadExtensions,
          ...(codemodeEnabled ? { codemode: true as const } : {}),
          ...(mcpEnabled ? { mcp: true as const } : {}),
          ...(allExtensionTools ? { allExtensionTools: true as const } : {}),
          ...(profile.skills !== undefined ? { skills: [...profile.skills] } : {}),
          ...(profile.extensions !== undefined ? { extensions: [...profile.extensions] } : {}),
          ...(turnLimit !== undefined ? { maxTurns: turnLimit } : {}),
          ...(promptPlan.exactSystemPrompt !== undefined ? { exactSystemPrompt: promptPlan.exactSystemPrompt } : {}),
        },
        ...(isolatedWorktree ? { worktreePath: isolatedWorktree.path, worktreeBranch: isolatedWorktree.branch } : {}),
      };
      sessionManager.appendCustomEntry(SUBAGENT_META_TYPE, metadata);
      sessionManager.appendSessionInfo(metadata.description);

      const parentModel = parent.inner.model as ReturnType<ModelRuntime["getModel"]>;
      const thinking = request.thinking
        ?? callModel?.thinkingLevel
        ?? profile.thinking
        ?? profileModel?.thinkingLevel
        ?? parent.inner.agent.state?.thinkingLevel;
      if (thinking && !THINKING_LEVELS.has(thinking as ThinkingLevel)) {
        throw new Error(`Invalid subagent thinking level: ${thinking}`);
      }
      const { session: inner } = await createAgentSessionFromServices({
        services,
        sessionManager,
        model: selectedModel ?? parentModel,
        ...(thinking ? { thinkingLevel: thinking as ThinkingLevel } : {}),
        ...subagentToolOptions({ tools: activeTools, allExtensionTools, mcp: mcpEnabled }),
      });
      unregisteredInner = inner;
      const fastModeState = { mode: profile.fastMode ?? "default" as const };
      const speed = fastModeState.mode === "default" ? getModelResponseSpeedSelection(inner.model) : fastModeState.mode;
      assertFastModeAvailable(speed, inner.model);
      if (fastModeState.mode !== "default") appendSessionFastMode(sessionManager, fastModeState.mode);
      installFastModePayloadHook(inner.agent, fastModeState);
      childInnerRef.current = inner;
      if (parentRemoteHost) {
        childRemoteHost = (await installRemoteClaudeHost({
          hostIdentity: inner as object,
          sessionManager: inner.sessionManager,
          sessionId: inner.sessionId,
          cwd: childCwd,
          agentDir,
          readOnlyRoots: [childProjectRoot],
          activeTools: [...activeTools, ...extensionToolNames],
          modelRuntime: parentModelRuntime,
          builtInEnabled: true,
          parent: parentRemoteHost,
          maxConcurrent: parentRemoteHost.policy.orchestration.maxConcurrent,
          maxTurns: turnLimit,
          allowWorktree: isolation === "worktree",
          allowInheritedContext: inheritContext,
          allowCancellation: true,
          allowedProfiles: [profile.name],
          allowedModels: selectedModelName ? [selectedModelName] : parentRemoteHost.policy.orchestration.allowedModels,
          childTools: activeTools,
        })) ?? undefined;
        if (!childRemoteHost) throw new Error("capability-unavailable: Reader host scope could not be installed for child session");
      }
      persistChildSession(sessionManager);
      const childOwnership = runtimeOwnership;
      // Registration owns cleanup even if wrapper setup fails after it starts extension teardown.
      runtimeOwnership = undefined;
      unregisteredInner = undefined;
      const childSession = dependencies.registerSession(inner, {
        ...(subagentSkillsBinding.getExactSystemPrompt
          ? { exactSystemPrompt: subagentSkillsBinding.getExactSystemPrompt }
          : {}),
        chatOnly,
        ...(childRemoteHost ? { remoteHost: childRemoteHost } : {}),
        ...(builtinResources?.mcpHost ? { mcpHost: builtinResources.mcpHost } : {}),
        skillRuntimeContext: childSkillRuntimeContext,
        projectTrusted,
        runtimeOwnership: childOwnership,
        agentDir,
        fastModeState,
        archiveEventBus,
      });
      if (!childSession) runtimeOwnership = childOwnership;
      const initialRun: SubagentRunInfo = {
        sessionId: inner.sessionId,
        sessionPath: inner.sessionFile ?? sessionManager.getSessionFile() ?? "",
        parentSessionId,
        parentToolCallId: request.parentToolCallId,
        profile: profile.name,
        description: metadata.description,
        ...(metadata.model ? { model: metadata.model } : {}),
        task: request.task,
        runInBackground,
        status: "queued",
        createdAt,
        ...(isolatedWorktree ? { worktreePath: isolatedWorktree.path, worktreeBranch: isolatedWorktree.branch } : {}),
      };

      let resolveCompletion!: (run: SubagentRunInfo) => void;
      const completion = new Promise<SubagentRunInfo>((resolve) => { resolveCompletion = resolve; });
      const stored: StoredSubagentExecution = {
        run: initialRun,
        completion,
        abortRequested: false,
        ...(childRemoteHost ? { remoteHost: childRemoteHost } : {}),
      };
      childSession?.admitSubagentExecution?.(completion, handleParentAbort);
      getSubagentRuns().set(initialRun.sessionId, stored);
      request.onUpdate?.(initialRun);
      dependencies.invalidateSessionList();

      function handleParentAbort() {
        stored.abortRequested = true;
        if (stored.run.status === "queued") stored.cancelQueued?.();
        else if (stored.mcpWait) stored.mcpWait.abort();
        else void inner.abort();
      }
      if (!runInBackground) request.signal?.addEventListener("abort", handleParentAbort, { once: true });

      const runBaselineEntryCount = sessionManager.getEntries().length;
      const execute = async (): Promise<SubagentRunInfo> => {
        if (stored.abortRequested) {
          const result: SubagentRunInfo = { ...initialRun, status: "aborted", completedAt: new Date().toISOString() };
          const cleanupError = await cleanupWorktree(parent.cwd, isolatedWorktree);
          const finalResult = recordResult(sessionManager, cleanupError ? { ...result, worktreeCleanupError: cleanupError } : result);
          stored.run = finalResult;
          request.onUpdate?.(finalResult);
          getSubagentRuns().delete(initialRun.sessionId);
          revokeRemoteClaudeHost(resolveRemoteClaudeHost(inner.sessionId) ?? childRemoteHost);
          dependencies.invalidateSessionList();
          return finalResult;
        }
        stored.run = { ...stored.run, status: "running" };
        sessionManager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "running" });
        request.onUpdate?.(stored.run);
        dependencies.invalidateSessionList();
        let result: SubagentRunInfo;
        const turnLimitGuard = installTurnLimitGuard(inner, turnLimit, stored);
        try {
          await prepareChildMcp(childSession, stored);
          if (stored.abortRequested) throw new Error("Stopped before subagent prompt");
          await inner.prompt(delegatedTask, { source: "rpc" });
          const continuation = childSession?.waitForCompactionContinuation?.();
          if (continuation) await continuation;
          const text = runResultText(sessionManager, runBaselineEntryCount);
          const stop = stored.abortRequested ? undefined : lastAssistantStop(sessionManager);
          const aborted = stored.abortRequested || stop?.aborted === true;
          const errorMessage = aborted ? undefined : stop?.error
            ?? (turnLimitGuard.reached() && turnLimit ? turnLimitError(turnLimit, turnLimitGuard.undelivered()) : undefined);
          result = {
            ...initialRun,
            status: aborted ? "aborted" : errorMessage ? "failed" : "completed",
            completedAt: new Date().toISOString(),
            ...(text ? { result: text } : {}),
            ...(errorMessage ? { error: errorMessage } : {}),
          };
        } catch (error) {
          const text = runResultText(sessionManager, runBaselineEntryCount);
          const aborted = stored.abortRequested || request.signal?.aborted;
          const errorMessage = aborted ? undefined : turnLimitGuard.reached() && turnLimit
            ? turnLimitError(turnLimit, turnLimitGuard.undelivered())
            : error instanceof Error ? error.message : String(error);
          result = {
            ...initialRun,
            status: aborted ? "aborted" : "failed",
            completedAt: new Date().toISOString(),
            ...(text ? { result: text } : {}),
            ...(errorMessage ? { error: errorMessage } : {}),
          };
        } finally {
          turnLimitGuard.dispose();
          request.signal?.removeEventListener("abort", handleParentAbort);
        }

        const cleanupError = await cleanupWorktree(parent.cwd, isolatedWorktree);
        if (cleanupError) result = { ...result, worktreeCleanupError: cleanupError };
        result = recordResult(sessionManager, result);
        stored.run = result;
        request.onUpdate?.(result);
        getSubagentRuns().delete(initialRun.sessionId);
        revokeRemoteClaudeHost(resolveRemoteClaudeHost(inner.sessionId) ?? childRemoteHost);
        dependencies.invalidateSessionList();
        return result;
      };

      const finishQueuedAbort = async () => {
        if (stored.run.status !== "queued") return;
        const result: SubagentRunInfo = { ...initialRun, status: "aborted", completedAt: new Date().toISOString() };
        const cleanupError = await cleanupWorktree(parent.cwd, isolatedWorktree);
        const finalResult = recordResult(sessionManager, cleanupError ? { ...result, worktreeCleanupError: cleanupError } : result);
        stored.run = finalResult;
        request.onUpdate?.(finalResult);
        getSubagentRuns().delete(initialRun.sessionId);
        revokeRemoteClaudeHost(resolveRemoteClaudeHost(inner.sessionId) ?? childRemoteHost);
        dependencies.invalidateSessionList();
      };
      const queued = getSubagentQueue().enqueue(
        parentSessionId,
        readSubagentSettings(getSubagentSettingsPath(agentDir)).maxConcurrent,
        execute,
        (state) => {
          if (state === "queued") {
            sessionManager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "queued" });
          }
          request.onUpdate?.({ ...stored.run, status: state });
          stored.run = { ...stored.run, status: state };
          dependencies.invalidateSessionList();
        },
        finishQueuedAbort,
      );
      stored.cancelQueued = queued.cancel;
      if (stored.abortRequested) queued.cancel();
      const unhostedOwnership = runtimeOwnership;
      runtimeOwnership = undefined;
      // Queue settlement includes cancellation cleanup and the final result append.
      void queued.promise.then((run) => resolveCompletion(run ?? stored.run), (error) => {
        const failed = recordResult(sessionManager, { ...initialRun, status: "failed", completedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
        resolveCompletion(failed);
      }).finally(() => unhostedOwnership?.release());

      return { run: stored.run, completion: stored.completion };
    } catch (error) {
      try { unregisteredInner?.dispose(); }
      finally { runtimeOwnership?.release(); }
      revokeRemoteClaudeHost(childRemoteHost
        ? resolveRemoteClaudeHost(childRemoteHost.sessionId) ?? childRemoteHost
        : undefined);
      if (isolatedWorktree) {
        try { await removeWorktree(parent.cwd, isolatedWorktree.path); } catch { /* preserve setup failure and avoid force deletion */ }
      }
      throw error;
    }
  }

  async function resumeUnreserved(request: ResumeSubagentRequest): Promise<SubagentExecution> {
    const parentSessionId = request.parentContext.sessionManager.getSessionId();
    const parentAgentDir = dependencies.getSessionAgentDir?.(parentSessionId);
    const enabled = dependencies.isBuiltInSubagentsEnabled ?? ((agentDir?: string) =>
      isBuiltInSubagentsEnabled(getSubagentSettingsPath(agentDir)));
    if (!enabled(parentAgentDir)) throw new Error("Pi Web built-in sub-agents are disabled");
    const parent = dependencies.getSession(parentSessionId);
    const agentDir = parent?.agentDir ?? parentAgentDir ?? getAgentDir();
    const parentUsesRemoteClaude = parent?.inner.model?.provider === REMOTE_CLAUDE_PROVIDER_ID;
    const parentRemoteHost = parentUsesRemoteClaude ? resolveRemoteClaudeHost(parentSessionId) : undefined;
    if (parentUsesRemoteClaude && !parentRemoteHost) {
      throw new Error("capability-unavailable: remote Claude parent host binding is unavailable");
    }
    if (parentRemoteHost) {
      assertRemoteClaudeHost(parentRemoteHost, "resume-child", {
        readerMarker: parentRemoteHost.readerMarker,
        parentSessionId,
        parentToolCallId: request.parentToolCallId,
        toolName: "Agent",
      });
    }
    const existing = await get(request.sessionId, request.parentContext);
    if (!existing) throw new Error(`Subagent not found: ${request.sessionId}`);
    if (existing.parentSessionId !== parentSessionId) throw new Error("Subagent does not belong to this parent session");
    if (existing.status === "running" || existing.status === "queued") throw new Error("Subagent is already running");
    if (!parent?.isAlive()) throw new Error("Parent session is no longer available");
    const sessionPath = existing.sessionPath || await dependencies.resolveSessionPath(request.sessionId);
    if (!sessionPath) throw new Error(`Subagent session file not found: ${request.sessionId}`);
    let wrapper = dependencies.getSession(request.sessionId);
    if (!wrapper?.isAlive()) {
      wrapper = await dependencies.reopenSession(request.sessionId, sessionPath, {
        parentModelRuntime: childModelRuntime(parent),
        parentSessionId,
      });
    }
    if (!wrapper.isAlive()) throw new Error("Subagent session is no longer available");
    if (wrapper.isRunning()) throw new Error("Subagent is already running");
    // Recheck after the awaits above: two resumes can otherwise both pass the
    // settled check and dispatch against the same child.
    if (getSubagentRuns().has(request.sessionId)) throw new Error("Subagent is already running");
    refuseWriteCapableChild(request.parentContext, existing.profile, () => wrapper.inner.getActiveToolNames());
    // A present snapshot is authoritative. A malformed one must never fall back to
    // reopening the ordinary session with the host's current tools.
    const resumeEntries = wrapper.inner.sessionManager.getEntries() as SessionEntry[];
    const hasResumeSnapshot = hasSubagentResourceSnapshot(resumeEntries);
    const resumeResources = readSubagentSessionResources(resumeEntries);
    if (hasResumeSnapshot && !resumeResources) throw new Error("Invalid subagent resource snapshot");
    const resumeTurnLimit = resumeResources?.maxTurns;

    let resumedRemoteHost: RemoteClaudeHostBinding | undefined;
    try {
      resumedRemoteHost = parentRemoteHost
        ? (await installRemoteClaudeHost({
            hostIdentity: wrapper.inner as object,
            sessionManager: wrapper.inner.sessionManager,
            sessionId: request.sessionId,
            cwd: wrapper.cwd,
            agentDir,
            activeTools: wrapper.inner.getActiveToolNames(),
            modelRuntime: (parent.inner as AgentSessionLike & { modelRuntime: ModelRuntime }).modelRuntime,
            builtInEnabled: true,
            parent: parentRemoteHost,
            maxConcurrent: parentRemoteHost.policy.orchestration.maxConcurrent,
            maxTurns: parentRemoteHost.policy.orchestration.maxTurns,
            allowWorktree: Boolean(existing.worktreePath),
            allowInheritedContext: true,
            allowCancellation: true,
            allowedProfiles: [existing.profile],
            allowedModels: parentRemoteHost.policy.orchestration.allowedModels,
            childTools: wrapper.inner.getActiveToolNames(),
          })) ?? undefined
        : undefined;
      if (parentRemoteHost && !resumedRemoteHost) throw new Error("capability-unavailable: Reader host scope could not be reinstalled");
      if (resumedRemoteHost && typeof (wrapper as HostSession & { setRemoteClaudeHostBinding?: (binding: RemoteClaudeHostBinding) => void }).setRemoteClaudeHostBinding === "function") {
        (wrapper as HostSession & { setRemoteClaudeHostBinding(binding: RemoteClaudeHostBinding): void }).setRemoteClaudeHostBinding(resumedRemoteHost);
      }
    } catch (error) {
      revokeRemoteClaudeHost(resumedRemoteHost
        ? resolveRemoteClaudeHost(resumedRemoteHost.sessionId) ?? resumedRemoteHost
        : undefined);
      throw error;
    }

    const runInBackground = request.runInBackground ?? existing.runInBackground;
    const manager = wrapper.inner.sessionManager;
    const resumedDescription = request.description.trim();
    const currentName = typeof manager.getSessionName === "function" ? manager.getSessionName() : undefined;
    if (resumedDescription && resumedDescription !== currentName && typeof wrapper.inner.setSessionName === "function") {
      wrapper.inner.setSessionName(resumedDescription);
      wrapper.inner.sessionManager.appendCustomEntry(SESSION_TITLE_SOURCE_CUSTOM_TYPE, {
        version: 1,
        source: "subagent-auto",
        title: resumedDescription,
      });
    }
    const initialRun: SubagentRunInfo = {
      ...existing,
      parentToolCallId: request.parentToolCallId,
      task: request.task,
      description: request.description.trim() || existing.description,
      runInBackground,
      status: "queued",
      completedAt: undefined,
      result: undefined,
      error: undefined,
      resumed: true,
    };
    const runBaselineEntryCount = manager.getEntries().length;
    let resolveCompletion!: (run: SubagentRunInfo) => void;
    const completion = new Promise<SubagentRunInfo>((resolve) => { resolveCompletion = resolve; });
      const stored: StoredSubagentExecution = {
        run: initialRun,
        completion,
        abortRequested: false,
        ...(resumedRemoteHost ? { remoteHost: resumedRemoteHost } : {}),
      };
    wrapper.admitSubagentExecution?.(completion, handleParentAbort);
    getSubagentRuns().set(request.sessionId, stored);
    request.onUpdate?.(initialRun);
    dependencies.invalidateSessionList();
    function handleParentAbort() {
      stored.abortRequested = true;
      if (stored.run.status === "queued") stored.cancelQueued?.();
      else if (stored.mcpWait) stored.mcpWait.abort();
      else void wrapper!.inner.abort();
    }
    if (!runInBackground) request.signal?.addEventListener("abort", handleParentAbort, { once: true });

    const execute = async (): Promise<SubagentRunInfo> => {
      if (stored.abortRequested) {
        const result: SubagentRunInfo = { ...initialRun, status: "aborted", completedAt: new Date().toISOString() };
        const finalResult = recordResult(manager, result);
        stored.run = finalResult;
        getSubagentRuns().delete(request.sessionId);
        revokeRemoteClaudeHost(resolveRemoteClaudeHost(request.sessionId) ?? resumedRemoteHost);
        return finalResult;
      }
      stored.run = { ...stored.run, status: "running" };
      manager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "running" });
      request.onUpdate?.(stored.run);
      let result: SubagentRunInfo;
      const turnLimitGuard = installTurnLimitGuard(wrapper!.inner, resumeTurnLimit, stored);
      try {
        await prepareChildMcp(wrapper, stored);
        if (stored.abortRequested) throw new Error("Stopped before subagent prompt");
        await wrapper!.inner.prompt(request.task, { source: "rpc" });
        const continuation = wrapper!.waitForCompactionContinuation?.();
        if (continuation) await continuation;
        const text = runResultText(manager, runBaselineEntryCount);
        const stop = stored.abortRequested ? undefined : lastAssistantStop(manager);
        const aborted = stored.abortRequested || stop?.aborted === true;
        const providerError = aborted ? undefined : stop?.error;
        const errorMessage = aborted ? undefined : providerError
          ?? (turnLimitGuard.reached() && resumeTurnLimit ? turnLimitError(resumeTurnLimit, turnLimitGuard.undelivered()) : undefined);
        result = {
          ...initialRun,
          status: aborted ? "aborted" : errorMessage ? "failed" : "completed",
          completedAt: new Date().toISOString(),
          ...(text ? { result: text } : {}),
          ...(errorMessage ? { error: errorMessage } : {}),
        };
      } catch (error) {
        const text = runResultText(manager, runBaselineEntryCount);
        const aborted = stored.abortRequested || request.signal?.aborted;
        const errorMessage = aborted ? undefined : turnLimitGuard.reached() && resumeTurnLimit
          ? turnLimitError(resumeTurnLimit, turnLimitGuard.undelivered())
          : error instanceof Error ? error.message : String(error);
        result = {
          ...initialRun,
          status: aborted ? "aborted" : "failed",
          completedAt: new Date().toISOString(),
          ...(text ? { result: text } : {}),
          ...(errorMessage ? { error: errorMessage } : {}),
        };
      } finally {
        turnLimitGuard.dispose();
        request.signal?.removeEventListener("abort", handleParentAbort);
      }
      result = recordResult(manager, result);
      stored.run = result;
      request.onUpdate?.(result);
      getSubagentRuns().delete(request.sessionId);
      revokeRemoteClaudeHost(resolveRemoteClaudeHost(request.sessionId) ?? resumedRemoteHost);
      dependencies.invalidateSessionList();
      return result;
    };
    const finishQueuedAbort = () => {
      if (stored.run.status !== "queued") return;
      const result: SubagentRunInfo = { ...initialRun, status: "aborted", completedAt: new Date().toISOString() };
      const finalResult = recordResult(manager, result);
      stored.run = finalResult;
      request.onUpdate?.(finalResult);
      getSubagentRuns().delete(request.sessionId);
      revokeRemoteClaudeHost(resolveRemoteClaudeHost(request.sessionId) ?? resumedRemoteHost);
      dependencies.invalidateSessionList();
    };
    const queued = getSubagentQueue().enqueue(parentSessionId, readSubagentSettings(getSubagentSettingsPath(agentDir)).maxConcurrent, execute, (state) => {
      if (state === "queued") manager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "queued" });
      stored.run = { ...stored.run, status: state };
      request.onUpdate?.(stored.run);
      dependencies.invalidateSessionList();
    }, finishQueuedAbort);
    stored.cancelQueued = queued.cancel;
    if (stored.abortRequested) queued.cancel();
    void queued.promise.then((run) => resolveCompletion(run ?? stored.run), (error) => {
      resolveCompletion(recordResult(manager, { ...initialRun, status: "failed", completedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) }));
    });
    return { run: stored.run, completion };
  }

  /**
   * Reserve before the first await. A settled-status check alone is not atomic:
   * two callers can both reopen/install a child runtime before either dispatches.
   */
  async function resume(request: ResumeSubagentRequest): Promise<SubagentExecution> {
    const reservations = getSubagentResumeReservations();
    if (reservations.has(request.sessionId) || getSubagentRuns().has(request.sessionId)) {
      throw new Error("Subagent is already running");
    }
    reservations.add(request.sessionId);
    try {
      return await resumeUnreserved(request);
    } finally {
      reservations.delete(request.sessionId);
    }
  }

  function authorizeParent(
    run: SubagentRunInfo,
    parentContext: StartSubagentRequest["parentContext"] | undefined,
    operation: "get-result" | "steer-child" | "abort-child",
  ): void {
    // Every Reader session has a host binding so the remote provider can
    // discover its live manager. That binding alone is not remote lineage:
    // ordinary local subagents have no child binding and must keep the normal
    // RPC surface. Only an active child binding with this exact parent turns
    // on parent ownership checks.
    const childHost = resolveRemoteClaudeHost(run.sessionId);
    if (!childHost || childHost.parentSessionId !== run.parentSessionId) return;
    const parentHost = resolveRemoteClaudeHost(run.parentSessionId);
    if (!parentHost) throw new Error("capability-unavailable: remote Claude parent host binding is unavailable");
    // Validate the child entry too: its parent generation may have become
    // stale even while the parent session itself remains registered.
    assertRemoteClaudeHost(childHost, "get-result", { readerMarker: childHost.readerMarker });
    const parentId = parentContext?.sessionManager.getSessionId();
    if (parentId !== run.parentSessionId) throw new Error("parent-not-owner: subagent belongs to another parent session");
    assertRemoteClaudeHost(parentHost, operation, {
      readerMarker: parentHost.readerMarker,
      parentSessionId: parentId,
      toolName: operation === "get-result" ? "get_subagent_result" : "steer_subagent",
    });
  }

  async function get(sessionId: string, parentContext?: StartSubagentRequest["parentContext"]): Promise<SubagentRunInfo | null> {
    const stored = getSubagentRuns().get(sessionId);
    if (stored) {
      authorizeParent(stored.run, parentContext, "get-result");
      return stored.run;
    }
    const wrapper = dependencies.getSession(sessionId);
    if (wrapper?.isAlive()) {
      const run = readSubagentRun(
        wrapper.inner.sessionManager.getEntries() as SessionEntry[],
        sessionId,
        wrapper.sessionFile,
      );
      if (run && wrapper.isRunning()) {
        const current = { ...run, status: "running" as const };
        authorizeParent(current, parentContext, "get-result");
        return current;
      }
      if (run) {
        const settled = settleOrphanedRun(run);
        authorizeParent(settled, parentContext, "get-result");
        return settled;
      }
    }
    const sessionPath = await dependencies.resolveSessionPath(sessionId);
    if (!sessionPath) return null;
    const manager = SessionManager.open(sessionPath, dirname(sessionPath));
    const run = readSubagentRun(manager.getEntries() as SessionEntry[], sessionId, sessionPath);
    const settled = run && settleOrphanedRun(run);
    if (settled) authorizeParent(settled, parentContext, "get-result");
    return settled;
  }

  async function steer(sessionId: string, message: string, parentContext?: StartSubagentRequest["parentContext"]): Promise<void> {
    const stored = getSubagentRuns().get(sessionId);
    const owned = stored?.run ?? await get(sessionId, parentContext);
    if (!owned) throw new Error("Subagent not found");
    authorizeParent(owned, parentContext, "steer-child");
    const wrapper = dependencies.getSession(sessionId);
    if (!wrapper?.isAlive() || !wrapper.isRunning()) throw new Error("Subagent is not running");
    if (stored?.turnLimitReached) throw new Error("Subagent reached its turn limit and is stopping; resume it to continue");
    if (!message.trim()) throw new Error("Steering message is required");
    await wrapper.inner.steer(message.trim());
  }

  const PARENT_NOTIFICATION_TYPE = "pi-web:subagent-notification";
  const parentNotificationMessage = (run: SubagentRunInfo) => ({
    customType: PARENT_NOTIFICATION_TYPE,
    content: subagentNotificationText(run),
    display: true,
    details: subagentToolDetails(run),
  });

  function canSteerAfterTurn(parent: HostSession, run: SubagentRunInfo, message: unknown): boolean {
    const stopReason = (message as { stopReason?: unknown } | undefined)?.stopReason;
    // SAFETY: AgentSessionLike's reduced agent view still exposes the SDK queue and abort state.
    const agent = parent.inner.agent as unknown as { signal?: AbortSignal; hasQueuedMessages?: () => boolean };
    if (stopReason === "error" || stopReason === "aborted" || agent.signal?.aborted) return false;
    if (parent.isStopRequested?.() || agent.hasQueuedMessages?.()) return false;
    const stored = getSubagentRuns().get(run.parentSessionId);
    return stored?.turnLimitReached !== true && stored?.turnsUsed !== true;
  }

  function steerIntoRun(parent: HostSession, run: SubagentRunInfo): Promise<"delivered" | "consumed" | "idle"> {
    return new Promise((resolve) => {
      let settled = false;
      let sending = false;
      const finish = (outcome: "delivered" | "consumed" | "idle") => {
        if (settled) return;
        settled = true;
        clearInterval(idleCheck);
        queueMicrotask(unsubscribe);
        resolve(outcome);
      };
      const unsubscribe = parent.inner.subscribe?.((event) => {
        if (settled || sending) return;
        if (event.type !== "turn_end") return;
        if (takeResultConsumed(run)) return finish("consumed");
        if (!canSteerAfterTurn(parent, run, event.message)) return;
        sending = true;
        void parent.inner.sendCustomMessage(parentNotificationMessage(run), { deliverAs: "steer", triggerTurn: false })
          .then(() => finish("delivered"), (error) => {
            sending = false;
            console.error("[pi-web] failed to steer subagent completion:", error instanceof Error ? error.message : error);
          });
      }) ?? (() => finish("idle"));
      const idleCheck = setInterval(() => {
        if (!parent.isAlive() || !parent.isRunning()) finish("idle");
      }, PARENT_IDLE_POLL_MS);
    });
  }

  async function notifyParent(run: SubagentRunInfo): Promise<void> {
    if (takeResultConsumed(run)) return;
    let parent = dependencies.getSession(run.parentSessionId);
    if (!parent?.isAlive()) {
      const sessionFile = await dependencies.resolveSessionPath(run.parentSessionId);
      if (!sessionFile) throw new Error(`Parent session not found: ${run.parentSessionId}`);
      parent = await dependencies.reopenSession(run.parentSessionId, sessionFile);
    }
    await parent.waitUntilReady();
    // A running parent receives the report at its next turn boundary as a steer;
    // an idle parent receives the normal follow-up. Recheck the consumed mark at
    // the boundary so manual collection wins without a duplicate notification.
    while (parent.isAlive() && parent.isRunning()) {
      const outcome = await steerIntoRun(parent, run);
      if (outcome === "consumed" || takeResultConsumed(run)) return;
      if (outcome === "delivered") return;
    }
    if (takeResultConsumed(run)) return;
    if (!parent.isAlive()) throw new Error(`Parent session is no longer available: ${run.parentSessionId}`);
    await parent.inner.sendCustomMessage(
      parentNotificationMessage(run),
      parent.isStopRequested?.() ? { triggerTurn: false } : { deliverAs: "followUp", triggerTurn: true },
    );
  }

  async function abort(sessionId: string, parentContext?: StartSubagentRequest["parentContext"]): Promise<void> {
    const wrapper = dependencies.getSession(sessionId);
    const stored = getSubagentRuns().get(sessionId);
    const owned = stored?.run ?? await get(sessionId, parentContext);
    if (!owned) throw new Error("Subagent not found");
    authorizeParent(owned, parentContext, "abort-child");
    if (stored?.run.status === "queued") {
      stored.abortRequested = true;
      if (!stored.cancelQueued?.()) throw new Error("Subagent is no longer queued");
      return;
    }
    if (stored?.mcpWait) {
      stored.abortRequested = true;
      stored.mcpWait.abort();
      return;
    }
    if (!wrapper?.isAlive() || !wrapper.isRunning()) throw new Error("Subagent is not running");
    if (stored) stored.abortRequested = true;
    await wrapper.inner.abort();
  }

  return {
    extensionRuntime: { start, resume, get, steer, notifyParent, markResultConsumed },
    get,
    steer,
    abort,
  };
}
