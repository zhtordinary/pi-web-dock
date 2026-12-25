import type { AssistantMessage, ToolResultMessage } from "./types";
import { recordedMs } from "./turn-duration";

/**
 * Derive tool starts from persisted result timestamps. Parallel calls share the
 * earliest start of their batch; the transcript cannot justify per-call times.
 */
export function toolCallStartTimes(
  message: Pick<AssistantMessage, "content" | "timestamp">,
  toolResults: ReadonlyMap<string, ToolResultMessage> | undefined,
): Map<string, number> {
  const starts = new Map<string, number>();
  if (!toolResults) return starts;
  const messageStart = recordedMs(message.timestamp);
  let batch: string[] = [];
  let batchStart = Infinity;
  let previousEnd: number | undefined;
  const closeBatch = () => {
    for (const id of batch) starts.set(id, batchStart);
    batch = [];
    batchStart = Infinity;
  };

  for (const block of message.content ?? []) {
    if (block.type !== "toolCall") continue;
    const result = toolResults.get(block.toolCallId);
    if (!result) continue;
    const end = recordedMs(result.timestamp);
    const duration = recordedMs(result.durationMs);
    if (end === undefined || duration === undefined) {
      closeBatch();
      previousEnd = undefined;
      if (messageStart !== undefined) starts.set(block.toolCallId, messageStart);
      continue;
    }
    if (previousEnd === undefined || end - previousEnd >= duration) closeBatch();
    batch.push(block.toolCallId);
    batchStart = Math.min(batchStart, end - duration);
    previousEnd = end;
  }
  closeBatch();
  return starts;
}

/** Format a local start time without adding anything to transcript content. */
export function formatStepStart(ms: number, now: Date = new Date()): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "";
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const today = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (today) return time;
  const day = date.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    year: date.getFullYear() !== now.getFullYear() ? "numeric" : undefined,
  });
  return `${day} ${time}`;
}
