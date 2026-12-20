import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { addEmptyWorktreeGroups, groupSessionsByWorktree, shortWorktreeLabel, sortWorktreeSessionGroups } = await jiti.import("./worktree-groups.ts");
const session = (id, cwd, extra = {}) => ({ id, cwd, projectRoot: "/repo", projectKey: "/repo", isGit: true, ...extra });
test("main first, distinct actual trees stay separate", () => {
  const input = [session("a", "/wt/a", { isWorktree: true, branch: "feature" }), session("b", "/wt/b", { isWorktree: true, branch: "feature" }), session("m", "/repo", { isWorktree: false, branch: "main" })];
  const groups = groupSessionsByWorktree(input, x => x);
  assert.deepEqual(groups.map(g => g.items.map(x => x.id)), [["m"], ["a"], ["b"]]);
  assert.deepEqual(groups.map(g => g.kind), ["main", "worktree", "worktree"]);
  assert.equal(input[0].id, "a");
});
test("content groups stay above empty groups even when the main tree is empty", () => {
  const groups = sortWorktreeSessionGroups([
    { key: "main", kind: "main", label: "main", path: "/repo", items: [] },
    { key: "worktree", kind: "worktree", label: "task/codex-cycle-evidence", path: "/repo/.worktrees/task", items: [session("active", "/repo/.worktrees/task", { isWorktree: true, branch: "task/codex-cycle-evidence" })] },
  ]);
  assert.deepEqual(groups.map(group => group.label), ["task/codex-cycle-evidence", "main"]);
});

test("worktree labels keep only the final branch segment", () => {
  assert.equal(shortWorktreeLabel("task/codex-cycle-evidence"), "codex-cycle-evidence");
  assert.equal(shortWorktreeLabel("\\\\repo\\\\.worktrees\\\\task"), "task");
});

test("device identity, detached trees and missing metadata never collapse unrelated sessions", () => {
  const input = [{ device: "one", session: session("a", "/wt/a", { isWorktree: true }) }, { device: "two", session: session("b", "/wt/a", { isWorktree: true }) }];
  assert.equal(groupSessionsByWorktree(input, x => x.session, x => x.device).length, 2);
  assert.equal(groupSessionsByWorktree([session("n", "/notes", { projectRoot: undefined, projectKey: undefined, isGit: false, isWorktree: false })], x => x)[0].kind, "project");
  assert.deepEqual(groupSessionsByWorktree([], x => x), []);
});
test("non-Git projects stay ordinary projects even with project identity and branch-shaped metadata", () => {
  const groups = groupSessionsByWorktree([
    session("notes", "/notes", { projectRoot: "/notes", projectKey: "/notes", isGit: false, branch: "main", isWorktree: false }),
  ], x => x);
  assert.equal(groups[0].kind, "project");
  assert.equal(groups[0].label, "/notes");
});
test("same actual tree retains input order and its recorded branch label", () => {
  const input = [session("a", "/wt/a", { isWorktree: true, worktreeBranch: "old-peer" }), session("b", "/wt/a", { isWorktree: true, worktreeBranch: "old-peer" })];
  const groups = groupSessionsByWorktree(input, x => x);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].label, "old-peer");
  assert.deepEqual(groups[0].items, input);
});

test("canonical worktree paths collapse sessions whose cwd spellings differ", () => {
  const canonical = "/repo/.worktrees/feature";
  const input = [
    session("mixed", "/Users/zibuYu/repo/.worktrees/feature", { isWorktree: true, branch: "feature", worktreePath: canonical }),
    session("canonical", canonical, { isWorktree: true, branch: "feature", worktreePath: canonical }),
  ];
  const groups = groupSessionsByWorktree(input, x => x);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].path, canonical);
  assert.deepEqual(groups[0].items, input);
});
test("the same branch stays isolated by project and device", () => {
  const input = [
    { device: "one", session: session("a", "/repo-a/lane", { projectRoot: "/repo-a", projectKey: "/repo-a", isWorktree: true, branch: "lane" }) },
    { device: "two", session: session("b", "/repo-a/lane", { projectRoot: "/repo-a", projectKey: "/repo-a", isWorktree: true, branch: "lane" }) },
    { device: "one", session: session("c", "/repo-b/lane", { projectRoot: "/repo-b", projectKey: "/repo-b", isWorktree: true, branch: "lane" }) },
  ];
  const groups = groupSessionsByWorktree(input, x => x.session, x => x.device);
  assert.equal(groups.length, 3);
  assert.equal(new Set(groups.map(group => group.key)).size, 3);
});
test("verified associations place visible sessions under every matching worktree without duplicating the main group", () => {
  const creator = session("creator", "/repo");
  const linked = session("linked", "/repo/.worktrees/a/src", { isWorktree: true, worktreePath: "/repo/.worktrees/a", branch: "a" });
  const unrelated = session("unrelated", "/repo");
  const stale = session("stale", "/repo/.worktrees/a/src", { isWorktree: true, worktreePath: "/repo/.worktrees/a", branch: "a" });
  const input = [creator, linked, unrelated, stale].map(value => ({ device: "mini", session: value }));
  input.push({ device: "air", session: session("creator", "/repo") });
  const inventory = {
    projectKey: "/repo", deviceId: "mini", associationsAvailable: true, mainPath: "/repo", mainBranch: "main", worktrees: [
      { path: "/repo/.worktrees/a", branch: "a", associations: [{ id: "creator", relations: ["creator"] }, { id: "linked", relations: ["cwd", "task-root"] }, { id: "filtered", relations: ["creator"] }] },
      { path: "/repo/.worktrees/b", branch: "b", associations: [{ id: "creator", relations: ["creator"] }] },
      { path: "/repo/.worktrees/empty", branch: "empty", associations: [] },
    ],
  };
  const groups = groupSessionsByWorktree(input, value => value.session, value => value.device, inventory);
  const miniMain = groups.find(group => group.key === "mini:main:/repo");
  const airMain = groups.find(group => group.key === "air:main:/repo");
  const a = groups.find(group => group.path === "/repo/.worktrees/a");
  const b = groups.find(group => group.path === "/repo/.worktrees/b");
  assert.deepEqual(miniMain?.items.map(value => value.id), ["unrelated"]);
  assert.deepEqual(airMain?.items.map(value => value.id), ["creator"]);
  assert.deepEqual(a?.items.map(value => value.id), ["creator", "linked"]);
  assert.equal(groups.find(group => group.kind === "project" && group.items.some(value => value.id === "stale"))?.items[0].id, "stale", "an absent verified association must not be recreated from cached cwd metadata");
  assert.deepEqual(b?.items.map(value => value.id), ["creator"]);
  assert.deepEqual(groups.find(group => group.path === "/repo/.worktrees/empty")?.items, []);
  assert.deepEqual(a?.associations?.get("linked"), ["cwd", "task-root"]);
});

test("trusted inventory folds removed worktree sessions into one stable main group", () => {
  const removed = session("removed", "/repo/.worktrees/gone/src", { isWorktree: true, worktreePath: "/repo/.worktrees/gone", branch: "gone" });
  const ordinary = session("ordinary", "/repo", { isWorktree: false, branch: "main" });
  const inventory = { projectKey: "/repo", deviceId: "mini", associationsAvailable: true, mainPath: "/actual/repo", mainBranch: "main", worktrees: [] };
  for (const input of [[removed], [removed, ordinary], [ordinary, removed]]) {
    const groups = groupSessionsByWorktree(input.map(value => ({ device: "mini", session: value })), row => row.session, row => row.device, inventory);
    assert.equal(groups.filter(group => group.kind === "worktree").length, 0);
    const main = groups.find(group => group.kind === "main");
    assert.ok(main);
    assert.equal(main.path, "/actual/repo");
    assert.equal(main.branch, "main");
    assert.deepEqual(main.items.map(value => value.id), input.map(value => value.id));
  }

  const oneRemaining = { ...inventory, worktrees: [{ path: "/repo/.worktrees/other", branch: "other", associations: [] }] };
  const singleRemoved = groupSessionsByWorktree([{ device: "mini", session: removed }], row => row.session, row => row.device, oneRemaining);
  assert.equal(singleRemoved.find(group => group.kind === "main")?.path, "/actual/repo");
  assert.equal(singleRemoved.some(group => group.path === "/repo/.worktrees/gone"), false);
});

test("trusted projection supports multi-tree membership and only falls back after all links disappear", () => {
  const creator = session("creator", "/repo");
  const linked = (path) => ({ path, branch: path.endsWith("/a") ? "a" : "b", associations: [{ id: "creator", relations: ["creator"] }] });
  const both = { projectKey: "/repo", deviceId: "mini", associationsAvailable: true, mainPath: "/repo", mainBranch: "main", worktrees: [linked("/repo/.worktrees/a"), linked("/repo/.worktrees/b")] };
  const groups = groupSessionsByWorktree([{ device: "mini", session: creator }], row => row.session, row => row.device, both);
  assert.deepEqual(groups.filter(group => group.kind === "worktree").map(group => group.path), ["/repo/.worktrees/a", "/repo/.worktrees/b"]);
  assert.equal(groups.some(group => group.kind === "main"), false);

  const one = { ...both, worktrees: [linked("/repo/.worktrees/b")] };
  const retained = groupSessionsByWorktree([{ device: "mini", session: creator }], row => row.session, row => row.device, one);
  assert.deepEqual(retained.find(group => group.path === "/repo/.worktrees/b")?.items.map(value => value.id), ["creator"]);
  assert.equal(retained.some(group => group.kind === "main"), false);

  const none = { ...one, worktrees: [{ path: "/repo/.worktrees/b", branch: "b", associations: [] }] };
  const fallback = groupSessionsByWorktree([{ device: "mini", session: creator }], row => row.session, row => row.device, none);
  assert.equal(fallback.find(group => group.kind === "main")?.path, "/repo");
  assert.equal(fallback.some(group => group.path === "/repo/.worktrees/b" && group.items.length > 0), false);
});

test("trusted grouping keeps identity failures isolated from cwd evidence", () => {
  const inventory = {
    projectKey: "/repo", deviceId: "mini", associationsAvailable: true, mainPath: "/repo", mainBranch: "main",
    worktrees: [
      { path: "/repo/.worktrees/rebuilt", branch: "rebuilt", associations: [] },
      { path: "/repo/.worktrees/other", branch: "other", associations: [{ id: "bound-only", relations: ["task-root"] }] },
    ],
  };
  const boundOnly = session("bound-only", "/repo", { isWorktree: false });
  const noOtherAssociation = { ...inventory, worktrees: [inventory.worktrees[0]] };
  const mainGroups = groupSessionsByWorktree([{ device: "mini", session: boundOnly }], row => row.session, row => row.device, noOtherAssociation);
  assert.equal(mainGroups.find(group => group.kind === "main")?.items[0].id, "bound-only", "an invalid old binding does not attach to a rebuilt path");
  const retainedGroups = groupSessionsByWorktree([{ device: "mini", session: boundOnly }], row => row.session, row => row.device, inventory);
  assert.deepEqual(retainedGroups.find(group => group.path === "/repo/.worktrees/other")?.items.map(value => value.id), ["bound-only"], "a separate valid association keeps the session in the surviving tree");
  assert.equal(retainedGroups.some(group => group.kind === "main"), false);

  const cwdEvidence = session("cwd-evidence", "/repo/.worktrees/rebuilt/src", { isWorktree: true, worktreePath: "/repo/.worktrees/rebuilt" });
  const cwdInventory = { ...inventory, worktrees: [{ path: "/repo/.worktrees/rebuilt", branch: "rebuilt", associations: [{ id: "cwd-evidence", relations: ["cwd"] }] }] };
  assert.equal(groupSessionsByWorktree([{ device: "mini", session: cwdEvidence }], row => row.session, row => row.device, cwdInventory).find(group => group.path.endsWith("/rebuilt"))?.items[0].id, "cwd-evidence");

  const unknown = session("unknown", "/repo/.worktrees/rebuilt/src", { isWorktree: true, worktreePath: "/repo/.worktrees/rebuilt" });
  const unknownGroups = groupSessionsByWorktree([{ device: "mini", session: unknown }], row => row.session, row => row.device, inventory);
  assert.equal(unknownGroups.find(group => group.kind === "project")?.items[0].id, "unknown", "an unverified current worktree path stays isolated");
});

test("grouping is display-only and accepts frozen session records", () => {
  const value = Object.freeze(session("frozen", "/repo/.worktrees/gone", { isWorktree: true, worktreePath: "/repo/.worktrees/gone", branch: "gone" }));
  const before = { cwd: value.cwd, worktreePath: value.worktreePath, projectRoot: value.projectRoot, isWorktree: value.isWorktree };
  const groups = groupSessionsByWorktree([{ device: "mini", session: value }], row => row.session, row => row.device, {
    projectKey: "/repo", deviceId: "mini", associationsAvailable: true, mainPath: "/repo", mainBranch: "main", worktrees: [],
  });
  assert.equal(groups[0].kind, "main");
  assert.deepEqual({ cwd: value.cwd, worktreePath: value.worktreePath, projectRoot: value.projectRoot, isWorktree: value.isWorktree }, before);
});

test("trusted main fallback stays isolated by device and project scope", () => {
  const inventory = {
    projectKey: "/repo", deviceId: "mini", associationsAvailable: true, mainPath: "/repo", mainBranch: "main",
    worktrees: [{ path: "/repo/.worktrees/live", branch: "live", associations: [] }],
  };
  const rows = [
    { device: "mini", session: session("same", "/repo/.worktrees/removed", { isWorktree: true, worktreePath: "/repo/.worktrees/removed" }) },
    { device: "air", session: session("same", "/repo/.worktrees/removed", { isWorktree: true, worktreePath: "/repo/.worktrees/removed" }) },
    { device: "mini", session: session("same", "/other/.worktrees/removed", { projectRoot: "/other", projectKey: "/other", isWorktree: true, worktreePath: "/other/.worktrees/removed" }) },
  ];
  const groups = groupSessionsByWorktree(rows, row => row.session, row => row.device, inventory);
  const miniMain = groups.find(group => group.key === "mini:main:/repo");
  assert.deepEqual(miniMain?.items.map(value => value.id), ["same"]);
  assert.equal(groups.some(group => group.key === "air:main:/repo"), false, "another device does not inherit this device's trusted fallback");
  assert.equal(groups.some(group => group.key === "mini:main:/other"), false, "another project does not inherit this project's trusted fallback");
  assert.equal(new Set(groups.map(group => group.key)).size, groups.length);
});

test("linked worktrees without sessions get their own rows, scoped like session rows", () => {
  const groups = groupSessionsByWorktree([
    { device: "one", session: session("a", "/repo-worktrees/lane", { isWorktree: true, branch: "lane" }) },
  ], x => x.session, x => x.device);
  addEmptyWorktreeGroups(groups, [
    { path: "/repo-worktrees/lane", branch: "lane" },
    { path: "/repo-worktrees/moved-lane", branch: "lane" },
    { path: "/repo-worktrees/侧边提问", branch: "侧边提问" },
    { path: "/repo-worktrees/detached", branch: null },
  ], "/repo", "one");
  const rows = new Map(sortWorktreeSessionGroups(groups).map(group => [group.path, [group.kind, group.label, group.items.map(item => item.id)]]));
  assert.deepEqual(Object.fromEntries(rows), {
    "/repo-worktrees/lane": ["worktree", "lane", ["a"]],
    "/repo-worktrees/侧边提问": ["worktree", "侧边提问", []],
    "/repo-worktrees/detached": ["worktree", "/repo-worktrees/detached", []],
  });
  addEmptyWorktreeGroups(groups, [{ path: "/repo-worktrees/侧边提问", branch: "侧边提问" }], "/repo", "two");
  assert.equal(groups.filter(group => group.path === "/repo-worktrees/侧边提问").length, 2);
});
