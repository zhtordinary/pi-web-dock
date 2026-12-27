import { readFileSync, writeFileSync } from "node:fs";

const stableVersion = "(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)";
const tag = process.env.GITHUB_REF_NAME ?? "";
const match = new RegExp(`^npm-v(${stableVersion})$`).exec(tag);
if (process.env.GITHUB_ACTIONS !== "true"
  || process.env.GITHUB_REPOSITORY !== "zhtordinary/pi-web-dock"
  || process.env.GITHUB_REF_TYPE !== "tag"
  || !match) {
  throw new Error("An exact pi-web-dock npm release tag is required");
}

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
if (manifest.name !== "@zhtordinary/pi-web-dock"
  || typeof manifest.version !== "string"
  || !new RegExp(`^${stableVersion}$`).test(manifest.version)
  || Object.hasOwn(manifest, "piWebReaderVersion")
  || lock.name !== manifest.name
  || lock.version !== manifest.version
  || lock.packages?.[""]?.name !== manifest.name
  || lock.packages?.[""]?.version !== manifest.version) {
  throw new Error("Reader source package and lock identity must agree before packaging");
}

manifest.piWebReaderVersion = manifest.version;
manifest.version = match[1];
writeFileSync("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Reader ${manifest.piWebReaderVersion}; npm distribution ${manifest.version}`);
