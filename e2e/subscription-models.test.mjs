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
const home = await mkdtemp(join(process.env.HOME || tmpdir(), ".reader-subscription-models-e2e-"));
const fixture = join(home, "fixture"), agent = join(home, "agent");
const settingsPath = join(agent, "settings.json"), modelsPath = join(agent, "models.json");
console.log(JSON.stringify({ resource: home, purpose: "isolated subscription models UI fixture", cleanup: "finally after browser/server exit" }));
let browser, server, serverExited, serverLog = "";
try {
  await mkdir(join(fixture, "app/api/models-config"), { recursive: true });
  await mkdir(agent);
  await symlink(join(root, "node_modules"), join(fixture, "node_modules"), "dir");
  await writeFile(join(fixture, "package.json"), JSON.stringify({ private: true }));
  await writeFile(join(fixture, "next.config.mjs"), `export default { experimental: { externalDir: true }, webpack(config) { config.resolve.alias['@'] = ${JSON.stringify(root)}; return config; } };\n`);
  await writeFile(join(fixture, "app/layout.tsx"), `import ${JSON.stringify(join(root, "app/settings.css"))};\nexport default function Layout({children}: {children: React.ReactNode}) { return <html><body>{children}</body></html>; }\n`);
  await writeFile(join(fixture, "app/page.tsx"), `"use client";
import { useEffect, useState } from "react";
import { SubscriptionModelsSection } from ${JSON.stringify(join(root, "components/SubscriptionModelsSection"))};
import { EnabledModelsSection } from ${JSON.stringify(join(root, "components/EnabledModelsSection"))};
import { I18nProvider } from ${JSON.stringify(join(root, "hooks/useI18n"))};
const provider = { id: "openai-codex", name: "ChatGPT Plus/Pro", kind: "builtin" as const, enabledCount: 2, models: [
  { id: "one", name: "one", ref: "openai-codex/one", enabled: true, contextWindow: 512000, fastModeSupported: true, thinkingLevels: ["low", "high"] },
  { id: "two", name: "two", ref: "openai-codex/two", enabled: false },
  { id: "three", name: "three", ref: "openai-codex/three", enabled: true },
] };
const view = { allEnabled: false, patterns: ["!{[o]penai-codex/two,@(two)}"], stalePatterns: [], enabledTotal: 3, availableTotal: 4, providers: [provider, { id: "other", name: "other", kind: "custom" as const, enabledCount: 1, models: [{ id: "other", name: "other", ref: "other/other", enabled: true }] }], scope: "global" as const, settingsPath: "settings.json", editable: true };
function View() {
  const [config, setConfig] = useState<any>(null);
  const [revision, setRevision] = useState("");
  const [saved, setSaved] = useState(false);
  const [extra, setExtra] = useState(false);
  const [overrides, setOverrides] = useState<Record<string, { contextWindow?: string }>>({});
  useEffect(() => { fetch("/api/models-config").then(async (r) => { setRevision(r.headers.get("etag") ?? ""); setConfig(await r.json()); }); }, []);
  if (!config) return <div>loading</div>;
  const extendedProvider = extra ? { ...provider, models: [...provider.models, ...Array.from({ length: 12 }, (_, index) => ({ id: "extra-" + index, name: "extra-" + index, ref: "openai-codex/extra-" + index, enabled: true }))] } : provider;
  const contextSettings = { overrides, disabled: false, onChange: (id: string, value: string | undefined) => setOverrides((previous) => ({ ...previous, [id]: { contextWindow: value } })), onDefaultsChange: () => {} };
  const controller = { view, loading: false, pending: null, failure: null, refresh: () => {}, setModels: () => {}, setProvider: () => {} } as any;
  return <><button onClick={() => setExtra(true)}>Add test models</button><SubscriptionModelsSection provider={extendedProvider} view={view} contextSettings={contextSettings} settings={{ preferences: config.subscriptionModels ?? {}, disabled: false, onChange: (id, pref) => { setSaved(false); setConfig({ ...config, subscriptionModels: { ...(config.subscriptionModels ?? {}), [id]: pref } }); } }} catalog={{ refreshing: false, note: null, refresh: () => {} }} />
    <button onClick={async () => { const r = await fetch("/api/models-config", { method: "PUT", headers: { "content-type": "application/json", "if-match": revision }, body: JSON.stringify(config) }); if (r.ok) { setRevision(r.headers.get("etag") ?? ""); setSaved(true); } }}>Save</button>{saved && <span>Saved</span>}
    <div data-ordinary-models style={{ width: 320 }}><EnabledModelsSection providerId="openai-codex" controller={controller} contextSettings={contextSettings} /></div></>;
}
export default function Page() { return <I18nProvider initialLocale="en"><View /></I18nProvider>; }
\n`);
  await writeFile(join(fixture, "app/api/models-config/route.ts"), `export { GET, PUT } from ${JSON.stringify(join(root, "app/api/models-config/route"))};\n`);
  const settings = JSON.stringify({ enabledModels: ["!{[o]penai-codex/two,@(two)}"], keep: true });
  await writeFile(settingsPath, settings);
  await writeFile(modelsPath, JSON.stringify({ providers: {} }));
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
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1000, height: 800 }, hasTouch: true });
  const page = await context.newPage(); page.setDefaultTimeout(30000);
  await page.goto(base, { waitUntil: "domcontentloaded" });
  const table = page.locator(".enabled-models-subscription-table");
  const rows = table.locator(".enabled-models-subscription-row");
  await rows.first().waitFor();
  const contextInput = rows.filter({ hasText: "one" }).locator(".model-context-input");
  await contextInput.fill("12345678");
  const layout = await contextInput.evaluate((input) => {
    const row = input.closest(".enabled-models-subscription-row");
    const head = input.closest(".enabled-models-subscription-list").querySelector(".enabled-models-subscription-head");
    const inputRect = input.getBoundingClientRect(), labelRect = head.children[2].getBoundingClientRect();
    const style = getComputedStyle(input), canvas = document.createElement("canvas").getContext("2d");
    canvas.font = style.font;
    return { align: style.textAlign, inputWidth: inputRect.width, columnWidth: labelRect.width,
      leftDelta: Math.abs(inputRect.left - labelRect.left), labelFits: head.children[2].scrollWidth <= head.children[2].clientWidth,
      headColumns: getComputedStyle(head).gridTemplateColumns, rowColumns: getComputedStyle(row).gridTemplateColumns,
      digitsWidth: canvas.measureText(input.value).width, availableWidth: inputRect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth) };
  });
  assert.equal(layout.align, "left");
  assert.ok(layout.columnWidth <= 84, `context column is too wide: ${layout.columnWidth}px`);
  assert.ok(layout.inputWidth < 84, `context input is too wide: ${layout.inputWidth}px`);
  assert.ok(layout.leftDelta < 1 && layout.labelFits);
  assert.equal(layout.headColumns, layout.rowColumns);
  assert.ok(layout.digitsWidth <= layout.availableWidth, "eight digits fit without clipping");
  const ordinaryLayout = await page.locator("[data-ordinary-models] .enabled-models-row").first().evaluate((row) => ({
    rowWidth: row.clientWidth, contentWidth: row.scrollWidth, inputWidth: row.querySelector(".model-context-input").getBoundingClientRect().width,
  }));
  assert.ok(ordinaryLayout.inputWidth < 84 && ordinaryLayout.contentWidth <= ordinaryLayout.rowWidth,
    `ordinary model row overflows: ${JSON.stringify(ordinaryLayout)}`);
  console.log(JSON.stringify({ desktopContextLayout: layout, ordinaryLayout }));
  const names = () => rows.locator(".enabled-models-row-name").allTextContents();
  assert.deepEqual(await names(), ["one", "three", "two"]);
  const handle = (name) => page.getByRole("button", { name: `Reorder ${name}` });
  assert.equal(await handle("two").isDisabled(), true);
  assert.equal(await rows.first().getAttribute("draggable"), null);
  assert.equal(await page.locator(".subscription-model-order").count(), 0);
  await page.evaluate(() => { window.nativeDragStarts = 0; document.addEventListener("dragstart", () => { window.nativeDragStarts++; }); });
  const firstHandle = await handle("one").boundingBox();
  const disabledRow = await rows.filter({ hasText: "two" }).boundingBox();
  assert.ok(firstHandle && disabledRow);
  await page.mouse.move(firstHandle.x + firstHandle.width / 2, firstHandle.y + firstHandle.height / 2);
  await page.mouse.down();
  await page.mouse.move(disabledRow.x + disabledRow.width / 2, disabledRow.y + disabledRow.height / 2, { steps: 10 });
  await page.mouse.up();
  assert.deepEqual(await names(), ["one", "three", "two"]);
  await table.getByRole("switch", { name: "Show two in the model selector" }).click();
  assert.deepEqual(await names(), ["one", "two", "three"]);
  const drag = async (from, to, fraction) => {
    const source = await handle(from).boundingBox();
    const target = await rows.filter({ hasText: to }).boundingBox();
    assert.ok(source && target);
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width / 2, target.y + target.height * fraction, { steps: 10 });
    assert.equal(await rows.filter({ hasText: to }).getAttribute("data-subscription-drop"), from === "three" && to === "two" ? "after" : "before");
    await page.mouse.up();
  };
  await drag("three", "one", 0.75);
  assert.deepEqual(await names(), ["three", "one", "two"]);
  await drag("three", "two", 0.25);
  assert.deepEqual(await names(), ["one", "two", "three"]);
  await drag("three", "one", 0.75);
  assert.deepEqual(await names(), ["three", "one", "two"]);
  assert.equal(await page.evaluate(() => window.nativeDragStarts), 0);
  await handle("two").focus();
  await page.keyboard.press("ArrowUp");
  assert.deepEqual(await names(), ["three", "two", "one"]);
  await page.keyboard.press("ArrowDown");
  assert.deepEqual(await names(), ["three", "one", "two"]);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Saved", { exact: true }).waitFor();
  assert.equal(await readFile(settingsPath, "utf8"), settings);
  const saved = JSON.parse(await readFile(modelsPath, "utf8"));
  assert.deepEqual(saved.subscriptionModels["openai-codex"], { disabled: [], order: ["three", "one", "two"] });
  await page.reload({ waitUntil: "domcontentloaded" });
  await rows.first().waitFor();
  assert.deepEqual(await names(), ["three", "one", "two"]);
  await page.setViewportSize({ width: 375, height: 800 });
  await contextInput.fill("12345678");
  await contextInput.evaluate((input) => input.style.setProperty("font-size", "16px", "important"));
  const mobileLayout = await contextInput.evaluate((input) => {
    const row = input.closest(".enabled-models-subscription-row"), rect = input.getBoundingClientRect(), style = getComputedStyle(input);
    const canvas = document.createElement("canvas").getContext("2d"); canvas.font = style.font;
    return { align: style.textAlign, width: rect.width, rowWidth: row.clientWidth, rowContentWidth: row.scrollWidth,
      digitsWidth: canvas.measureText(input.value).width,
      availableWidth: rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth) };
  });
  assert.equal(mobileLayout.align, "left");
  assert.ok(mobileLayout.rowContentWidth <= mobileLayout.rowWidth && mobileLayout.digitsWidth <= mobileLayout.availableWidth,
    `mobile context input overflows: ${JSON.stringify(mobileLayout)}`);
  console.log(JSON.stringify({ mobileContextLayout: mobileLayout }));
  const touch = await context.newCDPSession(page);
  const source = await handle("two").boundingBox();
  const target = await rows.filter({ hasText: "one" }).boundingBox();
  assert.ok(source && target);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: source.x + source.width / 2, y: source.y + source.height / 2 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: target.x + target.width / 2, y: target.y + target.height * 0.75 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  assert.deepEqual(await names(), ["three", "two", "one"]);
  const afterTouch = await handle("two").boundingBox();
  const firstRow = await rows.filter({ hasText: "three" }).boundingBox();
  assert.ok(afterTouch && firstRow);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: afterTouch.x + afterTouch.width / 2, y: afterTouch.y + afterTouch.height / 2 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: firstRow.x + firstRow.width / 2, y: firstRow.y + firstRow.height / 2 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
  assert.deepEqual(await names(), ["three", "two", "one"]);
  await table.getByRole("switch", { name: "Show three in the model selector" }).click();
  assert.deepEqual(await names(), ["two", "one", "three"]);
  assert.equal(await handle("three").isDisabled(), true);
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.getByRole("button", { name: "Add test models" }).click();
  const scrollingHandle = await handle("two").boundingBox();
  const list = await table.locator(".enabled-models-list").boundingBox();
  assert.ok(scrollingHandle && list);
  const edge = { x: list.x + 80, y: list.y + list.height - 8 };
  await page.mouse.move(scrollingHandle.x + scrollingHandle.width / 2, scrollingHandle.y + scrollingHandle.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x, edge.y, { steps: 10 });
  await page.waitForFunction(() => document.querySelector(".enabled-models-list").scrollTop > 80);
  const dropId = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-subscription-model-id]")?.getAttribute("data-subscription-model-id"), edge);
  assert.ok(dropId && dropId !== "two");
  await page.mouse.up();
  const scrolledOrder = await names();
  assert.ok(scrolledOrder.indexOf("two") > scrolledOrder.indexOf(dropId));
  await context.close();
  console.log(JSON.stringify({ result: "subscription handles, pointer drag, keyboard, touch, auto-scroll, save and reload verified" }));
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
