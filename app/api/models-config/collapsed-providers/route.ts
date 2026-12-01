import { NextResponse } from "next/server";
import {
  ModelsConfigRevisionConflictError,
  expectedModelsConfigRevision,
  modelsConfigEtag,
  readModelsConfig,
  updateModelsConfigAtRevision,
} from "@/lib/models-config-store";
import { normalizeCollapsedProviderNames } from "@/lib/model-visibility-preference";

export const dynamic = "force-dynamic";

// 折叠状态并入三机同步的 models.json 顶层 `collapsedProviders` 字段。
// 本路由读写该字段；`/api/remote/[...path]` 通用代理可透传到目标设备，
// 但折叠是全局模型偏好，经三机 Syncthing 收敛即可，本机读写即全局一致。

export async function GET() {
  const cfg = readModelsConfig();
  return NextResponse.json(
    { collapsedProviders: normalizeCollapsedProviderNames(cfg.collapsedProviders) },
    { headers: { ETag: modelsConfigEtag(cfg), "Cache-Control": "no-store" } },
  );
}

export async function PUT(req: Request) {
  try {
    const expectedRevision = expectedModelsConfigRevision(req.headers.get("if-match"));
    const body = await req.json() as { collapsedProviders?: unknown };
    const saved = updateModelsConfigAtRevision(expectedRevision, (cfg) => {
      cfg.collapsedProviders = normalizeCollapsedProviderNames(body.collapsedProviders);
      return cfg.collapsedProviders;
    });
    return NextResponse.json(
      { success: true, collapsedProviders: saved.value },
      { headers: { ETag: `\"${saved.revision}\"`, "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof ModelsConfigRevisionConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
