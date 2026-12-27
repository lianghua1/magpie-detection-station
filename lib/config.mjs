// Shared defaults, loopback URL helpers and the plugin's small settings store.
// Settings never hold API keys: external keys stay in the workbench request
// and Magpie's own provider keys are never read by this plugin.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PLUGIN_ID = "magpie-detection-station";
export const PLUGIN_SIGNATURE = "magpie-detection-station-workbench-v1";
export const DEFAULT_PORT = 43882;
export const DEFAULT_STATION_URL = "http://127.0.0.1:8795";
export const DEFAULT_GATEWAY_URL = "http://127.0.0.1:3425";
export const PLUGIN_VERSION = "0.1.2";

export function sanitizeHttpUrl(raw, { originOnly = false } = {}) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    if (url.username || url.password) return "";
    if (originOnly) return url.origin;
    const path = url.pathname.replace(/\/+$/, "");
    return url.origin + path;
  } catch {
    return "";
  }
}

export function parsePort(value, fallback = null) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) return fallback;
  return num;
}

export function pluginDataDir() {
  if (process.env.MAGPIE_PLUGIN_DATA_DIR) return process.env.MAGPIE_PLUGIN_DATA_DIR;
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    return join(process.env.LOCALAPPDATA, "magpie", PLUGIN_ID);
  }
  if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, "magpie", PLUGIN_ID);
  return join(homedir(), ".config", "magpie", PLUGIN_ID);
}

function settingsPath() {
  return join(pluginDataDir(), "settings.json");
}

function cleanStoredSettings(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  const stationUrl = sanitizeHttpUrl(raw.stationUrl, { originOnly: true });
  const gatewayUrl = sanitizeHttpUrl(raw.gatewayUrl, { originOnly: true });
  if (stationUrl) out.stationUrl = stationUrl;
  if (gatewayUrl) out.gatewayUrl = gatewayUrl;
  return out;
}

export function readStoredSettings() {
  try {
    const file = settingsPath();
    if (!existsSync(file)) return {};
    return cleanStoredSettings(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return {};
  }
}

export function saveStoredSettings(patch) {
  const dir = pluginDataDir();
  mkdirSync(dir, { recursive: true });
  const next = { ...readStoredSettings(), ...cleanStoredSettings(patch) };
  const file = settingsPath();
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  renameSync(tmp, file);
  return next;
}

export function resolveConfig(pluginOptions = {}) {
  const opts = pluginOptions && typeof pluginOptions === "object" ? pluginOptions : {};
  const stored = readStoredSettings();
  return {
    stationUrl:
      stored.stationUrl ||
      sanitizeHttpUrl(opts.stationUrl, { originOnly: true }) ||
      DEFAULT_STATION_URL,
    gatewayUrl:
      stored.gatewayUrl ||
      sanitizeHttpUrl(opts.gatewayUrl, { originOnly: true }) ||
      DEFAULT_GATEWAY_URL,
    // Secrets are accepted from plugin options only (never from the workbench
    // settings file and never echoed back to the browser).
    stationToken: typeof opts.stationToken === "string" ? opts.stationToken.trim() : "",
    gatewayKey: typeof opts.gatewayKey === "string" ? opts.gatewayKey.trim() : "",
  };
}
