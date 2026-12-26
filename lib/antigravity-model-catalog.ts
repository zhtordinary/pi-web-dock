import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** The provider contract exposed by @estebanforge/pi-antigravity-bridge. */
export const ANTIGRAVITY_PROVIDER_ID = "antigravity";
export const ANTIGRAVITY_API = "agy-bridge";
export const ANTIGRAVITY_BASE_URL = "agy-bridge://antigravity";

const MODELS_TIMEOUT_MS = 15_000;
const MODELS_OUTPUT_CAP = 1024 * 1024;
const TIER_RE = /^(.+)-(xhigh|high|medium|low)$/;
const MODEL_LINE_RE = /^[A-Za-z0-9][A-Za-z0-9._]*-[A-Za-z0-9._-]*$/;
const HIDDEN_FAMILY_RE = /^gpt-oss-/;
const EFFORTS = ["low", "medium", "high", "xhigh"] as const;
type AgyEffort = (typeof EFFORTS)[number];

export interface AntigravityCatalogModel {
  id: string;
  name: string;
  efforts?: AgyEffort[];
  thinkingLevelMap?: Record<string, string | null>;
}

export interface AntigravityCatalogRefreshResult {
  completed: boolean;
  changed: boolean;
}

interface CatalogCache {
  raw: string;
  savedAt: number;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function thinkingLevelMapFor(efforts: readonly AgyEffort[]): Record<string, string | null> {
  const map: Record<string, string | null> = { off: null, minimal: null };
  for (const level of EFFORTS) {
    if (!efforts.includes(level)) map[level] = null;
  }
  if (efforts.includes("xhigh")) map.xhigh = "xhigh";
  return map;
}

/** Parse the first column of `agy models` using the bridge's catalog rules. */
export function parseAntigravityModels(raw: string): AntigravityCatalogModel[] {
  const groups = new Map<string, { lines: string[]; tiers: Set<AgyEffort> }>();
  for (const line of raw.split("\n")) {
    const slug = line.trim().split(/\s+/)[0] ?? "";
    if (!slug || !MODEL_LINE_RE.test(slug) || HIDDEN_FAMILY_RE.test(slug)) continue;
    const match = TIER_RE.exec(slug);
    const base = match?.[1] ?? slug;
    const tier = match?.[2] as AgyEffort | undefined;
    let group = groups.get(base);
    if (!group) {
      group = { lines: [], tiers: new Set<AgyEffort>() };
      groups.set(base, group);
    }
    group.lines.push(slug);
    if (tier) group.tiers.add(tier);
  }

  const models: AntigravityCatalogModel[] = [];
  for (const [base, group] of groups) {
    const efforts = [...group.tiers].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
    if (efforts.length >= 2 && /^(gemini|claude)-/.test(base)) {
      models.push({ id: slugify(base), name: base, efforts, thinkingLevelMap: thinkingLevelMapFor(efforts) });
    } else {
      for (const full of group.lines) models.push({ id: slugify(full), name: full });
    }
  }
  return models.filter((model) => model.id.length > 0);
}

/** Identify the installed bridge without treating arbitrary custom providers as agy. */
export function isAntigravityProvider(
  providerId: string,
  models: readonly { api?: string; baseUrl?: string }[],
): boolean {
  return providerId === ANTIGRAVITY_PROVIDER_ID
    && models.some((model) => model.api === ANTIGRAVITY_API && model.baseUrl === ANTIGRAVITY_BASE_URL);
}

function modelSignature(models: readonly AntigravityCatalogModel[]): string {
  return models
    .map((model) => `${model.id}\u0000${model.name}\u0000${JSON.stringify(model.thinkingLevelMap ?? null)}`)
    .sort((a, b) => a.localeCompare(b))
    .join("\n");
}

function runtimeModelsSignature(models: readonly {
  id: string;
  name: string;
  thinkingLevelMap?: Record<string, string | null>;
}[]): string {
  return modelSignature(models.map((model) => ({
    id: model.id,
    name: model.name,
    thinkingLevelMap: model.thinkingLevelMap,
  })));
}

async function spawnAgyModels(binary: string, signal?: AbortSignal): Promise<string> {
  try {
    return await new Promise<string>((resolve) => {
      const command = /\.m?js$/iu.test(binary) ? process.execPath : binary;
      const args = command === process.execPath ? [binary, "models"] : ["models"];
      const child = spawn(command, args, {
        stdio: ["ignore", "pipe", "ignore"],
        shell: false,
        windowsHide: true,
      });
      let output = "";
      let finished = false;
      const finish = (value: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(value);
      };
      const abort = () => {
        child.kill();
        finish("");
      };
      const timer = setTimeout(() => {
        child.kill();
        finish("");
      }, MODELS_TIMEOUT_MS);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (finished) return;
        if (output.length + chunk.length > MODELS_OUTPUT_CAP) {
          child.kill();
          finish("");
          return;
        }
        output += chunk;
      });
      child.on("error", () => finish(""));
      child.on("close", (code) => finish(code === 0 ? output : ""));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  } catch {
    return "";
  }
}

function cachePath(agentDir: string): string {
  // This is the stable state path used by @estebanforge/pi-antigravity-bridge.
  return join(agentDir, "antigravity-bridge", "models-cache.json");
}

function writeCatalogCache(path: string, raw: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ raw, savedAt: Date.now() } satisfies CatalogCache)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // The rename already removed it, or the write failed before creating it.
    }
  }
}

/** Query agy and update the bridge cache without contacting the model provider from Reader. */
export async function refreshAntigravityModelCatalog(options: {
  binary?: string;
  agentDir?: string;
  cachePath?: string;
  currentModels: readonly { id: string; name: string; thinkingLevelMap?: Record<string, string | null> }[];
  signal?: AbortSignal;
}): Promise<AntigravityCatalogRefreshResult> {
  const raw = await spawnAgyModels(options.binary ?? process.env.AGY_BIN ?? "agy", options.signal);
  if (!raw) return { completed: false, changed: false };
  const discovered = parseAntigravityModels(raw);
  if (discovered.length === 0) return { completed: false, changed: false };

  try {
    writeCatalogCache(options.cachePath ?? cachePath(options.agentDir ?? getAgentDir()), raw);
  } catch {
    return { completed: false, changed: false };
  }
  return {
    completed: true,
    changed: modelSignature(discovered) !== runtimeModelsSignature(options.currentModels),
  };
}
