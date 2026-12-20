import { NextResponse } from "next/server";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { queryCodexSpeedCapabilities } from "@/lib/codex-speed-capabilities";
import { getModelRuntimeWithExtensions } from "@/lib/model-runtime";
import { getLiveRpcSession } from "@/lib/rpc-manager";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!isApiRequestAllowed(request)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(request)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  let body: { modelId?: unknown; sessionId?: unknown };
  try { body = await request.json() as typeof body; }
  catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }
  if (!body || typeof body.modelId !== "string" || !body.modelId.trim() || body.modelId.length > 256
    || (body.sessionId !== undefined && (typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 256))) {
    return NextResponse.json({ error: "Invalid model speed request" }, { status: 400 });
  }
  const modelId = body.modelId;
  const session = typeof body.sessionId === "string" ? getLiveRpcSession(body.sessionId) : undefined;
  if (body.sessionId && (!session?.isAlive() || session.isShuttingDown()
    || session.inner.model?.provider !== "openai-codex" || session.inner.model.id !== modelId)) {
    return NextResponse.json({ error: "Session model unavailable" }, { status: 409 });
  }
  try {
    // SAFETY: every live Reader session owns the SDK ModelRuntime used for its requests.
    const runtime = session ? session.inner.modelRuntime as unknown as ModelRuntime : await getModelRuntimeWithExtensions();
    const model = session ? session.inner.model : runtime.getModel("openai-codex", modelId);
    if (!model) throw new Error("Model unavailable");
    const capabilities = await queryCodexSpeedCapabilities(runtime, model as NonNullable<ReturnType<ModelRuntime["getModel"]>>);
    if (session && (!session.isAlive() || session.isShuttingDown() || session.inner.model?.provider !== "openai-codex" || session.inner.model.id !== modelId)) {
      return NextResponse.json({ error: "Session model changed" }, { status: 409 });
    }
    return NextResponse.json({ provider: "openai-codex", modelId, ...capabilities }, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Model speed availability could not be confirmed" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
