import { stat } from "fs/promises";
import { resolve } from "path";
import { getAgentDir, type ModelRuntime, type SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  clearEnabledModels,
  pruneStaleEnabledModels,
  setModelsEnabled,
  type ProviderRename,
} from "@/lib/enabled-models";
import {
  buildEnabledModelsInput,
  buildEnabledModelsView,
  EnabledModelsConflictError,
  customProviderIds,
  loadEnabledModelsSettings,
  modelRef,
  readEnabledModelsSettings,
  resyncEnabledModels,
  writeEnabledModels,
  type EnabledModelsView,
} from "@/lib/enabled-models-runtime";
import { getModelRuntimeWithExtensions } from "@/lib/model-runtime";
import { isAntigravityProvider } from "@/lib/antigravity-model-catalog";
import { hasModelsListEndpoint } from "@/lib/model-discovery";
import { invalidateModelsCache } from "@/lib/models-cache";
import { getModelThinkingDefaults, readModelsConfig } from "@/lib/models-config-store";

export const dynamic = "force-dynamic";

interface RequestContext {
  modelRuntime: ModelRuntime;
  models: readonly Model<Api>[];
  settingsManager: SettingsManager;
  /** Where the two settings files live, for the banner to name one. */
  paths: { cwd: string; agentDir: string };
}

async function loadContext(cwd: string): Promise<RequestContext> {
  const modelRuntime = await getModelRuntimeWithExtensions();
  const agentDir = getAgentDir();
  const paths = { cwd, agentDir };
  return {
    modelRuntime,
    models: await modelRuntime.getAvailable(),
    settingsManager: await loadEnabledModelsSettings(paths),
    paths,
  };
}

async function buildView(context: RequestContext): Promise<EnabledModelsView> {
  const { patterns, scope, path } = readEnabledModelsSettings(context.settingsManager, context.paths);
  const input = await buildEnabledModelsInput(patterns, context.models);
  const providerNames = new Map(
    context.modelRuntime.getProviders().map((provider) => [provider.id, provider.name]),
  );
  const modelError = context.modelRuntime.getError();
  const view = buildEnabledModelsView({
    input,
    models: context.models,
    providerNames,
    customProviders: customProviderIds(context.modelRuntime),
    scope,
    settingsPath: path,
    thinkingLevelDefaults: getModelThinkingDefaults(readModelsConfig()),
    ...(modelError ? { modelError } : {}),
  });
  for (const entry of view.providers) {
    const provider = context.modelRuntime.getProvider(entry.id);
    entry.modelImportSupported = Boolean(provider?.auth.apiKey)
      && hasModelsListEndpoint(context.modelRuntime.getModels(entry.id));
    entry.catalogRefreshSupported = typeof provider?.refreshModels === "function"
      || isAntigravityProvider(entry.id, context.modelRuntime.getModels(entry.id));
  }
  return view;
}

/**
 * Resolve the cwd whose project settings decide whether the global value is
 * shadowed. It is only read, never written, but it still points at a settings
 * file, so it goes through the same allow-list as `/api/files`.
 */
async function resolveCwd(raw: string | null): Promise<{ cwd: string } | { error: Response }> {
  if (!raw) return { cwd: process.cwd() };
  const cwd = resolve(raw);
  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    return { error: Response.json({ error: `Directory does not exist: ${cwd}` }, { status: 400 }) };
  }
  if (!cwdStat.isDirectory()) {
    return { error: Response.json({ error: `Not a directory: ${cwd}` }, { status: 400 }) };
  }
  return { cwd };
}

export async function GET(req: Request) {
  const resolved = await resolveCwd(new URL(req.url).searchParams.get("cwd"));
  if ("error" in resolved) return resolved.error;

  try {
    return Response.json(await buildView(await loadContext(resolved.cwd)));
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500 });
  }
}

interface EnabledModelsRequest {
  cwd?: unknown;
  op?: unknown;
  provider?: unknown;
  refs?: unknown;
  renames?: unknown;
  modelRenames?: unknown;
  fullyEnabled?: unknown;
  enabled?: unknown;
}

function renamePairs(value: unknown): ProviderRename[] | null {
  if (!Array.isArray(value)) return null;
  const renames: ProviderRename[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return null;
    const { from, to } = entry as Record<string, unknown>;
    if (typeof from !== "string" || typeof to !== "string" || !from || !to) return null;
    renames.push({ from, to });
  }
  return renames;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) return null;
  return value as string[];
}

export async function PUT(req: Request) {
  let body: EnabledModelsRequest;
  try {
    body = await req.json() as EnabledModelsRequest;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const op = body.op;
  if (op !== "models" && op !== "provider" && op !== "clear" && op !== "prune" && op !== "resync") {
    return Response.json({ error: "Invalid op" }, { status: 400 });
  }
  if (op === "models" || op === "provider") {
    if (typeof body.enabled !== "boolean") {
      return Response.json({ error: "enabled must be a boolean" }, { status: 400 });
    }
  }
  if (body.cwd !== undefined && typeof body.cwd !== "string") {
    return Response.json({ error: "Invalid cwd" }, { status: 400 });
  }

  const resolved = await resolveCwd(typeof body.cwd === "string" ? body.cwd : null);
  if ("error" in resolved) return resolved.error;

  try {
    const context = await loadContext(resolved.cwd);
    const { patterns, scope } = readEnabledModelsSettings(context.settingsManager, context.paths);
    if (scope === "project") {
      return Response.json(
        { error: "Project settings override enabledModels", reason: "project-scope" },
        { status: 409 },
      );
    }

    const input = await buildEnabledModelsInput(patterns, context.models);
    let edit;
    if (op === "clear") {
      edit = clearEnabledModels(input);
    } else if (op === "prune") {
      edit = pruneStaleEnabledModels(input);
    } else if (op === "resync") {
      const renames = renamePairs(body.renames);
      const modelRenames = renamePairs(body.modelRenames ?? []);
      const fullyEnabled = stringArray(body.fullyEnabled ?? []);
      if (!renames || !modelRenames || !fullyEnabled) {
        return Response.json({ error: "Invalid resync payload" }, { status: 400 });
      }
      edit = await resyncEnabledModels(input, context.models, { renames, modelRenames, fullyEnabled });
    } else {
      let refs: string[];
      if (op === "provider") {
        if (typeof body.provider !== "string" || !body.provider) {
          return Response.json({ error: "provider is required" }, { status: 400 });
        }
        // Resolved server-side so a provider switched on stays on for models
        // the browser has not seen yet.
        refs = context.models
          .filter((model) => model.provider === body.provider)
          .map(modelRef);
      } else {
        const requested = stringArray(body.refs);
        if (!requested) return Response.json({ error: "refs must be an array of strings" }, { status: 400 });
        refs = requested;
      }
      edit = setModelsEnabled(input, refs, body.enabled === true);
    }

    if (!edit.ok) {
      const error = edit.reason === "unverified-models"
        ? "Unmatched models may be temporarily unavailable; inspect the configuration before removing them"
        : edit.reason === "unrestricted-scope"
          ? "All models are enabled because enabledModels is not set; use model visibility controls instead of creating a partial scope"
          : edit.reason === "unsafe-scope"
            ? "The model scope may include unavailable models; the requested change was not saved"
            : "At least one model must stay enabled";
      return Response.json({ error, reason: edit.reason }, { status: 409 });
    }
    if (edit.changed) {
      await writeEnabledModels(context.settingsManager, edit.patterns, context.paths);
      invalidateModelsCache();
      context.settingsManager = await loadEnabledModelsSettings(context.paths);
    }

    return Response.json(await buildView(context));
  } catch (error) {
    if (error instanceof EnabledModelsConflictError) {
      return Response.json({ error: error.message, reason: "revision-conflict" }, { status: 409 });
    }
    return Response.json({ error: String(error) }, { status: 500 });
  }
}
