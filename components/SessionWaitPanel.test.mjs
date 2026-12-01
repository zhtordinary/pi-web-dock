import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import test from "node:test";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { createJiti } from "jiti";
const source = await readFile(new URL("./SessionWaitPanel.tsx", import.meta.url), "utf8");
const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const chat = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");

test("session relation trigger stays inline while the expanded panel uses the top layer", () => {
  for (const marker of ["sessionRelationGroups", "mergeSessionRelationSnapshots", "peer.deviceName", "source?.deviceId", "operation, waitId", "count === 0", 'direction === "incoming"', "continuationStatus"]) assert.ok(source.includes(marker), marker);
  assert.match(source, /aria-haspopup="dialog" aria-expanded=\{open\}/);
  assert.match(source, /document.addEventListener\("pointerdown", outside\)/);
  assert.match(source, /event.preventDefault\(\); event.stopPropagation\(\)/, "Escape must not also abort the session");
  assert.match(source, /onMouseEnter=/); assert.match(source, /onMouseLeave=/);
  assert.match(source, /wait.stale/); assert.match(source, /!wait.source\?\.online/);
  for (const marker of ["terminalWaits", "readinessStatus", "readinessNextActionKey", "localizedNextAction", "const terminal =", "operations = terminal ? [] :", "deviceId: wait.source.deviceId, channel: snapshot.channel"]) assert.ok(source.includes(marker), marker);
  assert.match(source, /!wait.source\?\.deviceId \|\| !snapshot\?\.channel/);
  assert.match(source, /!schedule.source\?\.deviceId \|\| !snapshot\?\.channel/);
  assert.match(shell, /const sessionTopBar[\s\S]*<SessionWaitPanel[\s\S]*sessionId=\{topBarSessionId\}[\s\S]*peerId=\{topBarSessionPeer\}/);
  assert.match(shell, /<SessionWaitHistory onOpenSession=\{handleOpenRelatedSession\}/);
  assert.doesNotMatch(chat, /<SessionWaitPanel\b/, "session relation trigger is owned by the app status bar");
  const sessionTopBarStart = shell.indexOf("const sessionTopBar");
  const sessionTopBarEnd = shell.indexOf("  const chatWindowContent", sessionTopBarStart);
  const relationMount = shell.indexOf("<SessionWaitPanel", sessionTopBarStart);
  const sidekickMount = shell.indexOf("id={SIDEKICK_TOPBAR_PORTAL_ID}", relationMount);
  assert.ok(sessionTopBarStart >= 0 && relationMount > sessionTopBarStart && relationMount < sidekickMount && sidekickMount < sessionTopBarEnd, "session relation trigger mounts before the sidekick trigger in the session status bar");
  assert.match(source, /position: "relative", zIndex: 45, display: "flex", alignItems: "center", height: "100%", flexShrink: 0/);
  assert.match(source, /createPortal/);
  assert.match(source, /document\.body/);
  assert.match(source, /position: "fixed"/);
  assert.match(source, /zIndex: 1200/);
  assert.match(source, /panelPosition/);
  assert.match(source, /panelRef/);
  assert.match(source, /maxWidth: "min\(360px, calc\(100vw - 24px\)\)"/);
  assert.doesNotMatch(source, /position: "absolute", left: 12, right: rightInset/);
  assert.doesNotMatch(source, /top: "calc\(100% \+ 6px\)"/);
  assert.doesNotMatch(source, /bottom: .*offset/);
});

test("wait refresh remains event-driven, preserves offline records and rejects late unmounted updates", () => {
  assert.match(source, /openReaderEventSource\(\["waits_changed", "running", "peer_state"\]\)/);
  assert.match(source, /JSON.parse\(data\).type !== "running"/);
  assert.match(source, /refreshRef.current === refresher/);
  assert.match(source, /refresher.dispose\(\)/);
  assert.match(source, /setSnapshot\(previous => mergeSessionRelationSnapshots/);
});

test("history is a lazy secondary disclosure and empty sessions do not render floating chrome", async () => {
  const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, alias: { "@": process.cwd() }, moduleCache: true });
  const React = await jiti.import("react");
  const { renderToStaticMarkup } = await jiti.import("react-dom/server");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const { readinessNextActionKey, readinessReasonKey, waitReadiness } = await jiti.import("@/lib/session-wait-ui.ts");
  const { SessionWaitPanel, SessionWaitHistory } = await jiti.import("./SessionWaitPanel.tsx");
  const render = element => renderToStaticMarkup(React.createElement(I18nProvider, null, element));
  assert.equal(render(React.createElement(SessionWaitPanel, { sessionId: "A" })), "");
  const history = render(React.createElement(SessionWaitHistory));
  assert.match(history, /<summary[^>]*>等待与监控历史<\/summary>/);
  assert.doesNotMatch(history, /data-session-wait-history|role="dialog"/, "closed history does not mount another status reader");
  assert.doesNotMatch(history, /sessionWait\.(?:next|reason)\./, "SSR must not leak raw i18n keys");

  const pending = waitReadiness({ status: "waiting", condition: "task_completed", target: { deviceId: "debian" } }, { localDeviceId: "mini", workerHealthy: false });
  assert.equal(pending.status, "pending");
  assert.equal(readinessNextActionKey(pending.nextAction), "sessionWait.next.configure_worker_with_explicit_authorization");
  const blocked = waitReadiness({ status: "blocked", condition: "task_completed", target: { deviceId: "mini" } }, { localDeviceId: "mini", workerHealthy: true });
  assert.equal(blocked.status, "blocked");
  assert.equal(readinessNextActionKey(blocked.nextAction), "sessionWait.next.inspect_or_resume");
  assert.equal(readinessReasonKey(blocked.reason), "sessionWait.reason.wait_blocked");
  assert.notEqual(readinessNextActionKey("not-a-real-action"), "not-a-real-action");
});

class SessionWaitEventSource {
  static CLOSED = 2;
  constructor() { this.readyState = 1; queueMicrotask(() => this.onopen?.()); }
  addEventListener() {}
  close() { this.readyState = SessionWaitEventSource.CLOSED; }
}

function installSessionWaitDom(fetcher) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Text: dom.window.Text,
    Document: dom.window.Document,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    DOMException: dom.window.DOMException,
    MutationObserver: dom.window.MutationObserver,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
  };
  const previous = new Map(Object.keys(globals).concat(["fetch", "EventSource", "IS_REACT_ACT_ENVIRONMENT"]).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  dom.window.requestAnimationFrame = callback => setTimeout(() => callback(Date.now()), 0);
  dom.window.cancelAnimationFrame = id => clearTimeout(id);
  dom.window.EventSource = SessionWaitEventSource;
  dom.window.SharedWorker = undefined;
  dom.window.BroadcastChannel = undefined;
  globalThis.requestAnimationFrame = dom.window.requestAnimationFrame;
  globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame;
  globalThis.EventSource = SessionWaitEventSource;
  globalThis.fetch = fetcher;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return () => {
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}

const waitForSessionWaitDom = async (predicate, message) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
  assert.fail(message);
};

test("SessionWaitPanel renders terminal history and localized readiness details from real snapshots", async () => {
  const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, alias: { "@": process.cwd() }, moduleCache: true });
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const { SessionWaitPanel } = await jiti.import("./SessionWaitPanel.tsx");
  const localSource = { deviceId: "local", deviceName: "Local", local: true, online: true };
  const peerSource = { deviceId: "peer", deviceName: "Peer", url: "http://peer.test", local: false, online: true };
  const terminalSnapshot = {
    aggregate: true,
    deviceId: "local",
    channel: "reader",
    waits: [],
    terminalWaits: [
      { id: "completed-wait", status: "completed", condition: "task_completed", createdAt: "2026-11-29T10:00:00.000Z", updatedAt: "2026-11-29T10:01:00.000Z", owner: { deviceId: "local", sessionId: "owner-session", title: "Owner" }, target: { deviceId: "peer", sessionId: "target-session", title: "Target" }, source: localSource },
      { id: "cancelled-wait", status: "cancelled", condition: "acceptance_passed", createdAt: "2026-11-29T10:02:00.000Z", updatedAt: "2026-11-29T10:03:00.000Z", owner: { deviceId: "local", sessionId: "owner-session", title: "Owner" }, target: { deviceId: "peer", sessionId: "target-session", title: "Target" }, source: localSource },
    ],
    plans: [], schedules: [], notifications: [], sources: [localSource, peerSource],
  };
  const activeSnapshot = {
    ...terminalSnapshot,
    waits: [
      { id: "pending-wait", status: "waiting", condition: "task_completed", owner: { deviceId: "local", sessionId: "owner-session", title: "Owner" }, target: { deviceId: "peer", sessionId: "target-session", title: "Target" }, readiness: { status: "pending", reason: "worker_unavailable", nextAction: "configure_worker_with_explicit_authorization", driver: "worker" }, evidenceSource: "self_report", source: localSource },
      { id: "blocked-wait", status: "blocked", condition: "acceptance_passed", owner: { deviceId: "local", sessionId: "owner-session", title: "Owner" }, target: { deviceId: "peer", sessionId: "target-session", title: "Target" }, readiness: { status: "blocked", reason: "wait_blocked", nextAction: "inspect_or_resume", driver: "reader" }, evidenceSource: "check_program", source: localSource },
    ],
    terminalWaits: [],
  };
  let snapshot = terminalSnapshot;
  const fetcher = async () => new Response(JSON.stringify(snapshot), { status: 200, headers: { "content-type": "application/json" } });
  const restore = installSessionWaitDom(fetcher);
  try {
    const historyContainer = document.body.appendChild(document.createElement("div"));
    const historyRoot = createRoot(historyContainer);
    await React.act(async () => {
      historyRoot.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(SessionWaitPanel, { history: true })));
      await new Promise(resolve => setTimeout(resolve, 0));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await waitForSessionWaitDom(() => historyContainer.querySelector('[data-session-wait="completed-wait"]') && historyContainer.querySelector('[data-session-wait="cancelled-wait"]'), "terminal waits were not rendered in history");
    assert.match(historyContainer.textContent, /completed-wait/);
    assert.match(historyContainer.textContent, /cancelled-wait/);
    for (const id of ["completed-wait", "cancelled-wait"]) {
      const row = historyContainer.querySelector(`[data-session-wait="${id}"]`);
      const labels = [...row.querySelectorAll("button")].map(button => button.textContent?.trim());
      assert.deepEqual(labels.filter(label => ["Pause", "Resume", "Cancel"].includes(label)), [], `${id} must not expose terminal controls`);
    }
    await React.act(async () => { historyRoot.unmount(); await new Promise(resolve => setTimeout(resolve, 0)); });
    historyContainer.remove();

    snapshot = activeSnapshot;
    const activeContainer = document.body.appendChild(document.createElement("div"));
    const activeRoot = createRoot(activeContainer);
    await React.act(async () => {
      activeRoot.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(SessionWaitPanel, { sessionId: "owner-session" })));
      await new Promise(resolve => setTimeout(resolve, 0));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await waitForSessionWaitDom(() => activeContainer.querySelector("[data-session-relations] button"), "active relation trigger was not rendered");
    await React.act(async () => { activeContainer.querySelector("[data-session-relations] button").click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    await waitForSessionWaitDom(() => document.body.querySelector('[role="dialog"] [data-session-wait="pending-wait"]') && document.body.querySelector('[role="dialog"] [data-session-wait="blocked-wait"]'), "active wait details were not rendered");
    const activeText = document.body.textContent;
    for (const label of ["Registered; configuration needed", "Worker unavailable", "Independent worker", "Configure/activate worker with explicit authorization", "Target self-report", "Blocked", "Wait blocked", "Reader local", "Inspect reason before resuming", "Check program"]) assert.ok(activeText.includes(label), `missing localized readiness label: ${label}`);
    assert.doesNotMatch(document.body.innerHTML, /sessionWait\.(?:reason|next|driver|evidence)\./, "rendered readiness details must not expose i18n keys");
    await React.act(async () => { activeRoot.unmount(); await new Promise(resolve => setTimeout(resolve, 0)); });
    activeContainer.remove();
  } finally {
    restore();
  }
});
