import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSessionServices,
  getAgentDir,
  SettingsManager,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { installCpaTransport } from "./cpa-responses-transport";
import { serializeByKey } from "./key-serializer";
import { createReaderChildExtensions } from "./reader-child-extensions";
import { getProjectTrustStatus } from "./project-trust";

/** The common SDK boundary for Reader sessions and child runtimes. */
export async function createReaderAgentSessionServices(options: Parameters<typeof createAgentSessionServices>[0]) {
  const resourceLoaderOptions = options.resourceLoaderOptions ?? {};
  const services = await createAgentSessionServices({
    ...options,
    resourceLoaderOptions: resourceLoaderOptions.noExtensions === true ? resourceLoaderOptions : {
      ...resourceLoaderOptions,
      extensionFactories: [
        ...(resourceLoaderOptions.extensionFactories ?? []),
        createReaderChildExtensions(options.agentDir ?? getAgentDir()),
      ],
    },
  });
  installCpaTransport(services.modelRuntime);
  return services;
}

const temporaryRuntimeCleanups = new WeakMap<ModelRuntime, () => void>();

/**
 * ModelRuntime that also includes providers registered by extensions (an
 * extension that calls `registerProvider` / `createProvider` during resource
 * loading). A bare `ModelRuntime.create()` only knows built-in providers plus
 * models.json, so extension-registered providers were invisible to the
 * provider-listing and auth routes.
 *
 * The agent dir acts as cwd so project-local extensions stay out; global
 * package extensions always load. Temporary callers get a fresh runtime and
 * must dispose it when finished. Read-only routes should use
 * `getModelRuntimeWithExtensions()` instead.
 */
export async function createModelRuntimeWithExtensions(): Promise<ModelRuntime> {
  const agentDir = getAgentDir();
  const services = await createReaderAgentSessionServices({ cwd: agentDir, agentDir });
  const extensionRuntime = services.resourceLoader.getExtensions().runtime;
  temporaryRuntimeCleanups.set(services.modelRuntime, () => extensionRuntime.invalidate());
  return services.modelRuntime;
}

const PROJECT_SETTINGS_MAX_BYTES = 1024 * 1024;

function hasProjectExtensionResources(cwd: string): boolean {
  try {
    const extensionDir = join(cwd, ".pi", "extensions");
    if (statSync(extensionDir).isDirectory() && readdirSync(extensionDir).some((name) => !name.startsWith("."))) return true;
  } catch {
    // A missing or unreadable project extension directory is not a reason to
    // construct a cwd-specific runtime.
  }
  try {
    const settingsPath = join(cwd, ".pi", "settings.json");
    const stat = statSync(settingsPath);
    if (!stat.isFile() || stat.size > PROJECT_SETTINGS_MAX_BYTES) return false;
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      extensions?: unknown;
      packages?: unknown;
    };
    if (Array.isArray(settings.extensions) && settings.extensions.some((entry) => typeof entry === "string" && entry.trim() && !entry.startsWith("-"))) return true;
    return Array.isArray(settings.packages) && settings.packages.some((entry) => (
      (typeof entry === "string" && entry.trim() && !entry.startsWith("-"))
      || (entry && typeof entry === "object" && typeof (entry as { source?: unknown }).source === "string")
    ));
  } catch {
    return false;
  }
}

export interface CwdModelRuntimeLease {
  modelRuntime: ModelRuntime;
  settingsManager: SettingsManager;
  /** True only when a trusted project extension resource was loaded. */
  projectExtensionsLoaded: boolean;
  release(): void;
}

/**
 * Select the least-privileged model runtime for a read-only cwd request.
 * Untrusted projects never become the cwd of a resource loader. A trusted
 * project only gets a temporary cwd runtime when it actually contains a
 * project extension resource; otherwise the agent-dir shared runtime is reused.
 */
export async function getModelRuntimeForCwd(
  cwd: string,
  agentDir = getAgentDir(),
  resourceLoaderReloadOptions?: { resolveProjectTrust: () => Promise<boolean> },
): Promise<CwdModelRuntimeLease> {
  const projectTrust = getProjectTrustStatus(cwd, agentDir);
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: projectTrust.trusted });
  const projectExtensionsLoaded = projectTrust.trusted && hasProjectExtensionResources(cwd);
  if (!projectExtensionsLoaded) {
    const modelRuntime = await getModelRuntimeWithExtensions();
    return { modelRuntime, settingsManager, projectExtensionsLoaded: false, release: () => {} };
  }

  const services = await createReaderAgentSessionServices({
    cwd,
    agentDir,
    settingsManager,
    ...(resourceLoaderReloadOptions ? { resourceLoaderReloadOptions } : {}),
  });
  const extensionRuntime = services.resourceLoader.getExtensions().runtime;
  temporaryRuntimeCleanups.set(services.modelRuntime, () => extensionRuntime.invalidate());
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    disposeModelRuntime(services.modelRuntime);
  };
  try {
    await services.modelRuntime.refresh({ allowNetwork: false });
  } catch (error) {
    release();
    throw error;
  }
  return {
    modelRuntime: services.modelRuntime,
    settingsManager: services.settingsManager,
    projectExtensionsLoaded: true,
    release,
  };
}

/** Alias used by callers that describe this as creating a scoped runtime. */
export const createModelRuntimeForCwd = getModelRuntimeForCwd;

export async function withModelRuntimeForCwd<T>(
  cwd: string,
  action: (lease: CwdModelRuntimeLease) => Promise<T> | T,
  agentDir = getAgentDir(),
  resourceLoaderReloadOptions?: { resolveProjectTrust: () => Promise<boolean> },
): Promise<T> {
  const lease = await getModelRuntimeForCwd(cwd, agentDir, resourceLoaderReloadOptions);
  try {
    return await action(lease);
  } finally {
    lease.release();
  }
}

interface SharedModelRuntime {
  agentDir: string;
  runtime: Promise<ModelRuntime>;
  /** Each entry has its own refresh queue so a stuck extension does not block a newer entry. */
  queueKey: string;
  /** Infinity while the runtime is being built; the TTL starts after a successful build. */
  expiresAt: number;
}

declare global {
  var __piWebSharedModelRuntime: SharedModelRuntime | undefined;
}

// Extension imports are synchronous and can block the event loop. Keep the
// expensive build rare while refreshing auth/models files on every read.
const SHARED_MODEL_RUNTIME_TTL_MS = 60 * 60_000;
const SHARED_MODEL_RUNTIME_REFRESH_KEY: symbol = Symbol.for("pi-web:shared-model-runtime-refresh");

/**
 * Reuse one extension-loaded runtime for read-only routes. `refresh()` is
 * deliberately still run for every caller: it rereads auth.json, models.json
 * and models-store.json without contacting provider networks, so credentials
 * remain current while extension factories are not imported for every request.
 */
export async function getModelRuntimeWithExtensions(): Promise<ModelRuntime> {
  const agentDir = getAgentDir();
  let entry = globalThis.__piWebSharedModelRuntime;
  if (!entry || entry.agentDir !== agentDir || entry.expiresAt <= Date.now()) {
    entry = buildSharedModelRuntime(agentDir);
    globalThis.__piWebSharedModelRuntime = entry;
  }

  // A build is shared by concurrent settings requests. Refreshes are serialized
  // because the SDK keeps one availability snapshot per runtime.
  const shared = await entry.runtime;
  return serializeByKey(SHARED_MODEL_RUNTIME_REFRESH_KEY, entry.queueKey, async () => {
    await shared.refresh({ allowNetwork: false });
    return shared;
  });
}

function buildSharedModelRuntime(agentDir: string): SharedModelRuntime {
  const entry: SharedModelRuntime = {
    agentDir,
    runtime: createModelRuntimeWithExtensions(),
    queueKey: `${agentDir}\0${randomUUID()}`,
    expiresAt: Number.POSITIVE_INFINITY,
  };
  entry.runtime.then(
    () => {
      entry.expiresAt = Date.now() + SHARED_MODEL_RUNTIME_TTL_MS;
    },
    () => {
      // Do not retain a failed build; the next request gets a clean attempt.
      if (globalThis.__piWebSharedModelRuntime === entry) globalThis.__piWebSharedModelRuntime = undefined;
    },
  );
  return entry;
}

/** Rebuild the shared read-only runtime after extensions or packages change. */
export function invalidateModelRuntimeWithExtensions(): void {
  globalThis.__piWebSharedModelRuntime = undefined;
}

/**
 * The options Pi's TUI passes to ModelRuntime.login(). OAuth providers such as
 * openai require the installation UUID from the shared global settings file.
 */
export function createLoginOptions(agentDir = getAgentDir()) {
  const settingsManager = SettingsManager.create(agentDir, agentDir);
  return {
    options: { getDeviceId: () => settingsManager.getOrCreateDeviceId() },
    flush: () => settingsManager.flush(),
  };
}

/** Invalidate the temporary extension runtime and release its tracked subscriptions. */
export function disposeModelRuntime(runtime: ModelRuntime): void {
  const cleanup = temporaryRuntimeCleanups.get(runtime);
  if (!cleanup) return;
  temporaryRuntimeCleanups.delete(runtime);
  try {
    cleanup();
  } catch {
    console.warn("[model-runtime] temporary extension runtime invalidation failed");
  }
}
