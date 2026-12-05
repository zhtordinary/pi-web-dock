import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Bind the SDK transaction change to the reviewed 1.7.0 module and CLI bundle.
const identities = {
  module: ["de9acadb8e801210a13057fe598208dbe2ffc34f26582156c8ec845a37945f11", "d649aa8c4ff3ddb0d1c059063f899cdfc76905fbf3933491b2e5078b25ac8a40"],
  bundle: ["d4a719850db037494812e37ee19f73e61fd141a67d7e7e5149a4bf137a24a00e", "8631ecd7997db59e0771ab9199073109dee4ce1feede45db6a7de4aff1ee4260"],
};
const digest = (value) => createHash("sha256").update(value).digest("hex");
const app = realpathSync.native(join(dirname(fileURLToPath(import.meta.url)), ".."));
const sdk = realpathSync.native(dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")))));
const sdkRelative = relative(app, sdk);
if (!sdkRelative || isAbsolute(sdkRelative) || sdkRelative === ".." || sdkRelative.startsWith(`..${sep}`)) {
  throw new Error("Pi SDK is shared outside this installation; refusing to modify it");
}
if (JSON.parse(readFileSync(join(sdk, "package.json"), "utf8")).version !== "1.7.0") {
  throw new Error("Unsupported Pi SDK settings implementation");
}

function plan(file, [before, after], transform) {
  if (!lstatSync(file).isFile() || realpathSync.native(file) !== file) throw new Error("Pi SDK source must be an unlinked regular file");
  const source = readFileSync(file, "utf8");
  const hash = digest(source);
  if (hash === after) return null;
  if (hash !== before) throw new Error("Unexpected Pi SDK settings implementation");
  const result = transform(source);
  if (digest(result) !== after) throw new Error("Pi SDK settings patch identity mismatch");
  return { file, result, mode: statSync(file).mode & 0o777 };
}

const chunks = join(sdk, "dist/bundle/chunks");
const candidates = readdirSync(chunks).filter((name) => name.endsWith(".js")).filter((name) => {
  const hash = digest(readFileSync(join(chunks, name)));
  return identities.bundle.includes(hash);
});
if (candidates.length !== 1) throw new Error("Cannot identify the Pi CLI settings implementation");
const changes = [
  plan(join(sdk, "dist/core/settings-manager.js"), identities.module, (source) => {
    const start = source.indexOf("    withLock(scope, fn) {");
    const end = source.indexOf("\n}\nexport class InMemorySettingsStorage", start);
    if (start < 0 || end < 0) throw new Error("Cannot locate Pi SDK settings transaction");
    return 'import { withSdkSettingsLease as __readerSettingsLease } from "./reader-settings-lease.cjs";\n'
      + source.slice(0, start)
      + '    withLock(scope, fn, readOnly) {\n        return __readerSettingsLease(scope === "global" ? this.globalSettingsPath : this.projectSettingsPath, fn, readOnly);\n    }'
      + source.slice(end).replace(
        '            content = current;\n            return undefined;\n        });',
        '            content = current;\n            return undefined;\n        }, true);',
      );
  }),
  plan(join(chunks, candidates[0]), identities.bundle, (source) => {
    const start = source.indexOf("withLock(scope,fn){let path11=scope===");
    const end = source.indexOf(",InMemorySettingsStorage=class", start);
    if (start < 0 || end < 0) throw new Error("Cannot locate Pi CLI settings transaction");
    return 'import { withSdkSettingsLease as __readerSettingsLease } from "../../core/reader-settings-lease.cjs";\n'
      + source.slice(0, start)
      + 'withLock(scope,fn,readOnly){return __readerSettingsLease(scope==="global"?this.globalSettingsPath:this.projectSettingsPath,fn,readOnly)}}'
      + source.slice(end).replace('storage.withLock(scope,current=>{content=current})', 'storage.withLock(scope,current=>{content=current},!0)');
  }),
].filter(Boolean);

const helperSource = join(app, "bin/reader-settings-lease.cjs");
const helper = join(sdk, "dist/core/reader-settings-lease.cjs");
try {
  if (!lstatSync(helper).isFile() || realpathSync.native(helper) !== helper) throw new Error("Unexpected Pi SDK helper path");
  const existing = readFileSync(helper);
  if (digest(existing) !== digest(readFileSync(helperSource))) throw new Error("Unexpected Pi SDK settings lock helper");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  copyFileSync(helperSource, helper, constants.COPYFILE_EXCL);
}
for (const change of changes) {
  const temporary = `${change.file}.reader-${randomUUID()}`;
  try {
    writeFileSync(temporary, change.result, { flag: "wx", mode: change.mode });
    renameSync(temporary, change.file);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}
