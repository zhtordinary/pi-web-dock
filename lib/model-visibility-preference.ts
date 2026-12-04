/** Browser mirror of models.json provider visibility, shared across model pickers and frames. */
export const COLLAPSED_PROVIDERS_CHANGED_EVENT = "pi-web:models-config-collapsed-providers-changed";
export const COLLAPSED_PROVIDERS_SYNC_EVENT = "pi-web:models-config-collapsed-providers-sync";
export const COLLAPSED_PROVIDERS_REQUEST_EVENT = "pi-web:models-config-collapsed-providers-request";

export const COLLAPSED_API = "models-config/collapsed-providers";

export function normalizeCollapsedProviderNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((name): name is string => typeof name === "string" && name.trim().length > 0))];
}

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name) => right.includes(name));
}

/** Hide providers from picker alternatives, but keep the current selection visible. */
export function filterHiddenProviderNames<T extends string>(
  names: readonly T[],
  hiddenProviders: ReadonlySet<string>,
  selectedProvider?: string,
): T[] {
  return names.filter((name) => !hiddenProviders.has(name) || name === selectedProvider);
}

let cached: string[] = [];
let loaded = false;
let version = 0;
let loading: Promise<void> | null = null;

export function readCollapsedProviderNames(): readonly string[] {
  return cached;
}

export function isCollapsedProvidersReady(): boolean {
  return loaded;
}

/** Frame messages update the local mirror, never the disk. */
export function mirrorCollapsedProviderNames(names: unknown): void {
  const normalized = normalizeCollapsedProviderNames(names);
  if (sameNames(cached, normalized)) return;
  cached = normalized;
  version += 1;
  window.dispatchEvent(new Event(COLLAPSED_PROVIDERS_CHANGED_EVENT));
}

export async function loadCollapsedProviderNames(): Promise<void> {
  if (typeof window === "undefined") return;
  if (loading) return loading;
  const started = version;
  loading = fetch(`/api/${COLLAPSED_API}`, { cache: "no-store" })
    .then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data?.collapsedProviders)) throw new Error("Missing provider visibility");
      if (version !== started) return;
      const notifyReady = !loaded && sameNames(cached, data.collapsedProviders);
      loaded = true;
      mirrorCollapsedProviderNames(data.collapsedProviders);
      if (notifyReady) window.dispatchEvent(new Event(COLLAPSED_PROVIDERS_CHANGED_EVENT));
    })
    .catch((error) => console.warn("[pi-web] collapsed providers load failed:", String(error)))
    .finally(() => { loading = null; });
  return loading;
}

/** Persist an explicit row action without replaying the browser's whole list. */
export async function setCollapsedProviderHidden(provider: string, hidden: boolean): Promise<void> {
  const response = await fetch(`/api/${COLLAPSED_API}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, hidden }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  if (data?.success !== true || !Array.isArray(data.collapsedProviders)) throw new Error("Missing provider visibility confirmation");
  loaded = true;
  version += 1;
  mirrorCollapsedProviderNames(data.collapsedProviders);
  if (window.parent !== window) {
    window.parent.postMessage({ type: COLLAPSED_PROVIDERS_SYNC_EVENT, providers: readCollapsedProviderNames() }, "*");
  }
}
