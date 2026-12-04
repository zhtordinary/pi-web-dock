import { invalidateModelsCache } from "@/lib/models-cache";
import { removeProviderEnabledModels } from "@/lib/enabled-models-runtime";
import { removeStoredCredentialIfType } from "@/lib/provider-credential-store";
import { getModelRuntimeWithExtensions } from "@/lib/model-runtime";

export const dynamic = "force-dynamic";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider } = await params;
  const modelRuntime = await getModelRuntimeWithExtensions();
  if (!modelRuntime.getProvider(provider)?.auth.oauth) {
    return Response.json({ error: `Unknown provider: ${provider}` }, { status: 400 });
  }
  const removal = await removeStoredCredentialIfType(provider, "oauth");
  if (removal.status === "type_mismatch") {
    return Response.json({ error: `${provider} is authenticated with an API key, not OAuth` }, { status: 409 });
  }
  let enabledModelsRemoved = false;
  let warning: string | undefined;
  try { enabledModelsRemoved = await removeProviderEnabledModels(provider); }
  catch {
    warning = "Credential disconnected, but enabled model settings could not be updated. Inspect settings before retrying.";
  }
  invalidateModelsCache();
  return Response.json({ ok: true, enabledModelsRemoved, ...(warning ? { warning } : {}) });
}
