import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type ResponseSpeed = "standard" | "fast" | "ultrafast";
export type FastModeSelection = "default" | ResponseSpeed;

export interface FastModeStatus {
  mode: FastModeSelection;
  enabled: boolean;
  supported: boolean;
  ultrafastSupported?: boolean;
  defaultMode?: ResponseSpeed;
}

export interface FastModeModelLike {
  id?: string;
  api?: string;
  provider?: string;
  samplingParams?: Record<string, unknown>;
}

export const FAST_MODE_SERVICE_TIER = "priority";
const FAST_MODE_SELECTIONS = new Set<FastModeSelection>(["default", "standard", "fast", "ultrafast"]);
const ULTRAFAST_MODELS = new Set(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol"]);

export function isFastModeSupported(model: FastModeModelLike | null | undefined): boolean {
  return (model?.api === "openai-responses" || model?.api === "openai-codex-responses")
    && (model?.id ?? "").toLowerCase().includes("gpt");
}

export function isFastModeDefault(model: FastModeModelLike | null | undefined): boolean {
  if (!isFastModeSupported(model)) return false;
  const serviceTier = model?.samplingParams?.service_tier;
  return serviceTier === FAST_MODE_SERVICE_TIER || serviceTier === "fast";
}

function isOpenAIResponses(model: FastModeModelLike | null | undefined): boolean {
  return model?.provider === "openai" && model.api === "openai-responses";
}

export function isUltrafastSupported(model: FastModeModelLike | null | undefined): boolean {
  if (!model?.id || !ULTRAFAST_MODELS.has(model.id)) return false;
  return isOpenAIResponses(model)
    || (model.provider === "openai-codex" && model.api === "openai-codex-responses")
    || (model.provider === "CPA GPT" && model.api === "openai-responses");
}

export type ResponseSpeedCapabilities = { fastModeSupported?: boolean; ultrafastSupported?: boolean };

export function modelResponseSpeedCapabilities(model: FastModeModelLike | null | undefined): ResponseSpeedCapabilities {
  return { fastModeSupported: isFastModeSupported(model), ultrafastSupported: model?.provider !== "CPA GPT" && isUltrafastSupported(model) };
}

export function allowsResponseSpeed(mode: FastModeSelection | undefined, capabilities: ResponseSpeedCapabilities | undefined): boolean {
  if (mode === "ultrafast") return capabilities?.ultrafastSupported === true;
  if (mode === "fast") return capabilities?.fastModeSupported === true;
  return true;
}

export function assertFastModeAvailable(
  mode: FastModeSelection | undefined,
  model: FastModeModelLike | null | undefined,
): void {
  if (mode === "ultrafast" && !modelResponseSpeedCapabilities(model).ultrafastSupported) {
    throw new Error("Ultrafast mode is not available or could not be confirmed for this model");
  }
  if (mode === "fast" && !isFastModeSupported(model)) {
    throw new Error("Fast mode is not available for this model");
  }
}

export function fastModeStatusForCapabilities(
  mode: FastModeSelection,
  capabilities: Pick<FastModeStatus, "supported" | "ultrafastSupported" | "defaultMode">,
): FastModeStatus {
  return {
    ...capabilities,
    mode,
    enabled: capabilities.supported && (mode === "fast" || (mode === "default" && capabilities.defaultMode === "fast")),
  };
}

export function fastModeStatus(
  mode: FastModeSelection,
  model: FastModeModelLike | null | undefined,
): FastModeStatus {
  const ultrafastSupported = modelResponseSpeedCapabilities(model).ultrafastSupported === true;
  const ultrafastDefault = isUltrafastSupported(model) && model?.samplingParams?.service_tier === "ultrafast";
  return fastModeStatusForCapabilities(mode, {
    supported: isFastModeSupported(model),
    ultrafastSupported,
    defaultMode: ultrafastDefault ? "ultrafast" : isFastModeDefault(model) ? "fast" : "standard",
  });
}

export function parseFastModeSelection(value: unknown): FastModeSelection | undefined {
  return typeof value === "string" && FAST_MODE_SELECTIONS.has(value as FastModeSelection)
    ? value as FastModeSelection
    : undefined;
}

export function readResponseSpeedSetting(value: unknown): FastModeSelection {
  if (value === undefined || value === null) return "default";
  const mode = parseFastModeSelection(value);
  if (!mode) throw new Error("Invalid response speed");
  return mode;
}

export function getModelResponseSpeedSelection(model: FastModeModelLike | null | undefined): FastModeSelection {
  if (isFastModeDefault(model)) return "fast";
  const tier = model?.samplingParams?.service_tier;
  if (tier === "ultrafast" && isUltrafastSupported(model)) return "ultrafast";
  if (tier === "default" && isFastModeSupported(model)) return "standard";
  return "default";
}

export function setModelResponseSpeed<T extends FastModeModelLike>(model: T, mode: FastModeSelection): T {
  const samplingParams = { ...(model.samplingParams ?? {}) };
  if (mode !== "default") samplingParams.service_tier = mode === "fast" ? FAST_MODE_SERVICE_TIER : mode === "standard" ? "default" : mode;
  else if (["priority", "fast", "ultrafast", "default"].some((tier) => tier === samplingParams.service_tier)) delete samplingParams.service_tier;
  return {
    ...model,
    samplingParams: Object.keys(samplingParams).length > 0 ? samplingParams : undefined,
  };
}

export function applyFastModeToPayload<T>(
  payload: T,
  mode: FastModeSelection,
  model: FastModeModelLike | null | undefined,
): T | Record<string, unknown> {
  const codex = model?.provider === "openai-codex" && model.api === "openai-codex-responses";
  if ((!isFastModeSupported(model) && !codex) || typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return payload;
  }
  const body = payload as Record<string, unknown>;
  if (mode === "ultrafast") {
    return (codex || isUltrafastSupported(model)) && body.model === model?.id ? { ...body, service_tier: "ultrafast" } : payload;
  }
  if (mode === "default") {
    // Pi's Codex adapter doesn't merge model samplingParams into the request.
    if (body.service_tier === undefined && model?.api === "openai-codex-responses" && body.model === model.id) {
      const configured = getModelResponseSpeedSelection(model);
      if (configured !== "default") return applyFastModeToPayload(payload, configured, model);
    }
    return body.service_tier === "fast" ? { ...body, service_tier: FAST_MODE_SERVICE_TIER } : payload;
  }
  if (mode === "fast") return { ...body, service_tier: FAST_MODE_SERVICE_TIER };
  // On the public Responses API, an omitted tier inherits the project setting.
  if (isOpenAIResponses(model)) return { ...body, service_tier: "default" };
  if (!("service_tier" in body)) return payload;
  const next = { ...body };
  delete next.service_tier;
  return next;
}

export function registerResponseSpeedBridge(pi: ExtensionAPI): void {
  const dispose = pi.events?.on?.("pi-web:response-speed-tier:v1", (value) => {
    if (!value || typeof value !== "object") return;
    const request = value as Record<string, unknown>;
    const mode = parseFastModeSelection(request.mode);
    const { provider, modelId, api, modelTier, serviceTier } = request;
    if (!mode || typeof provider !== "string" || typeof modelId !== "string" || typeof api !== "string") return;
    const body = { model: modelId, ...(typeof serviceTier === "string" ? { service_tier: serviceTier } : {}) };
    const next = applyFastModeToPayload(body, mode, {
      id: modelId, provider, api, samplingParams: { service_tier: modelTier },
    }) as { service_tier?: string };
    if (next !== body) request.tierOverride = next.service_tier ?? null;
  });
  if (dispose) pi.on("session_shutdown", () => { dispose(); });
}
