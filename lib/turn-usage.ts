import type { AgentMessage, AssistantMessage } from "./types";

export interface AssistantUsageCandidate {
  role?: unknown;
  api?: unknown;
  stopReason?: unknown;
  usage?: {
    cacheRead?: unknown;
    cacheWrite?: unknown;
  } | null;
}

/**
 * `@estebanforge/pi-antigravity-bridge` (ACP mode) writes client-side regex
 * token estimates onto non-terminal (`toolUse` / `error` / `aborted`)
 * messages before `PromptResponse.usage` arrives, leaving cache counters at 0.
 * Completed responses (`stop`/`length`) and handoff/cancelled records carrying
 * non-zero cache counters reflect real provider usage.
 */
export function isSyntheticAgyBridgeUsage(message: AssistantUsageCandidate | null | undefined): boolean {
  if (!message || message.api !== "agy-bridge" || !message.usage || typeof message.usage !== "object") return false;
  if (message.role !== undefined && message.role !== "assistant") return false;
  if (message.stopReason === "stop" || message.stopReason === "length") return false;
  const cacheRead = typeof message.usage.cacheRead === "number" && Number.isFinite(message.usage.cacheRead)
    ? message.usage.cacheRead
    : 0;
  const cacheWrite = typeof message.usage.cacheWrite === "number" && Number.isFinite(message.usage.cacheWrite)
    ? message.usage.cacheWrite
    : 0;
  return cacheRead <= 0 && cacheWrite <= 0;
}

export interface TurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  costAvailable: boolean;
}

export function summarizeTurnUsage(
  messages: AgentMessage[],
  entryIds: string[],
  messageCosts: Record<string, number>,
  start = 0,
  end = messages.length,
): TurnUsage | undefined {
  const result: TurnUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costAvailable: true,
  };
  let hasUsage = false;

  for (let index = Math.max(0, start); index < Math.min(end, messages.length); index += 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const assistant = message as AssistantMessage;
    const usage = assistant.usage;
    if (!usage || isSyntheticAgyBridgeUsage(assistant)) continue;
    hasUsage = true;
    result.input += usage.input ?? 0;
    result.output += usage.output ?? 0;
    result.cacheRead += usage.cacheRead ?? 0;
    result.cacheWrite += usage.cacheWrite ?? 0;
    const calculatedCost = entryIds[index] ? messageCosts[entryIds[index]] : undefined;
    if (typeof calculatedCost === "number" && Number.isFinite(calculatedCost)) {
      result.cost.total += calculatedCost;
    } else {
      result.costAvailable = false;
    }
  }

  return hasUsage ? result : undefined;
}
