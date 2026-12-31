/**
 * dsh-windows-mcp — settings page tests.
 *
 * Two layers:
 *   1. the pure settings helpers (validation, storage, bridge round-trip);
 *   2. the host route the settings page talks to, exercised through the same
 *      fake cordis context the plugin tests use.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROFILE_BLOCK_BEGIN, PROFILE_BLOCK_END, bridgeOverrideBlock, writeBridgeOverride } from "../lib/dependency.js";
import { MIRROR_CANDIDATES, mirrorCandidates } from "../lib/mirrors.js";
import {
  DEFAULT_SETTINGS,
  SETTINGS_ROUTE,
  bridgeSettingsMatch,
  bridgeSettingsOf,
  defaultSettings,
  isOfficeProfile,
  normalizeSettings,
  readBridgeSettings,
  readSettings,
  settingsPath,
  writeSettings,
} from "../lib/settings.js";

function fakeResponse() {
  return {
    status: 0,
    headers: null,
    body: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      return this;
    },
    end(chunk) {
      this.body += typeof chunk === "string" ? chunk : "";
      return this;
    },
  };
}

function fakeRequest(method, body) {
  const listeners = new Map();
  return {
    method,
    on(event, listener) {
      listeners.set(event, listener);
      return this;
    },
    destroy() {},
    start() {
      if (body !== undefined && listeners.has("data")) listeners.get("data")(Buffer.from(body));
      if (listeners.has("end")) listeners.get("end")();
    },
  };
}

test("legacy Host profile hint uses presence only, even for a non-file marker", () => {
  const before = process.env.DSH_PROFILE_DIR;
  const profile = mkdtempSync(join(tmpdir(), "dwmc-marker-"));
  try {
    process.env.DSH_PROFILE_DIR = profile;
    assert.equal(isOfficeProfile(), false);
    mkdirSync(join(profile, "office-profile.json"));
    assert.equal(isOfficeProfile(), true);
  } finally {
    if (before === undefined) delete process.env.DSH_PROFILE_DIR;
    else process.env.DSH_PROFILE_DIR = before;
  }
});

test("settings normalisation clamps values and names what it replaced", () => {
  const { settings, problems } = normalizeSettings({
    bridge: {
      toolCallTimeoutMs: 1,
      excludeTools: ["App", "NotATool", "App"],
      screenshotScale: 0.5,
      screenshotBackend: "dxcam",
      disableFlash: "no",
    },
    plugin: { autoCheckUpdates: "yes", preferredMirror: "ustc", lazyTools: "yes", defaultGrant: "yes", welcomeSeen: "yes" },
  });

  assert.equal(settings.bridge.toolCallTimeoutMs, DEFAULT_SETTINGS.bridge.toolCallTimeoutMs);
  assert.deepEqual(settings.bridge.excludeTools, ["App"], "unknown tools and duplicates are dropped");
  assert.equal(settings.bridge.screenshotScale, 0.5);
  assert.equal(settings.bridge.screenshotBackend, "dxcam");
  assert.equal(settings.bridge.disableFlash, DEFAULT_SETTINGS.bridge.disableFlash);
  assert.equal(settings.plugin.autoCheckUpdates, true);
  assert.equal(settings.plugin.preferredMirror, "ustc");
  assert.equal(settings.plugin.lazyTools, true, "a non-boolean lazyTools falls back to the token-saving default");
  assert.equal(settings.plugin.defaultGrant, false, "a non-boolean defaultGrant falls back to granting nothing");
  assert.equal(settings.plugin.welcomeSeen, false, "a non-boolean welcomeSeen falls back to showing the welcome");

  for (const field of ["bridge.toolCallTimeoutMs", "bridge.excludeTools", "bridge.disableFlash", "plugin.autoCheckUpdates", "plugin.lazyTools", "plugin.defaultGrant", "plugin.welcomeSeen"]) {
    assert.ok(problems.includes(field), `${field} is reported as replaced`);
  }

  assert.equal(defaultSettings().plugin.lazyTools, true, "lazy tools ship on");
  assert.equal(normalizeSettings({ plugin: { lazyTools: false } }).settings.plugin.lazyTools, false, "turning it off is honoured");
  assert.equal(defaultSettings().plugin.defaultGrant, false, "new sessions ship blind");
  assert.equal(defaultSettings().plugin.welcomeSeen, false, "a fresh profile has not dismissed the welcome yet");
  assert.equal(
    normalizeSettings({ plugin: { defaultGrant: true } }).settings.plugin.defaultGrant,
    true,
    "opting into a default grant is honoured, and survives a round-trip",
  );
});

test("settings round-trip through the host file, and corruption falls back", () => {
  const home = mkdtempSync(join(tmpdir(), "dwmc-settings-"));

  assert.deepEqual(readSettings(home), defaultSettings(), "a missing file means defaults");

  const stored = writeSettings({ plugin: { autoCheckUpdates: false, preferredMirror: "nju" } }, home);
  assert.equal(stored.written, true);
  assert.ok(existsSync(settingsPath(home)));

  const back = readSettings(home);
  assert.equal(back.plugin.preferredMirror, "nju");
  assert.equal(back.plugin.autoCheckUpdates, false);
  assert.equal(back.bridge.toolCallTimeoutMs, DEFAULT_SETTINGS.bridge.toolCallTimeoutMs);

  // The default-grant flag is the one plugin setting a security decision hangs
  // on, so it has to survive the write/read pair exactly.
  writeSettings({ plugin: { defaultGrant: true } }, home);
  assert.equal(readSettings(home).plugin.defaultGrant, true);
  writeSettings({ plugin: { defaultGrant: false } }, home);
  assert.equal(readSettings(home).plugin.defaultGrant, false);

  // The welcome acknowledgement is the one plugin setting that a phone's
  // browser cannot be trusted to keep; it has to survive the same pair.
  writeSettings({ plugin: { welcomeSeen: true } }, home);
  assert.equal(readSettings(home).plugin.welcomeSeen, true);
  writeSettings({ plugin: { welcomeSeen: false } }, home);
  assert.equal(readSettings(home).plugin.welcomeSeen, false);

  writeFileSync(settingsPath(home), "{ not json", "utf8");
  assert.deepEqual(readSettings(home), defaultSettings(), "a corrupt file never throws");
});

test("the bridge row carries custom values and reads back unchanged", () => {
  const custom = defaultSettings();
  custom.bridge.toolCallTimeoutMs = 45000;
  custom.bridge.excludeTools = [];
  custom.bridge.screenshotScale = 0.5;
  custom.bridge.screenshotBackend = "mss";
  custom.bridge.disableFlash = false;

  const block = bridgeOverrideBlock("C:", { settings: custom.bridge, stamp: "2026-01-01T00:00:00.000Z", version: "9.9.9" });
  assert.match(block, /args: \[serve\]/u, "no --exclude-tools when nothing is hidden");
  assert.match(block, /toolCallTimeoutMs: 45000/u);
  assert.doesNotMatch(block, /WINDOWS_MCP_DISABLE_FLASH/u);
  assert.match(block, /WINDOWS_MCP_SCREENSHOT_SCALE: "0.5"/u);
  assert.match(block, /WINDOWS_MCP_SCREENSHOT_BACKEND: "mss"/u);

  const parsed = readBridgeSettings(block);
  assert.equal(parsed.toolCallTimeoutMs, 45000);
  assert.deepEqual(parsed.excludeTools, []);
  assert.equal(parsed.screenshotScale, 0.5);
  assert.equal(parsed.screenshotBackend, "mss");
  assert.equal(parsed.disableFlash, false);
  assert.equal(bridgeSettingsMatch(custom, block), true);
  assert.equal(bridgeSettingsMatch(defaultSettings(), block), false);
});

test("the default bridge row is unchanged and matches the defaults", () => {
  const block = bridgeOverrideBlock("C:\\uv\\windows-mcp.exe");
  assert.match(block, /args: \[serve, --exclude-tools, "App,PowerShell,FileSystem"\]/u);
  assert.match(block, /toolCallTimeoutMs: 120000/u);
  assert.match(
    block,
    /env: \{ ANONYMIZED_TELEMETRY: "false", WINDOWS_MCP_DISABLE_FLASH: "1", WINDOWS_MCP_SCREENSHOT_SCALE: "0.75" \}/u,
  );
  assert.equal(readBridgeSettings(block).toolCallTimeoutMs, 120000);
  assert.equal(bridgeSettingsMatch(defaultSettings(), block), true);
});

test("readBridgeSettings isolates windows-mcp-bridge from sibling rows inside the marker interval", () => {
  const custom = defaultSettings();
  custom.bridge.toolCallTimeoutMs = 45000;
  custom.bridge.excludeTools = [];
  custom.bridge.screenshotScale = 0.5;
  custom.bridge.screenshotBackend = "mss";
  custom.bridge.disableFlash = false;

  const bridgeBlock = bridgeOverrideBlock("C:\\uv\\windows-mcp.exe", {
    settings: custom.bridge,
    stamp: "2026-12-01T00:00:00.000Z",
    version: "0.2.21",
  });
  const foreignRow = [
    "- id: ds-harness-remote",
    '  name: "ds-harness-remote"',
    "  disabled: false",
    "  config:",
    '    args: [remote, --exclude-tools, "App,PowerShell"]',
    "    toolCallTimeoutMs: 9000",
    '    env: { WINDOWS_MCP_DISABLE_FLASH: "1", WINDOWS_MCP_SCREENSHOT_SCALE: "0.25", WINDOWS_MCP_SCREENSHOT_BACKEND: "pillow" }',
  ].join("\n");

  // Sibling row placed BEFORE windows-mcp-bridge inside the marker interval.
  const foreignBefore = bridgeBlock.replace(
    PROFILE_BLOCK_BEGIN,
    `${PROFILE_BLOCK_BEGIN}\n${foreignRow}`,
  );
  const parsedBefore = readBridgeSettings(foreignBefore);
  assert.equal(parsedBefore.toolCallTimeoutMs, 45000, "must ignore ds-harness-remote's toolCallTimeoutMs");
  assert.deepEqual(parsedBefore.excludeTools, [], "must ignore ds-harness-remote's args/--exclude-tools");
  assert.equal(parsedBefore.screenshotScale, 0.5, "must ignore ds-harness-remote's screenshot scale");
  assert.equal(parsedBefore.screenshotBackend, "mss", "must ignore ds-harness-remote's screenshot backend");
  assert.equal(parsedBefore.disableFlash, false, "must ignore ds-harness-remote's WINDOWS_MCP_DISABLE_FLASH");
  assert.equal(bridgeSettingsMatch(custom, foreignBefore), true);

  // Sibling row placed AFTER windows-mcp-bridge when optional keys are omitted
  // from windows-mcp-bridge (disableFlash=false and screenshotBackend="auto").
  const autoBackend = defaultSettings();
  autoBackend.bridge.toolCallTimeoutMs = 60000;
  autoBackend.bridge.excludeTools = ["PowerShell"];
  autoBackend.bridge.screenshotScale = 1;
  autoBackend.bridge.screenshotBackend = "auto";
  autoBackend.bridge.disableFlash = false;

  const autoBlock = bridgeOverrideBlock("C:\\uv\\windows-mcp.exe", {
    settings: autoBackend.bridge,
    stamp: "2026-12-01T00:00:00.000Z",
    version: "0.2.21",
  });
  const foreignAfter = autoBlock.replace(
    PROFILE_BLOCK_END,
    `${foreignRow}\n${PROFILE_BLOCK_END}`,
  );
  const parsedAfter = readBridgeSettings(foreignAfter);
  assert.equal(parsedAfter.toolCallTimeoutMs, 60000);
  assert.deepEqual(parsedAfter.excludeTools, ["PowerShell"]);
  assert.equal(parsedAfter.screenshotScale, 1);
  assert.equal(parsedAfter.screenshotBackend, undefined, "must not bleed into trailing ds-harness-remote's backend");
  assert.equal(parsedAfter.disableFlash, false, "must not bleed into trailing ds-harness-remote's disableFlash");
  assert.equal(bridgeSettingsMatch(autoBackend, foreignAfter), true);

  // Marker interval containing ONLY a sibling plugin (including a nested id key
  // under its config) must report no bridge row at all.
  const onlyForeign = [
    PROFILE_BLOCK_BEGIN,
    "- id: ds-harness-remote",
    "  config:",
    "    id: windows-mcp-bridge",
    "    toolCallTimeoutMs: 7777",
    '    args: [serve, --exclude-tools, "App"]',
    '    env: { WINDOWS_MCP_DISABLE_FLASH: "1", WINDOWS_MCP_SCREENSHOT_SCALE: "0.25", WINDOWS_MCP_SCREENSHOT_BACKEND: "dxcam" }',
    PROFILE_BLOCK_END,
  ].join("\n");
  assert.deepEqual(readBridgeSettings(onlyForeign), {
    toolCallTimeoutMs: undefined,
    excludeTools: undefined,
    screenshotScale: undefined,
    screenshotBackend: undefined,
    disableFlash: undefined,
  });
});

test("readBridgeSettings handles YAML row shapes, CRLF, comments, block scalars and multiline quotes", () => {
  // 1. `- name:` before `id: windows-mcp-bridge`
  const nameBeforeId = [
    PROFILE_BLOCK_BEGIN,
    '- name: "@deepseek-ai/dsh-mcp-client"',
    "  id: windows-mcp-bridge",
    "  config:",
    "    args: [serve]",
    "    toolCallTimeoutMs: 31000",
    '    env: { WINDOWS_MCP_SCREENSHOT_SCALE: "0.5" }',
    PROFILE_BLOCK_END,
  ].join("\n");
  assert.equal(readBridgeSettings(nameBeforeId).toolCallTimeoutMs, 31000);
  assert.equal(readBridgeSettings(nameBeforeId).screenshotScale, 0.5);
  assert.equal(readBridgeSettings(nameBeforeId).disableFlash, false);

  // 2. Bare `-` followed by newline
  const bareDash = [
    PROFILE_BLOCK_BEGIN,
    "-",
    "  id: windows-mcp-bridge",
    "  config:",
    "    toolCallTimeoutMs: 32000",
    PROFILE_BLOCK_END,
  ].join("\n");
  assert.equal(readBridgeSettings(bareDash).toolCallTimeoutMs, 32000);

  // 3. `- # comment` must not pin keyIndent to the `#` column
  const dashComment = [
    PROFILE_BLOCK_BEGIN,
    "- # bridge entry comment",
    "    id: windows-mcp-bridge",
    "    config:",
    "      toolCallTimeoutMs: 33000",
    '      env: { WINDOWS_MCP_DISABLE_FLASH: "1" }',
    PROFILE_BLOCK_END,
  ].join("\n");
  assert.equal(readBridgeSettings(dashComment).toolCallTimeoutMs, 33000);
  assert.equal(readBridgeSettings(dashComment).disableFlash, true);

  // 4. Leading spaces + CRLF line endings + trailing comment with leading whitespace
  const indentedCrlf = [
    PROFILE_BLOCK_BEGIN,
    "  - id: windows-mcp-bridge # active bridge",
    "    config:",
    "      args: [serve, --exclude-tools, \"App\"]",
    "      toolCallTimeoutMs: 34000",
    '      env: { WINDOWS_MCP_SCREENSHOT_BACKEND: "dxcam" }',
    PROFILE_BLOCK_END,
  ].join("\r\n");
  const parsedCrlf = readBridgeSettings(indentedCrlf);
  assert.equal(parsedCrlf.toolCallTimeoutMs, 34000);
  assert.deepEqual(parsedCrlf.excludeTools, ["App"]);
  assert.equal(parsedCrlf.screenshotBackend, "dxcam");
  assert.equal(parsedCrlf.disableFlash, false);

  // 5. `windows-mcp-bridge#other` is a distinct plain scalar, NOT a comment
  const hashInScalar = [
    PROFILE_BLOCK_BEGIN,
    "- id: windows-mcp-bridge#other",
    "  config:",
    "    toolCallTimeoutMs: 11111",
    "- id: windows-mcp-bridge",
    "  config:",
    "    toolCallTimeoutMs: 35000",
    PROFILE_BLOCK_END,
  ].join("\n");
  assert.equal(readBridgeSettings(hashInScalar).toolCallTimeoutMs, 35000);

  const onlyHashInScalar = [
    PROFILE_BLOCK_BEGIN,
    "- id: windows-mcp-bridge#other",
    "  config:",
    "    toolCallTimeoutMs: 11111",
    PROFILE_BLOCK_END,
  ].join("\n");
  assert.equal(readBridgeSettings(onlyHashInScalar).toolCallTimeoutMs, undefined);
  assert.equal(readBridgeSettings(onlyHashInScalar).disableFlash, undefined);

  // 6. Fake `id: windows-mcp-bridge` inside block scalars (`|` / `>-`) and
  // multiline single/double-quoted strings of sibling rows must be ignored.
  const fakeIdsInScalars = [
    PROFILE_BLOCK_BEGIN,
    "- name: ds-harness-remote-block",
    "  description: |",
    "    id: windows-mcp-bridge",
    "    toolCallTimeoutMs: 12345",
    "  folded: >-",
    "    id: windows-mcp-bridge",
    "  config:",
    "    toolCallTimeoutMs: 12345",
    "- |",
    "  id: windows-mcp-bridge",
    "  toolCallTimeoutMs: 22222",
    '- name: "ds-harness-remote-dq',
    "  id: windows-mcp-bridge",
    '  still quoted"',
    "  config:",
    "    toolCallTimeoutMs: 23456",
    "- name: 'ds-harness-remote-sq",
    "  id: windows-mcp-bridge",
    "  still quoted'",
    "  config:",
    "    toolCallTimeoutMs: 24567",
    "- id: windows-mcp-bridge",
    "  config:",
    "    toolCallTimeoutMs: 36000",
    '    env: { WINDOWS_MCP_SCREENSHOT_SCALE: "0.75" }',
    PROFILE_BLOCK_END,
  ].join("\n");
  const parsedScalars = readBridgeSettings(fakeIdsInScalars);
  assert.equal(parsedScalars.toolCallTimeoutMs, 36000, "must skip fake ids inside block scalars and multiline quotes");
  assert.equal(parsedScalars.screenshotScale, 0.75);
  assert.equal(parsedScalars.disableFlash, false);
});

test("the profile writer keeps the user settings when it rewrites the patch", () => {
  const home = mkdtempSync(join(tmpdir(), "dwmc-settings-write-"));
  const profile = join(home, "profiles", "test");
  mkdirSync(join(profile, "node_modules", "dsh-windows-mcp"), { recursive: true });
  writeFileSync(join(profile, "cordis.patch.yml"), "# my patch layer\n", "utf8");
  const executable = join(home, "windows-mcp.exe");
  writeFileSync(executable, "", "utf8");

  const custom = defaultSettings();
  custom.bridge.toolCallTimeoutMs = 30000;
  custom.bridge.excludeTools = ["PowerShell"];

  const result = writeBridgeOverride(executable, {
    home,
    env: { DSH_PROFILE_DIR: profile },
    version: "0.2.1",
    settings: bridgeSettingsOf(custom),
  });
  assert.equal(result.ok, true);
  const text = readFileSync(result.path, "utf8");
  assert.match(text, /toolCallTimeoutMs: 30000/u);
  assert.match(text, /--exclude-tools, "PowerShell"/u);
  assert.match(text, /# my patch layer/u, "the rest of the file survives");
  assert.equal(bridgeSettingsMatch(custom, text), true);
});

test("mirror candidates honour a pinned mirror and keep the shipped order otherwise", () => {
  const pinned = mirrorCandidates("ustc");
  assert.equal(pinned[0].id, "ustc");
  assert.equal(pinned.length, MIRROR_CANDIDATES.length);
  assert.deepEqual(mirrorCandidates("auto").map((mirror) => mirror.id), MIRROR_CANDIDATES.map((mirror) => mirror.id));
  assert.deepEqual(mirrorCandidates("nope").map((mirror) => mirror.id), MIRROR_CANDIDATES.map((mirror) => mirror.id));
});

test("the host registers the settings route and answers GET/POST", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw Error("offline"); });
  const home = mkdtempSync(join(tmpdir(), "dwmc-settings-route-"));
  process.env.DSH_HOME = home;
  const fresh = await import(`../lib/index.js?settings-route=${Date.now()}`);

  const routes = new Map();
  const tools = { schemas: () => [["mcp__windows__Screenshot", {}]] };
  fresh.apply({
    logger: { warn() {} },
    inject(services, callback) {
      if (services.includes("webServer")) {
        callback({
          webServer: {
            register(candidate) {
              routes.set(candidate.path, candidate);
              return () => {};
            },
          },
          get: (key) => (key === "tools" ? tools : undefined),
        });
        return;
      }
      callback({ tools: { register() { return () => {}; }, guard() { return () => {}; } } });
    },
  });

  const route = routes.get(SETTINGS_ROUTE);
  assert.ok(route, "the settings route must be registered");
  assert.equal(route.kind, "exact");

  const get = fakeResponse();
  route.handler({ method: "GET" }, get);
  assert.equal(get.status, 200);
  const body = JSON.parse(get.body);
  assert.equal(body.settings.bridge.toolCallTimeoutMs, 120000);
  assert.equal(body.settings.plugin.preferredMirror, "auto");
  assert.equal(typeof body.pluginVersion, "string");
  assert.equal(body.restartRequired, false, "the shipped defaults need no restart");

  const post = fakeResponse();
  const request = fakeRequest("POST", JSON.stringify({ settings: { plugin: { autoCheckUpdates: false, preferredMirror: "ustc" } } }));
  route.handler(request, post);
  request.start();
  assert.equal(post.status, 200);
  const saved = JSON.parse(post.body);
  assert.equal(saved.ok, true, "a plugin-only change writes no patch row");
  assert.equal(saved.settings.plugin.autoCheckUpdates, false);
  assert.equal(saved.settings.plugin.preferredMirror, "ustc");
  assert.equal(JSON.parse(readFileSync(join(home, "dsh-windows-mcp.settings.json"), "utf8")).plugin.preferredMirror, "ustc");

  const bridgeChange = fakeResponse();
  const bridgeRequest = fakeRequest("POST", JSON.stringify({ settings: { bridge: { screenshotScale: 0.5 } } }));
  route.handler(bridgeRequest, bridgeChange);
  bridgeRequest.start();
  assert.equal(bridgeChange.status, 200);
  const changed = JSON.parse(bridgeChange.body);
  assert.equal(changed.settings.bridge.screenshotScale, 0.5, "the value is stored even without an install");
  assert.equal(changed.restartRequired, true, "a bridge change only applies after a restart");

  const wrongMethod = fakeResponse();
  route.handler({ method: "DELETE" }, wrongMethod);
  assert.equal(wrongMethod.status, 405);

  const badBody = fakeResponse();
  const badRequest = fakeRequest("POST", "{ nope");
  route.handler(badRequest, badBody);
  badRequest.start();
  assert.equal(badBody.status, 400);
});
