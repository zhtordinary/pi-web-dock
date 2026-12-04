import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import test from "node:test";
import { createJiti } from "jiti";
import { NextRequest } from "next/server.js";
import { chromium } from "playwright";
import ts from "typescript";

const executablePath = [process.env.PI_WEB_TEST_CHROMIUM, "/usr/bin/chromium", chromium.executablePath()].find(value => value && existsSync(value));
const browserOptions = { skip: !executablePath && "No Chromium executable is available", timeout: 30_000 };
const launchOptions = { executablePath, headless: true, args: ["--no-sandbox", "--no-proxy-server"] };
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { proxy } = await jiti.import("../proxy.ts");
const authentication = await jiti.import("../app/api/web-auth/route.ts");
const bridgeRoute = await jiti.import("../app/api/session-mutations/bridge/route.ts");
const mutations = await jiti.import("../app/api/session-mutations/route.ts");
const { executeSessionMutation } = await jiti.import("../lib/session-mutation-service.ts");
const modules = ["activity-peer-ports", "session-mutation-command", "session-mutation-recovery", "session-mutation-bridge", "remote-session-mutation"];
const bundle = `const modules = {}, cache = {}; function require(name) { if (cache[name]) return cache[name]; const exports = {}; cache[name] = exports; modules[name](exports, require); return exports; }\n`
  + modules.map(name => `modules[${JSON.stringify(`./${name}`)}] = (exports, require) => {\n${ts.transpileModule(readFileSync(new URL(`../lib/${name}.ts`, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText}\n};`).join("\n")
  + `\nwindow.bridges = require("./session-mutation-bridge"); window.mutations = require("./remote-session-mutation");`;

test("real cross-site browser keeps Lax authentication and receives immediate safe target-page guidance", browserOptions, async () => {
  const root = mkdtempSync(join(tmpdir(), "reader-bridge-browser-"));
  const keys = ["HOME", "PI_CODING_AGENT_DIR", "PI_WEB_PASSWORD", "PI_WEB_SESSION_ACTIVITY_CONFIG", "PI_WEB_CONTROL_RECEIPT_ROOT"];
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { HOME: root, PI_CODING_AGENT_DIR: join(root, "agent"), PI_WEB_PASSWORD: "synthetic-browser-password", PI_WEB_CONTROL_RECEIPT_ROOT: join(root, "receipts") });
  const requests = [];
  let sourceOrigin, targetOrigin, browser;
  const server = createServer(async (incoming, outgoing) => {
    try {
      const origin = `http://${incoming.headers.host}`;
      const url = new URL(incoming.url, origin);
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      requests.push({ origin, pathname: url.pathname, method: incoming.method, cookie: incoming.headers.cookie ?? "", authorization: incoming.headers.authorization, site: incoming.headers["sec-fetch-site"] });
      let response;
      if (origin === sourceOrigin) {
        if (url.pathname === "/bundle.js") response = new Response(bundle, { headers: { "content-type": "text/javascript" } });
        else if (url.pathname.startsWith("/api/remote/")) response = Response.json({ error: "synthetic server proxy unavailable" }, { status: 503 });
        else response = new Response(`<!doctype html><textarea id="draft">unsent workspace draft</textarea><iframe id="workspace" src="about:blank"></iframe><a id="target" target="_blank" rel="noopener noreferrer" href="${targetOrigin}">Open target Reader</a><script src="/bundle.js"></script>`, { headers: { "content-type": "text/html" } });
      } else {
        const request = new NextRequest(url, { method: incoming.method, headers: incoming.headers, ...(body ? { body } : {}) });
        response = await proxy(request);
        if (response.headers.get("x-middleware-next") === "1") {
          if (url.pathname === "/api/web-auth") response = await authentication[incoming.method](request);
          else if (url.pathname === "/api/session-mutations/bridge") response = await bridgeRoute.GET(request);
          else if (url.pathname === "/api/session-mutations") response = await mutations[incoming.method](request);
          else if (url.pathname === "/bundle.js") response = new Response(bundle, { headers: { "content-type": "text/javascript" } });
          else if (url.pathname === "/login") response = new Response(`<!doctype html><form><input id="password" type="password"><button>Log in</button></form><script>document.querySelector("form").onsubmit = async event => { event.preventDefault(); const response = await fetch("/api/web-auth", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({password:document.querySelector("input").value})}); if(response.ok) location.replace("/"); };</script>`, { headers: { "content-type": "text/html" } });
          else response = new Response('<!doctype html><h1>Target workspace</h1><script src="/bundle.js"></script>', { headers: { "content-type": "text/html" } });
        }
      }
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) { outgoing.writeHead(500); outgoing.end(String(error)); }
  });
  try {
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const port = server.address().port;
    sourceOrigin = `http://127.0.0.1:${port}`; targetOrigin = `http://localhost:${port}`;
    process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "target" }, peers: [{ id: "source", name: "Source", url: sourceOrigin }] });
    browser = await chromium.launch(launchOptions);
    const context = await browser.newContext();
    // Normal form login uses the production auth route. No Basic credentials,
    // cookies, headers or storage-access grants are injected by the test.
    const login = await context.newPage();
    await login.goto(`${targetOrigin}/login`);
    await login.locator("#password").fill("synthetic-browser-password");
    await Promise.all([login.waitForURL(`${targetOrigin}/`), login.locator("button").click()]);
    const cookie = (await context.cookies(targetOrigin)).find(item => item.name === "pi_web_session");
    assert.ok(cookie); assert.equal(cookie.sameSite, "Lax"); assert.equal(cookie.httpOnly, true); assert.equal(cookie.secure, false);
    await login.close();
    const page = await context.newPage();
    await page.goto(`${sourceOrigin}/?session=keep-current`);
    const responsePromise = page.waitForResponse(response => response.url().startsWith(`${targetOrigin}/api/session-mutations/bridge`));
    const observed = await page.evaluate(async targetOrigin => {
      const client = window.mutations.createRemoteSessionMutationClient({ storage: localStorage });
      const started = Date.now();
      const result = await client({ id: "target", url: targetOrigin }, "delete", "not-sent-session", undefined, true);
      return { result, elapsed: Date.now() - started, pending: client.snapshot(), url: location.href, frame: document.querySelector("#workspace").src };
    }, targetOrigin);
    const response = await responsePromise;
    assert.equal(response.status(), 401, "diagnostic HTML must not masquerade as authenticated transport");
    assert.equal(response.headers()["www-authenticate"], undefined, "do not trigger browser Basic credential prompts");
    assert.match(response.headers()["content-security-policy"], /default-src 'none'/);
    assert.equal(observed.result.notSent, true); assert.equal(observed.result.authenticationRequired, true);
    assert.equal(observed.result.notSentReason, "authenticationRequired");
    assert.ok(observed.elapsed < 3000, `must not wait for the 10s readiness timeout: ${observed.elapsed}ms`);
    assert.deepEqual(observed.pending, []);
    assert.equal(observed.url, `${sourceOrigin}/?session=keep-current`); assert.equal(observed.frame, "about:blank");
    assert.equal(await page.locator("#draft").inputValue(), "unsent workspace draft");
    assert.equal(context.pages().length, 1, "authentication errors must never open an automatic popup");
    const frameRequest = requests.find(item => item.pathname === "/api/session-mutations/bridge");
    assert.equal(frameRequest.site, "cross-site"); assert.equal(frameRequest.cookie, ""); assert.equal(frameRequest.authorization, undefined);
    assert.equal(requests.some(item => item.method === "POST" && item.pathname.includes("session-mutations")), false);
    // Only an explicit link click opens the target. Lax login still works there,
    // and the current workspace/draft remains untouched.
    const [target] = await Promise.all([page.waitForEvent("popup"), page.locator("#target").click()]);
    await target.waitForLoadState();
    assert.equal(target.url(), `${targetOrigin}/`);
    assert.equal(await target.evaluate(() => window.opener), null);
    const sameOrigin = await target.evaluate(async targetOrigin => {
      const channel = await window.bridges.openSessionMutationBridge("target", targetOrigin);
      try { return { page: await channel.recovery(), receipt: await channel.request("query", { operationId: "original-operation-id", deviceId: "target", sessionId: "session", op: "delete", force: true }) }; }
      finally { channel.close(); }
    }, targetOrigin);
    assert.deepEqual(sameOrigin.page.operations, []); assert.equal(sameOrigin.receipt.status, "not_found");
    assert.equal(page.url(), `${sourceOrigin}/?session=keep-current`);
    assert.equal(await page.locator("#draft").inputValue(), "unsent workspace draft");
    // No-password cross-site peers retain the supported bridge path.
    delete process.env.PI_WEB_PASSWORD;
    const direct = await page.evaluate(async targetOrigin => {
      const channel = await window.bridges.openSessionMutationBridge("target", targetOrigin);
      try { return await channel.recovery(); } finally { channel.close(); }
    }, targetOrigin);
    assert.deepEqual(direct.operations, []);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
    for (const key of keys) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; }
    rmSync(root, { recursive: true, force: true });
  }
});

test("preview browser recovers the original operation from the peer's preview bridge", browserOptions, async t => {
  const root = mkdtempSync(join(tmpdir(), "reader-preview-bridge-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = "https://source.example.test:30144";
  const production = "https://peer.example.test:30143";
  const preview = "https://peer.example.test:30144";
  const activity = { device: { id: "target" }, peers: [{ id: "source", name: "Source", url: "https://source.example.test:30143" }] };
  const env = { PI_WEB_BOUND_PORT: "30142", PI_WEB_ALLOWED_HOSTS: "peer.example.test",
    PI_WEB_PASSWORD: undefined, PI_WEB_CONTROL_RECEIPT_ROOT: join(root, "receipts"),
    PI_WEB_SESSION_ACTIVITY_CONFIG: JSON.stringify(activity) };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const browser = await chromium.launch(launchOptions);
  const origins = [], submitted = [], bridgeWrites = [], queried = [];
  let effects = 0;
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    // Chromium enforces real origins, CSP and message sources. No .test URL ever leaves the fixture.
    await context.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      origins.push(url.origin);
      let response;
      if (url.origin === source) {
        if (url.pathname === "/bundle.js") response = new Response(bundle, { headers: { "content-type": "text/javascript" } });
        else if (url.pathname === "/api/remote/session-mutations") {
          response = new Response(null, { status: 503 });
          if (method === "POST") {
            const command = request.postDataJSON();
            if (!command.action) {
              submitted.push(command);
              if (command.sessionId === "synthetic-known") {
                const receipt = await executeSessionMutation(command, async () => { effects++; return new Response(null, { status: 204 }); });
                // The relay observes admission, then drops all subsequent receipt polls.
                response = Response.json({ ...receipt, status: "accepted" });
              }
            }
          }
        } else response = new Response('<!doctype html><textarea>unsent draft</textarea><script src="/bundle.js"></script>', { headers: { "content-type": "text/html" } });
      } else if (url.origin === preview) {
        const input = new NextRequest(`https://localhost:30142${url.pathname}${url.search}`, {
          method, headers: { ...await request.allHeaders(), host: url.host },
          ...(method === "POST" ? { body: request.postDataBuffer() } : {}),
        });
        response = await proxy(input);
        if (response.headers.get("x-middleware-next") === "1") {
          if (url.pathname === "/api/session-mutations/bridge") response = await bridgeRoute.GET(input);
          else if (url.pathname === "/api/session-mutations") {
            if (method === "POST") bridgeWrites.push(request.postDataJSON().action ?? "mutation");
            if (url.searchParams.has("operationId")) queried.push(url.searchParams.get("operationId"));
            response = await mutations[method](input);
          } else response = new Response(null, { status: 404 });
        }
      } else { await route.abort(); return; }
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await context.newPage();
    await page.goto(source);
    const [known, duplicate, missing] = await page.evaluate(async url => {
      const client = window.mutations.createRemoteSessionMutationClient({ storage: localStorage });
      const target = { id: "target", url };
      const request = () => client(target, "rename", "synthetic-known", "fixture name");
      const results = await Promise.all([request(), request()]);
      return [...results, await client(target, "rename", "synthetic-missing", "not submitted")];
    }, production);
    assert.equal(known.status, "completed");
    assert.equal(duplicate.operationId, known.operationId);
    assert.equal(duplicate.previousOperation, true);
    assert.equal(missing.status, "not_found");
    await page.reload();
    const recovered = await page.evaluate(async ({ operationId, deviceId }) => {
      const client = window.mutations.createRemoteSessionMutationClient({ storage: localStorage });
      return client.query(operationId, deviceId);
    }, missing);
    assert.equal(recovered.status, "not_found");
    assert.deepEqual(submitted.map(command => command.operationId), [known.operationId, missing.operationId]);
    assert.deepEqual(queried, [known.operationId, missing.operationId, missing.operationId]);
    assert.deepEqual(bridgeWrites, ["acknowledge"]);
    assert.equal(effects, 1);
    assert.equal(origins.includes(production), false, "preview must not fall back to the production origin");
    assert.equal(await page.locator("textarea").inputValue(), "unsent draft");
  } finally { await browser.close(); }
});
