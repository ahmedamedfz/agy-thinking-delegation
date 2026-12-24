import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_HUB_CONFIG,
  ensureAuthToken,
  interpolateHeaders,
  loadHubConfig,
  resolveHubPaths,
  watchHubConfig,
} from "../dist/hub-config.js";
import { MetricsTracker } from "../dist/metrics.js";

test("resolveHubPaths resolves default and custom base directories", () => {
  const defaultPaths = resolveHubPaths();
  assert.equal(defaultPaths.dir, path.join(os.homedir(), ".agy-mcp-hub"));
  assert.equal(defaultPaths.configPath, path.join(defaultPaths.dir, "unified-mcp.json"));
  assert.equal(defaultPaths.tokenPath, path.join(defaultPaths.dir, "auth.token"));
  assert.equal(defaultPaths.daemonPath, path.join(defaultPaths.dir, "daemon.json"));
  assert.equal(defaultPaths.lockPath, path.join(defaultPaths.dir, "hub.lock"));

  const customPaths = resolveHubPaths("/tmp/custom-hub-dir");
  assert.equal(customPaths.dir, "/tmp/custom-hub-dir");
  assert.equal(customPaths.configPath, "/tmp/custom-hub-dir/unified-mcp.json");
  assert.equal(customPaths.tokenPath, "/tmp/custom-hub-dir/auth.token");
  assert.equal(customPaths.daemonPath, "/tmp/custom-hub-dir/daemon.json");
  assert.equal(customPaths.lockPath, "/tmp/custom-hub-dir/hub.lock");
});

test("loadHubConfig on missing path returns DEFAULT_HUB_CONFIG with usedDefaults=true", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-config-missing-"));
  try {
    const missingPath = path.join(tmpDir, "unified-mcp.json");
    const result = await loadHubConfig(missingPath, {});

    assert.equal(result.usedDefaults, true);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.config.version, 1);
    assert.equal(result.config.hub.port, 47892);
    assert.equal(result.config.hub.chromeBridgePort, 47891);
    assert.equal(result.config.geminiApp.triggerMode, "auto");
    assert.equal(result.config.antigravity.autoLaunch, true);
    assert.deepEqual(result.config, DEFAULT_HUB_CONFIG);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("loadHubConfig on malformed JSON returns defaults and warnings without throwing", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-config-badjson-"));
  try {
    const configPath = path.join(tmpDir, "unified-mcp.json");
    await fs.writeFile(configPath, "{ not valid json !!!", "utf8");

    const result = await loadHubConfig(configPath, {});
    assert.equal(result.usedDefaults, true);
    assert.ok(result.warnings.length > 0);
    assert.equal(result.config.hub.port, 47892);
    assert.equal(result.config.geminiApp.triggerMode, "auto");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("loadHubConfig on invalid schema returns defaults and warnings without throwing", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-config-badschema-"));
  try {
    const configPath = path.join(tmpDir, "unified-mcp.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        geminiApp: { triggerMode: "invalid-mode" },
      }),
      "utf8"
    );

    const result = await loadHubConfig(configPath, {});
    assert.equal(result.usedDefaults, true);
    assert.ok(result.warnings.length > 0);
    assert.deepEqual(result.config, DEFAULT_HUB_CONFIG);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("interpolateHeaders and loadHubConfig handle secrets safely and disable servers with missing env vars", async () => {
  const secretValue = "sk-top-secret-never-log-this-999";
  const interpolated = interpolateHeaders(
    {
      Authorization: "Bearer ${PRESENT_SECRET}",
      "X-Other": "prefix-${MISSING_SECRET}-suffix",
    },
    { PRESENT_SECRET: secretValue }
  );

  assert.equal(interpolated.resolved.Authorization, `Bearer ${secretValue}`);
  assert.deepEqual(interpolated.missingVars, ["MISSING_SECRET"]);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-config-env-"));
  try {
    const configPath = path.join(tmpDir, "unified-mcp.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        hub: { port: 47892, chromeBridgePort: 47891 },
        downstreamServers: {
          "good-remote": {
            transport: "http",
            url: "https://good.example.internal/mcp",
            headers: {
              Authorization: "Bearer ${PRESENT_SECRET}",
            },
            clients: ["antigravity", "gemini-app"],
            enabled: true,
          },
          "broken-remote": {
            transport: "sse",
            url: "https://broken.example.internal/sse",
            headers: {
              Authorization: "Bearer ${MISSING_SECRET}",
            },
            clients: ["antigravity"],
            enabled: true,
          },
        },
      }),
      "utf8"
    );

    const result = await loadHubConfig(configPath, { PRESENT_SECRET: secretValue });
    assert.equal(result.usedDefaults, false);
    assert.ok(result.interpolatedSecrets["good-remote"]?.includes(secretValue));

    const goodServer = result.config.downstreamServers["good-remote"];
    assert.equal(goodServer.enabled, true);
    assert.equal(goodServer.transport, "http");
    if (goodServer.transport === "http") {
      assert.equal(goodServer.headers.Authorization, `Bearer ${secretValue}`);
    }

    const brokenServer = result.config.downstreamServers["broken-remote"];
    assert.equal(brokenServer.enabled, false);
    assert.ok(result.warnings.some((w) => w.includes("broken-remote") && w.includes("MISSING_SECRET")));
    for (const warning of result.warnings) {
      assert.equal(warning.includes(secretValue), false);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("ensureAuthToken generates 64-char hex token, preserves it, and sets 0600 on POSIX", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-token-"));
  try {
    const tokenPath = path.join(tmpDir, "nested", "auth.token");
    const first = await ensureAuthToken(tokenPath);
    assert.match(first, /^[0-9a-f]{64}$/);

    const second = await ensureAuthToken(tokenPath);
    assert.equal(second, first);

    if (process.platform !== "win32") {
      const stat = await fs.stat(tokenPath);
      assert.equal(stat.mode & 0o777, 0o600);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("MetricsTracker records gemini_app and antigravity and computes utilizationSharePercent", () => {
  const tracker = new MetricsTracker();

  const emptySummary = tracker.getSummary();
  assert.deepEqual(emptySummary.utilizationSharePercent, {
    gemini: 0,
    deepseek: 0,
    gemini_app: 0,
    antigravity: 0,
  });

  for (let i = 0; i < 3; i += 1) {
    tracker.record({
      tool: "ask_web_ai",
      provider: "gemini_app",
      status: "completed",
      durationMs: 1200,
    });
  }

  tracker.record({
    tool: "ask_web_ai",
    provider: "deepseek",
    status: "completed",
    durationMs: 1500,
  });

  const summary = tracker.getSummary();
  assert.equal(summary.totals.requests, 4);
  assert.equal(summary.byProvider.gemini_app.requests, 3);
  assert.equal(summary.byProvider.deepseek.requests, 1);
  assert.equal(summary.byProvider.gemini.requests, 0);
  assert.equal(summary.byProvider.antigravity.requests, 0);
  assert.equal(summary.utilizationSharePercent.gemini_app, 75);
  assert.equal(summary.utilizationSharePercent.deepseek, 25);
  assert.equal(summary.utilizationSharePercent.gemini, 0);
  assert.equal(summary.utilizationSharePercent.antigravity, 0);

  tracker.record({
    tool: "invoke_antigravity",
    provider: "antigravity",
    status: "completed",
    durationMs: 2000,
  });

  const afterAntigravity = tracker.getSummary();
  assert.equal(afterAntigravity.byProvider.antigravity.requests, 1);
  assert.equal(afterAntigravity.utilizationSharePercent.gemini_app, 60);
  assert.equal(afterAntigravity.utilizationSharePercent.deepseek, 20);
  assert.equal(afterAntigravity.utilizationSharePercent.antigravity, 20);
  assert.equal(afterAntigravity.utilizationSharePercent.gemini, 0);

  tracker.reset();
  const resetSummary = tracker.getSummary();
  assert.equal(resetSummary.totals.requests, 0);
  assert.deepEqual(resetSummary.utilizationSharePercent, {
    gemini: 0,
    deepseek: 0,
    gemini_app: 0,
    antigravity: 0,
  });
});

test("loadHubConfig parses stdio downstream server and watchHubConfig reloads on change", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-watch-"));
  const configPath = path.join(tmpDir, "unified-mcp.json");
  await fs.writeFile(
    configPath,
    JSON.stringify({
      version: 1,
      downstreamServers: {
        local: {
          transport: "stdio",
          command: "node",
          args: ["server.js"],
          clients: ["antigravity"],
          enabled: true,
        },
      },
    }),
    "utf8"
  );

  const initial = await loadHubConfig(configPath, {});
  assert.equal(initial.usedDefaults, false);
  assert.equal(initial.config.downstreamServers.local.transport, "stdio");

  let resolveReload;
  const reloaded = new Promise((resolve) => {
    resolveReload = resolve;
  });

  const watcher = watchHubConfig(
    configPath,
    (result) => {
      if (!result.usedDefaults && result.config.hub.port === 47955) {
        resolveReload(result);
      }
    },
    30
  );

  try {
    await new Promise((r) => setTimeout(r, 50));
    await fs.writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        hub: { port: 47955, chromeBridgePort: 47891 },
      }),
      "utf8"
    );

    const result = await Promise.race([
      reloaded,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for watchHubConfig reload")), 3000)
      ),
    ]);
    assert.equal(result.config.hub.port, 47955);
  } finally {
    watcher.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
