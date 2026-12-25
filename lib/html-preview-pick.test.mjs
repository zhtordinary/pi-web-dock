import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const pick = await createJiti(import.meta.url).import("./html-preview-pick.ts");
const client = await createJiti(import.meta.url).import("./html-preview-pick-client.ts");

test("tags source lines without changing the written tag name", () => {
  const result = pick.tagHtmlSourceLines("<html>\n<body>\n<image src=\"x\">ok</image>\n</body>\n</html>");
  assert.match(result, /<image data-pi-l="3-3" src="x">/);
  assert.match(result, /<body data-pi-l="2-4">/);
  assert.doesNotMatch(result, /<img/);
});

test("picker attributes are private to a WeakMap in the sandbox script", () => {
  assert.match(pick.HTML_PREVIEW_PICK_SCRIPT, /new WeakMap/);
  assert.match(pick.HTML_PREVIEW_PICK_SCRIPT, /removeAttribute/);
  assert.match(pick.HTML_PREVIEW_PICK_SCRIPT, /event\.source !== parent/);
});

test("embeds concrete picker handshake message types", () => {
  for (const type of [client.PICK_HELLO, client.PICK_READY, client.PICK_SET, client.PICK_DONE, client.PICK_CANCEL]) {
    assert.match(pick.HTML_PREVIEW_PICK_SCRIPT, new RegExp(`"${type}"`));
  }
  assert.doesNotMatch(pick.HTML_PREVIEW_PICK_SCRIPT, /\$\{PICK_[A-Z]+\}/);
});

test("picked line ranges and hostile page paths fail closed", () => {
  assert.deepEqual(client.parsePickedLines("12-18"), { startLine: 12, endLine: 18 });
  assert.equal(client.parsePickedLines("0-2"), null);
  assert.equal(client.parsePickedLines("12-9"), null);
  const entryUrl = "/api/html-preview/_/repo/index.html";
  assert.equal(client.pickedPagePath("/repo/index.html", entryUrl, "about:srcdoc"), "/repo/index.html");
  assert.equal(client.pickedPagePath("/repo/index.html", entryUrl, "/api/html-preview/_/repo/about.html"), "/repo/about.html");
  for (const path of ["/api/html-preview/_/repo/.env", "/api/html-preview/_/repo/a%22.html", "/api/html-preview/_/repo/a%0A.html", "https://evil.test/a.html"]) {
    assert.equal(client.pickedPagePath("/repo/index.html", entryUrl, path), null, path);
  }
});
