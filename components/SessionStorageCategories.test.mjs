import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const [activityPanel, sessionContextMenu, appShell, sessionRunsRoute, sessionSearchRoute, sessionsRoute, storageScope, favoritesRoute, categoriesRoute, zhCN] = await Promise.all([
  readFile(new URL("./SessionActivityPanel.tsx", import.meta.url), "utf8"),
  readFile(new URL("./SessionContextMenu.tsx", import.meta.url), "utf8"),
  readFile(new URL("./AppShell.tsx", import.meta.url), "utf8"),
  readFile(new URL("../app/api/session-runs/route.ts", import.meta.url), "utf8"),
  readFile(new URL("../app/api/sessions/search/route.ts", import.meta.url), "utf8"),
  readFile(new URL("../app/api/sessions/route.ts", import.meta.url), "utf8"),
  readFile(new URL("../lib/session-storage-scope.ts", import.meta.url), "utf8"),
  readFile(new URL("../app/api/favorites/route.ts", import.meta.url), "utf8"),
  readFile(new URL("../app/api/session-categories/route.ts", import.meta.url), "utf8"),
  readFile(new URL("../lib/i18n/messages/zh-CN.ts", import.meta.url), "utf8"),
]);

test("device dropdown收纳 group contains 隐藏页, 收藏页, 待讨论, 待修改, 待验证, 已完成", () => {
  assert.match(activityPanel, /const TO_DISCUSS_PAGE_VALUE = "__to_discuss_page__"/);
  assert.match(activityPanel, /const TO_REVISE_PAGE_VALUE = "__to_revise_page__"/);
  assert.match(activityPanel, /const TO_VERIFY_PAGE_VALUE = "__to_verify_page__"/);
  assert.match(activityPanel, /const COMPLETED_PAGE_VALUE = "__completed_page__"/);
  assert.match(activityPanel, /collectionOptions = \[[\s\S]*?hiddenPageOption[\s\S]*?favoritesPageOption[\s\S]*?toDiscussPageOption[\s\S]*?toRevisePageOption[\s\S]*?toVerifyPageOption[\s\S]*?completedPageOption/);
  assert.match(zhCN, /"sessionActivity\.toDiscussPage": "待讨论"/);
  assert.match(zhCN, /"sessionActivity\.toRevisePage": "待修改"/);
  assert.match(zhCN, /"sessionActivity\.toVerifyPage": "待验证"/);
  assert.match(zhCN, /"sessionActivity\.completedPage": "已完成"/);
});

test("session rows keep rename in the context menu and expose collection removal", () => {
  const panelRow = activityPanel.slice(activityPanel.indexOf("function SessionActivityRow("), activityPanel.indexOf("function SessionActivitySidebarRow("));
  const sidebarRow = activityPanel.slice(activityPanel.indexOf("function SessionActivitySidebarRow("), activityPanel.indexOf("function ActivitySearchHitRow("));
  assert.doesNotMatch(panelRow, /<Pencil size=\{12\}/);
  assert.doesNotMatch(sidebarRow, /<Pencil size=\{12\}/);
  assert.match(activityPanel, /onRename=\{\(\) => \{ setName\(item\.session\.name \?\? ""\); setEditing\(true\); \}\}/);
  assert.match(activityPanel, /onRemoveFromCollection/);
  assert.match(activityPanel, /onUnhide \|\| onRemoveFromCollection/);
  assert.match(activityPanel, /title=\{t\(onUnhide \? "sessionActivity\.unhideSession" : "sessionActivity\.removeFromCollection"\)\}/);
  assert.match(activityPanel, /\{onUnhide \? <EyeOff size=\{12\} strokeWidth=\{2\} \/> : <BookmarkMinus size=\{12\} strokeWidth=\{2\} \/>\}/);
  assert.match(activityPanel, /onContextMenu=\{\(event\) => \{[\s\S]*?openContextMenu\(event\.clientX, event\.clientY\);/);
  assert.match(activityPanel, /<SessionContextMenu/);
  assert.match(zhCN, /"sessionActivity\.removeFromCollection": "取消收纳"/);
});

test("SessionContextMenu keeps move, management, and collection groups in order", () => {
  const subprojectPos = sessionContextMenu.indexOf('t("sessionActivity.moveToSubproject")');
  const subagentsPos = sessionContextMenu.indexOf('t("sidebar.showSubagents")');
  const renamePos = sessionContextMenu.indexOf('t("sessionActivity.rename")');
  const archivePos = sessionContextMenu.indexOf('t("sessionActivity.archive")');
  const deletePos = sessionContextMenu.indexOf('t("sessionActivity.delete")');
  const favoritePos = sessionContextMenu.indexOf('t("sessionActivity.favoriteSession")');
  const toDiscussPos = sessionContextMenu.indexOf('t("sessionActivity.toDiscuss")');
  const toRevisePos = sessionContextMenu.indexOf('t("sessionActivity.toRevise")');
  const toVerifyPos = sessionContextMenu.indexOf('t("sessionActivity.toVerify")');
  const completedPos = sessionContextMenu.indexOf('t("sessionActivity.completed")');
  const hidePos = sessionContextMenu.indexOf('t("sessionActivity.hideSession")');
  const unhidePos = sessionContextMenu.indexOf('t("sessionActivity.unhideSession")');

  assert.ok(subprojectPos > 0, "moveToSubproject exists in context menu");
  assert.ok(subagentsPos > subprojectPos && subagentsPos < renamePos, "subagent visibility ends the move group");
  assert.ok(renamePos > subagentsPos && renamePos < archivePos, "rename starts the management group");
  assert.ok(archivePos > renamePos && archivePos < deletePos, "archive follows rename");
  assert.ok(deletePos > archivePos && deletePos < hidePos, "delete ends the management group");
  assert.ok(hidePos > deletePos && hidePos < favoritePos, "hide is first in the collection section");
  assert.ok(unhidePos > deletePos && unhidePos < favoritePos, "unhide is first in the collection section");
  assert.ok(toDiscussPos > favoritePos, "toDiscuss comes after favorite");
  assert.ok(toRevisePos > toDiscussPos, "toRevise comes after toDiscuss");
  assert.ok(toVerifyPos > toRevisePos, "toVerify comes after toRevise");
  assert.ok(completedPos > toVerifyPos, "completed comes after toVerify");
  assert.match(sessionContextMenu, /style=\{\{ \.\.\.contextMenuItemStyle, color: "#f59e0b" \}\}/, "rename is orange");
});

test("session-runs API supports to_discuss, to_revise, to_verify, and completed scopes", () => {
  assert.match(sessionRunsRoute, /"to_discuss" \| "to_revise" \| "to_verify" \| "completed"/);
  assert.match(sessionRunsRoute, /scope === "to_discuss"/);
  assert.match(sessionRunsRoute, /scope === "to_revise"/);
  assert.match(sessionRunsRoute, /scope === "to_verify"/);
  assert.match(sessionRunsRoute, /scope === "completed"/);
});

test("all storage scopes use one exclusive projection", () => {
  assert.match(activityPanel, /resolveActivityScope[\s\S]*toDiscussView[\s\S]*return "to_discuss"/);
  assert.match(storageScope, /function sessionStorageScopeFor/);
  assert.match(storageScope, /if \(membership\.hidden\) return "hidden"/);
  assert.match(storageScope, /if \(membership\.favorite\) return "favorites"/);
  assert.match(sessionRunsRoute, /const classification = sessionStorageScopeFor/);
  assert.match(sessionRunsRoute, /favorite: item\.favorite === true/);
  assert.match(sessionRunsRoute, /hidden: isHiddenInState/);
  assert.match(sessionRunsRoute, /favorite: classification === "favorites"/);
  assert.match(sessionSearchRoute, /matchesSessionStorageScope\(storageScope/);
  assert.match(sessionsRoute, /function filterDefaultSessions[\s\S]*matchesSessionStorageScope\("normal"/);
  assert.match(favoritesRoute, /selectSessionStorage\(body\.id\.trim\(\), "favorites"\)/);
  assert.match(categoriesRoute, /selectSessionStorage\(body\.id\.trim\(\), body\.category\)/);
  assert.doesNotMatch(activityPanel, /item\.favorite && \([\s\S]*?sessionActivity\.favoritesPage/);
});

test("AppShell synchronizes and restores to_discuss, to_revise, to_verify, and completed scopes", () => {
  assert.match(appShell, /toDiscussScope/);
  assert.match(appShell, /toReviseScope/);
  assert.match(appShell, /toVerifyScope/);
  assert.match(appShell, /completedScope/);
  assert.match(appShell, /setToDiscussView/);
  assert.match(appShell, /setToReviseView/);
  assert.match(appShell, /setToVerifyView/);
  assert.match(appShell, /setCompletedView/);
});
