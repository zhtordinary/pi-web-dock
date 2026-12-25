import assert from "node:assert/strict";
import test from "node:test";

import { addHtmlPreviewBase, htmlPreviewCharset } from "./html-preview.ts";
import { HTML_PREVIEW_PICK_SCRIPT, tagHtmlSourceLines } from "./html-preview-pick.ts";

test("adds Reader resource base inside an existing head", () => {
  const html = "<!doctype html><html><head><title>Demo</title></head><body>ok</body></html>";
  const result = addHtmlPreviewBase(html, "/api/html-preview/session-1/repo/book/");

  assert.ok(result.includes('<head><base href="/api/html-preview/session-1/repo/book/"><title>'));
  assert.equal((result.match(/<base\b/gi) ?? []).length, 1);
});

test("creates head when srcDoc has no head", () => {
  const result = addHtmlPreviewBase("<body><img src=\"assets/a.png\"></body>", "/api/html-preview/_/repo/");

  assert.match(result, /^<head><base href="\/api\/html-preview\/_\/repo\/">/);
});

test("does not add a second base element", () => {
  const html = "<html><head><base href=\"custom/\"></head><body></body></html>";
  assert.equal(addHtmlPreviewBase(html, "/api/html-preview/_/repo/"), html);
});

test("uses the first HTML meta charset with browser-compatible decoding", () => {
  const latin1 = Buffer.from('<meta charset="windows-1252"><p>caf\xe9</p>', "latin1");
  assert.equal(htmlPreviewCharset(latin1), "windows-1252");
  assert.equal(htmlPreviewCharset(Buffer.from("<meta charset=\"utf-16\"><p>ok</p>", "utf8")), "utf-8");
});

test("labels deeply unclosed HTML iteratively and reads form ids without property clobbering", () => {
  const html = `${"<span>\n".repeat(4000)}<form id="login"><input name="id" id="email"></form></body></html>`;
  const result = tagHtmlSourceLines(html);
  assert.match(result, /data-pi-l=/);
  assert.match(HTML_PREVIEW_PICK_SCRIPT, /getAttribute\("id"\)/);
});

test("escapes a resource base as an attribute", () => {
  const result = addHtmlPreviewBase("<html></html>", "/api/html-preview/_/repo/?x=\"&");

  assert.match(result, /href="\/api\/html-preview\/_\/repo\/\?x=&quot;&amp;">/);
});
