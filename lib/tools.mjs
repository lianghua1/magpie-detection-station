// OpenCode / Magpie tool hooks: exposes the Detection Station to every agent
// through Magpie's plugin tools MCP server. The workbench page and these tools
// share the same station client and settings store.
import { resolveConfig } from "./config.mjs";
import {
  StationError,
  cancelDetect,
  compactState,
  describeDetectState,
  markReportMeta,
  normalizeFlag,
  startDetect,
  stationDetail,
  stationHealth,
  stationProjects,
  stationReportsSummary,
  stationStatus,
  stationSupport,
} from "./station.mjs";

const NO_ARGS = { type: "object", properties: {} };

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.trunc(num), min), max);
}

export function buildTools(pluginOptions = {}) {
  const config = () => resolveConfig(pluginOptions);

  return {
    status: {
      description:
        "查看本地检测站报告中心是否在线、地址和当前/最近一轮检测会话的状态。不发起任何请求，不消耗模型额度。",
      args: NO_ARGS,
      async execute() {
        const cfg = config();
        let online = false;
        let health = null;
        let error = "";
        try {
          const h = await stationHealth(cfg);
          online = Boolean(h?.ok);
          health = {
            ok: Boolean(h?.ok),
            port: h?.port ?? null,
            loopbackOnly: h?.loopbackOnly ?? null,
            tokenRequired: h?.tokenRequired ?? null,
          };
        } catch (err) {
          error = err?.message || String(err);
        }
        let latest = null;
        if (online) {
          try {
            const res = await stationStatus(cfg);
            latest = compactState(res?.state);
          } catch {
            latest = null;
          }
        }
        return {
          ok: online,
          online,
          stationUrl: cfg.stationUrl,
          gatewayUrl: cfg.gatewayUrl,
          stationError: error || undefined,
          health,
          latestDetect: latest,
          text: online
            ? `检测站在线：${cfg.stationUrl}${latest?.id ? ` · 最近会话 ${latest.id}（${latest.status}）` : " · 暂无检测会话"}`
            : `检测站离线：${cfg.stationUrl}${error ? `（${error}）` : ""}`,
        };
      },
    },

    projects: {
      description:
        "列出检测站可发起的检测项目，以及某个型号在各项目参考库中的支持情况（exact 有该型号样本、generic 通用、family 仅同族、none 无）。可用来决定要跑哪些项目；不消耗模型额度。",
      args: {
        type: "object",
        properties: {
          model: {
            type: "string",
            description: "可选型号，例如 grok-4.6 或 provider/grok-4.6；填写后同时返回该型号的推荐项目",
          },
        },
      },
      async execute(args = {}) {
        const cfg = config();
        const data = await stationProjects(cfg);
        const projects = Array.isArray(data.projects) ? data.projects : [];
        let support = null;
        const model = String(args.model ?? "").trim();
        if (model) support = await stationSupport(cfg, model);
        const recommended = support
          ? (support.projects || []).filter((p) => p.default).map((p) => p.id)
          : [];
        return {
          ok: true,
          projects,
          ...(support ? { support: support.projects || [], normalizedModel: support.normalized || "" } : {}),
          recommended,
          text: `检测站可用项目 ${projects.length} 个${model ? ` · ${model} 推荐 ${recommended.length} 个：${recommended.join("、") || "无"}` : ""}`,
        };
      },
    },

    detect_start: {
      description:
        "对某个模型发起一轮检测站检测（异步执行，立即返回 runId）。默认 source=magpie：经本机 Magpie 网关的 /v1 发起，使用 Magpie 已配置的账号和路由，不需要也不接受 Magpie 的 Key，但会消耗对应账号额度。也可以 source=external 传外部 Base URL 和 API Key。省略 projects 时使用检测站按型号推荐的项目；之后用 detect_status 查进度，用 report 看报告。",
      args: {
        type: "object",
        properties: {
          model: {
            type: "string",
            description: "要检测的模型 ID。Magpie 模式填 provider/model（如 provider/grok-4.6）或路由组 auto/...；外部模式填接口上的模型 ID",
          },
          source: {
            type: "string",
            enum: ["magpie", "external"],
            description: "检测通道：magpie（默认，经本机 Magpie 网关）或 external（外部接口，需要 baseUrl 和 apiKey）",
          },
          baseUrl: {
            type: "string",
            description: "仅 source=external：OpenAI/Anthropic 兼容接口的 Base URL（http/https）",
          },
          apiKey: {
            type: "string",
            description: "仅 source=external：接口 API Key，仅转发给本机检测站，不保存、不回显",
          },
          claimedModel: {
            type: "string",
            description: "声明/声称的型号，用于和检测结果比对；省略时 Magpie 模式取 model 最后一段，外部模式取 model",
          },
          protocol: {
            type: "string",
            enum: ["auto", "openai", "anthropic"],
            description: "请求协议，默认 auto",
          },
          mode: {
            type: "string",
            enum: ["quick", "standard", "full"],
            description: "检测强度，默认 quick（更省额度）；standard/full 会发更多探测请求，消耗更多额度",
          },
          projects: {
            type: "array",
            items: { type: "string" },
            description: "检测项目 id 列表（如 dubias、veridrop、relaycheck）；省略则由检测站按型号推荐",
          },
        },
        required: ["model"],
      },
      async execute(args = {}) {
        const cfg = config();
        const res = await startDetect(cfg, args || {});
        const state = res?.state || null;
        return {
          ok: true,
          runId: state?.id || null,
          source: args?.source === "external" ? "external" : "magpie",
          state: compactState(state),
          note: "检测在检测站后台异步运行，通常需要几十秒到十几分钟；请轮询 detect_status。",
          text: state ? describeDetectState(state) : "已发起检测，但没有返回会话状态",
        };
      },
    },

    detect_status: {
      description:
        "查询一轮检测的实时状态和逐项进度（pending/running/ok/failed/cancelled），以及产出报告路径。不传 id 时返回当前/最近一轮会话。",
      args: {
        type: "object",
        properties: {
          id: { type: "string", description: "detect_start 返回的 runId；省略则查看最近一轮" },
        },
      },
      async execute(args = {}) {
        const cfg = config();
        const res = await stationStatus(cfg, String(args.id ?? "").trim());
        const state = res?.state || null;
        return {
          ok: true,
          runId: state?.id || null,
          state: compactState(state),
          text: describeDetectState(state),
        };
      },
    },

    detect_cancel: {
      description: "停止一轮正在运行的检测。已产出的报告会保留，被中断的项目标记为 cancelled。",
      args: {
        type: "object",
        properties: {
          id: { type: "string", description: "要停止的 runId；省略则停止最近一轮" },
        },
      },
      async execute(args = {}) {
        const cfg = config();
        const id = String(args.id ?? "").trim();
        const res = await cancelDetect(cfg, id);
        if (res?.ok === false) throw new StationError(res.error || "停止检测失败");
        return {
          ok: true,
          runId: id || "latest",
          text: `已请求停止检测${id ? ` ${id}` : "（最近一轮）"}，稍后用 detect_status 确认状态。`,
        };
      },
    },

    reports: {
      description:
        "查询检测站报告库（默认只返回未标为误报的有效报告），可按项目、判定、关键词过滤。返回轻量摘要列表；需要正文时把 id 传给 report。",
      args: {
        type: "object",
        properties: {
          flag: {
            type: "string",
            enum: ["active", "all", "reviewed", "ignore"],
            description: "复核标记筛选，默认 active（排除误报）",
          },
          project: { type: "string", description: "只返回某个检测项目的报告" },
          verdict: {
            type: "string",
            enum: ["pass", "warn", "bad", "unknown"],
            description: "按结论筛选：pass 未见异常 / warn 存疑 / bad 有问题 / unknown 无法判定或不适用",
          },
          query: { type: "string", description: "关键词，匹配标题、摘要、型号、目标或项目" },
          limit: { type: "number", description: "最多返回多少份摘要，默认 20，最大 100" },
        },
      },
      async execute(args = {}) {
        const cfg = config();
        const summary = await stationReportsSummary(cfg, {
          flag: args.flag,
          project: args.project,
          verdict: args.verdict,
          query: args.query,
          limit: clampInt(args.limit, 20, 1, 100),
        });
        return {
          ...summary,
          text: `报告库共 ${summary.counts.total} 份：有效 ${summary.counts.active}（已复核 ${summary.counts.reviewed}，误报 ${summary.counts.ignore}）· 本次筛选 ${summary.total} 份，返回 ${summary.reports.length} 份`,
        };
      },
    },

    report: {
      description:
        "读取一份检测报告的正文与元数据。报告较长时只返回前 maxChars 个字符并标明 truncated；完整正文可在检测站报告中心打开。",
      args: {
        type: "object",
        properties: {
          id: { type: "string", description: "报告 id，来自 reports 或 detect_status 的产出报告" },
          maxChars: { type: "number", description: "正文最多返回多少个字符，默认 8000，最大 40000" },
        },
        required: ["id"],
      },
      async execute(args = {}) {
        const cfg = config();
        const id = String(args.id ?? "").trim();
        if (!id) throw new StationError("缺少报告 id");
        const detail = await stationDetail(cfg, id);
        const limit = clampInt(args.maxChars, 8000, 500, 40000);
        const raw = String(detail.raw ?? "");
        const truncated = raw.length > limit;
        const report = {
          id: detail.id || id,
          file: detail.file || "",
          filename: detail.filename || "",
          title: detail.title || "",
          project: detail.project || "",
          category: detail.category || "",
          format: detail.format || "",
          model: detail.model || "",
          endpoint: detail.endpoint || "",
          verdict: detail.verdict || "unknown",
          verdictRaw: detail.verdictRaw ?? null,
          score: detail.score ?? null,
          scoreMax: detail.scoreMax ?? null,
          flag: normalizeFlag(detail.flag),
          note: detail.note || "",
          summary: detail.summary || "",
          mtime: detail.mtime || "",
          runId: detail.runId || "",
          sample: Boolean(detail.sample),
          assessment: detail.assessment || null,
          raw: truncated ? raw.slice(0, limit) : raw,
          rawLength: raw.length,
          truncated,
        };
        return {
          ok: true,
          report,
          text: `${report.title || report.filename || id} · ${report.project || "未知项目"} · ${report.verdict}${report.score != null ? ` · ${report.score}${report.scoreMax && report.scoreMax !== 100 ? "/" + report.scoreMax : ""} 分` : ""}`,
        };
      },
    },

    flag: {
      description:
        "给报告库中的一份报告设置复核标记（reviewed 已复核 / ignore 误报 / 空字符串清除），可同时写备注。标记会立即影响报告列表统计的“有效报告”口径；不会修改报告原文。",
      args: {
        type: "object",
        properties: {
          id: { type: "string", description: "报告 id" },
          flag: {
            type: "string",
            enum: ["", "reviewed", "ignore"],
            description: "reviewed=已复核；ignore=误报；空字符串=清除标记",
          },
          note: {
            type: "string",
            description: "可选备注；省略时保留这份报告已有的备注",
          },
        },
        required: ["id", "flag"],
      },
      async execute(args = {}) {
        const cfg = config();
        const res = await markReportMeta(cfg, {
          id: args.id,
          flag: args.flag,
          ...(args.note !== undefined ? { note: args.note } : {}),
        });
        if (res?.ok === false) throw new StationError(res.error || "保存标记失败");
        const meta = res?.meta || {};
        return {
          ok: true,
          id: String(args.id ?? ""),
          meta: { flag: normalizeFlag(meta.flag), note: meta.note || "", updatedAt: meta.updatedAt || "" },
          text: `已更新报告标记：${normalizeFlag(meta.flag) || "无标记"}${meta.note ? " · 备注已保存" : ""}`,
        };
      },
    },
  };
}
