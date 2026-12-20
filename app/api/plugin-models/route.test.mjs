import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import vm from "node:vm";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const require = createRequire(import.meta.url), ts = require("typescript");
const root = await mkdtemp(join(tmpdir(), "reader-plugin-model-route-"));
after(() => rm(root, { recursive: true, force: true }));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const settings = await jiti.import("../../../lib/plugin-model-settings.ts");
const analysisId = "pi-web:skill-trigger-analysis";
const questionAnalysisId = "pi-web:question-analysis";
let analysisModel = null;
let analysisThinking = "auto";
let analysisRevision = "analysis-0";
let analysisMaxRetries = 1;
let questionAnalysisModel = null;
let questionAnalysisThinking = "off";
let questionAnalysisRevision = "question-analysis-0";
let questionAnalysisMaxRetries = 1;
const descriptor = settings.parsePluginModelDescriptor("fixture", {
  version: 1, label: "Fixture", directory: "fixture",
  model: { kind: "reference", paths: ["inference.suggesterModel", "inference.seederModel"], follow: "session-default" },
  thinking: { paths: ["inference.suggesterThinking", "inference.seederThinking"], fallback: "session-default", options: ["session-default", "auto", "off", "low", "high"] },
  speed: { paths: ["inference.suggesterResponseSpeed", "inference.seederResponseSpeed"] },
  retry: { paths: ["inference.suggesterMaxRetries", "inference.seederMaxRetries"], fallback: 1 },
});
let disposed = 0;
const resourceConfig = await jiti.import("../../../lib/resource-config-file.ts");
const mocks = {
  "@/lib/api-types": { SKILL_TRIGGER_ANALYSIS_PLUGIN_ID: analysisId, QUESTION_ANALYSIS_PLUGIN_ID: questionAnalysisId },
  "@/lib/plugin-model-settings": { ...settings, discoverPluginModelSettings: () => [descriptor] },
  "@/lib/skill-trigger-analysis": {
    parseSkillTriggerAnalysisModel(value) {
      if (value === null) return null;
      if (!value || typeof value !== "object" || typeof value.provider !== "string" || typeof value.modelId !== "string") throw new Error("Invalid skill analysis model setting");
      return { provider: value.provider.trim(), modelId: value.modelId.trim() };
    },
    parseSkillTriggerAnalysisThinking(value) {
      if (typeof value !== "string" || !value.trim() || value === "session-default" || value === "mixed") {
        throw new resourceConfig.ResourceSettingsError("invalid_thinking", "Invalid skill analysis thinking level", 400);
      }
      return value.trim();
    },
    async readSkillTriggerAnalysisModelSetting() { return { model: analysisModel, thinking: analysisThinking, fastMode: "default", maxRetries: analysisMaxRetries, revision: analysisRevision }; },
    async writeSkillTriggerAnalysisModelSetting(_agentDir, revision, model, thinking = "auto", _fastMode = "default", maxRetries = 1) {
      if (revision !== analysisRevision) { const error = new Error("Configuration revision changed"); error.status = 409; throw error; }
      analysisModel = model;
      analysisThinking = thinking;
      analysisMaxRetries = maxRetries;
      analysisRevision = `analysis-${Date.now()}`;
      return { model: analysisModel, thinking: analysisThinking, fastMode: "default", maxRetries: analysisMaxRetries, revision: analysisRevision };
    },
  },
  "@/lib/question-analysis-model-settings": {
    parseQuestionAnalysisModel(value) {
      if (value === null) return null;
      if (!value || typeof value !== "object" || typeof value.provider !== "string" || typeof value.modelId !== "string") throw new Error("Invalid question analysis model setting");
      return { provider: value.provider.trim(), modelId: value.modelId.trim() };
    },
    parseQuestionAnalysisThinking(value) {
      if (typeof value !== "string" || !["off", "low", "high", "max"].includes(value)) {
        throw new resourceConfig.ResourceSettingsError("invalid_thinking", "Invalid question analysis thinking level", 400);
      }
      return value;
    },
    async readQuestionAnalysisModelSetting() {
      return { model: questionAnalysisModel, thinking: questionAnalysisThinking, fastMode: "default", maxRetries: questionAnalysisMaxRetries, revision: questionAnalysisRevision };
    },
    async writeQuestionAnalysisModelSetting(_agentDir, revision, model, thinking = "off", _fastMode = "default", maxRetries = 1) {
      if (revision !== questionAnalysisRevision) { const error = new Error("Configuration revision changed"); error.status = 409; throw error; }
      questionAnalysisModel = model;
      questionAnalysisThinking = thinking;
      questionAnalysisMaxRetries = maxRetries;
      questionAnalysisRevision = `question-analysis-${Date.now()}`;
      return { model: questionAnalysisModel, thinking: questionAnalysisThinking, fastMode: "default", maxRetries: questionAnalysisMaxRetries, revision: questionAnalysisRevision };
    },
  },
  "@/lib/resource-config-file": resourceConfig,
  "@/lib/model-retry": await jiti.import("../../../lib/model-retry.ts"),
  "@/lib/fast-mode": await jiti.import("../../../lib/fast-mode.ts"),
  "@/lib/request-security": await jiti.import("../../../lib/request-security.ts"),
  "@/lib/model-runtime": { createModelRuntimeWithExtensions: async () => ({ getAvailable: async () => [
    { provider: "fixture", id: "model", api: "openai-completions", reasoning: true },
    { provider: "fixture", id: "no-reasoning", api: "openai-completions", reasoning: false },
    { provider: "fixture", id: "virtual", api: "pi-virtual", reasoning: true },
    { provider: "openai", id: "gpt-6.2-sol", api: "openai-responses", reasoning: true },
  ] }), disposeModelRuntime: () => { disposed++; } },
  "@earendil-works/pi-coding-agent": { getAgentDir: () => root },
  "@earendil-works/pi-ai": { getSupportedThinkingLevels: (model) => model.reasoning ? ["off", "low", "high", "max"] : ["off"] },
};
const source = await readFile(new URL("./route.ts", import.meta.url), "utf8");
const loaded = { exports: {} };
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  { module: loaded, exports: loaded.exports, require: (name) => mocks[name] ?? require(name), Response, AbortSignal });
const { GET, PUT } = loaded.exports;
const request = (body, headers = {}) => new Request("http://localhost/api/plugin-models", { method: "PUT",
  headers: { Host: "localhost", "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

test("lists and saves the configured plugin once, with explicit concurrency protection", async () => {
  const initial = await (await GET()).json();
  assert.equal(initial.rows.length, 3);
  const row = initial.rows.find((item) => item.id === "fixture");
  assert.ok(row);
  const response = await PUT(request({ id: row.id, revision: row.revision, model: { provider: "fixture", modelId: "model" }, thinking: "low" }));
  assert.equal(response.status, 200);
  const saved = (await response.json()).row;
  assert.deepEqual(saved.model, { provider: "fixture", modelId: "model" });
  const document = JSON.parse(await readFile(join(root, "fixture", "config.json"), "utf8"));
  assert.deepEqual(document.inference, { suggesterModel: "fixture/model", seederModel: "fixture/model", suggesterThinking: "low", seederThinking: "low" });
  const stale = await PUT(request({ id: row.id, revision: row.revision, thinking: "high" }));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "revision_conflict");
  assert.equal(disposed, 2);
});

test("plugin speed is saved independently and unavailable speed is rejected before a write", async () => {
  const row = (await (await GET()).json()).rows.find((item) => item.id === "fixture");
  const send = (revision, patch) => PUT(request({ id: row.id, revision, ...patch }));
  const incompatible = await send(row.revision, { model: { provider: "fixture", modelId: "model" }, fastMode: "ultrafast" });
  assert.equal(incompatible.status, 400);
  const response = await send(row.revision, { model: { provider: "openai", modelId: "gpt-6.2-sol" }, fastMode: "ultrafast" });
  const saved = (await response.json()).row;
  assert.equal(response.status, 200);
  assert.equal(saved.fastMode, "ultrafast");
  assert.equal(saved.thinking, row.thinking);
  const document = JSON.parse(await readFile(join(root, "fixture", "config.json"), "utf8"));
  assert.equal(document.inference.suggesterResponseSpeed, "ultrafast");
  assert.equal(document.inference.seederResponseSpeed, "ultrafast");
  assert.equal((await send(saved.revision, { model: null, fastMode: "default" })).status, 200);
});

test("lists and saves the built-in skill analysis model row", async () => {
  let row = (await (await GET()).json()).rows.find((item) => item.id === analysisId);
  assert.ok(row);
  assert.equal(row.model, null);
  assert.equal(row.thinking, "auto");
  assert.deepEqual(row.thinkingOptions, ["auto"]);
  let response = await PUT(request({ id: row.id, revision: row.revision, model: { provider: "fixture", modelId: "model" } }));
  assert.equal(response.status, 200);
  row = (await response.json()).row;
  assert.deepEqual(row.model, { provider: "fixture", modelId: "model" });
  response = await PUT(request({ id: row.id, revision: row.revision, thinking: "low" }));
  assert.equal(response.status, 200);
  row = (await response.json()).row;
  assert.equal(row.thinking, "low");
  assert.equal((await PUT(request({ id: row.id, revision: row.revision, thinking: "maximum" }))).status, 400);
  response = await PUT(request({ id: row.id, revision: row.revision, maxRetries: 3 }));
  assert.equal(response.status, 200);
  row = (await response.json()).row;
  assert.equal(row.maxRetries, 3);
  response = await PUT(request({ id: row.id, revision: row.revision, model: null }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).row.model, null);
});

test("lists and saves the built-in question analysis model row", async () => {
  let row = (await (await GET()).json()).rows.find((item) => item.id === questionAnalysisId);
  assert.ok(row);
  assert.equal(row.model, null);
  assert.equal(row.thinking, "off");
  assert.deepEqual(row.thinkingOptions, ["off"]);
  let response = await PUT(request({ id: row.id, revision: row.revision, model: { provider: "fixture", modelId: "model" } }));
  assert.equal(response.status, 200);
  row = (await response.json()).row;
  assert.deepEqual(row.model, { provider: "fixture", modelId: "model" });
  response = await PUT(request({ id: row.id, revision: row.revision, thinking: "low" }));
  assert.equal(response.status, 200);
  row = (await response.json()).row;
  assert.equal(row.thinking, "low");
  response = await PUT(request({ id: row.id, revision: row.revision, maxRetries: 2 }));
  assert.equal(response.status, 200);
  row = (await response.json()).row;
  assert.equal(row.maxRetries, 2);
  response = await PUT(request({ id: row.id, revision: row.revision, model: null }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).row.model, null);
});

test("model capabilities allow a concrete level missing from the legacy descriptor", async () => {
  const row = (await (await GET()).json()).rows.find((item) => item.id === "fixture");
  assert.ok(row);
  const response = await PUT(request({ id: row.id, revision: row.revision, model: { provider: "fixture", modelId: "model" }, thinking: "max" }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).row.thinking, "max");
});

test("auto is valid for a non-reasoning model while unsupported explicit levels are rejected", async () => {
  let row = (await (await GET()).json()).rows.find((item) => item.id === "fixture");
  assert.ok(row);
  let response = await PUT(request({ id: row.id, revision: row.revision, model: { provider: "fixture", modelId: "no-reasoning" }, thinking: "auto" }));
  assert.equal(response.status, 200);
  row = (await response.json()).row;
  response = await PUT(request({ id: row.id, revision: row.revision, thinking: "high" }));
  assert.equal(response.status, 400);
  response = await PUT(request({ id: row.id, revision: row.revision, model: { provider: "fixture", modelId: "model" }, thinking: "low" }));
  assert.equal(response.status, 200);
});

test("rejects untrusted, unavailable, virtual, and browser-selected paths", async () => {
  const row = (await (await GET()).json()).rows.find((item) => item.id === "fixture");
  assert.ok(row);
  const before = await readFile(join(root, "fixture", "config.json"), "utf8");
  for (const body of [
    { id: "unknown", revision: row.revision, model: null },
    { id: row.id, revision: row.revision, model: { provider: "fixture", modelId: "virtual" } },
    { id: row.id, revision: row.revision, model: { provider: "missing", modelId: "model" } },
    { id: row.id, revision: row.revision, thinking: "maximum" },
    { id: row.id, revision: row.revision, model: null, path: "/tmp/evil" },
  ]) assert.ok((await PUT(request(body))).status >= 400);
  assert.equal((await PUT(request({ id: row.id, revision: row.revision, model: null }, { Origin: "https://untrusted.invalid" }))).status, 403);
  assert.equal((await PUT(request({ id: row.id, revision: row.revision, model: null }, { "Content-Type": "text/plain" }))).status, 415);
  assert.equal(await readFile(join(root, "fixture", "config.json"), "utf8"), before);
});
