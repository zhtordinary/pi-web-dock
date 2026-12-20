import type { Agent } from "@earendil-works/pi-agent-core";
import type { InlineExtension, SessionManager } from "@earendil-works/pi-coding-agent";
import { observeResponseServiceTier } from "../packages/reader-usage-pricing/discovery";
import { BUILTIN_RUNTIME_EXTENSION_NAMES } from "./builtin-runtime-extensions";

import { applyFastModeToPayload, parseFastModeSelection, registerResponseSpeedBridge, type FastModeSelection } from "../packages/reader-usage-pricing/response-speed";

export {
  allowsResponseSpeed, applyFastModeToPayload, assertFastModeAvailable, fastModeStatus, fastModeStatusForCapabilities, getModelResponseSpeedSelection,
  isFastModeDefault, isFastModeSupported, isUltrafastSupported, modelResponseSpeedCapabilities, parseFastModeSelection, readResponseSpeedSetting, setModelResponseSpeed, FAST_MODE_SERVICE_TIER,
} from "../packages/reader-usage-pricing/response-speed";
export type { ResponseSpeed, FastModeSelection, FastModeStatus, FastModeModelLike, ResponseSpeedCapabilities } from "../packages/reader-usage-pricing/response-speed";

export const FAST_MODE_CUSTOM_TYPE = "pi-web:fast-mode";

export function normalizeFastModeSelection(mode: FastModeSelection | undefined): FastModeSelection {
  return mode === "standard" || mode === "fast" || mode === "ultrafast" ? mode : "default";
}

export function readSessionFastMode(entries: readonly unknown[]): FastModeSelection {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const candidate = entry as { type?: unknown; customType?: unknown; data?: unknown };
    if (candidate.type !== "custom" || candidate.customType !== FAST_MODE_CUSTOM_TYPE) continue;
    if (typeof candidate.data !== "object" || candidate.data === null || Array.isArray(candidate.data)) continue;
    const data = candidate.data as { version?: unknown; mode?: unknown };
    if (data.version !== 1) continue;
    const mode = parseFastModeSelection(data.mode);
    if (mode) return normalizeFastModeSelection(mode);
  }
  return "default";
}

export function appendSessionFastMode(sessionManager: SessionManager, mode: FastModeSelection): void {
  sessionManager.appendCustomEntry(FAST_MODE_CUSTOM_TYPE, { version: 1, mode: normalizeFastModeSelection(mode) });
}

export function installFastModePayloadHook(agent: Pick<Agent, "onPayload">, state: { mode: FastModeSelection }): void {
  const previous = agent.onPayload;
  // Use the adapter's actual request model, not the model currently selected in the session.
  agent.onPayload = async (payload, model) => {
    const mode = normalizeFastModeSelection(state.mode);
    const transformed = await previous?.(payload, model);
    return applyFastModeToPayload(transformed === undefined ? payload : transformed, mode, model);
  };
}

export function createFastModeExtension(): InlineExtension {
  return {
    name: BUILTIN_RUNTIME_EXTENSION_NAMES.fastMode,
    hidden: true,
    factory(pi) {
      observeResponseServiceTier(pi);
      registerResponseSpeedBridge(pi);
    },
  };
}
