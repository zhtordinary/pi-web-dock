import { join } from "node:path";
import { readFileSync } from "node:fs";
import { createJiti } from "jiti";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { GenCapability } from "./gen-capabilities";

export interface GenerationPublicPricingFallback {
  unit: "image" | "call" | "million-tokens";
  rows: { name: string; amount: number; unit?: "image" | "call" | "million-tokens" }[];
  source: string;
  sourceUrl?: string;
  effectiveAt?: string;
}
interface GenerationProvider { baseUrl?: string; backend?: "sync" | "async-task" | "chat-completions"; models?: (string | { id?: string; name?: string })[] }
interface GenerationConfig {
  genEnabled: "on" | "off";
  genProvider?: string;
  genModelId?: string;
  genBackend?: "sync" | "async-task" | "chat-completions";
  genSize?: string;
  genResolution?: string;
  genQuality?: string;
  genVersion?: "flare" | "sunburst";
  parameterSources?: Record<string, string>;
  outputDirGlobal?: string;
  outputDirProject?: string;
  providers: Record<string, GenerationProvider>;
  publicPricing?: Record<string, GenerationPublicPricingFallback>;
}
type OptionField = "size" | "resolution" | "quality" | "version";
export interface ImageGenerationPackage {
  IMAGE_GENERATION_CONFIG_API_VERSION: number;
  DEFAULT_OUTPUT_DIR: string;
  OPENAI_IMAGE_MODELS: string[];
  GEN_OPTION_KEYS: Record<OptionField, string>;
  genProviderModels(provider: GenerationProvider): string[];
  genPublicPricingFallback?(config: Pick<GenerationConfig, "publicPricing"> | undefined, provider: string, model: string): GenerationPublicPricingFallback | undefined;
  generationPanelCapabilities(provider?: string, agentDir?: string, cwd?: string, backend?: "sync" | "async-task" | "chat-completions"): Record<string, GenCapability>;
  generationSessionConfig(entries: unknown[]): Record<string, unknown>;
  resolveEffectiveConfig(entries: unknown[], cwd: string, agentDir?: string): GenerationConfig;
  projectGenerationConfigPath(cwd: string): string;
  readGenOptionUnsets(value: unknown): OptionField[];
  mergeSessionGenOptions(existing: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown>;
  clearSessionGenOptions(existing: Record<string, unknown>, fields: OptionField[]): Record<string, unknown>;
}

/** Load the installed package contract, not a second copy bundled with Reader. */
export function loadImageGenerationPackage(agentDir = getAgentDir()): ImageGenerationPackage {
  try {
    const loaded = createJiti(join(agentDir, "image-generation-loader.cjs"), { moduleCache: false, fsCache: false })(
      join(agentDir, "packages", "pi-image-generation", "config.ts"),
    ) as ImageGenerationPackage;
    if (loaded.IMAGE_GENERATION_CONFIG_API_VERSION !== 1 || !["resolveEffectiveConfig", "generationPanelCapabilities", "generationSessionConfig", "projectGenerationConfigPath", "genProviderModels", "readGenOptionUnsets", "mergeSessionGenOptions", "clearSessionGenOptions"]
      // SAFETY: the API-version and function checks above establish the runtime package contract.
      .every((key) => typeof (loaded as unknown as Record<string, unknown>)[key] === "function")) throw new Error("Incompatible image package contract");
    return loaded;
  } catch {
    throw new Error("Image generation package is unavailable or incompatible. Install or update pi-image-generation; Reader cannot substitute generation rules.");
  }
}

/** Configured manual public rates, or nothing when the file is unreadable. */
export function readPublicPricingConfig(agentDir = getAgentDir()): Pick<GenerationConfig, "publicPricing"> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(agentDir, "image-generation.json"), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const pricing = (parsed as { publicPricing?: unknown }).publicPricing;
    return pricing && typeof pricing === "object" && !Array.isArray(pricing)
      ? { publicPricing: pricing as Record<string, GenerationPublicPricingFallback> }
      : undefined;
  } catch { return undefined; }
}
