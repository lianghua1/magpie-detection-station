// magpie-detection-station — Magpie plugin entry.
// One module provides:
//   • a page service (workbench UI on 127.0.0.1:43882 by default)
//   • MCP tools for every agent (status / projects / detect_* / reports / report / flag)
import { getPluginServiceInfo, startPluginServer, stopPluginServer, _internal as serverInternal } from "./lib/server.mjs";
import { buildTools } from "./lib/tools.mjs";
import { PLUGIN_ID } from "./lib/config.mjs";

export default {
  id: PLUGIN_ID,
  async server(input, options) {
    const opts = options && typeof options === "object" ? options : {};
    let tool = {};
    try {
      tool = buildTools(opts);
    } catch (err) {
      console.error("[detection-station] failed to build tools:", err?.stack || err);
    }
    try {
      startPluginServer(input, opts);
    } catch (err) {
      console.error("[detection-station] failed to start workbench service:", err?.stack || err);
    }
    return { tool };
  },
};

export const _internal = {
  ...serverInternal,
  getPluginServiceInfo,
  stopPluginServer,
};
