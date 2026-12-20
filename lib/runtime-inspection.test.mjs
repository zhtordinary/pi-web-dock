import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildRuntimeInspection } from "./runtime-inspection.ts";

const source = (scope = "user", origin = "top-level", path = "/home/test/source") => ({
  path,
  source: "test-source",
  scope,
  origin,
});

function makeInner(systemPrompt) {
  return {
    sessionId: "runtime-test-session",
    sessionManager: { getCwd: () => "/home/test/project" },
    agent: { state: { systemPrompt } },
    getActiveToolNames: () => ["read", "mcp__direct__list"],
    getAllTools: () => [
      {
        name: "read",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        promptGuidelines: ["Show file paths"],
        sourceInfo: source(),
      },
      {
        name: "hidden_tool",
        description: "Not included in the prompt snippet",
        parameters: { type: "object" },
        promptGuidelines: [],
        sourceInfo: source("project", "package", "/home/test/pkg/ext.ts"),
      },
      {
        name: "mcp__direct__list",
        description: "List direct MCP data",
        parameters: { type: "object", properties: { query: { type: "string" } } },
        exposure: "direct",
        promptGuidelines: [],
        sourceInfo: source("user", "package", "/home/test/mcp/direct"),
      },
      {
        name: "mcp__codemode__search",
        description: "Search through codemode",
        parameters: { type: "object" },
        exposure: "codemode",
        promptGuidelines: [],
        sourceInfo: source("user", "package", "/home/test/mcp/codemode"),
      },
    ],
    resourceLoader: {
      getSkills: () => ({ skills: [
        {
          name: "visible-skill",
          description: "Visible skill",
          filePath: "/home/test/skills/visible/SKILL.md",
          baseDir: "/home/test/skills/visible",
          disableModelInvocation: false,
          sourceInfo: source("user", "top-level", "/home/test/skills/visible/SKILL.md"),
        },
        {
          name: "dormant-skill",
          description: "Dormant skill",
          filePath: "/home/test/skills/dormant/SKILL.md",
          baseDir: "/home/test/skills/dormant",
          disableModelInvocation: true,
          sourceInfo: source("user", "top-level", "/home/test/skills/dormant/SKILL.md"),
        },
      ] }),
      getExtensions: () => ({
        extensions: [{
          path: "/home/test/pkg/ext.ts",
          resolvedPath: "/home/test/pkg/ext.ts",
          sourceInfo: source("project", "package", "/home/test/pkg/ext.ts"),
          tools: new Map([["hidden_tool", {}]]),
          commands: new Map([["inspect", {}]]),
        }],
        errors: [{ path: "/home/test/broken.ts", error: "syntax error" }],
      }),
      getAgentsFiles: () => ({ agentsFiles: [{ path: "/home/test/AGENTS.md", content: "Rules" }] }),
      getSystemPrompt: () => "Base prompt",
      getSystemPromptSource: () => ({ path: "/home/test/system.md" }),
      getAppendSystemPrompt: () => ["Appended prompt"],
      getAppendSystemPromptSources: () => [{ path: "/home/test/append.md" }],
    },
  };
}

const prompt = `Base prompt\n\n<project_context>\n<project_instructions path="/home/test/AGENTS.md">\nRules\n</project_instructions>\n</project_context>\n\nAvailable tools:\n- read: Read a file\n\n<available_skills>\n  <skill>\n    <name>visible-skill</name>\n    <description>Visible skill</description>\n    <location>/home/test/skills/visible/SKILL.md</location>\n  </skill>\n</available_skills>\n\nAppended prompt\n\n<codemode>\n- mcp__codemode: Search server\n</codemode>`;

test("buildRuntimeInspection uses the exact runtime prompt and resource loader evidence", () => {
  const result = buildRuntimeInspection(
    makeInner(prompt),
    "2026-01-01T00:00:00.000Z",
    prompt,
    undefined,
    { serverStates: () => [
      { name: "direct", scope: "global", state: "ready" },
      { name: "codemode", scope: "project", state: "connecting" },
    ] },
  );

  assert.equal(result.evidence.basis, "agent-session-runtime");
  assert.equal(result.sessionId, "runtime-test-session");
  assert.equal(result.cwd, "/home/test/project");
  assert.equal(result.evidence.systemPromptSource, "agent.state.systemPrompt");
  assert.equal(result.evidence.providerRequestCaptured, false);
  assert.equal(result.capturedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(result.snapshotId, `2026-01-01T00:00:00.000Z:${result.systemPrompt.sha256.slice(0, 16)}`);
  assert.equal(result.systemPrompt.characters, prompt.length);
  assert.equal(result.systemPrompt.lines, prompt.split("\n").length);
  assert.equal(result.systemPrompt.estimatedTokens, Math.ceil(prompt.length / 4));
  assert.equal(result.harnessContext?.toolDefinitions.count, 2);
  assert.equal(result.harnessContext?.toolDefinitions.estimatedTokens > 0, true);
  assert.equal(result.harnessContext?.estimatedTokens, Math.ceil((prompt.length + result.harnessContext.toolDefinitions.characters) / 4));
  assert.equal(result.harnessContext?.components.find((item) => item.id === "system-prompt")?.characters, prompt.length);
  assert.equal(result.harnessContext?.components.find((item) => item.id === "tool-declarations")?.count, 2);
  assert.equal(result.harnessContext?.components.find((item) => item.id === "prompt:skills")?.count, 1);
  assert.equal(result.harnessContext?.components.find((item) => item.id === "tool:mcp:initial")?.count, 1);
  assert.equal(result.harnessContext?.components.find((item) => item.id === "tool:mcp:dynamic")?.count, 1);
  assert.equal(
    result.harnessContext?.components.filter((item) => item.additive).reduce((total, item) => total + item.characters, 0),
    prompt.length + result.harnessContext.toolDefinitions.characters,
  );

  const agentFile = result.contextSources.find((item) => item.path === "/home/test/AGENTS.md");
  assert.equal(agentFile?.inSystemPrompt, true);
  assert.equal(agentFile?.promptCharacters, agentFile?.promptRange?.endOffset - agentFile?.promptRange?.startOffset);
  assert.deepEqual(agentFile?.promptRange?.startLine, 4);
  assert.equal(result.contextSources.find((item) => item.path === "/home/test/append.md")?.inSystemPrompt, true);

  const visibleSkill = result.skills.find((item) => item.name === "visible-skill");
  const dormantSkill = result.skills.find((item) => item.name === "dormant-skill");
  assert.equal(visibleSkill?.promptVisible, true);
  assert.equal(dormantSkill?.promptVisible, false);
  assert.equal(dormantSkill?.disableModelInvocation, true);

  const read = result.tools.find((item) => item.name === "read");
  const hidden = result.tools.find((item) => item.name === "hidden_tool");
  assert.equal(read?.active, true);
  assert.equal(read?.mentionedInSystemPrompt, true);
  assert.deepEqual(read?.parameters, { type: "object", properties: { path: { type: "string" } } });
  assert.equal(hidden?.active, false);
  assert.equal(hidden?.mentionedInSystemPrompt, false);
  assert.equal(result.tools.find((item) => item.name === "mcp__direct__list")?.exposure, "direct");
  assert.equal(result.tools.find((item) => item.name === "mcp__codemode__search")?.exposure, "codemode");

  const directMcp = result.mcp?.find((item) => item.namespace === "mcp__direct");
  const codemodeMcp = result.mcp?.find((item) => item.namespace === "mcp__codemode");
  assert.equal(directMcp?.state, "ready");
  assert.equal(directMcp?.tools.modelVisible, 1);
  assert.equal(codemodeMcp?.state, "connecting");
  assert.equal(codemodeMcp?.promptVisible, true);
  assert.equal(codemodeMcp?.exposure, "codemode");

  const loaded = result.extensions.find((item) => item.status === "loaded");
  const failed = result.extensions.find((item) => item.status === "failed");
  assert.deepEqual(loaded?.registeredTools, ["hidden_tool"]);
  assert.deepEqual(loaded?.registeredCommands, ["inspect"]);
  assert.equal(failed?.error, "syntax error");
  assert.deepEqual(result.errors, []);
});

test("inspection follows the supplied live prompt instead of a different configuration-shaped string", () => {
  const runtimePrompt = "runtime B\n- read: Read a file";
  const result = buildRuntimeInspection(makeInner("configuration A"), "2026-01-01T00:00:00.000Z", runtimePrompt);
  assert.equal(result.systemPrompt.characters, runtimePrompt.length);
  assert.equal(result.tools.find((item) => item.name === "read")?.mentionedInSystemPrompt, true);
  assert.equal(result.tools.find((item) => item.name === "hidden_tool")?.mentionedInSystemPrompt, false);
});

test("inspection records local skill baseline and dynamic observations without provider claims", () => {
  const runtimePrompt = "stable baseline";
  const skillRuntime = {
    baseline: {
      sha256: "baseline-sha",
      characters: runtimePrompt.length,
      estimatedTokens: Math.ceil(runtimePrompt.length / 4),
    },
    last: {
      status: "settled",
      skillName: "visible-skill",
      policyKey: "top-level:~/skills/visible/SKILL.md",
      bodySha256: "body-sha",
      baselineBefore: {
        sha256: "baseline-sha",
        characters: runtimePrompt.length,
        estimatedTokens: Math.ceil(runtimePrompt.length / 4),
      },
      baselineAfter: {
        sha256: "baseline-sha",
        characters: runtimePrompt.length,
        estimatedTokens: Math.ceil(runtimePrompt.length / 4),
      },
      baselineUnchanged: true,
      observedAt: "2026-01-01T00:00:00.000Z",
    },
    activeCount: 0,
  };
  const result = buildRuntimeInspection(makeInner(runtimePrompt), "2026-01-01T00:00:00.000Z", runtimePrompt, skillRuntime);
  assert.deepEqual(result.skillRuntime, skillRuntime);
  assert.equal(result.evidence.providerRequestCaptured, false);
  assert.match(result.evidence.note, /providerRequestCaptured=false/);
});


test("harness components split prompt sections safely and preserve inline/builtin tool identities", () => {
  const structuredPrompt = [
    "You are a coding assistant.",
    "",
    "<tools>",
    "- read: Read file",
    "</tools>",
    "",
    "<rules>",
    "- Be concise",
    "- Show paths",
    "</rules>",
    "",
    "<docs>",
    "- Main documentation: /docs/README.md",
    "</docs>",
    "",
    "<project_context>",
    "<project_instructions path=\"/home/test/AGENTS.md\">",
    "<rules>fake rules inside AGENTS</rules>",
    "<ponytail>fake ponytail inside AGENTS</ponytail>",
    "</project_instructions>",
    "</project_context>",
    "",
    "<model>",
    "Model X",
    "</model>",
    "",
    "<cwd>",
    "/home/test/project",
    "</cwd>",
    "",
    "<ponytail>",
    "Lazy senior mode.",
    "</ponytail>",
  ].join("\n");
  const inner = {
    sessionId: "s1",
    sessionManager: { getCwd: () => "/home/test/project" },
    agent: { state: { systemPrompt: structuredPrompt } },
    getActiveToolNames: () => ["read", "bash", "session_control", "codemode"],
    getAllTools: () => [
      { name: "read", description: "Read", parameters: {}, sourceInfo: { path: "builtin:read", source: "builtin", scope: "temporary", origin: "top-level" } },
      { name: "bash", description: "Bash", parameters: {}, sourceInfo: { path: "<inline:pi-web-project-command-environment>", source: "inline", scope: "temporary", origin: "top-level" } },
      { name: "session_control", description: "Control", parameters: {}, sourceInfo: { path: "<inline:pi-web-session-control>", source: "inline", scope: "temporary", origin: "top-level" } },
      { name: "codemode", description: "Codemode", parameters: {}, sourceInfo: { path: "builtin:codemode", source: "builtin", scope: "temporary", origin: "top-level" } },
    ],
    resourceLoader: {
      getSkills: () => ({ skills: [] }),
      getExtensions: () => ({ extensions: [], errors: [] }),
      getAgentsFiles: () => ({ agentsFiles: [{ path: "/home/test/AGENTS.md", content: "<rules>fake rules inside AGENTS</rules>\n<ponytail>fake ponytail inside AGENTS</ponytail>" }] }),
      getSystemPrompt: () => "You are a coding assistant.",
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
    },
  };
  const result = buildRuntimeInspection(inner, "2026-01-01T00:00:00.000Z", structuredPrompt);
  const components = result.harnessContext?.components ?? [];
  const promptParts = components.filter((item) => item.group === "system-prompt" && !item.additive);
  assert.equal(promptParts.reduce((sum, item) => sum + item.characters, 0), structuredPrompt.length);
  assert.equal(components.find((item) => item.id === "prompt:rules")?.characters, "<rules>\n- Be concise\n- Show paths\n</rules>".length);
  assert.equal(components.find((item) => item.id === "prompt:tool-catalog")?.characters, "<tools>\n- read: Read file\n</tools>".length);
  assert.equal(components.find((item) => item.id === "prompt:section" && item.source === "ponytail")?.characters, "<ponytail>\nLazy senior mode.\n</ponytail>".length);
  assert.ok((components.find((item) => item.id === "prompt:base")?.characters ?? 0) > 0);

  const builtin = components.find((item) => item.id === "tool:source" && item.source === "builtin");
  assert.deepEqual(builtin?.tools, ["read"]);
  const bashGroup = components.find((item) => item.id === "tool:source" && item.source === "inline:pi-web-project-command-environment");
  assert.deepEqual(bashGroup?.tools, ["bash"]);
  const sessionControl = components.find((item) => item.id === "tool:source" && item.source === "inline:pi-web-session-control");
  assert.deepEqual(sessionControl?.tools, ["session_control"]);
  const codemode = components.find((item) => item.id === "tool:source" && item.source === "builtin:codemode");
  assert.deepEqual(codemode?.tools, ["codemode"]);
});

test("harness components split global and project AGENTS files", () => {
  const prompt = [
    '<project_instructions path="/home/test/.pi/agent/AGENTS.md">',
    "Global rules",
    "</project_instructions>",
    '<project_instructions path="/home/test/project/AGENTS.md">',
    "Project rules",
    "</project_instructions>",
  ].join("\n");
  const inner = {
    sessionId: "agent-scope-test",
    sessionManager: { getCwd: () => "/home/test/project" },
    agent: { state: { systemPrompt: prompt } },
    getActiveToolNames: () => [],
    getAllTools: () => [],
    resourceLoader: {
      getSkills: () => ({ skills: [] }),
      getExtensions: () => ({ extensions: [], errors: [] }),
      getAgentsFiles: () => ({ agentsFiles: [
        { path: "/home/test/.pi/agent/AGENTS.md", content: "Global rules" },
        { path: "/home/test/project/AGENTS.md", content: "Project rules" },
      ] }),
      getSystemPrompt: () => undefined,
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
    },
  };
  const parts = buildRuntimeInspection(inner, "2026-01-01T00:00:00.000Z", prompt).harnessContext?.components
    .filter((item) => item.id === "prompt:agent-files");
  assert.deepEqual(parts?.map((item) => [item.source, item.count]), [["global", 1], ["project", 1]]);
  assert.equal(parts?.reduce((sum, item) => sum + item.characters, 0), prompt.length - 1);
});

test("get_state passes the same live prompt into the runtime inspection builder", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const stateSource = source.slice(source.indexOf('case "get_state"'), source.indexOf('case "set_model"'));
  assert.match(stateSource, /const liveSystemPrompt = this\.currentSystemPrompt\(\);/);
  assert.match(stateSource, /const skillRuntimeEvidence = this\.skillRuntimeTracker\.snapshot\(liveSystemPrompt\);/);
  assert.match(stateSource, /if \(command\.systemPrompt !== false\)/);
  assert.match(stateSource, /buildRuntimeInspection\(this\.inner, undefined, liveSystemPrompt, skillRuntimeEvidence, this\.mcpHost\)/);
  assert.match(stateSource, /promptState = \{ systemPrompt: liveSystemPrompt, runtimeInspection \}/);
  assert.match(stateSource, /estimateSystemPromptCost/);
  assert.match(stateSource, /estimatedInputCost/);
});
