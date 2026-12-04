import assert from "node:assert/strict";
import test from "node:test";
import { pendingArchiveSessionIds } from "./session-archive-visibility.ts";

test("only pending bundle members and owned descendants are hidden", () => {
  const intents = [{ sessionId: "parent", manifest: { members: [{ id: "late-child" }] } }];
  const sessions = [
    { id: "parent" },
    { id: "side", relation: { kind: "side", parentSessionId: "parent" } },
    { id: "child", relation: { kind: "subagent", parentSessionId: "side" } },
    { id: "fork", relation: { kind: "fork", originSessionId: "parent" } },
  ];
  assert.deepEqual([...pendingArchiveSessionIds(intents, sessions)].sort(), ["child", "late-child", "parent", "side"]);
});
