import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, type BigIntStats } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import type { SubagentTerminalState } from "./session-activity-types.ts";

export interface SubagentSessionIdentity {
  id: string;
  path: string;
}

export interface SubagentSessionActivity {
  active: boolean;
  terminalState?: SubagentTerminalState;
  terminalAt?: number;
}

export interface SubagentActivityChange {
  sessionId: string;
}

interface RawSubagentStatus {
  sessionId?: unknown;
  sessionFile?: unknown;
  state?: unknown;
  status?: unknown;
  activityState?: unknown;
  currentTool?: unknown;
  pid?: unknown;
  startedAt?: unknown;
  endedAt?: unknown;
  lastUpdate?: unknown;
  processTerminal?: { state?: unknown };
  steps?: unknown;
}

const LIVE_STATES = new Set(["queued", "running"]);
const TERMINAL_STATES = new Set(["complete", "completed", "failed", "stopped", "rejected", "partial", "blocked"]);
const SUBAGENT_ACTIVITY_POLL_MS = 500;

function tempScopeId(): string {
  if (typeof process.getuid === "function") return `uid-${process.getuid()}`;
  for (const key of ["USERNAME", "USER", "LOGNAME"] as const) {
    const value = process.env[key]?.trim();
    if (value) return `user-${value.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
  }
  try {
    const username = userInfo().username?.trim();
    if (username) return `user-${username.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
  } catch {
    // Fall through to a shared scope.
  }
  return "shared";
}

function asyncRunRoot(): string {
  const configured = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim();
  return join(configured ? resolve(configured) : join(tmpdir(), `pi-subagents-${tempScopeId()}`), "async-subagent-runs");
}

function ownerPath(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function parseStatus(text: string): RawSubagentStatus | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const raw = parsed as RawSubagentStatus;
  const { sessionId, sessionFile, state, activityState, currentTool, pid, startedAt, endedAt, lastUpdate } = raw;
  // Historical result payloads can be large; the observation only needs status fields.
  return { sessionId, sessionFile, state, activityState, currentTool, pid, startedAt, endedAt, lastUpdate,
    processTerminal: { state: raw.processTerminal?.state },
    steps: statusSteps(raw).map(({ sessionFile, status, activityState, currentTool }) => ({ sessionFile, status, activityState, currentTool })),
  };
}

function sameStatusFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

type ParsedStatus = { stat: BigIntStats; status?: RawSubagentStatus };

function readStatus(path: string, observe: boolean, cached?: ParsedStatus): ParsedStatus | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    let stat;
    try {
      stat = lstatSync(path, { bigint: true });
      if (!stat.isFile()) {
        if (attempt === 0) return;
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (attempt === 0) return;
      continue;
    }
    if (cached && sameStatusFile(cached.stat, stat)) return cached;
    try {
      if (!observe) return { stat, status: parseStatus(readFileSync(path, "utf8")) };
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!sameStatusFile(stat, fstatSync(fd, { bigint: true }))) continue;
        const text = readFileSync(fd, "utf8");
        if (sameStatusFile(stat, lstatSync(path, { bigint: true }))) return { stat, status: parseStatus(text) };
      } finally { closeSync(fd); }
    } catch (error) {
      if (!observe) return;
      if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  // A sibling's execution snapshot can authorize worktree removal; a racing file isn't idle.
  throw Object.assign(new Error("Subagent status changed during observation"), { code: "EAGAIN" });
}

function liveState(value: unknown): boolean {
  return typeof value === "string" && LIVE_STATES.has(value);
}

function statusSteps(status: RawSubagentStatus): RawSubagentStatus[] {
  return Array.isArray(status.steps)
    ? status.steps.filter((step): step is RawSubagentStatus => Boolean(step) && typeof step === "object" && !Array.isArray(step))
    : [];
}

function processAlive(status: RawSubagentStatus): boolean {
  if (status.processTerminal?.state === "observed") return false;
  if (typeof status.pid !== "number" || !Number.isInteger(status.pid) || status.pid <= 0) return true;
  try {
    process.kill(status.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
function terminalStateForStatus(status: RawSubagentStatus): SubagentTerminalState | undefined {
  switch (status.state) {
    case "complete":
    case "completed": return "completed";
    case "failed": return "failed";
    case "partial": return "partial";
    case "stopped": return "stopped";
    case "rejected": return "rejected";
    default: return undefined;
  }
}

function terminalObserved(status: RawSubagentStatus): boolean {
  return status.processTerminal?.state === "observed"
    || (typeof status.pid === "number" && !processAlive(status));
}

function terminalAt(status: RawSubagentStatus): number | undefined {
  for (const value of [status.endedAt, status.lastUpdate, status.startedAt]) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}
function activityForStatus(status: RawSubagentStatus): SubagentSessionActivity | undefined {
  const terminalState = terminalStateForStatus(status);
  if (terminalState && status.processTerminal?.state === "pending" && processAlive(status)) return { active: true };
  if (terminalState && terminalObserved(status)) {
    return {
      active: false,
      terminalState,
      terminalAt: terminalAt(status),
    };
  }
  if (!processAlive(status)) return undefined;
  const steps = statusSteps(status);
  const terminal = typeof status.state === "string" && TERMINAL_STATES.has(status.state);
  // pi-subagents supervisor/attention states are internal coordination, not a
  // user-facing ask_user request. Keep the parent visibly active without
  // projecting them into Reader's waiting_user state or wait sound.
  const internalAttention = !terminal && ((status.activityState === "needs_attention" && status.currentTool === "contact_supervisor")
    || (status.state === "paused" && status.activityState === "needs_attention")
    || steps.some((step) => step.activityState === "needs_attention" && step.currentTool === "contact_supervisor"));
  const active = !terminal && (liveState(status.state) || steps.some((step) => liveState(step.status)) || internalAttention);
  if (!active) return undefined;
  return { active };
}

function childSessionFiles(status: RawSubagentStatus): string[] {
  const values = [
    status.sessionFile,
    ...statusSteps(status).map((step) => step.sessionFile),
  ];
  return values.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

interface StatusEntry {
  runId: string;
  status: RawSubagentStatus;
}

let parsedStatuses: { root: string; entries: Map<string, ParsedStatus> } | undefined;

function readStatusEntries(cache = false): StatusEntry[] {
  const root = asyncRunRoot();
  const previous = cache && parsedStatuses?.root === root ? parsedStatuses.entries : undefined;
  const next = cache ? new Map<string, ParsedStatus>() : undefined;
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (cache) parsedStatuses = undefined;
    return [];
  }
  const result: StatusEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const path = join(root, entry.name, "status.json");
    const parsed = readStatus(path, cache, previous?.get(entry.name));
    if (!parsed) continue;
    next?.set(entry.name, parsed);
    const { status } = parsed;
    if (status && typeof status.sessionId === "string") result.push({ runId: entry.name, status });
  }
  if (next) parsedStatuses = { root, entries: next };
  return result;
}

export type SubagentActivitySnapshot = readonly StatusEntry[];

/** Capture fresh file membership and reuse parsed content, never process liveness. */
export function readSubagentActivitySnapshot(): SubagentActivitySnapshot {
  return readStatusEntries(true);
}

function* sessionSubagentActivities(sessions: readonly SubagentSessionIdentity[], snapshot?: SubagentActivitySnapshot) {
  if (!sessions.length) return;
  const targets = sessions.map(session => ({ session, path: ownerPath(session.path), name: basename(session.path) }));
  const sessionForOwner = (owner: string) => {
    const path = ownerPath(owner), name = basename(owner);
    return targets.find(target => target.session.id === owner || target.session.path === owner || target.path === path
      || (target.name === name && name.endsWith(`_${target.session.id}.jsonl`)))?.session;
  };
  for (const { runId, status } of snapshot ?? readStatusEntries()) {
    const owner = sessionForOwner(status.sessionId as string);
    const childTargets = childSessionFiles(status)
      .map(sessionForOwner)
      .filter((session): session is SubagentSessionIdentity => Boolean(session));
    if (!owner && childTargets.length === 0) continue;
    const activity = activityForStatus(status);
    if (!activity) continue;
    const targets = new Map<string, SubagentSessionIdentity>();
    if (owner) targets.set(owner.id, owner);
    // Detached runners record the parent as status.sessionId and the child
    // transcript in steps[].sessionFile. Project the same live observation onto
    // both rows so the child list does not wait for a transcript tail update.
    for (const child of childTargets) targets.set(child.id, child);
    for (const target of targets.values()) yield { owner: target, activity, runId };
  }
}

function sessionIdForOwner(owner: string): string {
  const value = owner.trim();
  if (!value.includes("/") && !value.includes("\\")) return value;
  const name = basename(value).replace(/\.jsonl$/, "");
  const separator = name.lastIndexOf("_");
  return separator >= 0 ? name.slice(separator + 1) : name;
}

function watchedFingerprint(status: RawSubagentStatus): string {
  const activity = activityForStatus(status);
  if (activity?.active) return "active";
  return activity?.terminalState ? `terminal:${activity.terminalState}` : "inactive";
}

interface WatchedSubagentRun {
  sessionId: string;
  fingerprint: string;
}

interface SubagentActivityWatcher {
  listeners: Set<(change: SubagentActivityChange) => void>;
  runs: Map<string, WatchedSubagentRun>;
  timer?: ReturnType<typeof setInterval>;
}

let subagentActivityWatcher: SubagentActivityWatcher | undefined;

function watchedSubagentRuns(): Map<string, WatchedSubagentRun> | undefined {
  try {
    return new Map(readSubagentActivitySnapshot().map(({ runId, status }) => [runId, {
      sessionId: sessionIdForOwner(status.sessionId as string),
      fingerprint: watchedFingerprint(status),
    }]));
  } catch {
    // A concurrently replaced status tree is retried on the next tick.
    return undefined;
  }
}

function pollSubagentActivity(watcher: SubagentActivityWatcher): void {
  const next = watchedSubagentRuns();
  if (!next) return;
  const changed = new Set<string>();
  for (const [runId, current] of next) {
    const previous = watcher.runs.get(runId);
    if (previous && previous.fingerprint === current.fingerprint && previous.sessionId === current.sessionId) continue;
    if (current.fingerprint !== "inactive" || previous?.fingerprint !== "inactive") changed.add(current.sessionId);
  }
  for (const [runId, previous] of watcher.runs) if (!next.has(runId)) changed.add(previous.sessionId);
  watcher.runs = next;
  for (const sessionId of changed) {
    const change = { sessionId };
    for (const listener of [...watcher.listeners]) {
      try { listener(change); } catch { /* isolate activity observers */ }
    }
  }
}

/** Watch external pi-subagents status files and report parent-session changes. */
export function subscribeSubagentActivityChanges(
  listener: (change: SubagentActivityChange) => void,
): () => void {
  let watcher = subagentActivityWatcher;
  if (!watcher) {
    watcher = { listeners: new Set(), runs: watchedSubagentRuns() ?? new Map() };
    subagentActivityWatcher = watcher;
  }
  watcher.listeners.add(listener);
  if (!watcher.timer) {
    watcher.timer = setInterval(() => pollSubagentActivity(watcher), SUBAGENT_ACTIVITY_POLL_MS);
    watcher.timer.unref?.();
  }
  return () => {
    watcher.listeners.delete(listener);
    if (watcher.listeners.size > 0) return;
    if (watcher.timer) clearInterval(watcher.timer);
    watcher.timer = undefined;
    if (subagentActivityWatcher === watcher) subagentActivityWatcher = undefined;
  };
}

/** The same owned run inventory drives activity, stop and archive admission. */
export function getSessionBackgroundRunIds(session: SubagentSessionIdentity, snapshot?: SubagentActivitySnapshot): string[] {
  return [...sessionSubagentActivities([session], snapshot)].filter(item => item.activity.active).map(item => item.runId);
}

/** Read live async pi-subagents state and project it onto owning Pi sessions. */
export function getSubagentActivityForSessions(
  sessions: readonly SubagentSessionIdentity[],
  snapshot?: SubagentActivitySnapshot,
): Map<string, SubagentSessionActivity> {
  const result = new Map<string, SubagentSessionActivity>();
  for (const { owner, activity } of sessionSubagentActivities(sessions, snapshot)) {
    const previous = result.get(owner.id);
    let previousTerminalState = previous?.terminalState;
    let previousTerminalAt = previous?.terminalAt;
    if (activity.terminalState && (previousTerminalAt === undefined || (activity.terminalAt ?? -Infinity) >= previousTerminalAt)) {
      previousTerminalState = activity.terminalState;
      previousTerminalAt = activity.terminalAt;
    }
    result.set(owner.id, {
      active: Boolean(previous?.active || activity.active),
      ...(previousTerminalState ? { terminalState: previousTerminalState } : {}),
      ...(typeof previousTerminalAt === "number" ? { terminalAt: previousTerminalAt } : {}),
    });
  }
  return result;
}
