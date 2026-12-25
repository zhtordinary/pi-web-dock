import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const source = await readFile(new URL("./route.ts", import.meta.url), "utf8");

test("HTML preview resources reject control, quote, and traversal segments before filesystem access", () => {
  assert.match(source, /unsafeSegment/);
  assert.match(source, /segment === "\."/);
  assert.match(source, /segment === "\.\."/);
  assert.match(source, /status: 403/);
});

test("HTML preview resources are bounded and served inline without sniffing", () => {
  assert.match(source, /MAX_RESOURCE_BYTES = 10 \* 1024 \* 1024/);
  assert.match(source, /"Content-Disposition": "inline"/);
  assert.match(source, /"X-Content-Type-Options": "nosniff"/);
  assert.match(source, /"Cache-Control": "no-cache"/);
});

test("nested HTML resources remain sandboxed", () => {
  assert.match(source, /Content-Security-Policy/);
  assert.match(source, /sandbox allow-scripts allow-popups/);
  assert.doesNotMatch(source, /allow-same-origin/);
});

test("HTML preview supports scripts, styles, images, fonts, and common data files", () => {
  for (const extension of ["html", "css", "js", "json", "wasm", "woff2"]) {
    assert.match(source, new RegExp(`${extension}:`));
  }
  assert.match(source, /getImageMime/);
});

test("prototype-named extensions are rejected by the live resource route", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "reader-preview-mime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { GET } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./route.ts");
  for (const extension of ["constructor", "__proto__"]) {
    const file = path.join(root, `file.${extension}`);
    await writeFile(file, "fixture");
    const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ path: ["peer", ...file.split(path.sep).filter(Boolean)] }) });
    assert.equal(response.status, 415, extension);
  }
});

test("dynamic HTML charset still receives the sandbox CSP", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "reader-preview-charset-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "latin.html");
  await writeFile(file, Buffer.from('<meta charset="windows-1252"><p>caf\xe9</p>', "latin1"));
  const { GET } = await createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false }).import("./route.ts");
  const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ path: ["session", ...file.split(path.sep).filter(Boolean)] }) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=windows-1252");
  assert.match(response.headers.get("content-security-policy") ?? "", /sandbox allow-scripts allow-popups/);
});

test("invalid or unsupported preview resources fail closed", async (t) => {
  assert.match(source, /Invalid HTML preview resource path/);
  assert.match(source, /Preview resource type not supported/);
  assert.match(source, /status: 415/);
  const { GET } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./route.ts");
  for (const segment of ["..", "a\".html", "a\n.html"]) {
    const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ path: ["session", segment] }) });
    assert.equal(response.status, 403, segment);
  }
  t.diagnostic("route rejects hostile resource segments before fs.stat");
});
