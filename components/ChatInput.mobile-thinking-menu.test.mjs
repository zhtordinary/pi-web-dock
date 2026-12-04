import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");

test("anchors the narrow mobile reasoning menu to its trigger and the three-tier menu to the toolbar", () => {
  assert.match(source, /ref=\{controlsMenuRef\}[\s\S]*?position: "relative"/);
  assert.match(source, /ref=\{thinkingDropdownRef\} style=\{\{ position: isMobile && showUltrafastMode \? "static" : "relative"/);
  assert.match(
    source,
    /thinkingDropdownOpen[\s\S]*?bottom: "calc\(100% \+ 6px\)"[\s\S]*?isMobile && !showUltrafastMode \? \{ left: 0 \} : \{ right: 0 \}/,
  );
  assert.match(source, /showUltrafastMode \? \(isMobile \? "min\(240px, 100%\)" : 240\)/);
  assert.match(source, /isMobile && showUltrafastMode \? \{ maxWidth: "100%" \}/);
});

test("moves streaming actions below the mobile composer text instead of squeezing it", () => {
  assert.match(source, /flexWrap: isMobile && isStreaming && \(onSteer \|\| onFollowUp\) \? "wrap" : "nowrap"/);
  const actions = source.slice(source.indexOf('data-testid="chat-input-stream-actions"'));
  assert.match(actions, /flexBasis: isMobile && \(onSteer \|\| onFollowUp\) \? "100%" : undefined/);
  assert.match(actions, /width: isMobile && \(onSteer \|\| onFollowUp\) \? "100%" : undefined/);
  assert.match(actions, /justifyContent: isMobile && \(onSteer \|\| onFollowUp\) \? "flex-end" : undefined/);
});
