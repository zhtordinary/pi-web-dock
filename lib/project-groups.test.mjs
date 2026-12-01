import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { projectIdentityKey } = await jiti.import("./project-identity.ts");
const {
  getProjectActivity,
  getRecentProjects,
  sessionsForProject,
} = await jiti.import("./project-groups.ts");

function session(id, projectRoot, modified) {
  return {
    id,
    path: `${id}.jsonl`,
    cwd: projectRoot,
    projectRoot,
    projectKey: projectIdentityKey(projectRoot, "win32"),
    created: modified,
    modified,
    messageCount: 1,
    firstMessage: id,
  };
}

test("Windows path variants form one recent project using the newest display path", () => {
  const older = session("older", "C:\\Users\\Alex\\Project\\Study\\ELM", "2026-08-12T00:00:00.000Z");
  const newer = session("newer", "c:/users/ALEX/project/study/elm", "2026-08-13T00:00:00.000Z");

  assert.deepEqual(getRecentProjects([older, newer]), [{
    key: older.projectKey,
    root: newer.projectRoot,
  }]);
});

test("project filtering includes every session with the stable identity", () => {
  const first = session("first", "C:\\Users\\Alex\\Project", "2026-08-12T00:00:00.000Z");
  const second = session("second", "c:/users/alex/project/", "2026-08-13T00:00:00.000Z");
  const other = session("other", "D:\\Elsewhere", "2026-08-13T01:00:00.000Z");

  assert.deepEqual(
    sessionsForProject([first, second, other], first.projectKey).map((item) => item.id),
    ["first", "second"],
  );
});

test("running and unread counts aggregate under the stable project identity", () => {
  const first = session("first", "C:\\Users\\Alex\\Project", "2026-08-12T00:00:00.000Z");
  const second = session("second", "c:/users/alex/project/", "2026-08-13T00:00:00.000Z");

  const activity = getProjectActivity(
    [first, second],
    new Set(["first", "second"]),
    new Set(["second"]),
  );

  assert.deepEqual(activity.get(first.projectKey), { running: 2, unread: 1 });
  assert.equal(activity.size, 1);
});

test("hidden subagent and side sessions do not create recent projects or project activity", () => {
  const main = session("main", "C:\\Users\\Alex\\Main", "2026-08-12T00:00:00.000Z");
  const fork = {
    ...session("fork", "D:\\Forked", "2026-08-13T00:00:00.000Z"),
    relation: { kind: "fork", originSessionId: "main" },
  };
  const hiddenSub = {
    ...session("sub", "E:\\OrphanSub", "2026-08-14T00:00:00.000Z"),
    relation: { kind: "subagent", parentSessionId: "missing", profile: "explore", description: "x", status: "running" },
  };
  const hiddenSide = {
    ...session("side", "F:\\OrphanSide", "2026-08-15T00:00:00.000Z"),
    relation: { kind: "side", parentSessionId: "missing" },
  };

  assert.deepEqual(getRecentProjects([main, fork, hiddenSub, hiddenSide]), [
    { key: fork.projectKey, root: fork.projectRoot },
    { key: main.projectKey, root: main.projectRoot },
  ]);
  const activity = getProjectActivity(
    [main, fork, hiddenSub, hiddenSide],
    new Set(["main", "sub", "side"]),
    new Set(["sub", "side"]),
  );
  assert.deepEqual([...activity.keys()], [main.projectKey, fork.projectKey]);
  assert.deepEqual(activity.get(main.projectKey), { running: 1, unread: 0 });
  assert.deepEqual(activity.get(fork.projectKey), { running: 0, unread: 0 });
});
