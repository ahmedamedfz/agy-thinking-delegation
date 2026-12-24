import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import { DownstreamPool } from "../dist/downstream-pool.js";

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
