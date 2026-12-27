import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ENGINE_ASSET_SHA256,
  ENGINE_ASSET_SIZE,
  _internal as engineInternal,
  engineStatus,
  installEngine,
  isEngineInstalled,
  parseManagedStation,
  startEngine,
  stationHealthy,
  stopEngine,
} from "../lib/engine.mjs";
import { createLoopbackService } from "../lib/server.mjs";

const PYTHON = [
  process.env.DS_TEST_PYTHON,
  "D:/检测站/_env/Scripts/python.exe",
  "C:/Users/10063/AppData/Local/Programs/Python/Python312/python.exe",
  "C:/Users/10063/AppData/Local/Programs/Python/Python313/python.exe",
].filter(Boolean).find((p) => existsSync(p));
const canRunEngine = process.platform === "win32" && Boolean(PYTHON);

const FAKE_SERVER_PY = `
import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/api/health":
            body = json.dumps({"ok": True, "port": int(os.environ.get("REPORT_CENTER_PORT", "0")), "root": os.environ.get("REPORT_CENTER_STATION_ROOT", ""), "loopbackOnly": True}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()
    def log_message(self, *a):
        pass

HTTPServer(("127.0.0.1", int(os.environ.get("REPORT_CENTER_PORT", "8795"))), H).serve_forever()
`;

const ENV_KEYS = ["DS_ENGINE_DIR", "DS_ENGINE_URL", "DS_ENGINE_SHA256", "DS_ENGINE_SIZE", "DS_ENGINE_PYTHON", "DS_ENGINE_AUTOSTART", "MAGPIE_PLUGIN_DATA_DIR"];
let savedEnv = {};
let tempDirs = [];

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
});

afterEach(() => {
  try {
    stopEngine();
  } catch {
    // ignore
  }
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  tempDirs = [];
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function reservePort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port;
  probe.stop(true);
  return port;
}

function makeFakeEngineZip() {
  const work = tempDir("magpie-ds-zip-");
  const staging = join(work, "staging");
  const station = join(staging, "station");
  mkdirSync(join(station, "报告中心"), { recursive: true });
  mkdirSync(join(station, "_env", "Scripts"), { recursive: true });
  writeFileSync(join(station, "engine.json"), JSON.stringify({ schema: "ds-engine/1", version: "1" }));
  writeFileSync(join(station, "报告中心", "server.py"), FAKE_SERVER_PY);
  writeFileSync(join(station, "_env", "Scripts", "python.exe"), "");
  const zip = join(work, "engine.zip");
  const res = spawnSync(engineInternal.tarExe(), ["-a", "-c", "-f", zip, "-C", staging, "station"], { windowsHide: true, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`tar create failed: ${res.stderr || res.status}`);
  return { zip, size: statSync(zip).size };
}

async function waitGone(origin, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await stationHealthy(origin, 500))) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

describe("engine helpers", () => {
  test("only plain-HTTP loopback station URLs are managed", () => {
    expect(parseManagedStation("http://127.0.0.1:8795")).toEqual({ origin: "http://127.0.0.1:8795", host: "127.0.0.1", port: 8795 });
    expect(parseManagedStation("http://localhost:8795")).toEqual({ origin: "http://localhost:8795", host: "localhost", port: 8795 });
    expect(parseManagedStation("http://[::1]:9000")?.port).toBe(9000);
    expect(parseManagedStation("https://127.0.0.1:8795")).toBeNull();
    expect(parseManagedStation("http://127.0.0.1:1")).toBeNull();
    expect(parseManagedStation("http://192.168.1.5:8795")).toBeNull();
    expect(parseManagedStation("https://api.example.com")).toBeNull();
    expect(parseManagedStation("")).toBeNull();
    expect(parseManagedStation("nonsense")).toBeNull();
  });

  test("status reports absent engine, asset metadata and managed flag", () => {
    const dir = tempDir("magpie-ds-eng-status-");
    process.env.DS_ENGINE_DIR = join(dir, "engine");
    delete process.env.DS_ENGINE_URL;
    delete process.env.DS_ENGINE_SHA256;
    delete process.env.DS_ENGINE_SIZE;
    const status = engineStatus({ stationUrl: "http://127.0.0.1:18795" });
    expect(status.managed).toBe(true);
    expect(status.installed).toBe(false);
    expect(status.busy).toBe(false);
    expect(status.phase).toBe("absent");
    expect(status.asset.size).toBe(ENGINE_ASSET_SIZE);
    expect(status.asset.url).toContain("releases/download/engine-v1/");
    expect(ENGINE_ASSET_SHA256).toMatch(/^[0-9a-f]{64}$/);
    const remote = engineStatus({ stationUrl: "https://station.example.com" });
    expect(remote.managed).toBe(false);
  });

  test("sha256File hashes streamed content", async () => {
    const dir = tempDir("magpie-ds-eng-sha-");
    const file = join(dir, "a.txt");
    writeFileSync(file, "hello engine");
    const digest = await engineInternal.sha256File(file);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).toBe(createHash("sha256").update("hello engine").digest("hex"));
  });

  test("install rejects a mismatched SHA-256 and leaves no engine", async () => {
    const dir = tempDir("magpie-ds-eng-bad-");
    const { zip, size } = makeFakeEngineZip();
    process.env.DS_ENGINE_DIR = join(dir, "engine");
    process.env.DS_ENGINE_URL = pathToFileURL(zip).href;
    process.env.DS_ENGINE_SIZE = String(size);
    process.env.DS_ENGINE_SHA256 = "0".repeat(64);
    if (PYTHON) process.env.DS_ENGINE_PYTHON = PYTHON;
    let err = null;
    try {
      await installEngine({ stationUrl: "http://127.0.0.1:18795" });
    } catch (e) {
      err = e;
    }
    expect(String(err?.message || "")).toContain("校验失败");
    expect(isEngineInstalled()).toBe(false);
    const status = engineStatus({ stationUrl: "http://127.0.0.1:18795" });
    expect(status.phase).toBe("error");
    expect(status.error).toContain("校验失败");
    expect(readdirSync(join(dir, "engine")).filter((name) => name.startsWith(".download-") || name.startsWith(".extract-"))).toEqual([]);
  });

  test.skipIf(!canRunEngine)("installs from archive, verifies SHA-256, starts and stops the engine", async () => {
    const dir = tempDir("magpie-ds-eng-install-");
    const { zip, size } = makeFakeEngineZip();
    const port = await reservePort();
    const origin = `http://127.0.0.1:${port}`;
    process.env.DS_ENGINE_DIR = join(dir, "engine");
    process.env.DS_ENGINE_URL = pathToFileURL(zip).href;
    process.env.DS_ENGINE_SIZE = String(size);
    process.env.DS_ENGINE_SHA256 = (await engineInternal.sha256File(zip)).toLowerCase();
    process.env.DS_ENGINE_PYTHON = PYTHON;
    process.env.DS_ENGINE_AUTOSTART = "0";

    const result = await installEngine({ stationUrl: origin });
    expect(result.url).toBe(origin);
    expect(isEngineInstalled()).toBe(true);
    const status = engineStatus({ stationUrl: origin });
    expect(status.installed).toBe(true);
    expect(status.running).toBe(true);
    expect(status.phase).toBe("running");
    const health = await stationHealthy(origin, 3000);
    expect(health?.ok).toBe(true);
    expect(health?.root).toBe(join(dir, "engine", "station"));
    expect(existsSync(join(dir, "engine", "station", "报告中心", "server.py"))).toBe(true);
    expect(readdirSync(join(dir, "engine")).filter((name) => name.startsWith(".download-") || name.startsWith(".extract-") || name.startsWith(".old-station-"))).toEqual([]);

    stopEngine();
    expect(await waitGone(origin)).toBe(true);
    expect(engineStatus({ stationUrl: origin }).installed).toBe(true);

    const started = await startEngine({ stationUrl: origin });
    expect(started.ok).toBe(true);
    expect((await stationHealthy(origin, 3000))?.ok).toBe(true);
    // Starting again while healthy is a no-op (already running).
    const again = await startEngine({ stationUrl: origin });
    expect(again.already).toBe(true);

    // Reinstall replaces the running station with a fresh copy from the archive.
    const reinstalled = await installEngine({ stationUrl: origin }, { reinstall: true });
    expect(reinstalled.ok).toBe(true);
    expect(isEngineInstalled()).toBe(true);
    expect((await stationHealthy(origin, 3000))?.ok).toBe(true);
  });

  test("engine API endpoints expose status and guard unmanaged installs", async () => {
    const dir = tempDir("magpie-ds-eng-api-");
    process.env.MAGPIE_PLUGIN_DATA_DIR = dir;
    delete process.env.DS_ENGINE_DIR;
    const service = createLoopbackService({
      port: 0,
      token: "test-token",
      getOptions: () => ({ stationUrl: "http://127.0.0.1:1", gatewayUrl: "http://127.0.0.1:2" }),
    });
    service.start(0);
    const base = `http://127.0.0.1:${service.port}`;
    const headers = { "x-ds-token": "test-token" };
    try {
      const engineRes = await fetch(`${base}/api/engine`, { headers });
      expect(engineRes.status).toBe(200);
      const body = await engineRes.json();
      expect(body.ok).toBe(true);
      expect(body.engine.installed).toBe(false);
      expect(body.engine.managed).toBe(false);

      const healthRes = await fetch(`${base}/api/health`, { headers });
      const health = await healthRes.json();
      expect(health.engine).toBeTruthy();
      expect(health.engine.installed).toBe(false);

      const installRes = await fetch(`${base}/api/engine/install`, { method: "POST", headers });
      expect(installRes.status).toBe(400);
      const installBody = await installRes.json();
      expect(installBody.error).toContain("回环地址");
    } finally {
      service.stop();
    }
  });
});
