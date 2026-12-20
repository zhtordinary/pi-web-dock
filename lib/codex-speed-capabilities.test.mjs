import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { queryCodexSpeedCapabilities } = await createJiti(import.meta.url).import("./codex-speed-capabilities.ts");
const accountId = "fixture-account";
const token = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url")}.fixture`;
const model = { provider: "openai-codex", api: "openai-codex-responses", id: "gpt-6.2-sol", baseUrl: "https://chatgpt.com/backend-api" };
const runtime = { async getAuth() { return { auth: { apiKey: token } }; } };
const account = (plan = "prolite", structure = "personal") => ({ accounts: { [accountId]: { account: { account_id: accountId, plan_type: plan, structure, is_deactivated: false }, can_access_with_session: true } } });
const catalog = (tiers = ["priority", "ultrafast"]) => ({ models: [{ slug: model.id, service_tiers: tiers.map((id) => ({ id })) }] });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
function transport({ accounts = account(), models = catalog(), policy } = {}) {
  const calls = [];
  return {
    calls,
    async fetch(url, options) {
      calls.push(url);
      assert.equal(options.method ?? "GET", "GET");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.get("chatgpt-account-id"), accountId);
      assert.equal(options.headers.get("originator"), "pi");
      if (url.endsWith("/wham/accounts/check")) return json(accounts);
      if (url.includes("/codex/models?")) return json(models);
      if (url.endsWith("/wham/config/bundle") && policy !== undefined) return json(policy);
      throw new Error("Unexpected fixture URL");
    },
  };
}

test("each completed menu query reads the current account and catalog again", async () => {
  const first = transport();
  assert.deepEqual(await queryCodexSpeedCapabilities(runtime, model, first.fetch), { fastModeSupported: true, ultrafastSupported: false });
  assert.equal(first.calls.length, 2);
  const upgraded = transport({ accounts: account("pro") });
  assert.deepEqual(await queryCodexSpeedCapabilities(runtime, model, upgraded.fetch), { fastModeSupported: true, ultrafastSupported: true });
  assert.equal(upgraded.calls.length, 2);
  const astra = { ...model, id: "gpt-6.2-astra" };
  const astraTransport = transport({ accounts: account("pro"), models: { models: [{ slug: astra.id, service_tiers: [{ id: "ultrafast" }] }] } });
  assert.deepEqual(await queryCodexSpeedCapabilities(runtime, astra, astraTransport.fetch), { fastModeSupported: false, ultrafastSupported: false });
});

test("shares only an equivalent in-flight query", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fixture = transport();
  const fetch = async (...args) => { await gate; return fixture.fetch(...args); };
  const first = queryCodexSpeedCapabilities(runtime, model, fetch);
  const second = queryCodexSpeedCapabilities(runtime, model, fetch);
  await Promise.resolve();
  release();
  assert.deepEqual(await first, await second);
  assert.equal(fixture.calls.length, 2);
  await queryCodexSpeedCapabilities(runtime, model, fixture.fetch);
  assert.equal(fixture.calls.length, 4);
});

test("honors workspace policies independently and preserves legacy denial", async () => {
  const workspace = account("enterprise", "workspace");
  const fragments = (id, contents) => ({ requirements_toml: { enterprise_managed: [{ id, contents }] } });
  const independent = transport({ accounts: workspace, policy: fragments("workspace-policy", "[features]\nfast_mode = false\nultrafast_mode = true\n") });
  assert.deepEqual(await queryCodexSpeedCapabilities(runtime, model, independent.fetch), { fastModeSupported: false, ultrafastSupported: true });
  const legacy = transport({ accounts: workspace, policy: fragments("rbac-fast-mode", "[features]\nfast_mode = false\n") });
  assert.deepEqual(await queryCodexSpeedCapabilities(runtime, model, legacy.fetch), { fastModeSupported: false, ultrafastSupported: false });
  const layers = transport({ accounts: workspace, policy: { requirements_toml: { managed_layers: { baseline: [], system_overlay: [{ id: "workspace", contents: "[features]\nultrafast_mode = false" }] } } } });
  assert.deepEqual(await queryCodexSpeedCapabilities(runtime, model, layers.fetch), { fastModeSupported: true, ultrafastSupported: false });
  const malformed = transport({ accounts: workspace, policy: fragments("workspace-policy", "features = { ultrafast_mode = false }") });
  await assert.rejects(queryCodexSpeedCapabilities(runtime, model, malformed.fetch), /policy/);
  const incomplete = transport({ accounts: workspace, policy: { requirements_toml: { enterprise_managed: [], managed_layers: {} } } });
  await assert.rejects(queryCodexSpeedCapabilities(runtime, model, incomplete.fetch), /policy/);
});

test("fails closed on missing evidence, account changes, and non-official origins", async () => {
  for (const fixture of [transport({ accounts: { accounts: {} } }), transport({ models: { models: [{ slug: model.id }] } })]) {
    await assert.rejects(queryCodexSpeedCapabilities(runtime, model, fixture.fetch));
  }
  const failing = transport();
  await assert.rejects(queryCodexSpeedCapabilities(runtime, { ...model, baseUrl: "https://elsewhere.test/backend-api" }, failing.fetch), /origin/);
  assert.equal(failing.calls.length, 0);
  let authReads = 0;
  const changing = { async getAuth() { authReads++; return { auth: { apiKey: authReads === 1 ? token : `${token}-changed` } }; } };
  await assert.rejects(queryCodexSpeedCapabilities(changing, model, transport().fetch), /account changed/);
});

test("each in-flight consumer verifies its own account after the shared query", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fixture = transport();
  const fetch = async (...args) => { await gate; return fixture.fetch(...args); };
  let reads = 0;
  const changing = { async getAuth() { reads++; return { auth: { apiKey: reads === 1 ? token : `${token}-changed` } }; } };
  const stableResult = queryCodexSpeedCapabilities(runtime, model, fetch);
  const changingResult = assert.rejects(queryCodexSpeedCapabilities(changing, model, fetch), /account changed/);
  await Promise.resolve();
  release();
  assert.equal((await stableResult).fastModeSupported, true);
  await changingResult;
  assert.equal(fixture.calls.length, 2);
});
