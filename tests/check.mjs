// Pre-publish preflight: `bun run check`.
// Verifies package metadata, files referenced by `magpie` metadata, the plugin
// entry contract (id + server() returning 8 tool hooks) and that the package
// tarball only carries runtime files. Makes no network calls and starts no server.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const ok = (condition, message) => {
  if (!condition) failures.push(message);
};

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
ok(pkg.name === "magpie-detection-station", "package name must be magpie-detection-station");
ok(/^\d+\.\d+\.\d+$/.test(pkg.version), "version must be semver x.y.z");
ok(pkg.type === "module", "type must be module");
ok(pkg.main === "./index.mjs", "main must be ./index.mjs");
ok(pkg.exports === "./index.mjs", "exports must be ./index.mjs");
ok(Array.isArray(pkg.files) && ["index.mjs", "lib", "page", "ui", "README.md", "LICENSE"].every((f) => pkg.files.includes(f)), "files must list index.mjs, lib, page, ui, README.md, LICENSE");
ok(pkg.keywords?.includes("magpie-plugin") && pkg.keywords?.includes("magpie"), "keywords must include magpie and magpie-plugin (used by Magpie's plugin search)");
ok(typeof pkg.description === "string" && pkg.description.length >= 40 && pkg.description.length <= 220, "description should be a short one-line explanation (used by Magpie's plugin search)");
ok(pkg.license === "MIT" && existsSync(join(ROOT, "LICENSE")), "LICENSE missing");
ok(existsSync(join(ROOT, "README.md")), "README.md missing");
ok(pkg.repository?.url?.includes("github.com/lianghua1/magpie-detection-station"), "repository.url must point at the GitHub repo");

// Every user-visible version marker must move together with package.json.
const { PLUGIN_VERSION } = await import("../lib/config.mjs");
ok(PLUGIN_VERSION === pkg.version, `lib/config.mjs PLUGIN_VERSION (${PLUGIN_VERSION}) must match package.json (${pkg.version})`);
ok(readFileSync(join(ROOT, "page/index.html"), "utf8").includes(`v${pkg.version} · MIT`), `page/index.html version chip must read v${pkg.version}`);
ok(readFileSync(join(ROOT, "ui/workbench.html"), "utf8").includes(`id="versionBadge">v${pkg.version}<`), `ui/workbench.html version badge must read v${pkg.version}`);
ok(readFileSync(join(ROOT, "ui/workbench.js"), "utf8").includes(`h.version || "${pkg.version}"`), `ui/workbench.js version fallback must be ${pkg.version}`);

const meta = pkg.magpie || {};
ok(typeof meta.name === "string" && meta.name.length > 0, "magpie.name missing");
ok(Boolean(meta.summary?.zh && meta.summary?.en), "magpie.summary.zh/en missing");
ok(Buffer.byteLength(meta.summary.zh, "utf8") <= 180, `magpie.summary.zh is ${Buffer.byteLength(meta.summary.zh, "utf8")} bytes; keep it concise (<= 180 bytes)`);
ok(Buffer.byteLength(meta.summary.en, "utf8") <= 180, `magpie.summary.en is ${Buffer.byteLength(meta.summary.en, "utf8")} bytes; keep it concise (<= 180 bytes)`);
ok(Buffer.byteLength(meta.name || "", "utf8") <= 30, "magpie.name must stay short (<= 30 bytes) so Magpie's installed list does not wrap");
ok(/^data:image\/svg\+xml;base64,/.test(meta.icon || ""), "magpie.icon must be an inline SVG data URI");
ok(meta.page?.file === "page/index.html" && existsSync(join(ROOT, meta.page.file)), "magpie.page.file missing on disk");
ok(meta.page?.icon === "page/icon.svg" && existsSync(join(ROOT, meta.page.icon)), "magpie.page.icon missing on disk");
ok(meta.page?.service?.port === 43882 && meta.page?.service?.option === "port", "magpie.page.service must be { port: 43882, option: 'port' }");
ok(Array.isArray(meta.actions) === false, "magpie.actions must stay omitted so the plugin list entry stays concise");
ok(Array.isArray(meta.permissions) === false, "magpie.permissions must stay omitted (page does not read Magpie data)");
ok(!readFileSync(join(ROOT, "page/app.js"), "utf8").includes("providers:list"), "page/app.js must not read Magpie providers:list");
ok(meta.options?.port === 43882 && meta.options?.stationUrl === "http://127.0.0.1:8795" && meta.options?.gatewayUrl === "http://127.0.0.1:3425", "magpie.options defaults changed unexpectedly");

for (const file of ["index.mjs", "lib/config.mjs", "lib/engine.mjs", "lib/magpie.mjs", "lib/server.mjs", "lib/station.mjs", "lib/tools.mjs", "page/index.html", "page/app.js", "page/style.css", "page/icon.svg", "ui/workbench.html", "ui/workbench.js", "ui/report-view.js", "ui/workbench.css"]) {
  ok(existsSync(join(ROOT, file)), `missing runtime file ${file}`);
}

const mod = await import("../index.mjs");
const plugin = mod.default;
ok(plugin?.id === "magpie-detection-station", "default export id mismatch");
ok(typeof plugin?.server === "function", "default export server() missing");

const { buildTools } = await import("../lib/tools.mjs");
const tools = buildTools({});
const names = Object.keys(tools).sort();
const expected = ["detect_cancel", "detect_start", "detect_status", "flag", "projects", "report", "reports", "status"];
ok(JSON.stringify(names) === JSON.stringify(expected), `tools mismatch: ${names.join(",")}`);
for (const name of expected) {
  ok(tools[name]?.description && tools[name]?.args && typeof tools[name]?.execute === "function", `tool ${name} is incomplete`);
}
ok(tools.detect_start.args.required?.includes("model"), "detect_start must require model");
ok(tools.flag.args.required?.includes("id") && tools.flag.args.required?.includes("flag"), "flag must require id and flag");
ok(tools.report.args.required?.includes("id"), "report must require id");

// The plugin must not read Magpie's credential stores.
const runtimeSources = ["index.mjs", "lib/config.mjs", "lib/engine.mjs", "lib/magpie.mjs", "lib/server.mjs", "lib/station.mjs", "lib/tools.mjs"]
  .map((f) => readFileSync(join(ROOT, f), "utf8"))
  .join("\n");
for (const forbidden of ["providers.json", "plugin-auth.json", "logins.json", "caller-keys.json"]) {
  ok(!runtimeSources.includes(forbidden), `runtime source references forbidden Magpie file ${forbidden}`);
}
ok(!/console\.log\([^)]*apiKey/i.test(runtimeSources), "runtime source logs apiKey");

if (failures.length) {
  console.error(`check failed (${failures.length}):`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exit(1);
}
console.log(`check ok: ${pkg.name}@${pkg.version} · ${names.length} tools · metadata/files/entry verified`);
