import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./file-types.ts");
}

test("detects image, audio, and document preview paths", async () => {
  const {
    getAudioMime,
    getDocumentMime,
    getImageMime,
    isAudioPath,
    isDocumentPreviewPath,
    isImagePath,
  } = await loadSubject();

  assert.equal(getImageMime("/tmp/screenshot.PNG"), "image/png");
  assert.equal(getAudioMime("C:\\Users\\me\\voice.OPUS"), "audio/ogg");
  assert.equal(getDocumentMime("/tmp/report.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(isImagePath("/tmp/screenshot.PNG"), true);
  assert.equal(isImagePath("/tmp/diagram.svg"), true);
  assert.equal(isAudioPath("C:\\Users\\me\\voice.OPUS"), true);
  assert.equal(isDocumentPreviewPath("/tmp/report.pdf"), true);
  assert.equal(isDocumentPreviewPath("/tmp/report.txt"), false);
});

test("detects video preview paths and treats webm as video", async () => {
  const { getAudioMime, getVideoMime, isVideoPath } = await loadSubject();

  assert.equal(getVideoMime("/tmp/clip.MP4"), "video/mp4");
  assert.equal(getVideoMime("C:\\Users\\me\\recording.webm"), "video/webm");
  assert.equal(getVideoMime("/tmp/movie.mov"), "video/quicktime");
  assert.equal(getVideoMime("/tmp/notes.txt"), null);
  assert.equal(isVideoPath("/tmp/clip.mp4"), true);
  assert.equal(isVideoPath("/tmp/song.mp3"), false);
  assert.equal(getAudioMime("/tmp/recording.webm"), null);
  assert.equal(getAudioMime("/tmp/voice.weba"), "audio/webm");
});

test("MIME lookups never treat inherited object properties as file types", async () => {
  const { getAudioMime, getDocumentMime, getExtensionMime, getImageMime, getVideoMime, isImagePath } = await loadSubject();
  for (const extension of ["constructor", "__proto__"]) {
    const file = `/tmp/file.${extension}`;
    for (const lookup of [getImageMime, getAudioMime, getVideoMime, getDocumentMime]) assert.equal(lookup(file), null);
    assert.equal(getExtensionMime({ css: "text/css" }, file), null);
    assert.equal(isImagePath(file), false);
  }
});

test("prototype-named extensions render the generic file icon", async () => {
  const { createJiti } = await import("jiti");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { getFileIcon } = await createJiti(import.meta.url, { tsconfigPaths: true, jsx: { runtime: "automatic" } }).import("../components/FileIcons.tsx");
  const generic = renderToStaticMarkup(getFileIcon("file.unknown"));
  for (const extension of ["constructor", "__proto__"]) {
    assert.equal(renderToStaticMarkup(getFileIcon(`file.${extension}`)), generic);
  }
});

test("extracts extensions from mixed path styles", async () => {
  const { documentPreviewKind, getFileExt } = await loadSubject();

  assert.equal(getFileExt("/tmp/archive.tar.gz"), "gz");
  assert.equal(getFileExt("C:\\Users\\me\\photo.AVIF"), "avif");
  assert.equal(documentPreviewKind("/tmp/manual.PDF"), "pdf");
  assert.equal(documentPreviewKind("/tmp/manual.md"), null);
});
