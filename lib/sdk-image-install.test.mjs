import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const app = dirname(dirname(fileURLToPath(import.meta.url)));
const sdk = dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
const script = join(app, "bin/patch-sdk-images.mjs");
const imageProcess = join(sdk, "dist/utils/image-process.js");
const hash = async (path) => createHash("sha256").update(await readFile(path)).digest("hex");

async function imageBundle() {
  const chunks = join(sdk, "dist/bundle/chunks");
  const names = await readdir(chunks);
  const matches = [];
  for (const name of names.filter((value) => value.endsWith(".js"))) {
    const path = join(chunks, name);
    const source = await readFile(path, "utf8");
    if (source.includes("normalized.mimeType===\"image/gif\"")) matches.push(path);
  }
  assert.equal(matches.length, 1, "the installed Pi bundle must contain one GIF-preserving image patch");
  return matches[0];
}

function oversizedLogicalScreenGif() {
  const bytes = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  bytes.writeUInt16LE(2048, 6);
  bytes.writeUInt16LE(849, 8);
  return bytes;
}

test("the installed Pi SDK preserves original GIF bytes when auto-resize is enabled", async () => {
  const { processImage } = await import(pathToFileURL(imageProcess).href);
  const bytes = oversizedLogicalScreenGif();
  const result = await processImage(bytes, "image/gif", { autoResizeImages: true });

  assert.equal(result.ok, true);
  assert.equal(result.mimeType, "image/gif");
  assert.equal(result.data, bytes.toString("base64"));
  assert.deepEqual(result.hints, []);
});

test("GIF SDK installation is repeatable without rewriting the installed implementation", async () => {
  const moduleBefore = await hash(imageProcess);
  const bundle = await imageBundle();
  const bundleBefore = await hash(bundle);
  await exec(process.execPath, [script], { cwd: app, timeout: 10_000 });
  assert.equal(await hash(imageProcess), moduleBefore);
  assert.equal(await hash(bundle), bundleBefore);
});
