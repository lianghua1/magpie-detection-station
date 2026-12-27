import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_GATEWAY_URL,
  DEFAULT_STATION_URL,
  parsePort,
  pluginDataDir,
  resolveConfig,
  sanitizeHttpUrl,
  saveStoredSettings,
} from "../lib/config.mjs";
import {
  StationError,
  bareModel,
  buildDetectPayload,
  compactState,
  describeDetectState,
  markReportMeta,
  normalizeFlag,
  normalizeMode,
  normalizeProtocol,
  startDetect,
  stationHealth,
  stationReportsSummary,
} from "../lib/station.mjs";
import { buildTools } from "../lib/tools.mjs";
import { startFakeGateway, startFakeStation } from "./helpers.mjs";

let originalDataDir;
let currentTempDir;

beforeEach(() => {
  originalDataDir = process.env.MAGPIE_PLUGIN_DATA_DIR;
  currentTempDir = mkdtempSync(join(tmpdir(), "magpie-ds-test-"));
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

describe("config helpers", () => {
  test("sanitizeHttpUrl accepts http/https and rejects unsafe URLs", () => {
    expect(sanitizeHttpUrl("http://127.0.0.1:8795/")).toBe("http://127.0.0.1:8795");
    expect(sanitizeHttpUrl("https://example.com/api/v1/")).toBe("https://example.com/api/v1");
    expect(sanitizeHttpUrl("https://example.com/api/v1", { originOnly: true })).toBe("https://example.com");
    expect(sanitizeHttpUrl("ftp://example.com")).toBe("");
    expect(sanitizeHttpUrl("http://user:pass@example.com")).toBe("");
    expect(sanitizeHttpUrl("javascript:alert(1)")).toBe("");
    expect(sanitizeHttpUrl("")).toBe("");
  });

  test("parsePort only accepts integers 1024..65535", () => {
    expect(parsePort(43882)).toBe(43882);
    expect(parsePort("43882")).toBe(43882);
    expect(parsePort(80)).toBeNull();
    expect(parsePort("abc")).toBeNull();
    expect(parsePort(43882.5)).toBeNull();
    expect(parsePort(70000)).toBeNull();
    expect(parsePort(undefined, 43882)).toBe(43882);
  });

  test("resolveConfig layers stored settings over plugin options over defaults", () => {
    expect(pluginDataDir()).toBe(currentTempDir);
    expect(resolveConfig()).toMatchObject({
      stationUrl: DEFAULT_STATION_URL,
      gatewayUrl: DEFAULT_GATEWAY_URL,
      stationToken: "",
      gatewayKey: "",
    });
    expect(resolveConfig({ stationUrl: "http://127.0.0.1:1111/", gatewayUrl: "http://127.0.0.1:2222" })).toMatchObject({
      stationUrl: "http://127.0.0.1:1111",
      gatewayUrl: "http://127.0.0.1:2222",
    });
    saveStoredSettings({ stationUrl: "http://127.0.0.1:3333", gatewayUrl: "http://127.0.0.1:4444", evil: "ignored" });
    expect(resolveConfig({ stationUrl: "http://127.0.0.1:1111", stationToken: "tok", gatewayKey: "gk" })).toEqual({
      stationUrl: "http://127.0.0.1:3333",
      gatewayUrl: "http://127.0.0.1:4444",
      stationToken: "tok",
      gatewayKey: "gk",
    });
    const saved = readFileSync(join(currentTempDir, "settings.json"), "utf8");
    expect(saved).toContain("http://127.0.0.1:3333");
    expect(saved).not.toContain("tok");
    expect(saved).not.toContain("gk");
    expect(saved).not.toContain("evil");
  });
});

describe("station pure helpers", () => {
  test("flags / modes / protocols / bareModel", () => {
    expect(normalizeFlag("IGNORE")).toBe("ignore");
    expect(normalizeFlag("reviewed")).toBe("reviewed");
    expect(normalizeFlag("other")).toBe("");
    expect(normalizeFlag(undefined)).toBe("");
    expect(normalizeMode("standard")).toBe("standard");
    expect(normalizeMode("full")).toBe("full");
    expect(normalizeMode("oops")).toBe("quick");
    expect(normalizeProtocol("openai")).toBe("openai");
    expect(normalizeProtocol("anthropic")).toBe("anthropic");
    expect(normalizeProtocol("x")).toBe("auto");
    expect(bareModel("acme/grok-4.6")).toBe("grok-4.6");
    expect(bareModel("grok-4.6")).toBe("grok-4.6");
    expect(bareModel("")).toBe("");
  });
});

describe("with fake station + gateway", () => {
  async function withFakes(fn, { stationToken = "" } = {}) {
    const station = startFakeStation({ token: stationToken });
    const gateway = startFakeGateway();
    const cfg = {
      stationUrl: station.url,
      gatewayUrl: gateway.url,
      stationToken,
      gatewayKey: "",
    };
    try {
      await fn({ station, gateway, cfg });
    } finally {
      station.close();
      gateway.close();
    }
  }

  test("station token is forwarded when configured", async () => {
    await withFakes(async ({ cfg }) => {
      const ok = await stationHealth(cfg);
      expect(ok.ok).toBe(true);
      const cfgNoToken = { ...cfg, stationToken: "" };
      await expect(stationHealth(cfgNoToken)).rejects.toBeInstanceOf(StationError);
      await expect(stationHealth(cfgNoToken)).rejects.toThrow("访问令牌");
      await expect(stationHealth({ ...cfg, stationToken: "wrong" })).rejects.toThrow("访问令牌");
    }, { stationToken: "s3cret" });
  });

  test("buildDetectPayload builds Magpie and external requests", async () => {
    await withFakes(async ({ station, gateway, cfg }) => {
      const magpie = await buildDetectPayload(cfg, { model: "acme/grok-4.6" });
      expect(magpie).toEqual({
        source: "magpie",
        baseUrl: `${gateway.url}/v1`,
        apiKey: "magpie-local",
        model: "acme/grok-4.6",
        claimedModel: "grok-4.6",
        protocol: "auto",
        mode: "quick",
        projects: ["dubias", "veridrop"],
      });
      expect(station.state.calls.start.length).toBe(0);

      const external = await buildDetectPayload(cfg, {
        source: "external",
        baseUrl: "https://relay.example.com/v1/",
        apiKey: "sk-user",
        model: "grok-4.6",
        claimedModel: "Grok 4.6",
        protocol: "anthropic",
        mode: "standard",
        projects: ["veridrop", "veridrop", "relaycheck"],
      });
      expect(external).toEqual({
        source: "external",
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-user",
        model: "grok-4.6",
        claimedModel: "Grok 4.6",
        protocol: "anthropic",
        mode: "standard",
        projects: ["veridrop", "relaycheck"],
      });

      await expect(buildDetectPayload(cfg, { model: "" })).rejects.toThrow("缺少模型 ID");
      await expect(buildDetectPayload(cfg, { source: "external", model: "m", baseUrl: "ftp://x", apiKey: "k" })).rejects.toThrow("Base URL");
      await expect(buildDetectPayload(cfg, { source: "external", model: "m", baseUrl: "https://x", apiKey: "" })).rejects.toThrow("API Key");
    });
  });

  test("stationReportsSummary filters flags and computes counts", async () => {
    await withFakes(async ({ station, cfg }) => {
      const active = await stationReportsSummary(cfg, {});
      expect(active.counts).toEqual({ total: 4, active: 3, reviewed: 1, ignore: 1, real: 3, sample: 1, scored: 2 });
      expect(active.reports.map((r) => r.id)).toEqual(["r1", "r3", "r4"]);
      expect(active.reports[0].assessment).toMatchObject({ level: "ok", score: 88, scoreMax: 100 });
      expect(active.projects).toEqual(["api-relay-audit", "demo", "dubias", "relaycheck"]);

      const all = await stationReportsSummary(cfg, { flag: "all" });
      expect(all.reports.map((r) => r.id)).toEqual(["r1", "r2", "r3", "r4"]);
      const ignored = await stationReportsSummary(cfg, { flag: "ignore" });
      expect(ignored.reports.map((r) => r.id)).toEqual(["r2"]);
      const reviewed = await stationReportsSummary(cfg, { flag: "reviewed" });
      expect(reviewed.reports.map((r) => r.id)).toEqual(["r3"]);

      const byProject = await stationReportsSummary(cfg, { project: "dubias" });
      expect(byProject.reports.map((r) => r.id)).toEqual(["r1"]);
      const byVerdict = await stationReportsSummary(cfg, { verdict: "warn" });
      expect(byVerdict.reports.map((r) => r.id)).toEqual(["r3"]);
      const byQuery = await stationReportsSummary(cfg, { query: "claude" });
      expect(byQuery.reports.map((r) => r.id)).toEqual(["r3"]);
      const limited = await stationReportsSummary(cfg, { flag: "all", limit: 2 });
      expect(limited.reports.length).toBe(2);
      expect(limited.total).toBe(4);
      // The assessment level wins over the raw verdict, matching the report center.
      station.state.reports.push({
        id: "r5", file: "x.json", filename: "x.json", project: "model-fp", format: "json",
        title: "指纹报告", model: "grok-4.6", verdict: "unknown", summary: "2 项可疑", sample: false,
        mtime: "2026-12-23T12:00:00", note: "", flag: "",
        assessment: { level: "warn", label: "存疑", headline: "2 项可疑", findings: [{ severity: "warn", title: "A" }, { severity: "warn", title: "B" }] },
      });
      try {
        const withAssess = await stationReportsSummary(cfg, { verdict: "warn" });
        expect(withAssess.reports.map((r) => r.id)).toEqual(["r3", "r5"]);
        expect(withAssess.verdicts).toMatchObject({ warn: 2 });
        const r5 = withAssess.reports.find((r) => r.id === "r5");
        expect(r5.assessment).toMatchObject({ level: "warn", label: "存疑", findings: 2 });
        const unknown = await stationReportsSummary(cfg, { verdict: "unknown" });
        expect(unknown.reports.map((r) => r.id)).toEqual(["r4"]);
        const byLabel = await stationReportsSummary(cfg, { query: "2 项可疑" });
        expect(byLabel.reports.map((r) => r.id)).toEqual(["r5"]);
      } finally {
        station.state.reports.pop();
      }
      // The workbench pages through big libraries, so the summary accepts up to 300.
      const paged = await stationReportsSummary(cfg, { flag: "all", limit: 250 });
      expect(paged.limit).toBe(250);
      expect(paged.reports.length).toBe(4);
      expect((await stationReportsSummary(cfg, { flag: "all", limit: 999 })).limit).toBe(300);
    });
  });

  test("markReportMeta preserves existing note when omitted", async () => {
    await withFakes(async ({ station, cfg }) => {
      const first = await markReportMeta(cfg, { id: "r1", flag: "ignore", note: "人工确认误报" });
      expect(first.ok).toBe(true);
      expect(station.state.calls.meta.at(-1)).toEqual({ id: "r1", flag: "ignore", note: "人工确认误报" });

      const second = await markReportMeta(cfg, { id: "r1", flag: "reviewed" });
      expect(second.ok).toBe(true);
      expect(station.state.calls.meta.at(-1)).toEqual({ id: "r1", flag: "reviewed", note: "人工确认误报" });

      const cleared = await markReportMeta(cfg, { id: "r1", flag: "bogus" });
      expect(cleared.ok).toBe(true);
      expect(station.state.calls.meta.at(-1)).toEqual({ id: "r1", flag: "", note: "人工确认误报" });

      await expect(markReportMeta(cfg, { id: "", flag: "ignore" })).rejects.toThrow("缺少报告 id");
      await expect(markReportMeta(cfg, { id: "missing", flag: "ignore" })).rejects.toThrow("报告不存在");
    });
  });

  test("tools cover status, projects, detect lifecycle, reports, report and flag", async () => {
    await withFakes(async ({ station, gateway, cfg }) => {
      const offline = await buildTools({ stationUrl: "http://127.0.0.1:1" }).status.execute();
      expect(offline.ok).toBe(false);
      expect(offline.online).toBe(false);

      const tools = buildTools({});
      saveStoredSettings({ stationUrl: cfg.stationUrl, gatewayUrl: cfg.gatewayUrl });
      expect(Object.keys(tools).sort()).toEqual(
        ["detect_cancel", "detect_start", "detect_status", "flag", "projects", "report", "reports", "status"],
      );

      const status = await tools.status.execute();
      expect(status.ok).toBe(true);
      expect(status.online).toBe(true);
      expect(status.stationUrl).toBe(cfg.stationUrl);
      expect(status.latestDetect?.id).toBeNull();

      const projects = await tools.projects.execute({ model: "acme/grok-4.6" });
      expect(projects.ok).toBe(true);
      expect(projects.projects.length).toBe(3);
      expect(projects.recommended).toEqual(["dubias", "veridrop"]);
      expect(projects.normalizedModel).toBe("grok-4.6");

      const started = await tools.detect_start.execute({ model: "acme/grok-4.6", mode: "quick" });
      expect(started.ok).toBe(true);
      expect(started.runId).toBe("run-test-1");
      expect(started.state.status).toBe("running");
      expect(started.state.target).not.toHaveProperty("apiKey");
      const sent = station.state.calls.start.at(-1);
      expect(sent).toMatchObject({
        baseUrl: `${gateway.url}/v1`,
        apiKey: "magpie-local",
        model: "acme/grok-4.6",
        claimedModel: "grok-4.6",
        protocol: "auto",
        mode: "quick",
        projects: ["dubias", "veridrop"],
      });
      expect(started.text).toContain("run-test-1");

      const running = await tools.detect_status.execute({ id: "run-test-1" });
      expect(running.state.status).toBe("running");
      expect(running.state.jobs.length).toBe(2);

      const cancelled = await tools.detect_cancel.execute({ id: "run-test-1" });
      expect(cancelled.ok).toBe(true);
      const afterCancel = await tools.detect_status.execute({});
      expect(afterCancel.state.status).toBe("cancelled");

      const reports = await tools.reports.execute({});
      expect(reports.ok).toBe(true);
      expect(reports.reports.map((r) => r.id)).toEqual(["r1", "r3", "r4"]);
      const onlyIgnored = await tools.reports.execute({ flag: "ignore" });
      expect(onlyIgnored.reports.map((r) => r.id)).toEqual(["r2"]);

      const report = await tools.report.execute({ id: "r1", maxChars: 20 });
      expect(report.ok).toBe(true);
      expect(report.report.truncated).toBe(true);
      expect(report.report.raw.length).toBe(500);
      expect(report.report.rawLength).toBeGreaterThan(500);
      expect(report.text).toContain("Grok 真实指纹");

      const flagged = await tools.flag.execute({ id: "r1", flag: "ignore", note: "误报测试" });
      expect(flagged.ok).toBe(true);
      expect(flagged.meta).toMatchObject({ flag: "ignore", note: "误报测试" });
      const flaggedAgain = await tools.flag.execute({ id: "r1", flag: "reviewed" });
      expect(flaggedAgain.meta).toMatchObject({ flag: "reviewed", note: "误报测试" });
      expect(station.state.calls.meta.at(-1)).toEqual({ id: "r1", flag: "reviewed", note: "误报测试" });

      await expect(tools.report.execute({ id: "missing" })).rejects.toThrow("报告不存在");
    });
  });

  test("external detect_start rejects missing key and does not leak key into state", async () => {
    await withFakes(async ({ station, cfg }) => {
      saveStoredSettings({ stationUrl: cfg.stationUrl, gatewayUrl: cfg.gatewayUrl });
      const tools = buildTools({});
      await expect(tools.detect_start.execute({ model: "m", source: "external", baseUrl: "https://x.example/v1" })).rejects.toThrow("API Key");
      const started = await tools.detect_start.execute({
        model: "m",
        source: "external",
        baseUrl: "https://x.example/v1/",
        apiKey: "sk-secret",
        projects: ["veridrop"],
      });
      expect(started.ok).toBe(true);
      expect(JSON.stringify(started)).not.toContain("sk-secret");
      expect(station.state.calls.start.at(-1)).toMatchObject({
        baseUrl: "https://x.example/v1",
        apiKey: "sk-secret",
        model: "m",
        claimedModel: "m",
        projects: ["veridrop"],
      });
    });
  });

  test("detect_start rejects unknown project ids before calling the station", async () => {
    await withFakes(async ({ station, cfg }) => {
      saveStoredSettings({ stationUrl: cfg.stationUrl, gatewayUrl: cfg.gatewayUrl });
      const tools = buildTools({});
      const startedBefore = station.state.calls.start.length;
      await expect(
        tools.detect_start.execute({ model: "acme/grok-4.6", projects: ["veridrop", "not-a-project"] }),
      ).rejects.toThrow("未知的检测项目：not-a-project");
      expect(station.state.calls.start.length).toBe(startedBefore);
      // Same guard applies when the workbench HTTP API calls startDetect directly.
      await expect(startDetect(cfg, { model: "acme/grok-4.6", projects: ["veridrop", "not-a-project"] })).rejects.toThrow("未知的检测项目");
      expect(station.state.calls.start.length).toBe(startedBefore);
    });
  });

  test("describeDetectState handles idle and running states", () => {
    expect(describeDetectState(null)).toContain("没有检测会话");
    expect(describeDetectState({ id: "x", status: "done", target: { model: "m" }, jobs: [{ project: "p", status: "ok", summary: "ok", reportFile: "a.md" }] })).toContain("成功 1");
    const failed = { id: "y", status: "done", target: { model: "m" }, error: "上游不可用", jobs: [] };
    expect(describeDetectState(failed)).toContain("错误：上游不可用");
    expect(compactState(failed).error).toBe("上游不可用");
    expect(compactState({ id: "z", status: "running", target: {}, jobs: [] }).error).toBeNull();
  });
});
