import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "reader-antigravity-catalog-"));
const script = join(root, "agy-fixture");
const raw = [
  "gemini-3.8-flash-high Gemini 3.8 Flash (High)",
  "gemini-3.8-flash-medium Gemini 3.8 Flash (Medium)",
  "gemini-3.1-pro-high Gemini 3.1 Pro (High)",
  "claude-sonnet-5-5-low Claude Sonnet 5.5 (Low)",
  "claude-sonnet-5-5-high Claude Sonnet 5.5 (High)",
  "gpt-oss-120b-high retired",
  "Fetching models…",
].join("\n");
await writeFile(script, `#!/usr/bin/env node\nif (process.argv[2] !== "models") process.exit(2);\nprocess.stdout.write(${JSON.stringify(raw)});\n`);
await chmod(script, 0o755);

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  isAntigravityProvider,
  parseAntigravityModels,
  refreshAntigravityModelCatalog,
} = await jiti.import("./antigravity-model-catalog.ts");

after(() => rm(root, { recursive: true, force: true }));

test("parses agy's two-column catalog and keeps the bridge's effort rules", () => {
  const models = parseAntigravityModels(raw);
  assert.deepEqual(models.map((model) => model.id), [
    "gemini-3-8-flash",
    "gemini-3-1-pro-high",
    "claude-sonnet-5-5",
  ]);
  assert.deepEqual(models[0].efforts, ["medium", "high"]);
  assert.equal(models[1].thinkingLevelMap, undefined);
  assert.equal(models.some((model) => model.id.startsWith("gpt-oss")), false);
});

test("recognizes only the installed Antigravity bridge provider", () => {
  assert.equal(isAntigravityProvider("antigravity", [{ api: "agy-bridge", baseUrl: "agy-bridge://antigravity" }]), true);
  assert.equal(isAntigravityProvider("fixture", [{ api: "agy-bridge", baseUrl: "agy-bridge://antigravity" }]), false);
  assert.equal(isAntigravityProvider("antigravity", [{ api: "openai-completions", baseUrl: "https://example.invalid/v1" }]), false);
});

test("refreshes the bridge cache without contacting a model API", async () => {
  const cachePath = join(root, "agent", "antigravity-bridge", "models-cache.json");
  const currentModels = parseAntigravityModels(raw);
  const first = await refreshAntigravityModelCatalog({ binary: script, cachePath, currentModels });
  assert.deepEqual(first, { completed: true, changed: false });
  assert.equal(JSON.parse(await readFile(cachePath, "utf8")).raw, raw);

  const changed = await refreshAntigravityModelCatalog({
    binary: script,
    cachePath,
    currentModels: currentModels.slice(1),
  });
  assert.deepEqual(changed, { completed: true, changed: true });
});

test("does not overwrite the cache when agy returns no valid models", async () => {
  const cachePath = join(root, "invalid", "models-cache.json");
  const invalidScript = join(root, "agy-invalid");
  await writeFile(invalidScript, "#!/usr/bin/env node\nprocess.stdout.write('not a model list');\n");
  await chmod(invalidScript, 0o755);
  const result = await refreshAntigravityModelCatalog({
    binary: invalidScript,
    cachePath,
    currentModels: [],
  });
  assert.deepEqual(result, { completed: false, changed: false });
  await assert.rejects(readFile(cachePath, "utf8"));
});
