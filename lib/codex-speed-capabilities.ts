import { createHash } from "node:crypto";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { FastModeSelection, ResponseSpeedCapabilities } from "./fast-mode";

// shortcut: this is the oldest verified Codex catalog schema with service_tiers; update if the upstream schema changes.
const CATALOG_VERSION = "0.174.0";
const ORIGIN = "https://chatgpt.com";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const requests = new Map<string, Promise<ResponseSpeedCapabilities>>();

type RuntimeModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function accountIdFromToken(token: string): string {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Codex account identity unavailable");
  const claims = record(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")));
  const id = record(claims?.["https://api.openai.com/auth"])?.chatgpt_account_id;
  if (typeof id !== "string" || !id || id.length > 256) throw new Error("Codex account identity unavailable");
  return id;
}

function selectedAccount(payload: unknown, id: string): { info: Record<string, unknown>; row: Record<string, unknown> } {
  const accounts = record(payload)?.accounts;
  let row: Record<string, unknown> | undefined;
  if (Array.isArray(accounts)) {
    row = accounts.map(record).find((candidate) => candidate?.id === id || record(candidate?.account)?.account_id === id);
  } else {
    const entries = record(accounts);
    row = record(entries?.[id]) ?? Object.values(entries ?? {}).map(record).find((candidate) => record(candidate?.account)?.account_id === id);
  }
  const info = record(row?.account) ?? row;
  if (!row || !info || info.is_deactivated !== false || row.can_access_with_session !== true) throw new Error("Codex account unavailable");
  return { info, row };
}

function workspaceSpeedPolicy(payload: unknown): { fast: boolean; ultrafast: boolean } {
  const requirements = record(record(payload)?.requirements_toml);
  const managed = record(requirements?.managed_layers);
  const sources = [requirements?.enterprise_managed, managed?.baseline, managed?.system_overlay];
  if (!requirements || !sources.some(Array.isArray) || sources.some((value) => value != null && !Array.isArray(value))
    || (requirements.managed_layers != null && (!managed || !Array.isArray(managed.baseline) || !Array.isArray(managed.system_overlay)))) {
    throw new Error("Codex workspace policy unavailable");
  }
  let fast = true;
  let ultrafast = true;
  for (const value of sources.flatMap((source) => Array.isArray(source) ? source : [])) {
    const fragment = record(value);
    if (!fragment || typeof fragment.contents !== "string") throw new Error("Invalid Codex workspace policy");
    let section = "";
    for (const line of fragment.contents.split(/\r?\n/)) {
      const heading = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
      if (heading) { section = heading[1].trim(); continue; }
      if (/^\s*(?:#|$)/.test(line)) continue;
      const setting = line.match(/^\s*["']?(fast_mode|ultrafast_mode)["']?\s*=\s*(true|false)\s*(?:#.*)?$/);
      if (setting && section === "features") {
        if (setting[1] === "fast_mode" && setting[2] === "false") {
          fast = false;
          if (fragment.id === "rbac-fast-mode") ultrafast = false;
        }
        if (setting[1] === "ultrafast_mode" && setting[2] === "false") ultrafast = false;
      } else if (/\b(?:fast_mode|ultrafast_mode)\b/.test(line)) {
        throw new Error("Unsupported Codex workspace policy");
      }
    }
  }
  return { fast, ultrafast };
}

async function fetchObject(url: string, headers: Headers, fetchImpl: typeof fetch): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, { headers, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000) });
  if (!response.ok || !response.body) throw new Error("Codex speed query failed");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error("Codex speed response too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const value = record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (!value) throw new Error("Invalid Codex speed response");
  return value;
}

/** Query the same account and model identity used by the Codex transport. */
export async function queryCodexSpeedCapabilities(
  runtime: Pick<ModelRuntime, "getAuth">,
  model: RuntimeModel,
  fetchImpl: typeof fetch = fetch,
): Promise<ResponseSpeedCapabilities> {
  if (model.provider !== "openai-codex" || model.api !== "openai-codex-responses") throw new Error("Unsupported Codex model");
  const base = new URL(model.baseUrl);
  if (base.origin !== ORIGIN || !["/backend-api", "/backend-api/", "/backend-api/codex", "/backend-api/codex/"].includes(base.pathname)) throw new Error("Unsupported Codex origin");
  const resolved = await runtime.getAuth(model);
  const auth = resolved?.auth;
  const token = auth?.apiKey;
  if (!token) throw new Error("Codex authentication unavailable");
  if (auth?.baseUrl) {
    const authBase = new URL(auth.baseUrl);
    if (authBase.origin !== ORIGIN || !["/backend-api", "/backend-api/", "/backend-api/codex", "/backend-api/codex/"].includes(authBase.pathname)) throw new Error("Unsupported Codex origin");
  }
  const accountId = accountIdFromToken(token);
  const supplied = new Headers(model.headers);
  for (const [name, value] of Object.entries(auth.headers ?? {})) {
    if (value === null) supplied.delete(name);
    else if (typeof value === "string") supplied.set(name, value);
  }
  const originator = supplied.get("originator") ?? "pi";
  const headers = new Headers({ authorization: `Bearer ${token}`, "chatgpt-account-id": accountId, originator, accept: "application/json" });
  const key = createHash("sha256").update(JSON.stringify([model.id, token, originator])).digest("hex");
  let operation = requests.get(key);
  if (!operation) {
    operation = (async () => {
      const [accounts, catalog] = await Promise.all([
        fetchObject(`${ORIGIN}/backend-api/wham/accounts/check`, headers, fetchImpl),
        fetchObject(`${ORIGIN}/backend-api/codex/models?client_version=${CATALOG_VERSION}`, headers, fetchImpl),
      ]);
      const { info } = selectedAccount(accounts, accountId);
      const plan = typeof info.plan_type === "string" ? info.plan_type.toLowerCase() : "";
      const structure = typeof info.structure === "string" ? info.structure.toLowerCase() : "";
      if (!plan || !structure) throw new Error("Codex account policy unavailable");
      const models = catalog.models;
      const entry = Array.isArray(models) ? models.map(record).find((item) => item?.slug === model.id || item?.id === model.id) : undefined;
      if (!entry || !Array.isArray(entry.service_tiers)) throw new Error("Codex model speed unavailable");
      const tiers = new Set(entry.service_tiers.map((item) => typeof item === "string" ? item : record(item)?.id));
      let fast = tiers.has("priority") || tiers.has("fast");
      let ultrafast = tiers.has("ultrafast");
      if (structure === "personal") {
        if (!["free", "go", "plus", "prolite", "pro", "promax"].includes(plan)) throw new Error("Codex account policy unavailable");
        ultrafast &&= plan === "promax" || (plan === "pro" && model.id === "gpt-6.2-sol");
      } else {
        const policy = workspaceSpeedPolicy(await fetchObject(`${ORIGIN}/backend-api/wham/config/bundle`, headers, fetchImpl));
        fast &&= policy.fast;
        ultrafast &&= policy.ultrafast;
      }
      return { fastModeSupported: fast, ultrafastSupported: ultrafast };
    })();
    requests.set(key, operation);
    const active = operation;
    void operation.finally(() => { if (requests.get(key) === active) requests.delete(key); }).catch(() => {});
  }
  const capabilities = await operation;
  const current = await runtime.getAuth(model);
  if (current?.auth.apiKey !== token) throw new Error("Codex account changed during speed query");
  return capabilities;
}

export async function assertCodexSpeedAvailable(runtime: Pick<ModelRuntime, "getAuth">, model: RuntimeModel, mode: FastModeSelection | undefined): Promise<void> {
  if (mode !== "fast" && mode !== "ultrafast") return;
  const capabilities = await queryCodexSpeedCapabilities(runtime, model);
  if (mode === "fast" ? !capabilities.fastModeSupported : !capabilities.ultrafastSupported) {
    throw new Error(`${mode === "fast" ? "Fast" : "Ultrafast"} mode is not available for this account and model`);
  }
}
