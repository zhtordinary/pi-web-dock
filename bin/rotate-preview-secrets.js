"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const crypto = require("crypto");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");

const PREVIEW_SECRET_KEYS = Object.freeze([
  "previewModeId",
  "previewModeSigningKey",
  "previewModeEncryptionKey",
]);
const PREVIEW_SECRET_BYTES = 32;
const PRERENDER_MANIFEST = "prerender-manifest.json";
const PREVIEW_PROPS = path.join("server", "preview-props.json");

function invalidPreviewFile(file) {
  return new Error(`Preview file ${file} is invalid.`);
}

function unreadablePreviewFile(file) {
  return new Error(`Preview file ${file} could not be read.`);
}

function hasPreviewSecrets(value) {
  return PREVIEW_SECRET_KEYS.every(
    (key) => typeof value?.[key] === "string" && value[key].length > 0,
  );
}

function readPreviewFile(filePath, file, fsModule) {
  let source;
  try {
    source = fsModule.readFileSync(filePath, "utf8");
  } catch {
    throw unreadablePreviewFile(file);
  }

  const sourceText = typeof source === "string" ? source : source.toString("utf8");
  let value;
  try {
    value = JSON.parse(sourceText);
  } catch {
    throw invalidPreviewFile(file);
  }

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalidPreviewFile(file);
  }

  let targetStat;
  try {
    const targetLstat = fsModule.lstatSync(filePath);
    if (!targetLstat.isFile() || targetLstat.isSymbolicLink()) {
      throw invalidPreviewFile(file);
    }
    targetStat = fsModule.statSync(filePath);
    if (!targetStat.isFile()) throw invalidPreviewFile(file);
  } catch (error) {
    if (error?.message === `Preview file ${file} is invalid.`) throw error;
    throw unreadablePreviewFile(file);
  }

  return { value, sourceText, targetStat };
}

function createPreviewSecrets(randomBytes) {
  const secrets = {};
  for (const key of PREVIEW_SECRET_KEYS) {
    const value = randomBytes(PREVIEW_SECRET_BYTES);
    if (!Buffer.isBuffer(value) || value.length !== PREVIEW_SECRET_BYTES) {
      throw new Error("Preview secret generator returned invalid bytes.");
    }
    secrets[key] = value.toString("hex");
  }
  return secrets;
}

function writeAll(fd, bytes, fsModule) {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fsModule.writeSync(fd, bytes, offset, bytes.length - offset, null);
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error("Preview file write made no progress.");
    }
    offset += written;
  }
}

function removeOwnedTemp(tempPath, fsModule) {
  try {
    fsModule.unlinkSync(tempPath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      // Never remove or rewrite a path other than this invocation's temp.
    }
  }
}

function stageJson(filePath, bytes, targetStat, fsModule, randomUUID) {
  const directory = path.dirname(filePath);
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}-${randomUUID()}.tmp`,
  );
  const mode = targetStat.mode & 0o777;
  let fd = null;
  let tempOwned = false;
  let staged = false;

  try {
    fd = fsModule.openSync(tempPath, "wx", mode);
    tempOwned = true;
    writeAll(fd, bytes, fsModule);
    fsModule.fsyncSync(fd);
    fsModule.closeSync(fd);
    fd = null;
    staged = true;
    return tempPath;
  } finally {
    if (fd !== null) {
      try {
        fsModule.closeSync(fd);
      } catch {
        // Preserve the original write/stage failure.
      }
    }
    if (tempOwned && !staged) removeOwnedTemp(tempPath, fsModule);
  }
}

function replaceBytes(filePath, bytes, targetStat, fsModule, randomUUID) {
  const tempPath = stageJson(filePath, bytes, targetStat, fsModule, randomUUID);
  try {
    fsModule.renameSync(tempPath, filePath);
  } finally {
    // rename removes the temp on success; this is a no-op in that case.
    removeOwnedTemp(tempPath, fsModule);
  }
}

function createRotatedFile(file, value, secrets) {
  if (file === PRERENDER_MANIFEST) {
    return { ...value, preview: { ...value.preview, ...secrets } };
  }
  return { ...value, ...secrets };
}

/**
 * Rotate Next's preview-mode values in both build manifests without exposing
 * them in output. Both files are fully staged and fsynced before either one is
 * replaced, and each replacement uses a sibling temp file plus rename.
 *
 * @param {string} nextDir absolute path to the package's `.next` directory
 * @param {object} options testable filesystem and random sources
 */
function rotatePreviewSecrets(
  nextDir,
  {
    fsModule = fs,
    randomBytes = crypto.randomBytes,
    randomUUID = crypto.randomUUID,
  } = {},
) {
  const manifestPath = path.join(nextDir, PRERENDER_MANIFEST);
  const previewPropsPath = path.join(nextDir, PREVIEW_PROPS);
  const manifest = readPreviewFile(manifestPath, PRERENDER_MANIFEST, fsModule);
  if (!hasPreviewSecrets(manifest.value.preview)) {
    throw invalidPreviewFile(PRERENDER_MANIFEST);
  }
  const previewProps = readPreviewFile(previewPropsPath, PREVIEW_PROPS, fsModule);
  if (!hasPreviewSecrets(previewProps.value)) {
    throw invalidPreviewFile(PREVIEW_PROPS);
  }

  const secrets = createPreviewSecrets(randomBytes);
  const entries = [
    {
      filePath: manifestPath,
      targetStat: manifest.targetStat,
      oldBytes: Buffer.from(manifest.sourceText, "utf8"),
      bytes: Buffer.from(
        `${JSON.stringify(createRotatedFile(PRERENDER_MANIFEST, manifest.value, secrets), null, 2)}\n`,
        "utf8",
      ),
    },
    {
      filePath: previewPropsPath,
      targetStat: previewProps.targetStat,
      oldBytes: Buffer.from(previewProps.sourceText, "utf8"),
      bytes: Buffer.from(
        `${JSON.stringify(createRotatedFile(PREVIEW_PROPS, previewProps.value, secrets), null, 2)}\n`,
        "utf8",
      ),
    },
  ];
  const staged = [];
  const replaced = [];

  try {
    for (const entry of entries) {
      entry.tempPath = stageJson(
        entry.filePath,
        entry.bytes,
        entry.targetStat,
        fsModule,
        randomUUID,
      );
      staged.push(entry);
    }
    for (const entry of entries) {
      fsModule.renameSync(entry.tempPath, entry.filePath);
      replaced.push(entry);
    }
  } catch (error) {
    // A cross-file rename cannot be transactional. Restore any earlier target
    // so a failed preparation does not leave the two manifests mismatched.
    for (let index = replaced.length - 1; index >= 0; index -= 1) {
      const entry = replaced[index];
      try {
        replaceBytes(
          entry.filePath,
          entry.oldBytes,
          entry.targetStat,
          fsModule,
          randomUUID,
        );
      } catch {
        // Startup remains fail-closed even if best-effort rollback also fails.
      }
    }
    throw error;
  } finally {
    for (const entry of staged) {
      if (entry.tempPath) removeOwnedTemp(entry.tempPath, fsModule);
    }
  }
}

if (require.main === module) {
  try {
    rotatePreviewSecrets(path.join(__dirname, "..", ".next"));
  } catch {
    // Keep all manifest contents, including secrets, out of process output.
    console.error("Preview secret rotation failed; refusing to start.");
    process.exitCode = 1;
  }
}

module.exports = {
  PREVIEW_PROPS,
  PREVIEW_SECRET_KEYS,
  PRERENDER_MANIFEST,
  rotatePreviewSecrets,
};
