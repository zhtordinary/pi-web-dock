export interface SubagentPromptPlan {
  chatOnly: boolean;
  appendSystemPrompt: string[];
  delegatedTask: string;
  exactSystemPrompt?: string;
}

export function buildSubagentPromptPlan(options: {
  profileSystemPrompt: string;
  tools: readonly string[];
  loadSkills?: boolean;
  loadExtensions?: boolean;
  promptMode?: "replace" | "append";
  task: string;
  inheritedParentContext?: string;
}): SubagentPromptPlan {
  const chatOnly = options.tools.length === 0 && !options.loadSkills && !options.loadExtensions;
  const replacePrompt = options.promptMode === "replace";
  const appendSystemPrompt = [options.profileSystemPrompt];
  if (options.inheritedParentContext && !chatOnly && !replacePrompt) {
    appendSystemPrompt.push(options.inheritedParentContext);
  }
  return {
    chatOnly,
    appendSystemPrompt,
    delegatedTask: options.inheritedParentContext && (chatOnly || replacePrompt)
      ? `${options.task}\n\n${options.inheritedParentContext}`
      : options.task,
    ...(chatOnly || replacePrompt ? { exactSystemPrompt: options.profileSystemPrompt } : {}),
  };
}

/**
 * Resource-loader options shared by spawn and reopen. Append-mode subagents
 * keep the SDK project context files; exact-prompt children do not.
 */
export function subagentPromptLoaderOptions(options: {
  appendSystemPrompt: readonly string[];
  exactSystemPrompt?: string;
}) {
  const exact = options.exactSystemPrompt !== undefined;
  return {
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: exact,
    ...(exact ? { systemPrompt: " ", systemPromptOverride: () => undefined } : {}),
    appendSystemPrompt: [...options.appendSystemPrompt],
  };
}
