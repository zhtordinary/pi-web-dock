import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const packageConfig = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const helper = "scripts/prepare-npm-build.mjs";
const dependencyTraces = [".next/next-server.js.nft.json", ".next/server/app/page.js.nft.json"];

function fixture(t, extra = "") {
  const temporary = mkdtempSync(join(tmpdir(), "reader-npm-privacy-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const root = join(temporary, "private project 雪");
  const home = join(temporary, "private-home");
  mkdirSync(root, { recursive: true });
  mkdirSync(home, { recursive: true });
  const put = (name, data) => {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  };
  const scripts = packageConfig.scripts.prepack ? { prepack: packageConfig.scripts.prepack } : {};
  put("package.json", JSON.stringify({ name: "reader-npm-privacy-fixture", version: "1.0.0", type: "module", files: packageConfig.files, scripts }));
  if (existsSync(join(repo, helper))) {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(join(repo, helper), join(root, helper));
  }
  const resource = join(root, "app", "page.tsx");
  put(".next/BUILD_ID", "fixture-build\n");
  put(".next/diagnostics/build-diagnostics.json", `diagnostic: ${resource}\n`);
  put(".next/trace", `trace: ${resource}\n`);
  put(".next/trace-build", "diagnostic trace\n");
  put(".next/types/app/page.ts", `// ${resource}\n`);
  for (const path of dependencyTraces) put(path, JSON.stringify({ version: 1, files: [join(home, "build-only-file")] }));
  put(".next/required-server-files.json", JSON.stringify({ appDir: root, config: { outputFileTracingRoot: root } }));
  const originalPage = JSON.stringify({ resource, url: pathToFileURL(resource).href, extra: extra === "home" ? join(home, "private-file") : extra });
  put(".next/server/app/page.js", originalPage);
  put(".next/server/app/page_client-reference-manifest.js", JSON.stringify({ clientModules: { [resource]: { id: 1 } } }));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (/(?:TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i.test(key) || /^npm_config_(?:cache|userconfig|globalconfig|ignore_scripts|audit|fund)$/i.test(key)) delete env[key];
  Object.assign(env, { npm_config_cache: join(temporary, "npm-cache"), npm_config_userconfig: join(home, "user-config"), npm_config_globalconfig: join(home, "global-config"), npm_config_ignore_scripts: "false", npm_config_audit: "false", npm_config_fund: "false" });
  const npmArgs = ["pack", "--json", "--pack-destination", temporary];
  const result = process.env.npm_execpath
    ? spawnSync(process.execPath, [process.env.npm_execpath, ...npmArgs], { cwd: root, env, encoding: "utf8", timeout: 60000 })
    : spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", npmArgs, { cwd: root, env, encoding: "utf8", timeout: 60000, shell: process.platform === "win32" });
  return { temporary, root, home, resource, originalPage, result };
}

function packed(f) {
  assert.equal(f.result.status, 0, f.result.stderr);
  const lines = f.result.stdout.split(/\r?\n/);
  const jsonStart = lines.findIndex((line) => line.trim() === "[");
  assert.ok(jsonStart >= 0, `npm pack metadata missing: ${f.result.stdout}`);
  const [pack] = JSON.parse(lines.slice(jsonStart).join("\n"));
  assert.ok(pack.filename && Array.isArray(pack.files));
  return { archive: join(f.temporary, pack.filename), files: new Set(pack.files.map((file) => file.path)) };
}

function archiveText(archive, path) {
  const result = spawnSync("tar", ["-xOzf", archive, `package/${path}`], { encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("npm package excludes build diagnostics, dependency traces and generated types while retaining runtime files", (t) => {
  const f = fixture(t);
  const { files } = packed(f);
  for (const path of [".next/diagnostics/build-diagnostics.json", ".next/trace", ".next/trace-build", ".next/types/app/page.ts", ...dependencyTraces]) assert.equal(files.has(path), false, `${path} is not runtime payload`);
  for (const path of [".next/BUILD_ID", ".next/required-server-files.json", ".next/server/app/page.js", ".next/server/app/page_client-reference-manifest.js"]) assert.ok(files.has(path), `${path} is runtime payload`);
});

test("npm package removes the build root consistently from runtime references", (t) => {
  const f = fixture(t);
  assert.ok(f.originalPage.includes(JSON.stringify(f.resource)), "the fixture must actually contain the private build path before packing");
  const { archive } = packed(f);
  const pageText = archiveText(archive, ".next/server/app/page.js");
  const manifestText = archiveText(archive, ".next/server/app/page_client-reference-manifest.js");
  const requiredText = archiveText(archive, ".next/required-server-files.json");
  for (const text of [pageText, manifestText, requiredText]) assert.ok(!text.includes(JSON.stringify(f.root).slice(1, -1)), "private build root must not be published");
  assert.ok(!pageText.includes(pathToFileURL(f.root).href), "private build file URL must not be published");
  const page = JSON.parse(pageText);
  const manifest = JSON.parse(manifestText);
  const required = JSON.parse(requiredText);
  assert.equal(Object.keys(manifest.clientModules)[0], page.resource, "client and server references must remain identical");
  assert.equal(required.appDir, required.config.outputFileTracingRoot, "required build paths must remain consistent");
});

test("npm pack refuses an unrelated private home path in build output", (t) => {
  const f = fixture(t, "home");
  assert.notEqual(f.result.status, 0, "an unhandled private home path must fail closed");
  assert.match(f.result.stderr, /unmapped private home path/, "rejection must come from the privacy check");
});
