import assert from "node:assert/strict";
import test from "node:test";
import { droppedUpload, pickedDirectoryUpload, pickedFolderUpload } from "./folder-upload-client.ts";

const file = (name, relative = "") => Object.defineProperty(new File([name], name), "webkitRelativePath", { value: relative });

test("folder selection preserves relative paths and excludes hidden descendants", () => {
  const left = file("item.md", "bundle/left/item.md");
  const right = file("item.md", "bundle/right/item.md");
  assert.deepEqual(pickedFolderUpload([left, right, file("hidden", "bundle/.cache/hidden")]), {
    files: [left, right], tree: { paths: ["bundle/left/item.md", "bundle/right/item.md"], directories: ["bundle"] },
  });
});

const fileHandle = (name, getFile = async () => file(name)) => ({ kind: "file", name, getFile });
const directoryHandle = (name, children = []) => ({ kind: "directory", name, async *values() { yield* children; } });

test("directory handles preserve empty directories and exclude hidden descendants", async () => {
  const readme = file("readme.md");
  const selection = await pickedDirectoryUpload(directoryHandle("bundle", [
    directoryHandle("empty"), directoryHandle("nested", [fileHandle("readme.md", async () => readme)]),
    directoryHandle(".hidden", [fileHandle("secret")]),
  ]));
  assert.deepEqual(selection, { files: [readme], tree: { paths: ["bundle/nested/readme.md"], directories: ["bundle", "bundle/empty", "bundle/nested"] } });
  assert.deepEqual(await pickedDirectoryUpload(directoryHandle("empty")), { files: [], tree: { paths: [], directories: ["empty"] } });
});

test("directory handles bound concurrency, reject unreadable files and enforce limits", async () => {
  let active = 0, peak = 0;
  const handles = Array.from({ length: 40 }, (_, i) => fileHandle(`${i}`, async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--;
    return file(`${i}`);
  }));
  const selection = await pickedDirectoryUpload(directoryHandle("bundle", handles));
  assert.equal(selection.files.length, handles.length);
  assert.ok(peak > 1 && peak <= 16);
  assert.deepEqual(selection.tree.paths, handles.map(handle => `bundle/${handle.name}`));
  await assert.rejects(pickedDirectoryUpload(directoryHandle("bundle", [fileHandle("bad", async () => { throw new Error("unreadable"); })])), /unreadable/);
  await assert.rejects(pickedDirectoryUpload(directoryHandle("bundle", Array.from({ length: 4096 }, (_, i) => fileHandle(`${i}`)))), /Too many/);
  let deep = directoryHandle("end");
  for (let i = 0; i < 32; i++) deep = directoryHandle(`${i}`, [deep]);
  await assert.rejects(pickedDirectoryUpload(deep), /Too many/);
});

const fileEntry = (name) => ({ name, isFile: true, file: (callback) => queueMicrotask(() => callback(file(name))) });
const directoryEntry = (name, batches) => ({
  name, isDirectory: true,
  createReader: () => {
    let index = 0;
    return { readEntries: (callback) => queueMicrotask(() => callback(batches[index++] ?? [])) };
  },
});

test("drop captures entries synchronously and retains empty directories across batches", async () => {
  const directory = directoryEntry("bundle", [[directoryEntry("empty", [])], [fileEntry("readme.md")]]);
  const plain = file("plain.txt");
  let readable = true;
  const item = (entry, value) => ({
    kind: "file", getAsFile: () => value, webkitGetAsEntry: () => { assert.ok(readable); return entry; },
  });
  const collected = droppedUpload({ items: [item(directory, null), item(null, plain)] });
  readable = false;
  const selection = await collected;
  assert.deepEqual(selection.files.map((value) => value.name), ["readme.md", "plain.txt"]);
  assert.deepEqual(selection.tree, { paths: ["bundle/readme.md", "plain.txt"], directories: ["bundle", "bundle/empty"] });
});

test("flat drops still use the flat upload contract", async () => {
  const plain = file("plain.txt");
  assert.deepEqual(await droppedUpload({ items: [], files: [plain] }), { files: [plain] });
});
