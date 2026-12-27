const $ = (id) => document.getElementById(id);
const token = document.querySelector('meta[name="ds-token"]')?.content || "";
const params = new URLSearchParams(location.search);

const SUP_TEXT = { exact: "有样本", generic: "通用", family: "仅同族", none: "无样本" };
const JOB_TEXT = { pending: "等待", running: "运行中", ok: "完成", failed: "失败", cancelled: "已取消" };
const VERDICT_TEXT = { pass: "未见异常", warn: "存疑", bad: "有问题", unknown: "未判定", ok: "未见异常", na: "不适用" };
const REPORT_PAGE_SIZE = 30;
const REPORT_PAGE_STEP = 50;
const REPORT_MAX = 300;

const state = {
  theme: params.get("theme") || (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
  providerFromContext: params.get("provider") || "",
  source: "magpie",
  health: null,
  catalog: null,
  projects: [],
  supportMap: {},
  recommended: new Set(),
  supportSeq: 0,
  supportLoading: false,
  selectedProjects: new Set(),
  projectTouched: false,
  claimedAuto: "",
  claimedTouched: false,
  activeRunId: "",
  running: false,
  pollTimer: null,
  pollSeq: 0,
  polling: false,
  pollFailures: 0,
  reports: null,
  reportFlag: "active",
  reportProject: "",
  reportVerdict: "",
  reportQuery: "",
  reportLimit: REPORT_PAGE_SIZE,
  reportSeq: 0,
  reportOpenSeq: 0,
  currentReport: null,
  modelDebounce: null,
  searchDebounce: null,
  enginePollTimer: null,
};

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function bareModel(value) {
  const text = String(value ?? "").trim();
  const slash = text.indexOf("/");
  return slash >= 0 ? text.slice(slash + 1) : text;
}

function encodeReportId(rel) {
  const bytes = new TextEncoder().encode(String(rel || ""));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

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
  if (value == null) return null;
  return { percent: (value * 100) / max, raw: value, max };
}

function scoreText(report) {
  const score = scoreOf(report);
  if (!score) return "";
  const rounded = Math.round(score.percent * 10) / 10;
  return `${rounded} 分`;
}

function fmtMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.floor(n / 60000)}m${Math.round((n % 60000) / 1000)}s`;
}

function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove("show"), 2600);
}

async function api(path, options = {}) {
  const headers = { "x-ds-token": token };
  const init = { method: options.method || "GET", headers, cache: "no-store" };
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function setPill(el, text, kind) {
  el.textContent = text;
  el.className = `pill ${kind}`;
}

function fmtBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "";
  if (v < 1024 * 1024) return `${Math.max(1, Math.round(v / 1024))} KB`;
  return `${(v / 1024 / 1024).toFixed(v >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
}

function renderSetup(station, engine) {
  const card = $("setupCard");
  const eng = engine || {};
  if (station.online || !eng.managed) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const phase = eng.phase || "idle";
  const busy = Boolean(eng.busy) && ["downloading", "verifying", "extracting", "starting"].includes(phase);
  const total = Number(eng.total) || Number(eng.asset?.size) || 0;
  const sizeText = fmtBytes(total) || "约 263 MB";
  let showInstall = false;
  let installPrimary = true;
  let installLabel = "一键安装并启动";
  let showStart = false;
  let showCancel = false;
  let showError = false;
  let progressVisible = false;
  let barWidth = 0;
  let titleText = "";
  let bodyText = "";
  let metaHtml = "";

  if (busy) {
    progressVisible = true;
    const pct = Math.max(0, Math.min(100, Number(eng.progress) || 0));
    if (phase === "downloading") {
      titleText = "正在下载本地检测引擎…";
      bodyText = `首次使用只需下载一次（${sizeText}），完成后会自动解压并启动检测站，不需要你安装 Python、Node 或检测工具。`;
      barWidth = pct;
      const got = fmtBytes(eng.downloaded) || "0 MB";
      $("setupProgressText").textContent = `已下载 ${got} / ${fmtBytes(total) || sizeText} · ${pct.toFixed(pct < 10 ? 1 : 0)}%`;
      showCancel = true;
    } else if (phase === "verifying") {
      titleText = "正在校验安装包…";
      bodyText = "校验下载文件的 SHA-256，确保安装包完整、未被篡改。";
      barWidth = 100;
      $("setupProgressText").textContent = "校验 SHA-256…";
    } else if (phase === "extracting") {
      titleText = "正在解压检测引擎…";
      bodyText = "解压约 700 MB 的引擎文件，第一次需要约 20–60 秒，请不要关闭页面。";
      barWidth = 100;
      $("setupProgressText").textContent = "解压中…";
    } else {
      titleText = "正在启动本地检测站…";
      bodyText = "检测站正在本机启动，通常几秒内完成；启动后页面会自动加载项目列表和报告库。";
      barWidth = 100;
      $("setupProgressText").textContent = "等待检测站就绪…";
    }
    metaHtml = `安装包 ${esc(sizeText)} · 下载后校验 SHA-256 · 安装到插件数据目录 <code>engine/</code>`;
  } else if (phase === "error" || eng.error) {
    showError = true;
    if (eng.installed) {
      titleText = "检测引擎已安装，但启动失败";
      bodyText = "本地检测引擎已经下载并解压，但没有成功启动。可以点「启动检测引擎」重试；如果仍然失败，可以重新安装，或查看日志 logs/station.log。";
      showStart = true;
      showInstall = true;
      installPrimary = false;
      installLabel = "重新安装";
    } else {
      titleText = "检测引擎安装失败";
      bodyText = `刚才的下载或安装没有完成。请检查网络后重试（安装包 ${sizeText}），也可以展开下方说明手动安装。`;
      showInstall = true;
      installPrimary = true;
      installLabel = "重试安装";
    }
    metaHtml = `安装包 ${esc(sizeText)} · 从 GitHub Releases 下载并校验 SHA-256`;
  } else if (eng.installed) {
    titleText = "本地检测引擎已安装，尚未启动";
    bodyText = "点「启动检测引擎」在本机启动检测站（通常 3–5 秒）；如果你已经启动了自己的检测站报告中心，直接点「重新检查」即可。";
    showStart = true;
  } else if (!eng.supported) {
    titleText = "当前系统暂不支持一键安装检测引擎";
    bodyText = `插件自带的一键检测引擎目前只提供 Windows x64（当前系统：${eng.platform || "未知"}）。请手动安装并启动「检测站报告中心」，然后点「重新检查」；或在「设置」里填写已运行服务的地址。`;
    metaHtml = `检测站报告中心源码：<a href="https://github.com/lianghua1/ai-relay-detection-station" target="_blank" rel="noopener noreferrer">ai-relay-detection-station</a>`;
  } else {
    titleText = "首次使用：先安装本地检测引擎";
    bodyText = `检测站需要本地检测引擎来执行 17 类检测项目。插件可以自动下载并安装（Windows x64，${sizeText}，只需一次），不用自己装 Python、Node 或检测工具；安装完成后会自动启动。`;
    showInstall = true;
    installPrimary = true;
    installLabel = "一键安装并启动";
    metaHtml = `安装包 ${esc(sizeText)} · 下载后校验 SHA-256 · 安装到插件数据目录 <code>engine/</code>`;
  }

  $("setupTitle").textContent = titleText;
  $("setupText").textContent = bodyText;
  $("setupProgress").hidden = !progressVisible;
  if (progressVisible) $("setupBar").style.width = `${barWidth}%`;
  const btnInstall = $("btnInstallEngine");
  btnInstall.hidden = !showInstall;
  btnInstall.textContent = installLabel;
  btnInstall.classList.toggle("primary", showInstall && installPrimary);
  btnInstall.classList.toggle("ghost", showInstall && !installPrimary);
  const btnStart = $("btnStartEngine");
  btnStart.hidden = !showStart;
  btnStart.classList.toggle("primary", showStart);
  $("btnCancelInstall").hidden = !showCancel;
  $("btnRetryStation").hidden = busy;
  $("btnSetupSettings").hidden = busy;
  $("setupError").hidden = !showError;
  $("setupError").textContent = showError ? eng.error || "未知错误" : "";
  $("setupMeta").innerHTML = metaHtml;
}

function renderHealth() {
  const h = state.health;
  if (!h) return;
  $("versionBadge").textContent = `v${h.version || "0.2.0"}`;
  const station = h.station || {};
  const gateway = h.gateway || {};
  const engine = h.engine || {};
  setPill($("pillStation"), station.online ? "检测站在线" : "检测站离线", station.online ? "ok" : "bad");
  $("pillStation").title = station.online ? station.url || "" : `${station.url || ""}${station.error ? " · " + station.error : ""}`;
  setPill(
    $("pillGateway"),
    gateway.online ? `Magpie 网关在线${gateway.modelCount ? ` · ${gateway.modelCount} 个可见模型` : ""}` : "Magpie 网关离线",
    gateway.online ? "ok" : "bad",
  );
  $("pillGateway").title = gateway.online ? gateway.url || "" : `${gateway.url || ""}${gateway.error ? " · " + gateway.error : ""}`;

  const notices = [];
  if (!station.online) {
    if (!engine.managed) {
      notices.push(
        `<b>检测站未启动或无法连接</b>：<code>${esc(station.url || "")}</code>${station.error ? `（${esc(station.error)}）` : ""}。请确认“检测站报告中心”已在该地址运行，或在“设置”里修改地址。` +
        `<button class="btn small" type="button" data-action="retry">重新检查</button>`,
      );
    }
  } else if (!gateway.online) {
    notices.push(
      `<b>Magpie 网关未运行</b>：<code>${esc(gateway.url || "")}</code>${gateway.error ? `（${esc(gateway.error)}）` : ""}。可先用“外部接口”模式检测，或确认 Magpie 网关已开启。`,
    );
  }
  const notice = $("offlineNotice");
  if (notices.length) {
    notice.innerHTML = notices.join("");
    notice.hidden = false;
  } else {
    notice.hidden = true;
    notice.innerHTML = "";
  }
  renderSetup(station, engine);
  updateStartEnabled();
}

function updateStartEnabled() {
  const online = Boolean(state.health?.station?.online);
  const disabled = !online || state.running;
  $("btnStart").disabled = disabled;
  $("btnCancel").hidden = !state.running;
  let hint = "";
  if (!online) hint = "等待检测站启动";
  else if (state.running) hint = "正在检测中，下面会实时刷新进度…";
  else if (!$("modelInput").value.trim()) hint = "请选择或填写模型 ID";
  $("startHint").textContent = hint;
}

// ---------------------------------------------------------------- catalog

function renderCatalog() {
  const catalog = state.catalog;
  const providerSelect = $("providerFilter");
  const modelSelect = $("modelSelect");
  const prevProvider = providerSelect.value;
  const prevModel = $("modelInput").value.trim();

  if (!catalog || !Array.isArray(catalog.providers) || !catalog.providers.length) {
    setPill($("pillGateway"), state.health?.gateway?.online ? "Magpie 网关在线 · 暂无模型" : "Magpie 网关离线", state.health?.gateway?.online ? "idle" : "bad");
    providerSelect.innerHTML = '<option value="">全部提供商</option>';
    modelSelect.innerHTML = '<option value="">暂无可用模型</option>';
    return;
  }

  providerSelect.innerHTML =
    '<option value="">全部提供商</option>' +
    catalog.providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name || p.id)}（${esc(p.id)}）</option>`).join("");

  let selectedProvider = prevProvider || "";
  if (!selectedProvider && state.providerFromContext) {
    if (catalog.providers.some((p) => p.id === state.providerFromContext)) selectedProvider = state.providerFromContext;
    state.providerFromContext = "";
  }
  if (selectedProvider && !catalog.providers.some((p) => p.id === selectedProvider)) selectedProvider = "";
  providerSelect.value = selectedProvider;

  const providers = selectedProvider
    ? catalog.providers.filter((p) => p.id === selectedProvider)
    : catalog.providers;
  const options = ['<option value="">选择 Magpie 模型…</option>'];
  for (const provider of providers) {
    const models = Array.isArray(provider.models) ? provider.models : [];
    if (!models.length) continue;
    options.push(`<optgroup label="${esc(provider.name || provider.id)}（${esc(provider.id)}）">`);
    for (const model of models) {
      const bits = [model.name && model.name !== model.id ? `${model.name} · ${model.id}` : model.id];
      if (String(model.label || "").includes("routing group")) bits.push("路由组");
      if (model.reasoning) bits.push("推理");
      options.push(`<option value="${esc(model.id)}">${esc(bits.join(" · "))}</option>`);
    }
    options.push("</optgroup>");
  }
  modelSelect.innerHTML = options.join("");
  if (prevModel && [...modelSelect.options].some((option) => option.value === prevModel)) {
    modelSelect.value = prevModel;
  }
  $("modelSourceHint").textContent = "（provider/model，经 Magpie 网关）";
  $("modelInput").placeholder = "从上方选择模型，或手动填写 provider/model";
}

async function loadCatalog() {
  try {
    state.catalog = await api("/api/catalog");
  } catch (err) {
    state.catalog = null;
    toast(`读取 Magpie 模型目录失败：${err.message}`);
  }
  renderCatalog();
}

// ---------------------------------------------------------------- projects / support

function renderProjects() {
  const box = $("projectList");
  if (!state.projects.length) {
    box.innerHTML = `<div class="empty">${state.health?.station?.online ? "检测站没有返回可用的检测项目。" : "检测站离线，无法读取项目列表。"}</div>`;
    updateProjectSummary();
    return;
  }
  box.innerHTML = state.projects.map((project) => {
    const checked = state.selectedProjects.has(project.id);
    const support = state.supportMap[project.id];
    const badge = support
      ? `<span class="tag sup-${esc(support.level || "none")}" title="${esc(support.reason || "")}">${esc(SUP_TEXT[support.level] || support.level || "?")}</span>`
      : state.supportLoading
        ? '<span class="tag" title="正在读取参考库支持情况">读取中…</span>'
        : '<span class="tag" title="填写模型后读取参考库支持情况">…</span>';
    const costClass = project.cost === "高" ? "cost-high" : project.cost === "中" ? "cost-mid" : "";
    return (
      `<label class="proj ${checked ? "on" : ""}" data-id="${esc(project.id)}">` +
        `<input type="checkbox" ${checked ? "checked" : ""}>` +
        `<span class="pinfo">` +
          `<span class="pname">${esc(project.id)}` +
            `<span class="tag">${esc(project.group || "")}</span>` +
            `<span class="tag ${costClass}">成本 ${esc(project.cost || "?")}</span>` +
            badge +
          `</span>` +
          `<span class="pabout">${esc(project.about || "")}</span>` +
        `</span>` +
      `</label>`
    );
  }).join("");
  updateProjectSummary();
}

function updateProjectSummary() {
  const selected = state.projects.filter((project) => state.selectedProjects.has(project.id));
  $("selCount").textContent = `已选 ${selected.length} / ${state.projects.length}`;
  const high = selected.filter((project) => project.cost === "高").map((project) => project.id);
  const medium = selected.filter((project) => project.cost === "中").length;
  const bits = [];
  if (selected.length) {
    bits.push(`成本提示：${high.length ? `高成本 ${high.length} 项` : "无高成本项目"}`);
    if (medium) bits.push(`中成本 ${medium} 项`);
    bits.push("同一轮最多同时运行 6 个项目");
  } else if (state.projects.length) {
    bits.push("至少选择一个检测项目");
  }
  if (state.projects.length && state.supportLoading) bits.push("正在读取参考库支持情况…");
  else if (state.projects.length && !Object.keys(state.supportMap).length) bits.push("填写模型后自动读取参考库支持情况并推荐项目");
  $("costHint").textContent = bits.join(" · ");
}

async function loadProjects() {
  try {
    const res = await api("/api/projects");
    state.projects = Array.isArray(res.projects) ? res.projects : [];
  } catch (err) {
    state.projects = [];
    toast(`加载检测项目失败：${err.message}`);
  }
  state.selectedProjects = new Set([...state.selectedProjects].filter((id) => state.projects.some((p) => p.id === id)));
  renderProjects();
}

async function loadSupportForCurrentModel() {
  if (!state.health?.station?.online) return;
  const model = $("modelInput").value.trim();
  const claimed = $("claimedInput").value.trim();
  const query = claimed || bareModel(model);
  const seq = ++state.supportSeq;
  if (!query) {
    state.supportLoading = false;
    state.supportMap = {};
    state.recommended = new Set();
    if (!state.projectTouched) state.selectedProjects = new Set();
    renderProjects();
    return;
  }
  state.supportLoading = true;
  // Drop badges from the previous model right away so they are never read as
  // the current model's reference-library support while the lookup is in flight.
  state.supportMap = {};
  state.recommended = new Set();
  renderProjects();
  try {
    const res = await api(`/api/support?model=${encodeURIComponent(query)}`);
    if (seq !== state.supportSeq) return;
    state.supportLoading = false;
    const list = Array.isArray(res.projects) ? res.projects : [];
    state.supportMap = Object.fromEntries(list.map((item) => [item.id, item]));
    state.recommended = new Set(list.filter((item) => item.default).map((item) => item.id).filter((id) => state.projects.some((p) => p.id === id)));
    if (!state.projectTouched) {
      state.selectedProjects = new Set(state.recommended);
    }
  } catch (err) {
    if (seq !== state.supportSeq) return;
    state.supportLoading = false;
    state.supportMap = {};
    state.recommended = new Set();
    console.warn("support failed", err);
  }
  if (seq === state.supportSeq) renderProjects();
}

function applyRecommendedProjects() {
  if (state.supportLoading) {
    toast("正在读取该型号的推荐项目，请稍候…");
    return;
  }
  if (!state.recommended.size) {
    toast("该型号暂无推荐项目，请手动勾选检测项目");
    return;
  }
  state.selectedProjects = new Set(state.recommended);
  state.projectTouched = false;
  renderProjects();
}

function onProjectToggle(id, checked) {
  if (checked) state.selectedProjects.add(id);
  else state.selectedProjects.delete(id);
  state.projectTouched = true;
  const label = $("projectList").querySelector(`.proj[data-id="${CSS.escape(id)}"]`);
  if (label) label.classList.toggle("on", checked);
  updateProjectSummary();
}

// ---------------------------------------------------------------- model input / source

function syncModelSelect() {
  const value = $("modelInput").value.trim();
  const select = $("modelSelect");
  const match = [...select.options].some((option) => option.value === value);
  select.value = match ? value : "";
}

function updateClaimedAuto() {
  if (state.claimedTouched) return;
  const model = $("modelInput").value.trim();
  const auto = state.source === "magpie" ? bareModel(model) : model;
  state.claimedAuto = auto;
  $("claimedInput").value = auto;
}

function onModelChanged({ immediate = false } = {}) {
  updateClaimedAuto();
  syncModelSelect();
  updateStartEnabled();
  clearTimeout(state.modelDebounce);
  const run = () => loadSupportForCurrentModel();
  if (immediate) run();
  else state.modelDebounce = setTimeout(run, 350);
}

function setSource(source) {
  state.source = source === "external" ? "external" : "magpie";
  document.querySelectorAll("#sourceSeg button").forEach((btn) => {
    const on = btn.dataset.source === state.source;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-selected", String(on));
  });
  $("magpieFields").hidden = state.source !== "magpie";
  $("externalFields").hidden = state.source !== "external";
  $("modelSourceHint").textContent = state.source === "magpie" ? "（provider/model，经 Magpie 网关）" : "（接口上的模型 ID）";
  $("modelInput").placeholder = state.source === "magpie"
    ? "从上方选择模型，或手动填写 provider/model"
    : "例如 gpt-4o-mini 或 claude-sonnet-4-5";
  // The same model string means different claimed models per source (bare name
  // for Magpie, the whole id for an external endpoint), so refresh support.
  onModelChanged({ immediate: true });
}

// ---------------------------------------------------------------- run / progress

function renderRun(run) {
  const body = $("runBody");
  if (!run || !run.id) {
    body.innerHTML = '<div class="empty">还没有发起检测。选择模型与项目后点击“开始检测”。</div>';
    $("runBadge").textContent = "";
    $("btnCancel").hidden = true;
    return;
  }
  const jobs = Array.isArray(run.jobs) ? run.jobs : [];
  const count = { pending: 0, running: 0, ok: 0, failed: 0, cancelled: 0 };
  for (const job of jobs) if (job.status in count) count[job.status] += 1;
  const finished = count.ok + count.failed + count.cancelled;
  const total = jobs.length || 1;
  const percent = run.status === "done" || run.status === "cancelled" ? 100 : Math.round((finished / total) * 100);
  const statusKind = run.status === "running" ? "运行中" : run.status === "done" ? "已完成" : run.status === "cancelled" ? "已取消" : String(run.status || "未知");
  const target = run.target || {};
  $("runBadge").textContent = run.status === "running" ? `${finished}/${total} 已完成` : statusKind;

  const summaryBits = [
    `成功 ${count.ok}`,
    `失败 ${count.failed}`,
    count.running ? `运行中 ${count.running}` : "",
    count.pending ? `等待 ${count.pending}` : "",
    count.cancelled ? `已取消 ${count.cancelled}` : "",
  ].filter(Boolean);

  const jobHtml = jobs.map((job) => {
    const status = job.status || "pending";
    const time = fmtMs(job.durationMs ?? (status === "running" ? job.elapsedMs : null));
    const reportButton = job.reportFile
      ? `<button class="linkbtn" type="button" data-report-id="${esc(encodeReportId(job.reportFile))}">查看报告</button>`
      : "";
    return (
      `<div class="job ${esc(status)}">` +
        `<span class="dot"></span>` +
        `<div><div class="jname">${esc(job.project || "?")}</div>` +
        `<div class="jsummary">${esc(job.summary || JOB_TEXT[status] || status)}${job.reportFile ? ` · ${esc(job.reportFile)}` : ""}</div></div>` +
        `<div class="jtime">${time ? `<span>${esc(time)}</span>` : ""}${reportButton}</div>` +
      `</div>`
    );
  }).join("");

  const errorHtml = run.error ? `<div class="run-error">${esc(run.error)}</div>` : "";
  body.innerHTML =
    `<div class="run-head"><div>` +
      `<div class="run-title">${esc(target.model || "未知模型")} <span class="tag ${run.status === "running" ? "sup-generic" : run.status === "done" ? "v-pass" : "v-warn"}">${esc(statusKind)}</span></div>` +
      `<div class="run-meta">${esc(target.baseUrl || "")} · 协议 ${esc(target.protocol || "auto")} · 强度 ${esc(target.mode || "standard")}${target.claimedModel && target.claimedModel !== target.model ? ` · 声明 ${esc(target.claimedModel)}` : ""}${run.startedAt ? ` · 开始 ${esc(run.startedAt)}` : ""} · 会话 ${esc(run.id)}</div>` +
    `</div></div>` +
    errorHtml +
    `<div class="progress"><div style="width:${percent}%"></div></div>` +
    `<div class="run-summary">${summaryBits.map((bit) => `<span>${esc(bit)}</span>`).join("")}<span>共 ${jobs.length} 项</span></div>` +
    `<div class="job-list">${jobHtml || '<div class="empty">正在创建检测任务…</div>'}</div>`;
  $("btnCancel").hidden = !state.running;
  $("btnCancel").disabled = false;
}

function stopPolling() {
  // Bump the sequence so an in-flight tick from an older loop cannot schedule
  // another timer after a refresh or a restarted poll.
  state.pollSeq += 1;
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
}

function startPolling() {
  stopPolling();
  const seq = state.pollSeq;
  state.pollFailures = 0;
  const tick = async () => {
    if (seq !== state.pollSeq) return;
    if (!state.activeRunId) return;
    try {
      const res = await api(`/api/detect/status?id=${encodeURIComponent(state.activeRunId)}`);
      if (seq !== state.pollSeq) return;
      state.pollFailures = 0;
      const run = res.state;
      if (run?.id) renderRun(run);
      if (!run || run.status !== "running") {
        state.polling = false;
        state.running = false;
        updateStartEnabled();
        $("btnCancel").hidden = true;
        if (run?.status === "done") toast("检测完成，报告库已刷新");
        else if (run?.status === "cancelled") toast("检测已停止");
        loadReports();
        return;
      }
      state.polling = true;
      state.pollTimer = setTimeout(tick, 1500);
    } catch (err) {
      if (seq !== state.pollSeq) return;
      state.pollFailures += 1;
      if (state.pollFailures >= 5) {
        state.polling = false;
        state.running = false;
        updateStartEnabled();
        toast(`查询检测状态失败：${err.message}`);
        return;
      }
      state.pollTimer = setTimeout(tick, 2000);
    }
  };
  state.polling = true;
  state.pollTimer = setTimeout(tick, 600);
}

async function restoreStatus() {
  try {
    const res = await api("/api/detect/status");
    const run = res.state;
    if (!run?.id) return;
    if (run.status === "running") {
      state.activeRunId = run.id;
      state.running = true;
      renderRun(run);
      updateStartEnabled();
      startPolling();
    } else {
      renderRun(run);
    }
  } catch {
    // ignore restore errors
  }
}

async function startDetect() {
  if (state.running) return;
  const model = $("modelInput").value.trim();
  if (!model) {
    toast("请选择或填写模型 ID");
    return;
  }
  const projects = state.projects.filter((p) => state.selectedProjects.has(p.id)).map((p) => p.id);
  if (!projects.length) {
    toast("至少选择一个检测项目");
    return;
  }
  const body = {
    source: state.source,
    model,
    claimedModel: $("claimedInput").value.trim() || undefined,
    protocol: $("protocolSelect").value,
    mode: $("modeSelect").value,
    projects,
  };
  if (state.source === "external") {
    const baseUrl = $("baseUrlInput").value.trim();
    const apiKey = $("apiKeyInput").value.trim();
    if (!baseUrl) {
      toast("请填写外部接口 Base URL");
      return;
    }
    if (!apiKey) {
      toast("请填写外部接口 API Key");
      return;
    }
    body.baseUrl = baseUrl;
    body.apiKey = apiKey;
  }
  const high = state.projects.filter((p) => state.selectedProjects.has(p.id) && p.cost === "高").map((p) => p.id);
  if (high.length || projects.length >= 10 || body.mode !== "quick") {
    const bits = [];
    if (high.length) bits.push(`包含高成本项目：${high.join("、")}。`);
    if (body.mode !== "quick") bits.push(`当前强度为${body.mode === "full" ? "完整" : "标准"}。`);
    if (!window.confirm(`${bits.join("")}本轮会向目标发送真实请求并消耗额度，确定开始吗？`)) return;
  }
  $("btnStart").disabled = true;
  try {
    const res = await api("/api/detect/start", { method: "POST", body });
    const runId = res.state?.id || "";
    if (!runId) {
      state.running = false;
      updateStartEnabled();
      toast("已发起检测，但没有返回会话 ID，请点“刷新”查看进度");
      await refreshAll();
      return;
    }
    state.activeRunId = runId;
    state.running = true;
    renderRun(res.state);
    updateStartEnabled();
    startPolling();
    toast(`已发起检测：${runId}`);
  } catch (err) {
    toast(`发起检测失败：${err.message}`);
    updateStartEnabled();
  }
}

async function cancelRun() {
  if (!state.activeRunId) return;
  const btn = $("btnCancel");
  btn.disabled = true;
  try {
    await api("/api/detect/cancel", { method: "POST", body: { id: state.activeRunId } });
    toast("已请求停止，等待当前项目退出…");
  } catch (err) {
    toast(`停止失败：${err.message}`);
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- reports

function renderReportMore(data) {
  const box = $("reportMore");
  const total = Number(data?.total ?? 0);
  const shown = Array.isArray(data?.reports) ? data.reports.length : 0;
  if (total > shown) {
    $("btnMoreReports").hidden = false;
    $("btnMoreReports").disabled = false;
    $("reportMoreInfo").textContent = `已显示 ${shown} / ${total} 份`;
    box.hidden = false;
  } else if (shown > REPORT_PAGE_SIZE) {
    $("btnMoreReports").hidden = true;
    $("reportMoreInfo").textContent = `已显示全部 ${shown} 份`;
    box.hidden = false;
  } else {
    box.hidden = true;
  }
}

function renderReports() {
  const data = state.reports;
  if (!data) return;
  const view = globalThis.DSReportView;
  const counts = data.counts || {};
  const verdicts = data.verdicts || {};
  $("reportStats").innerHTML =
    `<span>报告库共 ${esc(counts.total ?? 0)} 份</span>` +
    `<span>有效 ${esc(counts.active ?? 0)}</span>` +
    `<span>已复核 ${esc(counts.reviewed ?? 0)}</span>` +
    `<span>误报 ${esc(counts.ignore ?? 0)}</span>` +
    `<span>评分覆盖 ${esc(counts.scored ?? 0)}</span>` +
    `<span>本次：未见异常 ${esc(verdicts.pass ?? 0)} · 存疑 ${esc(verdicts.warn ?? 0)} · 有问题 ${esc(verdicts.bad ?? 0)} · 未判定 ${esc(verdicts.unknown ?? 0)}</span>`;

  const projectSelect = $("reportProjectFilter");
  const projects = Array.isArray(data.projects) ? data.projects : [];
  const currentProject = state.reportProject;
  projectSelect.innerHTML =
    '<option value="">全部项目</option>' +
    projects.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("");
  if (currentProject && !projects.includes(currentProject)) {
    projectSelect.insertAdjacentHTML("beforeend", `<option value="${esc(currentProject)}">${esc(currentProject)}</option>`);
  }
  projectSelect.value = currentProject;
  renderReportMore(data);

  const list = Array.isArray(data.reports) ? data.reports : [];
  if (!list.length) {
    $("reportList").innerHTML = '<div class="empty">当前筛选条件下没有报告。</div>';
    return;
  }
  $("reportList").innerHTML = list.map((report) => {
    const flag = report.flag || "";
    const score = scoreText(report);
    const level = (view && view.levelOf(report)) || "unknown";
    const label = (view && view.labelOf(report)) || VERDICT_TEXT[report.verdict] || "未判定";
    const headline = (view && view.headlineOf(report)) || report.summary || "";
    const findings = Number(report.assessment?.findings || 0);
    const flagTag = flag === "ignore"
      ? '<span class="tag flag-ignore">误报</span>'
      : flag === "reviewed"
        ? '<span class="tag flag-reviewed">已复核</span>'
        : "";
    return (
      `<div class="report-item ${flag === "ignore" ? "is-ignore" : ""}" data-id="${esc(report.id)}" tabindex="0" role="button">` +
        `<div class="rtags"><span class="tag v-${esc(level)}">${esc(label)}</span>${findings ? `<span class="tag v-issue">${findings} 个问题</span>` : ""}${score ? `<span class="tag">${esc(score)}</span>` : ""}<span class="tag">${esc(report.project || "")}</span>${flagTag}${report.sample ? '<span class="tag">示例</span>' : ""}</div>` +
        `<div class="rtitle">${esc(report.title || report.filename || "未命名报告")}</div>` +
        `<div class="rmeta">${esc([report.model, report.endpoint].filter(Boolean).join(" · "))}${report.mtime ? ` · ${esc(report.mtime)}` : ""}</div>` +
        `${headline ? `<div class="rsum">${esc(headline)}</div>` : ""}` +
      `</div>`
    );
  }).join("");
}

async function loadReports() {
  if (!state.health?.station?.online) return;
  const seq = ++state.reportSeq;
  const query = new URLSearchParams({ flag: state.reportFlag, limit: String(state.reportLimit) });
  if (state.reportProject) query.set("project", state.reportProject);
  if (state.reportVerdict) query.set("verdict", state.reportVerdict);
  if (state.reportQuery) query.set("query", state.reportQuery);
  if (!state.reports) {
    $("reportList").innerHTML = '<div class="empty">正在读取报告库…（报告库较大时首次读取可能需要十几秒）</div>';
    $("reportMore").hidden = true;
  }
  try {
    const data = await api(`/api/reports?${query.toString()}`);
    if (seq !== state.reportSeq) return;
    state.reports = data;
    renderReports();
  } catch (err) {
    if (seq !== state.reportSeq) return;
    $("reportList").innerHTML = `<div class="empty">读取报告失败：${esc(err.message)}</div>`;
    $("reportMore").hidden = true;
  }
}

function closeModals() {
  $("reportModal").hidden = true;
  $("settingsModal").hidden = true;
}

function renderReportModal(detail) {
  $("rmTitle").textContent = detail.title || detail.filename || detail.id || "报告";
  const score = scoreText(detail);
  const flag = detail.flag || "";
  const view = globalThis.DSReportView;
  const level = (view && view.levelOf(detail)) || "unknown";
  const verdictLabel = (view && view.labelOf(detail)) || VERDICT_TEXT[detail.verdict] || "未判定";
  const metaBits = [
    `<span class="tag">${esc(detail.project || "未知项目")}</span>`,
    `<span class="tag v-${esc(level)}">${esc(verdictLabel)}</span>`,
    score ? `<span class="tag">${esc(score)}</span>` : "",
    detail.model ? `<span class="tag">型号 ${esc(detail.model)}</span>` : "",
    detail.endpoint ? `<span class="tag">目标 ${esc(detail.endpoint)}</span>` : "",
    detail.mtime ? `<span class="tag">${esc(detail.mtime)}</span>` : "",
    detail.runId ? `<span class="tag">批次 ${esc(detail.runId)}</span>` : "",
    detail.sample ? '<span class="tag">示例</span>' : "",
  ].filter(Boolean);
  $("rmMeta").innerHTML = metaBits.join("");
  $("rmFlagStatus").textContent = `当前：${flag === "ignore" ? "误报" : flag === "reviewed" ? "已复核" : "无标记"}`;
  $("rmFlagIgnore").className = `chip-btn ${flag === "ignore" ? "on-ignore" : ""}`;
  $("rmFlagReviewed").className = `chip-btn ${flag === "reviewed" ? "on-reviewed" : ""}`;
  $("rmFlagClear").className = "chip-btn";
  $("rmNote").value = detail.note || "";
  $("rmBody").innerHTML = view
    ? view.renderReportBody(detail)
    : `<pre class="rm-plain">${esc(String(detail.raw ?? ""))}</pre>`;
  $("rmBody").scrollTop = 0;
  const raw = String(detail.raw ?? "");
  const cap = 30000;
  const rawBox = $("rmRawBox");
  rawBox.hidden = !raw;
  rawBox.open = false;
  $("rmRaw").textContent = raw.length > cap
    ? `${raw.slice(0, cap)}\n\n…（已截断，仅显示前 ${cap} 个字符；完整内容请打开检测站报告中心查看）`
    : raw;
}

async function openReport(id) {
  if (!id) return;
  const seq = ++state.reportOpenSeq;
  $("reportModal").hidden = false;
  $("rmTitle").textContent = "加载中…";
  $("rmMeta").innerHTML = "";
  $("rmNote").value = "";
  $("rmFlagStatus").textContent = "";
  $("rmBody").innerHTML = '<div class="rep-note">正在读取报告…</div>';
  $("rmRawBox").hidden = true;
  state.currentReport = null;
  try {
    const detail = await api(`/api/report?id=${encodeURIComponent(id)}`);
    if (seq !== state.reportOpenSeq || $("reportModal").hidden) return;
    state.currentReport = detail;
    renderReportModal(detail);
  } catch (err) {
    if (seq !== state.reportOpenSeq || $("reportModal").hidden) return;
    $("rmTitle").textContent = "读取报告失败";
    $("rmBody").innerHTML = `<div class="rep-note">${esc(err.message)}</div>`;
    $("rmRawBox").hidden = true;
  }
}

async function saveMeta(flag, note) {
  const detail = state.currentReport;
  if (!detail) return;
  const body = { id: detail.id, flag };
  if (note !== undefined) body.note = note;
  try {
    const res = await api("/api/meta", { method: "POST", body });
    detail.flag = res.meta?.flag || "";
    detail.note = res.meta?.note || "";
    renderReportModal(detail);
    toast("已保存");
    loadReports();
  } catch (err) {
    toast(`保存失败：${err.message}`);
  }
}

// ---------------------------------------------------------------- settings / refresh

function openSettings() {
  const config = state.health?.config || {};
  $("setStationUrl").value = config.stationUrl || "";
  $("setGatewayUrl").value = config.gatewayUrl || "";
  $("settingsHint").textContent = "";
  $("settingsModal").hidden = false;
}

async function saveSettings() {
  const stationUrl = $("setStationUrl").value.trim();
  const gatewayUrl = $("setGatewayUrl").value.trim();
  if (!/^https?:\/\//i.test(stationUrl) || !/^https?:\/\//i.test(gatewayUrl)) {
    $("settingsHint").textContent = "两个地址都必须是合法的 http/https 地址。";
    return;
  }
  $("btnSaveSettings").disabled = true;
  $("settingsHint").textContent = "正在保存…";
  try {
    await api("/api/settings", { method: "PUT", body: { stationUrl, gatewayUrl } });
    $("settingsModal").hidden = true;
    toast("设置已保存");
    await refreshAll();
  } catch (err) {
    $("settingsHint").textContent = `保存失败：${err.message}`;
  } finally {
    $("btnSaveSettings").disabled = false;
  }
}

function stopEnginePoll() {
  if (state.enginePollTimer) {
    clearTimeout(state.enginePollTimer);
    state.enginePollTimer = null;
  }
}

function scheduleEnginePoll(delay = 900) {
  if (state.enginePollTimer) return;
  state.enginePollTimer = setTimeout(async () => {
    state.enginePollTimer = null;
    try {
      const health = await api("/api/health");
      const wasOnline = Boolean(state.health?.station?.online);
      state.health = health;
      renderHealth();
      if (health.station?.online) {
        if (!wasOnline) await refreshAll();
        return;
      }
      if (health.engine?.busy) scheduleEnginePoll(900);
    } catch {
      scheduleEnginePoll(1500);
    }
  }, delay);
}

async function installEngineNow() {
  try {
    const reinstall = Boolean(state.health?.engine?.installed);
    const res = await api("/api/engine/install", { method: "POST", body: { reinstall } });
    if (res.engine) {
      state.health = { ...(state.health || {}), engine: res.engine };
      renderHealth();
    }
    scheduleEnginePoll(400);
  } catch (err) {
    toast(`安装失败：${err.message}`);
  }
}

async function startEngineNow() {
  try {
    const res = await api("/api/engine/start", { method: "POST" });
    if (res.engine) {
      state.health = { ...(state.health || {}), engine: res.engine };
      renderHealth();
    }
    scheduleEnginePoll(400);
  } catch (err) {
    toast(`启动失败：${err.message}`);
    await refreshAll();
  }
}

async function cancelEngineInstall() {
  try {
    await api("/api/engine/cancel", { method: "POST" });
    scheduleEnginePoll(300);
  } catch (err) {
    toast(`取消失败：${err.message}`);
  }
}

async function refreshAll() {
  const btn = $("btnRefresh");
  btn.disabled = true;
  try {
    const health = await api("/api/health");
    state.health = health;
    renderHealth();

    const tasks = [];
    if (health.station?.online) {
      tasks.push(loadProjects(), loadReports(), restoreStatus());
    } else {
      state.projects = [];
      state.supportMap = {};
      state.recommended = new Set();
      state.selectedProjects = new Set();
      renderProjects();
      $("reportList").innerHTML = '<div class="empty">检测站未就绪，安装或启动检测引擎后会自动加载报告库。</div>';
      $("reportStats").textContent = "";
      $("reportMore").hidden = true;
    }
    if (health.gateway?.online) {
      tasks.push(loadCatalog());
    } else {
      state.catalog = null;
      renderCatalog();
    }
    await Promise.allSettled(tasks);
    if (health.station?.online) {
      await loadSupportForCurrentModel();
    }
  } catch (err) {
    toast(`刷新失败：${err.message}`);
  } finally {
    btn.disabled = false;
    updateStartEnabled();
  }
  const cur = state.health;
  if (cur?.station?.online) stopEnginePoll();
  else if (cur?.engine?.managed && cur.engine?.busy) scheduleEnginePoll(600);
}

// ---------------------------------------------------------------- events

function bindEvents() {
  document.querySelectorAll("#sourceSeg button").forEach((btn) => {
    btn.addEventListener("click", () => setSource(btn.dataset.source));
  });

  $("providerFilter").addEventListener("change", () => renderCatalog());
  $("modelSelect").addEventListener("change", () => {
    const value = $("modelSelect").value;
    if (!value) return;
    $("modelInput").value = value;
    onModelChanged({ immediate: true });
  });
  $("modelInput").addEventListener("input", () => onModelChanged({ immediate: false }));
  $("modelInput").addEventListener("change", () => onModelChanged({ immediate: true }));
  $("claimedInput").addEventListener("input", () => {
    state.claimedTouched = $("claimedInput").value.trim() !== "";
    onModelChanged({ immediate: false });
  });

  $("projectList").addEventListener("change", (event) => {
    const input = event.target.closest('input[type="checkbox"]');
    if (!input) return;
    const label = input.closest(".proj");
    if (label) onProjectToggle(label.dataset.id, input.checked);
  });
  $("btnDefaultProjects").addEventListener("click", applyRecommendedProjects);
  $("btnAllProjects").addEventListener("click", () => {
    state.selectedProjects = new Set(state.projects.map((p) => p.id));
    state.projectTouched = true;
    renderProjects();
  });
  $("btnClearProjects").addEventListener("click", () => {
    state.selectedProjects = new Set();
    state.projectTouched = true;
    renderProjects();
  });

  $("btnStart").addEventListener("click", startDetect);
  $("btnCancel").addEventListener("click", cancelRun);
  $("btnRefresh").addEventListener("click", refreshAll);
  $("btnSettings").addEventListener("click", openSettings);
  $("btnSaveSettings").addEventListener("click", saveSettings);

  $("offlineNotice").addEventListener("click", (event) => {
    if (event.target.closest('[data-action="retry"]')) refreshAll();
  });
  $("btnInstallEngine").addEventListener("click", installEngineNow);
  $("btnStartEngine").addEventListener("click", startEngineNow);
  $("btnCancelInstall").addEventListener("click", cancelEngineInstall);
  $("btnRetryStation").addEventListener("click", refreshAll);
  $("btnSetupSettings").addEventListener("click", openSettings);

  $("runBody").addEventListener("click", (event) => {
    const btn = event.target.closest("[data-report-id]");
    if (btn) openReport(btn.dataset.reportId);
  });

  function resetReportFilter() {
    state.reportLimit = REPORT_PAGE_SIZE;
    loadReports();
  }
  $("reportFlagFilter").addEventListener("change", () => {
    state.reportFlag = $("reportFlagFilter").value;
    resetReportFilter();
  });
  $("reportProjectFilter").addEventListener("change", () => {
    state.reportProject = $("reportProjectFilter").value;
    resetReportFilter();
  });
  $("reportVerdictFilter").addEventListener("change", () => {
    state.reportVerdict = $("reportVerdictFilter").value;
    resetReportFilter();
  });
  $("reportSearch").addEventListener("input", () => {
    clearTimeout(state.searchDebounce);
    state.searchDebounce = setTimeout(() => {
      state.reportQuery = $("reportSearch").value.trim();
      resetReportFilter();
    }, 350);
  });
  $("btnMoreReports").addEventListener("click", async () => {
    const btn = $("btnMoreReports");
    btn.disabled = true;
    btn.textContent = "加载中…";
    state.reportLimit = Math.min(state.reportLimit + REPORT_PAGE_STEP, REPORT_MAX);
    try {
      await loadReports();
    } finally {
      btn.textContent = "显示更多";
      btn.disabled = false;
    }
  });
  $("reportList").addEventListener("click", (event) => {
    const item = event.target.closest(".report-item");
    if (item) openReport(item.dataset.id);
  });
  $("reportList").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const item = event.target.closest(".report-item");
    if (item) {
      event.preventDefault();
      openReport(item.dataset.id);
    }
  });

  $("rmFlagIgnore").addEventListener("click", () => saveMeta("ignore", $("rmNote").value));
  $("rmFlagReviewed").addEventListener("click", () => saveMeta("reviewed", $("rmNote").value));
  $("rmFlagClear").addEventListener("click", () => saveMeta("", $("rmNote").value));
  $("rmSaveNote").addEventListener("click", () => saveMeta(state.currentReport?.flag || "", $("rmNote").value));
  $("rmBody").addEventListener("click", (event) => {
    if (event.target.closest("a")) return;
    const row = event.target.closest(".chk.has-ev");
    if (row) row.classList.toggle("open");
  });

  document.querySelectorAll("[data-close]").forEach((el) => {
    el.addEventListener("click", () => {
      const which = el.dataset.close;
      if (which === "report") $("reportModal").hidden = true;
      if (which === "settings") $("settingsModal").hidden = true;
    });
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeModals();
  });
}

function init() {
  document.documentElement.dataset.theme = state.theme === "dark" ? "dark" : "light";
  $("reportFlagFilter").value = state.reportFlag;
  bindEvents();
  setSource("magpie");
  refreshAll();
}

init();
