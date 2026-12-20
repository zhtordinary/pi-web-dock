import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const contextMenu = await readFile(new URL("./SessionContextMenu.tsx", import.meta.url), "utf8");
const sidebar = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const activityPanel = await readFile(new URL("./SessionActivityPanel.tsx", import.meta.url), "utf8");
const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const route = await readFile(new URL("../app/api/sessions/[id]/project/route.ts", import.meta.url), "utf8");

test("project migration is a context-menu action backed by known project targets", () => {
  assert.match(contextMenu, /ArrowRightLeft/);
  assert.match(contextMenu, /sessionActivity\.moveToOtherProject/);
  assert.match(contextMenu, /projectTargets/);
  assert.match(contextMenu, /setProjectMenuOpen\(true\)/);
  assert.doesNotMatch(contextMenu, /setProjectMenuOpen\(\(open\) => !open\)/);
  assert.match(contextMenu, /setSubmenuOpen\(false\);\s*setProjectMenuOpen\(true\)/);
  assert.match(contextMenu, /setProjectMenuOpen\(false\);\s*setSubmenuOpen\(true\)/);
  assert.match(contextMenu, /maxHeight: "min\(480px, calc\(100vh - 24px\)\)"/);
  assert.match(contextMenu, /minHeight: 36/);
  assert.match(contextMenu, /borderBottom: index < availableProjectTargets\.length - 1/);
  assert.match(contextMenu, /display: "flex", alignItems: "center"/);
  assert.match(contextMenu, /sessions\/\$\{encodeURIComponent\(item\.session\.id\)\}\/project/);
  assert.match(contextMenu, /body: JSON\.stringify\(\{ targetCwd \}\)/);
  assert.ok(contextMenu.indexOf("moveToOtherProject") < contextMenu.indexOf("moveToSubproject"));
  assert.doesNotMatch(sidebar, /SessionProjectMoveButton/);
  assert.doesNotMatch(activityPanel, /SessionProjectMoveButton/);
  assert.match(activityPanel, /<SessionContextMenu[\s\S]*projectTargets=\{/);
});

test("the active workspace is explicitly refreshed after the selected session moves", () => {
  assert.match(appShell, /const handleActivitySessionMoved = useCallback/);
  assert.match(appShell, /activeSessionIdRef\.current !== moved\.id/);
  assert.match(appShell, /setActiveCwd\(moved\.cwd\)/);
  assert.match(appShell, /setSelectedSession\(moved\)/);
  assert.match(appShell, /onSessionMoved=\{handleActivitySessionMoved\}/);
});

test("a committed move does not turn post-move inventory refresh into a failure", () => {
  assert.match(route, /moveCommitted = true/);
  assert.match(route, /Failed to read moved session metadata/);
  assert.match(route, /if \(!session && sourceInfo\)/);
  assert.match(route, /projectRoot: targetProject\.projectRoot/);
});
