import { createHash } from "node:crypto";
import type { AgentSessionLike, ResourceSourceInfo, ToolInfo } from "./pi-types";
import type { PureResolvedSkillPolicy, SkillRuntimeEvidence } from "./skill-runtime-policy";

export interface PromptRange {
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
}

export interface RuntimePromptCost {
  provider: string;
  model: string;
  amount: number | null;
  currency: string;
  status: "calculated" | "unavailable";
}

export interface RuntimeContextSource {
  kind: "agent-file" | "system-prompt-file" | "append-system-prompt";
  path: string;
  characters?: number;
  promptCharacters?: number;
  sha256?: string;
  inSystemPrompt: boolean;
  promptRange?: PromptRange;
}

export type RuntimeToolExposure = "direct" | "model-only" | "codemode" | "deferred" | "hidden";

export interface RuntimeToolInspection {
  name: string;
  description: string;
  active: boolean;
  exposure: RuntimeToolExposure;
  mentionedInSystemPrompt: boolean;
  parameters: unknown;
  promptGuidelines: string[];
  sourceInfo: ResourceSourceInfo | null;
}

export interface RuntimeToolDeclarationEstimate {
  count: number;
  characters: number;
  estimatedTokens: number;
}

export type RuntimeHarnessComponentDelivery = "every-request" | "on-demand" | "not-sent";
export type RuntimeHarnessComponentGroup = "system-prompt" | "tool-declarations";

/**
 * A composition row for the Harness inspector.
 *
 * Rows with additive=false are already included in the matching total row and
 * must not be added again. delivery describes when the content can reach the
 * provider, not whether a provider cache will reuse it.
 */
export interface RuntimeHarnessComponentEstimate {
  id: string;
  group: RuntimeHarnessComponentGroup;
  delivery: RuntimeHarnessComponentDelivery;
  additive: boolean;
  characters: number;
  estimatedTokens: number;
  count?: number;
  source?: string;
  tools?: string[];
}

export interface RuntimeHarnessContextEstimate {
  characters: number;
  estimatedTokens: number;
  toolDefinitions: RuntimeToolDeclarationEstimate;
  components: RuntimeHarnessComponentEstimate[];
}

export interface RuntimeSkillInspection {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  disableModelInvocation: boolean;
  promptVisible: boolean;
  policyKey?: string;
  resourceState?: "enabled" | "disabled";
  invocationMode?: "automatic" | "explicit-only";
  availability?: "available" | "stale" | "unavailable";
  runtimeLoaded?: boolean;
  commandUsable?: boolean;
  invocationModeSource?: string;
  promptRange?: PromptRange;
  sourceInfo: ResourceSourceInfo | null;
}

export interface RuntimeExtensionInspection {
  status: "loaded" | "failed";
  path: string;
  resolvedPath?: string;
  sourceInfo: ResourceSourceInfo | null;
  registeredTools: string[];
  registeredCommands: string[];
  error?: string;
}

export type RuntimeMcpState = "connecting" | "ready" | "failed" | "needs-auth" | "disconnected" | "not-registered" | "not-trusted" | "unknown";
export type RuntimeMcpExposure = "direct" | "codemode" | "deferred" | "unknown";

export interface RuntimeMcpInspection {
  name: string;
  namespace: string;
  scope?: "global" | "project" | "extension";
  state: RuntimeMcpState;
  exposure: RuntimeMcpExposure;
  promptVisible: boolean;
  summary?: string;
  tools: {
    total: number;
    active: number;
    modelVisible: number;
  };
  error?: string;
}

export interface RuntimeInspection {
  version: 1;
  sessionId: string;
  cwd: string;
  capturedAt: string;
  snapshotId: string;
  evidence: {
    basis: "agent-session-runtime";
    systemPromptSource: "agent.state.systemPrompt";
    providerRequestCaptured: false;
    note: string;
  };
  systemPrompt: {
    characters: number;
    lines: number;
    sha256: string;
    /** Conservative SDK-compatible estimate, not provider tokenizer output. */
    estimatedTokens?: number;
    estimatedInputCost?: RuntimePromptCost;
  };
  /** System prompt plus the active model-visible tool declarations, excluding history and provider wrappers. */
  harnessContext?: RuntimeHarnessContextEstimate;
  contextSources: RuntimeContextSource[];
  tools: RuntimeToolInspection[];
  skills: RuntimeSkillInspection[];
  extensions: RuntimeExtensionInspection[];
  mcp?: RuntimeMcpInspection[];
  skillRuntime?: SkillRuntimeEvidence;
  errors: string[];
}

type PromptSkill = {
  name: string;
  location: string;
  range: PromptRange;
};

type ExtensionLike = {
  path: string;
  resolvedPath?: string;
  sourceInfo?: ResourceSourceInfo;
  tools?: Map<string, unknown>;
  commands?: Map<string, unknown>;
};

type ExtensionLoadResultLike = {
  extensions: ExtensionLike[];
  errors: Array<{ path: string; error: string }>;
};

export function estimateSystemPromptTokens(prompt: string): number {
  return Math.ceil(prompt.length / 4);
}

function toolExposure(tool: ToolInfo): RuntimeToolExposure {
  return tool.exposure ?? "direct";
}

function isModelVisibleTool(tool: ToolInfo): boolean {
  const exposure = toolExposure(tool);
  return exposure !== "codemode" && exposure !== "deferred" && exposure !== "hidden";
}

function providerToolDeclaration(tool: ToolInfo): Record<string, unknown> {
  const extended = tool as ToolInfo & {
    outputSchema?: unknown;
    namespace?: string;
    annotations?: unknown;
  };
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters ?? {},
    ...(extended.outputSchema !== undefined ? { outputSchema: extended.outputSchema } : {}),
    ...(extended.namespace !== undefined ? { namespace: extended.namespace } : {}),
    ...(extended.annotations !== undefined ? { annotations: extended.annotations } : {}),
  };
}

function serializedToolDeclarationCharacters(tool: ToolInfo): number {
  try {
    return JSON.stringify(providerToolDeclaration(tool))?.length ?? 0;
  } catch {
    return String(tool.name ?? "").length + String(tool.description ?? "").length;
  }
}

function toolDeclarationObjectCharacters(tools: ToolInfo[]): number {
  return tools.reduce((total, tool) => total + serializedToolDeclarationCharacters(tool), 0);
}

function toolDeclarationArrayOverhead(tools: ToolInfo[]): number {
  if (tools.length === 0) return 0;
  const declarations = tools.map(providerToolDeclaration);
  try {
    return Math.max(0, (JSON.stringify(declarations)?.length ?? 0) - toolDeclarationObjectCharacters(tools));
  } catch {
    return 0;
  }
}

export function estimateToolDefinitions(tools: ToolInfo[]): RuntimeToolDeclarationEstimate {
  const declarations = tools.map(providerToolDeclaration);
  let characters = 0;
  try {
    characters = JSON.stringify(declarations)?.length ?? 0;
  } catch {
    characters = declarations.reduce((total, tool) => total + String(tool.name ?? "").length + String(tool.description ?? "").length, 0);
  }
  return {
    count: declarations.length,
    characters,
    estimatedTokens: Math.ceil(characters / 4),
  };
}

function promptRangeLength(range: PromptRange | undefined): number {
  return range ? Math.max(0, range.endOffset - range.startOffset) : 0;
}

type OffsetRange = Pick<PromptRange, "startOffset" | "endOffset">;

function uncoveredRanges(ranges: OffsetRange[], claimed: OffsetRange[]): OffsetRange[] {
  const result: OffsetRange[] = [];
  for (const range of ranges) {
    let pieces: OffsetRange[] = [{ startOffset: range.startOffset, endOffset: range.endOffset }];
    for (const existing of claimed) {
      const next: OffsetRange[] = [];
      for (const piece of pieces) {
        if (existing.endOffset <= piece.startOffset || existing.startOffset >= piece.endOffset) {
          next.push(piece);
          continue;
        }
        if (piece.startOffset < existing.startOffset) next.push({ startOffset: piece.startOffset, endOffset: existing.startOffset });
        if (existing.endOffset < piece.endOffset) next.push({ startOffset: existing.endOffset, endOffset: piece.endOffset });
      }
      pieces = next;
    }
    result.push(...pieces.filter((piece) => piece.endOffset > piece.startOffset));
  }
  return result;
}

function rangeCharacters(ranges: OffsetRange[]): number {
  return ranges.reduce((total, range) => total + Math.max(0, range.endOffset - range.startOffset), 0);
}

const CORE_BUILTIN_TOOLS = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"]);
const KNOWN_PROMPT_SECTION_TAGS = new Set([
  "project_context",
  "project_instructions",
  "skills",
  "available_skills",
  "skill",
  "name",
  "description",
  "location",
  "addendum",
  "model",
  "cwd",
  "rules",
  "tools",
  "docs",
  "mcp_servers",
  "codemode",
]);

function isOffsetWithinRanges(offset: number, ranges: OffsetRange[]): boolean {
  return ranges.some((range) => offset >= range.startOffset && offset < range.endOffset);
}

function findUnprotectedSectionRange(text: string, section: string, protectedRanges: OffsetRange[]): PromptRange | undefined {
  const opening = `<${section}>`;
  const closing = `</${section}>`;
  let from = 0;
  while (from < text.length) {
    const start = text.indexOf(opening, from);
    if (start < 0) return undefined;
    if (isOffsetWithinRanges(start, protectedRanges)) {
      from = start + opening.length;
      continue;
    }
    const afterOpen = start + opening.length;
    const nextChar = text[afterOpen];
    if (nextChar !== "\n" && nextChar !== "\r" && nextChar !== undefined) {
      from = afterOpen;
      continue;
    }
    let closeFrom = afterOpen;
    while (closeFrom < text.length) {
      const closingStart = text.indexOf(closing, closeFrom);
      if (closingStart < 0) return undefined;
      if (isOffsetWithinRanges(closingStart, protectedRanges)) {
        closeFrom = closingStart + closing.length;
        continue;
      }
      return promptRange(text, start, closingStart + closing.length);
    }
    return undefined;
  }
  return undefined;
}

function findExtraPromptSections(text: string, protectedRanges: OffsetRange[]): Array<{ tag: string; range: PromptRange }> {
  const matches: Array<{ tag: string; range: PromptRange }> = [];
  const pattern = /(?:^|\r?\n)<([a-z][a-z0-9_-]*)>\r?\n/g;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const full = match[0];
    const tag = match[1];
    const tagStart = (match.index ?? 0) + (full.startsWith("<") ? 0 : full.indexOf("<"));
    if (tagStart < cursor) continue;
    if (isOffsetWithinRanges(tagStart, protectedRanges) || KNOWN_PROMPT_SECTION_TAGS.has(tag)) continue;
    const closing = `</${tag}>`;
    const bodyStart = (match.index ?? 0) + full.length;
    let closeFrom = bodyStart;
    while (closeFrom < text.length) {
      const closeIndex = text.indexOf(closing, closeFrom);
      if (closeIndex < 0) break;
      const beforeClose = text[closeIndex - 1];
      if ((beforeClose === "\n" || closeIndex === bodyStart) && !isOffsetWithinRanges(closeIndex, protectedRanges)) {
        const end = closeIndex + closing.length;
        matches.push({ tag, range: promptRange(text, tagStart, end) });
        cursor = end;
        break;
      }
      closeFrom = closeIndex + closing.length;
    }
  }
  return matches;
}

function sourceGroupForTool(tool: ToolInfo): string {
  if (tool.name.startsWith("mcp__")) return "mcp";
  const source = tool.sourceInfo?.source;
  const path = tool.sourceInfo?.path ?? "";
  if (source === "inline") {
    const match = /^<inline:([^>]+)>$/.exec(path);
    if (match?.[1]) return `inline:${match[1]}`;
    return "inline";
  }
  if (source === "builtin") {
    if (path.startsWith("builtin:")) {
      const name = path.slice("builtin:".length);
      if (name && !CORE_BUILTIN_TOOLS.has(name)) return `builtin:${name}`;
    }
    return "builtin";
  }
  return source ?? "unknown";
}

function agentFileScope(filePath: string, cwd: string): "global" | "project" | "other" {
  const normalizedPath = filePath.replaceAll("\\", "/");
  const normalizedCwd = cwd.replaceAll("\\", "/").replace(/\/+$/, "");
  if (/(?:^|\/)\.pi\/agent\/AGENTS\.md$/.test(normalizedPath)) return "global";
  if (normalizedPath === `${normalizedCwd}/AGENTS.md` || normalizedPath.startsWith(`${normalizedCwd}/`)) return "project";
  return "other";
}

function component(
  id: string,
  group: RuntimeHarnessComponentGroup,
  delivery: RuntimeHarnessComponentDelivery,
  additive: boolean,
  characters: number,
  count?: number,
  source?: string,
  tools?: string[],
): RuntimeHarnessComponentEstimate {
  return {
    id,
    group,
    delivery,
    additive,
    characters,
    estimatedTokens: Math.ceil(Math.max(0, characters) / 4),
    ...(count === undefined ? {} : { count }),
    ...(source ? { source } : {}),
    ...(tools?.length ? { tools } : {}),
  };
}

function buildHarnessComponents(
  prompt: string,
  contextSources: RuntimeContextSource[],
  promptSkills: PromptSkill[],
  allTools: ToolInfo[],
  initialTools: ToolInfo[],
  cwd: string,
  toolDefinitions: RuntimeToolDeclarationEstimate,
): RuntimeHarnessComponentEstimate[] {
  const result: RuntimeHarnessComponentEstimate[] = [
    component("system-prompt", "system-prompt", "every-request", true, prompt.length, 1),
    component("tool-declarations", "tool-declarations", "every-request", true, toolDefinitions.characters, initialTools.length),
  ];

  const claimed: OffsetRange[] = [];
  const addPromptPart = (id: string, ranges: OffsetRange[], count?: number, source?: string) => {
    const uncovered = uncoveredRanges(ranges, claimed);
    claimed.push(...uncovered);
    result.push(component(id, "system-prompt", "every-request", false, rangeCharacters(uncovered), count, source));
  };

  const agentFileGroups = new Map<"global" | "project" | "other", { ranges: PromptRange[]; count: number }>();
  for (const item of contextSources) {
    if (item.kind !== "agent-file" || !item.promptRange || !item.inSystemPrompt) continue;
    const source = agentFileScope(item.path, cwd);
    const group = agentFileGroups.get(source) ?? { ranges: [], count: 0 };
    group.ranges.push(item.promptRange);
    group.count += 1;
    agentFileGroups.set(source, group);
  }
  for (const source of ["global", "project", "other"] as const) {
    const group = agentFileGroups.get(source);
    if (group) addPromptPart("prompt:agent-files", group.ranges, group.count, source);
  }
  const systemPromptFileRanges = contextSources
    .filter((item) => item.kind === "system-prompt-file" && item.promptRange)
    .map((item) => item.promptRange!);
  if (systemPromptFileRanges.length > 0) {
    addPromptPart(
      "prompt:system-prompt-file",
      systemPromptFileRanges,
      contextSources.filter((item) => item.kind === "system-prompt-file" && item.inSystemPrompt).length,
    );
  }
  addPromptPart(
    "prompt:append-system-prompts",
    contextSources.filter((item) => item.kind === "append-system-prompt" && item.promptRange).map((item) => item.promptRange!),
    contextSources.filter((item) => item.kind === "append-system-prompt" && item.inSystemPrompt).length,
  );
  addPromptPart("prompt:skills", promptSkills.map((skill) => skill.range), promptSkills.length);

  const protectedRanges = [...claimed];
  const rulesSection = findUnprotectedSectionRange(prompt, "rules", protectedRanges);
  if (rulesSection) addPromptPart("prompt:rules", [rulesSection], 1);

  const toolSection = findUnprotectedSectionRange(prompt, "tools", protectedRanges);
  addPromptPart("prompt:tool-catalog", toolSection ? [toolSection] : [], toolSection ? 1 : 0);

  const mcpPromptRanges = ["mcp_servers", "codemode"]
    .map((section) => findUnprotectedSectionRange(prompt, section, protectedRanges))
    .filter((range): range is PromptRange => Boolean(range));
  addPromptPart("prompt:mcp", mcpPromptRanges, mcpPromptRanges.length);

  const extraSections = findExtraPromptSections(prompt, protectedRanges);
  const extraByTag = new Map<string, PromptRange[]>();
  for (const item of extraSections) {
    const list = extraByTag.get(item.tag) ?? [];
    list.push(item.range);
    extraByTag.set(item.tag, list);
  }
  for (const [tag, ranges] of extraByTag) {
    addPromptPart("prompt:section", ranges, ranges.length, tag);
  }

  const baseRanges: OffsetRange[] = [];
  const firstTagIndex = prompt.search(/(?:^|\r?\n)<[a-z][a-z0-9_-]*>\r?\n/);
  const preambleEnd = firstTagIndex < 0 ? prompt.length : firstTagIndex;
  if (preambleEnd > 0) baseRanges.push({ startOffset: 0, endOffset: preambleEnd });
  for (const section of ["docs", "model", "cwd"]) {
    const range = findUnprotectedSectionRange(prompt, section, protectedRanges);
    if (range) baseRanges.push(range);
  }
  if (baseRanges.length > 0) {
    addPromptPart("prompt:base", baseRanges, 1);
  }

  result.push(component("prompt:other", "system-prompt", "every-request", false, Math.max(0, prompt.length - rangeCharacters(claimed)), 1));

  const initialMcpTools = initialTools.filter((tool) => tool.name.startsWith("mcp__"));
  const dynamicTools = allTools.filter((tool) => !initialTools.includes(tool) && toolExposure(tool) !== "hidden");
  const dynamicMcpTools = dynamicTools.filter((tool) => tool.name.startsWith("mcp__"));
  const initialNonMcp = initialTools.filter((tool) => !tool.name.startsWith("mcp__"));
  const groups = new Map<string, ToolInfo[]>();
  for (const tool of initialNonMcp) {
    const key = sourceGroupForTool(tool);
    const group = groups.get(key) ?? [];
    group.push(tool);
    groups.set(key, group);
  }
  for (const [source, tools] of groups) {
    result.push(component("tool:source", "tool-declarations", "every-request", false, toolDeclarationObjectCharacters(tools), tools.length, source, tools.map((tool) => tool.name)));
  }
  result.push(component("tool:mcp:initial", "tool-declarations", "every-request", false, toolDeclarationObjectCharacters(initialMcpTools), initialMcpTools.length, "MCP", initialMcpTools.map((tool) => tool.name)));
  result.push(component("tool:serialization:initial", "tool-declarations", "every-request", false, toolDeclarationArrayOverhead(initialTools), initialTools.length));
  const dynamicEstimate = estimateToolDefinitions(dynamicTools);
  result.push(component("tool:dynamic", "tool-declarations", "on-demand", false, dynamicEstimate.characters, dynamicTools.length, undefined, dynamicTools.map((tool) => tool.name)));
  result.push(component("tool:mcp:dynamic", "tool-declarations", "on-demand", false, toolDeclarationObjectCharacters(dynamicMcpTools), dynamicMcpTools.length, "MCP", dynamicMcpTools.map((tool) => tool.name)));
  return result;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text[index] === "\n") line += 1;
  }
  return line;
}

function promptRange(text: string, start: number, end: number): PromptRange {
  return {
    startLine: lineNumberAt(text, start),
    endLine: lineNumberAt(text, Math.max(start, end - 1)),
    startOffset: start,
    endOffset: end,
  };
}

function findRange(text: string, value: string, from = 0): PromptRange | undefined {
  if (!value) return undefined;
  const start = text.indexOf(value, from);
  return start < 0 ? undefined : promptRange(text, start, start + value.length);
}

function decodeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parsePromptSkills(text: string): PromptSkill[] {
  const sectionStart = text.indexOf("<available_skills>");
  if (sectionStart < 0) return [];
  const sectionEnd = text.indexOf("</available_skills>", sectionStart);
  if (sectionEnd < 0) return [];
  const section = text.slice(sectionStart, sectionEnd);
  const result: PromptSkill[] = [];
  const pattern = /<skill>\s*<name>([\s\S]*?)<\/name>\s*<description>[\s\S]*?<\/description>\s*<location>([\s\S]*?)<\/location>[\s\S]*?<\/skill>/g;
  for (const match of section.matchAll(pattern)) {
    const location = decodeXml(match[2].trim());
    const start = sectionStart + (match.index ?? 0);
    result.push({
      name: decodeXml(match[1].trim()),
      location,
      range: promptRange(text, start, start + match[0].length),
    });
  }
  return result;
}

function sourceInfoOf(value: unknown): ResourceSourceInfo | null {
  if (!value || typeof value !== "object") return null;
  const source = value as Partial<ResourceSourceInfo>;
  if (
    typeof source.path !== "string"
    || typeof source.source !== "string"
    || (source.scope !== "user" && source.scope !== "project" && source.scope !== "temporary")
    || (source.origin !== "package" && source.origin !== "top-level")
  ) return null;
  return {
    path: source.path,
    source: source.source,
    scope: source.scope,
    origin: source.origin,
    ...(typeof source.baseDir === "string" ? { baseDir: source.baseDir } : {}),
  };
}

function asError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function promptMentionsTool(text: string, name: string): boolean {
  const marker = `- ${name}:`;
  return text.split("\n").some((line) => line.trimStart().startsWith(marker));
}

type RuntimeMcpServerStatus = {
  name: string;
  scope?: "global" | "project" | "extension";
  state?: RuntimeMcpState;
  error?: string;
  conflict?: string;
};

type PromptMcpEntry = {
  namespace: string;
  exposure: RuntimeMcpExposure;
  state?: RuntimeMcpState;
  summary?: string;
};

function mcpNamespaceForServer(name: string): string {
  return name.startsWith("mcp__") ? name : `mcp__${name.replace(/-/g, "_")}`;
}

function mcpServerName(namespace: string): string {
  return namespace.startsWith("mcp__") ? namespace.slice("mcp__".length) : namespace;
}

function parsePromptMcpEntries(text: string): PromptMcpEntry[] {
  const entries: PromptMcpEntry[] = [];
  const sectionPattern = /<(codemode|mcp_servers)>\n([\s\S]*?)\n<\/\1>/g;
  for (const section of text.matchAll(sectionPattern)) {
    const sectionName = section[1];
    const body = section[2];
    for (const line of body.split("\n")) {
      const match = /^\s*-\s+(mcp__[A-Za-z0-9_-]+)(?:\s+\(([^)]*)\))?(?::\s*(.*))?$/.exec(line);
      if (!match) continue;
      const details = match[2] ?? "";
      const exposure: RuntimeMcpExposure = sectionName === "codemode"
        ? "codemode"
        : /deferred/i.test(details)
          ? "deferred"
          : /codemode/i.test(details)
            ? "codemode"
            : /direct/i.test(details)
              ? "direct"
              : "unknown";
      const state = /connecting/i.test(details)
        ? "connecting"
        : /needs[- ]auth|sign[- ]in/i.test(details)
          ? "needs-auth"
          : /failed|error/i.test(details)
            ? "failed"
            : undefined;
      entries.push({
        namespace: match[1],
        exposure,
        ...(state ? { state } : {}),
        ...(match[3]?.trim() ? { summary: match[3].trim() } : {}),
      });
    }
  }
  return entries;
}

function mcpExposureRank(exposure: RuntimeMcpExposure): number {
  return exposure === "direct" ? 3 : exposure === "deferred" ? 2 : exposure === "codemode" ? 1 : 0;
}

function mergeMcpExposure(current: RuntimeMcpExposure, next: RuntimeMcpExposure): RuntimeMcpExposure {
  return mcpExposureRank(next) > mcpExposureRank(current) ? next : current;
}

function mcpExposureFromTool(tool: ToolInfo): RuntimeMcpExposure {
  const exposure = toolExposure(tool);
  return exposure === "direct" || exposure === "codemode" || exposure === "deferred" ? exposure : "unknown";
}

export function buildRuntimeInspection(
  inner: AgentSessionLike,
  capturedAt = new Date().toISOString(),
  promptOverride?: string,
  skillRuntime?: SkillRuntimeEvidence,
  mcpHost?: { serverStates?: () => RuntimeMcpServerStatus[] },
): RuntimeInspection {
  const prompt = promptOverride ?? inner.agent.state?.systemPrompt ?? "";
  const promptHash = sha256(prompt);
  const cwd = inner.sessionManager.getCwd();
  const errors: string[] = [];
  const loader = inner.resourceLoader;

  let skills: Array<{
    name: string;
    description: string;
    filePath: string;
    baseDir: string;
    disableModelInvocation: boolean;
    sourceInfo?: ResourceSourceInfo;
  }> = [];
  try {
    if (typeof loader.getSkills === "function") skills = loader.getSkills().skills;
    else errors.push("skills: loader evidence unavailable");
  } catch (error) {
    errors.push(`skills: ${asError(error)}`);
  }

  let extensions: ExtensionLoadResultLike = { extensions: [], errors: [] };
  try {
    if (typeof loader.getExtensions === "function") extensions = loader.getExtensions() as ExtensionLoadResultLike;
    else errors.push("extensions: loader evidence unavailable");
  } catch (error) {
    errors.push(`extensions: ${asError(error)}`);
  }

  let agentsFiles: Array<{ path: string; content: string }> = [];
  try {
    if (typeof loader.getAgentsFiles === "function") agentsFiles = loader.getAgentsFiles().agentsFiles;
    else errors.push("agent files: loader evidence unavailable");
  } catch (error) {
    errors.push(`agent files: ${asError(error)}`);
  }

  let baseSystemPrompt: string | undefined;
  let baseSystemPromptPath: string | undefined;
  try {
    if (typeof loader.getSystemPrompt === "function") baseSystemPrompt = loader.getSystemPrompt();
    if (typeof loader.getSystemPromptSource === "function") baseSystemPromptPath = loader.getSystemPromptSource()?.path;
    if (typeof loader.getSystemPrompt !== "function" || typeof loader.getSystemPromptSource !== "function") errors.push("system prompt source: loader evidence unavailable");
  } catch (error) {
    errors.push(`system prompt source: ${asError(error)}`);
  }

  let appendSystemPrompts: string[] = [];
  let appendSystemPromptSources: Array<{ path: string }> = [];
  try {
    if (typeof loader.getAppendSystemPrompt === "function") appendSystemPrompts = loader.getAppendSystemPrompt();
    if (typeof loader.getAppendSystemPromptSources === "function") appendSystemPromptSources = loader.getAppendSystemPromptSources();
    if (typeof loader.getAppendSystemPrompt !== "function" || typeof loader.getAppendSystemPromptSources !== "function") errors.push("appended system prompt sources: loader evidence unavailable");
  } catch (error) {
    errors.push(`appended system prompt sources: ${asError(error)}`);
  }

  const contextSources: RuntimeContextSource[] = [];
  let agentFileSearchFrom = 0;
  for (const file of agentsFiles) {
    const opening = `<project_instructions path="${file.path}">`;
    const openingStart = prompt.indexOf(opening, agentFileSearchFrom);
    const closing = "</project_instructions>";
    const closingStart = openingStart >= 0 ? prompt.indexOf(closing, openingStart) : -1;
    const end = closingStart >= 0 ? closingStart + closing.length : -1;
    const range = openingStart >= 0 && end >= 0 ? promptRange(prompt, openingStart, end) : undefined;
    if (openingStart >= 0) agentFileSearchFrom = end >= 0 ? end : openingStart + opening.length;
    contextSources.push({
      kind: "agent-file",
      path: file.path,
      characters: file.content.length,
      ...(range ? { promptCharacters: promptRangeLength(range) } : {}),
      sha256: sha256(file.content),
      inSystemPrompt: Boolean(range),
      ...(range ? { promptRange: range } : {}),
    });
  }

  if (baseSystemPromptPath) {
    const range = baseSystemPrompt ? findRange(prompt, baseSystemPrompt) : undefined;
    contextSources.push({
      kind: "system-prompt-file",
      path: baseSystemPromptPath,
      ...(baseSystemPrompt !== undefined ? {
        characters: baseSystemPrompt.length,
        ...(range ? { promptCharacters: promptRangeLength(range) } : {}),
        sha256: sha256(baseSystemPrompt),
      } : {}),
      inSystemPrompt: Boolean(range),
      ...(range ? { promptRange: range } : {}),
    });
  }

  let appendSearchFrom = 0;
  for (let index = 0; index < appendSystemPromptSources.length; index += 1) {
    const content = appendSystemPrompts[index] ?? "";
    const source = appendSystemPromptSources[index];
    if (!source?.path) continue;
    const range = findRange(prompt, content, appendSearchFrom);
    if (range) appendSearchFrom = range.endOffset;
    contextSources.push({
      kind: "append-system-prompt",
      path: source.path,
      characters: content.length,
      ...(range ? { promptCharacters: promptRangeLength(range) } : {}),
      sha256: sha256(content),
      inSystemPrompt: Boolean(range),
      ...(range ? { promptRange: range } : {}),
    });
  }

  const promptSkills = parsePromptSkills(prompt);
  const promptSkillByPath = new Map(promptSkills.map((skill) => [skill.location, skill]));
  const promptSkillByName = new Map(promptSkills.map((skill) => [skill.name, skill]));
  const runtimeSkills: RuntimeSkillInspection[] = skills.map((skill) => {
    const evidence = promptSkillByPath.get(skill.filePath) ?? promptSkillByName.get(skill.name);
    const policy = (skill as typeof skill & { policy?: PureResolvedSkillPolicy }).policy;
    const invocationMode = policy?.invocationMode ?? (skill.disableModelInvocation ? "explicit-only" : "automatic");
    const promptVisible = Boolean(evidence) && policy?.promptVisible !== false && invocationMode === "automatic";
    return {
      name: skill.name,
      description: skill.description,
      filePath: skill.filePath,
      baseDir: skill.baseDir,
      disableModelInvocation: skill.disableModelInvocation,
      promptVisible,
      ...(policy ? {
        policyKey: policy.policyKey,
        resourceState: policy.resourceState,
        invocationMode: policy.invocationMode,
        availability: policy.availability,
        runtimeLoaded: policy.runtimeLoaded,
        commandUsable: policy.commandUsable,
        invocationModeSource: policy.invocationModeSource,
      } : {}),
      ...(evidence ? { promptRange: evidence.range } : {}),
      sourceInfo: sourceInfoOf(skill.sourceInfo),
    };
  });

  const activeToolNames = new Set<string>();
  try {
    if (typeof inner.getActiveToolNames === "function") {
      for (const name of inner.getActiveToolNames()) activeToolNames.add(name);
    } else {
      errors.push("tools: active tool evidence unavailable");
    }
  } catch (error) {
    errors.push(`tools: ${asError(error)}`);
  }
  let allTools: ToolInfo[] = [];
  try {
    if (typeof inner.getAllTools === "function") allTools = inner.getAllTools();
    else errors.push("tools: tool definition evidence unavailable");
  } catch (error) {
    errors.push(`tools: ${asError(error)}`);
  }
  const runtimeTools: RuntimeToolInspection[] = allTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    active: activeToolNames.has(tool.name),
    exposure: toolExposure(tool),
    mentionedInSystemPrompt: promptMentionsTool(prompt, tool.name),
    parameters: tool.parameters ?? null,
    promptGuidelines: tool.promptGuidelines ?? [],
    sourceInfo: sourceInfoOf(tool.sourceInfo),
  }));

  const modelVisibleActiveTools = allTools.filter((tool) => activeToolNames.has(tool.name) && isModelVisibleTool(tool));
  const toolDefinitions = estimateToolDefinitions(modelVisibleActiveTools);
  const harnessContext: RuntimeHarnessContextEstimate = {
    characters: prompt.length + toolDefinitions.characters,
    estimatedTokens: Math.ceil((prompt.length + toolDefinitions.characters) / 4),
    toolDefinitions,
    components: buildHarnessComponents(prompt, contextSources, promptSkills, allTools, modelVisibleActiveTools, cwd, toolDefinitions),
  };

  const mcpByNamespace = new Map<string, RuntimeMcpInspection>();
  const ensureMcp = (namespace: string): RuntimeMcpInspection => {
    const existing = mcpByNamespace.get(namespace);
    if (existing) return existing;
    const created: RuntimeMcpInspection = {
      name: mcpServerName(namespace),
      namespace,
      state: "unknown",
      exposure: "unknown",
      promptVisible: false,
      tools: { total: 0, active: 0, modelVisible: 0 },
    };
    mcpByNamespace.set(namespace, created);
    return created;
  };

  try {
    for (const status of mcpHost?.serverStates?.() ?? []) {
      const item = ensureMcp(mcpNamespaceForServer(status.name));
      item.name = status.name;
      item.scope = status.scope;
      item.state = status.state ?? "unknown";
      if (status.error) item.error = status.error;
      else if (status.conflict) item.error = status.conflict;
    }
  } catch (error) {
    errors.push(`mcp: ${asError(error)}`);
  }

  for (const entry of parsePromptMcpEntries(prompt)) {
    const item = ensureMcp(entry.namespace);
    item.promptVisible = true;
    item.exposure = mergeMcpExposure(item.exposure, entry.exposure);
    if (entry.state && item.state === "unknown") item.state = entry.state;
    if (entry.summary && !item.summary) item.summary = entry.summary;
  }

  for (const tool of allTools) {
    if (!tool.name.startsWith("mcp__")) continue;
    const separator = tool.name.indexOf("__", "mcp__".length);
    const namespace = separator > 0 ? tool.name.slice(0, separator) : tool.name;
    const item = ensureMcp(namespace);
    item.exposure = mergeMcpExposure(item.exposure, mcpExposureFromTool(tool));
    item.tools.total += 1;
    if (activeToolNames.has(tool.name)) item.tools.active += 1;
    if (activeToolNames.has(tool.name) && isModelVisibleTool(tool)) item.tools.modelVisible += 1;
    if (item.state === "unknown") item.state = "ready";
  }

  const mcp = [...mcpByNamespace.values()].sort((left, right) => left.namespace.localeCompare(right.namespace));

  const runtimeExtensions: RuntimeExtensionInspection[] = extensions.extensions.map((extension) => ({
    status: "loaded",
    path: extension.path,
    ...(extension.resolvedPath ? { resolvedPath: extension.resolvedPath } : {}),
    sourceInfo: sourceInfoOf(extension.sourceInfo),
    registeredTools: extension.tools ? [...extension.tools.keys()] : [],
    registeredCommands: extension.commands ? [...extension.commands.keys()] : [],
  }));
  for (const failure of extensions.errors) {
    runtimeExtensions.push({
      status: "failed",
      path: failure.path,
      sourceInfo: null,
      registeredTools: [],
      registeredCommands: [],
      error: failure.error,
    });
  }

  const snapshotId = `${capturedAt}:${promptHash.slice(0, 16)}`;
  return {
    version: 1,
    sessionId: inner.sessionId,
    cwd,
    capturedAt,
    snapshotId,
    evidence: {
      basis: "agent-session-runtime",
      systemPromptSource: "agent.state.systemPrompt",
      providerRequestCaptured: false,
      note: "同一 AgentSession 快照生成；harnessContext 估算系统提示词与模型可见工具定义，Reader skill runtime 只记录本地 baseline 与 dynamic 观测，providerRequestCaptured=false。",
    },
    systemPrompt: {
      characters: prompt.length,
      lines: prompt.length === 0 ? 0 : prompt.split("\n").length,
      sha256: promptHash,
      estimatedTokens: estimateSystemPromptTokens(prompt),
    },
    harnessContext,
    contextSources,
    tools: runtimeTools,
    skills: runtimeSkills,
    extensions: runtimeExtensions,
    mcp,
    ...(skillRuntime ? { skillRuntime } : {}),
    errors,
  };
}
