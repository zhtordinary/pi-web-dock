import { createModelRuntimeWithExtensions, disposeModelRuntime } from "@/lib/model-runtime";
import { discoverPluginModelSettings, readPluginModelSettings, writePluginModelSettings, type PluginModelSelection } from "@/lib/plugin-model-settings";
import { ResourceSettingsError } from "@/lib/resource-config-file";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { SKILL_TRIGGER_ANALYSIS_PLUGIN_ID } from "@/lib/api-types";
import { allowsResponseSpeed, modelResponseSpeedCapabilities, parseFastModeSelection } from "@/lib/fast-mode";
import {
  parseSkillTriggerAnalysisModel,
  parseSkillTriggerAnalysisThinking,
  readSkillTriggerAnalysisModelSetting,
  writeSkillTriggerAnalysisModelSetting,
} from "@/lib/skill-trigger-analysis";

export const dynamic = "force-dynamic";

function errorResponse(error: unknown): Response {
  const status = error instanceof ResourceSettingsError ? error.status : 500;
  return Response.json({
    error: error instanceof Error ? error.message : String(error),
    ...(error instanceof ResourceSettingsError ? { code: error.code } : {}),
  }, { status });
}

function skillAnalysisRow(setting: Awaited<ReturnType<typeof readSkillTriggerAnalysisModelSetting>>) {
  return {
    id: SKILL_TRIGGER_ANALYSIS_PLUGIN_ID,
    label: "Skill trigger analysis",
    revision: setting.revision,
    model: setting.model,
    thinking: setting.thinking,
    fastMode: setting.fastMode ?? "default",
    thinkingOptions: ["auto"],
    thinkingAutoBehavior: "model" as const,
  };
}

export async function GET() {
  try {
    const agentDir = getAgentDir();
    const setting = await readSkillTriggerAnalysisModelSetting(agentDir);
    const rows = [skillAnalysisRow(setting), ...discoverPluginModelSettings(agentDir).map((descriptor) => {
      try { return readPluginModelSettings(descriptor, agentDir); }
      catch (error) { return { id: descriptor.id, label: descriptor.label, error: error instanceof Error ? error.message : String(error) }; }
    })];
    return Response.json({ rows }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  try {
    const body: unknown = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ResourceSettingsError("invalid_request", "Invalid settings request");
    const input = body as Record<string, unknown>;
    const requestedSpeed = parseFastModeSelection(input.fastMode);
    if (input.fastMode !== undefined && !requestedSpeed) throw new ResourceSettingsError("invalid_speed", "Invalid response speed");
    if (typeof input.id !== "string" || typeof input.revision !== "string"
      || Object.keys(input).some((key) => !["id", "revision", "model", "thinking", "fastMode"].includes(key))
      || (input.model === undefined && input.thinking === undefined && input.fastMode === undefined)
      || (input.thinking !== undefined && typeof input.thinking !== "string")) {
      throw new ResourceSettingsError("invalid_request", "Invalid settings request");
    }
    const agentDir = getAgentDir();
    if (input.id === SKILL_TRIGGER_ANALYSIS_PLUGIN_ID) {
      const previous = await readSkillTriggerAnalysisModelSetting(agentDir);
      const selected = input.model === undefined ? previous.model : parseSkillTriggerAnalysisModel(input.model);
      const thinking = input.thinking === undefined ? previous.thinking : parseSkillTriggerAnalysisThinking(input.thinking);
      const fastMode = requestedSpeed ?? previous.fastMode ?? "default";
      if (!selected && !allowsResponseSpeed(fastMode, undefined)) throw new ResourceSettingsError("invalid_speed", "Choose a compatible model before setting response speed");
      if (selected) {
        const runtime = await createModelRuntimeWithExtensions();
        try {
          const model = (await runtime.getAvailable()).find((item) => item.api !== "pi-virtual"
            && item.provider === selected.provider && item.id === selected.modelId);
          if (!model) throw new ResourceSettingsError("model_unavailable", `Model not available: ${selected.provider}/${selected.modelId}`);
          if (!allowsResponseSpeed(fastMode, modelResponseSpeedCapabilities(model))) throw new ResourceSettingsError("invalid_speed", "Response speed is not supported by the selected model");
          if (thinking !== "auto" && !getSupportedThinkingLevels(model).some((level) => level === thinking)) {
            throw new ResourceSettingsError("invalid_thinking", "Thinking level is not supported by the selected model");
          }
        } finally { disposeModelRuntime(runtime); }
      }
      const setting = await writeSkillTriggerAnalysisModelSetting(agentDir, input.revision, selected, thinking, fastMode);
      return Response.json({ row: skillAnalysisRow(setting) }, { headers: { "Cache-Control": "no-store" } });
    }
    const descriptor = discoverPluginModelSettings(agentDir).find((item) => item.id === input.id);
    if (!descriptor) throw new ResourceSettingsError("plugin_not_found", "Plugin model settings are unavailable", 404);
    const previous = readPluginModelSettings(descriptor, agentDir);
    const selected = input.model === undefined ? previous.model : input.model;
    if (requestedSpeed && !descriptor.speed) throw new ResourceSettingsError("invalid_speed", "This plugin does not declare response speed support");
    const fastMode = requestedSpeed ?? (previous.fastMode === "mixed" ? undefined : previous.fastMode);
    if (!selected && !allowsResponseSpeed(fastMode, undefined)) throw new ResourceSettingsError("invalid_speed", "Choose a compatible model before setting response speed");
    if (selected !== null && selected !== "mixed") {
      if (!selected || typeof selected !== "object" || Array.isArray(selected)
        || typeof (selected as { provider?: unknown }).provider !== "string"
        || typeof (selected as { modelId?: unknown }).modelId !== "string") {
        throw new ResourceSettingsError("invalid_model", "Model requires provider and model ID");
      }
      const { provider, modelId } = selected as PluginModelSelection & { provider: string; modelId: string };
      const runtime = await createModelRuntimeWithExtensions();
      try {
        const model = (await runtime.getAvailable()).find((item) => item.api !== "pi-virtual" && item.provider === provider && item.id === modelId);
        if (!model) throw new ResourceSettingsError("model_unavailable", `Model not available: ${provider}/${modelId}`);
        if (!allowsResponseSpeed(fastMode, modelResponseSpeedCapabilities(model))) throw new ResourceSettingsError("invalid_speed", "Response speed is not supported by the selected model");
        const thinking = input.thinking === undefined ? previous.thinking : input.thinking;
        if (typeof thinking === "string" && !["mixed", "auto", "session-default"].includes(thinking)
          && !getSupportedThinkingLevels(model).some((level) => level === thinking)) {
          throw new ResourceSettingsError("invalid_thinking", "Thinking level is not supported by the selected model");
        }
      } finally { disposeModelRuntime(runtime); }
    } else if (selected === "mixed") {
      throw new ResourceSettingsError("invalid_model", "Choose one model before saving");
    }
    const row = writePluginModelSettings(descriptor, agentDir, input.revision, {
      ...(input.model !== undefined ? { model: input.model as PluginModelSelection } : {}),
      ...(input.thinking !== undefined ? { thinking: input.thinking as string } : {}),
      ...(requestedSpeed ? { fastMode: requestedSpeed } : {}),
    });
    return Response.json({ row }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof SyntaxError) return Response.json({ error: "Invalid JSON request" }, { status: 400 });
    return errorResponse(error);
  }
}
