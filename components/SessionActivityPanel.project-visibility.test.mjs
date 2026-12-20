import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("./SessionActivityPanel.tsx", import.meta.url), "utf8");
function callback(name, end, context) {
  const start = source.indexOf(`  const ${name} =`);
  assert.ok(start >= 0, name);
  const finish = source.indexOf(end, start);
  assert.ok(finish > start, end);
  const code = ts.transpileModule(source.slice(start, finish) + `\nglobalThis.extracted = ${name};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const sandbox = { Error, useCallback: fn => fn, ...context };
  vm.runInNewContext(code, sandbox);
  return sandbox.extracted;
}
const project = { projectKey: "path:/project", key: "path:/project\u0000peer", deviceId: "peer", label: "Project", deviceName: "Peer" };
const t = key => key;

test("project mutation awaits the real owner-device write without publishing a success notice", async () => {
  let finish;
  let args;
  const change = callback("changeProjectVisibility", "\n  const setFavorite", {
    setHidden: (...values) => { args = values; return new Promise(resolve => { finish = resolve; }); }, t,
  });
  const pending = change(project, true);
  assert.deepEqual(args, ["project", "path:/project", true, "peer"]);
  finish(true);
  await pending;
  const undo = change(project, false);
  assert.deepEqual(args, ["project", "path:/project", false, "peer"]);
  finish(true);
  await undo;
});

test("failed project writes propagate to the menu", async () => {
  const change = callback("changeProjectVisibility", "\n  const setFavorite", {
    setHidden: async () => false, t,
  });
  await assert.rejects(change(project, true), /projectVisibilityFailed/);
});

test("project visibility updates the local projection before background refresh", () => {
  const start = source.indexOf("  const setHidden =");
  const finish = source.indexOf("\n  const changeProjectVisibility", start);
  assert.ok(start >= 0 && finish > start);
  const flow = source.slice(start, finish);
  assert.match(flow, /setData\(\(previous\) =>/);
  assert.match(flow, /removeFromCurrentScope/);
  assert.match(flow, /knownProjects/);
  assert.match(flow, /void refresh\(deviceId, true\)/);
  assert.doesNotMatch(flow, /await refresh\(deviceId, true\)/);
});

test("project menu stays busy until completion and stays open on failure", async () => {
  for (const fails of [false, true]) {
    let finish;
    let closed = false;
    let error = null;
    let busy;
    const action = () => new Promise((resolve, reject) => { finish = () => fails ? reject(new Error("write failed")) : resolve(); });
    const toggle = callback("toggleHidden", "\n  const toggleAutoHideEmptySubprojects", {
      onHide: action, onUnhide: undefined, setBusy: value => { busy = value; },
      setError: value => { error = value; }, closeMenu: () => { closed = true; }, t,
    });
    const pending = toggle();
    assert.equal(busy, "hide");
    assert.equal(closed, false);
    finish();
    await pending;
    assert.equal(closed, !fails);
    assert.equal(error, fails ? "write failed" : null);
    assert.equal(busy, null);
  }
});

test("both activity surfaces keep project visibility actions without a success notice", () => {
  assert.doesNotMatch(source, /ProjectVisibilityNotice|projectVisibilityNotice/);
  assert.doesNotMatch(source, /sessionActivity.projectHidden|sessionActivity.projectRestored/);
  assert.equal((source.match(/onChangeVisibility=\{activity\.changeProjectVisibility\}/g) ?? []).length, 2);
  assert.match(source, /sessionActivity\.projectVisibilityFailed/);
  const groups = [
    ...source.matchAll(/onUnhide=\{\(state\.group === "project" \|\| state\.group === "worktree"\)[^\n]+/g),
    ...source.matchAll(/onUnhide=\{\(filters\.group === "project" \|\| filters\.group === "worktree"\)[^\n]+/g),
  ].map(([value]) => value);
  const hideGroups = [
    ...source.matchAll(/onHide=\{\(state\.group === "project" \|\| state\.group === "worktree"\)[^\n]+/g),
    ...source.matchAll(/onHide=\{\(filters\.group === "project" \|\| filters\.group === "worktree"\)[^\n]+/g),
  ].map(([value]) => value);
  assert.equal(groups.length, 2);
  assert.equal(hideGroups.length, 2);
  for (const group of [...groups, ...hideGroups]) {
    assert.match(group, /groupProject\?\.hidden/);
    assert.doesNotMatch(group, /void activity/);
  }
  assert.match(source, /hidden: item\.projectHidden/);
  assert.match(source, /hidden: entry\.hidden \?\? existing\?\.hidden/);
  assert.equal((source.match(/activity\.groups\.length === 0/g) ?? []).length, 2, "empty registered hidden projects do not get a false empty-state message");
});

test("worktree grouping exposes the same saved empty-project removal action", () => {
  assert.equal((source.match(/canDelete=\{canDeleteProject\}/g) ?? []).length, 2);
  assert.equal((source.match(/onDelete=\{canDeleteProject && groupProject \?/g) ?? []).length, 2);
});

test("project filters keep their width and use the existing top dropdown for hidden-page navigation", () => {
  const filter = source.slice(source.indexOf("function ActivityProjectFilter("), source.indexOf("interface SessionActivityDataOptions"));
  assert.doesNotMatch(filter, /onOpenHidden|viewHiddenProjects|hiddenProjects|<EyeOff/);
  assert.match(filter, /onHide=\{allowProjectHiding && !contextMenu\.info\.hidden/);
  assert.match(filter, /onUnhide=\{contextMenu\.info\.hidden/);
  assert.match(source, /allowProjectHiding=\{activityScope !== "hidden" && Boolean\(onOpenHidden\)\}/);
  assert.match(source, /allowProjectHiding=\{!hidden && Boolean\(onOpenHidden\)\}/);
  const dropdown = source.slice(source.indexOf("function ActivityDeviceFilter("), source.indexOf("function FilterSelect("));
  assert.match(dropdown, /if \(next === HIDDEN_PAGE_VALUE\)/);
  assert.match(dropdown, /if \(!hiddenView\) onOpenHidden\?\.\(\)/);
  assert.match(dropdown, /onOpenHidden \? \[hiddenPageOption\] : \[\]/);
});

test("local and remote new-session flows do not opt out of project hiding", async () => {
  const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  for (const [start, end] of [["  const handleNewSession =", "  const handleActivityProjectCwdChange"], ["  const handleNewActivitySession =", "  // 嵌入页收到外层活动面板"]]) {
    const flow = shell.slice(shell.indexOf(start), shell.indexOf(end, shell.indexOf(start)));
    assert.ok(flow.length > 0);
    assert.doesNotMatch(flow, /setHiddenView\(false\)|restoreSessionForStorage|setHidden\(/);
  }
});

test("alignHiddenRelationActivityProjects aligns cross-project subagent items onto their parent project", async () => {
  const start = source.indexOf("function alignHiddenRelationActivityProjects(");
  const finish = source.indexOf("\ninterface ActivitySessionNode", start);
  assert.ok(start >= 0 && finish > start);
  const code = ts.transpileModule(
    source.slice(start, finish) + "\nglobalThis.align = alignHiddenRelationActivityProjects;",
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const sandbox = {
    itemKey: (item) => `${item.device.id}:${item.session.id}`,
    isHiddenRelation: (relation) => relation?.kind === "subagent" || relation?.kind === "side",
    projectKeysMatch: (a, b) => a === b,
  };
  vm.runInNewContext(code, sandbox);

  const device = { id: "remote-1", name: "Remote" };
  const parent = {
    device,
    projectKey: "/repo/main",
    projectLabel: "main",
    projectHidden: false,
    session: { id: "p1", cwd: "/repo/main", projectRoot: "/repo/main", projectKey: "/repo/main", isGit: true, branch: "reader" },
  };
  const child = {
    device,
    projectKey: "/other/pkg",
    projectLabel: "pkg",
    projectHidden: false,
    session: {
      id: "c1",
      cwd: "/other/pkg",
      projectRoot: "/other/pkg",
      projectKey: "/other/pkg",
      isGit: false,
      relation: { kind: "subagent", parentSessionId: "p1", profile: "explore", description: "x", status: "completed" },
    },
  };
  const grandchild = {
    device,
    projectKey: "/tmp/scratch",
    projectLabel: "scratch",
    projectHidden: false,
    session: {
      id: "g1",
      cwd: "/tmp/scratch",
      projectRoot: "/tmp/scratch",
      projectKey: "/tmp/scratch",
      relation: { kind: "subagent", parentSessionId: "c1", profile: "review", description: "y", status: "completed" },
    },
  };

  const aligned = sandbox.align([parent, child, grandchild]);
  assert.equal(aligned[1].projectKey, "/repo/main");
  assert.equal(aligned[1].projectLabel, "main");
  assert.equal(aligned[1].session.cwd, "/other/pkg");
  assert.equal(aligned[1].session.projectRoot, "/repo/main");
  assert.equal(aligned[1].session.branch, "reader");
  assert.equal(aligned[2].projectKey, "/repo/main");
  assert.equal(aligned[2].session.cwd, "/tmp/scratch");
});

test("activity panel projects and project groups ignore hidden child sessions so no ownerless project appears", () => {
  const projectsBlock = source.slice(source.indexOf("  const projects = useMemo("), source.indexOf("  useEffect(() => {", source.indexOf("  const projects = useMemo(")));
  assert.match(projectsBlock, /for \(const item of alignedSessions\)/);
  assert.match(projectsBlock, /if \(isHiddenRelation\(item\.session\.relation\)\) continue;/);
  const groupsBlock = source.slice(source.indexOf("  const groups = useMemo<ActivityGroup[]>("), source.indexOf("  const showProjectDeviceGroups =", source.indexOf("  const groups = useMemo<ActivityGroup[]>(")));
  assert.match(groupsBlock, /if \(isProjectGroup && isHiddenRelation\(item\.session\.relation\) && !projectKeysInScope\?\.has\(key\)\) continue;/);
});

test("sidebar group headers use a leaf marker for empty groups and order content first", () => {
  assert.match(source, /function sortActivityGroups\(groups: readonly ActivityGroup\[\]\)/);
  assert.match(source, /return sortActivityGroups\(result\);/);
  assert.equal((source.match(/const hasGroupContent = visibleGroupItems\.length > 0;/g) ?? []).length, 2);
  assert.match(source, /activity-group-toggle-empty/);
  assert.match(source, /activity-subproject-toggle-empty/);
});
