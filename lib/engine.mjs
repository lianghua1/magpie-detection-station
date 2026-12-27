// Portable Detection Station engine manager.
//
// The plugin is only a Magpie connector: detections run in the local
// Detection Station report center. For first-time users this module can
// download a prebuilt, portable engine from GitHub Releases, verify its
// SHA-256, extract it under the plugin data directory and run it as a child
// process on the configured loopback station URL (default 127.0.0.1:8795).
//
// Environment overrides (advanced / tests):
//   DS_ENGINE_DIR       engine install directory (default <plugin data>/engine)
//   DS_ENGINE_URL       override asset URL (http(s):// or file://)
//   DS_ENGINE_SHA256    expected SHA-256 of the archive ("" disables check)
//   DS_ENGINE_SIZE      expected archive size in bytes (0 disables check)
//   DS_ENGINE_PYTHON    override bundled python executable (tests)
//   DS_ENGINE_AUTOSTART "0" disables auto-start on plugin boot
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync, unlinkSync } from "node:fs";
import { once } from "node:events";
import { delimiter, join } from "node:path";
import { pluginDataDir } from "./config.mjs";

export const ENGINE_SCHEMA = "ds-engine/1";
export const ENGINE_VERSION = "1";
export const ENGINE_ASSET_NAME = "detection-station-engine-win-x64-v1.zip";
export const ENGINE_ASSET_URL =
  "https://github.com/lianghua1/ai-relay-detection-station/releases/download/engine-v1/" + ENGINE_ASSET_NAME;
export const ENGINE_ASSET_SIZE = 276175290;
export const ENGINE_ASSET_SHA256 = "a25c6046aebe0f80823da33e84aa65856f080576fad222f9b4f029e5bb7150ef";
export const ENGINE_MIN_FREE_BYTES = 1400 * 1024 * 1024;

const PHASE_TEXT = {
  idle: "idle",
  absent: "absent",
  done: "running",
  downloading: "downloading",
  verifying: "verifying",
  extracting: "extracting",
  starting: "starting",
  error: "error",
};

let phase = "idle";
let progress = 0;
let downloaded = 0;
let total = 0;
let lastError = "";
let opPromise = null;
let startPromise = null;
let child = null;
let adoptedPid = null;
let abortCtl = null;
let opStartedAt = 0;
let logLines = [];

export function engineSupported() {
  return process.platform === "win32" && process.arch === "x64";
}

export function engineRootDir() {
  return process.env.DS_ENGINE_DIR || join(pluginDataDir(), "engine");
}

export function engineStationDir() {
  return join(engineRootDir(), "station");
}

function pidFilePath() {
  return join(engineRootDir(), "station.pid");
}

function logDir() {
  return join(engineRootDir(), "logs");
}

function engineDataDir() {
  return join(engineRootDir(), "data");
}

function readEngineMeta() {
  try {
    return JSON.parse(readFileSync(join(engineStationDir(), "engine.json"), "utf8"));
  } catch {
    return null;
  }
}

function enginePython() {
  if (process.env.DS_ENGINE_PYTHON) return process.env.DS_ENGINE_PYTHON;
  return join(engineStationDir(), "_env", process.platform === "win32" ? "Scripts\\python.exe" : "bin/python3");
}

export function isEngineInstalled() {
  const meta = readEngineMeta();
  if (!meta || meta.schema !== ENGINE_SCHEMA) return false;
  return existsSync(join(engineStationDir(), "报告中心", "server.py")) && existsSync(enginePython());
}

export function assetInfo() {
  const url = process.env.DS_ENGINE_URL || ENGINE_ASSET_URL;
  const sha256 = process.env.DS_ENGINE_SHA256 !== undefined ? String(process.env.DS_ENGINE_SHA256).toLowerCase() : ENGINE_ASSET_SHA256;
  const size = process.env.DS_ENGINE_SIZE !== undefined ? Number(process.env.DS_ENGINE_SIZE) || 0 : ENGINE_ASSET_SIZE;
  return { name: ENGINE_ASSET_NAME, url, sha256, size };
}

// Only plain-HTTP loopback station URLs are managed by the plugin. A custom
// remote/HTTPS address belongs to the user and is never auto-started.
export function parseManagedStation(stationUrl) {
  try {
    const url = new URL(String(stationUrl || "").trim());
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (url.protocol !== "http:" || !loopback || !Number.isInteger(port) || port < 1024 || port > 65535) return null;
    return { origin: url.origin, host, port };
  } catch {
    return null;
  }
}

function setEnv(env, name, value) {
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === name.toLowerCase()) delete env[key];
  }
  env[name] = value;
}

function alive(proc) {
  return Boolean(proc && proc.exitCode === null && !proc.killed);
}

function currentPhase(installed) {
  if (opPromise) return phase;
  if (startPromise) return "starting";
  if (phase === "error") return "error";
  if (alive(child) || adoptedPid) return "running";
  return installed ? "idle" : "absent";
}

export function engineStatus(config = {}) {
  const installed = isEngineInstalled();
  const managed = parseManagedStation(config.stationUrl);
  const meta = readEngineMeta();
  const asset = assetInfo();
  return {
    supported: engineSupported(),
    platform: `${process.platform}-${process.arch}`,
    managed: Boolean(managed),
    installed,
    version: meta?.version || null,
    engineDir: engineRootDir(),
    stationRoot: engineStationDir(),
    running: alive(child) || Boolean(adoptedPid),
    pid: alive(child) ? child.pid : adoptedPid || null,
    busy: Boolean(opPromise || startPromise),
    phase: currentPhase(installed),
    progress: Math.round(progress * 10) / 10,
    downloaded,
    total,
    elapsedMs: opStartedAt ? Date.now() - opStartedAt : 0,
    error: lastError,
    asset: { name: asset.name, url: asset.url, size: asset.size },
  };
}

export async function stationHealthy(origin, timeoutMs = 1800) {
  try {
    const res = await fetch(`${origin}/api/health`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data && data.ok ? data : null;
  } catch {
    return null;
  }
}

function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function tarExe() {
  if (process.platform === "win32") {
    const candidate = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "tar";
}

function runTar(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(tarExe(), args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`解压检测引擎失败（tar 退出码 ${code}）${stderr ? "：" + stderr.trim().split(/\r?\n/).pop() : ""}`));
    });
  });
}

function checkFreeSpace(dir) {
  try {
    if (typeof statfsSync !== "function") return;
    const fsInfo = statfsSync(dir);
    const free = Number(fsInfo.bavail) * Number(fsInfo.bsize);
    if (Number.isFinite(free) && free > 0 && free < ENGINE_MIN_FREE_BYTES) {
      const gb = (free / 1024 / 1024 / 1024).toFixed(1);
      throw new Error(`磁盘空间不足：安装检测引擎至少需要约 1.4 GB 可用空间（当前约 ${gb} GB）`);
    }
  } catch (err) {
    if (err && /磁盘空间不足/.test(err.message || "")) throw err;
  }
}

async function copyLocalFile(fileUrl, dest) {
  const srcPath = decodeURIComponent(new URL(fileUrl).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
  const info = statSync(srcPath);
  total = info.size;
  downloaded = 0;
  progress = 0;
  await new Promise((resolve, reject) => {
    const rs = createReadStream(srcPath);
    const ws = createWriteStream(dest);
    rs.on("error", reject);
    ws.on("error", reject);
    ws.on("finish", resolve);
    rs.on("data", (chunk) => {
      downloaded += chunk.length;
      progress = total ? Math.min(99.5, (downloaded / total) * 100) : 0;
    });
    rs.pipe(ws);
  });
}

async function downloadArchive(asset, zipPath) {
  downloaded = 0;
  progress = 0;
  total = asset.size || 0;
  if (/^file:\/\//i.test(asset.url)) {
    await copyLocalFile(asset.url, zipPath);
    return;
  }
  abortCtl = new AbortController();
  const res = await fetch(asset.url, {
    redirect: "follow",
    signal: abortCtl.signal,
    headers: { "user-agent": "magpie-detection-station/engine", accept: "application/octet-stream" },
  });
  if (!res.ok) throw new Error(`下载检测引擎失败：HTTP ${res.status} ${res.statusText || ""}`.trim());
  if (!res.body) throw new Error("下载检测引擎失败：响应没有内容");
  const contentLength = Number(res.headers.get("content-length") || 0);
  const expected = asset.size || contentLength || 0;
  if (expected) total = expected;
  const stream = createWriteStream(zipPath);
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      if (!stream.write(value)) await once(stream, "drain");
      downloaded += value.byteLength;
      progress = expected ? Math.min(99.5, (downloaded / expected) * 100) : 0;
    }
    stream.end();
    await once(stream, "finish");
  } catch (err) {
    try {
      stream.destroy();
    } catch {
      // ignore
    }
    if (abortCtl?.signal?.aborted) {
      const cancelled = new Error("已取消下载");
      cancelled.cancelled = true;
      throw cancelled;
    }
    throw err;
  } finally {
    abortCtl = null;
  }
}

async function installArchive(config) {
  const asset = assetInfo();
  const root = engineRootDir();
  mkdirSync(root, { recursive: true });
  checkFreeSpace(root);
  const stamp = `${Date.now()}-${process.pid}`;
  const zipPath = join(root, `.download-${stamp}.zip`);
  const staging = join(root, `.extract-${stamp}`);
  opStartedAt = Date.now();
  lastError = "";
  try {
    phase = "downloading";
    progress = 0;
    await downloadArchive(asset, zipPath);

    if (asset.size && downloaded !== asset.size) {
      throw new Error(`下载不完整：期望 ${asset.size} 字节，实际 ${downloaded} 字节`);
    }
    phase = "verifying";
    progress = 100;
    if (asset.sha256) {
      const actual = await sha256File(zipPath);
      if (actual !== asset.sha256) {
        throw new Error(`校验失败：安装包 SHA-256 不匹配（实际 ${actual.slice(0, 16)}…）`);
      }
    }

    phase = "extracting";
    progress = 0;
    mkdirSync(staging, { recursive: true });
    await runTar(["-xf", zipPath, "-C", staging]);
    const newStation = join(staging, "station");
    let meta = null;
    try {
      meta = JSON.parse(readFileSync(join(newStation, "engine.json"), "utf8"));
    } catch {
      meta = null;
    }
    if (!meta || meta.schema !== ENGINE_SCHEMA) throw new Error("检测引擎安装包格式不兼容，请更新插件后重试");

    stopEngine({ keepPhase: true });
    const finalStation = engineStationDir();
    const backup = join(root, `.old-station-${stamp}`);
    let movedOld = false;
    if (existsSync(finalStation)) {
      renameSync(finalStation, backup);
      movedOld = true;
    }
    try {
      renameSync(newStation, finalStation);
    } catch (err) {
      if (movedOld) {
        try {
          renameSync(backup, finalStation);
        } catch {
          // ignore rollback failure
        }
      }
      throw err;
    }
    if (movedOld) rmSync(backup, { recursive: true, force: true });
    mkdirSync(join(finalStation, "报告库"), { recursive: true });
    mkdirSync(engineDataDir(), { recursive: true });
    phase = "done";
    progress = 100;
    downloaded = asset.size || downloaded;
    total = asset.size || total;
  } catch (err) {
    if (err?.cancelled || /已取消下载/.test(err?.message || "")) {
      lastError = "";
      phase = isEngineInstalled() ? "idle" : "absent";
    } else {
      lastError = err?.message || String(err);
      phase = "error";
    }
    throw err;
  } finally {
    try {
      rmSync(zipPath, { force: true });
    } catch {
      // ignore
    }
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export function installEngine(config = {}, { reinstall = false } = {}) {
  if (opPromise) return opPromise;
  const run = (async () => {
    lastError = "";
    if (!engineSupported()) {
      const err = new Error("一键安装检测引擎目前仅支持 Windows x64；当前系统请手动安装检测站报告中心并填写地址。");
      lastError = err.message;
      phase = "error";
      throw err;
    }
    try {
      if (reinstall || !isEngineInstalled()) {
        await installArchive(config);
      }
      try {
        return await startEngine(config);
      } catch (err) {
        lastError = err?.message || String(err);
        phase = "error";
        throw err;
      }
    } catch (err) {
      if (err?.cancelled || /已取消下载/.test(err?.message || "")) {
        lastError = "";
        phase = isEngineInstalled() ? "idle" : "absent";
        throw err;
      }
      if (!lastError) lastError = err?.message || String(err);
      phase = "error";
      throw err;
    }
  })();
  opPromise = run;
  run.finally(() => {
    if (opPromise === run) opPromise = null;
  }).catch(() => {});
  return run;
}

export function cancelInstall() {
  if (abortCtl) {
    try {
      abortCtl.abort();
    } catch {
      // ignore
    }
  }
}

function pushLog(chunk) {
  const text = String(chunk || "");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    logLines.push(trimmed.slice(0, 400));
  }
  if (logLines.length > 60) logLines = logLines.slice(-60);
}

function spawnEngineChild(managed) {
  const stationRoot = engineStationDir();
  const serverDir = join(stationRoot, "报告中心");
  const python = enginePython();
  mkdirSync(logDir(), { recursive: true });
  mkdirSync(engineDataDir(), { recursive: true });
  const logPath = join(logDir(), "station.log");
  try {
    if (existsSync(logPath) && statSync(logPath).size > 5 * 1024 * 1024) {
      try {
        unlinkSync(logPath);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  const env = { ...process.env };
  const toolsPath = [join(stationRoot, "_tools", "node"), join(stationRoot, "_tools", "bun")];
  const existingPath = env.PATH || env.Path || "";
  setEnv(env, "PATH", [...toolsPath, existingPath].filter(Boolean).join(delimiter));
  const veridropSrc = join(stationRoot, "03-protocol", "veridrop", "src");
  const existingPythonPath = env.PYTHONPATH || "";
  setEnv(env, "PYTHONPATH", [veridropSrc, existingPythonPath].filter(Boolean).join(delimiter));
  setEnv(env, "PYTHONUTF8", "1");
  setEnv(env, "PYTHONIOENCODING", "utf-8");
  setEnv(env, "PYTHONDONTWRITEBYTECODE", "1");
  setEnv(env, "REPORT_CENTER_PORT", String(managed.port));
  setEnv(env, "REPORT_CENTER_STATION_ROOT", stationRoot);
  setEnv(env, "REPORT_CENTER_DATA_DIR", engineDataDir());

  logLines = [];
  const proc = spawn(python, ["-u", join(serverDir, "server.py"), "--no-browser"], {
    cwd: serverDir,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = proc;
  adoptedPid = null;
  let logStream = null;
  try {
    logStream = createWriteStream(logPath, { flags: "a" });
    logStream.write(`\n[${new Date().toISOString()}] starting engine on ${managed.origin}\n`);
  } catch {
    logStream = null;
  }
  const onChunk = (chunk) => {
    pushLog(chunk.toString("utf8"));
    if (logStream) {
      try {
        logStream.write(chunk);
      } catch {
        // ignore
      }
    }
  };
  proc.stdout.on("data", onChunk);
  proc.stderr.on("data", onChunk);
  proc.on("error", (err) => {
    pushLog(`spawn error: ${err?.message || err}`);
  });
  proc.once("exit", (code, signal) => {
    if (logStream) {
      try {
        logStream.end();
      } catch {
        // ignore
      }
    }
    if (child === proc) {
      child = null;
      pushLog(`engine exited code=${code ?? ""} signal=${signal ?? ""}`);
    }
  });
  writePidFile(proc.pid, managed.port);
  return proc;
}

function writePidFile(pid, port) {
  try {
    mkdirSync(engineRootDir(), { recursive: true });
    writeFileSync(pidFilePath(), JSON.stringify({ pid, port, root: engineStationDir() }), "utf8");
  } catch {
    // ignore
  }
}

function readPidFile() {
  try {
    return JSON.parse(readFileSync(pidFilePath(), "utf8"));
  } catch {
    return null;
  }
}

function removePidFile() {
  try {
    unlinkSync(pidFilePath());
  } catch {
    // ignore
  }
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 8000 });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    // ignore
  }
}

export function stopEngine({ keepPhase = false } = {}) {
  const pid = alive(child) ? child.pid : adoptedPid;
  if (child && alive(child)) {
    killTree(child.pid);
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
  if (adoptedPid) {
    const info = readPidFile();
    if (!info || info.pid === adoptedPid) killTree(adoptedPid);
  }
  child = null;
  adoptedPid = null;
  removePidFile();
  if (!keepPhase) phase = isEngineInstalled() ? "idle" : "absent";
  return Boolean(pid);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(origin, proc, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastExit = "";
  while (Date.now() < deadline) {
    const info = await stationHealthy(origin, 1500);
    if (info && info.ok) return info;
    if (proc && proc.exitCode !== null) {
      lastExit = `退出码 ${proc.exitCode}`;
      break;
    }
    await sleep(450);
  }
  const tail = logLines.slice(-3).join(" / ");
  throw new Error(`检测引擎启动失败${lastExit ? "（" + lastExit + "）" : "（等待超时）"}${tail ? "：" + tail : ""}`);
}

async function doStart(config) {
  const managed = parseManagedStation(config.stationUrl);
  if (!managed) throw new Error("当前检测站地址不是本机回环地址，插件不会启动本地检测引擎。");
  if (!isEngineInstalled()) throw new Error("检测引擎尚未安装，请先点击“一键安装并启动”。");
  const existing = await stationHealthy(managed.origin, 1200);
  if (existing) {
    if (existing.root === engineStationDir()) {
      const info = readPidFile();
      if (info && info.pid && (!child || child.pid !== info.pid)) adoptedPid = info.pid;
    }
    phase = "done";
    return { ok: true, already: true, url: managed.origin };
  }
  phase = "starting";
  progress = 0;
  lastError = "";
  let proc = null;
  if (alive(child)) {
    proc = child;
  } else {
    try {
      proc = spawnEngineChild(managed);
    } catch (err) {
      const msg = err?.message || String(err);
      lastError = `启动检测引擎失败：${msg}`;
      phase = "error";
      throw new Error(lastError);
    }
  }
  try {
    await waitForHealth(managed.origin, proc, 45000);
  } catch (err) {
    const msg = err?.message || String(err);
    stopEngine({ keepPhase: true });
    lastError = msg;
    phase = "error";
    throw new Error(msg);
  }
  phase = "done";
  return { ok: true, started: true, url: managed.origin };
}

export function startEngine(config = {}) {
  if (startPromise) return startPromise;
  const run = doStart(config);
  startPromise = run;
  run.finally(() => {
    if (startPromise === run) startPromise = null;
  }).catch(() => {});
  return run;
}

export function autoStartEngine(config = {}) {
  if (process.env.DS_ENGINE_AUTOSTART === "0") return Promise.resolve(false);
  if (!isEngineInstalled() || !parseManagedStation(config.stationUrl)) return Promise.resolve(false);
  return startEngine(config).then(
    () => true,
    () => false,
  );
}

export function stopEngineForShutdown() {
  try {
    stopEngine();
  } catch {
    // ignore
  }
}

export const _internal = {
  PHASE_TEXT,
  sha256File,
  tarExe,
  runTar,
  readEngineMeta,
};
