import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Bind the SDK transaction change to the installed SDK. The 1.7.0 hashes are
// retained for old installations; each supported SDK release is hash-locked so
// a changed settings implementation fails closed instead of being rewritten.
const identitiesByVersion = {
  "1.7.0": {
    module: ["de9acadb8e801210a13057fe598208dbe2ffc34f26582156c8ec845a37945f11", "d649aa8c4ff3ddb0d1c059063f899cdfc76905fbf3933491b2e5078b25ac8a40"],
    bundle: ["d4a719850db037494812e37ee19f73e61fd141a67d7e7e5149a4bf137a24a00e", "8631ecd7997db59e0771ab9199073109dee4ce1feede45db6a7de4aff1ee4260"],
  },
  "1.8.0": { module: null, bundle: null },
  "1.9.0": {
    module: ["de9acadb8e801210a13057fe598208dbe2ffc34f26582156c8ec845a37945f11"],
    bundle: ["5b22690fb2e7363b361a0e364ae8f92d6d0de7008b2019a74a77a944ac5f4d2e", "02edad43e2d022fb434a4f24f91dd7461eca35bc714c81bbc633d85232b3e5f3"],
  },
  "1.9.1": {
    module: ["085b382b0f94c4fcbcdefcd7085edb36821362f8460c80c3127b13cf42aa403c", "4f40d06b0916ebea2e87fb21026bbc171f58ccdf67f7d5d87e217d7380f53267"],
    bundle: ["51015c8db0fa74b173978caa82180ee18dd8a94d4f36014578b80c74e175d3d4", "8dc60784f127cd2b81118b753f0b6b7a38cd5bae544f9153c49f236bf54063e3"],
  },
  "1.10.0": {
    module: ["085b382b0f94c4fcbcdefcd7085edb36821362f8460c80c3127b13cf42aa403c", "4f40d06b0916ebea2e87fb21026bbc171f58ccdf67f7d5d87e217d7380f53267"],
    bundle: ["2175d4ef778df5a818e2a7a6a167f53d594c4d704a1b38a0589bee58a5f5abe6", "f8f5dae87c418ee7e0ea6e4db3c5edf1a53697f400ac75851bfbf3190167994b", "6a8175ff7030c9f888efb4bf09349c0ae3c2fd1df2422a02b9053e9d2bf2b5c1"],
  },
  "1.11.0": {
    module: ["ad48475c7374e08b158af6acc5d883b79ffd27713e7e552326b0ddfe4ed6c5f0", "ba6ba86f1d0d00f5ddbb11c560b1df1d252efc7c34fefe6c249d2283bda906d5"],
    bundle: ["95e8cbd2e2e44e9544f671331e5e98f44a6b62520bdaf419366a0061808be1ab", "afff3e906a831c6806a07cce8b11aed4b3f6ebefc2dfda5f9e184e75d715dbec", "23c13158117e17bc3b1ae7049b6ef70b3037eec780e97447d25985ba7828602c"],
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
if (!identities) throw new Error(`Unsupported Pi SDK settings implementation: ${sdkVersion}`);

function plan(file, identity, transform) {
  if (!lstatSync(file).isFile() || realpathSync.native(file) !== file) throw new Error("Pi SDK source must be an unlinked regular file");
  const source = readFileSync(file, "utf8");
  // npm pack includes the already postinstall-patched bundled SDK. Treat the
  // Reader lease import as the installed identity so a second postinstall
  // is a no-op instead of trying to match the upstream transaction again.
  if (source.includes("reader-settings-lease.cjs")) return null;
  const hash = digest(source);
  const [before, ...after] = identity ?? [];
  if (after.includes(hash)) return null;
  if (before && hash !== before) throw new Error("Unexpected Pi SDK settings implementation");
  const result = transform(source);
  if (after.length > 0 && !after.includes(digest(result))) throw new Error("Pi SDK settings patch identity mismatch");
  return { file, result, mode: statSync(file).mode & 0o777 };
}

const chunks = join(sdk, "dist/bundle/chunks");
const candidates = readdirSync(chunks).filter((name) => name.endsWith(".js")).filter((name) => {
  const source = readFileSync(join(chunks, name), "utf8");
  const hash = digest(source);
  return identities.bundle ? identities.bundle.includes(hash) : source.includes("InMemorySettingsStorage") && source.includes("withLock(scope");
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
