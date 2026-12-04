import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createJiti } from "jiti";
import { ProjectTrustStore, SettingsManager } from "@earendil-works/pi-coding-agent";

const root = await mkdtemp(join(tmpdir(), "reader-settings-recovery-"));
const previous = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = root;
test.after(async () => {
  if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previous;
  await rm(root, { recursive: true, force: true });
});
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const cache = await jiti.import("../app/api/cache-miss-notices/route.ts");
const compaction = await jiti.import("../app/api/settings/compaction/route.ts");
const skillRoute = await jiti.import("../app/api/skills/route.ts");
const apiKeyRoute = await jiti.import("../app/api/auth/api-key/[provider]/route.ts");
const { writePiSubagentOverride } = await jiti.import("./pi-subagent-settings.ts");
const managed = await jiti.import("./reader-control-plane-settings.ts");
const { prepareLegacySettingsProjection, getProjectTopLevelOverride } = await jiti.import("./project-resource-policy.ts");
const { loadSkillsWithInstallInfo } = await jiti.import("./skills-service.ts");
const path = join(root, "settings.json");
const put = (url, body) => new Request(`http://localhost${url}`, {
  method: "PUT", headers: { host: "localhost", "Content-Type": "application/json" }, body: JSON.stringify(body),
});

test("settings routes and subagent overrides save without dropping unrelated fields", async () => {
  await writeFile(path, '{"keep":"fixture","compaction":{"enabled":true}}\n');
  for (const response of [
    await cache.PUT(put("/api/cache-miss-notices", { enabled: true })),
    await compaction.PUT(put("/api/settings/compaction", { enabled: false })),
  ]) assert.equal(response.status, 200, await response.text());
  assert.deepEqual(writePiSubagentOverride("fixture", { model: "synthetic/model" }, root), { model: "synthetic/model" });
  const settings = JSON.parse(await readFile(path, "utf8"));
  assert.equal(settings.keep, "fixture");
  assert.equal(settings.notices.cacheMisses, true);
  assert.equal(settings.compaction.enabled, false);
  assert.equal(settings.subagents.agentOverrides.fixture.model, "synthetic/model");
});

test("credential removal reports incomplete settings cleanup without changing settings", async () => {
  const original = '{"invalid":';
  const authPath = join(root, "auth.json");
  await writeFile(path, original);
  await writeFile(authPath, JSON.stringify({ fixture: { type: "api_key", key: "synthetic-only" } }));
  const response = await apiKeyRoute.DELETE(new Request("http://localhost/api/auth/api-key/fixture", { method: "DELETE" }), { params: Promise.resolve({ provider: "fixture" }) });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.success, true);
  assert.equal(result.enabledModelsRemoved, false);
  assert.match(result.warning, /Credential disconnected.*settings could not be updated/);
  assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), {});
  assert.equal(await readFile(path, "utf8"), original);
});

test("cache-miss default request does not create absent settings", async () => {
  await rm(path);
  const response = await cache.PUT(put("/api/cache-miss-notices", { enabled: false }));
  assert.equal(response.status, 200);
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("managed project settings retain authorization and preserve unrelated values", async () => {
  const cwd = join(root, "project");
  const projectPath = join(cwd, ".pi", "settings.json");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(path, '{"keepGlobal":true}');
  await writeFile(projectPath, '{"keepProject":true}');
  new ProjectTrustStore(root).set(cwd, true);
  const target = { area: "tools_settings", scope: "project", cwd };
  const before = await managed.inspectSettings(target);
  const result = await managed.mutateSettings({ ...target, operation: "set_codemode", changes: { codemode: "always" }, expectedRevision: before.revision });
  assert.equal(result.changed, true);
  const project = JSON.parse(await readFile(projectPath, "utf8"));
  assert.equal(project.keepProject, true);
  assert.ok(project.defaultTools.includes("+codemode"));
  assert.equal(await readFile(path, "utf8"), '{"keepGlobal":true}');
});

test("legacy project policy is projected for reads and reloads without saving", async () => {
  const cwd = join(root, "legacy-project");
  const skill = join(cwd, ".pi", "skills", "example", "SKILL.md");
  const projectPath = join(cwd, ".pi", "settings.json");
  await mkdir(join(cwd, ".pi", "skills", "example"), { recursive: true });
  await writeFile(skill, "---\nname: example\ndescription: isolated fixture\n---\n");
  const bytes = JSON.stringify({ keep: true, piWebProjectSkillStates: { [`top-level:${skill}`]: "disabled" } });
  await writeFile(projectPath, bytes);
  new ProjectTrustStore(root).set(cwd, true);
  const manager = SettingsManager.create(cwd, root, { projectTrusted: true });
  await prepareLegacySettingsProjection(manager, cwd);
  for (let i = 0; i < 2; i++) {
    assert.equal(getProjectTopLevelOverride(manager, cwd, "skills", skill), "disabled");
    assert.equal(await readFile(projectPath, "utf8"), bytes);
    await manager.reload();
  }
  const skills = await loadSkillsWithInstallInfo(cwd, "project");
  assert.ok(skills.skills.some((item) => item.filePath === skill));
  const clear = new Request("http://localhost/api/skills", {
    method: "PATCH", headers: { host: "localhost", "Content-Type": "application/json" },
    body: JSON.stringify({ action: "clear_project_resource", cwd, filePath: skill }),
  });
  const response = await skillRoute.PATCH(clear);
  assert.equal(response.status, 200, await response.text());
  await manager.reload();
  assert.equal(getProjectTopLevelOverride(manager, cwd, "skills", skill), "inherit");
  assert.equal(JSON.parse(await readFile(projectPath, "utf8")).keep, true);
});
