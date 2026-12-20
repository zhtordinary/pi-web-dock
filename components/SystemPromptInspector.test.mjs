import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";
import { installEnglishTestLocale } from "./test-locale.mjs";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
await installEnglishTestLocale(jiti);
const { formatCompactCount, SystemPromptInspector } = await jiti.import("./SystemPromptInspector.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

function inspectionWithCost(status = "calculated") {
  const baseline = { sha256: "a".repeat(64), characters: 14, estimatedTokens: 17 };
  return {
    version: 1,
    sessionId: "fixture-session",
    cwd: "/fixture",
    capturedAt: "2026-01-01T00:00:00.000Z",
    snapshotId: "fixture-snapshot",
    evidence: {
      basis: "agent-session-runtime",
      systemPromptSource: "agent.state.systemPrompt",
      providerRequestCaptured: false,
      note: "fixture evidence",
    },
    systemPrompt: {
      ...baseline,
      lines: 1,
      estimatedInputCost: {
        provider: "fixture-provider",
        model: "fixture-model",
        amount: status === "calculated" ? 0.123456 : null,
        currency: "USD",
        status,
      },
    },
    harnessContext: {
      characters: 20,
      estimatedTokens: 20,
      toolDefinitions: { count: 1, characters: 12, estimatedTokens: 3 },
      components: [
        { id: "system-prompt", group: "system-prompt", delivery: "every-request", additive: true, characters: 8, estimatedTokens: 2, count: 1 },
        { id: "tool-declarations", group: "tool-declarations", delivery: "every-request", additive: true, characters: 12, estimatedTokens: 3, count: 1 },
        { id: "prompt:agent-files", group: "system-prompt", delivery: "every-request", additive: false, characters: 4, estimatedTokens: 1, count: 1 },
        { id: "prompt:skills", group: "system-prompt", delivery: "every-request", additive: false, characters: 4, estimatedTokens: 1, count: 1 },
        { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 8, estimatedTokens: 2, count: 1, source: "reader" },
        { id: "tool:dynamic", group: "tool-declarations", delivery: "on-demand", additive: false, characters: 16, estimatedTokens: 4, count: 2 },
      ],
    },
    contextSources: [],
    tools: [],
    skills: [{
      name: "fixture-skill",
      description: "Fixture skill",
      filePath: "/fixture/SKILL.md",
      baseDir: "/fixture",
      disableModelInvocation: false,
      promptVisible: true,
      invocationMode: "automatic",
      sourceInfo: null,
    }],
    extensions: [{
      status: "loaded",
      path: "/fixture/ext.ts",
      sourceInfo: null,
      registeredTools: [],
      registeredCommands: [],
    }, {
      status: "failed",
      path: "/fixture/failed-ext.ts",
      sourceInfo: null,
      registeredTools: [],
      registeredCommands: [],
      error: "fixture extension failed",
    }],
    mcp: [{
      name: "fixture",
      namespace: "mcp__fixture",
      state: "ready",
      exposure: "direct",
      promptVisible: true,
      tools: { total: 1, active: 1, modelVisible: 1 },
    }, {
      name: "second",
      namespace: "mcp__second",
      state: "failed",
      exposure: "deferred",
      promptVisible: false,
      tools: { total: 0, active: 0, modelVisible: 0 },
    }],
    skillRuntime: {
      baseline,
      activeCount: 1,
      last: {
        status: "settled",
        skillName: "hidden-runtime-skill",
        policyKey: "fixture-policy",
        baselineBefore: baseline,
        baselineAfter: baseline,
        baselineUnchanged: true,
        observedAt: "2026-01-01T00:00:00.000Z",
      },
    },
    errors: [],
  };
}

function renderInspector(inspection, prompt = "fixture prompt") {
  return renderToStaticMarkup(createElement(I18nProvider, null,
    createElement(SystemPromptInspector, { prompt, inspection })));
}

test("compact counts use K/M/B with at most two decimals", () => {
  assert.equal(formatCompactCount(950, "en-US"), "950");
  assert.equal(formatCompactCount(9_040, "en-US"), "9.04K");
  assert.equal(formatCompactCount(1_200_000, "en-US"), "1.2M");
  assert.equal(formatCompactCount(1_200_000_000, "en-US"), "1.2B");
  assert.equal(formatCompactCount(999_999, "en-US"), "1M");
});

test("system prompt inspector compacts character counts", async () => {
  const inspection = inspectionWithCost();
  inspection.systemPrompt.characters = 39_228;
  inspection.contextSources = [{
    kind: "agent-file",
    path: "/fixture/AGENTS.md",
    characters: 4_008,
    inSystemPrompt: true,
    promptRange: { startLine: 1, endLine: 2 },
  }];
  const html = renderInspector(inspection);
  assert.match(html, /39\.23K chars/);
  assert.doesNotMatch(html, /39,228 chars/);
  const source = await readFile(new URL("./SystemPromptInspector.tsx", import.meta.url), "utf8");
  assert.match(source, /formatCompactCount\(item\.promptCharacters \?\? item\.characters \?\? 0, locale\)/);
  assert.equal(formatCompactCount(4_008, "en-US"), "4.01K");
});

test("system prompt inspector renders runtime evidence tabs and prompt metadata", async () => {
  const html = renderInspector(inspectionWithCost());
  for (const label of ["Runtime snapshot", "AgentSession snapshot", "System prompt", "Context sources", "Tool capabilities", "Skills", "Extensions", "MCP", "Copy original"]) {
    assert.ok(html.includes(label), label);
  }
  assert.equal((html.match(/role="tab"/g) ?? []).length, 6);
  assert.match(html, /role="tablist"/);
  assert.match(html, /role="tabpanel"/);
  assert.match(html, /fixture prompt/);
  assert.match(html, /Harness ≈ 20 tokens/);
  assert.match(html, /data-harness-breakdown="true"/);
  assert.match(html, /Every request/);
  assert.match(html, /Hide details ▴/);
  assert.match(html, /Other AGENTS\.md files/);
  assert.match(html, /reader/);
  assert.doesNotMatch(html, /Tools not sent initially/);
  assert.match(html, /1\/1/);
  assert.match(html, />Extensions<span[^>]*>2<\/span>/);
  assert.match(html, />MCP<span[^>]*>2<\/span>/);
  assert.doesNotMatch(html, />Extensions<span[^>]*>2\/2<\/span>/);
  assert.doesNotMatch(html, />MCP<span[^>]*>2\/2<\/span>/);
  assert.doesNotMatch(html, /Reader estimate, no Provider wire/);

  const source = await readFile(new URL("./SystemPromptInspector.tsx", import.meta.url), "utf8");
  assert.match(source, /displayInspection\?\.contextSources/);
  assert.match(source, /displayInspection\?\.tools/);
  assert.match(source, /displayInspection\?\.skills/);
  assert.match(source, /displayInspection\?\.extensions/);
  assert.match(source, /displayInspection\?\.mcp/);
  assert.doesNotMatch(source, /loadedExtensions|readyMcp/);
  assert.match(source, /harnessContext/);
  assert.match(source, /HarnessComposition/);
  assert.match(source, /deliveryOnDemand/);
  assert.doesNotMatch(source, /inspection\.evidence\.note/);
  assert.match(source, /gridTemplateColumns: "minmax\(0, 1fr\) max-content auto"/);
  assert.doesNotMatch(source, /HARNESS_ORIGIN_COLUMN_WIDTH|0 0 104px/);
  assert.match(source, /height: "100%", maxHeight: "100%"/);
  assert.match(source, /flex: "0 0 auto"/);
  assert.match(source, /flex: "1 1 auto"/);
  assert.match(source, /system\.inspection\.filterInPrompt/);
  assert.match(source, /system\.inspection\.filterExplicitOnly/);
  assert.match(source, /system\.inspection\.filterNotInPrompt/);
  assert.match(source, /system\.inspection\.filterActive/);
  assert.doesNotMatch(source, /system\.inspection\.filterPromptListed/);
  assert.doesNotMatch(source, /system\.inspection\.promptNotListed/);
  assert.match(source, /system\.inspection\.filterInactive/);
  assert.match(source, /system\.inspection\.expandDesc/);
  assert.match(source, /system\.inspection\.filterLoaded/);
  assert.match(source, /system\.inspection\.filterFailed/);
  assert.match(source, /filteredSkills\.map/);
  assert.match(source, /filteredTools\.map/);
  assert.match(source, /filteredExtensions\.map/);
  assert.match(source, /filteredContextSources\.map/);
  assert.match(source, /RuntimeSourceTags/);
  assert.doesNotMatch(source, /provider cache hit|cache hit/i);
  assert.match(source, /extensionDisplayName/);
  assert.match(source, /system\.inspection\.scopeProject/);
  assert.doesNotMatch(source, /<strong[^>]*>\{item\.path\}<\/strong>/);
});

test("system prompt inspector omits cost and skill diagnostics from populated snapshots", () => {
  for (const status of ["calculated", "unavailable"]) {
    const html = renderInspector(inspectionWithCost(status));
    assert.match(html, /fixture prompt/);
    assert.doesNotMatch(html, /fixture-provider|fixture-model|estimated input cost|current model pricing unavailable|Estimated at about 4 characters/);
    assert.doesNotMatch(html, /skill-runtime-evidence|providerRequestCaptured=false|Reader local baseline|hidden-runtime-skill|Dynamic calls pending/);
  }
});

test("system prompt inspector retains loading and partial-error states", () => {
  assert.match(renderInspector(null, null), /System prompt has not loaded yet/);
  const inspection = inspectionWithCost();
  inspection.errors = ["fixture evidence unavailable"];
  const html = renderInspector(inspection);
  assert.match(html, /role="alert"/);
  assert.match(html, /fixture evidence unavailable/);
  assert.match(html, /fixture prompt/);
});

test("AppShell renders the inspector instead of reconstructing prompt evidence", async () => {
  const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  assert.match(source, /<SystemPromptInspector/);
  assert.match(source, /inspection=\{runtimeInspection\}/);
  assert.match(source, /onRuntimeInspectionChange=\{handleRuntimeInspectionChange\}/);
});

test("system prompt loading survives session-owner resets and runs from one handler", async () => {
  const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  const toggleStart = source.indexOf("const toggleTopPanel");
  const systemToggleStart = source.indexOf("const handleSystemInfoToggle", toggleStart);
  const toggleSource = source.slice(toggleStart, systemToggleStart);
  assert.doesNotMatch(toggleSource, /systemPromptLoaderRef\.current/);
  const ownerResetSource = source.slice(source.indexOf("const activeSystemOwnerKey"), source.indexOf("// While restoring initial session"));
  assert.doesNotMatch(ownerResetSource, /systemPromptLoaderRef\.current = null/);
});

test("runtime inspector keeps complete tool evidence behind the single system entry", async () => {
  const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  const inspector = await readFile(new URL("./SystemPromptInspector.tsx", import.meta.url), "utf8");
  assert.match(inspector, /parameters/);
  assert.match(inspector, /description/);
  assert.match(inspector, /promptGuidelines/);
  assert.match(appShell, /activeTopPanel === "system"[\s\S]*?<SystemPromptInspector/);
  assert.doesNotMatch(appShell, /handleSystemInfoToggle\("tools"/);
  assert.doesNotMatch(appShell, /ToolDefinitionsPanel/);
});

test("harness breakdown formats source names cleanly, sorts largest first, and folds long tails", () => {
  const inspection = inspectionWithCost();
  inspection.harnessContext = {
    characters: 87_360,
    estimatedTokens: 21_840,
    toolDefinitions: { count: 34, characters: 52_840, estimatedTokens: 13_210 },
    components: [
      { id: "system-prompt", group: "system-prompt", delivery: "every-request", additive: true, characters: 34_560, estimatedTokens: 8_640, count: 1 },
      { id: "tool-declarations", group: "tool-declarations", delivery: "every-request", additive: true, characters: 52_840, estimatedTokens: 13_210, count: 34 },
      { id: "prompt:mcp", group: "system-prompt", delivery: "every-request", additive: false, characters: 352, estimatedTokens: 88, count: 1 },
      { id: "prompt:agent-files", group: "system-prompt", delivery: "every-request", additive: false, characters: 6_320, estimatedTokens: 1_580, count: 1, source: "global" },
      { id: "prompt:agent-files", group: "system-prompt", delivery: "every-request", additive: false, characters: 5_320, estimatedTokens: 1_330, count: 1, source: "project" },
      { id: "prompt:skills", group: "system-prompt", delivery: "every-request", additive: false, characters: 8_480, estimatedTokens: 2_120, count: 18 },
      { id: "prompt:rules", group: "system-prompt", delivery: "every-request", additive: false, characters: 5_400, estimatedTokens: 1_350, count: 1 },
      { id: "prompt:tool-catalog", group: "system-prompt", delivery: "every-request", additive: false, characters: 3_312, estimatedTokens: 828, count: 1 },
      { id: "prompt:section", group: "system-prompt", delivery: "every-request", additive: false, characters: 2_800, estimatedTokens: 700, count: 1, source: "ponytail" },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 316, estimatedTokens: 79, count: 1, source: "npm:pi-web-access@0.49.0", tools: ["web_enable"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 3_904, estimatedTokens: 976, count: 4, source: "builtin", tools: ["read", "edit", "write"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 11_600, estimatedTokens: 2_900, count: 2, source: "inline:pi-web-session-control", tools: ["session_control_enable", "session_control"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 3_040, estimatedTokens: 760, count: 1, source: "builtin:codemode", tools: ["codemode"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 19_600, estimatedTokens: 4_900, count: 13, source: "npm:pi-lens@4.6.2", tools: ["lens_diagnostics", "symbol_search", "module_report"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 3_764, estimatedTokens: 941, count: 1, source: "npm:@juicesharp/rpiv-ask-user-question@2.16.0", tools: ["ask_user_question"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 3_308, estimatedTokens: 827, count: 5, source: "npm:@hypabolic/pi-hypa@1.2.0", tools: ["hypa_shell", "hypa_read"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 392, estimatedTokens: 98, count: 1, source: "~/.pi/agent/packages/pi-memory-honcho", tools: ["honcho_enable"] },
      { id: "tool:serialization:initial", group: "tool-declarations", delivery: "every-request", additive: false, characters: 36, estimatedTokens: 9, count: 34 },
    ],
  };
  const html = renderInspector(inspection);
  assert.match(html, /Pi core tools/);
  assert.match(html, /read, edit, write/);
  assert.match(html, /Session control/);
  assert.match(html, /session_control_enable \+1/);
  assert.match(html, /Behavior &amp; tool rules/);
  assert.match(html, /Global AGENTS\.md/);
  assert.match(html, /Project AGENTS\.md/);
  assert.match(html, /Pi assembly/);
  assert.match(html, /data-harness-origin-slot="true"/);
  const piLensStart = html.indexOf("pi-lens");
  assert.ok(piLensStart >= 0);
  const inspectorSource = readFileSync(new URL("./SystemPromptInspector.tsx", import.meta.url), "utf8");
  assert.match(inspectorSource, /:\s*\{toolPreview\}/);
  assert.ok(html.indexOf("lens_diagnostics +7", piLensStart) < html.indexOf("Package", piLensStart));
  assert.match(html, /pi-lens/);
  assert.match(html, /rpiv-ask-user-question/);
  assert.doesNotMatch(html, />npm:pi-lens@4\.6\.2</);
  assert.doesNotMatch(html, />npm:@juicesharp\/rpiv-ask-user-question@2\.16\.0</);
  assert.doesNotMatch(html, />~\/\.pi\/agent\/packages\/pi-memory-honcho</);
  assert.match(html, /4 more \(3 tools\)/);
  assert.ok(html.indexOf("Skill list") < html.indexOf("Global AGENTS.md"));
  assert.ok(html.indexOf("Global AGENTS.md") < html.indexOf("Behavior &amp; tool rules"));
  assert.ok(html.indexOf("Behavior &amp; tool rules") < html.indexOf("Project AGENTS.md"));
  const equationStart = html.indexOf(">Every request</span>");
  const equationTotal = html.indexOf("=</span><strong", equationStart);
  assert.ok(equationTotal > html.indexOf("Tool declarations (34)", equationStart));
  assert.ok(html.indexOf("pi-lens") < html.indexOf("Session control"));
  assert.ok(html.indexOf("Session control") < html.indexOf("Pi core tools"));
  assert.ok(html.indexOf("Pi core tools") < html.indexOf("rpiv-ask-user-question"));
});

function installInspectorDom(mobile = false) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://reader.test/" });
  dom.window.matchMedia = (query) => ({
    matches: mobile && query.includes("max-width"),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  return {
    dom,
    restore() {
      for (const [key, descriptor] of Object.entries(previous)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
      dom.window.close();
    },
  };
}

function richHarnessInspection() {
  const inspection = inspectionWithCost();
  inspection.harnessContext = {
    characters: 87_360,
    estimatedTokens: 21_840,
    toolDefinitions: { count: 34, characters: 52_840, estimatedTokens: 13_210 },
    components: [
      { id: "system-prompt", group: "system-prompt", delivery: "every-request", additive: true, characters: 34_560, estimatedTokens: 8_640, count: 1 },
      { id: "tool-declarations", group: "tool-declarations", delivery: "every-request", additive: true, characters: 52_840, estimatedTokens: 13_210, count: 34 },
      { id: "prompt:agent-files", group: "system-prompt", delivery: "every-request", additive: false, characters: 6_320, estimatedTokens: 1_580, count: 1, source: "global" },
      { id: "prompt:agent-files", group: "system-prompt", delivery: "every-request", additive: false, characters: 5_320, estimatedTokens: 1_330, count: 1, source: "project" },
      { id: "prompt:skills", group: "system-prompt", delivery: "every-request", additive: false, characters: 8_480, estimatedTokens: 2_120, count: 18 },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 3_904, estimatedTokens: 976, count: 3, source: "builtin", tools: ["read", "edit", "write"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 14_640, estimatedTokens: 3_660, count: 2, source: "inline:pi-web-session-control", tools: ["session_control_enable", "session_control"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 19_600, estimatedTokens: 4_900, count: 13, source: "npm:pi-lens@4.6.2", tools: ["lens_diagnostics", "symbol_search"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 3_764, estimatedTokens: 941, count: 1, source: "npm:@juicesharp/rpiv-ask-user-question@2.16.0", tools: ["ask_user_question"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 3_308, estimatedTokens: 827, count: 5, source: "npm:@hypabolic/pi-hypa@1.2.0", tools: ["hypa_shell", "hypa_read"] },
      { id: "tool:source", group: "tool-declarations", delivery: "every-request", additive: false, characters: 2_396, estimatedTokens: 599, count: 1, source: "npm:@sting8k/pi-vcc@0.13.1", tools: ["vcc_recall"] },
      { id: "tool:serialization:initial", group: "tool-declarations", delivery: "every-request", additive: false, characters: 36, estimatedTokens: 9, count: 34 },
    ],
  };
  return inspection;
}

test("harness breakdown supports desktop tail expand, header collapse, mobile default collapse, and context tab labels", async () => {
  const desktopEnv = installInspectorDom(false);
  const desktopContainer = desktopEnv.dom.window.document.getElementById("root");
  const desktopRoot = createRoot(desktopContainer);
  try {
    await React.act(async () => desktopRoot.render(
      React.createElement(I18nProvider, null,
        React.createElement(SystemPromptInspector, { prompt: "fixture prompt", inspection: richHarnessInspection() }),
      ),
    ));
    const breakdown = desktopContainer.querySelector("[data-harness-breakdown]");
    assert.ok(breakdown);
    const columns = breakdown.querySelector("[data-harness-columns]");
    assert.ok(columns);
    assert.equal(columns.style.display, "grid");
    assert.match(columns.style.gridTemplateColumns, /^repeat\(2, minmax\(0(?:px)?, 1fr\)\)$/);
    assert.equal(columns.style.columnGap, "clamp(40px, 3.5vw, 68px)");
    assert.equal(columns.querySelector("[data-harness-divider]")?.style.display, "block");
    const originSlots = [...breakdown.querySelectorAll("[data-harness-origin-slot]")];
    assert.ok(originSlots.length > 0);
    assert.equal(originSlots[0].style.justifyContent, "flex-start");
    assert.equal(originSlots[0].style.flex, "");
    const originGrid = originSlots[0].parentElement?.parentElement;
    assert.ok(originGrid);
    assert.equal(originGrid.style.display, "grid");
    assert.match(originGrid.style.gridTemplateColumns, /^minmax\(0(?:px)?, 1fr\) max-content auto$/);
    const toggleBtn = [...breakdown.querySelectorAll("button")].find((btn) => btn.textContent.includes("Hide details"));
    assert.ok(toggleBtn);
    assert.equal(toggleBtn.getAttribute("aria-expanded"), "true");

    const moreBtn = [...breakdown.querySelectorAll("button")].find((btn) => btn.textContent.includes("2 more"));
    assert.ok(moreBtn);
    assert.doesNotMatch(breakdown.textContent, /Tool declaration framing/);
    await React.act(async () => moreBtn.click());
    assert.match(breakdown.textContent, /pi-vcc/);
    assert.match(breakdown.textContent, /Tool declaration framing/);
    assert.match(breakdown.textContent, /Show fewer \(2\)/);

    await React.act(async () => toggleBtn.click());
    assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
    assert.match(toggleBtn.textContent, /Show details/);

    const contextTab = [...desktopContainer.querySelectorAll('[role="tab"]')].find((btn) => btn.textContent.includes("Context sources"));
    assert.ok(contextTab);
    await React.act(async () => contextTab.click());
    const tabpanel = desktopContainer.querySelector('[role="tabpanel"]');
    assert.match(tabpanel.textContent, /Tool source · pi-lens/);
    assert.match(tabpanel.textContent, /Tool source · Pi core tools/);
    assert.match(tabpanel.textContent, /Tool source · Session control/);
    assert.doesNotMatch(tabpanel.textContent, /npm:pi-lens@4\.6\.2/);
  } finally {
    await React.act(async () => desktopRoot.unmount());
    desktopEnv.restore();
  }

  const mobileEnv = installInspectorDom(true);
  const mobileContainer = mobileEnv.dom.window.document.getElementById("root");
  const mobileRoot = createRoot(mobileContainer);
  try {
    await React.act(async () => mobileRoot.render(
      React.createElement(I18nProvider, null,
        React.createElement(SystemPromptInspector, { prompt: "fixture prompt", inspection: richHarnessInspection() }),
      ),
    ));
    const breakdown = mobileContainer.querySelector("[data-harness-breakdown]");
    const toggleBtn = [...breakdown.querySelectorAll("button")].find((btn) => btn.textContent.includes("Show details"));
    assert.ok(toggleBtn);
    assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
    await React.act(async () => toggleBtn.click());
    assert.equal(toggleBtn.getAttribute("aria-expanded"), "true");
    const columns = breakdown.querySelector("[data-harness-columns]");
    assert.ok(columns);
    assert.match(columns.style.gridTemplateColumns, /^minmax\(0(?:px)?, 1fr\)$/);
    assert.equal(columns.querySelector("[data-harness-divider]")?.style.display, "none");
    assert.match(breakdown.textContent, /pi-lens/);
  } finally {
    await React.act(async () => mobileRoot.unmount());
    mobileEnv.restore();
  }
});

test("a single harness group occupies the full width without a divider", () => {
  for (const group of ["system-prompt", "tool-declarations"]) {
    const inspection = richHarnessInspection();
    inspection.harnessContext.components = inspection.harnessContext.components.filter((item) => item.group === group);
    const dom = new JSDOM(renderInspector(inspection));
    try {
      const columns = dom.window.document.querySelector("[data-harness-columns]");
      assert.ok(columns);
      assert.match(columns.style.gridTemplateColumns, /^minmax\(0(?:px)?, 1fr\)$/);
      assert.equal(columns.querySelector("[data-harness-divider]"), null);
    } finally {
      dom.window.close();
    }
  }
});

test("system prompt inspector header omits estimated cost and baseline SHA in rendered output per user request", async () => {
  const inspector = await readFile(new URL("./SystemPromptInspector.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(inspector, /estimatedInputCost && \(/);
  assert.doesNotMatch(inspector, /SkillRuntimeEvidencePanel evidence/);
});
