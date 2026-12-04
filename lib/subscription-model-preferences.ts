import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelScopeResult } from "./model-scope";
import { parseLiteralExclusionPattern } from "./enabled-models";

export interface SubscriptionModelPreference {
  disabled: string[];
  order: string[];
}

export type SubscriptionModelPreferences = Record<string, SubscriptionModelPreference>;

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))]
    : [];
}

export function subscriptionModelPreferences(value: unknown): SubscriptionModelPreferences {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: SubscriptionModelPreferences = {};
  for (const [provider, entry] of Object.entries(value)) {
    if (!provider || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const preference = entry as Record<string, unknown>;
    Object.defineProperty(result, provider, {
      value: { disabled: strings(preference.disabled), order: strings(preference.order) },
      enumerable: true, writable: true, configurable: true,
    });
  }
  return result;
}

export function seedSubscriptionModelPreference(
  provider: string,
  models: readonly { id: string; enabled: boolean }[],
  patterns: readonly string[],
): SubscriptionModelPreference {
  const prefix = `${provider}/`;
  const excluded = patterns.flatMap((pattern) => parseLiteralExclusionPattern(pattern) ?? [])
    .filter((ref) => ref.startsWith(prefix)).map((ref) => ref.slice(prefix.length));
  return {
    disabled: [...new Set([...excluded, ...models.filter((model) => !model.enabled).map((model) => model.id)])],
    order: models.map((model) => model.id),
  };
}

export function orderSubscriptionModels<T extends { id: string; enabled: boolean }>(
  models: readonly T[], preference?: SubscriptionModelPreference,
): T[] {
  const order = new Map((preference?.order ?? []).map((id, index) => [id, index]));
  const positions = new Map(models.map((model, index) => [model.id, index]));
  return [...models].sort((a, b) => Number(b.enabled) - Number(a.enabled)
    || (order.get(a.id) ?? order.size + (positions.get(a.id) ?? 0))
      - (order.get(b.id) ?? order.size + (positions.get(b.id) ?? 0)));
}

export function moveSubscriptionModel(
  models: readonly { id: string; enabled: boolean }[],
  preference: SubscriptionModelPreference,
  id: string,
  target: string,
  after: boolean,
): SubscriptionModelPreference {
  if (id === target || !models.some((model) => model.id === id && model.enabled)
    || !models.some((model) => model.id === target && model.enabled)) return preference;
  const ids = models.map((model) => model.id);
  ids.splice(ids.indexOf(id), 1);
  ids.splice(ids.indexOf(target) + (after ? 1 : 0), 0, id);
  return { ...preference, order: [...ids, ...preference.order.filter((entry) => !ids.includes(entry))] };
}

/** Apply saved Reader preferences without modifying Pi's own model settings. */
export function applySubscriptionModelPreferences(
  scope: ModelScopeResult,
  available: readonly Model<Api>[],
  preferences: SubscriptionModelPreferences,
  isManaged: (provider: string) => boolean,
): ModelScopeResult {
  const managed = new Map(Object.entries(preferences).filter(([provider]) => isManaged(provider)));
  if (managed.size === 0) return scope;
  const key = (model: { provider: string; id: string }) => `${model.provider}\0${model.id}`;
  const allowed = new Set(scope.visible.map(key));
  const previous = new Map(scope.scopedModels.map((entry) => [key(entry.model), entry]));
  const visible = available.filter((model) => {
    const preference = managed.get(model.provider);
    return preference ? !preference.disabled.includes(model.id) : allowed.has(key(model));
  });
  return {
    ...scope,
    visible,
    scopedModels: visible.map((model) => previous.get(key(model)) ?? { model }),
  };
}
