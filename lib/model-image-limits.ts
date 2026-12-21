type ImageLimitEntry = { inputLimits?: unknown };

export type ImageModelInfo = {
  id?: string;
  modelId?: string;
  provider?: string;
  name?: string;
  input?: readonly string[];
  inputLimits?: unknown;
};

export type ImageModelInputFailure =
  | { kind: "unsupported"; model: string }
  | { kind: "too-many"; model: string; maxImages: number; count: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function modelImageResizeLimit(entry: ImageLimitEntry): { editable: boolean; present: boolean; value: unknown } {
  const limits = entry.inputLimits;
  if (limits !== undefined && !isRecord(limits)) return { editable: false, present: false, value: undefined };
  const images = limits?.images;
  if (images !== undefined && !isRecord(images)) return { editable: false, present: false, value: undefined };
  const resize = images?.resize;
  if (resize !== undefined && !isRecord(resize)) return { editable: false, present: false, value: undefined };
  return { editable: true, present: Object.hasOwn(resize ?? {}, "maxBytes"), value: resize?.maxBytes };
}

export function modelImageMessageLimit(entry: ImageLimitEntry): { editable: boolean; present: boolean; value: unknown } {
  const limits = entry.inputLimits;
  if (limits !== undefined && !isRecord(limits)) return { editable: false, present: false, value: undefined };
  const images = limits?.images;
  if (images !== undefined && !isRecord(images)) return { editable: false, present: false, value: undefined };
  const field = Object.hasOwn(images ?? {}, "maxPerMessage") ? "maxPerMessage" : "maxPerRequest";
  return { editable: true, present: Object.hasOwn(images ?? {}, field), value: images?.[field] };
}

export function withModelImageResizeLimit<T extends ImageLimitEntry>(entry: T, raw: string): T {
  if (!modelImageResizeLimit(entry).editable) return entry;
  const limits = { ...(entry.inputLimits as Record<string, unknown> | undefined) };
  const images = { ...(limits.images as Record<string, unknown> | undefined) };
  const resize = { ...(images.resize as Record<string, unknown> | undefined) };
  if (raw === "") delete resize.maxBytes;
  else resize.maxBytes = /^\d+$/.test(raw) ? Number(raw) : raw;
  if (Object.keys(resize).length) images.resize = resize;
  else delete images.resize;
  if (Object.keys(images).length) limits.images = images;
  else delete limits.images;
  return { ...entry, inputLimits: Object.keys(limits).length ? limits : undefined };
}

export class ModelImageLimitError extends Error {
  public readonly model: string;

  constructor(model: string, field = "image input limit") {
    super(`${model}: ${field} must be a positive safe integer`);
    this.model = model;
  }
}

export function checkModelImageLimits(config: unknown): void {
  if (!isRecord(config) || !isRecord(config.providers)) return;
  const check = (entry: unknown, ref: string) => {
    if (!isRecord(entry)) return;
    for (const [field, limit] of [["inputLimits.images.maxBytes", modelImageResizeLimit(entry)], ["inputLimits.images.maxPerMessage/maxPerRequest", modelImageMessageLimit(entry)]] as const) {
      if (limit.present && (typeof limit.value !== "number" || !Number.isSafeInteger(limit.value) || limit.value <= 0)) {
        throw new ModelImageLimitError(ref, field);
      }
    }
  };
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (!isRecord(provider)) continue;
    if (Array.isArray(provider.models)) {
      for (const model of provider.models) {
        if (isRecord(model)) check(model, `${providerId}/${typeof model.id === "string" ? model.id : "(unnamed)"}`);
      }
    }
    if (isRecord(provider.modelOverrides)) {
      for (const [modelId, override] of Object.entries(provider.modelOverrides)) check(override, `${providerId}/${modelId}`);
    }
  }
}

function imageModelName(model: ImageModelInfo): string {
  return model.name?.trim() || model.id?.trim() || model.modelId?.trim() || "selected model";
}

export function imageModelMaxImages(model: ImageModelInfo | null | undefined): number | null {
  if (!model) return null;
  if (model.input !== undefined && !model.input.includes("image")) return 0;
  const limit = modelImageMessageLimit(model);
  return limit.present && typeof limit.value === "number" && Number.isSafeInteger(limit.value) && limit.value > 0
    ? limit.value
    : null;
}

export function imageModelInputFailure(model: ImageModelInfo | null | undefined, count: number): ImageModelInputFailure | null {
  if (!model || count <= 0) return null;
  const name = imageModelName(model);
  const maxImages = imageModelMaxImages(model);
  if (maxImages === 0) return { kind: "unsupported", model: name };
  if (maxImages !== null && count > maxImages) return { kind: "too-many", model: name, maxImages, count };
  return null;
}

export function imageModelInputFailureForSelection(
  selection: { provider: string; modelId: string } | null | undefined,
  models: readonly ImageModelInfo[] | undefined,
  count: number,
): ImageModelInputFailure | null {
  if (!selection || !models) return null;
  const model = models.find((entry) => entry.provider === selection.provider
    && (entry.id === selection.modelId || entry.modelId === selection.modelId));
  return imageModelInputFailure(model, count);
}

export function imageModelMaxImagesForSelection(
  selection: { provider: string; modelId: string } | null | undefined,
  models: readonly ImageModelInfo[] | undefined,
): number | null {
  if (!selection || !models) return null;
  const model = models.find((entry) => entry.provider === selection.provider
    && (entry.id === selection.modelId || entry.modelId === selection.modelId));
  return imageModelMaxImages(model);
}

export function imageModelInputFailureMessage(failure: ImageModelInputFailure): string {
  return failure.kind === "unsupported"
    ? `The selected model (${failure.model}) does not support image input`
    : `The selected model (${failure.model}) accepts at most ${failure.maxImages} images per message; received ${failure.count}`;
}
