// Readable report view for the workbench modal.
// Mirrors the Detection Station report center's "rich" view: a plain-language
// conclusion card, key metrics, per-check results and formatted Markdown. The
// raw file stays available in the collapsible original-report box.
(function () {
  const ASSESS_META = {
    bad: { text: "有问题", mark: "✗" },
    warn: { text: "存疑", mark: "!" },
    ok: { text: "未见异常", mark: "✓" },
    unknown: { text: "无法判定", mark: "?" },
    na: { text: "不适用", mark: "—" },
  };
  const VERDICT_LEVEL = { pass: "ok", ok: "ok", warn: "warn", bad: "bad", unknown: "unknown", na: "na" };
  const VERDICT_TEXT = { pass: "通过", warn: "存疑", bad: "有问题", unknown: "未判定", na: "不适用", ok: "未见异常" };
  const RISK_TEXT = { bad: "高", warn: "中", ok: "低", unknown: "无法评估", na: "不适用" };
  const RISK_COLOR = { bad: "var(--bad)", warn: "var(--warn)", ok: "var(--ok)" };
  const SEVERITY_TEXT = { bad: "严重", warn: "警告", info: "提示" };
  const STATUS_MARK = { ok: "✓", bad: "✗", warn: "!", info: "·", "": "·" };
  const STATUS_LABEL = { ok: "通过", bad: "未通过", warn: "存疑", info: "提示", "": "—" };
  const STATUS_SETS = {
    ok: new Set([
      "pass", "passed", "ok", "okay", "success", "succeeded", "green", "true", "yes", "good",
      "consistent", "trusted", "intact", "match", "matched", "clean", "honest", "normal", "healthy", "identical",
    ]),
    bad: new Set([
      "fail", "failed", "failure", "error", "red", "false", "no", "bad", "broken", "inconsistent",
      "mismatch", "mismatched", "fake", "spoofed", "tampered", "blocked", "invalid", "critical", "high", "rejected",
    ]),
    warn: new Set([
      "warn", "warning", "yellow", "amber", "uncertain", "partial", "marginal", "degraded", "inconclusive",
      "suspicious", "risky", "medium", "moderate", "uncalibrated",
    ]),
    info: new Set([
      "info", "skip", "skipped", "note", "neutral", "n/a", "na", "unknown", "pending",
      "running", "done", "completed", "queued", "not_applicable",
    ]),
  };

  function esc(text) {
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function pickText(v) {
    if (v == null) return "";
    if (typeof v === "string") return v.trim();
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    if (Array.isArray(v)) return v.map(pickText).filter(Boolean).join("、");
    if (typeof v === "object") {
      for (const k of ["zh", "zh-CN", "cn", "zh_cn", "en", "text", "message", "value", "name", "label"]) {
        if (typeof v[k] === "string" && v[k].trim()) return v[k].trim();
      }
    }
    return "";
  }

  function fmtNum(n) {
    if (typeof n !== "number" || !Number.isFinite(n)) return String(n);
    if (Number.isInteger(n)) return n.toLocaleString("en-US");
    return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }

  function fmtMs(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
    if (ms >= 60000) return (ms / 60000).toFixed(2) + " min";
    if (ms >= 1000) return (ms / 1000).toFixed(2) + " s";
    return Math.round(ms) + " ms";
  }

  function medianOf(arr) {
    const a = arr.filter((x) => typeof x === "number" && Number.isFinite(x)).slice().sort((x, y) => x - y);
    if (!a.length) return null;
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }

  // ---------------------------------------------------------------- markdown

  function mdSplitRow(line) {
    return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((s) => s.trim());
  }

  function mdInline(text) {
    const codes = [];
    let s = esc(text);
    s = s.replace(/`([^`]+)`/g, (m, c) => {
      codes.push(c);
      return "\u0000" + (codes.length - 1) + "\u0000";
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    s = s.replace(/\[([^\]]*)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    s = s.replace(/✓/g, '<span class="yes">✓</span>').replace(/✗/g, '<span class="no">✗</span>');
    s = s.replace(/\u0000(\d+)\u0000/g, (m, n) => "<code>" + codes[+n] + "</code>");
    return s;
  }

  function mdToHtml(src) {
    const lines = String(src).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    const isRow = (s) => /^\s*\|.*\|\s*$/.test(s);
    const isSep = (s) => /^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/.test(s);
    const isList = (s) => /^\s*([-*+]|\d+[.)])\s+/.test(s);
    let i = 0;
    let fence = null;

    while (i < lines.length) {
      const line = lines[i];

      if (/^\s*```/.test(line)) {
        if (fence === null) { fence = []; i++; continue; }
        out.push("<pre><code>" + esc(fence.join("\n")) + "</code></pre>");
        fence = null; i++; continue;
      }
      if (fence !== null) { fence.push(line); i++; continue; }

      if (isRow(line) && i + 1 < lines.length && isSep(lines[i + 1])) {
        const head = mdSplitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && isRow(lines[i])) { rows.push(mdSplitRow(lines[i])); i++; }
        out.push(
          '<div class="tbl-wrap"><table><thead><tr>' +
          head.map((h) => "<th>" + mdInline(h) + "</th>").join("") +
          "</tr></thead><tbody>" +
          rows.map((r) => "<tr>" + r.map((c) => "<td>" + mdInline(c) + "</td>").join("") + "</tr>").join("") +
          "</tbody></table></div>",
        );
        continue;
      }

      const h = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (h) {
        const lv = Math.min(h[1].length, 4);
        out.push("<h" + lv + ">" + mdInline(h[2]) + "</h" + lv + ">");
        i++; continue;
      }

      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push("<hr>"); i++; continue; }

      if (/^\s*>/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          buf.push(lines[i].replace(/^\s*>\s?/, "")); i++;
        }
        out.push("<blockquote>" + mdToHtml(buf.join("\n")) + "</blockquote>");
        continue;
      }

      if (isList(line)) {
        const ordered = /^\s*\d+[.)]\s+/.test(line);
        const items = [];
        while (i < lines.length && isList(lines[i])) {
          items.push(lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, "")); i++;
        }
        const tag = ordered ? "ol" : "ul";
        out.push("<" + tag + ">" + items.map((t) => "<li>" + mdInline(t) + "</li>").join("") + "</" + tag + ">");
        continue;
      }

      if (!line.trim()) { i++; continue; }

      const buf = [];
      while (
        i < lines.length && lines[i].trim() && !/^\s*```/.test(lines[i]) &&
        !/^#{1,6}\s/.test(lines[i]) && !isRow(lines[i]) && !/^\s*>/.test(lines[i]) && !isList(lines[i])
      ) {
        buf.push(lines[i]); i++;
      }
      if (buf.length) out.push("<p>" + mdInline(buf.join("\n")).replace(/\n/g, "<br>") + "</p>");
      else i++;
    }
    if (fence !== null && fence.length) out.push("<pre><code>" + esc(fence.join("\n")) + "</code></pre>");
    return out.join("\n");
  }

  // ---------------------------------------------------------------- assessment

  function scoreOf(report) {
    if (!report || typeof report !== "object") return null;
    let value = null;
    let max = 100;
    if (typeof report.score === "number" && Number.isFinite(report.score)) {
      value = report.score;
      if (typeof report.scoreMax === "number" && Number.isFinite(report.scoreMax) && report.scoreMax > 0) max = report.scoreMax;
    } else if (report.assessment && typeof report.assessment.score === "number" && Number.isFinite(report.assessment.score)) {
      value = report.assessment.score;
      if (typeof report.assessment.scoreMax === "number" && Number.isFinite(report.assessment.scoreMax) && report.assessment.scoreMax > 0) max = report.assessment.scoreMax;
    }
    return value == null ? null : { raw: value, max };
  }

  function levelOf(report) {
    const level = String(report && report.assessment && report.assessment.level || "").toLowerCase();
    if (ASSESS_META[level]) return level;
    const fallback = VERDICT_LEVEL[String(report && report.verdict || "").toLowerCase()] || "";
    return fallback || "";
  }

  function verdictGroup(report) {
    const level = levelOf(report);
    return level === "ok" ? "pass" : level === "bad" ? "bad" : level === "warn" ? "warn" : "unknown";
  }

  function assessmentOf(d) {
    if (!d) return null;
    if (d.assessment && typeof d.assessment === "object" && d.assessment.level) {
      return d.assessment;
    }
    const verdict = String(d.verdict || "").toLowerCase();
    const mapped = VERDICT_LEVEL[verdict] || "";
    const score = scoreOf(d);
    if (!mapped && score == null) return null;
    const level = mapped || "unknown";
    const meta = ASSESS_META[level] || ASSESS_META.unknown;
    return {
      level,
      label: meta.text,
      headline: d.summary || (score != null ? `评分 ${fmtNum(score.raw)}` : ""),
      ...(score != null ? { score: score.raw, scoreMax: score.max } : {}),
      findings: [],
    };
  }

  function labelOf(report) {
    const a = assessmentOf(report);
    if (a && a.label) return a.label;
    const level = levelOf(report);
    if (level && ASSESS_META[level]) return ASSESS_META[level].text;
    return VERDICT_TEXT[String(report && report.verdict || "").toLowerCase()] || "未判定";
  }

  function headlineOf(report) {
    const a = assessmentOf(report);
    if (a && a.headline) return a.headline;
    return report && (report.summary || report.verdictRaw) || "";
  }

  function sectionHtml(title, countText, bodyHtml) {
    return (
      '<section class="repsec"><h3>' + esc(title) +
      (countText ? '<span class="n">' + esc(countText) + "</span>" : "") +
      "</h3>" + bodyHtml + "</section>"
    );
  }

  function assessHtml(d) {
    const a = assessmentOf(d);
    if (!a) return "";
    const level = ASSESS_META[a.level] ? a.level : "unknown";
    const meta = ASSESS_META[level];
    const metrics = [];
    const riskColor = RISK_COLOR[level] || "var(--fg)";
    metrics.push(
      '<span class="assess-metric">综合风险 <b style="color:' + riskColor + '">' +
      (RISK_TEXT[level] || "无法评估") + "</b></span>",
    );
    if (a.probability && typeof a.probability.value === "number") {
      const pct = a.probability.value * 100;
      metrics.push(
        '<span class="assess-metric">' + esc(a.probability.label || "概率") +
        " <b>" + (pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)) + "%</b>" +
        (a.probability.hint ? '<span class="hint">' + esc(a.probability.hint) + "</span>" : "") +
        "</span>",
      );
    }
    if (a.riskLevel) {
      metrics.push('<span class="assess-metric">报告风险等级 <b>' + esc(a.riskLevel) + "</b></span>");
    }
    if (typeof a.score === "number" && Number.isFinite(a.score)) {
      metrics.push(
        '<span class="assess-metric">评分 <b>' + fmtNum(a.score) + "</b>" +
        (typeof a.scoreMax === "number" ? '<span class="u">/ ' + fmtNum(a.scoreMax) + "</span>" : "") +
        "</span>",
      );
    }
    if (a.checks && typeof a.checks === "object" && typeof a.checks.total === "number") {
      const bits = [];
      if (a.checks.bad) bits.push('<span style="color:var(--bad)">' + a.checks.bad + " 项严重</span>");
      if (a.checks.warn) bits.push('<span style="color:var(--warn)">' + a.checks.warn + " 项警告</span>");
      if (a.checks.ok) bits.push(a.checks.ok + " 项通过");
      metrics.push(
        '<span class="assess-metric">检查项 <b>' + a.checks.total + "</b>" +
        (bits.length ? '<span class="u">' + bits.join(" / ") + "</span>" : "") +
        "</span>",
      );
    }

    const facts = [];
    if (a.checks && typeof a.checks === "object" && typeof a.checks.total !== "number") {
      for (const [key, value] of Object.entries(a.checks)) {
        if (value == null || typeof value === "object") continue;
        facts.push(
          '<div class="assess-fact"><span class="k">' + esc(key) + '</span><span class="v">' +
          esc(pickText(value) || value) + "</span></div>",
        );
      }
    }

    const findings = Array.isArray(a.findings) ? a.findings.filter((f) => f && typeof f === "object") : [];
    const findingHtml = (f) => {
      const sev = SEVERITY_TEXT[f.severity] ? f.severity : "info";
      const detail = f.detail && f.detail !== f.title ? '<div class="det">' + mdInline(f.detail) + "</div>" : "";
      return (
        '<div class="assess-finding s-' + sev + '">' +
          '<span class="mk">' + SEVERITY_TEXT[sev] + "</span>" +
          '<div class="txt">' + mdInline(f.title || SEVERITY_TEXT[sev]) + detail +
          (f.evidence ? '<div class="evd">' + esc(f.evidence) + "</div>" : "") +
          "</div></div>"
      );
    };
    let findingsBlock = "";
    if (findings.length) {
      const shown = findings.slice(0, 6);
      const rest = findings.slice(6);
      findingsBlock =
        '<div class="assess-findings"><div class="assess-findings-head">需要注意的问题<span class="n">' +
        findings.length + " 项</span></div>" +
        shown.map(findingHtml).join("") +
        (rest.length
          ? '<details class="assess-more"><summary>还有 ' + rest.length + " 项，展开查看</summary>" +
            rest.map(findingHtml).join("") + "</details>"
          : "") +
        "</div>";
    }
    const notes = (Array.isArray(a.notes) ? a.notes : []).map(pickText).filter(Boolean);
    const notesBlock = notes.length
      ? '<div class="assess-notes">' + notes.map((n) => "<div>· " + esc(n) + "</div>").join("") + "</div>"
      : "";

    return (
      '<div class="assess a-' + level + '">' +
        '<div class="assess-top">' +
          '<span class="assess-badge">' + meta.mark + " " + esc(a.label || meta.text) + "</span>" +
          '<div class="assess-verdict">' +
            (a.headline ? '<div class="assess-headline">' + esc(a.headline) + "</div>" : "") +
            (a.basis ? '<div class="assess-basis">判定依据：' + esc(a.basis) + "</div>" : "") +
          "</div>" +
        "</div>" +
        (metrics.length ? '<div class="assess-metrics">' + metrics.join("") + "</div>" : "") +
        (facts.length ? '<div class="assess-facts">' + facts.join("") + "</div>" : "") +
        findingsBlock +
        notesBlock +
      "</div>"
    );
  }

  // ---------------------------------------------------------------- checks

  const CHECK_STATUS_KEYS = ["status", "level", "result", "state", "verdict", "outcome", "severity", "passed", "ok"];
  const CHECK_TITLE_KEYS = ["label", "title", "display_name", "name", "probeId", "probe_id", "id", "detector", "check", "step", "key"];
  const CHECK_DETAIL_KEYS = ["detail", "description", "message", "summary", "note", "reason", "error", "explain"];
  const GROUP_LABELS = {
    quality: "能力质量",
    security: "安全",
    integrity: "完整性",
    identity: "身份",
    submodel: "分流 / 子模型",
    protocol: "协议",
    basic: "基础",
    results: "检测结果",
    metadata: "元数据",
    tokenizer: "分词器",
    determinism: "确定性",
    billing: "计费",
    transport: "传输",
    performance: "性能",
  };

  function groupLabel(name) {
    const text = String(name || "").trim();
    if (!text) return "";
    return GROUP_LABELS[text.toLowerCase()] || text;
  }

  function statusKey(v) {
    if (v === true) return "ok";
    if (v === false) return "bad";
    if (v == null) return "";
    const s = String(v).trim().toLowerCase();
    for (const k of ["ok", "bad", "warn", "info"]) {
      if (STATUS_SETS[k].has(s)) return k;
    }
    return "";
  }

  function isCheckItem(item) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const hasStatus = CHECK_STATUS_KEYS.some((k) => k in item);
    const hasTitle = CHECK_TITLE_KEYS.some((k) => pickText(item[k]));
    const hasDetail = CHECK_DETAIL_KEYS.some((k) => k in item);
    return (hasStatus && hasTitle) || (hasStatus && hasDetail) || (hasTitle && hasDetail);
  }

  function checkStatusOf(item) {
    if (typeof item.passed === "boolean") return item.passed ? "ok" : "bad";
    if (typeof item.ok === "boolean") return item.ok ? "ok" : "bad";
    const ps = statusKey(item.passed);
    if (ps) return ps;
    for (const k of ["status", "level", "result", "state", "verdict", "outcome", "severity"]) {
      const s = statusKey(item[k]);
      if (s) return s;
    }
    return "";
  }

  function checkTitleOf(item) {
    for (const k of CHECK_TITLE_KEYS) {
      const t = pickText(item[k]);
      if (t) return t;
    }
    return "";
  }

  function checkDetailOf(item) {
    for (const k of CHECK_DETAIL_KEYS) {
      const t = pickText(item[k]);
      if (t) return t;
    }
    return "";
  }

  function evidenceText(ev) {
    const keys = Object.keys(ev);
    if (!keys.length) return "";
    if (keys.length === 1 && keys[0] === "response") return ev.response;
    if (keys.length === 1 && keys[0] === "facts" && Array.isArray(ev.facts)) {
      return ev.facts.map(pickText).filter(Boolean).join("\n");
    }
    if (keys.length === 1 && ev[keys[0]] && typeof ev[keys[0]] === "object" && !Array.isArray(ev[keys[0]])) {
      return evidenceText(ev[keys[0]]);
    }
    const flat = keys.every((k) => ev[k] == null || typeof ev[k] !== "object");
    if (flat && keys.length <= 4) {
      return keys.map((k) => k + ": " + pickText(ev[k])).join("   ·   ");
    }
    try {
      return JSON.stringify(ev, null, 2);
    } catch {
      return "";
    }
  }

  function collectChecks(root) {
    const groups = [];
    let total = 0;

    function pushGroup(name, items) {
      const cleaned = [];
      for (const raw of items) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const detail = checkDetailOf(raw);
        let title = checkTitleOf(raw);
        let derived = false;
        if (!title && detail) {
          title = detail.length > 110 ? detail.slice(0, 110) + "…" : detail;
          derived = true;
        }
        if (!title) continue;
        const ev = {};
        for (const k of ["evidence", "details", "data", "meta", "metrics", "coverage", "facts"]) {
          if (raw[k] && typeof raw[k] === "object") ev[k] = raw[k];
        }
        if (derived && detail.length > 110) ev.message = detail;
        const resp = typeof raw.response === "string" ? raw.response.trim() : "";
        if (resp) ev.response = resp.length > 600 ? resp.slice(0, 600) + "\n…（完整回答见原始报告）" : resp;
        const idText = pickText(raw.id || raw.probeId || raw.check || raw.detector || raw.key || "");
        const metaBits = [];
        if (raw.ttftMs != null) metaBits.push(fmtMs(Number(raw.ttftMs)));
        if (raw.durationMs != null) metaBits.push(fmtMs(Number(raw.durationMs)));
        if (raw.tps != null) metaBits.push(fmtNum(Number(raw.tps)) + " t/s");
        cleaned.push({
          id: idText && idText !== title ? idText : "",
          title,
          status: checkStatusOf(raw),
          detail: detail && !derived && detail !== title ? detail : "",
          meta: metaBits.filter(Boolean).join(" · "),
          evidence: evidenceText(ev),
        });
        total++;
      }
      if (cleaned.length) groups.push({ name, items: cleaned });
    }

    function walk(node, label, depth) {
      if (!node || depth > 3 || total > 400) return;
      if (Array.isArray(node)) {
        if (!node.length) return;
        const objs = node.filter((x) => x && typeof x === "object" && !Array.isArray(x));
        if (objs.length < node.length * 0.6) return;

        const nested = objs.filter((x) => Array.isArray(x.results) || Array.isArray(x.items) || Array.isArray(x.checks));
        if (nested.length >= objs.length * 0.6) {
          for (const g of objs) {
            const gname = pickText(g.name || g.title || g.id || g.label || label);
            pushGroup(gname, g.results || g.items || g.checks || []);
          }
          return;
        }
        if (objs.filter(isCheckItem).length >= objs.length * 0.5) {
          const byGroup = new Map();
          for (const it of objs) {
            const g = pickText(it.group || it.category || it.section || "") || label || "";
            if (!byGroup.has(g)) byGroup.set(g, []);
            byGroup.get(g).push(it);
          }
          for (const [g, arr] of byGroup) pushGroup(g, arr);
        }
        return;
      }
      if (typeof node === "object") {
        for (const k of Object.keys(node)) {
          const v = node[k];
          if (v && typeof v === "object") walk(v, label || k, depth + 1);
        }
      }
    }

    walk(root, "", 0);
    return groups;
  }

  function checksHtml(groups) {
    return groups.map((g) => {
      const head = g.name
        ? '<div class="chk-grp"><span>' + esc(groupLabel(g.name)) + '</span><span class="st">' + g.items.length + " 项</span></div>"
        : "";
      const rows = g.items.map((it) => {
        const st = it.status || "";
        const cls = "chk" + (it.evidence ? " has-ev" : "");
        return (
          '<div class="' + cls + '" data-s="' + st + '">' +
            '<span class="mk">' + (STATUS_MARK[st] || "·") + "</span>" +
            '<div class="bd"><div class="ttl">' +
              '<span class="stt">' + esc(STATUS_LABEL[st] || "—") + "</span>" +
              "<span>" + mdInline(it.title) + "</span>" +
              (it.id ? '<span class="id">' + esc(it.id) + "</span>" : "") +
              (it.meta ? '<span class="meta">' + esc(it.meta) + "</span>" : "") +
            "</div>" +
            (it.detail ? '<div class="det">' + mdInline(it.detail) + "</div>" : "") +
            (it.evidence ? '<div class="ev">' + esc(it.evidence) + "</div>" : "") +
            "</div></div>"
        );
      }).join("");
      return head + rows;
    }).join("");
  }

  // ---------------------------------------------------------------- metrics

  const METRIC_DEFS = [
    { label: "首 TOKEN", keys: ["ttft", "ttftMs", "ttft_ms", "firstTokenMs", "first_token_ms"], fmt: fmtMs, hot: 2000 },
    { label: "总耗时", keys: ["total_latency_ms", "totalLatencyMs", "durationMs", "duration_ms", "latencyMs", "elapsedMs", "totalMs", "latency", "duration", "elapsed"], fmt: fmtMs, hot: 30000 },
    { label: "吞吐", keys: ["tps", "tokensPerSecond", "tokens_per_second", "throughput"], fmt: (v) => fmtNum(v) + " t/s" },
    { label: "输入 TOKEN", keys: ["totalInputTokens", "inputTokens", "input_tokens", "promptTokens", "prompt_tokens"], fmt: fmtNum },
    { label: "输出 TOKEN", keys: ["totalOutputTokens", "outputTokens", "output_tokens", "completionTokens", "completion_tokens"], fmt: fmtNum },
    { label: "请求数", keys: ["requests", "requestCount", "totalRequests"], fmt: fmtNum },
  ];

  function collectMetrics(root) {
    const hits = new Map();
    let budget = 4000;

    function visit(node, depth) {
      if (!node || depth > 3 || budget-- < 0) return;
      if (Array.isArray(node)) {
        for (const it of node.slice(0, 300)) {
          if (it && typeof it === "object") visit(it, depth + 1);
        }
        return;
      }
      if (typeof node !== "object") return;
      for (const k of Object.keys(node)) {
        const v = node[k];
        if (typeof v === "number" && Number.isFinite(v)) {
          const def = METRIC_DEFS.find((d) => d.keys.includes(k));
          if (!def) continue;
          if (!hits.has(def.label)) hits.set(def.label, { def, key: k, values: [] });
          const h = hits.get(def.label);
          if (h.key === k) h.values.push(v);
        } else if (v && typeof v === "object") {
          visit(v, depth + 1);
        }
      }
    }
    visit(root, 0);

    const out = [];
    for (const [, h] of hits) {
      const v = h.values.length > 1 ? medianOf(h.values) : h.values[0];
      if (v == null) continue;
      out.push({ label: h.def.label, value: v, fmt: h.def.fmt, hot: h.def.hot, agg: h.values.length > 1 });
    }
    const order = METRIC_DEFS.map((d) => d.label);
    out.sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
    return out;
  }

  function metricsHtml(list) {
    if (!list.length) return "";
    return list.map((m) => {
      const cls = m.hot && m.value >= m.hot ? " hot" : "";
      return (
        '<div class="metric' + cls + '"><div class="k">' + esc(m.label) +
        (m.agg ? '<span class="of">中位</span>' : "") + "</div>" +
        '<div class="v">' + esc(m.fmt(m.value)) + "</div></div>"
      );
    }).join("");
  }

  function spanMs(obj) {
    const pick2 = (keys) => {
      for (const k of keys) {
        if (typeof obj[k] === "string") {
          const t = Date.parse(obj[k]);
          if (!Number.isNaN(t)) return t;
        }
      }
      return null;
    };
    const a = pick2(["startedAt", "started_at", "startTime", "start_time", "generated_at"]);
    const b = pick2(["completedAt", "completed_at", "finishedAt", "finished_at", "endTime", "end_time"]);
    if (a != null && b != null && b > a) return b - a;
    return null;
  }

  function firstNum(obj, keys) {
    for (const k of keys) {
      if (typeof obj[k] === "number" && Number.isFinite(obj[k])) return obj[k];
    }
    return null;
  }

  // ---------------------------------------------------------------- body

  function renderJsonRich(obj) {
    const parts = [];
    const metrics = collectMetrics(obj);
    const span = spanMs(obj);
    if (span != null) {
      const setOr = (label, item) => {
        const i = metrics.findIndex((m) => m.label === label);
        if (i >= 0) metrics[i] = item;
        else metrics.push(item);
      };
      setOr("总耗时", { label: "总耗时", value: span, fmt: fmtMs, hot: 30000 });
      const totalOut = firstNum(obj, ["totalOutputTokens", "total_output_tokens"]);
      if (totalOut && span > 0) {
        setOr("吞吐", { label: "吞吐", value: totalOut / (span / 1000), fmt: (v) => fmtNum(v) + " t/s" });
      }
    }
    if (metrics.length) {
      parts.push(sectionHtml("关键指标", "", '<div class="metrics">' + metricsHtml(metrics) + "</div>"));
    }

    const groups = collectChecks(obj);
    const items = groups.flatMap((g) => g.items);
    const meaningful = items.some((it) => it.status && it.status !== "info");
    if (items.length && meaningful) {
      const bad = items.filter((i) => i.status === "bad").length;
      const warn = items.filter((i) => i.status === "warn").length;
      const summary = [bad ? bad + " 项未通过" : "", warn ? warn + " 项存疑" : ""].filter(Boolean).join(" · ");
      parts.push(
        sectionHtml(
          "逐项结果",
          items.length + " 项" + (summary ? " · " + summary : ""),
          '<div class="checks">' + checksHtml(groups) + "</div>",
        ),
      );
    }

    const note = pickText(obj.note || obj.notes || obj.limitation || obj.limitations || obj.caveat || "");
    if (note) parts.push(sectionHtml("备注", "", '<div class="note-box">' + esc(note) + "</div>"));

    const md = typeof obj.markdown === "string" && obj.markdown.length > 120 ? obj.markdown : "";
    if (md) parts.push(sectionHtml("完整报告", "", '<div class="md">' + mdToHtml(md) + "</div>"));

    if (!parts.length) {
      return '<div class="rep-note">这份报告没有更多可提炼的结论，完整内容可以在下方“查看原始报告（技术细节）”里展开。</div>';
    }
    return parts.join("");
  }

  function renderReportBody(detail) {
    const d = detail || {};
    const raw = String(d.raw == null ? "" : d.raw);
    const fmt = String(d.format || "").toLowerCase();
    const card = assessHtml(d);
    let body = "";

    if (!raw.trim()) {
      return card || '<div class="rep-note">（没有正文）</div>';
    }

    if (fmt === "json" || (!fmt && /^\s*\{/.test(raw))) {
      let obj = null;
      try {
        obj = JSON.parse(raw);
      } catch {
        obj = null;
      }
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        body = renderJsonRich(obj);
      }
    }

    if (!body) {
      const head = raw.slice(0, 3000);
      const isMd = fmt === "md" || fmt === "markdown" ||
        /^#{1,6}\s+\S/m.test(head) ||
        /\n\|[^\n]*\|[^\n]*\n\|[\s:|-]{4,}/.test(head);
      if (isMd && raw.trim()) {
        body = '<div class="md">' + mdToHtml(raw) + "</div>";
      } else if (fmt === "json" || fmt === "jsonl") {
        body = '<div class="rep-note">' +
          (fmt === "jsonl"
            ? "这是一个多行记录文件（JSONL），没有单次结论；完整明细可以在下方“查看原始报告（技术细节）”里展开。"
            : "这份报告没有可提炼的结论；完整内容可以在下方“查看原始报告（技术细节）”里展开。") +
          "</div>";
      } else if (raw.trim()) {
        body = '<pre class="rm-plain">' + esc(raw) + "</pre>";
      }
    }

    if (!card && !body) {
      return '<div class="rep-note">（没有正文）</div>';
    }
    return card + body;
  }

  globalThis.DSReportView = {
    renderReportBody,
    levelOf,
    verdictGroup,
    labelOf,
    headlineOf,
    _test: { mdToHtml, assessHtml, renderJsonRich, collectChecks, collectMetrics, esc },
  };
})();
