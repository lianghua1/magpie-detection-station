(() => {
  const DEFAULT_PORT = 43882;
  const DEFAULT_STATION = "http://127.0.0.1:8795";
  const DEFAULT_GATEWAY = "http://127.0.0.1:3425";
  const EXPECTED_PLUGIN = "magpie-detection-station";
  const EXPECTED_SIGNATURE = "magpie-detection-station-workbench-v1";
  const $ = (id) => document.getElementById(id);
  const stayOnShell = new URLSearchParams(location.search).has("settings");

  const I18N = {
    zh: {
      title: "检测站",
      subtitle: "在 Magpie 里用本地检测站报告中心检测模型真伪",
      openWorkbench: "打开检测工作台",
      connHeading: "连接信息",
      serviceAddr: "本地工作台地址",
      stationAddr: "检测站报告中心",
      gatewayAddr: "Magpie 网关",
      settingsHeading: "工作台端口与地址",
      portLabel: "工作台端口（1024–65535，默认 43882）",
      stationLabel: "检测站报告中心地址",
      gatewayLabel: "Magpie 网关地址",
      saveOptions: "保存设置",
      randomPort: "端口被占？随机换一个",
      optionsHint: "这些是插件启动选项；在工作台“设置”里保存的地址会覆盖这里的地址。需要先启动检测站报告中心。",
      sourceCode: "源码",
      stationLink: "检测站项目 ↗",
      noticeHeading: "说明",
      noticeText: "本插件把本地检测站报告中心接进 Magpie：在页面里选择 Magpie 提供商/模型（或外部接口），勾选检测项目后发起检测，并查看进度与报告；同时通过 MCP 工具让 Agent 也能发起检测。检测会发送真实请求并消耗模型额度；本插件不读取也不保存 Magpie 的 Key。",
      invalidPort: "端口必须是 1024–65535 之间的整数。",
      invalidUrl: "地址必须是合法的 http/https URL。",
      saving: "正在保存…",
      saved: "已保存设置。",
      savedReload: "已保存。修改工作台端口后需要重载插件才生效：在 Magpie 插件里关闭再开启本插件，或重启 Magpie。",
      saveFailed: "保存失败（选项每秒最多保存一次），请稍后重试。",
      checkingService: "正在检查本地工作台…",
      waitingService: "正在等待本地工作台启动…",
      portInUseOther: "当前端口被其他程序占用，请换一个端口保存后重载插件。",
      serviceNotRunning: "未检测到检测站工作台服务（端口被占或服务未启动）。稍后重试，或在下方换端口 / 重启插件。",
      remoteUnsupported: "当前通过远程 Magpie 使用，未提供本地服务代理地址。",
    },
    en: {
      title: "Detection Station",
      subtitle: "Run Detection Station checks on models behind Magpie",
      openWorkbench: "Open workbench",
      connHeading: "Connection",
      serviceAddr: "Local workbench",
      stationAddr: "Detection Station",
      gatewayAddr: "Magpie gateway",
      settingsHeading: "Workbench port & addresses",
      portLabel: "Workbench port (1024–65535, default 43882)",
      stationLabel: "Detection Station URL",
      gatewayLabel: "Magpie gateway URL",
      saveOptions: "Save settings",
      randomPort: "Port busy? Pick random",
      optionsHint: "These are plugin startup options; addresses saved in the workbench Settings override them. Start Detection Station first.",
      sourceCode: "Source",
      stationLink: "Detection Station project ↗",
      noticeHeading: "Note",
      noticeText: "This plugin brings the local Detection Station into Magpie: pick a Magpie provider/model (or an external endpoint), choose checks and run detections, watch progress and read reports; it also exposes detection as MCP tools for agents. Detections send real requests and spend provider quota; the plugin never reads or stores Magpie API keys.",
      invalidPort: "Port must be an integer between 1024 and 65535.",
      invalidUrl: "Address must be a valid http/https URL.",
      saving: "Saving…",
      saved: "Settings saved.",
      savedReload: "Saved. A new workbench port takes effect after the plugin is reloaded: toggle it off and on in Magpie, or restart Magpie.",
      saveFailed: "Save failed (options are throttled to once per second).",
      checkingService: "Checking local workbench…",
      waitingService: "Waiting for the local workbench…",
      portInUseOther: "This port is used by another program. Pick another port, save and reload the plugin.",
      serviceNotRunning: "Workbench service did not answer on this port. Retry shortly, pick another port below, or toggle the plugin in Magpie.",
      remoteUnsupported: "Remote Magpie did not provide a proxied service URL.",
    },
  };

  let lang = "zh";
  let dark = false;
  let savedOptions = {};
  let requestedProvider = { id: "", name: "" };
  let navRunId = 0;

  function pickLang(raw) {
    return String(raw || "").toLowerCase().startsWith("zh") ? "zh" : "en";
  }

  function isLoopbackHost(host) {
    const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
    return !h || h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h);
  }

  function resolveProxyServiceUrl() {
    const injected = window.magpie?.service;
    if (typeof injected !== "string" || !injected.trim()) return "";
    try {
      const url = new URL(injected.trim(), location.href);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      if (!url.pathname.includes("_magpie/service")) return "";
      if (!url.pathname.endsWith("/")) url.pathname += "/";
      return url.href;
    } catch {
      return "";
    }
  }

  function resolveDirectServiceBaseUrl() {
    const savedPort = Number(savedOptions?.port);
    const port = Number.isInteger(savedPort) && savedPort >= 1024 && savedPort <= 65535 ? savedPort : DEFAULT_PORT;
    const injected = window.magpie?.service;
    if (typeof injected === "string" && injected.trim()) {
      try {
        const url = new URL(injected.trim(), location.href);
        if (
          (url.protocol === "http:" || url.protocol === "https:") &&
          !url.pathname.includes("_magpie/service") &&
          isLoopbackHost(url.hostname)
        ) {
          url.port = String(port);
          return url.origin;
        }
      } catch {
        // fall through
      }
    }
    return `http://127.0.0.1:${port}`;
  }

  function serviceBaseUrl() {
    const proxy = resolveProxyServiceUrl();
    return proxy ? proxy.replace(/\/+$/, "") : resolveDirectServiceBaseUrl();
  }

  async function verifyPluginService(baseUrl) {
    let cspBlocked = false;
    const onViolation = (event) => {
      const dir = String(event.effectiveDirective || event.violatedDirective || "").toLowerCase();
      if (dir.includes("connect-src") || dir.includes("default-src")) cspBlocked = true;
    };
    window.addEventListener("securitypolicyviolation", onViolation, true);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1800);
    try {
      const res = await fetch(`${baseUrl}/api/identity`, { method: "GET", cache: "no-store", signal: ctrl.signal });
      if (!res.ok) return { status: "other" };
      const data = await res.json().catch(() => null);
      if (data && data.plugin === EXPECTED_PLUGIN && data.signature === EXPECTED_SIGNATURE) return { status: "ok" };
      return { status: "other" };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { status: cspBlocked ? "csp_blocked" : "unreachable" };
    } finally {
      clearTimeout(timer);
      window.removeEventListener("securitypolicyviolation", onViolation, true);
    }
  }

  function probePluginImage(baseUrl, timeoutMs = 1500) {
    return new Promise((resolve) => {
      let settled = false;
      let cspBlocked = false;
      const img = new Image();
      const finish = (status) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener("securitypolicyviolation", onViolation, true);
        img.onload = null;
        img.onerror = null;
        resolve({ status });
      };
      const onViolation = (event) => {
        const dir = String(event.effectiveDirective || event.violatedDirective || "").toLowerCase();
        if (dir.includes("img-src") || dir.includes("default-src")) {
          cspBlocked = true;
          finish("csp_blocked");
        }
      };
      window.addEventListener("securitypolicyviolation", onViolation, true);
      const timer = setTimeout(() => finish(cspBlocked ? "csp_blocked" : "unreachable"), timeoutMs);
      img.onload = () => finish("ok");
      img.onerror = () => setTimeout(() => finish(cspBlocked ? "csp_blocked" : "unreachable"), 80);
      img.src = `${baseUrl}/icon.svg?probe=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    });
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitForLocalService(baseUrl, runId, { maxWaitMs = 12000, intervalMs = 250 } = {}) {
    const deadline = Date.now() + maxWaitMs;
    let imageOnly = false;
    while (runId === navRunId) {
      let probe;
      if (!imageOnly) {
        probe = await verifyPluginService(baseUrl);
        if (probe.status === "csp_blocked") {
          imageOnly = true;
          probe = await probePluginImage(baseUrl);
        }
      } else {
        probe = await probePluginImage(baseUrl);
      }
      if (runId !== navRunId) return { status: "cancelled" };
      if (probe.status === "ok" || probe.status === "other" || probe.status === "csp_blocked") return probe;
      if (Date.now() >= deadline) return probe;
      setStatus("waitingService", false);
      await sleep(intervalMs);
    }
    return { status: "cancelled" };
  }

  function setRequestedProvider(provider) {
    const id = String(provider?.id || "").trim();
    if (!id) return false;
    requestedProvider = { id, name: String(provider?.name || "").trim() };
    return true;
  }

  async function navigateToWorkbench() {
    const runId = ++navRunId;
    const proxyUrl = resolveProxyServiceUrl();
    let target;
    if (proxyUrl) {
      target = new URL(proxyUrl);
    } else {
      if (!isLoopbackHost(location.hostname)) {
        setStatus("remoteUnsupported", true);
        return;
      }
      const base = resolveDirectServiceBaseUrl();
      setStatus("checkingService", false);
      const probe = await waitForLocalService(base, runId);
      if (runId !== navRunId || probe.status === "cancelled") return;
      if (probe.status === "other") {
        setStatus("portInUseOther", true);
        return;
      }
      if (probe.status === "unreachable") {
        setStatus("serviceNotRunning", true);
        return;
      }
      target = new URL("/", base);
    }
    target.searchParams.set("lang", lang);
    target.searchParams.set("theme", dark ? "dark" : "light");
    if (requestedProvider.id) target.searchParams.set("provider", requestedProvider.id);
    location.assign(target.href);
    setTimeout(() => setStatus("serviceNotRunning", true), 5000);
  }

  function applyTexts() {
    const dict = I18N[lang] || I18N.en;
    document.documentElement.lang = lang;
    document.querySelectorAll("[data-t]").forEach((el) => {
      if (dict[el.dataset.t]) el.textContent = dict[el.dataset.t];
    });
    $("service-url").textContent = serviceBaseUrl();
    const station = savedOptions.stationUrl || DEFAULT_STATION;
    const gateway = savedOptions.gatewayUrl || DEFAULT_GATEWAY;
    $("station-url").textContent = station;
    $("gateway-url").textContent = gateway;
    // Do not clobber what the user is currently typing when a theme change or
    // a background refresh re-applies labels.
    const setField = (id, value) => {
      const el = $(id);
      if (el && el !== document.activeElement) el.value = value;
    };
    setField("station-input", station);
    setField("gateway-input", gateway);
    setField("port-input", String(savedOptions.port ?? DEFAULT_PORT));
  }

  function setStatus(key, isError = false) {
    const dict = I18N[lang] || I18N.en;
    const el = $("status");
    el.textContent = dict[key] || key;
    el.dataset.error = String(isError);
    el.hidden = false;
  }

  function normalizeUrl(raw) {
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      return url.origin;
    } catch {
      return "";
    }
  }

  async function saveOptions() {
    const port = Number($("port-input").value.trim() || DEFAULT_PORT);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      setStatus("invalidPort", true);
      return;
    }
    const stationUrl = normalizeUrl($("station-input").value.trim() || DEFAULT_STATION);
    const gatewayUrl = normalizeUrl($("gateway-input").value.trim() || DEFAULT_GATEWAY);
    if (!stationUrl || !gatewayUrl) {
      setStatus("invalidUrl", true);
      return;
    }
    $("save-options").disabled = true;
    setStatus("saving", false);
    try {
      const previousPort = Number(savedOptions?.port);
      const previous = Number.isInteger(previousPort) && previousPort >= 1024 && previousPort <= 65535 ? previousPort : DEFAULT_PORT;
      const current = (await magpie.options.get()) || {};
      const updated = await magpie.options.set({ ...current, port, stationUrl, gatewayUrl });
      savedOptions = { ...current, ...(updated && typeof updated === "object" ? updated : {}), port, stationUrl, gatewayUrl };
      applyTexts();
      setStatus(port !== previous ? "savedReload" : "saved", false);
    } catch {
      setStatus("saveFailed", true);
    } finally {
      $("save-options").disabled = false;
    }
  }

  $("open-workbench").addEventListener("click", navigateToWorkbench);
  $("settings-form").addEventListener("submit", (event) => event.preventDefault());
  $("save-options").addEventListener("click", saveOptions);
  $("random-port").addEventListener("click", async () => {
    $("port-input").value = String(34000 + Math.floor(Math.random() * 15000));
    await saveOptions();
  });

  (async () => {
    try {
      const theme = await magpie.ready;
      lang = pickLang(theme?.lang || navigator.language);
      dark = Boolean(theme?.dark);
      magpie.onTheme?.((next) => {
        lang = pickLang(next?.lang || navigator.language);
        dark = Boolean(next?.dark);
        applyTexts();
      });
      if (window.magpie?.context?.provider) setRequestedProvider(window.magpie.context.provider);
      window.magpie?.onAction?.((action) => {
        if (setRequestedProvider(action?.provider)) navigateToWorkbench();
      });
      savedOptions = (await magpie.options.get()) || {};
      applyTexts();
      if (stayOnShell) return;
      await navigateToWorkbench();
    } catch {
      setStatus("serviceNotRunning", true);
    }
  })();
})();
