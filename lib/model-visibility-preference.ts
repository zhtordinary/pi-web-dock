/**
 * Provider/模型折叠偏好（三机同步版）。
 *
 * 2026-08-17 前折叠状态存浏览器 localStorage（每端口/浏览器/设备独立，
 * 换端口或设备就全部展开）。本次改为并入三机同步的 models.json 顶层
 * `collapsedProviders` 字段：本模块保留同步 read/write API（调用点不变），
 * 内部维护一份内存缓存作为镜像，写入时异步 PUT 到服务端持久化，
 * 经 Syncthing 三机收敛；同窗口多组件用 COLLAPSED_PROVIDERS_CHANGED_EVENT
 * 通知刷新，跨 monitor iframe 仍用 postMessage（SYNC/REQUEST）即时同步。
 */

// 兼容遗留引用：浏览器端常量仍保留（已不再读写 localStorage）。
export const COLLAPSED_PROVIDERS_STORAGE_KEY = "pi-web:models-config-collapsed-providers";
export const COLLAPSED_PROVIDERS_CHANGED_EVENT = "pi-web:models-config-collapsed-providers-changed";
export const COLLAPSED_PROVIDERS_SYNC_EVENT = "pi-web:models-config-collapsed-providers-sync";
export const COLLAPSED_PROVIDERS_REQUEST_EVENT = "pi-web:models-config-collapsed-providers-request";

export const COLLAPSED_API = "models-config/collapsed-providers";

export function normalizeCollapsedProviderNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((name): name is string => typeof name === "string" && name.trim().length > 0))];
}

/** Hide providers from picker alternatives, but keep the current selection visible. */
export function filterHiddenProviderNames<T extends string>(
  names: readonly T[],
  hiddenProviders: ReadonlySet<string>,
  selectedProvider?: string,
): T[] {
  return names.filter((name) => !hiddenProviders.has(name) || name === selectedProvider);
}

// 内存缓存：models.json 折叠字段的镜像。模块级单例，跨组件共享。
let cached: string[] = [];
let loaded = false;
let loadingPromise: Promise<string | null> | null = null;
let serverRevision: string | null = null;
let pendingPersist: string[] | null = null;
let pendingPersistGeneration = 0;
let persistPromise: Promise<string | null> | null = null;

function responseRevision(response: Response): string | null {
  const raw = response.headers.get("etag")?.trim() ?? "";
  const revision = raw.startsWith("\"") && raw.endsWith("\"") ? raw.slice(1, -1) : raw;
  return /^[a-f0-9]{64}$/.test(revision) ? revision : null;
}

async function loadCollapsedProviders(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  if (serverRevision) return serverRevision;
  if (loadingPromise) return loadingPromise;
  loadingPromise = fetch(`/api/${COLLAPSED_API}`, { cache: "no-store" })
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const revision = responseRevision(response);
      if (!revision) throw new Error("Missing collapsed providers revision");
      return response.json().then((data) => ({ data, revision }));
    })
    .then(({ data, revision }) => {
      serverRevision = revision;
      if (!pendingPersist) cached = normalizeCollapsedProviderNames(data?.collapsedProviders);
      loaded = true;
      window.dispatchEvent(new Event(COLLAPSED_PROVIDERS_CHANGED_EVENT));
      return revision;
    })
    .catch((error) => {
      console.warn("[pi-web] collapsed providers load failed:", String(error));
      return null;
    })
    .finally(() => {
      loadingPromise = null;
    });
  return loadingPromise;
}

async function persistPending(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  if (!serverRevision && !(await loadCollapsedProviders())) return null;
  while (pendingPersist && serverRevision) {
    const names = pendingPersist;
    pendingPersist = null;
    try {
      const res = await fetch(`/api/${COLLAPSED_API}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "If-Match": `\"${serverRevision}\"`,
        },
        body: JSON.stringify({ collapsedProviders: names }),
      });
      if (res.status === 409) {
        serverRevision = null;
        pendingPersist = null;
        loaded = false;
        await loadCollapsedProviders();
        console.warn("[pi-web] collapsed providers changed elsewhere; reload required");
        return null;
      }
      if (!res.ok) {
        pendingPersist = names;
        console.warn("[pi-web] failed to persist collapsed providers:", res.status);
        return null;
      }
      const revision = responseRevision(res);
      if (!revision) {
        pendingPersist = names;
        console.warn("[pi-web] collapsed providers response revision is unavailable");
        return null;
      }
      serverRevision = revision;
    } catch (error) {
      pendingPersist = names;
      console.warn("[pi-web] collapsed providers persist failed:", String(error));
      return null;
    }
  }
  return serverRevision;
}

function persistCollapsedProviders(): Promise<string | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  if (!persistPromise) {
    const generation = pendingPersistGeneration;
    persistPromise = persistPending().finally(() => {
      persistPromise = null;
      if (pendingPersist && pendingPersistGeneration !== generation) void persistCollapsedProviders();
    });
  }
  return persistPromise;
}

/** Load the server snapshot before accepting iframe state or writing a revision-bound update. */
export function loadCollapsedProviderNames(): Promise<string | null> {
  return loadCollapsedProviders();
}

export function readCollapsedProviderNames(): string[] {
  return cached;
}

/** Update the local mirror and wait for its revision-bound write to finish. */
export function writeCollapsedProviderNames(names: readonly string[]): Promise<string | null> {
  const normalized = normalizeCollapsedProviderNames(names);
  cached = normalized;
  loaded = true;
  pendingPersist = normalized;
  pendingPersistGeneration += 1;
  window.dispatchEvent(new Event(COLLAPSED_PROVIDERS_CHANGED_EVENT));
  return persistCollapsedProviders();
}

/** Keep the shared preference writer aligned after another models.json write succeeds. */
export function setCollapsedProvidersRevision(revision: string): void {
  if (/^[a-f0-9]{64}$/.test(revision)) serverRevision = revision;
}

/** Whether a server revision is available for safe cross-frame synchronization. */
export function isCollapsedProvidersReady(): boolean {
  return serverRevision !== null;
}

export function isCollapsedProvidersLoaded(): boolean {
  return loaded;
}
