// Shared fakes for tests: a Detection Station HTTP stub and a Magpie gateway stub.
export function startFakeStation({ token = "" } = {}) {
  const state = {
    token,
    calls: { start: [], meta: [], cancel: [] },
    projects: [
      { id: "dubias", group: "身份指纹", cost: "高", about: "数字分布指纹" },
      { id: "ModelTrace", group: "身份指纹", cost: "中", about: "家族归因" },
      { id: "veridrop", group: "协议对账", cost: "低", about: "协议一致性" },
    ],
    reports: [
      { id: "r1", file: "报告库/01-fingerprint/dubias/r1.json", filename: "r1.json", project: "dubias", category: "01-fingerprint", format: "json", title: "Grok 真实指纹", model: "grok-4.6", endpoint: "http://127.0.0.1:3425/v1", verdict: "pass", score: 88, scoreMax: 100, summary: "匹配 Grok 4.6", sample: false, mtime: "2026-12-26T10:00:00", note: "", flag: "", runId: "run-old", assessment: { level: "ok", label: "通过", headline: "匹配 Grok 4.6", score: 88, scoreMax: 100 } },
      { id: "r2", file: "报告库/04-audit/api-relay-audit/r2.md", filename: "r2.md", project: "api-relay-audit", category: "04-audit", format: "md", title: "误报示例", model: "grok-4.6", endpoint: "http://127.0.0.1:3425/v1", verdict: "bad", summary: "误报", sample: false, mtime: "2026-12-26T09:00:00", note: "误报", flag: "ignore", runId: "" },
      { id: "r3", file: "报告库/05-others/relaycheck/r3.json", filename: "r3.json", project: "relaycheck", category: "05-others", format: "json", title: "协议检查", model: "claude-sonnet-4-5", endpoint: "https://api.example.com/v1", verdict: "warn", score: 96, scoreMax: 96, summary: "协议有差异", sample: false, mtime: "2026-12-25T12:00:00", note: "", flag: "reviewed", runId: "" },
      { id: "r4", file: "示例/sample.md", filename: "sample.md", project: "demo", category: "示例", format: "md", title: "示例报告", model: "grok-4.6", verdict: "unknown", summary: "示例", sample: true, mtime: "2026-12-24T12:00:00", note: "", flag: "", runId: "" },
    ],
    details: {
      r1: { id: "r1", title: "Grok 真实指纹", project: "dubias", model: "grok-4.6", endpoint: "http://127.0.0.1:3425/v1", verdict: "pass", score: 88, scoreMax: 100, summary: "匹配 Grok 4.6", sample: false, note: "", flag: "", mtime: "2026-12-26T10:00:00", raw: "# Grok 真实指纹\n\n匹配 Grok 4.6\n" + "x".repeat(1200) },
      r2: { id: "r2", title: "误报示例", project: "api-relay-audit", model: "grok-4.6", verdict: "bad", summary: "误报", sample: false, note: "误报", flag: "ignore", mtime: "2026-12-26T09:00:00", raw: "# 误报示例\n" },
      r3: { id: "r3", title: "协议检查", project: "relaycheck", model: "claude-sonnet-4-5", endpoint: "https://api.example.com/v1", verdict: "warn", score: 96, scoreMax: 96, summary: "协议有差异", sample: false, note: "已人工复核", flag: "reviewed", mtime: "2026-12-25T12:00:00", raw: "# 协议检查\n" },
      r4: { id: "r4", title: "示例报告", project: "demo", model: "grok-4.6", verdict: "unknown", summary: "示例", sample: true, note: "", flag: "", mtime: "2026-12-24T12:00:00", raw: "# 示例报告\n" },
    },
    run: null,
  };

  function json(data, status = 200) {
    return Response.json(data, { status });
  }

  function supportFor(model) {
    const norm = String(model || "").toLowerCase().split("/").pop().split(":")[0];
    if (norm === "grok-4.6") {
      return {
        model,
        normalized: norm,
        projects: [
          { id: "dubias", level: "exact", supported: true, default: true, reason: "dubias 库内有该型号参考样本" },
          { id: "ModelTrace", level: "family", supported: true, default: false, reason: "ModelTrace 库内只有 grok 同族参考" },
          { id: "veridrop", level: "generic", supported: true, default: true, reason: "不依赖型号库" },
        ],
      };
    }
    return {
      model,
      normalized: norm,
      projects: [
        { id: "dubias", level: "none", supported: false, default: false, reason: "没有样本" },
        { id: "ModelTrace", level: "none", supported: false, default: false, reason: "没有样本" },
        { id: "veridrop", level: "generic", supported: true, default: true, reason: "不依赖型号库" },
      ],
    };
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      if (path.startsWith("/api/") && state.token && req.headers.get("x-report-token") !== state.token) {
        return json({ ok: false, error: "缺少或错误的访问令牌（X-Report-Token）" }, 403);
      }
      if (req.method === "GET" && path === "/api/health") {
        return json({ ok: true, port: server.port, root: "D:\\fake", loopbackOnly: true, tokenRequired: Boolean(state.token), cache: { parsed: 4, ageSec: 0.1 } });
      }
      if (req.method === "GET" && path === "/api/detect/projects") {
        return json({ ok: true, projects: state.projects });
      }
      if (req.method === "GET" && path === "/api/detect/support") {
        return json({ ok: true, ...supportFor(url.searchParams.get("model") || "") });
      }
      if (req.method === "GET" && path === "/api/reports") {
        return json({ ok: true, root: "D:\\fake", library: "D:\\fake\\报告库", scannedAt: "2026-12-26T12:00:00", stats: { total: state.reports.length }, reports: state.reports, errors: [] });
      }
      if (req.method === "GET" && path === "/api/reports/detail") {
        const id = url.searchParams.get("id") || "";
        const detail = state.details[id];
        if (!detail) return json({ ok: false, error: "报告不存在或参数无效" }, 404);
        return json({ ok: true, ...detail });
      }
      if (req.method === "POST" && path === "/api/reports/meta") {
        const body = await req.json().catch(() => ({}));
        state.calls.meta.push(body);
        const detail = state.details[body.id];
        if (!detail) return json({ ok: false, error: "报告不存在" }, 404);
        detail.note = String(body.note || "");
        detail.flag = ["reviewed", "ignore"].includes(body.flag) ? body.flag : "";
        const index = state.reports.findIndex((r) => r.id === body.id);
        if (index >= 0) {
          state.reports[index] = { ...state.reports[index], note: detail.note, flag: detail.flag };
        }
        return json({ ok: true, meta: { ...(detail.note ? { note: detail.note } : {}), ...(detail.flag ? { flag: detail.flag } : {}), updatedAt: "2026-12-26T12:30:00" } });
      }
      if (req.method === "POST" && path === "/api/detect/start") {
        const body = await req.json().catch(() => ({}));
        state.calls.start.push(body);
        const id = "run-test-1";
        state.run = {
          id,
          status: "running",
          target: { baseUrl: body.baseUrl, model: body.model, protocol: body.protocol, mode: body.mode, claimedModel: body.claimedModel },
          jobs: (body.projects || []).map((project) => ({ project, status: "pending", summary: "", durationMs: null, reportFile: null })),
          startedAt: "2026-12-26T12:00:00",
          finishedAt: null,
        };
        return json({ ok: true, state: state.run, sessions: [] });
      }
      if (req.method === "GET" && path === "/api/detect/status") {
        return json({ ok: true, state: state.run || { id: null, status: "idle", target: {}, jobs: [] }, sessions: state.run ? [state.run] : [] });
      }
      if (req.method === "POST" && path === "/api/detect/cancel") {
        const body = await req.json().catch(() => ({}));
        state.calls.cancel.push(body);
        if (!state.run || state.run.status !== "running") return json({ ok: false, error: "该检测不在运行" });
        state.run.status = "cancelled";
        state.run.jobs = state.run.jobs.map((job) => ({ ...job, status: job.status === "pending" ? "cancelled" : job.status }));
        return json({ ok: true });
      }
      return json({ ok: false, error: "not found" }, 404);
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    state,
    close: () => server.stop(true),
  };
}

export function startFakeGateway() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: [
            { id: "a6api/grok-4.6", display_name: "Grok 4.6", owned_by: "a6api", reasoning: true, context_length: 500000, magpie_label: "Grok 4.6 · A6API" },
            { id: "auto/deepseek-v4.1-flash-1214", display_name: "DeepSeek V4.1 Flash 1214", owned_by: "a6api", reasoning: true, context_length: 1048576, magpie_label: "DeepSeek V4.1 Flash 1214 · routing group" },
            { id: "capy/claude-sonnet-4-5", display_name: "Claude Sonnet 4.5", owned_by: "capy", context_length: 200000 },
          ],
        });
      }
      if (url.pathname === "/v1/magpie/accounts") {
        return Response.json({
          object: "list",
          data: [
            {
              provider: "a6api",
              providerName: "A6API",
              id: "acct-a6",
              pin: "a6api/acct-a6",
              kind: "key",
              label: "sk-u…zTi0",
              on: true,
              models: [
                { id: "a6api/grok-4.6", display_name: "Grok 4.6", magpie_label: "Grok 4.6 · A6API", reasoning: true, context_length: 500000 },
              ],
            },
            {
              provider: "capy",
              providerName: "Capy Desktop 助手",
              id: "acct-capy",
              pin: "capy/acct-capy",
              kind: "account",
              label: "user@example.com",
              on: true,
              models: [
                { id: "capy/claude-sonnet-4-5", display_name: "Claude Sonnet 4.5", context_length: 200000 },
              ],
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    close: () => server.stop(true),
  };
}
