import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./[id]/lifecycle-preview/route.ts", import.meta.url), "utf8");
function fixture({ allowed = true, missing = false, duplicate = false, conflict = false } = {}) {
  const calls = [];
  const dependencies = {
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "@/lib/request-security": { isApiRequestAllowed: () => allowed },
    "@/lib/session-reader": { resolveSessionPath: async (id, options) => { calls.push([id, options]); return missing ? null : "/root/parent.jsonl"; } },
    "@/lib/session-archive": { readSessionArchiveMembers: () => {
      if (conflict) throw new Error("family changed");
      return new Map([["/root/parent.jsonl", "parent"], ["/root/child.jsonl", duplicate ? "parent" : "child"]]);
    } },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(name in dependencies, name); return dependencies[name]; }, mod, mod.exports);
  const get = (url = "http://localhost/api/sessions/parent/lifecycle-preview") => mod.exports.GET(new Request(url), { params: Promise.resolve({ id: "parent" }) });
  return { get, calls };
}

test("lifecycle preview returns the actual owned members of the requested source", async () => {
  const f = fixture();
  const response = await f.get("http://localhost/api/sessions/parent/lifecycle-preview?archived=1");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { members: ["child", "parent"] });
  assert.deepEqual(f.calls, [["parent", { archived: true }]]);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("lifecycle preview fails closed for denied, missing, ambiguous, or changing families", async () => {
  assert.equal((await fixture({ allowed: false }).get()).status, 403);
  assert.equal((await fixture({ missing: true }).get()).status, 404);
  assert.equal((await fixture({ duplicate: true }).get()).status, 409);
  assert.equal((await fixture({ conflict: true }).get()).status, 409);
});
