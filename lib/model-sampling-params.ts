function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export const SAMPLING_PARAMS_FIELDS = ["samplingParams", "samplingParamsByThinkingLevel"] as const;
export type SamplingParamsField = typeof SAMPLING_PARAMS_FIELDS[number];

export const SAMPLING_PARAMS_APIS: ReadonlySet<string> = new Set([
  "openai-completions",
  "openai-responses",
  "azure-openai-responses",
]);

export function samplingParamsApply(api: string | undefined): boolean {
  return !api || SAMPLING_PARAMS_APIS.has(api);
}

export function samplingParamsText(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

export function parseSamplingParamsText(text: string): unknown {
  if (!text.trim()) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : text;
  } catch {
    return text;
  }
}

export function syncSamplingParamsText(text: string, value: unknown): string {
  return samplingParamsText(parseSamplingParamsText(text)) === samplingParamsText(value) ? text : samplingParamsText(value);
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function validSamplingParams(field: SamplingParamsField, value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return field === "samplingParams"
    || Object.entries(value).every(([level, params]) => THINKING_LEVELS.includes(level) && isRecord(params));
}

export class SamplingParamsError extends Error {
  readonly model: string;
  readonly field: SamplingParamsField;

  constructor(model: string, field: SamplingParamsField) {
    super(field === "samplingParams"
      ? `samplingParams of ${model} must be a JSON object`
      : `samplingParamsByThinkingLevel of ${model} must be a JSON object of objects per thinking level`);
    this.name = "SamplingParamsError";
    this.model = model;
    this.field = field;
  }
}

export function checkSamplingParams(config: { providers?: unknown }): void {
  if (!isRecord(config.providers)) return;
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (!isRecord(provider)) continue;
    const models = Array.isArray(provider.models) ? provider.models.map((model) => ({
      id: isRecord(model) ? model.id : undefined,
      value: model,
    })) : [];
    const overrides = isRecord(provider.modelOverrides)
      ? Object.entries(provider.modelOverrides).map(([id, value]) => ({ id, value }))
      : [];
    for (const { id, value } of [...models, ...overrides]) {
      if (!isRecord(value) || (typeof id === "string" && !id.trim())) continue;
      for (const field of SAMPLING_PARAMS_FIELDS) {
        if (!validSamplingParams(field, value[field])) {
          throw new SamplingParamsError(`${providerId}/${typeof id === "string" ? id : "?"}`, field);
        }
      }
    }
  }
}
