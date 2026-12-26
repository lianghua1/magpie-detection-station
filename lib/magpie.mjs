// Read-only view of the models Magpie's loopback gateway currently exposes.
// Only metadata is fetched (/v1/models and /v1/magpie/accounts); provider
// keys and account credentials never pass through this plugin.
import { sanitizeHttpUrl } from "./config.mjs";

async function fetchJson(url, timeoutMs, headers = {}) {
  const res = await fetch(url, {
    headers: { accept: "application/json", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text().catch(() => "");
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const error = new Error(
      (data && typeof data === "object" && (data.error?.message || data.error || data.message)) ||
        `HTTP ${res.status}`,
    );
    error.status = res.status;
    throw error;
  }
  return data;
}

function simplifyModel(rawModel, fallbackProvider = "") {
  if (!rawModel || typeof rawModel !== "object") return null;
  const id = String(rawModel.id ?? "").trim();
  if (!id) return null;
  return {
    id,
    name: String(rawModel.display_name || rawModel.name || id).trim(),
    label: String(rawModel.magpie_label || "").trim(),
    provider: String(rawModel.owned_by || fallbackProvider || "").trim(),
    reasoning: Boolean(rawModel.reasoning),
    context: Number(rawModel.context_length || rawModel.context_window || 0) || 0,
    maxOutput: Number(rawModel.max_output_tokens || 0) || 0,
  };
}

export async function fetchGatewayCatalog(config) {
  const gateway = sanitizeHttpUrl(config.gatewayUrl, { originOnly: true });
  if (!gateway) throw new Error("Magpie 网关地址无效");
  const headers = {};
  if (config.gatewayKey) headers.authorization = `Bearer ${config.gatewayKey}`;

  const [accountsResult, modelsResult] = await Promise.allSettled([
    fetchJson(`${gateway}/v1/magpie/accounts?models=full`, 7000, headers),
    fetchJson(`${gateway}/v1/models`, 7000, headers),
  ]);

  const accountsRaw = accountsResult.status === "fulfilled" && Array.isArray(accountsResult.value?.data)
    ? accountsResult.value.data
    : [];
  const modelsRaw = modelsResult.status === "fulfilled" && Array.isArray(modelsResult.value?.data)
    ? modelsResult.value.data
    : [];

  const providers = new Map();
  const modelsById = new Map();
  const accounts = [];

  for (const account of accountsRaw) {
    const providerId = String(account?.provider ?? "").trim();
    if (!providerId) continue;
    const providerName = String(account?.providerName ?? providerId).trim() || providerId;
    if (!providers.has(providerId)) {
      providers.set(providerId, { id: providerId, name: providerName, accounts: [], models: [] });
    }
    const provider = providers.get(providerId);
    const modelList = [];
    for (const rawModel of Array.isArray(account?.models) ? account.models : []) {
      const model = simplifyModel(rawModel, providerId);
      if (!model) continue;
      modelList.push(model);
      if (!modelsById.has(model.id)) modelsById.set(model.id, model);
      if (!provider.models.some((item) => item.id === model.id)) provider.models.push(model);
    }
    const info = {
      id: String(account?.id ?? account?.pin ?? "").trim(),
      pin: String(account?.pin ?? "").trim(),
      label: String(account?.label ?? "").trim(),
      kind: String(account?.kind ?? "").trim(),
      on: account?.on !== false,
      modelCount: modelList.length,
    };
    provider.accounts.push(info);
    accounts.push({ provider: providerId, providerName, ...info });
  }

  // /v1/models carries routing groups and the models agents can pick, which
  // may not appear in any per-account list.
  for (const rawModel of modelsRaw) {
    const model = simplifyModel(rawModel, String(rawModel?.owned_by ?? ""));
    if (!model) continue;
    if (!modelsById.has(model.id)) modelsById.set(model.id, model);
    if (model.provider) {
      if (!providers.has(model.provider)) {
        providers.set(model.provider, {
          id: model.provider,
          name: model.provider,
          accounts: [],
          models: [],
        });
      }
      const provider = providers.get(model.provider);
      if (!provider.models.some((item) => item.id === model.id)) provider.models.push(model);
    }
  }

  const accountsError = accountsResult.status === "rejected" ? String(accountsResult.reason?.message || accountsResult.reason) : "";
  const modelsError = modelsResult.status === "rejected" ? String(modelsResult.reason?.message || modelsResult.reason) : "";
  if (accountsResult.status === "rejected" && modelsResult.status === "rejected") {
    throw new Error(`无法连接 Magpie 网关（${gateway}）：${accountsError || modelsError || "未知错误"}`);
  }

  const providerList = [...providers.values()].map((provider) => ({
    ...provider,
    models: provider.models.sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id)),
  })).sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));

  return {
    ok: true,
    gatewayUrl: gateway,
    fetchedAt: new Date().toISOString(),
    providers: providerList,
    accounts,
    models: [...modelsById.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id)),
    accountsError,
    modelsError,
  };
}
