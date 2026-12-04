import { NextResponse } from "next/server";
import { invalidateModelsCache } from "@/lib/models-cache";
import {
  ModelsConfigRevisionConflictError,
  expectedModelsConfigRevision,
  modelsConfigEtag,
  readModelsConfig,
  updateModelsConfigAtRevision,
} from "@/lib/models-config-store";
import { normalizeHiddenModelReferences } from "@/lib/model-visibility";

export const dynamic = "force-dynamic";

// 单模型隐藏写入三机同步的 models.json 顶层 `hiddenModels` 字段
// （`provider/modelId` 引用）。它是纯显示偏好，不改 provider、模型配置或
// `enabledModels`；经 Syncthing 与 models.json 一起收敛。

export async function GET() {
  const cfg = readModelsConfig();
  return NextResponse.json(
    { hiddenModels: normalizeHiddenModelReferences(cfg.hiddenModels) },
    { headers: { ETag: modelsConfigEtag(cfg), "Cache-Control": "no-store" } },
  );
}

export async function PUT(req: Request) {
  try {
    const expectedRevision = expectedModelsConfigRevision(req.headers.get("if-match"));
    const body = await req.json() as { hiddenModels?: unknown };
    const scope = new URL(req.url).searchParams.get("view") === "editor" ? "editor" : "full";
    const saved = updateModelsConfigAtRevision(expectedRevision, (cfg) => {
      cfg.hiddenModels = normalizeHiddenModelReferences(body.hiddenModels);
      return cfg.hiddenModels;
    }, undefined, scope);
    invalidateModelsCache();
    return NextResponse.json(
      { success: true, hiddenModels: saved.value },
      { headers: { ETag: `\"${saved.revision}\"`, "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof ModelsConfigRevisionConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
