// Loopback workbench service for the Detection Station plugin.
// Serves the workbench page and a small same-origin API that talks to the
// local Detection Station (:8795) and Magpie gateway (:3425). Binds 127.0.0.1
// only; API calls need the per-start token embedded in the served HTML.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_GATEWAY_URL,
  DEFAULT_PORT,
  DEFAULT_STATION_URL,
  PLUGIN_ID,
  PLUGIN_SIGNATURE,
  PLUGIN_VERSION,
  parsePort,
  resolveConfig,
  sanitizeHttpUrl,
  saveStoredSettings,
} from "./config.mjs";
import { fetchGatewayCatalog } from "./magpie.mjs";
import { autoStartEngine, cancelInstall, engineStatus, installEngine, startEngine, stopEngineForShutdown } from "./engine.mjs";
import {
  StationError,
  cancelDetect,
  markReportMeta,
  startDetect,
  stationDetail,
  stationHealth,
  stationProjects,
  stationReportsSummary,
  stationStatus,
  stationSupport,
} from "./station.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const UI_DIR = join(ROOT, "ui");
const PAGE_DIR = join(ROOT, "page");
export const TOKEN_HEADER = "x-ds-token";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

export function hostOK(req, port) {
  if (!port) return false;
  const host = String(req.headers.get("host") ?? "").toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function parseHttpOrigin(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (trimmed !== url.origin) return null;
    return url;
  } catch {
    return null;
  }
}

export function originOK(req, port, gatewayUrl = "") {
  const origin = req.headers.get("origin");
  if (origin === null || origin === "null") return true;
  if (port && (origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`)) return true;
  const originUrl = parseHttpOrigin(origin);
  if (!originUrl) return false;

  const gateway = sanitizeHttpUrl(gatewayUrl, { originOnly: true });
  if (gateway) {
    try {
      const gw = new URL(gateway);
      if (originUrl.origin === gw.origin) return true;
      if (
        gw.protocol === "http:" &&
        originUrl.protocol === "http:" &&
        isLoopbackHostname(gw.hostname) &&
        isLoopbackHostname(originUrl.hostname) &&
        (originUrl.port || "80") === (gw.port || "80")
      ) {
        return true;
      }
    } catch {
      // ignore invalid gateway URL
    }
  }

  const secFetchSite = String(req.headers.get("sec-fetch-site") ?? "").toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") return false;
  if (secFetchSite === "same-origin") {
    const referer = String(req.headers.get("referer") ?? "").trim();
    if (referer) {
      try {
        const refUrl = new URL(referer);
        if (refUrl.origin === originUrl.origin && refUrl.pathname.includes("/_magpie/service/")) {
          return true;
        }
      } catch {
        // ignore malformed referer
      }
    }
  }
  return false;
}

function identityOriginOK(req, port, gatewayUrl = "") {
  if (originOK(req, port, gatewayUrl)) return true;
  const origin = String(req.headers.get("origin") ?? "");
  if (origin === "http://wails.localhost" || origin === "https://wails.localhost" || origin === "wails://localhost") {
    return true;
  }
  return /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin);
}

function buildWorkbenchCsp(gatewayUrl) {
  const ancestors = [
    "'self'",
    "http://wails.localhost",
    "https://wails.localhost",
    "wails://localhost",
    "http://127.0.0.1:*",
    "http://localhost:*",
  ];
  const gateway = sanitizeHttpUrl(gatewayUrl, { originOnly: true });
  if (gateway) {
    try {
      const gw = new URL(gateway);
      if ((gw.protocol === "http:" || gw.protocol === "https:") && isLoopbackHostname(gw.hostname) && !ancestors.includes(gw.origin)) {
        ancestors.push(gw.origin);
      }
    } catch {
      // ignore
    }
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${ancestors.join(" ")}`,
  ].join("; ");
}

function corsHeaders(req) {
  if (req.headers.get("origin") !== "null") return {};
  return {
    "access-control-allow-origin": "null",
    "access-control-allow-headers": `${TOKEN_HEADER}, content-type`,
    "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
    vary: "Origin",
  };
}

function identityCorsHeaders(req, port, gatewayUrl = "") {
  const origin = req.headers.get("origin");
  if (!origin || !identityOriginOK(req, port, gatewayUrl)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, OPTIONS",
    vary: "Origin",
  };
}

async function readJsonBody(req, limit = 1024 * 1024) {
  const length = Number(req.headers.get("content-length") || 0);
  if (Number.isFinite(length) && length > limit) throw new HttpError(413, "请求体过大");
  const text = await req.text();
  if (!text) return {};
  if (text.length > limit) throw new HttpError(413, "请求体过大");
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not object");
    return data;
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON 对象");
  }
}

async function gatewayProbe(config) {
  const gateway = sanitizeHttpUrl(config.gatewayUrl, { originOnly: true });
  if (!gateway) return { online: false, url: config.gatewayUrl, error: "网关地址无效" };
  const headers = { accept: "application/json" };
  if (config.gatewayKey) headers.authorization = `Bearer ${config.gatewayKey}`;
  try {
    const res = await fetch(`${gateway}/v1/models`, { headers, signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { online: false, url: gateway, error: `HTTP ${res.status}` };
    const data = await res.json().catch(() => null);
    const count = Array.isArray(data?.data) ? data.data.length : 0;
    return { online: true, url: gateway, modelCount: count };
  } catch (err) {
    return { online: false, url: gateway, error: err?.message || String(err) };
  }
}

function readAsset(name, dir = UI_DIR) {
  return readFileSync(join(dir, name), "utf8");
}

export function createLoopbackService({ port = DEFAULT_PORT, getOptions = () => ({}), token = randomBytes(24).toString("hex") } = {}) {
  let bunServer = null;

  function tokenOK(req) {
    const got = Buffer.from(String(req.headers.get(TOKEN_HEADER) ?? ""));
    const want = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  }

  function json(req, data, status = 200) {
    return Response.json(data, {
      status,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...corsHeaders(req),
      },
    });
  }

  function renderWorkbenchHtml() {
    const template = readAsset("workbench.html");
    return template.replace("__DS_TOKEN__", token);
  }

  async function handleApi(req, url, activePort, config) {
    const path = url.pathname;
    if (req.method === "GET" && path === "/api/health") {
      const [stationResult, gateway] = await Promise.all([
        stationHealth(config)
          .then((h) => ({
            online: Boolean(h?.ok),
            url: config.stationUrl,
            health: {
              ok: Boolean(h?.ok),
              port: h?.port ?? null,
              loopbackOnly: h?.loopbackOnly ?? null,
              tokenRequired: h?.tokenRequired ?? null,
            },
          }))
          .catch((err) => ({ online: false, url: config.stationUrl, error: err?.message || String(err) })),
        gatewayProbe(config),
      ]);
      return json(req, {
        ok: true,
        version: PLUGIN_VERSION,
        config: { stationUrl: config.stationUrl, gatewayUrl: config.gatewayUrl },
        station: stationResult,
        gateway,
        engine: engineStatus(config),
      });
    }

    if (req.method === "GET" && path === "/api/engine") {
      return json(req, { ok: true, engine: engineStatus(config) });
    }

    if (req.method === "POST" && path === "/api/engine/install") {
      const body = await readJsonBody(req);
      const status = engineStatus(config);
      if (!status.supported) throw new HttpError(400, "一键安装检测引擎目前仅支持 Windows x64；当前系统请手动准备检测站报告中心并填写地址");
      if (!status.managed) throw new HttpError(400, "当前检测站地址不是本机回环地址，无法安装/启动本地引擎；请先在设置里改为 http://127.0.0.1:8795");
      installEngine(config, { reinstall: Boolean(body.reinstall) }).catch(() => {});
      return json(req, { ok: true, engine: engineStatus(config) });
    }

    if (req.method === "POST" && path === "/api/engine/start") {
      const status = engineStatus(config);
      if (!status.managed) throw new HttpError(400, "当前检测站地址不是本机回环地址，无法启动本地检测引擎");
      if (!status.installed) throw new HttpError(400, "检测引擎尚未安装，请先点击“一键安装并启动”");
      startEngine(config).catch(() => {});
      return json(req, { ok: true, engine: engineStatus(config) });
    }

    if (req.method === "POST" && path === "/api/engine/cancel") {
      cancelInstall();
      return json(req, { ok: true, engine: engineStatus(config) });
    }

    if (req.method === "GET" && path === "/api/catalog") {
      try {
        return json(req, await fetchGatewayCatalog(config));
      } catch (err) {
        return json(req, { ok: false, error: err?.message || String(err) }, 502);
      }
    }

    if (req.method === "GET" && path === "/api/projects") {
      return json(req, await stationProjects(config));
    }

    if (req.method === "GET" && path === "/api/support") {
      const model = url.searchParams.get("model") || "";
      return json(req, await stationSupport(config, model));
    }

    if (req.method === "GET" && path === "/api/reports") {
      const flag = url.searchParams.get("flag") || "active";
      const limit = url.searchParams.get("limit") || "30";
      return json(req, await stationReportsSummary(config, {
        flag,
        limit,
        project: url.searchParams.get("project") || "",
        query: url.searchParams.get("query") || "",
        verdict: url.searchParams.get("verdict") || "",
      }));
    }

    if (req.method === "GET" && path === "/api/report") {
      const id = url.searchParams.get("id") || "";
      if (!id) throw new HttpError(400, "缺少报告 id");
      return json(req, await stationDetail(config, id));
    }

    if (req.method === "POST" && path === "/api/meta") {
      const body = await readJsonBody(req);
      const res = await markReportMeta(config, body);
      if (res?.ok === false) throw new HttpError(400, res.error || "保存标记失败");
      return json(req, res);
    }

    if (req.method === "POST" && path === "/api/detect/start") {
      const body = await readJsonBody(req);
      const res = await startDetect(config, body);
      return json(req, res);
    }

    if (req.method === "GET" && path === "/api/detect/status") {
      const id = url.searchParams.get("id") || "";
      return json(req, await stationStatus(config, id));
    }

    if (req.method === "POST" && path === "/api/detect/cancel") {
      const body = await readJsonBody(req);
      const res = await cancelDetect(config, String(body.id ?? "").trim());
      if (res?.ok === false) throw new HttpError(400, res.error || "停止检测失败");
      return json(req, res);
    }

    if (req.method === "GET" && path === "/api/settings") {
      return json(req, {
        ok: true,
        version: PLUGIN_VERSION,
        config: { stationUrl: config.stationUrl, gatewayUrl: config.gatewayUrl },
      });
    }

    if ((req.method === "PUT" || req.method === "POST") && path === "/api/settings") {
      const body = await readJsonBody(req);
      const patch = {};
      if (body.stationUrl !== undefined) {
        const stationUrl = sanitizeHttpUrl(body.stationUrl, { originOnly: true });
        if (!stationUrl) throw new HttpError(400, "检测站地址必须是合法的 http/https 地址");
        patch.stationUrl = stationUrl;
      }
      if (body.gatewayUrl !== undefined) {
        const gatewayUrl = sanitizeHttpUrl(body.gatewayUrl, { originOnly: true });
        if (!gatewayUrl) throw new HttpError(400, "Magpie 网关地址必须是合法的 http/https 地址");
        patch.gatewayUrl = gatewayUrl;
      }
      if (!Object.keys(patch).length) throw new HttpError(400, "没有可保存的设置");
      saveStoredSettings(patch);
      const next = resolveConfig(getOptions());
      return json(req, {
        ok: true,
        version: PLUGIN_VERSION,
        config: { stationUrl: next.stationUrl, gatewayUrl: next.gatewayUrl },
      });
    }

    return json(req, { ok: false, error: "not found" }, 404);
  }

  async function handle(req) {
    const activePort = bunServer?.port ?? port;
    if (!hostOK(req, activePort)) {
      return new Response("Forbidden", { status: 403 });
    }
    const url = new URL(req.url);
    const { pathname } = url;
    const config = resolveConfig(getOptions());
    const activeGatewayUrl = config.gatewayUrl;

    if (req.method === "OPTIONS") {
      if (pathname === "/api/identity") {
        if (!identityOriginOK(req, activePort, activeGatewayUrl)) return new Response("Forbidden", { status: 403 });
        return new Response(null, { status: 204, headers: identityCorsHeaders(req, activePort, activeGatewayUrl) });
      }
      if (!originOK(req, activePort, activeGatewayUrl)) return new Response("Forbidden", { status: 403 });
      return new Response(null, { status: 204, headers: corsHeaders(req) });
    }

    if (req.method === "GET" && (pathname === "/" || pathname === "/workbench")) {
      return new Response(renderWorkbenchHtml(), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-security-policy": buildWorkbenchCsp(activeGatewayUrl),
        },
      });
    }
    if (req.method === "GET" && pathname === "/workbench.css") {
      return new Response(readAsset("workbench.css"), {
        headers: {
          "content-type": "text/css; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (req.method === "GET" && pathname === "/workbench.js") {
      return new Response(readAsset("workbench.js"), {
        headers: {
          ...corsHeaders(req),
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (req.method === "GET" && pathname === "/report-view.js") {
      return new Response(readAsset("report-view.js"), {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (req.method === "GET" && (pathname === "/icon.svg" || pathname === "/favicon.svg")) {
      return new Response(readAsset("icon.svg", PAGE_DIR), {
        headers: {
          "content-type": "image/svg+xml; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (req.method === "GET" && pathname === "/favicon.ico") {
      return new Response(null, { status: 204, headers: { "cache-control": "public, max-age=3600" } });
    }

    if (req.method === "GET" && pathname === "/api/identity") {
      if (!identityOriginOK(req, activePort, activeGatewayUrl)) return new Response("Forbidden", { status: 403 });
      return Response.json(
        {
          ok: true,
          plugin: PLUGIN_ID,
          signature: PLUGIN_SIGNATURE,
          version: PLUGIN_VERSION,
          port: activePort,
        },
        {
          status: 200,
          headers: {
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            ...identityCorsHeaders(req, activePort, activeGatewayUrl),
          },
        },
      );
    }

    if (pathname.startsWith("/api/")) {
      if (!tokenOK(req)) {
        return json(req, { ok: false, error: "Unauthorized: missing or invalid plugin token" }, 401);
      }
      if (!originOK(req, activePort, activeGatewayUrl)) {
        return json(req, { ok: false, error: "Origin forbidden" }, 403);
      }
      try {
        return await handleApi(req, url, activePort, config);
      } catch (err) {
        if (err instanceof HttpError) return json(req, { ok: false, error: err.message }, err.status);
        if (err instanceof StationError) return json(req, { ok: false, error: err.message }, 502);
        console.error("[detection-station] api error:", err?.stack || err);
        return json(req, { ok: false, error: err?.message || String(err) }, 500);
      }
    }

    return new Response("Not found", { status: 404 });
  }

  function start(bindPort = port) {
    if (bunServer) return bunServer;
    bunServer = Bun.serve({
      hostname: "127.0.0.1",
      port: bindPort,
      idleTimeout: 120,
      fetch: handle,
    });
    return bunServer;
  }

  function stop() {
    if (bunServer) {
      bunServer.stop(true);
      bunServer = null;
    }
  }

  return {
    start,
    stop,
    handle,
    get port() {
      return bunServer?.port ?? null;
    },
    get token() {
      return token;
    },
  };
}

// ---------------------------------------------------------------------------
// Plugin lifecycle: one loopback service per plugin host process. If Magpie's
// host reload briefly overlaps an old instance, retry in the background until
// the configured port is free instead of failing permanently.

const RETRY_INTERVAL_MS = 600;
const RETRY_WINDOW_MS = 5 * 60 * 1000;

let active = null; // { service, options, port }
let retryTimer = null;
let generation = 0;
let exitHooksBound = false;

function bindExitHooks() {
  if (exitHooksBound) return;
  exitHooksBound = true;
  const cleanup = () => {
    stopPluginServer();
    stopEngineForShutdown();
  };
  try {
    process.once("SIGTERM", cleanup);
    process.once("SIGINT", cleanup);
    process.once("beforeExit", cleanup);
  } catch {
    // ignore
  }
}

export function stopPluginServer() {
  generation += 1;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (active) {
    try {
      active.service.stop();
    } catch {
      // ignore
    }
    active = null;
  }
}

export function getPluginServiceInfo() {
  if (!active) return null;
  return { port: active.service.port ?? active.port, token: active.service.token };
}

export function startPluginServer(_input, options = {}) {
  bindExitHooks();
  const opts = options && typeof options === "object" ? options : {};
  const configuredPort = parsePort(opts.port) ?? DEFAULT_PORT;
  stopPluginServer();
  const gen = generation;
  const startedAt = Date.now();
  let warned = false;

  const attempt = (port) => {
    if (gen !== generation) return;
    const service = createLoopbackService({ port, getOptions: () => active?.options ?? opts });
    try {
      service.start(port);
      active = { service, options: opts, port: service.port ?? port };
      console.log(`[detection-station] workbench listening on http://127.0.0.1:${active.port}`);
      // First-run convenience: if the portable engine is already installed and
      // the station is not answering, bring it up without waiting for a click.
      setTimeout(() => {
        try {
          const current = resolveConfig(active?.options ?? opts);
          autoStartEngine(current).catch(() => {});
        } catch {
          // ignore
        }
      }, 600).unref?.();
    } catch (err) {
      if (!warned) {
        warned = true;
        console.error(`[detection-station] port ${port} unavailable (${err?.message || err}); retrying in background`);
      }
      if (Date.now() - startedAt > RETRY_WINDOW_MS) {
        console.error(`[detection-station] giving up on port ${port}; pick another port in plugin options`);
        return;
      }
      retryTimer = setTimeout(() => {
        retryTimer = null;
        attempt(port);
      }, RETRY_INTERVAL_MS);
    }
  };
  attempt(configuredPort);
}

export const _internal = {
  hostOK,
  originOK,
  identityOriginOK,
  buildWorkbenchCsp,
  DEFAULT_STATION_URL,
  DEFAULT_GATEWAY_URL,
};
