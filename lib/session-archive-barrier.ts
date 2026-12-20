import type { SessionExecutionState } from "./session-execution";

export const ARCHIVE_BARRIER_EVENT = "pi-web:archive-barrier:v1";
export const ARCHIVE_BARRIER_UPDATE_EVENT = "pi-web:archive-barrier-update:v1";

export interface ArchiveBarrierReply {
  participant: "session-recap-title" | "pi-prompt-suggester";
  status: "ready" | "busy" | "blocked";
  workId?: string;
  kind?: "title" | "recap" | "edit" | "suggester" | "seeder";
  reason?: string;
}

export interface ArchiveBarrierRequest {
  version: 1;
  action: "prepare" | "release";
  operationId: string;
  sessionId: string;
  replies: ArchiveBarrierReply[];
}

interface ArchiveBarrierBus { emit(event: string, data: unknown): void }
interface ArchiveExtension { path: string; resolvedPath?: string }

export type ArchiveBarrierObservation =
  | { status: "not_present" }
  | { status: "unavailable"; reason: string }
  | ArchiveBarrierReply;

export interface ArchiveRuntimeBarrier {
  runtimeGeneration: string;
  observation: ArchiveBarrierObservation;
  execution: SessionExecutionState;
}

export function isArchiveBarrierObservation(value: unknown): value is ArchiveBarrierObservation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (item.status === "not_present") return true;
  if (item.status === "unavailable") return typeof item.reason === "string" && item.reason.length > 0 && item.reason.length <= 2_000;
  if (!["session-recap-title", "pi-prompt-suggester"].includes(String(item.participant)) || !["ready", "busy", "blocked"].includes(String(item.status))) return false;
  if (item.workId !== undefined && (typeof item.workId !== "string" || !item.workId || item.workId.length > 200)) return false;
  const kinds = item.participant === "session-recap-title" ? ["title", "recap", "edit"] : ["suggester", "seeder"];
  if (item.kind !== undefined && !kinds.includes(String(item.kind))) return false;
  if (item.reason !== undefined && (typeof item.reason !== "string" || item.reason.length > 2_000)) return false;
  return item.status !== "busy" || (typeof item.workId === "string" && typeof item.kind === "string");
}

const participants = ["session-recap-title", "pi-prompt-suggester"] as const;
function matchesParticipant(path: string | undefined, participant: typeof participants[number]): boolean {
  if (typeof path !== "string") return false;
  const segments = path.split(/[\\/]/);
  return segments.includes(participant)
    || (participant === "session-recap-title" && segments.includes("pi-session-recap-title"))
    || (participant === "pi-prompt-suggester" && path === "builtin:prompt-suggester");
}

/** The event is synchronous: an old, missing, or ambiguous participant fails closed. */
export function requestArchiveBarrier(input: {
  bus?: ArchiveBarrierBus;
  extensions: ArchiveExtension[];
  errors: Array<{ path: string; error?: string }>;
  action: "prepare" | "release";
  operationId: string;
  sessionId: string;
}): ArchiveBarrierObservation {
  const expectedCounts = new Map<typeof participants[number], number>();
  for (const participant of participants) {
    const loaded = input.extensions.filter((extension) => matchesParticipant(extension.path, participant) || matchesParticipant(extension.resolvedPath, participant));
    if (loaded.length > 0) {
      expectedCounts.set(participant, loaded.length);
      continue;
    }
    // Only report load failure when no extension instance for this participant loaded;
    // duplicate-declaration conflict diagnostics appear in errors even after loading succeeds.
    if (input.errors.some((error) => matchesParticipant(error.path, participant))) {
      return { status: "unavailable", reason: participant === "session-recap-title" ? "recap_extension_failed_to_load" : "suggester_extension_failed_to_load" };
    }
  }
  if (!expectedCounts.size) return { status: "not_present" };
  if (!input.bus) return { status: "unavailable", reason: "archive_barrier_unavailable" };
  const request: ArchiveBarrierRequest = { version: 1, action: input.action, operationId: input.operationId, sessionId: input.sessionId, replies: [] };
  try { input.bus.emit(ARCHIVE_BARRIER_EVENT, request); }
  catch { return { status: "unavailable", reason: "archive_barrier_failed" }; }
  const expectedTotal = [...expectedCounts.values()].reduce((sum, count) => sum + count, 0);
  if (request.replies.length !== expectedTotal || request.replies.some((reply) => !isArchiveBarrierObservation(reply) || !("participant" in reply))
    || [...expectedCounts].some(([participant, count]) => request.replies.filter((reply) => reply.participant === participant).length !== count)) {
    return { status: "unavailable", reason: "archive_barrier_incompatible" };
  }
  const reply = request.replies.find((item) => item.status === "blocked") ?? request.replies.find((item) => item.status === "busy") ?? request.replies[0];
  return { participant: reply.participant, status: reply.status, ...(reply.workId ? { workId: reply.workId } : {}),
    ...(reply.kind ? { kind: reply.kind } : {}), ...(reply.reason ? { reason: reply.reason } : {}) };
}
