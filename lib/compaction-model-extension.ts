import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { compact, estimateTokens, type InlineExtension, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { BUILTIN_RUNTIME_EXTENSION_NAMES } from "./builtin-runtime-extensions";
import { readCompactionModel } from "./compaction-model";
import { readCompactionSettings } from "./compaction-model-settings";
import { applyFastModeToPayload, assertFastModeAvailable } from "./fast-mode";
import { getModelThinkingDefaults, readModelsConfig } from "./models-config-store";
import { MODEL_THINKING_DEFAULT_EVENT, resolveDefaultThinkingLevel, type ModelThinkingDefaultRequest } from "./thinking-level";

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
          const { model: selected, thinkingLevel, fastMode = "default" } = await readCompactionSettings();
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
            undefined, settings.getRetrySettings(),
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
          if (!event.signal.aborted) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
          return { cancel: true };
        }
      });
    },
  };
}
