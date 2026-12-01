import assert from "node:assert/strict";
import test from "node:test";
import { mergeProjectList, mergeSelectedSession, shouldApplySessionListResponse } from "./session-list-state.ts";

function session(partial) {
  return {
    id: "s", path: "/sessions/s", cwd: "/tmp", created: "2025-01-01T00:00:00.000Z", modified: "2025-01-01T00:00:00.000Z",
    messageCount: 0, firstMessage: "", name: "", ...partial,
  };
}

test("mergeProjectList keeps saved paths with zero sessions", () => {
  const sessions = [session({ id: "a", cwd: "/tmp/a", projectRoot: "/tmp/a", modified: "2025-02-01T00:00:00.000Z" })];
  const known = [{ path: "/tmp/b", addedAt: "2025-01-01T00:00:00.000Z" }];
  assert.deepEqual(mergeProjectList(sessions, known), ["/tmp/a", "/tmp/b"]);
});

test("mergeProjectList skips saved paths that already have sessions", () => {
  const sessions = [session({ id: "a", cwd: "/tmp/a", projectRoot: "/tmp/a", modified: "2025-02-01T00:00:00.000Z" })];
  const known = [{ path: "/tmp/a", addedAt: "2025-03-01T00:00:00.000Z" }];
  assert.deepEqual(mergeProjectList(sessions, known), ["/tmp/a"]);
});

test("mergeProjectList orders session projects by recency, saved-only paths last", () => {
  const sessions = [
    session({ id: "a", cwd: "/tmp/a", projectRoot: "/tmp/a", modified: "2025-02-01T00:00:00.000Z" }),
    session({ id: "b", cwd: "/tmp/b", projectRoot: "/tmp/b", modified: "2025-03-01T00:00:00.000Z" }),
  ];
  const known = [{ path: "/tmp/old", addedAt: "2025-01-01T00:00:00.000Z" }];
  assert.deepEqual(mergeProjectList(sessions, known), ["/tmp/b", "/tmp/a", "/tmp/old"]);
});

test("mergeSelectedSession appends an unlisted selected session to the front", () => {
  const sessions = [session({ id: "a" })];
  const selected = session({ id: "b", cwd: "/tmp/b" });
  const merged = mergeSelectedSession(sessions, selected, false, "/tmp/b");
  assert.equal(merged[0].id, "b");
  assert.equal(merged[0].projectRoot, "/tmp/b");
});

test("shouldApplySessionListResponse gates stale responses", () => {
  assert.equal(shouldApplySessionListResponse(1, 2), false);
  assert.equal(shouldApplySessionListResponse(2, 2), true);
});

test("mergeProjectList ignores hidden subagent and side sessions while keeping visible forks", () => {
  const sessions = [
    session({ id: "main", cwd: "/tmp/main", projectRoot: "/tmp/main", modified: "2025-02-01T00:00:00.000Z" }),
    session({
      id: "sub",
      cwd: "/tmp/orphan-pkg",
      projectRoot: "/tmp/orphan-pkg",
      modified: "2025-04-01T00:00:00.000Z",
      relation: { kind: "subagent", parentSessionId: "missing", profile: "explore", description: "x", status: "completed" },
    }),
    session({
      id: "side",
      cwd: "/tmp/orphan-side",
      projectRoot: "/tmp/orphan-side",
      modified: "2025-04-02T00:00:00.000Z",
      relation: { kind: "side", parentSessionId: "missing" },
    }),
    session({
      id: "fork",
      cwd: "/tmp/fork-project",
      projectRoot: "/tmp/fork-project",
      modified: "2025-03-01T00:00:00.000Z",
      relation: { kind: "fork", originSessionId: "main" },
    }),
  ];
  assert.deepEqual(mergeProjectList(sessions, []), ["/tmp/fork-project", "/tmp/main"]);
});

test('authoritative catalog does not resurrect a deleted selected session', () => {
 const selected = session({ id: 'deleted' });
 assert.deepEqual(mergeSelectedSession([], selected, false, '/tmp', true), []);
 // An incomplete initial/page snapshot cannot establish deletion.
 assert.equal(mergeSelectedSession([], selected, false, '/tmp', false)[0].id, 'deleted');
});
