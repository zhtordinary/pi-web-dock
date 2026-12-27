import { readFileSync } from "node:fs";

const stableVersion = "(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)";
const tag = process.env.GITHUB_REF_NAME ?? "";
const match = new RegExp(`^v(${stableVersion})$`).exec(tag);
if (process.env.GITHUB_ACTIONS !== "true"
  || process.env.GITHUB_REPOSITORY !== "zhtordinary/pi-web-dock"
  || process.env.GITHUB_REF_TYPE !== "tag"
  || !match) {
  throw new Error("An exact pi-web-dock release tag is required");
}

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const readerVersion = manifest.piWebReaderVersion;
if (manifest.name !== "@zhtordinary/pi-web-dock"
  || manifest.version !== match[1]
  || typeof readerVersion !== "string"
  || !new RegExp(`^${stableVersion}$`).test(readerVersion)
  || lock.name !== manifest.name
  || lock.version !== manifest.version
  || lock.packages?.[""]?.name !== manifest.name
  || lock.packages?.[""]?.version !== manifest.version) {
  throw new Error("Public package, lock, tag and Reader version must agree");
}
const publicParts = manifest.version.split(".").map(Number);
const readerParts = readerVersion.split(".").map(Number);
if (publicParts[0] !== readerParts[0] || publicParts[1] !== readerParts[1] || publicParts[2] < readerParts[2]) {
  throw new Error("Public version must share the upstream minor and not precede the Reader version");
}
console.log(`Reader ${readerVersion}; npm distribution ${manifest.version}`);
