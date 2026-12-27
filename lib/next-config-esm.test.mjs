import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const configUrl = new URL("../next.config.ts", import.meta.url);
const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const source = await readFile(configUrl, "utf8");

test("resolves config paths without CommonJS globals", async () => {
  assert.doesNotMatch(source, /\b__dirname\b/);
  assert.match(source, /dirname\(fileURLToPath\(import\.meta\.url\)\)/);

  const config = await import(`${configUrl.href}?esm-test`);
  assert.equal(config.default.env.NEXT_PUBLIC_APP_VERSION, packageJson.piWebReaderVersion ?? packageJson.version);
  assert.equal(config.default.env.NEXT_PUBLIC_PI_VERSION, "1.11.0");
});

test("npm distribution metadata keeps the upstream Reader app version", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-next-version-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await copyFile(configUrl, join(dir, "next.config.ts"));
  await writeFile(join(dir, "package.json"), JSON.stringify({ version: "0.25.1", piWebReaderVersion: "0.25.0" }));
  const previous = process.env.NEXT_PUBLIC_READER_COMMIT;
  process.env.NEXT_PUBLIC_READER_COMMIT = "0".repeat(40);
  try {
    const config = await import(`${pathToFileURL(join(dir, "next.config.ts")).href}?npm-version-test`);
    assert.equal(config.default.env.NEXT_PUBLIC_APP_VERSION, "0.25.0");
  } finally {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_READER_COMMIT;
    else process.env.NEXT_PUBLIC_READER_COMMIT = previous;
  }
});
