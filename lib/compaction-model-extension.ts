import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { compact, estimateTokens, type InlineExtension, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { BUILTIN_RUNTIME_EXTENSION_NAMES } from "./builtin-runtime-extensions";
import { readCompactionModel } from "./compaction-model";
import { readCompactionSettings } from "./compaction-model-settings";
import { applyFastModeToPayload, assertFastModeAvailable } from "./fast-mode";
import { getModelThinkingDefaults, readModelsConfig } from "./models-config-store";
import { MODEL_THINKING_DEFAULT_EVENT, resolveDefaultThinkingLevel, type ModelThinkingDefaultRequest } from "./thinking-level";
import type { AgentSessionLike } from "./pi-types";

export const AUTO_COMPACTION_FAILED = "Automatic compaction failed. Retry compaction before continuing.";
export const AUTO_COMPACTION_RETRY_BASE_DELAY_MS = 2_000;
export const AUTO_COMPACTION_RETRY_MAX_DELAY_MS = 5 * 60 * 1_000;

type RequestPreparation = (request: unknown, signal?: AbortSignal) => unknown;
type GuardedAgent = { prepareRequest?: RequestPreparation; readonly signal?: AbortSignal };
type AutoCompaction = (reason: "threshold" | "overflow", willRetry: boolean) => Promise<boolean>;
type AutomaticCompactionOutcome = { version: number; reason: "threshold" | "overflow"; success: boolean };

export function automaticCompactionRetryDelayMs(attempt: number, baseDelayMs = AUTO_COMPACTION_RETRY_BASE_DELAY_MS): number {
  const exponent = Math.min(30, Math.max(0, Math.floor(attempt)));
  const base = Number.isFinite(baseDelayMs) && baseDelayMs > 0 ? baseDelayMs : AUTO_COMPACTION_RETRY_BASE_DELAY_MS;
  return Math.min(AUTO_COMPACTION_RETRY_MAX_DELAY_MS, base * 2 ** exponent);
}

function retrySettingsBaseDelayMs(session: AgentSessionLike): number {
  try {
    const settings = session.settingsManager.getRetrySettings();
    return Number.isFinite(settings.baseDelayMs) && settings.baseDelayMs > 0
      ? settings.baseDelayMs
      : AUTO_COMPACTION_RETRY_BASE_DELAY_MS;
  } catch {
    return AUTO_COMPACTION_RETRY_BASE_DELAY_MS;
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Automatic compaction retry was stopped");
}

function waitForCompactionRetry(delayMs: number, signal: AbortSignal | undefined, cancelled: AbortSignal): Promise<void> {
  if (cancelled.aborted) return Promise.reject(abortError(cancelled));
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      cancelled.removeEventListener("abort", onCancelled);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(abortError(signal!));
    const onCancelled = () => finish(abortError(cancelled));
    signal?.addEventListener("abort", onAbort, { once: true });
    cancelled.addEventListener("abort", onCancelled, { once: true });
    timer = setTimeout(() => finish(), delayMs);
  });
}

/** Fence Reader-owned requests and retry failed automatic compaction until Stop. */
export function installCompactionRequestGuard(session: AgentSessionLike, onUnavailable?: (reason: "threshold" | "overflow") => void) {
  const agent = session.agent as typeof session.agent & GuardedAgent;
  const internal = session as AgentSessionLike & { _runAutoCompaction?: AutoCompaction };
  const original = agent.prepareRequest;
  const originalAuto = internal._runAutoCompaction;
  const disposedController = new AbortController();
  const originalAbort = session.abort;
  let activeRetryController: AbortController | null = null;
  let abortPatched = false;
  const retryBaseDelayMs = retrySettingsBaseDelayMs(session);
  let blocked = false;
  let automaticOutcomeVersion = 0;
  let lastAutomaticOutcome: AutomaticCompactionOutcome | undefined;
  const guarded: RequestPreparation = async (request, signal) => {
    if (blocked) throw new Error(AUTO_COMPACTION_FAILED);
    const prepared = await original?.call(agent, request, signal);
    if (blocked) throw new Error(AUTO_COMPACTION_FAILED);
    return prepared;
  };
  agent.prepareRequest = guarded;
  const guardedAbort = typeof originalAbort === "function" ? () => {
    activeRetryController?.abort();
    return originalAbort.call(session);
  } : undefined;
  try {
    if (guardedAbort) {
      session.abort = guardedAbort;
      abortPatched = true;
    }
  } catch {
    // A read-only SDK boundary still has the active Agent signal in normal runs.
  }
  const guardedAuto: AutoCompaction | undefined = originalAuto && (async (reason, willRetry) => {
    const retryController = new AbortController();
    activeRetryController = retryController;
    let attempt = 0;
    try {
      for (;;) {
        const signal = agent.signal;
        if (disposedController.signal.aborted) throw abortError(disposedController.signal);
        if (retryController.signal.aborted) throw abortError(retryController.signal);
        if (signal?.aborted) throw abortError(signal);
        const previousOutcomeVersion = automaticOutcomeVersion;
        let result: boolean;
        let unavailableReported = false;
        try {
          result = await originalAuto.call(session, reason, willRetry);
        } catch (error) {
          if (disposedController.signal.aborted || retryController.signal.aborted || signal?.aborted) throw error;
          blocked = true;
          onUnavailable?.(reason);
          unavailableReported = true;
          result = false;
        }
        const outcome = lastAutomaticOutcome;
        const succeeded = automaticOutcomeVersion > previousOutcomeVersion
          && outcome?.reason === reason
          && outcome.success;
        if (succeeded) {
          blocked = false;
          return result;
        }
        blocked = true;
        if (disposedController.signal.aborted) throw abortError(disposedController.signal);
        if (retryController.signal.aborted) throw abortError(retryController.signal);
        if (signal?.aborted) throw abortError(signal);
        if (automaticOutcomeVersion === previousOutcomeVersion && !unavailableReported) onUnavailable?.(reason);
        await waitForCompactionRetry(automaticCompactionRetryDelayMs(attempt++, retryBaseDelayMs), signal, retryController.signal);
      }
    } finally {
      if (activeRetryController === retryController) activeRetryController = null;
    }
  });
  if (guardedAuto) internal._runAutoCompaction = guardedAuto;
  return {
    observe(event: { type: string; reason?: unknown; result?: unknown; aborted?: unknown; readerSynthetic?: unknown }) {
      if (event.type !== "compaction_end" || event.readerSynthetic === true) return;
      if (event.reason !== "threshold" && event.reason !== "overflow") {
        if (event.result && event.aborted !== true) blocked = false;
        return;
      }
      const reason = event.reason;
      const success = Boolean(event.result) && event.aborted !== true;
      lastAutomaticOutcome = { version: ++automaticOutcomeVersion, reason, success };
      if (success) blocked = false;
      else blocked = true;
    },
    isBlocked: () => blocked,
    dispose() {
      activeRetryController?.abort();
      disposedController.abort();
      if (abortPatched && guardedAbort && session.abort === guardedAbort) {
        session.abort = originalAbort;
      }
      if (agent.prepareRequest === guarded) {
        if (original) agent.prepareRequest = original;
        else delete agent.prepareRequest;
      }
      if (guardedAuto && internal._runAutoCompaction === guardedAuto) internal._runAutoCompaction = originalAuto;
    },
  };
}

function modelDefaultLevel(model: Model<Api>, pin?: string) {
  const levels = getSupportedThinkingLevels(model);
  const defaults = getModelThinkingDefaults(readModelsConfig());
  const selected = resolveDefaultThinkingLevel(levels, defaults[`${model.provider}/${model.id}`], pin) ?? "off";
  return clampThinkingLevel(model, selected);
}

function isTokenCapFailure(error: unknown): boolean {
  return error instanceof Error && /generation hit the token cap and the summary is incomplete/i.test(error.message);
}

export function createCompactionModelExtension(settings: Pick<SettingsManager, "getRetrySettings">): InlineExtension {
  return {
    name: BUILTIN_RUNTIME_EXTENSION_NAMES.compactionModel,
    hidden: true,
    factory: (pi) => {
      const unsubscribe = pi.events?.on(MODEL_THINKING_DEFAULT_EVENT, (value) => {
        if (!value || typeof value !== "object") return;
        const request = value as ModelThinkingDefaultRequest;
        if (typeof request.provider !== "string" || typeof request.modelId !== "string" || !Array.isArray(request.levels)) return;
        try {
          const defaults = getModelThinkingDefaults(readModelsConfig());
          request.level = resolveDefaultThinkingLevel(request.levels, defaults[`${request.provider}/${request.modelId}`], request.pin) ?? "off";
        } catch {
          request.error = "Model thinking default is unavailable";
        }
      });
      pi.on("session_shutdown", () => { unsubscribe?.(); });
      pi.on("session_compact_failed", (event, ctx) => {
        if (event.reason === "manual") return;
        // The Reader request guard owns the retry loop; aborting here would cancel it.
        if (!event.aborted) ctx.ui.notify(AUTO_COMPACTION_FAILED, "warning");
      });
      pi.on("session_before_compact", async (event, ctx) => {
        try {
          const previous = [...event.branchEntries].reverse().find((entry) => entry.type === "compaction");
          // SDK skips extension-owned file lists; ours keep the SDK's format across model changes.
          if (previous?.type === "compaction" && readCompactionModel(previous.details)) {
            const details = previous.details as { readFiles?: unknown; modifiedFiles?: unknown };
            for (const [values, target] of [[details.readFiles, event.preparation.fileOps.read], [details.modifiedFiles, event.preparation.fileOps.edited]] as const) {
              if (Array.isArray(values)) for (const path of values) if (typeof path === "string") target.add(path);
            }
          }
          const { model: selected, thinkingLevel, fastMode = "default", maxRetries } = await readCompactionSettings();
          event.signal.throwIfAborted();
          if (!selected && !thinkingLevel && fastMode === "default") return;
          const model = selected ? ctx.modelRegistry.find(selected.provider, selected.modelId) : ctx.model;
          if (!model || model.api === "pi-virtual") throw new Error(`Compression model not available: ${selected ? `${selected.provider}/${selected.modelId}` : "session model"}`);
          assertFastModeAvailable(fastMode, model);
          const levels = getSupportedThinkingLevels(model);
          if (thinkingLevel && thinkingLevel !== "auto" && !levels.includes(thinkingLevel)) {
            throw new Error(`Compression model does not support thinking level ${thinkingLevel}`);
          }
          const pin = ctx.scopedModels?.find((item) => item.model.provider === model.provider && item.model.id === model.id)?.thinkingLevel;
          const effectiveThinking = thinkingLevel === "auto" ? modelDefaultLevel(model, pin) : clampThinkingLevel(model, thinkingLevel ?? "off");
          let attribution = { provider: model.provider, modelId: model.id };
          const runCompaction = (thinking: typeof effectiveThinking) => compact(
            event.preparation, model, undefined, undefined, event.customInstructions, event.signal,
            thinking,
            async (requestModel, context, options) => {
              const inputTokens = context.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
              if (inputTokens + (options?.maxTokens ?? 0) + 1024 > requestModel.contextWindow) {
                throw new Error(`Compression model context is too small: ${requestModel.provider}/${requestModel.id} (${requestModel.contextWindow} tokens)`);
              }
              const streamOptions = { ...options, cacheRetention: "none" as const,
                onPayload: (payload: unknown, actual: Model<Api>) => applyFastModeToPayload(payload, fastMode, actual),
              };
              // A one-off summary cannot reuse a Codex WebSocket continuation; use its stable HTTP stream instead.
              if (requestModel.api === "openai-codex-responses") streamOptions.transport = "sse";
              const stream = ctx.modelRegistry.streamSimple(requestModel, context, streamOptions);
              const response = await stream.result();
              if (response.stopReason === "aborted") throw new Error("Compression cancelled");
              if (response.stopReason !== "error" && response.stopReason !== "length"
                && !response.content.some((block) => block.type === "text" && block.text.trim())) {
                throw new Error("Compression model returned an empty summary");
              }
              attribution = { provider: response.provider, modelId: response.model };
              return stream;
            },
            undefined, { ...settings.getRetrySettings(), enabled: maxRetries > 0, maxRetries },
          );
          let result: Awaited<ReturnType<typeof runCompaction>>;
          try {
            result = await runCompaction(effectiveThinking);
          } catch (error) {
            // Reasoning can consume the summary response budget before any summary text.
            // Retry the same model once without reasoning; do not silently switch models.
            if (event.signal.aborted || effectiveThinking === "off" || !isTokenCapFailure(error)) throw error;
            result = await runCompaction("off");
          }
          event.signal.throwIfAborted();
          return { compaction: {
            ...result,
            details: { ...(result.details as object), piWebCompaction: { version: 1, ...attribution } },
          } };
        } catch (error) {
          // Throwing from this hook falls through to the SDK default, potentially billing another model.
          if (!event.signal.aborted) {
            ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
            if (event.reason !== "manual") ctx.ui.notify(AUTO_COMPACTION_FAILED, "warning");
          }
          return { cancel: true };
        }
      });
    },
  };
}
