import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(userInfo().homedir,
  process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
const { chromium } = await import("playwright");
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const home = await mkdtemp(join(process.env.HOME || tmpdir(), ".reader-folder-picker-e2e-"));
const fixture = join(home, "fixture");
console.log(JSON.stringify({ fixtureHome: home, purpose: "synthetic folder-handle UI and ownership checks", cleanup: "stop owned server, close browser, remove fixture HOME" }));
let browser, server, serverExited, serverLog = "";
try {
  await mkdir(join(fixture, "app"), { recursive: true });
  await mkdir(join(home, "legacy"));
  await writeFile(join(home, "legacy", "readme.md"), "legacy fixture");
  await symlink(join(root, "node_modules"), join(fixture, "node_modules"), "dir");
  await writeFile(join(fixture, "package.json"), JSON.stringify({ private: true }));
  await writeFile(join(fixture, "next.config.mjs"), `export default { experimental: { externalDir: true }, webpack(config) { config.resolve.alias['@'] = ${JSON.stringify(root)}; return config; } };\n`);
  await writeFile(join(fixture, "app/layout.tsx"), "export default function Layout({children}: {children: React.ReactNode}) { return <html><body>{children}</body></html>; }\n");
  await writeFile(join(fixture, "app/page.tsx"), `"use client";
import { useEffect, useRef, useState } from "react";
import { FileExplorer, type FileExplorerHandle } from ${JSON.stringify(join(root, "components/FileExplorer"))};
import { I18nProvider } from ${JSON.stringify(join(root, "hooks/useI18n"))};
export default function Page() {
  const [peer, setPeer] = useState("owner-a"), [mounted, setMounted] = useState(true);
  const explorer = useRef<FileExplorerHandle>(null);
  useEffect(() => { document.documentElement.dataset.fixtureReady = "true"; }, []);
  return <I18nProvider initialLocale="en"><button data-action="pick" onClick={() => explorer.current?.openUploadPicker("/repo", true)}>Pick</button><button data-action="switch" onClick={() => setPeer("owner-b")}>Switch</button><button data-action="unmount" onClick={() => setMounted(false)}>Unmount</button><output data-peer={peer} />{mounted && <FileExplorer ref={explorer} cwd="/repo" remotePeer={peer} onOpenFile={() => {}} />}</I18nProvider>;
}\n`);
  const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening");
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "dev", "--webpack", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: fixture, env: { PATH: process.env.PATH, HOME: home, PI_OFFLINE: "1", NEXT_TELEMETRY_DISABLED: "1" }, stdio: ["ignore", "pipe", "pipe"],
  });
  serverExited = once(server, "exit");
  console.log(JSON.stringify({ ownedServerPid: server.pid, port }));
  for (const stream of [server.stdout, server.stderr]) stream.on("data", chunk => { serverLog = (serverLog + chunk).slice(-12000); });
  const deadline = Date.now() + 90000;
  while (!(await fetch(base, { signal: AbortSignal.timeout(10000) }).catch(() => null))?.ok) {
    if (server.exitCode !== null || Date.now() > deadline) throw new Error(`Fixture server unavailable: ${serverLog}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ locale: "en-US" });
  const page = await context.newPage(); page.setDefaultTimeout(30000);
  const uploads = [];
  await page.route("**/api/**", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.searchParams.get("type") === "upload-tree") {
      uploads.push({ peer: url.searchParams.get("peer"), body: request.postData() });
      return route.fulfill({ json: { uploaded: [], skipped: [], errors: [] } });
    }
    if (url.pathname.endsWith("/git/status")) return route.fulfill({ json: { isGitRepository: false } });
    if (url.pathname.includes("/files/")) return route.fulfill({ json: { entries: [] } });
    return route.fulfill({ json: {} });
  });
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.locator('html[data-fixture-ready="true"]').waitFor();
  await page.evaluate(() => {
    const dir = (name, children = []) => ({ kind: "directory", name, async *values() { yield* children; } });
    const file = { kind: "file", name: "readme.md", async getFile() { return new File(["contents"], "readme.md"); } };
    window.fixtureFolder = dir("bundle", [dir("empty"), dir("nested", [file]), dir(".hidden")]);
    window.fixtureEmpty = dir("empty-root");
    Object.defineProperty(window, "showDirectoryPicker", { configurable: true, writable: true, value: async () => window.fixtureFolder });
  });
  let uploaded = page.waitForResponse(response => new URL(response.url()).searchParams.get("type") === "upload-tree");
  await page.locator('[data-action="pick"]').click();
  await uploaded;
  await page.getByRole("status", { name: /Uploading/ }).waitFor({ state: "hidden" });
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].peer, "owner-a");
  assert.ok(uploads[0].body.includes('"directories":["bundle","bundle/empty","bundle/nested"]'));
  assert.ok(uploads[0].body.includes('"paths":["bundle/nested/readme.md"]'));
  assert.ok(!uploads[0].body.includes(".hidden"));
  await page.evaluate(() => { window.showDirectoryPicker = async () => window.fixtureEmpty; });
  uploaded = page.waitForResponse(response => new URL(response.url()).searchParams.get("type") === "upload-tree");
  await page.locator('[data-action="pick"]').click();
  await uploaded;
  await page.getByRole("status", { name: /Uploading/ }).waitFor({ state: "hidden" });
  assert.equal(uploads.length, 2);
  assert.ok(uploads[1].body.includes('"directories":["empty-root"]'));
  assert.ok(uploads[1].body.includes('"paths":[]'));
  await page.evaluate(() => { window.showDirectoryPicker = async () => { throw new DOMException("cancelled", "AbortError"); }; });
  await page.locator('[data-action="pick"]').click();
  await page.waitForTimeout(100);
  assert.equal(uploads.length, 2, "cancellation does not upload");
  for (const blocked of [false, true]) {
    await page.evaluate(blocked => { window.showDirectoryPicker = blocked ? async () => { throw new DOMException("blocked", "SecurityError"); } : undefined; }, blocked);
    const dialog = page.waitForEvent("dialog");
    const click = page.locator('[data-action="pick"]').click();
    const warning = await dialog;
    assert.equal(warning.type(), "confirm");
    assert.match(warning.message(), /cannot include empty folders/);
    await warning.dismiss();
    await click;
    assert.equal(uploads.length, 2, "declining incomplete fallback does not upload");
  }
  for (const blocked of [false, true]) {
    await page.evaluate(blocked => { window.showDirectoryPicker = blocked ? async () => { throw new DOMException("blocked", "SecurityError"); } : undefined; }, blocked);
    const dialog = page.waitForEvent("dialog"), chooser = page.waitForEvent("filechooser");
    const click = page.locator('[data-action="pick"]').click();
    await (await dialog).accept();
    await click;
    const upload = page.waitForResponse(response => new URL(response.url()).searchParams.get("type") === "upload-tree");
    await (await chooser).setFiles(join(home, "legacy"));
    await upload;
    await page.getByRole("status", { name: /Uploading/ }).waitFor({ state: "hidden" });
    assert.ok(uploads.at(-1).body.includes('"paths":["legacy/readme.md"]'));
  }
  assert.equal(uploads.length, 4, "explicitly accepted fallback uploads its files");
  for (const action of ["switch", "unmount"]) {
    await page.evaluate(() => { window.showDirectoryPicker = () => new Promise(resolve => { window.resolveFixturePicker = resolve; }); });
    await page.locator('[data-action="pick"]').click();
    await page.locator(`[data-action="${action}"]`).click();
    if (action === "switch") await page.locator('[data-peer="owner-b"]').waitFor({ state: "attached" });
    else await page.locator('input[type="file"]').first().waitFor({ state: "detached" });
    await page.evaluate(() => window.resolveFixturePicker(window.fixtureFolder));
    await page.waitForTimeout(100);
    assert.equal(uploads.length, 4, `${action} invalidates the pending selection`);
  }
  console.log(JSON.stringify({ nestedEmpty: true, emptyRoot: true, cancelled: true, incompleteFallbackDeclinedAndAccepted: true, stalePeerAndUnmount: true, nativePicker: false }));
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill("SIGTERM"); const timer = setTimeout(() => server.kill("SIGKILL"), 10000); timer.unref();
    try { await serverExited; } finally { clearTimeout(timer); }
  }
  await rm(home, { recursive: true });
  console.log(JSON.stringify({ cleanedFixtureHome: home, serverExited: !server || server.exitCode !== null || server.signalCode !== null }));
}
