import { AgentCommandError, sendManagedPrompt } from "./agent-client";
import { apiPathForPeer } from "./file-api";
import { readPendingPrompt, updatePendingPrompt, type PendingPrompt } from "./prompt-outbox";

export type PromptSubmissionResult =
  | { status: "confirmed"; sessionId: string; handled?: true }
  | { status: "pending"; sessionId?: string; reason: string }
  | { status: "rejected"; sessionId?: string; reason: string; code?: string };

type Receipt = {
  outcome?: string;
  createdSessionId?: string;
  response?: Record<string, unknown>;
};
type Creation = {
  sessionId?: string;
  branchPosition?: { leafId: string | null; pending: boolean };
  success?: boolean;
  accepted?: boolean;
  outcome?: string;
  code?: string;
  error?: string;
  receipt?: Receipt;
  [key: string]: unknown;
};

const CREATE_REASON = "Reader user requested a new conversation";
const PROMPT_REASON = "Reader user submitted a message";
type SubmitOptions = {
  startSaved?: boolean;
  retryMissing?: boolean;
  onSession?: (creation: Creation) => void;
  resolveExisting?: () => Promise<Creation | null>;
  onDispatch?: () => void;
  isCancelled?: () => boolean;
};

async function receipt(peer: string | null, sessionId: string, operation: string, key: string): Promise<Receipt | null> {
  const query = new URLSearchParams({ operation, idempotencyKey: key });
  const response = await fetch(apiPathForPeer(peer ?? undefined, `agent/${encodeURIComponent(sessionId)}/receipt?${query}`), { cache: "no-store" });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("The submission receipt could not be read");
  const body = await response.json() as { outcome?: string; receipt?: Receipt };
  return body.receipt ? { ...body.receipt, outcome: body.outcome ?? body.receipt.outcome } : null;
}

async function update(id: string, change: (entry: PendingPrompt) => PendingPrompt): Promise<PendingPrompt> {
  let result: PendingPrompt | undefined;
  const found = await updatePendingPrompt(id, (entry) => {
    result = entry.phase === "admitted" ? entry : change(entry);
    return result;
  });
  if (!found || !result) throw new Error("The saved submission is unavailable");
  return result;
}

function created(receiptValue: Receipt): Creation {
  return { ...receiptValue.response, sessionId: receiptValue.createdSessionId };
}

function confirmedCreation(value: Creation): value is Creation & { sessionId: string; branchPosition: { leafId: string | null; pending: false } } {
  return typeof value.sessionId === "string" && value.sessionId.length > 0
    && value.branchPosition?.pending === false
    && (value.branchPosition.leafId === null || typeof value.branchPosition.leafId === "string");
}

/** Resume only the saved identity. Unknown outcomes are observed, not automatically re-executed. */
export async function submitSavedPrompt(
  id: string,
  options: SubmitOptions = {},
): Promise<PromptSubmissionResult> {
  if (typeof navigator === "undefined" || !navigator.locks?.request) throw new Error("Submission coordination is unavailable");
  return navigator.locks.request(`pi-web:prompt:${id}`, { mode: "exclusive" }, () => submitLockedPrompt(id, options));
}

async function submitLockedPrompt(id: string, options: SubmitOptions): Promise<PromptSubmissionResult> {
  let entry = await readPendingPrompt(id);
  if (!entry) throw new Error("The saved submission is unavailable");
  if (entry.phase === "admitted" && entry.sessionId) {
    return { status: "confirmed", sessionId: entry.sessionId, ...(entry.handled ? { handled: true } : {}) };
  }
  if (entry.phase === "rejected") return { status: "rejected", sessionId: entry.sessionId, reason: entry.error ?? "The submission was rejected" };
  if (entry.phase === "saved" && (entry.cancelRequested || options.isCancelled?.())) {
    await update(id, (current) => ({ ...current, cancelRequested: true, phase: "rejected", error: "Stopped before message admission" }));
    return { status: "rejected", sessionId: entry.sessionId, reason: "Stopped before message admission" };
  }
  if (entry.phase === "saved" && !options.startSaved && !options.retryMissing) {
    return { status: "pending", sessionId: entry.sessionId, reason: "The saved submission is ready to continue" };
  }
  if (!entry.sessionId && (entry.cancelRequested || options.isCancelled?.())) {
    await update(id, (current) => ({ ...current, cancelRequested: true, phase: "rejected", error: "Stopped before message admission" }));
    return { status: "rejected", reason: "Stopped before message admission" };
  }
  const createKey = `create-${entry.id}`;
  const promptKey = `prompt-${entry.id}`;
  let resumed = entry.phase !== "saved";
  try {
    if (!entry.sessionId) {
      if (!entry.create) throw new Error("The target session is unavailable");
      let value: Creation | undefined;
      if (!resumed && options.resolveExisting) {
        entry = await update(id, (current) => ({ ...current, phase: "creating" }));
        value = await options.resolveExisting() ?? undefined;
        if (!value) return { status: "pending", reason: "Session creation is being reconciled" };
      }
      if (resumed) {
        const prior = await receipt(entry.peer, "new", "create_session", createKey);
        if (prior?.outcome === "completed") value = created(prior);
        else if (prior || !options.retryMissing) return { status: "pending", reason: "Session creation is being reconciled" };
      }
      if (!value) {
        entry = await update(id, (current) => ({ ...current, phase: "creating" }));
        const response = await fetch(apiPathForPeer(entry.peer ?? undefined, "agent/new"), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...entry.create, dryRun: false, confirm: true, confirmationReason: CREATE_REASON, idempotencyKey: createKey }),
        });
        value = await response.json().catch(() => ({})) as Creation;
        if (!response.ok || value.success !== true) {
          if (value.accepted === false && !resumed) {
            const reason = value.error ?? value.code ?? `HTTP ${response.status}`;
            await update(id, (current) => ({ ...current, phase: "rejected", error: reason }));
            return { status: "rejected", reason };
          }
          await update(id, (current) => ({ ...current, phase: "unknown" }));
          return { status: "pending", reason: "Session creation is being reconciled" };
        }
      }
      if (!confirmedCreation(value)) {
        await update(id, (current) => ({ ...current, phase: "unknown" }));
        return { status: "pending", reason: "Session creation did not return a confirmed position" };
      }
      const creation = value;
      entry = await update(id, (current) => current.sessionId ? current : {
        ...current, sessionId: creation.sessionId, expectedLeafId: creation.branchPosition.leafId, phase: "saved",
      });
      if (entry.sessionId !== creation.sessionId) return { status: "pending", reason: "The saved session identity changed" };
      options.onSession?.(creation);
      resumed = false;
    }
    const sessionId = entry.sessionId;
    if (!sessionId || entry.expectedLeafId === undefined) throw new Error("The saved conversation position is unavailable");
    if (resumed) {
      const prior = await receipt(entry.peer, sessionId, "prompt", promptKey);
      if (prior && ["running", "completed"].includes(prior.outcome ?? "")) {
        await update(id, (current) => ({ ...current, phase: "admitted" }));
        return { status: "confirmed", sessionId, ...(entry.handled ? { handled: true } : {}) };
      }
      if (prior || !options.retryMissing || entry.cancelRequested) return { status: "pending", sessionId, reason: "Message admission is being reconciled" };
    }
    if (options.isCancelled?.()) await update(id, (current) => ({ ...current, cancelRequested: true }));
    entry = await update(id, (current) => current.cancelRequested ? current : { ...current, phase: "sending" });
    if (entry.phase === "admitted") return { status: "confirmed", sessionId };
    if (entry.cancelRequested || options.isCancelled?.()) {
      if (resumed) {
        await update(id, (current) => ({ ...current, phase: "unknown", cancelRequested: true }));
        return { status: "pending", sessionId, reason: "The earlier submission is being reconciled" };
      }
      await update(id, (current) => ({ ...current, phase: "rejected", cancelRequested: true, error: "Stopped before message admission" }));
      return { status: "rejected", sessionId, reason: "Stopped before message admission" };
    }
    options.onDispatch?.();
    const admission = await sendManagedPrompt(sessionId, {
      ...entry.command, expectedLeafId: entry.expectedLeafId,
      dryRun: false, confirm: true, confirmationReason: PROMPT_REASON, idempotencyKey: promptKey,
    }, entry.peer ?? undefined);
    await update(id, (current) => ({ ...current, phase: "admitted", ...(admission.handled ? { handled: true } : {}) }));
    return { status: "confirmed", sessionId, ...(admission.handled ? { handled: true } : {}) };
  } catch (error) {
    if (error instanceof AgentCommandError && error.accepted === false && !resumed) {
      await update(id, (current) => ({ ...current, phase: "rejected", error: error.message }));
      return { status: "rejected", sessionId: entry.sessionId, reason: error.message, code: error.code };
    }
    await update(id, (current) => ({ ...current, phase: "unknown" }));
    return { status: "pending", sessionId: entry.sessionId, reason: "Message admission is being reconciled" };
  }
}
