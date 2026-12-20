import { getGlobalSettingsPath, updateGlobalSettings } from "@/lib/global-settings-file";
import { NextResponse } from "next/server";
import { refreshRpcSessionModels, MODEL_RUNTIME_REFRESH_TIMEOUT_MS } from "@/lib/rpc-manager";
import { checkModelDefaultOverrides, ContextWindowError, ModelDefaultOverrideError, normalizeContextWindowOverrides } from "@/lib/model-context";
import { ProviderEntryError, checkProviderEntries } from "@/lib/model-provider-check";
import { ModelImageLimitError, checkModelImageLimits } from "@/lib/model-image-limits";
import { SamplingParamsError, checkSamplingParams } from "@/lib/model-sampling-params";
import {
  ModelsConfigReadError,
  ModelsConfigRevisionConflictError,
  detectProviderRenames,
  expectedModelsConfigRevision,
  modelsConfigEditorDocument,
  modelsConfigEtag,
  readModelsConfig,
  replaceModelsConfig,
  updateModelsConfigAtRevision,
} from "@/lib/models-config-store";

export const dynamic = "force-dynamic";

async function migrateDefaultProvider(
  renames: ReturnType<typeof detectProviderRenames>,
): Promise<boolean> {
  if (renames.length === 0) return false;

  return updateGlobalSettings(getGlobalSettingsPath(), (settings) => {
    const rename = renames.find((item) => item.oldName === settings.defaultProvider);
    if (!rename) return false;
    settings.defaultProvider = rename.newName;
    return true;
  });
}

function isEditorRequest(req?: Request): boolean {
  return Boolean(req && new URL(req.url).searchParams.get("view") === "editor");
}

export async function GET(req: Request) {
  try {
    const current = readModelsConfig();
    const data = isEditorRequest(req) ? modelsConfigEditorDocument(current) : current;
    return NextResponse.json(data, { headers: { ETag: modelsConfigEtag(data), "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof ModelsConfigReadError) {
      return NextResponse.json({ error: error.message }, { status: 422 });
    }
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  try {
    const expectedRevision = expectedModelsConfigRevision(req.headers.get("if-match"));
    const rawBody = await req.json() as Record<string, unknown>;
    const body = normalizeContextWindowOverrides(rawBody);
    checkModelDefaultOverrides(body);
    // Refuse an entry pi itself would drop on load: saving it would leave a
    // provider that never appears, with no hint which entry caused it.
    checkProviderEntries(body);
    checkModelImageLimits(body);
    checkSamplingParams(body);
    const editor = isEditorRequest(req);
    const saved = updateModelsConfigAtRevision(expectedRevision, (current) => {
      const providerRenames = detectProviderRenames(current, body);
      if (!editor) {
        replaceModelsConfig(current, body);
      } else {
        const next = modelsConfigEditorDocument(body);
        if (Object.hasOwn(current, "collapsedProviders")) {
          const hidden = current.collapsedProviders;
          next.collapsedProviders = Array.isArray(hidden) ? hidden.map((name) =>
            providerRenames.find((rename) => rename.oldName === name)?.newName ?? name,
          ) : hidden;
        }
        replaceModelsConfig(current, next);
      }
      return providerRenames;
    }, undefined, editor ? "editor" : "full");
    const defaultProviderMigrated = await migrateDefaultProvider(saved.value);
    const runtimeRefresh = await refreshRpcSessionModels({ timeoutMs: MODEL_RUNTIME_REFRESH_TIMEOUT_MS });
    return NextResponse.json(
      { success: true, providerRenames: saved.value, defaultProviderMigrated, runtimeRefresh },
      { headers: { ETag: `\"${saved.revision}\"`, "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof ContextWindowError || error instanceof ModelDefaultOverrideError || error instanceof ProviderEntryError || error instanceof ModelImageLimitError || error instanceof SamplingParamsError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof ModelsConfigReadError || error instanceof ModelsConfigRevisionConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
