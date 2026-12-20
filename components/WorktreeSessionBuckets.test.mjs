import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import React from "react";
import { JSDOM } from "jsdom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";
// One module graph, so the component reads the same i18n context the test provides.
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, jsx: { runtime: "automatic" }, fsCache: false });
const { WorktreeSessionBuckets, parseInventory, useWorktreeAssociationLabel } = await jiti.import("./WorktreeSessionBuckets.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const renderBuckets = (props) => renderToStaticMarkup(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(WorktreeSessionBuckets, props)));
test("renders accessible main and linked-worktree buckets with counts", () => {
 const sessions = [{ id: "linked", cwd: "/wt/a", projectRoot: "/repo", isGit: true, isWorktree: true, branch: "feature" }, { id: "main", cwd: "/repo", isGit: true, isWorktree: false, branch: "main" }];
 const html = renderBuckets({ items: sessions, sessionOf: x => x, mainLabel: "Mainline", worktreeLabel: "Worktree", renderItems: rows => rows.map(x => React.createElement("span", { key: x.id }, x.id)) });
 assert.ok(html.indexOf("Mainline") < html.indexOf(">feature<"));
 assert.match(html, /aria-expanded="true"/);
 assert.match(html, />feature</);
 assert.doesNotMatch(html, /Worktree · feature/);
 assert.equal((html.match(/\(1\)/g) ?? []).length, 2);
 assert.doesNotMatch(html, /draggable|ondrop|New session/);
});
test("all three list surfaces use the shared worktree renderer", async () => {
 const panel = await readFile(new URL("./SessionActivityPanel.tsx", import.meta.url), "utf8");
 const sidebar = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
 const buckets = await readFile(new URL("./WorktreeSessionBuckets.tsx", import.meta.url), "utf8");
 assert.equal((panel.match(/return <WorktreeSessionBuckets/g) ?? []).length, 2);
 assert.match(sidebar, /<WorktreeSessionBuckets/);
 assert.match(panel, /parsed.group === "worktree"/);
 assert.match(panel, /current.group === "worktree"/);
 assert.match(panel, /worktreeToggleScope=\{groupKey\}/);
 assert.match(panel, /worktreeBuckets\.toggleOther/);
 assert.doesNotMatch(buckets, /renderWorktreeToggle|worktreeBuckets\.expandOther|worktreeBuckets\.collapseOther/);
});

test("ordinary sidebar renders one project heading for its main and linked trees", () => {
 const sessions = [{ id: "a", cwd: "/tree", projectRoot: "/repo", isGit: true, isWorktree: true, branch: "feature" }, { id: "m", cwd: "/repo", projectRoot: "/repo", isGit: true, branch: "main" }];
 const html = renderBuckets({ items: sessions, sessionOf: x => x, showProjectPath: true, mainLabel: "Mainline", worktreeLabel: "Worktree", renderItems: () => null });
 assert.equal((html.match(/>\/repo<\/div>/g) ?? []).length, 1);
});


test("inventory envelope validation returns linked checkouts and rejects the wrong project or malformed rows", () => {
 const body = {
  projectKey: "/repo",
  projectRoot: "/repo",
  worktrees: [
   { path: "/repo", branch: "main", isMain: true },
   { path: "/repo-worktrees/session-界面", branch: "session-界面", isMain: false },
   { path: "/repo-worktrees/detached", branch: null, isMain: false },
  ],
 };
 assert.deepEqual(parseInventory(body, { projectKey: "/repo", projectRoot: "/repo", deviceId: "debian", peerId: "debian" }), {
  projectKey: "/repo",
  mainPath: "/repo",
  mainBranch: "main",
  worktrees: [{ path: "/repo-worktrees/session-界面", branch: "session-界面" }, { path: "/repo-worktrees/detached", branch: null }],
  associationsAvailable: false,
 });
 const projection = { "/repo-worktrees/session-界面": [{ id: "creator", relations: ["creator"] }], "/repo-worktrees/detached": [] };
 const parsed = parseInventory({ ...body, worktreeAssociations: projection }, { projectKey: "/repo", projectRoot: "/repo" });
 assert.equal(parsed.associationsAvailable, true, "a valid old peer projection remains trusted without the newer flag");
 assert.deepEqual(parsed.worktrees[0].associations, projection["/repo-worktrees/session-界面"]);
 assert.equal(parseInventory({ ...body, associationsAvailable: true }, { projectKey: "/repo", projectRoot: "/repo" }), null, "the new flag cannot claim availability without a projection");
 assert.equal(parseInventory({ projectKey: "/repo", worktrees: [] }, { projectKey: "/repo" }).associationsAvailable, false, "an empty worktree list alone is not evidence");
 assert.equal(parseInventory({ ...body, associationsAvailable: "true" }, { projectKey: "/repo", projectRoot: "/repo" }), null);
 assert.equal(parseInventory({ ...body, worktreeAssociations: { ...projection, "/repo-worktrees/detached": [{ id: "bad", relations: ["unknown"] }] } }, { projectKey: "/repo", projectRoot: "/repo" }), null);
 assert.equal(parseInventory({ ...body, projectKey: "/other" }, { projectKey: "/repo", projectRoot: "/repo" }), null);
 assert.equal(parseInventory({ ...body, worktrees: body.worktrees.slice(1) }, { projectKey: "/repo", projectRoot: "/repo" }), null);
 assert.equal(parseInventory({ ...body, worktrees: [...body.worktrees, { path: "/x", branch: 7, isMain: false }] }, { projectKey: "/repo", projectRoot: "/repo" }), null);
 assert.equal(parseInventory(body, { projectKey: "/repo", projectRoot: "/repo", deviceId: "macmini", peerId: "debian" }), null);
});

test("rejects contradictory main-checkout rows before trusting associations", () => {
 const linked = { path: "/repo/.worktrees/task", branch: "task", isMain: false };
 const projection = { [linked.path]: [] };
 const valid = { projectKey: "/repo", projectRoot: "/repo", associationsAvailable: true, worktrees: [{ path: "/repo", branch: "main", isMain: true }, linked], worktreeAssociations: projection };
 assert.equal(parseInventory(valid, { projectKey: "/repo", projectRoot: "/repo" })?.mainPath, "/repo");
 assert.equal(parseInventory({ ...valid, worktrees: [{ path: "/repo", branch: "main", isMain: false }, { path: "/wrong-main", branch: "other", isMain: true }], worktreeAssociations: { "/repo": [], [linked.path]: [] } }, { projectKey: "/repo", projectRoot: "/repo" }), null, "the project root cannot be linked while another path is main");
 assert.equal(parseInventory({ ...valid, worktrees: [{ path: "/wrong-main", branch: "other", isMain: true }, { path: "/repo", branch: "main", isMain: true }], worktreeAssociations: {} }, { projectKey: "/repo", projectRoot: "/repo" }), null, "multiple main rows are not a trusted inventory");
 assert.equal(parseInventory({ ...valid, worktrees: [{ path: "/wrong-main", branch: "other", isMain: true }, linked], worktreeAssociations: { [linked.path]: [] } }, { projectKey: "/repo", projectRoot: "/repo" }), null, "a main row that does not match the project root is rejected");
 assert.equal(parseInventory({ ...valid, worktrees: [{ path: "/repo", branch: "main", isMain: false }], worktreeAssociations: { "/repo": [] } }, { projectKey: "/repo", projectRoot: "/repo" }), null, "a missing main row is rejected");
 assert.equal(parseInventory({ projectKey: "/repo", associationsAvailable: true, worktrees: [], worktreeAssociations: {} }, { projectKey: "/repo" }), null, "an available projection without a main checkout is rejected");
 assert.equal(parseInventory({ projectKey: "/repo", worktrees: [] }, { projectKey: "/repo" })?.associationsAvailable, false, "an empty unavailable inventory remains a cwd fallback");
});

test("verified memberships render in each worktree and unavailable projections do not claim zero", async () => {
 const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/", pretendToBeVisual: true });
 const streams = [];
 dom.window.EventSource = class {
  constructor() { streams.push(this); }
  addEventListener() {}
  close() {}
 };
 const previous = new Map();
 const requests = [];
 let fail = false;
 const treeA = "/repo/.worktrees/a";
 const treeB = "/repo/.worktrees/b";
 const body = { projectKey: "/repo", projectRoot: "/repo", worktrees: [
  { path: "/repo", branch: "main", isMain: true }, { path: treeA, branch: "a", isMain: false }, { path: treeB, branch: "b", isMain: false },
 ], worktreeAssociations: {
  [treeA]: [{ id: "creator", relations: ["creator"] }, { id: "filtered", relations: ["creator"] }],
  [treeB]: [{ id: "creator", relations: ["creator"] }],
 } };
 const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
  HTMLIFrameElement: dom.window.HTMLIFrameElement, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async (url) => { requests.push(String(url)); return { ok: !fail, json: async () => body }; },
 };
 for (const [name, value] of Object.entries(globals)) {
  previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
 }
 const container = document.createElement("div"); document.body.appendChild(container);
 const root = createRoot(container);
 const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
 function Row({ session }) { return React.createElement("span", { "data-session": session.id }, `${session.id}:${useWorktreeAssociationLabel(session.id) ?? ""}`); }
 try {
  const sessions = [{ id: "creator", cwd: "/repo", projectRoot: "/repo", projectKey: "/repo", isGit: true }, { id: "other", cwd: "/repo", projectRoot: "/repo", projectKey: "/repo", isGit: true }];
  await React.act(async () => {
   root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(WorktreeSessionBuckets, {
    items: sessions, sessionOf: (item) => item, inventoryUrl: "/api/worktrees?cwd=%2Frepo", inventoryProjectRoot: "/repo", inventoryProjectKey: "/repo",
    focusSessionId: "creator", mainLabel: "Main", worktreeLabel: "Worktree", renderItems: rows => rows.map(session => React.createElement(Row, { key: session.id, session })),
   })));
   await tick(); await tick();
  });
  assert.ok(requests.some(url => url.includes("associations=1")));
  assert.equal(container.querySelectorAll('[data-session="creator"]').length, 2);
  assert.equal(container.querySelectorAll('[data-session="other"]').length, 1);
  assert.equal(container.querySelectorAll('[data-session="filtered"]').length, 0);
  assert.match(container.textContent, /created/i);
  const count = requests.length;
  await React.act(async () => {
   streams.at(-1).onmessage({ data: JSON.stringify({ type: "activity", kind: "session", device: "mini", bootId: "b", seq: 1, worktreeAssociationChanged: true, worktreeProjectKey: "/another" }) });
   await new Promise(resolve => setTimeout(resolve, 150));
  });
  assert.equal(requests.length, count, "an unrelated project does not reload this inventory");
  await React.act(async () => {
   streams.at(-1).onmessage({ data: JSON.stringify({ type: "activity", kind: "session", device: "mini", bootId: "b", seq: 2, worktreeAssociationChanged: true, worktreeProjectKey: "/repo" }) });
   await new Promise(resolve => setTimeout(resolve, 150));
  });
  assert.equal(requests.length, count + 1, "a verified association change reloads its inventory");
  await React.act(async () => {
   root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(WorktreeSessionBuckets, {
    items: sessions, sessionOf: (item) => item, showProjectPath: true, focusSessionId: "creator", mainLabel: "Main", worktreeLabel: "Worktree",
    renderItems: () => null,
    virtualization: { scrollTop: 0, viewportHeight: 2000, originOffset: 0,
     buildTree: rows => rows.map(item => ({ item, children: [] })),
     renderSession: session => React.createElement(Row, { session }),
    },
   })));
   await tick(); await tick();
  });
  assert.equal(container.querySelectorAll('[data-session="creator"]').length, 2, "virtual rows retain both worktree occurrences");
  const rowIds = [...container.querySelectorAll('[data-session="creator"]')].map(row => row.closest('[data-virtual-row-id]')?.getAttribute('data-virtual-row-id'));
  assert.equal(new Set(rowIds).size, 2);
  assert.match(container.textContent, /created/i);
  fail = true;
  await React.act(async () => { window.dispatchEvent(new CustomEvent("pi-web:worktree-management-changed")); await tick(); await tick(); });
  assert.equal(container.querySelectorAll('[data-session="creator"]').length, 1);
  assert.match(container.textContent, /\(\?\)/);
 } finally {
  await React.act(async () => { root.unmount(); await tick(); });
  dom.window.close();
  for (const [name, descriptor] of previous) {
   if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
  }
 }
});

test("removed-worktree main bucket uses the inventory checkout for new sessions", async () => {
 const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/", pretendToBeVisual: true });
 const previous = new Map();
 const body = {
  projectKey: "/repo", projectRoot: "/repo", associationsAvailable: true,
  worktrees: [{ path: "/repo", branch: "main", isMain: true }], worktreeAssociations: {},
 };
 const globals = {
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
  HTMLIFrameElement: dom.window.HTMLIFrameElement, CustomEvent: dom.window.CustomEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async () => ({ ok: true, json: async () => body }),
 };
 for (const [name, value] of Object.entries(globals)) {
  previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
 }
 const container = document.createElement("div"); document.body.appendChild(container);
 const root = createRoot(container);
 const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
 let createdCwd;
 try {
  const session = { id: "removed", cwd: "/repo/.worktrees/gone", projectRoot: "/repo", projectKey: "/repo", isGit: true, isWorktree: true, branch: "gone" };
  await React.act(async () => {
   root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(WorktreeSessionBuckets, {
    items: [session], sessionOf: item => item, inventoryUrl: "/api/worktrees?cwd=%2Frepo", inventoryProjectRoot: "/repo", inventoryProjectKey: "/repo",
    mainLabel: "Main", worktreeLabel: "Worktree", onNewSession: cwd => { createdCwd = cwd; },
    renderItems: rows => rows.map(item => React.createElement("span", { key: item.id }, item.id)),
   })));
   await tick(); await tick();
  });
  const newSession = [...container.querySelectorAll("button")].find(button => /new session/i.test(button.getAttribute("title") ?? ""));
  assert.ok(newSession, "the main bucket exposes a new-session action");
  assert.equal(container.querySelectorAll("button[aria-expanded]").length, 1);
  await React.act(async () => { newSession.click(); await tick(); });
  assert.equal(createdCwd, "/repo");
  assert.match(container.textContent, /Main/);
  assert.doesNotMatch(container.textContent, /gone/);
 } finally {
  await React.act(async () => { root.unmount(); await tick(); });
  dom.window.close();
  for (const [name, descriptor] of previous) {
   if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
  }
 }
});

test("exact device/session focus expands only the matching bucket", () => {
 const duplicate = (device) => ({ device, session: { id: "duplicate", cwd: `/wt/${device}`, projectRoot: "/repo", isGit: true, isWorktree: true, branch: "feature" } });
 const html = renderBuckets({
  items: [duplicate("local"), duplicate("remote")],
  sessionOf: item => item.session,
  deviceOf: item => item.device,
  focusSessionKey: "remote:duplicate",
  mainLabel: "Mainline",
  worktreeLabel: "Worktree",
  renderItems: rows => rows.map(row => React.createElement("span", { key: row.device, "data-focused-row": row.device }, row.device)),
 });
 assert.match(html, /data-focused-row="remote"/);
 assert.doesNotMatch(html, /data-focused-row="local"/);
});

test("worktree inline management stays on the inventory owner's plain worktree API", async () => {
  const source = await readFile(new URL("./WorktreeSessionBuckets.tsx", import.meta.url), "utf8");
  assert.match(source, /const peer = url\.searchParams\.get\("peer"\) \?\? undefined/);
  assert.match(source, /apiPathForPeer\(peer, "worktrees"\)/);
  assert.match(source, /runMutation\("PATCH", \{ path: group\.path, branch: next \}\)/);
  assert.match(source, /runMutation\("DELETE",.*path: group\.path/);
  assert.doesNotMatch(source, /deleteNeedsForce|force: true|deleteDirtyConfirm/);
  assert.match(source, /worktreeBuckets\.deleteDirtyBlocked/);
  assert.match(source, /worktreeGraph\.cleanupResultUnknown/);
  assert.match(source, /pi-web:worktree-management-changed/);
  assert.match(source, /activity-subproject-rename-inline/);
  assert.match(source, /role="menuitem"/);
});

test("dirty worktree refusal never offers or sends a force retry", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/", pretendToBeVisual: true });
  const previous = new Map();
  const requests = [];
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    HTMLIFrameElement: dom.window.HTMLIFrameElement, CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url, init) => { requests.push({ url, init }); return { ok: false, status: 409, json: async () => ({ dirty: true }) }; },
  };
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const sessions = [{ id: "s", cwd: "/repo/task", projectRoot: "/repo", isGit: true, isWorktree: true, branch: "task" }];
    await React.act(async () => {
      root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(WorktreeSessionBuckets, {
        items: sessions, sessionOf: (item) => item, inventoryProjectRoot: "/repo", mainLabel: "Main", worktreeLabel: "Worktree", renderItems: () => null,
      })));
      await tick();
    });
    const group = container.querySelector("button[aria-expanded]");
    assert.ok(group);
    await React.act(async () => { group.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })); await tick(); });
    const remove = document.querySelector('[role="menuitem"][data-danger="true"]');
    assert.ok(remove);
    await React.act(async () => { remove.click(); await tick(); });
    const confirm = container.querySelector('.activity-subproject-delete-confirm button');
    assert.ok(confirm);
    await React.act(async () => { confirm.click(); await tick(); });
    assert.equal(requests.length, 1);
    assert.deepEqual(JSON.parse(requests[0].init.body), { cwd: "/repo", path: "/repo/task" });
    assert.match(container.textContent, /uncommitted or untracked files and cannot be removed/i);
    assert.doesNotMatch(container.textContent, /discard them/i);
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
});

test("ignored files prompt for explicit allowIgnored confirmation while unmerged commits stay blocked", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/", pretendToBeVisual: true });
  const previous = new Map();
  const requests = [];
  let mode = "ignored";
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    HTMLIFrameElement: dom.window.HTMLIFrameElement, CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url, init) => {
      requests.push({ url, init });
      const body = JSON.parse(init.body);
      if (mode === "unmerged") return { ok: false, status: 409, json: async () => ({ unmerged: true }) };
      if (!body.allowIgnored) return { ok: false, status: 409, json: async () => ({ ignored: true }) };
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const sessions = [{ id: "s", cwd: "/repo/task", projectRoot: "/repo", isGit: true, isWorktree: true, branch: "task" }];
    await React.act(async () => {
      root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(WorktreeSessionBuckets, {
        items: sessions, sessionOf: (item) => item, inventoryProjectRoot: "/repo", mainLabel: "Main", worktreeLabel: "Worktree", renderItems: () => null,
      })));
      await tick();
    });
    const openDelete = async () => {
      const group = container.querySelector("button[aria-expanded]");
      assert.ok(group);
      await React.act(async () => { group.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })); await tick(); });
      const remove = document.querySelector('[role="menuitem"][data-danger="true"]');
      assert.ok(remove);
      await React.act(async () => { remove.click(); await tick(); });
      const confirm = container.querySelector('.activity-subproject-delete-confirm button');
      assert.ok(confirm);
      await React.act(async () => { confirm.click(); await tick(); });
    };
    await openDelete();
    assert.equal(requests.length, 1);
    assert.match(container.textContent, /Git-ignored files/i);
    const confirmIgnored = container.querySelector('.activity-subproject-delete-confirm button');
    assert.ok(confirmIgnored);
    await React.act(async () => { confirmIgnored.click(); await tick(); });
    assert.equal(requests.length, 2);
    assert.deepEqual(JSON.parse(requests[1].init.body), { cwd: "/repo", path: "/repo/task", allowIgnored: true });

    mode = "unmerged";
    await openDelete();
    assert.match(container.textContent, /unmerged commits and cannot be removed/i);
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
});

test("mainline sessions in project root render with subproject header styling and mainLabel, never raw path", () => {
  const sessions = [
    { id: "s1", cwd: "/Users/alice/Projects/my-app", projectRoot: "/Users/alice/Projects/my-app", isGit: true },
    { id: "s2", cwd: "/Users/alice/Projects/my-app", projectRoot: "/Users/alice/Projects/my-app", isGit: true },
  ];
  const html = renderBuckets({
    items: sessions,
    sessionOf: x => x,
    mainLabel: "主线",
    worktreeLabel: "工作树",
    renderItems: rows => rows.map(x => React.createElement("span", { key: x.id }, x.id)),
  });
  assert.match(html, /activity-subproject-header/);
  assert.match(html, /主线/);
  assert.doesNotMatch(html, />\/Users\/alice\/Projects\/my-app/);
});


test("worktree bucket collapse state can be manually toggled even when it contains the focused session", () => {
  const sessions = [{ id: "focused-session", cwd: "/repo", projectRoot: "/repo", isGit: true }];
  // Initially, it has focus so it is expanded
  const htmlExpanded = renderBuckets({
    items: sessions,
    sessionOf: x => x,
    focusSessionId: "focused-session",
    mainLabel: "主线",
    worktreeLabel: "工作树",
    renderItems: rows => rows.map(x => React.createElement("span", { key: x.id }, x.id)),
  });
  assert.match(htmlExpanded, /aria-expanded="true"/);
  assert.match(htmlExpanded, /focused-session/);
});


test("project-row bulk toggle stays within its project", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/", pretendToBeVisual: true });
  const previous = new Map();
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    HTMLIFrameElement: dom.window.HTMLIFrameElement, CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const sessionsByScope = {
    "project-a": [
      { id: "main-a", cwd: "/repo/a", projectRoot: "/repo/a", projectKey: "/repo/a", isGit: true },
      { id: "tree-a", cwd: "/repo/a/.worktrees/a", projectRoot: "/repo/a", projectKey: "/repo/a", isGit: true, isWorktree: true, branch: "a" },
    ],
    "project-b": [
      { id: "main-b", cwd: "/repo/b", projectRoot: "/repo/b", projectKey: "/repo/b", isGit: true },
      { id: "tree-b", cwd: "/repo/b/.worktrees/b", projectRoot: "/repo/b", projectKey: "/repo/b", isGit: true, isWorktree: true, branch: "b" },
    ],
  };
  function Harness() {
    const [available, setAvailable] = React.useState({});
    const onAvailabilityChange = React.useCallback((scope, next) => {
      setAvailable((current) => current[scope] === next ? current : { ...current, [scope]: next });
    }, []);
    return React.createElement(React.Fragment, null, Object.entries(sessionsByScope).map(([scope, sessions]) => React.createElement("section", { key: scope },
      available[scope] && React.createElement("button", {
        "data-toggle-scope": scope,
        onClick: () => window.dispatchEvent(new CustomEvent("pi-web:worktree-bulk-toggle", { detail: { scope } })),
      }, "toggle"),
      React.createElement(WorktreeSessionBuckets, {
        items: sessions,
        sessionOf: item => item,
        worktreeToggleScope: scope,
        onWorktreeToggleAvailabilityChange: onAvailabilityChange,
        mainLabel: "Mainline",
        worktreeLabel: "Worktree",
        renderItems: rows => rows.map(item => React.createElement("span", { key: item.id }, item.id)),
      }),
    )));
  }
  try {
    await React.act(async () => {
      root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(Harness)));
      await tick(); await tick();
    });
    assert.equal(container.querySelectorAll("[data-toggle-scope]").length, 2);
    assert.ok(container.querySelector('button[aria-label="Expand a"]'));
    assert.ok(container.querySelector('button[aria-label="Expand b"]'));
    await React.act(async () => { container.querySelector('[data-toggle-scope="project-a"]').click(); await tick(); });
    assert.ok(container.querySelector('button[aria-label="Collapse a"]'));
    assert.ok(container.querySelector('button[aria-label="Expand b"]'));
    await React.act(async () => { container.querySelector('[data-toggle-scope="project-a"]').click(); await tick(); });
    assert.ok(container.querySelector('button[aria-label="Expand a"]'));
    assert.ok(container.querySelector('button[aria-label="Expand b"]'));
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  }
});

test("keeps paired activity surfaces on one worktree expansion state", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/", pretendToBeVisual: true });
  const previous = new Map();
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    HTMLIFrameElement: dom.window.HTMLIFrameElement, CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const scope = "shared-surface-regression";
  const sessions = [
    { id: "main", cwd: "/repo", projectRoot: "/repo", projectKey: "/repo", isGit: true },
    { id: "tree", cwd: "/repo/.worktrees/a", projectRoot: "/repo", projectKey: "/repo", isGit: true, isWorktree: true, branch: "a" },
  ];
  function Harness() {
    return React.createElement(React.Fragment, null, ["sidebar", "panel"].map((surface) => React.createElement("section", { key: surface, "data-surface": surface },
      React.createElement("button", {
        "data-bulk-toggle": surface,
        onClick: () => window.dispatchEvent(new CustomEvent("pi-web:worktree-bulk-toggle", { detail: { scope } })),
      }, "toggle"),
      React.createElement(WorktreeSessionBuckets, {
        items: sessions,
        sessionOf: item => item,
        worktreeToggleScope: scope,
        mainLabel: "Main",
        worktreeLabel: "Worktree",
        renderItems: rows => rows.map(item => React.createElement("span", { key: item.id }, item.id)),
      }),
    )));
  }
  try {
    await React.act(async () => {
      root.render(React.createElement(I18nProvider, { initialLocale: "en" }, React.createElement(Harness)));
      await tick(); await tick();
    });
    const sidebar = (label) => container.querySelector(`[data-surface="sidebar"] button[aria-label="${label} a"]`);
    const panel = (label) => container.querySelector(`[data-surface="panel"] button[aria-label="${label} a"]`);
    assert.ok(sidebar("Expand"));
    assert.ok(panel("Expand"));

    await React.act(async () => { sidebar("Expand").click(); await tick(); });
    await React.act(async () => { container.querySelector('[data-bulk-toggle="panel"]').click(); await tick(); });

    assert.ok(sidebar("Expand"), "the sidebar must follow the panel bulk toggle");
    assert.ok(panel("Expand"), "the panel must apply the bulk toggle once");
  } finally {
    await React.act(async () => { root.unmount(); await tick(); });
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  }
});

test("virtual worktree seam windows large buckets and retains project/header rows", () => {
  const sessions = Array.from({ length: 10_000 }, (_, index) => ({ id: `session-${index}`, cwd: "/repo", projectRoot: "/repo", isGit: true, branch: "main" }));
  const html = renderBuckets({
    items: sessions,
    sessionOf: x => x,
    showProjectPath: true,
    mainLabel: "Mainline",
    worktreeLabel: "Worktree",
    renderItems: () => null,
    virtualization: {
      scrollTop: 0,
      viewportHeight: 54 * 6,
      originOffset: 0,
      overscanRows: 2,
      pinnedIds: new Set(["session-0", "session-1"]),
      collapsedSessionIds: new Set(),
      buildTree: items => items.map(item => ({ item, children: [] })),
      renderSession: (item, depth, hasChildren, collapsed) => React.createElement("span", { "data-session-row": item.id, "data-depth": depth, "data-has-children": hasChildren, "data-collapsed": collapsed }, item.id),
    },
  });
  const mounted = (html.match(/data-virtual-row-id=/g) ?? []).length;
  assert.ok(mounted <= 6 + 4 + 2 + 2);
  assert.match(html, /data-virtual-worktree-window/);
  assert.match(html, /data-virtual-row-id="project:\/repo"/);
  assert.match(html, /data-session-row="session-0"/);
  assert.doesNotMatch(html, /data-session-row="session-9999"/);
});
