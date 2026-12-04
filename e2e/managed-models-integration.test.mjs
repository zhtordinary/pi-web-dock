import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(userInfo().homedir,
  process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
const { chromium } = await import("playwright");
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const home = await mkdtemp(join(process.env.HOME || tmpdir(), ".reader-managed-models-e2e-"));
const fixture = join(home, "fixture"), agent = join(home, "agent");
const settingsPath = join(agent, "settings.json"), modelsPath = join(agent, "models.json");
console.log(JSON.stringify({ resource: home, purpose: "isolated managed model settings and provider visibility", cleanup: "finally after browser/server exit" }));
let browser, server, serverExited, serverLog = "";
try {
  for (const path of ["app/api/models-config/collapsed-providers", "app/api/auth/providers", "app/api/models/enabled", "app/api/models"]) {
    await mkdir(join(fixture, path), { recursive: true });
  }
  await mkdir(agent);
  await symlink(join(root, "node_modules"), join(fixture, "node_modules"), "dir");
  await writeFile(join(fixture, "package.json"), JSON.stringify({ private: true }));
  await writeFile(join(fixture, "next.config.mjs"), `export default { experimental: { externalDir: true }, webpack(config) { config.resolve.alias['@'] = ${JSON.stringify(root)}; return config; } };\n`);
  await writeFile(join(fixture, "app/layout.tsx"), `import ${JSON.stringify(join(root, "app/settings.css"))};\nexport default function Layout({children}: {children: React.ReactNode}) { return <html><body>{children}</body></html>; }\n`);
  await writeFile(join(fixture, "app/page.tsx"), `"use client";
import { useEffect, useState } from "react";
import { ModelsConfig } from ${JSON.stringify(join(root, "components/ModelsConfig"))};
import { I18nProvider } from ${JSON.stringify(join(root, "hooks/useI18n"))};
import { loadCollapsedProviderNames } from ${JSON.stringify(join(root, "lib/model-visibility-preference"))};
export default function Page() {
  const [ready,setReady] = useState(false);
  useEffect(() => { void loadCollapsedProviderNames().then(() => setReady(true)); }, []);
  return <I18nProvider initialLocale="en">{ready && <ModelsConfig onClose={() => {}} />}</I18nProvider>;
}\n`);
  await writeFile(join(fixture, "app/api/models-config/route.ts"), `export { GET, PUT } from ${JSON.stringify(join(root, "app/api/models-config/route"))};\n`);
  await writeFile(join(fixture, "app/api/models-config/collapsed-providers/route.ts"), `export { GET, PUT, PATCH } from ${JSON.stringify(join(root, "app/api/models-config/collapsed-providers/route"))};\n`);
  const providers = [
    { id: "openai-codex", name: "ChatGPT Plus/Pro", kind: "builtin", enabledCount: 2 },
    { id: "openai", name: "OpenAI", kind: "builtin", enabledCount: 2 },
    { id: "antigravity", name: "Antigravity (agy)", kind: "builtin", enabledCount: 2 },
  ].map((provider) => ({ ...provider, models: ["one", "two", "three"].map((suffix) => ({
    id: `${provider.id}-${suffix}`, name: `${provider.id}-${suffix}`, ref: `${provider.id}/${provider.id}-${suffix}`, enabled: suffix !== "two",
  })) }));
  const settings = JSON.stringify({ enabledModels: ["!{[o]penai/openai-two,@(openai-two)}"], defaultProvider: "gateway", defaultModel: "gateway-one", unrelated: "preserve" });
  const config = { providers: { gateway: { baseUrl: "https://example.invalid/v1", api: "openai-completions", apiKey: "TEST_FIXTURE_KEY", models: [{ id: "gateway-one" }] } }, collapsedProviders: ["not-in-catalog"], unrelated: "preserve" };
  await writeFile(settingsPath, settings);
  await writeFile(modelsPath, JSON.stringify(config));
  const view = { allEnabled: false, patterns: JSON.parse(settings).enabledModels, stalePatterns: [], enabledTotal: 7, availableTotal: 10, providers: [...providers, { id: "gateway", name: "gateway", kind: "custom", enabledCount: 1, models: [{ id: "gateway-one", name: "gateway-one", ref: "gateway/gateway-one", enabled: true }] }], scope: "global", settingsPath: "settings.json", editable: true };
  const auth = { oauthProviders: [{ id: "openai-codex", name: "ChatGPT Plus/Pro", usesCallbackServer: false, loggedIn: true }], apiKeyProviders: [
    { id: "openai", displayName: "OpenAI", configured: true, modelCount: 3 },
    { id: "antigravity", displayName: "Antigravity (agy)", configured: true, modelCount: 3 },
  ] };
  await writeFile(join(fixture, "app/api/auth/providers/route.ts"), `export async function GET() { return Response.json(${JSON.stringify(auth)}); }\n`);
  await writeFile(join(fixture, "app/api/models/enabled/route.ts"), `export async function GET() { return Response.json(${JSON.stringify(view)}); }\nexport async function PUT() { return Response.json({error:"unexpected settings write"},{status:500}); }\n`);
  await writeFile(join(fixture, "app/api/models/route.ts"), `export async function GET() { return Response.json({modelList:[],thinkingLevels:{}}); }\n`);
  const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening");
  const port = probe.address().port; await new Promise((resolve) => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "dev", "--webpack", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: fixture,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverExited = once(server, "exit");
  console.log(JSON.stringify({ ownedServerPid: server.pid, cwd: fixture, port }));
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => { serverLog = (serverLog + chunk).slice(-12000); });
  const deadline = Date.now() + 90000;
  while (!(await fetch(base, { signal: AbortSignal.timeout(10000) }).catch(() => null))?.ok) {
    if (server.exitCode !== null || Date.now() > deadline) throw new Error(`Fixture server unavailable: ${serverLog}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1200, height: 900 } });
  const page = await context.newPage(); page.setDefaultTimeout(20000);
  const settingsWrites = [], visibilityWrites = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (["GET", "HEAD"].includes(request.method())) return;
    if (path === "/api/models/enabled") settingsWrites.push(request.url());
    if (path === "/api/models-config/collapsed-providers") visibilityWrites.push([request.method(), request.postDataJSON()]);
  });
  await page.goto(base, { waitUntil: "domcontentloaded" });
  const row = (name) => page.getByText(name, { exact: true }).first().locator("..");
  const rows = page.locator(".enabled-models-row");
  const names = () => rows.locator(".enabled-models-row-name").allTextContents();
  for (const [label, id] of [["ChatGPT Plus/Pro", "openai-codex"], ["OpenAI", "openai"], ["Antigravity (agy)", "antigravity"]]) {
    await row(label).click();
    await page.getByRole("button", { name: `Reorder ${id}-one` }).waitFor();
    assert.deepEqual(await names(), [`${id}-one`, `${id}-three`, `${id}-two`]);
    if (id !== "openai-codex") assert.equal(await page.getByRole("button", { name: "Refresh and import" }).count(), 1);
    await page.getByRole("switch", { name: `Show ${id}-two in the model selector` }).click();
    assert.deepEqual(await names(), [`${id}-one`, `${id}-two`, `${id}-three`]);
    const grip = await page.getByRole("button", { name: `Reorder ${id}-three` }).boundingBox();
    const target = await rows.first().boundingBox();
    assert.ok(grip && target);
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width / 2, target.y + target.height * 0.75, { steps: 12 });
    assert.equal(await rows.first().getAttribute("data-subscription-drop"), "before");
    await page.mouse.up();
    assert.deepEqual(await names(), [`${id}-three`, `${id}-one`, `${id}-two`]);
  }
  assert.deepEqual(settingsWrites, []);
  assert.deepEqual(visibilityWrites, []);
  assert.equal(await readFile(modelsPath, "utf8"), JSON.stringify(config));
  await page.locator(".settings-form-footer").getByRole("button", { name: "Save", exact: true }).click();
  await page.locator(".settings-form-footer").getByText("Saved", { exact: true }).waitFor();
  assert.equal(await readFile(settingsPath, "utf8"), settings);
  const saved = JSON.parse(await readFile(modelsPath, "utf8"));
  assert.deepEqual(saved.providers, config.providers);
  assert.deepEqual(saved.collapsedProviders, config.collapsedProviders);
  assert.equal(saved.unrelated, "preserve");
  for (const id of ["openai-codex", "openai", "antigravity"]) {
    assert.deepEqual(saved.subscriptionModels[id], { disabled: [], order: [`${id}-three`, `${id}-one`, `${id}-two`] });
  }
  await page.reload({ waitUntil: "domcontentloaded" });
  for (const [label, id] of [["ChatGPT Plus/Pro", "openai-codex"], ["OpenAI", "openai"], ["Antigravity (agy)", "antigravity"]]) {
    await row(label).click();
    await page.getByRole("button", { name: `Reorder ${id}-three` }).waitFor();
    assert.deepEqual(await names(), [`${id}-three`, `${id}-one`, `${id}-two`]);
  }
  assert.deepEqual(visibilityWrites, []);
  const remote = await page.request.patch(`${base}/api/models-config/collapsed-providers`, {
    data: { provider: "gateway", hidden: true },
  });
  assert.equal(remote.status(), 200);
  await row("OpenAI").getByRole("button", { name: "Hide provider models" }).click();
  await page.waitForFunction(async () => {
    const names = (await (await fetch("/api/models-config/collapsed-providers")).json()).collapsedProviders;
    return names.includes("openai") && names.includes("gateway");
  });
  const showHidden = page.getByRole("button", { name: "Show hidden providers" });
  assert.equal(await showHidden.isEnabled(), true);
  await row("OpenAI").waitFor({ state: "detached" });
  assert.deepEqual(JSON.parse(await readFile(modelsPath, "utf8")).collapsedProviders, ["not-in-catalog", "gateway", "openai"]);
  assert.deepEqual(visibilityWrites, [["PATCH", { provider: "openai", hidden: true }]]);
  await row("Antigravity (agy)").click();
  await page.getByRole("switch", { name: "Show antigravity-one in the model selector" }).click();
  await page.locator(".settings-form-footer").getByRole("button", { name: "Save", exact: true }).click();
  await page.locator(".settings-form-footer").getByText("Saved", { exact: true }).waitFor();
  const afterSecondSave = JSON.parse(await readFile(modelsPath, "utf8"));
  assert.deepEqual(afterSecondSave.collapsedProviders, ["not-in-catalog", "gateway", "openai"]);
  assert.deepEqual(afterSecondSave.subscriptionModels.antigravity, { disabled: ["antigravity-one"], order: saved.subscriptionModels.antigravity.order });
  assert.deepEqual(afterSecondSave.subscriptionModels["openai-codex"], saved.subscriptionModels["openai-codex"]);
  assert.deepEqual(afterSecondSave.subscriptionModels.openai, saved.subscriptionModels.openai);
  assert.deepEqual(afterSecondSave.providers, config.providers);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Show hidden providers" }).click();
  await row("OpenAI").getByRole("button", { name: "Show provider models" }).click();
  await page.waitForFunction(async () => !(await (await fetch("/api/models-config/collapsed-providers")).json()).collapsedProviders.includes("openai"));
  assert.deepEqual(JSON.parse(await readFile(modelsPath, "utf8")).collapsedProviders, ["not-in-catalog", "gateway"]);
  await page.route("**/api/models-config/collapsed-providers", async (route) => {
    if (route.request().method() === "PATCH") await route.fulfill({ status: 503, json: { error: "fixture unavailable" } });
    else await route.continue();
  });
  await row("Antigravity (agy)").getByRole("button", { name: "Hide provider models" }).click();
  await page.getByText("Provider visibility could not be confirmed. Refresh the page before retrying.").waitFor();
  assert.equal(await row("Antigravity (agy)").isVisible(), true);
  const persistedAfterActions = await readFile(modelsPath, "utf8");
  assert.deepEqual(JSON.parse(persistedAfterActions).collapsedProviders, ["not-in-catalog", "gateway"]);
  const sentBeforeOpening = visibilityWrites.length;
  await page.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.id = "visibility-frame";
    frame.width = "1100";
    frame.height = "800";
    frame.src = "/";
    document.body.append(frame);
  });
  const frame = page.frameLocator("#visibility-frame");
  const embeddedVisibility = frame.getByRole("button", { name: "Show hidden providers" });
  await embeddedVisibility.and(frame.locator("button:enabled")).waitFor();
  await page.evaluate(() => document.querySelector("#visibility-frame").contentWindow.postMessage({
    type: "pi-web:models-config-collapsed-providers-sync", providers: [], fromParent: true,
  }, location.origin));
  await embeddedVisibility.and(frame.locator("button:disabled")).waitFor();
  assert.equal(await readFile(modelsPath, "utf8"), persistedAfterActions);
  assert.equal(visibilityWrites.length, sentBeforeOpening);
  assert.equal(await readFile(settingsPath, "utf8"), settings);
  assert.deepEqual(settingsWrites, []);
  await context.close();
  console.log(JSON.stringify({ result: "all managed providers, draft/save/reload, both files, and provider hide/show verified" }));
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    const timeout = setTimeout(() => server.kill("SIGKILL"), 10000); timeout.unref();
    try { await serverExited; } finally { clearTimeout(timeout); }
  }
  await rm(home, { recursive: true });
  console.log(JSON.stringify({ cleanedFixtureHome: home, serverExited: !server || server.exitCode !== null || server.signalCode !== null }));
}
