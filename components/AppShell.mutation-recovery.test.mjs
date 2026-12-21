import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
const remoteMutation = source.slice(source.indexOf("  const remoteMutationClientRef"), source.indexOf("  const handleSessionDeleted", source.indexOf("  const remoteMutationClientRef")));
const recoveryRender = source.slice(source.indexOf("    {mutationRecoveryVisible &&"), source.indexOf("    {terminalCleanupError", source.indexOf("    {mutationRecoveryVisible &&")));


test("normal remote execution stays silent and clears a resolved notice", () => {
  assert.match(remoteMutation, /const hideRemoteMutationNotice = useCallback/);
  assert.match(remoteMutation, /if \(receipt\.status === "completed"\) \{\s*hideRemoteMutationNotice\(\)/);
  assert.doesNotMatch(remoteMutation, /mutationRecovery\.checking|mutationRecovery\.completed/);
  assert.match(remoteMutation, /const reviewRemoteMutation = useCallback/);
  assert.doesNotMatch(remoteMutation, /setMutationRecoveryOpen/);
});

test("only unresolved decisions can render the recovery notification", () => {
  assert.match(source, /const pendingRemoteMutationActions = pendingRemoteMutations\.filter\(item => \["unknown", "not_found"\]\.includes\(item\.receipt\.status\)\)/);
  assert.match(source, /const mutationRecoveryVisible = mutationRecoveryAttention \|\| pendingRemoteMutationActions\.length > 0/);
  assert.match(recoveryRender, /role="alert"/);
  assert.doesNotMatch(recoveryRender, /pendingRemoteMutations\.map/);
  assert.match(recoveryRender, /item\.receipt\.status === "unknown" && <button[\s\S]*?reviewRemoteMutation/);
  assert.doesNotMatch(recoveryRender, /mutationRecovery\.(operation|session|historical|force)/);
});

test("all user-facing recovery keys exist in every bundled locale", () => {
  const keys = new Set([...source.matchAll(/translate\("(mutationRecovery\.[^"]+)"/g)].map(match => match[1]));
  for (const value of ["rename", "archive", "unarchive", "delete"]) keys.add(`mutationRecovery.action.${value}`);
  for (const value of ["accepted", "running", "unknown", "not_found", "completed", "failed", "conflict"]) keys.add(`mutationRecovery.status.${value}`);
  for (const value of ["upgrade", "unavailable", "recoveryUnavailable", "storageUnavailable", "notSent"]) keys.add(`mutationRecovery.${value}`);
  for (const file of ["en", "zh-CN", "zh-TW"]) {
    const locale = readFileSync(new URL(`../lib/i18n/messages/${file}.ts`, import.meta.url), "utf8");
    for (const key of keys) assert.equal(locale.includes(`"${key}"`), true, `${file}: missing ${key}`);
  }
});

test("background recovery does not publish transient refresh failures", () => {
  const refresh = remoteMutation.slice(remoteMutation.indexOf("  const refreshRemoteMutationRecovery ="), remoteMutation.indexOf("  useEffect(() => {", remoteMutation.indexOf("  const refreshRemoteMutationRecovery =")));
  assert.doesNotMatch(refresh, /setRemoteMutationNotice|mutationRecovery\.refreshFailed/);
  assert.match(source, /window\.setInterval\(\(\) => void refreshRemoteMutationRecovery\(\), 30_000\)/);
});

test("successful recovery is acknowledged by the client and unresolved results can be reviewed", () => {
  const client = readFileSync(new URL("../lib/remote-session-mutation.ts", import.meta.url), "utf8");
  assert.match(client, /retained\.status === "completed"/);
  assert.match(client, /pending\.delete\(keyOf\(item\.command\)\)/);
  assert.match(client, /actionRequired: PendingSessionMutation\[\]/);
  assert.match(source, /mutationRecovery\.review|reviewRemoteMutation/);
});

test("a user choice is offered only for an unresolved original operation", () => {
  assert.match(recoveryRender, /item\.actionKnown !== false && <button[\s\S]*?continueRemoteMutation/);
  assert.match(recoveryRender, /item\.receipt\.status === "unknown" && <button[\s\S]*?reviewRemoteMutation/);
  assert.match(recoveryRender, /mutationRecovery\.originalUnavailable/);
  assert.match(remoteMutation, /\["unknown", "not_found"\]\.includes\(receipt\.status\)/);
  assert.doesNotMatch(recoveryRender, /window\.confirm|请先在目标设备|inspect the actual state/);
});

test("authentication guidance is an actionable exception, not normal progress", () => {
  assert.match(remoteMutation, /setMutationRecoveryAttention\(true\)/);
  assert.match(remoteMutation, /sessionMutationBridgeOrigin\(target\.url\)/);
  assert.doesNotMatch(remoteMutation, /setRemoteMutationNotice\(translate\("mutationRecovery\.checking"\)\)/);
});
