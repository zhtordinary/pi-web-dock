import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const identitiesByVersion = {
  "1.10.0": {
    module: ["275b252679b76476d7f83042a9771c77d46321b9d7a3e20e1f8365b2eff2254e", "660c9c48c452f7e3ead3ecf71bf67be9c400409bd179db8ee3897e0cd1439698"],
    bundle: ["f8f5dae87c418ee7e0ea6e4db3c5edf1a53697f400ac75851bfbf3190167994b", "6a8175ff7030c9f888efb4bf09349c0ae3c2fd1df2422a02b9053e9d2bf2b5c1"],
  },
  "1.11.0": {
    module: ["275b252679b76476d7f83042a9771c77d46321b9d7a3e20e1f8365b2eff2254e", "660c9c48c452f7e3ead3ecf71bf67be9c400409bd179db8ee3897e0cd1439698"],
    bundle: ["afff3e906a831c6806a07cce8b11aed4b3f6ebefc2dfda5f9e184e75d715dbec", "23c13158117e17bc3b1ae7049b6ef70b3037eec780e97447d25985ba7828602c"],
  },
};

const digest = (value) => createHash("sha256").update(value).digest("hex");
const app = realpathSync.native(join(dirname(fileURLToPath(import.meta.url)), ".."));
const sdk = realpathSync.native(dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")))));
const sdkRelative = relative(app, sdk);
if (!sdkRelative || isAbsolute(sdkRelative) || sdkRelative === ".." || sdkRelative.startsWith(`..${sep}`)) {
  throw new Error("Pi SDK is shared outside this installation; refusing to modify it");
}

const sdkVersion = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8")).version;
const identities = identitiesByVersion[sdkVersion];
if (!identities) throw new Error(`Unsupported Pi SDK image implementation: ${sdkVersion}`);

function patch(file, identity, needle, replacement) {
  if (!lstatSync(file).isFile() || realpathSync.native(file) !== file) {
    throw new Error("Pi SDK source must be an unlinked regular file");
  }
  const source = readFileSync(file, "utf8");
  const [before, after] = identity;
  const hash = digest(source);
  if (after && hash === after) return null;
  if (before && hash !== before) throw new Error("Unexpected Pi SDK image implementation");
  const start = source.indexOf(needle);
  if (start < 0 || source.indexOf(needle, start + needle.length) >= 0) {
    throw new Error("Cannot locate unique Pi SDK GIF image handling");
  }
  const result = source.slice(0, start) + replacement + source.slice(start + needle.length);
  if (after && digest(result) !== after) throw new Error("Pi SDK image patch identity mismatch");
  return { file, result, mode: statSync(file).mode & 0o777 };
}

const moduleNeedle = `    if (!normalized) {\n        return {\n            ok: false,\n            message: "[Image omitted: could not be converted to a supported inline image format.]",\n        };\n    }\n`;
const moduleReplacement = moduleNeedle + `    if (normalized.mimeType === "image/gif") {\n        return {\n            ok: true,\n            data: Buffer.from(normalized.bytes).toString("base64"),\n            mimeType: normalized.mimeType,\n            hints: [],\n        };\n    }\n`;
const bundleNeedle = `if(!normalized)return{ok:!1,message:"[Image omitted: could not be converted to a supported inline image format.]"};if(autoResizeImages){`;
const bundleReplacement = `if(!normalized)return{ok:!1,message:"[Image omitted: could not be converted to a supported inline image format.]"};if(normalized.mimeType==="image/gif")return{ok:!0,data:Buffer.from(normalized.bytes).toString("base64"),mimeType:normalized.mimeType,hints:[]};if(autoResizeImages){`;

const chunks = join(sdk, "dist/bundle/chunks");
const candidates = readdirSync(chunks).filter((name) => name.endsWith(".js")).filter((name) => {
  const hash = digest(readFileSync(join(chunks, name), "utf8"));
  return identities.bundle.includes(hash);
});
if (candidates.length !== 1) throw new Error("Cannot identify the Pi CLI image implementation");

const changes = [
  patch(join(sdk, "dist/utils/image-process.js"), identities.module, moduleNeedle, moduleReplacement),
  patch(join(chunks, candidates[0]), identities.bundle, bundleNeedle, bundleReplacement),
].filter(Boolean);

for (const change of changes) {
  const temporary = `${change.file}.reader-${randomUUID()}`;
  try {
    writeFileSync(temporary, change.result, { flag: "wx", mode: change.mode });
    renameSync(temporary, change.file);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}
