import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import { DownstreamPool } from "../dist/downstream-pool.js";
import { loadHubConfig } from "../dist/hub-config.js";

async function writeMockStdioServer(dir, filename = "mock-stdio-mcp.mjs") {
  const sdkServerMcpUrl = pathToFileURL(
    path.resolve("node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js")
  ).href;
  const sdkServerStdioUrl = pathToFileURL(
    path.resolve("node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js")
  ).href;
  const zodUrl = pathToFileURL(path.resolve("node_modules/zod/index.js")).href;

  const scriptPath = path.join(dir, filename);
  const script = `
import { McpServer } from ${JSON.stringify(sdkServerMcpUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkServerStdioUrl)};
import { z } from ${JSON.stringify(zodUrl)};

const server = new McpServer({ name: "mock-stdio", version: "1.0.0" });
server.registerTool(
  "echo",
  {
    description: "Echo input text",
    inputSchema: { text: z.string() },
  },
  async ({ text }) => ({
    content: [{ type: "text", text }],
  })
);

const transport = new StdioServerTransport();
await server.connect(transport);
process.stdin.on("end", () => {
  process.exit(0);
});
`;
  await fs.writeFile(scriptPath, script, "utf8");
  return scriptPath;
}

async function startMockHttpMcpServer(expectedAuthHeader) {
  const seenAuthHeaders = [];
  const activeServers = new Set();

  const createStatelessInstance = () => {
    const server = new McpServer({ name: "mock-http", version: "1.0.0" });
    server.registerTool(
      "ping_remote",
      {
        description: "Remote ping tool",
        inputSchema: { msg: z.string() },
      },
      async ({ msg }) => ({
        content: [{ type: "text", text: `remote:${msg}` }],
      })
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    return { server, transport };
  };

  const httpServer = http.createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (typeof auth === "string") {
      seenAuthHeaders.push(auth);
    }
    if (expectedAuthHeader && auth !== expectedAuthHeader) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const instance = createStatelessInstance();
    activeServers.add(instance);
    res.on("close", () => {
      activeServers.delete(instance);
      void instance.transport.close();
      void instance.server.close();
    });
    await instance.server.connect(instance.transport);
    await instance.transport.handleRequest(req, res);
  });

  await new Promise((resolve) => {
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    seenAuthHeaders,
    close: async () => {
      for (const instance of activeServers) {
        await instance.transport.close();
        await instance.server.close();
      }
      activeServers.clear();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
}

test("DownstreamPool connects healthy stdio server, namespaces tools, calls tool, and isolates broken servers", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-downstream-pool-"));
  const pool = new DownstreamPool({ connectTimeoutMs: 2000 });

  try {
    const scriptPath = await writeMockStdioServer(tmpDir);

    const firstSync = await pool.sync({
      mock_srv: {
        transport: "stdio",
        command: process.execPath,
        args: [scriptPath],
        env: {},
        clients: ["antigravity", "gemini-app"],
        enabled: true,
      },
    });

    assert.equal(firstSync.changed, true);
    assert.deepEqual(firstSync.statuses, [
      {
        name: "mock_srv",
        transport: "stdio",
        status: "connected",
        toolCount: 1,
        clients: ["antigravity", "gemini-app"],
      },
    ]);

    const toolsForGemini = pool.listToolsForClient("gemini-app");
    assert.equal(toolsForGemini.length, 1);
    assert.equal(toolsForGemini[0].name, "mock_srv__echo");
    assert.equal(toolsForGemini[0].serverName, "mock_srv");
    assert.equal(toolsForGemini[0].originalName, "echo");

    const callResult = await pool.callTool(
      "mock_srv__echo",
      { text: "hi" },
      "gemini-app"
    );
    assert.equal(callResult.isError, undefined);
    assert.deepEqual(callResult.content, [{ type: "text", text: "hi" }]);

    // Re-syncing identical config should be a no-op
    const unchangedSync = await pool.sync({
      mock_srv: {
        transport: "stdio",
        command: process.execPath,
        args: [scriptPath],
        env: {},
        clients: ["antigravity", "gemini-app"],
        enabled: true,
      },
    });
    assert.equal(unchangedSync.changed, false);

    // Focus #2 isolation: adding a broken server marks it degraded without disrupting mock_srv
    const secondSync = await pool.sync({
      mock_srv: {
        transport: "stdio",
        command: process.execPath,
        args: [scriptPath],
        env: {},
        clients: ["antigravity", "gemini-app"],
        enabled: true,
      },
      broken_srv: {
        transport: "stdio",
        command: "nonexistent-binary-xyz",
        args: [],
        env: {},
        clients: ["antigravity", "gemini-app"],
        enabled: true,
      },
    });

    assert.equal(secondSync.changed, true);
    const statusesByName = Object.fromEntries(
      secondSync.statuses.map((s) => [s.name, s])
    );
    assert.equal(statusesByName.mock_srv.status, "connected");
    assert.equal(statusesByName.mock_srv.toolCount, 1);
    assert.equal(statusesByName.broken_srv.status, "degraded");
    assert.equal(statusesByName.broken_srv.toolCount, 0);
    assert.ok(statusesByName.broken_srv.error && statusesByName.broken_srv.error.length > 0);

    // Healthy server remains callable
    const stillWorking = await pool.callTool(
      "mock_srv__echo",
      { text: "still-ok" },
      "gemini-app"
    );
    assert.deepEqual(stillWorking.content, [{ type: "text", text: "still-ok" }]);

    // Removing mock_srv closes it and returns changed: true
    const removedSync = await pool.sync({
      broken_srv: {
        transport: "stdio",
        command: "nonexistent-binary-xyz",
        args: [],
        env: {},
        clients: ["antigravity", "gemini-app"],
        enabled: true,
      },
    });
    assert.equal(removedSync.changed, true);
    assert.deepEqual(pool.listToolsForClient("gemini-app"), []);
    assert.equal(
      pool.getStatuses().some((s) => s.name === "mock_srv"),
      false
    );
  } finally {
    await pool.closeAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("DownstreamPool enforces per-client tool filtering and access control", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-downstream-filter-"));
  const pool = new DownstreamPool({ connectTimeoutMs: 2000 });

  try {
    const scriptPath = await writeMockStdioServer(tmpDir);

    await pool.sync({
      ag_only: {
        transport: "stdio",
        command: process.execPath,
        args: [scriptPath],
        env: {},
        clients: ["antigravity"],
        enabled: true,
      },
    });

    const agTools = pool.listToolsForClient("antigravity");
    const geminiTools = pool.listToolsForClient("gemini-app");
    assert.deepEqual(
      agTools.map((t) => t.name),
      ["ag_only__echo"]
    );
    assert.deepEqual(geminiTools, []);

    await assert.rejects(
      () => pool.callTool("ag_only__echo", { text: "blocked" }, "gemini-app"),
      /access denied|not available/i
    );

    const agResult = await pool.callTool(
      "ag_only__echo",
      { text: "allowed" },
      "antigravity"
    );
    assert.deepEqual(agResult.content, [{ type: "text", text: "allowed" }]);
  } finally {
    await pool.closeAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("DownstreamPool interpolates remote headers, disables servers with missing env vars, and never leaks secrets", async () => {
  const secretToken = "sk-downstream-super-secret-token-98765";
  const mockHttp = await startMockHttpMcpServer(`Bearer ${secretToken}`);
  const pool = new DownstreamPool({ connectTimeoutMs: 2000 });

  try {
    const syncResult = await pool.sync(
      {
        remote_ok: {
          transport: "http",
          url: mockHttp.url,
          headers: {
            Authorization: "Bearer ${REMOTE_API_TOKEN}",
          },
          clients: ["antigravity", "gemini-app"],
          enabled: true,
        },
        remote_missing_env: {
          transport: "sse",
          url: "http://127.0.0.1:59999/sse",
          headers: {
            Authorization: "Bearer ${MISSING_REMOTE_TOKEN}",
          },
          clients: ["antigravity"],
          enabled: true,
        },
        remote_bad_auth: {
          transport: "http",
          url: mockHttp.url,
          headers: {
            Authorization: "Bearer ${WRONG_TOKEN}",
          },
          clients: ["antigravity"],
          enabled: true,
        },
      },
      {
        REMOTE_API_TOKEN: secretToken,
        WRONG_TOKEN: "wrong-secret-never-leak-xyz",
      }
    );

    assert.equal(syncResult.changed, true);
    const byName = Object.fromEntries(
      syncResult.statuses.map((s) => [s.name, s])
    );

    assert.equal(byName.remote_ok.status, "connected", byName.remote_ok.error);
    assert.equal(byName.remote_ok.toolCount, 1);
    assert.ok(mockHttp.seenAuthHeaders.includes(`Bearer ${secretToken}`));

    const callRes = await pool.callTool(
      "remote_ok__ping_remote",
      { msg: "pong" },
      "gemini-app"
    );
    assert.deepEqual(callRes.content, [{ type: "text", text: "remote:pong" }]);

    assert.equal(byName.remote_missing_env.status, "disabled");
    assert.match(byName.remote_missing_env.error ?? "", /MISSING_REMOTE_TOKEN/);

    assert.equal(byName.remote_bad_auth.status, "degraded");
    for (const status of syncResult.statuses) {
      if (status.error) {
        assert.equal(status.error.includes(secretToken), false);
        assert.equal(status.error.includes("wrong-secret-never-leak-xyz"), false);
      }
    }
  } finally {
    await pool.closeAll();
    await mockHttp.close();
  }
});

test("DownstreamPool handles disabled servers and connect timeouts cleanly without leaking processes", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-downstream-timeout-"));
  const pool = new DownstreamPool({ connectTimeoutMs: 150 });

  try {
    const hangScript = path.join(tmpDir, "hang.mjs");
    await fs.writeFile(
      hangScript,
      `setInterval(() => {}, 60_000);\nprocess.stdin.on("end", () => process.exit(0));\n`,
      "utf8"
    );

    const res = await pool.sync({
      disabled_srv: {
        transport: "stdio",
        command: "nonexistent-disabled-cmd",
        args: [],
        env: {},
        clients: ["antigravity"],
        enabled: false,
      },
      hanging_srv: {
        transport: "stdio",
        command: process.execPath,
        args: [hangScript],
        env: {},
        clients: ["antigravity", "gemini-app"],
        enabled: true,
      },
    });

    assert.equal(res.changed, true);
    const byName = Object.fromEntries(res.statuses.map((s) => [s.name, s]));
    assert.equal(byName.disabled_srv.status, "disabled");
    assert.equal(byName.disabled_srv.toolCount, 0);
    assert.equal(byName.hanging_srv.status, "degraded");
    assert.match(byName.hanging_srv.error ?? "", /Timed out/i);
  } finally {
    await pool.closeAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

async function startMockSseMcpServer(expectedAuthHeader) {
  const seenRequests = [];
  const sessions = new Map();
  let latestRes = null;

  const httpServer = http.createServer(async (req, res) => {
    const auth = req.headers.authorization;
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    seenRequests.push({ method: req.method, pathname: reqUrl.pathname, auth });

    if (expectedAuthHeader && auth !== expectedAuthHeader) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/sse") {
      latestRes = res;
      const server = new McpServer({ name: "mock-sse", version: "1.0.0" });
      server.registerTool(
        "ping_sse",
        {
          description: "SSE ping tool",
          inputSchema: { msg: z.string() },
        },
        async ({ msg }) => ({
          content: [{ type: "text", text: `sse:${msg}` }],
        })
      );

      const transport = new SSEServerTransport("/messages", res);
      sessions.set(transport.sessionId, { server, transport });
      transport.onclose = () => {
        sessions.delete(transport.sessionId);
      };
      await server.connect(transport);
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/messages") {
      const sessionId = reqUrl.searchParams.get("sessionId") ?? "";
      const session = sessions.get(sessionId);
      if (!session) {
        res.writeHead(404).end("Unknown session");
        return;
      }
      await session.transport.handlePostMessage(req, res);
      return;
    }

    res.writeHead(404).end("Not found");
  });

  await new Promise((resolve) => {
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}/sse`,
    seenRequests,
    emitMalformedEvent: (payload) => {
      latestRes?.write(`data: ${payload}\n\n`);
    },
    close: async () => {
      for (const { transport, server } of sessions.values()) {
        await transport.close();
        await server.close();
      }
      sessions.clear();
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
}

test("DownstreamPool connects live SSE server, forwards interpolated headers, invokes tools, and sanitizes runtime SSE errors", async () => {
  const sseToken = "sk-sse-99";
  const mockSse = await startMockSseMcpServer(`Bearer ${sseToken}`);
  const pool = new DownstreamPool({ connectTimeoutMs: 2000 });

  try {
    const syncRes = await pool.sync(
      {
        mock_sse: {
          transport: "sse",
          url: mockSse.url,
          headers: {
            Authorization: "Bearer ${SSE_API_TOKEN}",
          },
          clients: ["antigravity", "gemini-app"],
          enabled: true,
        },
      },
      { SSE_API_TOKEN: sseToken }
    );

    assert.equal(syncRes.changed, true);
    assert.deepEqual(syncRes.statuses, [
      {
        name: "mock_sse",
        transport: "sse",
        status: "connected",
        toolCount: 1,
        clients: ["antigravity", "gemini-app"],
      },
    ]);

    const tools = pool.listToolsForClient("antigravity");
    assert.deepEqual(
      tools.map((t) => t.name),
      ["mock_sse__ping_sse"]
    );

    const callRes = await pool.callTool(
      "mock_sse__ping_sse",
      { msg: "hello" },
      "antigravity"
    );
    assert.deepEqual(callRes.content, [{ type: "text", text: "sse:hello" }]);

    assert.ok(
      mockSse.seenRequests.some(
        (r) => r.method === "GET" && r.pathname === "/sse" && r.auth === `Bearer ${sseToken}`
      )
    );
    assert.ok(
      mockSse.seenRequests.some(
        (r) => r.method === "POST" && r.pathname === "/messages" && r.auth === `Bearer ${sseToken}`
      )
    );

    // Emit a runtime SSE message error containing the secret token and verify sanitization + degraded status
    mockSse.emitMalformedEvent(sseToken);
    await new Promise((r) => setTimeout(r, 30));
    const degradedSse = pool.getStatuses()[0];
    assert.equal(degradedSse.status, "degraded");
    assert.equal(degradedSse.toolCount, 0);
    assert.ok(degradedSse.error && degradedSse.error.includes("[REDACTED]"));
    assert.equal(degradedSse.error.includes(sseToken), false);
  } finally {
    await pool.closeAll();
    await mockSse.close();
  }
});

test("DownstreamPool captures runtime transport.onerror, transitions to degraded, and preserves error across onclose", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-downstream-onerror-"));
  const pool = new DownstreamPool({ connectTimeoutMs: 2000 });

  try {
    const sdkServerMcpUrl = pathToFileURL(
      path.resolve("node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js")
    ).href;
    const sdkServerStdioUrl = pathToFileURL(
      path.resolve("node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js")
    ).href;
    const zodUrl = pathToFileURL(path.resolve("node_modules/zod/index.js")).href;

    const corruptScript = path.join(tmpDir, "corrupt-stdio-mcp.mjs");
    await fs.writeFile(
      corruptScript,
      `
import { McpServer } from ${JSON.stringify(sdkServerMcpUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkServerStdioUrl)};
import { z } from ${JSON.stringify(zodUrl)};

const server = new McpServer({ name: "corrupt-stdio", version: "1.0.0" });
server.registerTool(
  "trigger_corrupt",
  {
    description: "Reply then emit invalid JSON-RPC stdout",
    inputSchema: { exitAfterMs: z.number().optional() },
  },
  async ({ exitAfterMs }) => {
    setTimeout(() => {
      process.stdout.write("not-valid-json-runtime-error\\n");
      if (typeof exitAfterMs === "number") {
        setTimeout(() => process.exit(1), exitAfterMs);
      }
    }, 10);
    return { content: [{ type: "text", text: "armed" }] };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
process.stdin.on("end", () => process.exit(0));
`,
      "utf8"
    );

    await pool.sync({
      corrupt_srv: {
        transport: "stdio",
        command: process.execPath,
        args: [corruptScript],
        env: {},
        clients: ["antigravity"],
        enabled: true,
      },
    });

    assert.equal(pool.getStatuses()[0].status, "connected");
    const armed = await pool.callTool(
      "corrupt_srv__trigger_corrupt",
      { exitAfterMs: 60 },
      "antigravity"
    );
    assert.deepEqual(armed.content, [{ type: "text", text: "armed" }]);

    // Wait for runtime transport.onerror (while process is still running, before exitAfterMs=60)
    await new Promise((r) => setTimeout(r, 35));
    const degradedBeforeExit = pool.getStatuses()[0];
    assert.equal(degradedBeforeExit.status, "degraded");
    assert.equal(degradedBeforeExit.toolCount, 0);
    assert.ok(degradedBeforeExit.error && degradedBeforeExit.error.length > 0);
    assert.notEqual(degradedBeforeExit.error, "Downstream connection closed unexpectedly");
    assert.deepEqual(pool.listToolsForClient("antigravity"), []);

    // Wait for child process exit (onclose) and confirm captured transport error is preserved
    await new Promise((r) => setTimeout(r, 80));
    const degradedAfterClose = pool.getStatuses()[0];
    assert.equal(degradedAfterClose.status, "degraded");
    assert.equal(degradedAfterClose.error, degradedBeforeExit.error);
  } finally {
    await pool.closeAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Regression: loadHubConfig -> DownstreamPool.sync redacts interpolated secrets in non-standard headers on connect and runtime errors", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-downstream-custom-secret-"));
  const customSecret = "custom-header-secret-value-xyz-7788";
  const sseCustomSecret = "x-sec-99";
  const pool = new DownstreamPool({ connectTimeoutMs: 2000 });

  // HTTP server that echoes X-Custom-Header in an error body during connect.
  const echoHttpServer = http.createServer((req, res) => {
    const hdr = req.headers["x-custom-header"] ?? "";
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `rejected custom header ${hdr}` }));
  });
  await new Promise((resolve) => echoHttpServer.listen(0, "127.0.0.1", resolve));
  const echoPort = echoHttpServer.address().port;

  // SSE server that emits a malformed event containing the custom secret after connect.
  const mockSse = await startMockSseMcpServer();

  try {
    const configPath = path.join(tmpDir, "unified-mcp.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        downstreamServers: {
          custom_http: {
            transport: "http",
            url: `http://127.0.0.1:${echoPort}/mcp`,
            headers: {
              "X-Custom-Header": "${MY_CUSTOM_SECRET}",
            },
            clients: ["antigravity"],
            enabled: true,
          },
          custom_sse: {
            transport: "sse",
            url: mockSse.url,
            headers: {
              "X-Custom-Header": "${MY_SSE_SECRET}",
            },
            clients: ["antigravity"],
            enabled: true,
          },
        },
      }),
      "utf8"
    );

    const loaded = await loadHubConfig(configPath, {
      MY_CUSTOM_SECRET: customSecret,
      MY_SSE_SECRET: sseCustomSecret,
    });
    assert.equal(loaded.usedDefaults, false);
    assert.ok(loaded.interpolatedSecrets.custom_http?.includes(customSecret));
    assert.ok(loaded.interpolatedSecrets.custom_sse?.includes(sseCustomSecret));
    assert.equal(
      loaded.warnings.some((w) => w.includes(customSecret) || w.includes(sseCustomSecret)),
      false
    );

    // Deliberately pass empty env {} so DownstreamPool cannot rely on raw ${ENV_VAR} placeholders.
    const syncRes = await pool.sync(
      loaded.config.downstreamServers,
      {},
      loaded.interpolatedSecrets
    );
    const byName = Object.fromEntries(syncRes.statuses.map((s) => [s.name, s]));

    // Connect error must redact the non-standard header secret.
    assert.equal(byName.custom_http.status, "degraded");
    assert.ok(byName.custom_http.error?.includes("[REDACTED]"));
    assert.equal(byName.custom_http.error?.includes(customSecret), false);

    // Runtime SSE error must also redact the non-standard header secret.
    assert.equal(byName.custom_sse.status, "connected");
    mockSse.emitMalformedEvent(sseCustomSecret);
    await new Promise((r) => setTimeout(r, 30));
    const degradedSse = pool.getStatuses().find((s) => s.name === "custom_sse");
    assert.equal(degradedSse.status, "degraded");
    assert.ok(degradedSse.error?.includes("[REDACTED]"));
    assert.equal(degradedSse.error?.includes(sseCustomSecret), false);
  } finally {
    await pool.closeAll();
    await mockSse.close();
    echoHttpServer.closeAllConnections?.();
    await new Promise((resolve) => echoHttpServer.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
