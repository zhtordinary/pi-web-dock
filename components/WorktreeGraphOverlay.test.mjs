import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
import { testTranslator } from "./test-locale.mjs";

const source = await readFile(new URL("./WorktreeGraphOverlay.tsx", import.meta.url), "utf8");
const messageSources = await Promise.all([
  readFile(new URL("../lib/i18n/messages/en.ts", import.meta.url), "utf8"),
  readFile(new URL("../lib/i18n/messages/zh-CN.ts", import.meta.url), "utf8"),
  readFile(new URL("../lib/i18n/messages/zh-TW.ts", import.meta.url), "utf8"),
]);
const jiti = createJiti(import.meta.url, { fsCache: false, tsconfigPaths: true, jsx: { runtime: "automatic" } });
const { WORKTREE_GRAPH_GEOMETRY, getWorktreeGraphMarkerLeft } = await jiti.import("./WorktreeGraphOverlay.tsx");

test("status tabs filter timeline rows without requiring a search term", () => {
  assert.match(source, /filterTab === "active"/);
  assert.match(source, /const hasWorktreeFilter = filterTab !== "all" \|\| search\.trim\(\)\.length > 0/);
  assert.match(source, /hasWorktreeFilter\s*&&\s*!node\.isMainHead/);
  assert.doesNotMatch(source, /search \? matchedPaths\.has\(w\.path\) : true/);
  assert.doesNotMatch(source, /filterTab === "(?:merged|wip)"|worktreeGraph\.filter(?:Merged|Wip)/);
  for (const messages of messageSources) assert.doesNotMatch(messages, /"worktreeGraph\.filter(?:Merged|Wip)(?:Hint)?"/);
});

test("worktree rows use the graph batch dirty projection and refresh inspection by path", () => {
  assert.match(source, /dirtySummary\?\.hasUncommitted/);
  assert.match(source, /data-testid="worktree-wip-inline"/);
  assert.match(source, /data-testid="worktree-wip-unavailable"/);
  assert.match(source, /dirtySummary\?\.state === "unavailable"/);
  assert.match(source, /worktreeGraph\.subtitle/);
  assert.doesNotMatch(source, /wip: graph\.counts\.wip/);
  assert.match(source, /inspection\?\.path === selectedWorktree\.path/);
  assert.match(source, /if \(!selectedPath \|\| !projectRoot \|\| !open \|\| !graphFresh\)/);
  assert.match(source, /\[selectedPath, projectRoot, remotePeer, open, graph, graphFresh\]/);
});

test("delta counts use explicit topology copy", () => {
  assert.match(source, /worktreeGraph\.aheadBehind/);
  assert.match(source, /worktreeGraph\.deltaBasisHint/);
});

test("selection follows the visible worktree set", () => {
  assert.match(source, /filteredWorktrees\.some\(\(w\) => w\.path === currentPath\)/);
  assert.match(source, /if \(filteredWorktrees\.length > 0\) return filteredWorktrees\[0\]\?\.path \?\? null/);
});

test("at-base rows keep a visible diamond marker", () => {
  assert.match(source, /selectedWorktree\.status === "at_base"[\s\S]*?1\.5px solid var\(--text-dim\)/);
  assert.match(source, /wt\.status === "at_base"[\s\S]*?1\.5px solid var\(--text-dim\)/);
  assert.match(source, /worktreeGraph\.filterAtBase/);
});

test("legend translations leave status icons to the CSS markers", () => {
  for (const messages of messageSources) {
    assert.doesNotMatch(messages, /"worktreeGraph\.legendActive":\s*"[○●◇■]/);
    assert.doesNotMatch(messages, /"worktreeGraph\.legendMerged":\s*"[○●◇■]/);
    assert.doesNotMatch(messages, /"worktreeGraph\.legendAtBase":\s*"[○●◇■]/);
    assert.doesNotMatch(messages, /"worktreeGraph\.legendMain":\s*"[○●◇■]/);
  }
  assert.match(source, /worktreeGraph\.legendActive/);
  assert.match(source, /worktreeGraph\.legendMerged/);
  assert.match(source, /worktreeGraph\.legendAtBase/);
  assert.match(source, /worktreeGraph\.legendMain/);
});

test("at-base diamond markers use the compact size while other markers keep their size", () => {
  assert.match(source, /width: selectedWorktree\.status === "at_base" \? 9 : 10,/);
  assert.match(source, /height: selectedWorktree\.status === "at_base" \? 9 : 10,/);
  assert.match(source, /width: wt\.status === "at_base" \? 9 : 10,/);
  assert.match(source, /height: wt\.status === "at_base" \? 9 : 10,/);
});

test("mainline nodes center on the spine while worktree status markers stay inside cards", () => {
  const spineCenter = WORKTREE_GRAPH_GEOMETRY.spineLeft + WORKTREE_GRAPH_GEOMETRY.spineWidth / 2;
  for (const size of [WORKTREE_GRAPH_GEOMETRY.headSize, WORKTREE_GRAPH_GEOMETRY.commitSize]) {
    const markerLeft = getWorktreeGraphMarkerLeft(size);
    assert.equal(
      WORKTREE_GRAPH_GEOMETRY.timelinePaddingLeft + markerLeft + size / 2,
      spineCenter,
    );
  }
  assert.match(source, /left: node\.isMainHead[\s\S]*?getWorktreeGraphMarkerLeft\(WORKTREE_GRAPH_GEOMETRY\.headSize\)/);
  assert.match(source, /width: node\.isMainHead \? WORKTREE_GRAPH_GEOMETRY\.headSize : WORKTREE_GRAPH_GEOMETRY\.commitSize,/);
  assert.match(source, /boxSizing: "border-box"/);
  assert.match(source, /position: "absolute",\s*left: WORKTREE_GRAPH_GEOMETRY\.statusMarkerLeft,\s*top: "50%"/);
  assert.match(source, /padding: "6px 10px 6px 24px"/);
  assert.match(source, /translateY\(-50%\) rotate\(45deg\)/);
  assert.doesNotMatch(source, /position: "absolute",\s*left: -26,\s*top: "50%"/);
});

test("graph removal never requests force, requires explicit confirmation for ignored files, and keeps live/unmerged/dirty protection", () => {
  assert.match(source, /apiPathForPeer\(remotePeer, "worktrees"\)/);
  assert.match(source, /method: "DELETE"/);
  assert.doesNotMatch(source.slice(source.indexOf("handleDeleteWorktree"), source.indexOf("toggleNodeSection")), /\bforce\s*:\s*true/);
  assert.match(source, /allowIgnored: true/);
  assert.match(source, /selectedWorktree\.status === "active"/);
  assert.match(source, /hasLiveAssociatedSession/);
  assert.match(source, /selectedWorktree\.dirtySummary\?\.state !== "clean"/);
  assert.doesNotMatch(source, /disabled=\{[^}]*ignoredCount/);
  assert.doesNotMatch(source, /disabled=\{[^}]*associatedSessionsIncomplete/);
  assert.match(source, /res\.status === 502 \|\| res\.status === 504/);
  assert.match(source, /worktreeGraph\.cleanupResultUnknown/);
  assert.match(source, /worktreeGraph\.removeConfirmIgnored/);
  assert.match(source, /window\.confirm\(promptText\)/);
  assert.match(testTranslator("en")("worktreeGraph.removeConfirm"), /branch is kept/i);
  assert.match(testTranslator("en")("worktreeGraph.removeConfirmIgnored"), /ignored files/i);
});

test("main worktree renders directly under the main head node with one dirty status badge", () => {
  assert.match(source, /const nodeMain = \(node\.mainPaths \?\? \[\]\)/);
  assert.match(source, /nodeMain\.map\(\(wt\) => renderWorktreeRow\(wt\)\)/);
  assert.match(source, /data-testid="worktree-wip-inline"/);
  const nodeHeader = source.slice(source.indexOf("{/* Node Header Row */}"), source.indexOf("{/* Main Worktree */}"));
  assert.doesNotMatch(nodeHeader, /dirtySummary|wipFiles|worktree-wip-inline/);
});

test("main worktree uses the primary label and hides associated sessions", () => {
  assert.match(source, /const showAssociatedSessions = Boolean\(selectedWorktree && !selectedWorktree\.isMain\)/);
  assert.match(source, /\{showAssociatedSessions && \(\s*<section data-testid="worktree-associated-sessions"/);
  assert.equal(testTranslator("en")("worktreeGraph.sourceMain"), "Main Worktree");
  assert.equal(testTranslator("zh-CN")("worktreeGraph.sourceMain"), "主工作树");
  assert.equal(testTranslator("zh-TW")("worktreeGraph.sourceMain"), "主工作樹");
  assert.equal(testTranslator("zh-CN")("worktreeGraph.newSessionFromMain"), "在主工作树新建会话");
});

test("shortPath uses shortenPath and does not hardcode dot or main branch", () => {
  assert.doesNotMatch(source, /return "\. \(main\)"/);
  assert.match(source, /shortPath\(fullPath: string, root: string \| null\)/);
  assert.match(source, /shortenPath\(fullPath\)/);
});

test("github buttons render when project has a GitHub remote", () => {
  assert.match(source, /const githubUrl = graph\?\.githubUrl/);
  assert.match(source, /worktreeGraph\.openInGithub/);
  assert.match(source, /worktreeGraph\.openBranchInGithub/);
  assert.match(source, /GitHubIcon/);
});

test("HEAD history renders a paginated load-more control", () => {
  assert.match(source, /hasMoreCommits/);
  assert.match(source, /loadMoreInspectionCommits/);
  assert.match(source, /data-testid="worktree-commits-load-more"/);
  assert.match(source, /commitLimit/);
  assert.match(source, /commitSkip/);
  assert.match(source, /worktreeGraph\.loadMoreCommits/);
});

test("Git graph does not subscribe to background refresh events while open", () => {
  assert.doesNotMatch(source, /openReaderEventSource/);
  assert.doesNotMatch(source, /pi-web:worktree-management-changed/);
  assert.match(source, /onClick=\{\(\) => \{[\s\S]*?fetchGraph\(true\)/);
});

test("dirty files and scoped commits render as separate sections", () => {
  const dirtySection = source.slice(source.indexOf("{t(\"worktreeGraph.uncommittedChanges\")}"));
  const dirtyFilesIdx = dirtySection.indexOf("selectedInspection.dirtyFiles");
  const commitsIdx = dirtySection.indexOf("selectedInspection.commits");
  assert.ok(dirtyFilesIdx > 0, "dirty files list is rendered");
  assert.ok(commitsIdx > 0, "scoped commit section is rendered");
  assert.ok(dirtyFilesIdx < commitsIdx, "dirty files list appears before scoped commits");
  assert.match(source, /selectedInspection\.commitMode === "head-history"/);
  assert.match(source, /worktreeGraph\.headHistory/);
  assert.match(source, /worktreeGraph\.newCommits/);
  assert.match(source, /worktreeGraph\.noHeadHistory/);
  assert.match(source, /worktreeGraph\.noNewCommits/);
  assert.doesNotMatch(source, /recentCommits|commitHistory/);
});


