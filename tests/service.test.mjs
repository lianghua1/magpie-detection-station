import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _internal as serverInternal, createLoopbackService } from "../lib/server.mjs";
import { startFakeGateway, startFakeStation } from "./helpers.mjs";

let originalDataDir;
let currentTempDir;

beforeEach(() => {
  originalDataDir = process.env.MAGPIE_PLUGIN_DATA_DIR;
  currentTempDir = mkdtempSync(join(tmpdir(), "magpie-ds-service-"));
  process.env.MAGPIE_PLUGIN_DATA_DIR = currentTempDir;
});

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.MAGPIE_PLUGIN_DATA_DIR;
  else process.env.MAGPIE_PLUGIN_DATA_DIR = originalDataDir;
  try {
    rmSync(currentTempDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup
  }
});

function startService(options = {}, token = "test-token") {
  const service = createLoopbackService({ port: 0, getOptions: () => options, token });
  service.start(0);
  return { service, base: `http://127.0.0.1:${service.port}` };
}

function authHeaders(token = "test-token", extra = {}) {
  return { "x-ds-token": token, ...extra };
}

describe("loopback workbench service", () => {
  test("serves workbench HTML, static assets and identity", async () => {
    const { service, base } = startService({ stationUrl: "http://127.0.0.1:1", gatewayUrl: "http://127.0.0.1:2" });
    try {
      const htmlRes = await fetch(`${base}/`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      const csp = htmlRes.headers.get("content-security-policy") || "";
      expect(csp).toContain("frame-ancestors");
      expect(csp).toContain("connect-src 'self'");
      const html = await htmlRes.text();
      expect(html).toContain('name="ds-token" content="test-token"');
      expect(html).not.toContain("__DS_TOKEN__");

      for (const [path, type] of [["/workbench.js", "javascript"], ["/report-view.js", "javascript"], ["/workbench.css", "text/css"], ["/icon.svg", "image/svg+xml"]]) {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain(type);
      }

      const identity = await fetch(`${base}/api/identity`, { headers: { Origin: "http://127.0.0.1:1234" } });
      expect(identity.status).toBe(200);
      expect(identity.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:1234");
      expect(await identity.json()).toMatchObject({
        ok: true,
        plugin: "magpie-detection-station",
        signature: "magpie-detection-station-workbench-v1",
        port: service.port,
      });

      const foreignIdentity = await fetch(`${base}/api/identity`, { headers: { Origin: "http://evil.example" } });
      expect(foreignIdentity.status).toBe(403);
    } finally {
      service.stop();
    }
  });

  test("API requires token and enforces origin checks", async () => {
    const { service, base } = startService({ stationUrl: "http://127.0.0.1:1", gatewayUrl: "http://127.0.0.1:2" });
    try {
      expect((await fetch(`${base}/api/health`)).status).toBe(401);
      expect((await fetch(`${base}/api/health`, { headers: authHeaders("wrong") })).status).toBe(401);

      const ok = await fetch(`${base}/api/health`, { headers: authHeaders() });
      expect(ok.status).toBe(200);
      const health = await ok.json();
      expect(health.ok).toBe(true);
      expect(health.station.online).toBe(false);
      expect(health.gateway.online).toBe(false);

      const badOrigin = await fetch(`${base}/api/health`, { headers: authHeaders("test-token", { Origin: "http://evil.example" }) });
      expect(badOrigin.status).toBe(403);

      const nullOrigin = await fetch(`${base}/api/health`, { headers: authHeaders("test-token", { Origin: "null" }) });
      expect(nullOrigin.status).toBe(200);
      expect(nullOrigin.headers.get("access-control-allow-origin")).toBe("null");

      const preflightBad = await fetch(`${base}/api/health`, {
        method: "OPTIONS",
        headers: { Origin: "http://evil.example", "Access-Control-Request-Headers": "x-ds-token" },
      });
      expect(preflightBad.status).toBe(403);
      const preflightNull = await fetch(`${base}/api/health`, {
        method: "OPTIONS",
        headers: { Origin: "null", "Access-Control-Request-Headers": "x-ds-token" },
      });
      expect(preflightNull.status).toBe(204);
      expect(preflightNull.headers.get("access-control-allow-headers")).toContain("x-ds-token");

      expect(serverInternal.hostOK({ headers: new Headers({ host: `127.0.0.1:${service.port}` }) }, service.port)).toBe(true);
      expect(serverInternal.hostOK({ headers: new Headers({ host: "evil.example" }) }, service.port)).toBe(false);
      expect(serverInternal.originOK({ headers: new Headers({ origin: "http://127.0.0.1:3425" }) }, service.port, "http://127.0.0.1:3425")).toBe(true);
      expect(serverInternal.originOK({ headers: new Headers({ origin: "http://evil.example", "sec-fetch-site": "cross-site" }) }, service.port, "http://127.0.0.1:3425")).toBe(false);
    } finally {
      service.stop();
    }
  });

  test("proxies station and gateway APIs end-to-end", async () => {
    const station = startFakeStation();
    const gateway = startFakeGateway();
    const options = { stationUrl: station.url, gatewayUrl: gateway.url };
    const { service, base } = startService(options);
    const api = async (path, init = {}) => {
      const headers = authHeaders("test-token", { "content-type": "application/json", ...(init.headers || {}) });
      const res = await fetch(`${base}${path}`, { ...init, headers });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    try {
      const health = await api("/api/health");
      expect(health.status).toBe(200);
      expect(health.data.station.online).toBe(true);
      expect(health.data.gateway.online).toBe(true);
      expect(health.data.gateway.modelCount).toBe(3);
      expect(health.data.config).toEqual({ stationUrl: station.url, gatewayUrl: gateway.url });
      expect(health.data.station.health).not.toHaveProperty("root");

      const catalog = await api("/api/catalog");
      expect(catalog.status).toBe(200);
      expect(catalog.data.providers.map((p) => p.id)).toEqual(["acme", "capy"]);
      expect(catalog.data.models.map((m) => m.id)).toEqual(
        expect.arrayContaining(["acme/grok-4.6", "auto/deepseek-v4.1-flash-1214", "capy/claude-sonnet-4-5"]),
      );
      const acme = catalog.data.providers.find((p) => p.id === "acme");
      expect(acme.accounts[0].label).toBe("sk-u…zTi0");
      expect(acme.accounts[0].modelCount).toBe(1);
      expect(acme.models.map((m) => m.id)).toEqual(expect.arrayContaining(["acme/grok-4.6", "auto/deepseek-v4.1-flash-1214"]));

      const projects = await api("/api/projects");
      expect(projects.data.projects.length).toBe(3);

      const support = await api("/api/support?model=acme%2Fgrok-4.6");
      expect(support.data.normalized).toBe("grok-4.6");

      const reports = await api("/api/reports");
      expect(reports.data.reports.map((r) => r.id)).toEqual(["r1", "r3", "r4"]);
      expect(reports.data.counts).toMatchObject({ total: 4, active: 3, reviewed: 1, ignore: 1 });

      const byVerdict = await api("/api/reports?flag=all&verdict=warn");
      expect(byVerdict.data.reports.map((r) => r.id)).toEqual(["r3"]);
      expect(byVerdict.data.total).toBe(1);
      const paged = await api("/api/reports?flag=all&limit=250");
      expect(paged.data.limit).toBe(250);
      expect(paged.data.reports.length).toBe(4);

      const detail = await api("/api/report?id=r1");
      expect(detail.status).toBe(200);
      expect(detail.data.raw).toContain("Grok 真实指纹");

      const meta = await api("/api/meta", { method: "POST", body: JSON.stringify({ id: "r1", flag: "ignore" }) });
      expect(meta.status).toBe(200);
      expect(meta.data.meta.flag).toBe("ignore");
      expect(station.state.calls.meta.at(-1)).toEqual({ id: "r1", flag: "ignore", note: "" });
      const reportsAfterFlag = await api("/api/reports");
      expect(reportsAfterFlag.data.reports.map((r) => r.id)).toEqual(["r3", "r4"]);

      const metaNote = await api("/api/meta", { method: "POST", body: JSON.stringify({ id: "r1", flag: "ignore", note: "误报，备注保留" }) });
      expect(metaNote.data.meta.note).toBe("误报，备注保留");
      const metaPreserved = await api("/api/meta", { method: "POST", body: JSON.stringify({ id: "r1", flag: "reviewed" }) });
      expect(metaPreserved.data.meta.note).toBe("误报，备注保留");

      const started = await api("/api/detect/start", {
        method: "POST",
        body: JSON.stringify({ source: "magpie", model: "acme/grok-4.6", projects: ["veridrop"] }),
      });
      expect(started.status).toBe(200);
      expect(started.data.state.id).toBe("run-test-1");
      expect(JSON.stringify(started.data)).not.toContain("apiKey");
      expect(station.state.calls.start.at(-1)).toMatchObject({
        baseUrl: `${gateway.url}/v1`,
        apiKey: "magpie-local",
        model: "acme/grok-4.6",
        claimedModel: "grok-4.6",
        projects: ["veridrop"],
      });

      const status = await api("/api/detect/status?id=run-test-1");
      expect(status.data.state.status).toBe("running");
      const cancel = await api("/api/detect/cancel", { method: "POST", body: JSON.stringify({ id: "run-test-1" }) });
      expect(cancel.data.ok).toBe(true);
      const statusAfter = await api("/api/detect/status");
      expect(statusAfter.data.state.status).toBe("cancelled");

      const missing = await api("/api/report?id=missing");
      expect(missing.status).toBe(502);
      expect(missing.data.ok).toBe(false);

      const badJson = await fetch(`${base}/api/detect/start`, {
        method: "POST",
        headers: authHeaders("test-token", { "content-type": "application/json" }),
        body: "{not json",
      });
      expect(badJson.status).toBe(400);
    } finally {
      service.stop();
      station.close();
      gateway.close();
    }
  });

  test("settings API validates and persists loopback addresses", async () => {
    const station = startFakeStation();
    const gateway = startFakeGateway();
    const { service, base } = startService({ stationUrl: "http://127.0.0.1:1", gatewayUrl: "http://127.0.0.1:2" });
    const api = async (path, init = {}) => {
      const res = await fetch(`${base}${path}`, {
        ...init,
        headers: authHeaders("test-token", { "content-type": "application/json", ...(init.headers || {}) }),
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    try {
      const bad = await api("/api/settings", { method: "PUT", body: JSON.stringify({ stationUrl: "ftp://bad", gatewayUrl: gateway.url }) });
      expect(bad.status).toBe(400);
      expect(bad.data.ok).toBe(false);

      const saved = await api("/api/settings", { method: "PUT", body: JSON.stringify({ stationUrl: `${station.url}/ignored`, gatewayUrl: `${gateway.url}/ignored` }) });
      expect(saved.status).toBe(200);
      expect(saved.data.config).toEqual({ stationUrl: station.url, gatewayUrl: gateway.url });
      const file = JSON.parse(readFileSync(join(currentTempDir, "settings.json"), "utf8"));
      expect(file).toEqual({ stationUrl: station.url, gatewayUrl: gateway.url });

      const got = await api("/api/settings");
      expect(got.data.config).toEqual({ stationUrl: station.url, gatewayUrl: gateway.url });
      const health = await api("/api/health");
      expect(health.data.station.online).toBe(true);
      expect(health.data.gateway.online).toBe(true);
    } finally {
      service.stop();
      station.close();
      gateway.close();
    }
  });

  test("stop releases the port for a restarted host", async () => {
    const { service, base } = startService({ stationUrl: "http://127.0.0.1:1", gatewayUrl: "http://127.0.0.1:2" });
    const port = service.port;
    expect((await fetch(`${base}/api/identity`)).status).toBe(200);
    service.stop();
    await expect(fetch(`${base}/api/identity`, { signal: AbortSignal.timeout(800) })).rejects.toThrow();
    const next = createLoopbackService({ port, getOptions: () => ({}), token: "next-token" });
    next.start(port);
    try {
      expect(next.port).toBe(port);
      expect((await fetch(`${base}/api/identity`)).status).toBe(200);
    } finally {
      next.stop();
    }
  });

  test("browser scripts parse as classic scripts", () => {
    for (const file of ["ui/workbench.js", "ui/report-view.js", "page/app.js"]) {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      expect(() => new Function(source)).not.toThrow();
    }
  });
});
