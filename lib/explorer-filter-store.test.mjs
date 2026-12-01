import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const configHome = await mkdtemp(join(tmpdir(), "pi-web-explorer-filter-store-"));
process.env.XDG_CONFIG_HOME = configHome;
const storePath = join(configHome, "pi-web-reader", "explorer-filter.json");
const store = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./explorer-filter-store.ts");

test.after(() => rm(configHome, { recursive: true, force: true }));

test("corrupt explorer filter settings refuse writes instead of being replaced", async () => {
  await mkdir(join(configHome, "pi-web-reader"), { recursive: true });
  await writeFile(storePath, "{");
  assert.throws(
    () => store.saveExplorerFilterForProject("/project", { hideGitIgnored: true, sortBy: "name", sortOrder: "asc" }),
    /Invalid explorer filter settings/,
  );
  assert.equal(await readFile(storePath, "utf8"), "{");
});
