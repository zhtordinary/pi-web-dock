import { createHash } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getGlobalSettingsPath, readGlobalSettings, updateGlobalSettings } from "./global-settings-file";
import { ResourceSettingsError } from "./resource-config-file";
import { readResponseSpeedSetting, type FastModeSelection } from "./fast-mode";
import { THINKING_LEVEL_ORDER, type SupportedThinkingLevel } from "./thinking-level";
import { DEFAULT_MODEL_MAX_RETRIES, parseModelMaxRetries } from "./model-retry";

export const QUESTION_ANALYSIS_MODEL_SETTING = "piWebQuestionAnalysisModel";
export const QUESTION_ANALYSIS_THINKING_SETTING = "piWebQuestionAnalysisThinking";
export const QUESTION_ANALYSIS_SPEED_SETTING = "piWebQuestionAnalysisResponseSpeed";
export const QUESTION_ANALYSIS_RETRY_SETTING = "piWebQuestionAnalysisMaxRetries";

export type QuestionAnalysisModelSelection = { provider: string; modelId: string };
export type QuestionAnalysisThinking = SupportedThinkingLevel;

export interface QuestionAnalysisModelSetting {
  model: QuestionAnalysisModelSelection | null;
  thinking: QuestionAnalysisThinking;
  fastMode: FastModeSelection;
  maxRetries: number;
  revision: string;
}

function validModelPart(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 300 && !/[\0\r\n]/.test(value);
}

export function parseQuestionAnalysisModel(value: unknown): QuestionAnalysisModelSelection | null {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || !validModelPart((value as { provider?: unknown }).provider)
    || !validModelPart((value as { modelId?: unknown }).modelId)) {
    throw new ResourceSettingsError("invalid_configuration", "Invalid question analysis model setting", 409);
  }
  return {
    provider: ((value as { provider: string }).provider).trim(),
    modelId: ((value as { modelId: string }).modelId).trim(),
  };
}

export function parseQuestionAnalysisThinking(value: unknown): QuestionAnalysisThinking {
  if (value === undefined || value === null) return "off";
  if (typeof value !== "string" || !(THINKING_LEVEL_ORDER as readonly string[]).includes(value)) {
    throw new ResourceSettingsError("invalid_thinking", "Invalid question analysis thinking level", 400);
  }
  return value as QuestionAnalysisThinking;
}

function settingsRevision(settings: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify({
    model: settings[QUESTION_ANALYSIS_MODEL_SETTING],
    thinking: settings[QUESTION_ANALYSIS_THINKING_SETTING],
    speed: settings[QUESTION_ANALYSIS_SPEED_SETTING],
    maxRetries: settings[QUESTION_ANALYSIS_RETRY_SETTING],
  })).digest("hex");
}

export async function readQuestionAnalysisModelSetting(
  agentDir = getAgentDir(),
): Promise<QuestionAnalysisModelSetting> {
  return readGlobalSettings(getGlobalSettingsPath(agentDir), (settings) => ({
    model: parseQuestionAnalysisModel(settings[QUESTION_ANALYSIS_MODEL_SETTING]),
    thinking: parseQuestionAnalysisThinking(settings[QUESTION_ANALYSIS_THINKING_SETTING]),
    fastMode: readResponseSpeedSetting(settings[QUESTION_ANALYSIS_SPEED_SETTING]),
    maxRetries: parseModelMaxRetries(settings[QUESTION_ANALYSIS_RETRY_SETTING]),
    revision: settingsRevision(settings),
  }));
}

export async function writeQuestionAnalysisModelSetting(
  agentDir: string,
  expectedRevision: string,
  model: QuestionAnalysisModelSelection | null,
  thinking: QuestionAnalysisThinking = "off",
  fastMode: FastModeSelection = "default",
  maxRetries = DEFAULT_MODEL_MAX_RETRIES,
): Promise<QuestionAnalysisModelSetting> {
  const nextModel = parseQuestionAnalysisModel(model);
  const nextThinking = parseQuestionAnalysisThinking(thinking);
  const nextFastMode = readResponseSpeedSetting(fastMode);
  const nextMaxRetries = parseModelMaxRetries(maxRetries);
  return updateGlobalSettings(getGlobalSettingsPath(agentDir), (settings) => {
    const revision = settingsRevision(settings);
    if (revision !== expectedRevision) {
      throw new ResourceSettingsError("revision_conflict", "Configuration revision changed", 409, revision);
    }
    if (nextModel) settings[QUESTION_ANALYSIS_MODEL_SETTING] = nextModel;
    else delete settings[QUESTION_ANALYSIS_MODEL_SETTING];
    if (nextThinking === "off") delete settings[QUESTION_ANALYSIS_THINKING_SETTING];
    else settings[QUESTION_ANALYSIS_THINKING_SETTING] = nextThinking;
    if (nextFastMode === "default") delete settings[QUESTION_ANALYSIS_SPEED_SETTING];
    else settings[QUESTION_ANALYSIS_SPEED_SETTING] = nextFastMode;
    if (nextMaxRetries === DEFAULT_MODEL_MAX_RETRIES) delete settings[QUESTION_ANALYSIS_RETRY_SETTING];
    else settings[QUESTION_ANALYSIS_RETRY_SETTING] = nextMaxRetries;
    return { model: nextModel, thinking: nextThinking, fastMode: nextFastMode, maxRetries: nextMaxRetries, revision: settingsRevision(settings) };
  });
}
