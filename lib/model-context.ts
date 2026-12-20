/** Client/server helpers for the model directory's per-model overrides. */
import { parseFastModeSelection, type FastModeSelection } from "./fast-mode";
import { THINKING_LEVEL_ORDER } from "./thinking-level";

export interface ModelContextConfig {
  providers?: Record<string, { models?: unknown; modelOverrides?: Record<string, unknown> }>;
}

export interface ModelDefaultOverrideChange {
  responseSpeed?: FastModeSelection | null;
  thinkingLevel?: string | null;
}

export class ModelDefaultOverrideError extends Error {
  readonly model: string;

  constructor(model: string) {
    super(`Default thinking level of ${model} is invalid`);
    this.name = "ModelDefaultOverrideError";
    this.model = model;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function updateModelOverride<T extends ModelContextConfig>(
  config: T,
  providerId: string,
  modelId: string,
  update: (override: Record<string, unknown>) => void,
): T {
  const providers = { ...config.providers };
  const provider = { ...(Object.hasOwn(providers, providerId) ? providers[providerId] : {}) };
  const modelOverrides = { ...provider.modelOverrides };
  const previous = Object.hasOwn(modelOverrides, modelId) ? modelOverrides[modelId] : undefined;
  if (previous !== undefined && !isRecord(previous)) throw new Error("Model override must be an object");
  const override: Record<string, unknown> = { ...previous as Record<string, unknown> | undefined };
  update(override);
  if (Object.keys(override).length) Object.defineProperty(modelOverrides, modelId, { value: override, enumerable: true, configurable: true });
  else delete modelOverrides[modelId];
  if (Object.keys(modelOverrides).length) provider.modelOverrides = modelOverrides;
  else delete provider.modelOverrides;
  if (Object.keys(provider).length) Object.defineProperty(providers, providerId, { value: provider, enumerable: true, configurable: true });
  else delete providers[providerId];
  return { ...config, providers };
}

export function withContextWindowOverride<T extends ModelContextConfig>(
  config: T,
  providerId: string,
  modelId: string,
  value: string | number | undefined,
): T {
  return updateModelOverride(config, providerId, modelId, (override) => {
    if (value === undefined) delete override.contextWindow;
    else override.contextWindow = value;
  });
}

const RESPONSE_SPEED_TIERS = new Set(["priority", "fast", "ultrafast", "default", "standard"]);

function checkDefaultThinkingLevel(providerId: string, modelId: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "string" || !(THINKING_LEVEL_ORDER as readonly string[]).includes(value)) {
    throw new ModelDefaultOverrideError(`${providerId}/${modelId}`);
  }
}

export function checkModelDefaultOverrides(config: ModelContextConfig): void {
  for (const [providerId, provider] of Object.entries(config.providers ?? {})) {
    if (Array.isArray(provider?.models)) {
      for (const model of provider.models) {
        if (!isRecord(model) || typeof model.id !== "string") continue;
        checkDefaultThinkingLevel(providerId, model.id, model.defaultThinkingLevel);
      }
    }
    if (!isRecord(provider?.modelOverrides)) continue;
    for (const [modelId, override] of Object.entries(provider.modelOverrides)) {
      if (!isRecord(override)) continue;
      checkDefaultThinkingLevel(providerId, modelId, override.defaultThinkingLevel);
    }
  }
}

export function withModelDefaultOverrides<T extends ModelContextConfig>(
  config: T,
  providerId: string,
  modelId: string,
  changes: ModelDefaultOverrideChange,
): T {
  return updateModelOverride(config, providerId, modelId, (override) => {
    if (changes.responseSpeed !== undefined) {
      if (changes.responseSpeed !== null && !parseFastModeSelection(changes.responseSpeed)) {
        throw new Error("Invalid response speed");
      }
      const samplingParams = isRecord(override.samplingParams) ? { ...override.samplingParams } : {};
      for (const key of ["service_tier"]) {
        if (changes.responseSpeed === null || changes.responseSpeed === "default") {
          if (typeof samplingParams[key] === "string" && RESPONSE_SPEED_TIERS.has(samplingParams[key])) delete samplingParams[key];
        } else {
          samplingParams[key] = changes.responseSpeed === "fast"
            ? "priority"
            : changes.responseSpeed === "standard" ? "default" : changes.responseSpeed;
        }
      }
      if (Object.keys(samplingParams).length) override.samplingParams = samplingParams;
      else delete override.samplingParams;
    }
    if (changes.thinkingLevel !== undefined) {
      if (changes.thinkingLevel !== null && !(THINKING_LEVEL_ORDER as readonly string[]).includes(changes.thinkingLevel)) {
        throw new Error("Invalid thinking level");
      }
      if (changes.thinkingLevel === null) delete override.defaultThinkingLevel;
      else override.defaultThinkingLevel = changes.thinkingLevel;
    }
  });
}

/** `model` is the override's `provider/modelId`, so a refused save can name the field. */
export class ContextWindowError extends Error {
  readonly model: string;

  constructor(model: string) {
    super(`Context window of ${model} must be a positive number of tokens`);
    this.name = "ContextWindowError";
    this.model = model;
  }
}

/**
 * The field's draft is text and must be a whole token count. A value already
 * in models.json only has to pass pi's own check, any positive number
 * (400000.5 loads), so one hand-edited override never blocks an unrelated save.
 * Undefined when the value is neither.
 */
export function parseContextWindow(value: unknown): number | undefined {
  if (typeof value === "string") {
    const parsed = /^\d+$/.test(value.trim()) ? Number(value.trim()) : 0;
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function normalizeContextWindowOverrides<T extends ModelContextConfig>(config: T): T {
  const result = structuredClone(config);
  if (!isRecord(result.providers)) return result;
  for (const [providerId, provider] of Object.entries(result.providers)) {
    if (!isRecord(provider) || !isRecord(provider.modelOverrides)) continue;
    for (const [modelId, override] of Object.entries(provider.modelOverrides)) {
      if (!isRecord(override) || !Object.hasOwn(override, "contextWindow")) continue;
      const parsed = parseContextWindow(override.contextWindow);
      if (parsed === undefined) throw new ContextWindowError(`${providerId}/${modelId}`);
      override.contextWindow = parsed;
    }
  }
  return result;
}
