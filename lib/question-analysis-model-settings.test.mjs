import assert from "node:assert/strict";
import { readFile, rm, mkdtemp, writeFile } from "node:fs/promises";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  parseQuestionAnalysisModel,
  parseQuestionAnalysisThinking,
  readQuestionAnalysisModelSetting,
  writeQuestionAnalysisModelSetting,
} = await jiti.import("./question-analysis-model-settings.ts");

test("stores question analysis settings without replacing unrelated settings", async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-web-question-analysis-settings-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultModel: "keep", unrelated: true }));

  const initial = await readQuestionAnalysisModelSetting(agentDir);
  assert.equal(initial.model, null);
  assert.equal(initial.thinking, "off");
  assert.equal(initial.fastMode, "default");

  const saved = await writeQuestionAnalysisModelSetting(agentDir, initial.revision, { provider: "fixture", modelId: "analysis" }, "high");
  assert.deepEqual(saved.model, { provider: "fixture", modelId: "analysis" });
  assert.equal(saved.thinking, "high");
  assert.deepEqual(JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")), {
    defaultModel: "keep",
    unrelated: true,
    piWebQuestionAnalysisModel: { provider: "fixture", modelId: "analysis" },
    piWebQuestionAnalysisThinking: "high",
  });

  await assert.rejects(
    writeQuestionAnalysisModelSetting(agentDir, initial.revision, null),
    /Configuration revision changed/,
  );
  const cleared = await writeQuestionAnalysisModelSetting(agentDir, saved.revision, null);
  assert.equal(cleared.model, null);
  assert.equal(cleared.thinking, "off");
  assert.deepEqual(JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")), { defaultModel: "keep", unrelated: true });
});

test("validates model and thinking settings", () => {
  assert.deepEqual(parseQuestionAnalysisModel({ provider: " fixture ", modelId: " analysis " }), { provider: "fixture", modelId: "analysis" });
  assert.equal(parseQuestionAnalysisThinking("max"), "max");
  assert.throws(() => parseQuestionAnalysisModel({ provider: "fixture", modelId: "\n" }), /Invalid question analysis model setting/);
  assert.throws(() => parseQuestionAnalysisThinking("auto"), /Invalid question analysis thinking level/);
});
