import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../ui/report-view.js", import.meta.url), "utf8");
const view = new Function(source + "\nreturn globalThis.DSReportView;")();

function plain(html) {
  return String(html)
    .replace(/<(br|\/p|\/div|\/section|\/h\d|\/summary|\/li)>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

describe("report view (workbench modal)", () => {
  test("renders a JSON report as a readable conclusion card with metrics and checks", () => {
    const detail = {
      id: "r1",
      format: "json",
      project: "relaycheck",
      verdict: "bad",
      score: 30,
      summary: "原始摘要不应优先于 assessment",
      assessment: {
        level: "bad",
        label: "有问题",
        headline: "协议不保真：停止序列被忽略",
        findings: [
          { severity: "bad", title: "停止序列", detail: "输出越过了停止序列" },
          { severity: "warn", title: "统计指纹", detail: "没有参考指纹" },
          { severity: "info", title: "附加提示", detail: "仅作参考" },
          { severity: "warn", title: "第四项" },
          { severity: "warn", title: "第五项" },
          { severity: "warn", title: "第六项" },
          { severity: "warn", title: "第七项" },
        ],
        checks: { total: 13, bad: 2, warn: 2, ok: 9 },
        notes: ["统计指纹未校准"],
        basis: "verdict=inconsistent · 4 个组",
      },
      raw: JSON.stringify({
        durationMs: 1200,
        tps: 45,
        promptTokens: 120,
        completionTokens: 300,
        results: [
          { name: "basic", label: "基础请求", status: "pass", detail: "响应正常", durationMs: 600 },
          { name: "stop", label: "停止序列", status: "fail", detail: "输出越过停止序列" },
        ],
        groups: [{ name: "protocol", results: [{ label: "头字段", status: "warn", passed: false, detail: "缺少字段" }] }],
      }),
    };
    const html = view.renderReportBody(detail);
    expect(html).toContain('class="assess a-bad"');
    expect(html).toContain("有问题");
    expect(html).toContain("协议不保真：停止序列被忽略");
    expect(html).toContain("判定依据：verdict=inconsistent · 4 个组");
    expect(html).toContain("需要注意的问题");
    expect(html).toContain('class="assess-finding s-bad"');
    expect(html).toContain("输出越过了停止序列");
    expect(html).toContain("还有 1 项，展开查看");
    expect(html).toContain("检查项");
    expect(html).toContain("2 项严重");
    expect(html).toContain("9 项通过");
    expect(html).toContain("统计指纹未校准");
    expect(html).toContain("关键指标");
    // Two durationMs samples (1200 ms and 600 ms) are shown as their median.
    expect(html).toContain("总耗时");
    expect(html).toContain("900 ms");
    expect(html).toContain("45 t/s");
    expect(html).toContain("输入 TOKEN");
    expect(html).toContain("逐项结果");
    expect(html).toContain("通过");
    expect(html).toContain("未通过");
    expect(html).toContain("检测结果");
    expect(html).toContain("基础请求");
    expect(html).toContain("协议");
    // Technical raw field names are not dumped into the readable body.
    expect(html).not.toContain("durationMs");
    expect(plain(html)).not.toContain("原始摘要不应优先于 assessment");
  });

  test("shows assessment checks facts when there is no total/bad/warn/ok shape", () => {
    const detail = {
      format: "json",
      assessment: {
        level: "warn",
        label: "存疑",
        headline: "指纹已采，2 项可疑",
        checks: { "tokenizer 基线": 31, 分词差值: 4, tokenizer: "正常（基线 31）" },
        findings: [],
      },
      raw: JSON.stringify({ cost: { requests: 30 } }),
    };
    const html = view.renderReportBody(detail);
    expect(html).toContain("assess-facts");
    expect(html).toContain("tokenizer 基线");
    expect(html).toContain("正常（基线 31）");
    expect(html).toContain("请求数");
    expect(html).toContain("30");
  });

  test("renders Markdown reports with headings, tables, lists and quotes", () => {
    const detail = {
      format: "md",
      verdict: "warn",
      assessment: { level: "warn", label: "存疑", headline: "链路审计结论", findings: [] },
      raw: [
        "# 链路审计报告",
        "",
        "> 仅供演示",
        "",
        "| 项目 | 结果 |",
        "|------|------|",
        "| 身份 | ✓ 通过 |",
        "",
        "- 第一项",
        "- **重点**",
      ].join("\n"),
    };
    const html = view.renderReportBody(detail);
    expect(html).toContain('class="md"');
    expect(html).toContain("<h1>链路审计报告</h1>");
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<table>");
    expect(html).toContain("<th>项目</th>");
    expect(html).toContain("<li>第一项</li>");
    expect(html).toContain("<li><strong>重点</strong></li>");
    expect(html).toContain('class="yes"');
    expect(html).not.toContain("| 项目 | 结果 |");
  });

  test("falls back to verdict and score when the station gives no assessment", () => {
    const html = view.renderReportBody({
      format: "json",
      verdict: "warn",
      score: 88,
      scoreMax: 100,
      summary: "接口有差异",
      raw: '{"score":88}',
    });
    expect(html).toContain('class="assess a-warn"');
    expect(html).toContain("存疑");
    expect(html).toContain("接口有差异");
    expect(html).toContain("评分");
    expect(html).toContain("88");
    expect(html).toContain("这份报告没有更多可提炼的结论");
  });

  test("escapes HTML and never turns untrusted text into markup", () => {
    const detail = {
      format: "md",
      assessment: {
        level: "bad",
        label: "有问题",
        headline: '<img src=x onerror="alert(1)">',
        findings: [{ severity: "bad", title: "<script>alert(1)</script>", detail: "[click](javascript:alert(1))" }],
        notes: ["<b>note</b>"],
      },
      raw: '# <script>alert("x")</script>\n\n<img src=x onerror=alert(1)>\n\n[bad](javascript:alert(1))',
    };
    const html = view.renderReportBody(detail);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img");
    expect(html).toContain("&lt;b&gt;note&lt;/b&gt;");
  });

  test("plain text stays plain and JSONL shows a hint instead of raw symbols", () => {
    const plainHtml = view.renderReportBody({ format: "txt", raw: "<b>hello</b> & bye" });
    expect(plainHtml).toContain('<pre class="rm-plain">&lt;b&gt;hello&lt;/b&gt; &amp; bye</pre>');
    const jsonl = view.renderReportBody({ format: "jsonl", raw: '{"a":1}\n{"a":2}' });
    expect(jsonl).toContain("多行记录文件（JSONL）");
    expect(jsonl).not.toContain('{"a":1}');
    const empty = view.renderReportBody({ format: "json", raw: "" });
    expect(empty).toContain("（没有正文）");
  });

  test("list helpers prefer the station assessment over the raw verdict", () => {
    expect(view.levelOf({ verdict: "unknown", assessment: { level: "warn", label: "存疑", headline: "2 项可疑" } })).toBe("warn");
    expect(view.verdictGroup({ verdict: "unknown", assessment: { level: "warn" } })).toBe("warn");
    expect(view.labelOf({ verdict: "unknown", assessment: { level: "warn", label: "存疑" } })).toBe("存疑");
    expect(view.headlineOf({ verdict: "unknown", assessment: { level: "warn", headline: "2 项可疑" }, summary: "旧摘要" })).toBe("2 项可疑");
    expect(view.levelOf({ verdict: "pass" })).toBe("ok");
    expect(view.labelOf({ verdict: "pass" })).toBe("未见异常");
    expect(view.verdictGroup({ verdict: "pass" })).toBe("pass");
    expect(view.levelOf({ verdict: "unknown" })).toBe("unknown");
    expect(view.labelOf({ verdict: "unknown" })).toBe("无法判定");
    expect(view.levelOf({ verdict: "bad", assessment: { level: "na" } })).toBe("na");
    expect(view.verdictGroup({ verdict: "bad", assessment: { level: "na" } })).toBe("unknown");
  });
});
