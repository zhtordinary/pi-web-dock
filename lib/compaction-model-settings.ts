import { getGlobalSettingsPath, readGlobalSettings, updateGlobalSettings } from "./global-settings-file";
import { COMPACTION_MODEL_SETTING, COMPACTION_RETRY_SETTING, COMPACTION_SPEED_SETTING, COMPACTION_THINKING_SETTING, parseCompactionModel, parseCompactionThinking, type CompactionModelSelection } from "./compaction-model";
import { DEFAULT_MODEL_MAX_RETRIES, parseModelMaxRetries } from "./model-retry";
import { readResponseSpeedSetting, type FastModeSelection } from "./fast-mode";
import type { ThinkingSelection } from "./thinking-level";

function projectCompactionSettings(settings: Record<string, unknown>) {
  return {
    model: parseCompactionModel(settings[COMPACTION_MODEL_SETTING]),
    thinkingLevel: parseCompactionThinking(settings[COMPACTION_THINKING_SETTING]),
    fastMode: readResponseSpeedSetting(settings[COMPACTION_SPEED_SETTING]),
    maxRetries: parseModelMaxRetries(settings[COMPACTION_RETRY_SETTING]),
  };
}

export function readCompactionSettings() {
  return readGlobalSettings(getGlobalSettingsPath(), projectCompactionSettings);
}

export function readCompactionModelSetting() {
  return readCompactionSettings().then((settings) => settings.model);
}

export function readCompactionThinkingSetting() {
  return readGlobalSettings(getGlobalSettingsPath(), (settings) => parseCompactionThinking(settings[COMPACTION_THINKING_SETTING]));
}

export class CompactionSettingsConflictError extends Error {}

export function writeCompactionSettings(
  model: CompactionModelSelection | null,
  thinking: ThinkingSelection | null,
  fastMode: FastModeSelection,
  maxRetries: number,
  expected: ReturnType<typeof projectCompactionSettings>,
) {
  return updateGlobalSettings(getGlobalSettingsPath(), (settings) => {
    const current = projectCompactionSettings(settings);
    if (JSON.stringify(current) !== JSON.stringify(expected)) throw new CompactionSettingsConflictError("Compression settings changed; reload and retry");
    if (model) settings[COMPACTION_MODEL_SETTING] = model;
    else delete settings[COMPACTION_MODEL_SETTING];
    if (thinking) settings[COMPACTION_THINKING_SETTING] = thinking;
    else delete settings[COMPACTION_THINKING_SETTING];
    if (fastMode !== "default") settings[COMPACTION_SPEED_SETTING] = fastMode;
    else delete settings[COMPACTION_SPEED_SETTING];
    const normalizedRetries = parseModelMaxRetries(maxRetries);
    if (normalizedRetries !== DEFAULT_MODEL_MAX_RETRIES) settings[COMPACTION_RETRY_SETTING] = normalizedRetries;
    else delete settings[COMPACTION_RETRY_SETTING];
  });
}

export function writeCompactionThinkingSetting(thinking: ThinkingSelection | null) {
  return updateGlobalSettings(getGlobalSettingsPath(), (settings) => {
    if (thinking) settings[COMPACTION_THINKING_SETTING] = thinking;
    else delete settings[COMPACTION_THINKING_SETTING];
  });
}

export function writeCompactionModelSetting(model: CompactionModelSelection | null) {
  return updateGlobalSettings(getGlobalSettingsPath(), (settings) => {
    if (model) settings[COMPACTION_MODEL_SETTING] = model;
    else delete settings[COMPACTION_MODEL_SETTING];
  });
}
