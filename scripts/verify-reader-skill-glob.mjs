import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function run(buildArg = ".next") {
  const build = resolve(buildArg);
  const home = mkdtempSync(join(tmpdir(), "pi-web-build-skill-glob-"));
  console.log(JSON.stringify({ resource: home, purpose: "compiled Skill glob fixture", cleanup: "finally" }));
  try {
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("PI_") || /(?:TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i.test(name)) delete process.env[name];
    }
    const agentDir = join(home, "agent");
    const cwd = join(home, "project");
    Object.assign(process.env, {
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"),
      XDG_CACHE_HOME: join(home, "cache"), XDG_DATA_HOME: join(home, "data"), PI_CODING_AGENT_DIR: agentDir,
    });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    const settingsPath = join(cwd, ".pi", "settings.json");
    const globalSettingsPath = join(agentDir, "settings.json");
    const safe = join(cwd, ".agents", "skills", "ai-tool-update", "SKILL.md");
    const pdf = join(cwd, ".agents", "skills", "pdf", "SKILL.md");
    for (const [file, name] of [[safe, "ai-tool-update"], [pdf, "pdf"]]) {
      mkdirSync(resolve(file, ".."), { recursive: true });
      writeFileSync(file, `---\nname: ${name}\ndescription: test fixture\n---\n`);
    }
    writeFileSync(settingsPath, JSON.stringify({ skills: ["!**/pdf"], untouched: true }));
    writeFileSync(globalSettingsPath, "{}");
    const globalBefore = readFileSync(globalSettingsPath, "utf8");
    const { ProjectTrustStore } = await import("@earendil-works/pi-coding-agent");
    new ProjectTrustStore(agentDir).set(cwd, true);

    const require = createRequire(import.meta.url);
    const { routeModule } = require(join(build, "server/app/api/skills/route.js"));
    await routeModule.ensureUserland();
    const { PATCH } = routeModule.userland;
    const request = (filePath, state) => new Request("http://localhost/api/skills", {
      method: "PATCH",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ action: "set_skill_group", cwd, viewScope: "project", state, items: [{ filePath }] }),
    });
    for (const state of ["explicit-only", "automatic"]) {
      const response = await PATCH(request(safe, state));
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.skills.find((skill) => skill.filePath === safe)?.policy.invocationMode, state);
      const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
      assert.ok(settings.skills.includes("!**/pdf"));
      assert.equal(settings.untouched, true);
    }
    const beforeMatchedChange = readFileSync(settingsPath, "utf8");
    const response = await PATCH(request(pdf, "automatic"));
    const result = await response.json();
    assert.equal(response.status, 500, JSON.stringify(result));
    assert.match(result.error, /cannot safely change an ambiguous legacy resource glob/i);
    assert.equal(readFileSync(settingsPath, "utf8"), beforeMatchedChange);
    assert.equal(readFileSync(globalSettingsPath, "utf8"), globalBefore);
    return { compiledSkillGlob: "switch-and-protection-passed" };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await run(process.argv[2] || ".next")));
}
