import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chatSource = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const inputSource = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const hookSource = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");

 test("prompt recovery is a bounded, dismissible summary instead of raw accumulated errors", () => {
  assert.match(chatSource, /<PromptRecoveryPanel[\s\S]*onDismissAll=\{dismissPromptRecoveries\}/);
  assert.doesNotMatch(chatSource, /entry\.error && entry\.phase !== "rejected" && <span role="alert">/);
  assert.match(hookSource, /dismissedPromptRecoveriesRef/);
  assert.match(hookSource, /const dismissPromptRecoveries = useCallback/);
  assert.match(hookSource, /dismissPromptRecovery,/);
  assert.match(inputSource, /setDraftPersistenceIssue\(null\)/);
});
