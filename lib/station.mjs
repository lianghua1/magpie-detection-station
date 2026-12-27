// HTTP client and data shaping for the local Detection Station report center.
// All requests stay on the configured station URL (default loopback :8795).
import { sanitizeHttpUrl } from "./config.mjs";

export class StationError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = "StationError";
    this.status = status;
  }
}

export function normalizeFlag(value) {
  const flag = String(value ?? "").trim().toLowerCase();
  return flag === "reviewed" || flag === "ignore" ? flag : "";
}

export function normalizeMode(value) {
  const mode = String(value ?? "").trim().toLowerCase();
  return mode === "standard" || mode === "full" ? mode : "quick";
}

export function normalizeProtocol(value) {
  const protocol = String(value ?? "").trim().toLowerCase();
  return protocol === "openai" || protocol === "anthropic" ? protocol : "auto";
}

export function bareModel(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const slash = text.indexOf("/");
  return slash >= 0 ? text.slice(slash + 1) : text;
}

export async function stationFetch(config, path, { method = "GET", body, timeoutMs = 20000 } = {}) {
  const base = sanitizeHttpUrl(config.stationUrl, { originOnly: true }) || config.stationUrl;
  if (!base) throw new StationError("检测站地址无效，请在设置里填写 http://127.0.0.1:8795");
  const headers = { accept: "application/json" };
  if (config.stationToken) headers["x-report-token"] = config.stationToken;
  const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`${base}${path}`, init);
  } catch (err) {
    const timeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw new StationError(
      timeout
        ? `检测站响应超时（${base}）`
        : `无法连接检测站（${base}）。请先启动 检测站报告中心，或在设置里修改检测站地址。`,
      0,
    );
  }
  const text = await res.text().catch(() => "");
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message =
      (data && typeof data === "object" && (data.error || data.message)) ||
      `检测站返回 HTTP ${res.status}`;
    throw new StationError(String(message), res.status);
  }
  if (!data || typeof data !== "object") {
    throw new StationError("检测站返回了无法解析的数据", res.status);
  }
  return data;
}

export function stationHealth(config) {
  return stationFetch(config, "/api/health", { timeoutMs: 3000 });
}

export function stationProjects(config) {
  return stationFetch(config, "/api/detect/projects", { timeoutMs: 8000 });
}

export function stationSupport(config, model) {
  const query = encodeURIComponent(String(model ?? "").trim());
  return stationFetch(config, `/api/detect/support?model=${query}`, { timeoutMs: 12000 });
}

export function stationStatus(config, id = "") {
  const suffix = id ? `?id=${encodeURIComponent(id)}` : "";
  return stationFetch(config, `/api/detect/status${suffix}`, { timeoutMs: 10000 });
}

export function stationDetail(config, id) {
  return stationFetch(config, `/api/reports/detail?id=${encodeURIComponent(id)}`, { timeoutMs: 20000 });
}

// The station's own conclusion card (assessment) is more precise than the raw
// verdict string: e.g. a fingerprint report can have verdict=unknown while the
// assessor says "存疑". Mirror the report center by preferring the assessment.
export function reportLevel(report) {
  const level = String(report?.assessment?.level || "").toLowerCase();
  if (level === "bad" || level === "warn" || level === "ok") return level;
  if (level === "unknown" || level === "na") return "unknown";
  const verdict = String(report?.verdict || "unknown").toLowerCase();
  if (verdict === "pass" || verdict === "ok") return "ok";
  if (verdict === "warn" || verdict === "bad") return verdict;
  return "unknown";
}

export function reportVerdictGroup(report) {
  const level = reportLevel(report);
  return level === "ok" ? "pass" : level === "bad" ? "bad" : level === "warn" ? "warn" : "unknown";
}

function trimReport(report) {
  const out = {};
  for (const key of [
    "id", "file", "filename", "project", "category", "format", "size", "title",
    "model", "endpoint", "verdict", "verdictRaw", "score", "scoreMax", "summary",
    "sample", "mtime", "note", "flag", "runId",
  ]) {
    if (report[key] !== undefined) out[key] = report[key];
  }
  out.flag = normalizeFlag(report.flag);
  if (report.assessment && typeof report.assessment === "object") {
    const a = report.assessment;
    out.assessment = {
      level: a.level || "",
      label: a.label || "",
      headline: a.headline || "",
      ...(typeof a.score === "number" && Number.isFinite(a.score) ? { score: a.score } : {}),
      ...(typeof a.scoreMax === "number" && Number.isFinite(a.scoreMax) ? { scoreMax: a.scoreMax } : {}),
      ...(Array.isArray(a.findings) ? { findings: a.findings.length } : {}),
    };
  }
  if (report.extra && typeof report.extra === "object") {
    const extra = {};
    if (typeof report.extra.lines === "number") extra.lines = report.extra.lines;
    if (Array.isArray(report.extra.models)) extra.models = report.extra.models.slice(0, 12);
    if (Object.keys(extra).length) out.extra = extra;
  }
  return out;
}

export async function stationReportsSummary(config, opts = {}) {
  // A large report library can take a while to scan on the station's first read,
  // so give this endpoint a much longer budget than the lightweight probes.
  const payload = await stationFetch(config, "/api/reports", { timeoutMs: 120000 });
  const all = Array.isArray(payload.reports) ? payload.reports : [];
  const counts = { total: all.length, active: 0, reviewed: 0, ignore: 0, real: 0, sample: 0, scored: 0 };
  for (const report of all) {
    const flag = normalizeFlag(report.flag);
    if (flag === "ignore") counts.ignore += 1;
    else counts.active += 1;
    if (flag === "reviewed") counts.reviewed += 1;
    if (report.sample) counts.sample += 1;
    else counts.real += 1;
    if (typeof report.score === "number" && Number.isFinite(report.score)) counts.scored += 1;
  }

  const flagFilter = ["active", "all", "reviewed", "ignore"].includes(opts.flag) ? opts.flag : "active";
  const query = String(opts.query ?? "").trim().toLowerCase();
  const project = String(opts.project ?? "").trim();
  const verdict = String(opts.verdict ?? "").trim();
  let list = all.filter((report) => {
    const flag = normalizeFlag(report.flag);
    if (flagFilter === "active" && flag === "ignore") return false;
    if (flagFilter === "reviewed" && flag !== "reviewed") return false;
    if (flagFilter === "ignore" && flag !== "ignore") return false;
    if (project && report.project !== project) return false;
    if (verdict && reportVerdictGroup(report) !== verdict) return false;
    if (query) {
      const a = report.assessment || {};
      const haystack = [
        report.title, report.summary, report.model, report.endpoint, report.project,
        report.filename, a.label, a.headline, a.basis,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });

  const limitRaw = Number(opts.limit ?? 30);
  // The workbench pages through large report libraries, so allow up to 300
  // trimmed summaries here; the reports MCP tool applies its own 100 cap.
  const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 300) : 30;
  const projects = [...new Set(all.map((r) => r.project).filter(Boolean))].sort();
  const verdicts = { pass: 0, warn: 0, bad: 0, unknown: 0 };
  for (const report of list) {
    const group = reportVerdictGroup(report);
    verdicts[group] += 1;
  }
  return {
    ok: true,
    stationUrl: config.stationUrl,
    scannedAt: payload.scannedAt || "",
    counts,
    projects,
    verdicts,
    total: list.length,
    limit,
    reports: list.slice(0, limit).map(trimReport),
  };
}

export function markReportMeta(config, input) {
  const id = String(input?.id ?? "").trim();
  if (!id) return Promise.reject(new StationError("缺少报告 id"));
  const flag = normalizeFlag(input?.flag);
  const finish = (note) => stationFetch(config, "/api/reports/meta", {
    method: "POST",
    body: { id, flag, note },
    timeoutMs: 10000,
  });
  if (input?.note !== undefined && input?.note !== null) {
    return finish(String(input.note).slice(0, 2000));
  }
  // The station replaces the note when it is omitted; preserve the saved one.
  return stationDetail(config, id)
    .then((detail) => finish(detail.note || ""))
    .catch((err) => {
      if (err instanceof StationError && err.status === 404) {
        throw new StationError("报告不存在或已被移动", 404);
      }
      throw err;
    });
}

export async function buildDetectPayload(config, input = {}) {
  const source = input.source === "external" ? "external" : "magpie";
  const model = String(input.model ?? "").trim();
  if (!model) throw new StationError("缺少模型 ID");
  let baseUrl;
  let apiKey;
  if (source === "external") {
    baseUrl = sanitizeHttpUrl(input.baseUrl);
    if (!baseUrl) throw new StationError("外部接口的 Base URL 必须是合法的 http/https 地址");
    apiKey = String(input.apiKey ?? "").trim();
    if (!apiKey) throw new StationError("外部接口需要 API Key");
  } else {
    const gateway = sanitizeHttpUrl(config.gatewayUrl, { originOnly: true });
    if (!gateway) throw new StationError("Magpie 网关地址无效");
    baseUrl = `${gateway}/v1`;
    apiKey = String(input.apiKey ?? "").trim() || config.gatewayKey || "magpie-local";
  }
  const claimedModel = String(input.claimedModel ?? "").trim() || (source === "magpie" ? bareModel(model) : model);
  const protocol = normalizeProtocol(input.protocol);
  const mode = normalizeMode(input.mode);
  let projects = Array.isArray(input.projects)
    ? [...new Set(input.projects.map((p) => String(p ?? "").trim()).filter(Boolean))]
    : [];
  if (!projects.length) {
    const support = await stationSupport(config, claimedModel || model);
    projects = (Array.isArray(support.projects) ? support.projects : [])
      .filter((p) => p && p.default)
      .map((p) => p.id);
    if (!projects.length) {
      throw new StationError("该型号在检测站里没有默认可用的检测项目，请手动勾选检测项目");
    }
  }
  return { source, baseUrl, apiKey, model, claimedModel, protocol, mode, projects };
}

export async function startDetect(config, input) {
  const payload = await buildDetectPayload(config, input);
  // The station silently drops unknown project ids from a start request, which
  // would run fewer checks than the caller asked for. Reject typos up front.
  const catalog = await stationProjects(config);
  const known = new Set((Array.isArray(catalog.projects) ? catalog.projects : []).map((p) => p && p.id).filter(Boolean));
  const unknown = payload.projects.filter((id) => !known.has(id));
  if (unknown.length) throw new StationError(`未知的检测项目：${unknown.join("、")}`);
  const res = await stationFetch(config, "/api/detect/start", {
    method: "POST",
    body: payload,
    timeoutMs: 15000,
  });
  if (res && res.ok === false) throw new StationError(res.error || "发起检测失败");
  return res;
}

export function cancelDetect(config, id = "") {
  const body = id ? { id } : {};
  return stationFetch(config, "/api/detect/cancel", { method: "POST", body, timeoutMs: 10000 });
}

export function describeDetectState(state) {
  if (!state || !state.id) return "检测站当前没有检测会话。";
  const target = state.target || {};
  const jobs = Array.isArray(state.jobs) ? state.jobs : [];
  const count = { ok: 0, failed: 0, running: 0, pending: 0, cancelled: 0 };
  for (const job of jobs) {
    if (job.status in count) count[job.status] += 1;
  }
  const lines = [
    `检测 ${state.id}：${state.status || "unknown"} · 模型 ${target.model || "?"} · 目标 ${target.baseUrl || "?"} · 协议 ${target.protocol || "auto"} · 强度 ${target.mode || "standard"}`,
    `成功 ${count.ok} · 失败 ${count.failed} · 运行中 ${count.running} · 等待 ${count.pending} · 取消 ${count.cancelled}（共 ${jobs.length} 项）`,
  ];
  if (state.error) lines.push(`错误：${state.error}`);
  for (const job of jobs) {
    const bits = [job.project || "?"];
    bits.push(job.status || "?");
    if (job.summary) bits.push(job.summary);
    if (job.durationMs != null) bits.push(`${Math.round(Number(job.durationMs) / 100) / 10}s`);
    if (job.reportFile) bits.push(job.reportFile);
    lines.push(`- ${bits.join(" · ")}`);
  }
  return lines.join("\n");
}

export function compactState(state) {
  if (!state) return null;
  return {
    id: state.id || null,
    status: state.status || null,
    target: state.target || null,
    startedAt: state.startedAt || null,
    finishedAt: state.finishedAt || null,
    error: state.error || null,
    jobs: Array.isArray(state.jobs)
      ? state.jobs.map((job) => ({
          project: job.project,
          group: job.group,
          status: job.status,
          summary: job.summary || "",
          durationMs: job.durationMs ?? null,
          elapsedMs: job.elapsedMs ?? null,
          reportFile: job.reportFile || null,
        }))
      : [],
  };
}
