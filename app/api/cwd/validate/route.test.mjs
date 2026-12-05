import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST } = await jiti.import("./route.ts");
const { projectIdentityKey } = await jiti.import("../../../../lib/project-identity.ts");

test("validated cwd responses include server-resolved project identity", async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-web-cwd-validate-"));
  const previous = process.env.PI_WEB_FILE_PERMISSIONS_FILE;
  process.env.PI_WEB_FILE_PERMISSIONS_FILE = path.join(cwd, "permissions.json");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_FILE_PERMISSIONS_FILE; else process.env.PI_WEB_FILE_PERMISSIONS_FILE = previous;
    return rm(cwd, { recursive: true, force: true });
  });

  const response = await POST(new Request("http://localhost/api/cwd/validate", {
    method: "POST",
    headers: { host: "localhost", "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  }));

  assert.equal(response.status, 200);
  const physicalCwd = realpathSync.native(cwd);
  assert.deepEqual(await response.json(), {
    success: true,
    cwd,
    projectRoot: process.platform === "win32" ? physicalCwd : cwd,
    projectKey: projectIdentityKey(physicalCwd),
  });
});
