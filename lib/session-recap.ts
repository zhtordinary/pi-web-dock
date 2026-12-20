// Reader's only reader of the independent session-recap-title package's
// persisted results. The package owns generation and text layout; Reader
// renders the structured five-state task flow and accepts historical entries.

type RecordValue = Record<string, unknown>;

const RECAP_ENTRY_PREFIX = "session-recap-title:";
const RECAP_RESULT_ENTRY = `${RECAP_ENTRY_PREFIX}result`;
const TASK_STATUS_MARKERS = { active: " ◐", completed: " ✓", paused: " ○", blocked: " ✗", pending: " ⋯" } as const;

export type SessionRecapTaskStatus = keyof typeof TASK_STATUS_MARKERS;

export interface SessionRecapTask {
  id?: string;
  title: string;
  status: SessionRecapTaskStatus;
}

export interface SessionRecapSummary {
  /** Stored text, shown as-is only when the result has no title and task flow. */
  recap: string;
  title?: string;
  tasks?: SessionRecapTask[];
  completedAt?: number;
}

export interface SessionRecapDisplay {
  title?: string;
  /** Rendered task-flow lines; empty when the stored text is shown instead. */
  taskFlow: string[];
  body: string;
}

function asRecord(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function readTask(value: unknown, strict = false, allowedStatuses?: ReadonlySet<string>): SessionRecapTask | undefined {
  const task = asRecord(value);
  const title = typeof task?.title === "string" ? task.title.replace(/\s+/g, " ").trim() : "";
  if (!title) return undefined;
  const rawId = task?.id;
  if (rawId !== undefined && (typeof rawId !== "string" || !rawId.trim() || rawId.trim().length > 80)) return undefined;
  const id = typeof rawId === "string" && rawId.trim() ? rawId.trim() : undefined;
  if (strict && !id) return undefined;
  const rawStatus = task?.status;
  if (allowedStatuses && (typeof rawStatus !== "string" || !allowedStatuses.has(rawStatus))) return undefined;
  if (typeof rawStatus !== "string" || !Object.hasOwn(TASK_STATUS_MARKERS, rawStatus)) return undefined;
  return { ...(id ? { id } : {}), title, status: rawStatus as SessionRecapTaskStatus };
}

function readUnifiedTasks(data: RecordValue): SessionRecapTask[] | undefined {
  if (data.tasks === undefined) return [];
  if (!Array.isArray(data.tasks)) return undefined;
  const tasks = data.tasks.map((item) => readTask(item));
  if (tasks.some((task) => !task)) return undefined;
  const result = tasks as SessionRecapTask[];
  const ids = result.flatMap((task) => task.id ? [task.id] : []);
  return ids.length === new Set(ids).size ? result : undefined;
}

/** Read the historical split task layout without writing it back. */
function readHistoricalTasks(data: RecordValue): SessionRecapTask[] | undefined {
  if (!Array.isArray(data.tasks) || !Array.isArray(data.pendingTasks) || !Array.isArray(data.taskOrder)) return undefined;
  const ordinary = data.tasks.map((item) => readTask(item, true, new Set(["active", "completed", "paused", "blocked"])));
  const pending = data.pendingTasks.map((item) => readTask(item, true, new Set(["pending"])));
  if (ordinary.some((task) => !task) || pending.some((task) => !task)) return undefined;
  const all = [...ordinary, ...pending] as SessionRecapTask[];
  const byId = new Map<string, SessionRecapTask>();
  for (const task of all) {
    if (!task.id || byId.has(task.id)) return undefined;
    byId.set(task.id, task);
  }
  if (data.taskOrder.length !== all.length) return undefined;
  const ordered: SessionRecapTask[] = [];
  for (const rawId of data.taskOrder) {
    if (typeof rawId !== "string" || !rawId || ordered.some((task) => task.id === rawId)) return undefined;
    const task = byId.get(rawId);
    if (!task) return undefined;
    ordered.push(task);
  }
  return ordered;
}

function readResultTasks(data: RecordValue): SessionRecapTask[] | undefined {
  const hasHistoricalFields = data.pendingTasks !== undefined || data.taskOrder !== undefined;
  return hasHistoricalFields ? readHistoricalTasks(data) : readUnifiedTasks(data);
}

/** Empty results advance coverage and are not displayable recaps. */
export function readSessionRecap(entry: unknown): SessionRecapSummary | undefined {
  const record = asRecord(entry);
  if (record?.type !== "custom" || record.customType !== RECAP_RESULT_ENTRY) return undefined;
  const data = asRecord(record.data);
  if (!data) return undefined;
  const recap = typeof data.recap === "string" ? data.recap.trim() : "";
  if (!recap) return undefined;
  const title = typeof data.title === "string" ? data.title.trim() : "";
  const tasks = readResultTasks(data);
  if (!tasks) return undefined;
  const completedAt = data.completedAt;
  return {
    recap,
    ...(title ? { title } : {}),
    ...(tasks.length ? { tasks } : {}),
    ...(typeof completedAt === "number" && Number.isFinite(completedAt) ? { completedAt } : {}),
  };
}

/** Apply result entries in chronological branch order. Coverage markers and attempt entries do not change the display. */
export function applySessionRecapEntry(current: SessionRecapSummary | undefined, entry: unknown): SessionRecapSummary | undefined {
  const record = asRecord(entry);
  if (record?.type !== "custom") return current;
  if (record.customType !== RECAP_RESULT_ENTRY) return current;
  return readSessionRecap(entry) ?? current;
}

/** Recap, title, anchor, attempt and usage entries are all package usage records. */
export function isSessionRecapUsageEntry(entry: unknown): boolean {
  const record = asRecord(entry);
  if (record?.type !== "custom") return false;
  const kind = asRecord(record.data)?.kind;
  return (typeof record.customType === "string" && record.customType.startsWith(RECAP_ENTRY_PREFIX))
    || kind === "recap" || kind === "title";
}

export function sessionRecapDisplay(recap: SessionRecapSummary | undefined): SessionRecapDisplay {
  const title = recap?.title;
  const tasks = title ? recap?.tasks ?? [] : [];
  if (!title || tasks.length === 0) return { taskFlow: [], body: recap?.recap ?? "" };
  const taskFlow = tasks.map((task, index) =>
    `${index === tasks.length - 1 ? "└─" : "├─"} ${index + 1}.${task.title}${TASK_STATUS_MARKERS[task.status] ?? TASK_STATUS_MARKERS.active}`,
  );
  return { title, taskFlow, body: taskFlow.join("\n") };
}
