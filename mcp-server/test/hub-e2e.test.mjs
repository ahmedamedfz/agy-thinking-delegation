import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { WebSocket } from "ws";

const execFileAsync = promisify(execFile);

import { HubDaemon } from "../dist/hub-daemon.js";
import { GeminiAppTrigger } from "../dist/gemini-app-trigger.js";

function httpGetStatus(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        resolve({ statusCode: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
  });
}

function wsUpgradeStatus(url, headers = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      finish({ statusCode: res.statusCode ?? 0 });
    });
    ws.on("open", () => {
      ws.close();
      finish({ statusCode: 101 });
    });
    ws.on("error", (err) => {
      finish({ statusCode: 0, error: err.message });
    });
  });
}

class HubTestClient {
  constructor(port, token, role) {
    this.port = port;
    this.token = token;
    this.role = role;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.events = [];
    this.eventWaiters = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${this.port}/client?role=${encodeURIComponent(this.role)}`,
        { headers: { Authorization: `Bearer ${this.token}` } }
      );
      this.ws = ws;
      ws.on("open", () => resolve());
      ws.on("error", reject);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "event") {
          this.events.push(msg);
          for (let i = this.eventWaiters.length - 1; i >= 0; i -= 1) {
            const waiter = this.eventWaiters[i];
            if (waiter.eventName === msg.event) {
              clearTimeout(waiter.timer);
              this.eventWaiters.splice(i, 1);
              waiter.resolve(msg);
            }
          }
          return;
        }
        if ((msg.type === "response" || msg.type === "error") && msg.id) {
          const p = this.pending.get(msg.id);
          if (!p) return;
          clearTimeout(p.timer);
          this.pending.delete(msg.id);
          if (msg.type === "error") {
            p.reject(new Error(msg.error ?? "RPC error"));
          } else {
            p.resolve(msg.result);
          }
        }
      });
    });
  }

  request(method, params = {}, timeoutMs = 5000) {
    const id = `req_${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method} (${id})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ type: "request", id, method, params }));
    });
  }

  waitForEvent(eventName, timeoutMs = 5000) {
    const existing = this.events.findIndex((e) => e.event === eventName);
    if (existing !== -1) {
      return Promise.resolve(this.events.splice(existing, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const waiter = { eventName, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const idx = this.eventWaiters.indexOf(waiter);
        if (idx !== -1) this.eventWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for event "${eventName}"`));
      }, timeoutMs);
      this.eventWaiters.push(waiter);
    });
  }

  async listTools() {
    return await this.request("list_tools", {});
  }

  async callTool(name, args = {}) {
    return await this.request("call_tool", { name, arguments: args });
  }

  async close() {
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise((resolve) => {
      this.ws.once("close", resolve);
      this.ws.close();
    });
  }
}

async function createMockDownstreamServerScript(dir) {
  const scriptPath = path.join(dir, "mock-downstream.mjs");
  const source = `
import { McpServer } from ${JSON.stringify(
    path.resolve("node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js")
  )};
import { StdioServerTransport } from ${JSON.stringify(
    path.resolve("node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js")
  )};
import { z } from ${JSON.stringify(
    path.resolve("node_modules/zod/index.js")
  )};

const server = new McpServer({ name: "mock-ds", version: "1.0.0" });
server.tool(
  "ping",
  "Echoes a message",
  { text: z.string() },
  async ({ text }) => ({ content: [{ type: "text", text: "pong:" + text }] })
);
const transport = new StdioServerTransport();
await server.connect(transport);
`;
  await fs.writeFile(scriptPath, source, "utf8");
  return scriptPath;
}

async function waitFor(fn, timeoutMs = 5000, intervalMs = 20) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test("HubDaemon E2E: auth, role budgets, Flow A, edit_files, Flow B, Approach 2, and reload", async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-e2e-base-"));
  const tmpWork = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-e2e-work-"));
  const mockScript = await createMockDownstreamServerScript(tmpBase);

  const sampleFile = path.join(tmpWork, "sample.txt");
  await fs.writeFile(sampleFile, "alpha\nbeta\ngamma\n", "utf8");

  const configPath = path.join(tmpBase, "unified-mcp.json");
  await fs.writeFile(
    configPath,
    JSON.stringify(
      {
        version: 1,
        geminiApp: {
          enabled: true,
          triggerMode: "auto",
          restoreFocus: true,
          restoreFocusDelayMs: 0,
          claimTimeoutMs: 5000,
          resultTimeoutMs: 5000,
          fallbackToChromeWeb: false,
          overflowToChromeWeb: false,
        },
        antigravity: {
          defaultModel: "flash",
          autoLaunch: false,
          launchTimeoutMs: 2000,
          maxDepth: 1,
        },
        downstreamServers: {
          ag_only: {
            transport: "stdio",
            command: process.execPath,
            args: [mockScript],
            clients: ["antigravity"],
            enabled: true,
          },
          gem_only: {
            transport: "stdio",
            command: process.execPath,
            args: [mockScript],
            clients: ["gemini-app"],
            enabled: true,
          },
        },
      },
      null,
      2
    ),
    "utf8"
  );

  const triggerCalls = [];
  const fakeTrigger = new GeminiAppTrigger(async () => ({ stdout: "", stderr: "", code: 0 }), "darwin");
  fakeTrigger.dispatch = async (opts) => {
    triggerCalls.push(opts);
    return { ok: true, status: "triggered", previousAppBundleId: "com.google.antigravity" };
  };

  const convCalls = [];
  const fakeFetch = async (url, init) => {
    const parsedBody = init?.body ? JSON.parse(init.body) : {};
    convCalls.push({ url: String(url), headers: init?.headers ?? {}, body: parsedBody });
    if (String(url).endsWith("/CreateConversation")) {
      return new Response(
        JSON.stringify({ conversation: { id: "conv-e2e-123" } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (String(url).endsWith("/GetConversation")) {
      return new Response(
        JSON.stringify({
          id: "conv-e2e-123",
          state: { runState: "RUN_STATE_RUNNING", summary: "" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response("Not found", { status: 404 });
  };

  const daemon = new HubDaemon({
    baseDir: tmpBase,
    port: 0,
    chromeBridgePort: 0,
    trigger: fakeTrigger,
    invokerDeps: {
      fetchFn: fakeFetch,
      pollIntervalMs: 5000,
      gracePeriodMs: 100,
      appDataDir: tmpBase,
    },
    allowLocalTest: true,
    enableConfigWatch: false,
    platform: "darwin",
  });

  let agClient;
  let gemClient;
  try {
    const info = await daemon.start();
    assert.ok(info.port > 0);
    assert.ok(info.chromeBridgePort > 0);
    assert.match(info.token, /^[0-9a-f]{64}$/);

    // 1. Unauthenticated HTTP /health and WS /client must return 401
    const unauthHealth = await httpGetStatus(`http://127.0.0.1:${info.port}/health`);
    assert.equal(unauthHealth.statusCode, 401);

    const wrongHealth = await httpGetStatus(`http://127.0.0.1:${info.port}/health`, {
      Authorization: "Bearer wrong-token",
    });
    assert.equal(wrongHealth.statusCode, 401);

    const authHealth = await httpGetStatus(`http://127.0.0.1:${info.port}/health`, {
      Authorization: `Bearer ${info.token}`,
    });
    assert.equal(authHealth.statusCode, 200);

    const unauthWs = await wsUpgradeStatus(`ws://127.0.0.1:${info.port}/client?role=antigravity`);
    assert.equal(unauthWs.statusCode, 401);

    const wrongWs = await wsUpgradeStatus(`ws://127.0.0.1:${info.port}/client?role=gemini-app`, {
      Authorization: "Bearer wrong-token",
    });
    assert.equal(wrongWs.statusCode, 401);

    // Connect both clients
    agClient = new HubTestClient(info.port, info.token, "antigravity");
    gemClient = new HubTestClient(info.port, info.token, "gemini-app");
    await Promise.all([agClient.connect(), gemClient.connect()]);

    await agClient.request("register_session", {
      workspaceRoot: tmpWork,
      projectId: "proj-e2e",
      lsAddress: "127.0.0.1:54321",
      csrfToken: "super-secret-csrf-token-xyz",
    });
    await gemClient.request("register_session", {});

    // 2. Role-filtered tool budgets
    const agTools = (await agClient.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(agTools, [
      "ag_only__ping",
      "ask_web_ai",
      "web_ai_chats",
      "web_ai_job",
      "web_ai_status",
    ]);

    const gemTools = (await gemClient.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(gemTools, [
      "gem_only__ping",
      "hub_claim_job",
      "hub_status",
      "hub_submit_result",
      "invoke_antigravity",
    ]);

    // Verify role isolation on call_tool as well
    const crossHubCall = await gemClient.callTool("ask_web_ai", { prompt: "nope" });
    assert.equal(crossHubCall.isError, true);
    const crossDsCall = await agClient.callTool("gem_only__ping", { text: "nope" });
    assert.equal(crossDsCall.isError, true);
    const allowedDsCall = await agClient.callTool("ag_only__ping", { text: "hello" });
    assert.equal(allowedDsCall.isError ?? false, false);
    assert.equal(allowedDsCall.content[0].text, "pong:hello");

    // 3. Flow A E2E (ask_web_ai provider="gemini_app" + file_paths)
    const askPromise = agClient.callTool("ask_web_ai", {
      provider: "gemini_app",
      prompt: "Summarize sample file",
      file_paths: ["sample.txt"],
      workspace_root: tmpWork,
    });

    await waitFor(() => triggerCalls.length === 1);
    const jobIdA = triggerCalls[0].jobId;
    assert.ok(jobIdA);

    const claimRes = await gemClient.callTool("hub_claim_job", { job_id: jobIdA });
    assert.equal(claimRes.isError ?? false, false);
    const claimed = JSON.parse(claimRes.content[0].text);
    assert.equal(claimed.ok, true);
    assert.match(claimed.job.prompt, /alpha\nbeta\ngamma/);

    const submitResA = await gemClient.callTool("hub_submit_result", {
      job_id: jobIdA,
      status: "completed",
      markdown: "Summary from Gemini.app: three Greek letters.",
    });
    assert.equal(submitResA.isError ?? false, false);

    const askRes = await askPromise;
    assert.equal(askRes.isError ?? false, false);
    assert.match(askRes.content[0].text, /Summary from Gemini\.app: three Greek letters\./);

    const metricsRes = await agClient.callTool("web_ai_status", {
      action: "metrics",
      metrics_action: "summary",
    });
    const metrics = JSON.parse(metricsRes.content[0].text);
    assert.equal(metrics.byProvider.gemini_app.requests, 1);
    assert.equal(metrics.byProvider.gemini_app.succeeded, 1);

    // 4. Flow A web_ai_job(action="edit_files", provider="gemini_app")
    const editPromise = agClient.callTool("web_ai_job", {
      action: "edit_files",
      provider: "gemini_app",
      instruction: "Replace beta with BETA",
      target_files: ["sample.txt"],
      workspace_root: tmpWork,
    });

    await waitFor(() => triggerCalls.length === 2);
    const editJobId = triggerCalls[1].jobId;
    const editClaim = JSON.parse(
      (await gemClient.callTool("hub_claim_job", { job_id: editJobId })).content[0].text
    );
    assert.match(editClaim.job.prompt, /SEARCH/);

    const editBlock = [
      "FILE: sample.txt",
      "<<<<<<< SEARCH",
      "beta",
      "=======",
      "BETA",
      ">>>>>>> REPLACE",
    ].join("\n");
    await gemClient.callTool("hub_submit_result", {
      job_id: editJobId,
      status: "completed",
      edits: editBlock,
    });

    const editRes = await editPromise;
    assert.equal(editRes.isError ?? false, false);
    const editParsed = JSON.parse(editRes.content[0].text);
    assert.equal(editParsed.ok, true);
    assert.ok(editParsed.backupId);
    assert.equal(await fs.readFile(sampleFile, "utf8"), "alpha\nBETA\ngamma\n");
    const backupStat = await fs.stat(path.join(tmpWork, ".agy-backups", editParsed.backupId));
    assert.equal(backupStat.isDirectory(), true);

    // 5. Flow B E2E (invoke_antigravity -> mocked ConversationService -> submit_result)
    const invokePromise = gemClient.callTool("invoke_antigravity", {
      prompt: "Run checks in workspace",
      workspace_root: tmpWork,
      project_id: "proj-e2e",
      wait: true,
    });

    await waitFor(() => convCalls.length >= 1);
    assert.equal(convCalls[0].headers["x-antigravity-csrf-token"], "super-secret-csrf-token-xyz");
    const footerMatch = convCalls[0].body.prompt[0].text.match(/job_id="([^"]+)"/);
    assert.ok(footerMatch, "CreateConversation prompt must include submit_result job_id footer");
    const flowBJobId = footerMatch[1];

    const submitResB = await agClient.callTool("web_ai_job", {
      action: "submit_result",
      job_id: flowBJobId,
      status: "completed",
      markdown: "All checks green from Antigravity.",
    });
    assert.equal(submitResB.isError ?? false, false);

    const invokeRes = await invokePromise;
    assert.equal(invokeRes.isError ?? false, false);
    const invokeParsed = JSON.parse(invokeRes.content[0].text);
    assert.equal(invokeParsed.ok, true);
    assert.equal(invokeParsed.status, "completed");
    assert.equal(invokeParsed.conversationId, "conv-e2e-123");
    assert.equal(invokeParsed.text, "All checks green from Antigravity.");

    // 6. Approach 2 mode (triggerMode: "disabled", fallbackToChromeWeb: false)
    const reloadPromise1 = gemClient.waitForEvent("tools_changed");
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          version: 1,
          geminiApp: {
            enabled: true,
            triggerMode: "disabled",
            restoreFocus: true,
            restoreFocusDelayMs: 0,
            claimTimeoutMs: 5000,
            resultTimeoutMs: 5000,
            fallbackToChromeWeb: false,
            overflowToChromeWeb: false,
          },
          antigravity: {
            defaultModel: "flash",
            autoLaunch: false,
            launchTimeoutMs: 2000,
            maxDepth: 1,
          },
          downstreamServers: {
            ag_only: {
              transport: "stdio",
              command: process.execPath,
              args: [mockScript],
              clients: ["antigravity"],
              enabled: true,
            },
            gem_only: {
              transport: "stdio",
              command: process.execPath,
              args: [mockScript],
              clients: ["gemini-app"],
              enabled: true,
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    // 7. Config reload triggers tools_changed notification to connected clients
    const agReloadEventPromise = agClient.waitForEvent("tools_changed");
    const reloadRes = await agClient.callTool("web_ai_status", { action: "reload" });
    assert.equal(reloadRes.isError ?? false, false);
    const [agEv, gemEv] = await Promise.all([agReloadEventPromise, reloadPromise1]);
    assert.equal(agEv.event, "tools_changed");
    assert.equal(gemEv.event, "tools_changed");

    const triggerCountBefore = triggerCalls.length;
    const disabledAsk = await agClient.callTool("ask_web_ai", {
      provider: "gemini_app",
      prompt: "Should not trigger UI",
    });
    assert.equal(disabledAsk.isError, true);
    assert.match(disabledAsk.content[0].text, /mode_disabled/);
    assert.equal(triggerCalls.length, triggerCountBefore);

    // Flow B still works in Approach 2 mode
    const convCountBefore = convCalls.length;
    const invokePromise2 = gemClient.callTool("invoke_antigravity", {
      prompt: "Flow B in Approach 2",
      workspace_root: tmpWork,
      project_id: "proj-e2e",
      wait: true,
    });
    await waitFor(() => convCalls.length > convCountBefore);
    const footerMatch2 = convCalls[convCountBefore].body.prompt[0].text.match(/job_id="([^"]+)"/);
    assert.ok(footerMatch2);
    await agClient.callTool("web_ai_job", {
      action: "submit_result",
      job_id: footerMatch2[1],
      status: "completed",
      markdown: "Approach 2 Flow B OK.",
    });
    const invokeRes2 = await invokePromise2;
    assert.equal(invokeRes2.isError ?? false, false);
    assert.equal(JSON.parse(invokeRes2.content[0].text).text, "Approach 2 Flow B OK.");
  } finally {
    await agClient?.close();
    await gemClient?.close();
    await daemon.stop();
    await fs.rm(tmpBase, { recursive: true, force: true });
    await fs.rm(tmpWork, { recursive: true, force: true });
  }
});

test("hub-client auto-spawns sibling hub-daemon.js even when cwd is os.tmpdir() (Spike 1 constraint)", async () => {
  const tmpHubDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-client-cwd-"));
  const clientPath = path.resolve("dist/hub-client.js");
  const child = spawn(
    process.execPath,
    [clientPath, "--client=gemini-app"],
    {
      cwd: os.tmpdir(),
      env: {
        ...process.env,
        HUB_BASE_DIR: tmpHubDir,
        HUB_PORT: "0",
        BRIDGE_PORT: "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
    }
  );

  const responses = new Map();
  let buffer = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) {
          responses.set(msg.id, msg);
        }
      } catch {
        // ignore non-JSON
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  const waitForId = async (id, timeoutMs = 6000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (responses.has(id)) return responses.get(id);
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for id=${id}. stderr=${stderr}`);
  };

  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "gemini-app-test", version: "1.0.0" },
      },
    });
    const initRes = await waitForId(1);
    assert.equal(initRes.result.serverInfo.version, "0.5.0-wip");

    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listRes = await waitForId(2);
    const names = listRes.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "hub_claim_job",
      "hub_status",
      "hub_submit_result",
      "invoke_antigravity",
    ]);

    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "hub_status", arguments: { action: "status" } },
    });
    const statusRes = await waitForId(3);
    const status = JSON.parse(statusRes.result.content[0].text);
    assert.equal(status.ok, true);
    assert.ok(status.hubPort > 0);
    assert.ok(status.chromeBridge.port > 0);
  } finally {
    child.kill();
    try {
      const daemonRaw = await fs.readFile(path.join(tmpHubDir, "daemon.json"), "utf8");
      const daemonInfo = JSON.parse(daemonRaw);
      if (typeof daemonInfo.pid === "number") {
        process.kill(daemonInfo.pid, "SIGTERM");
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          try {
            process.kill(daemonInfo.pid, 0);
            await new Promise((r) => setTimeout(r, 30));
          } catch {
            break;
          }
        }
      }
    } catch {
      // daemon already stopped
    }
    await fs.rm(tmpHubDir, { recursive: true, force: true });
  }
});

test("Review Round 1: daemon spawn strips Antigravity CSRF/LS/project env vars while WS register_session delivers them in-memory", async () => {
  const tmpHubDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-env-strip-"));
  const clientPath = path.resolve("dist/hub-client.js");
  const csrfSecret = "round1-secret-csrf-should-not-be-in-daemon-env";
  const lsAddr = "127.0.0.1:59999";
  const projId = "proj-round1-strip";

  const child = spawn(process.execPath, [clientPath, "--client=antigravity"], {
    cwd: os.tmpdir(),
    env: {
      ...process.env,
      HUB_BASE_DIR: tmpHubDir,
      HUB_PORT: "0",
      BRIDGE_PORT: "0",
      ANTIGRAVITY_CSRF_TOKEN: csrfSecret,
      ANTIGRAVITY_LS_ADDRESS: lsAddr,
      ANTIGRAVITY_PROJECT_ID: projId,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses = new Map();
  let buffer = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) responses.set(msg.id, msg);
      } catch {
        // ignore non-JSON
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  const waitForId = async (id, timeoutMs = 6000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (responses.has(id)) return responses.get(id);
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for id=${id}. stderr=${stderr}`);
  };

  let daemonPid;
  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "ag-env-test", version: "1.0.0" },
      },
    });
    await waitForId(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "web_ai_status", arguments: { action: "status" } },
    });
    const statusRes = await waitForId(2);
    const status = JSON.parse(statusRes.result.content[0].text);
    assert.equal(status.antigravity.hasActiveSession, true);
    assert.equal(status.antigravity.hasConversationService, true);
    assert.equal(statusRes.result.content[0].text.includes(csrfSecret), false);

    const daemonInfo = JSON.parse(
      await fs.readFile(path.join(tmpHubDir, "daemon.json"), "utf8")
    );
    daemonPid = daemonInfo.pid;
    assert.equal(typeof daemonPid, "number");

    if (process.platform === "linux") {
      const environ = await fs.readFile(`/proc/${daemonPid}/environ`, "utf8");
      assert.equal(environ.includes("ANTIGRAVITY_CSRF_TOKEN="), false);
      assert.equal(environ.includes("ANTIGRAVITY_LS_ADDRESS="), false);
      assert.equal(environ.includes("ANTIGRAVITY_PROJECT_ID="), false);
    } else if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("ps", ["eww", "-p", String(daemonPid)]);
      assert.equal(stdout.includes("ANTIGRAVITY_CSRF_TOKEN="), false);
      assert.equal(stdout.includes("ANTIGRAVITY_LS_ADDRESS="), false);
      assert.equal(stdout.includes("ANTIGRAVITY_PROJECT_ID="), false);
      assert.equal(stdout.includes(csrfSecret), false);
    }
  } finally {
    child.kill();
    if (typeof daemonPid === "number") {
      try {
        process.kill(daemonPid, "SIGTERM");
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          try {
            process.kill(daemonPid, 0);
            await new Promise((r) => setTimeout(r, 30));
          } catch {
            break;
          }
        }
      } catch {
        // already exited
      }
    }
    await fs.rm(tmpHubDir, { recursive: true, force: true });
  }
});

test("Review Round 1: session workspaceRoot fallback, timeout cancellation, start fallback, direction checks, and clean shutdown", async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-r1-base-"));
  const tmpWork = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-r1-work-"));
  await fs.writeFile(path.join(tmpWork, "session-rel.txt"), "from-session-root\n", "utf8");

  const configPath = path.join(tmpBase, "unified-mcp.json");
  await fs.writeFile(
    configPath,
    JSON.stringify({
      version: 1,
      geminiApp: {
        enabled: true,
        triggerMode: "auto",
        restoreFocus: false,
        restoreFocusDelayMs: 0,
        claimTimeoutMs: 5000,
        resultTimeoutMs: 5000,
        fallbackToChromeWeb: true,
        overflowToChromeWeb: false,
      },
      antigravity: {
        defaultModel: "flash",
        autoLaunch: false,
        launchTimeoutMs: 2000,
        maxDepth: 1,
      },
      downstreamServers: {},
    }),
    "utf8"
  );

  const triggerCalls = [];
  const fakeTrigger = new GeminiAppTrigger(
    async () => ({ stdout: "", stderr: "", code: 0 }),
    "darwin"
  );
  fakeTrigger.dispatch = async (opts) => {
    triggerCalls.push(opts);
    return { ok: true, status: "triggered" };
  };

  const daemon = new HubDaemon({
    baseDir: tmpBase,
    port: 0,
    chromeBridgePort: 0,
    trigger: fakeTrigger,
    invokerDeps: {
      fetchFn: async (url) => {
        if (String(url).endsWith("/CreateConversation")) {
          return new Response(
            JSON.stringify({ conversation: { id: "conv-r1-1" } }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({ id: "conv-r1-1", state: { runState: "RUN_STATE_RUNNING" } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
      pollIntervalMs: 5000,
      gracePeriodMs: 100,
      appDataDir: tmpBase,
    },
    allowLocalTest: true,
    enableConfigWatch: false,
    platform: "darwin",
  });

  let agClient;
  let agNoRootClient;
  let gemClient;
  let chromeWs;
  const keepAliveAgent = new http.Agent({ keepAlive: true });

  try {
    const info = await daemon.start();
    agClient = new HubTestClient(info.port, info.token, "antigravity");
    agNoRootClient = new HubTestClient(info.port, info.token, "antigravity");
    gemClient = new HubTestClient(info.port, info.token, "gemini-app");
    await Promise.all([
      agClient.connect(),
      agNoRootClient.connect(),
      gemClient.connect(),
    ]);

    await agClient.request("register_session", {
      workspaceRoot: tmpWork,
      lsAddress: "127.0.0.1:51111",
      csrfToken: "r1-csrf-secret",
    });
    await agNoRootClient.request("register_session", {});
    await gemClient.request("register_session", {});

    // 2. Relative file_paths uses calling session's registered workspaceRoot (not daemon cwd)
    const missingRootErr = await agNoRootClient.callTool("ask_web_ai", {
      provider: "gemini_app",
      prompt: "Should fail without workspaceRoot",
      file_paths: ["session-rel.txt"],
    });
    assert.equal(missingRootErr.isError, true);
    assert.match(missingRootErr.content[0].text, /workspace_root is required/i);

    const relAskPromise = agClient.callTool("ask_web_ai", {
      provider: "gemini_app",
      prompt: "Read relative file from session workspaceRoot",
      file_paths: ["session-rel.txt"],
    });
    await waitFor(() => triggerCalls.length === 1);
    const relJobId = triggerCalls[0].jobId;

    // 5a. Antigravity cannot submit_result for a to_gemini_app job
    const badAgSubmit = await agClient.callTool("web_ai_job", {
      action: "submit_result",
      job_id: relJobId,
      status: "completed",
      markdown: "illegal cross-direction submit",
    });
    assert.equal(badAgSubmit.isError, true);
    assert.match(badAgSubmit.content[0].text, /direction mismatch/i);

    const relClaim = JSON.parse(
      (await gemClient.callTool("hub_claim_job", { job_id: relJobId })).content[0].text
    );
    assert.equal(relClaim.ok, true);
    assert.match(relClaim.job.prompt, /from-session-root/);
    await gemClient.callTool("hub_submit_result", {
      job_id: relJobId,
      status: "completed",
      markdown: "ok-rel",
    });
    const relAskRes = await relAskPromise;
    assert.equal(relAskRes.isError ?? false, false);
    assert.match(relAskRes.content[0].text, /ok-rel/);

    // 5b. Gemini.app cannot hub_submit_result for a to_antigravity job
    const invRes = JSON.parse(
      (
        await gemClient.callTool("invoke_antigravity", {
          prompt: "Async Flow B job",
          workspace_root: tmpWork,
          wait: false,
        })
      ).content[0].text
    );
    assert.equal(invRes.ok, true);
    const flowBJobId = invRes.jobId;
    const jobStatusRes = JSON.parse(
      (
        await gemClient.callTool("hub_status", {
          action: "job_status",
          job_id: flowBJobId,
        })
      ).content[0].text
    );
    assert.equal(jobStatusRes.ok, true);
    assert.equal(jobStatusRes.job.conversationId, "conv-r1-1");
    const badGemSubmit = await gemClient.callTool("hub_submit_result", {
      job_id: flowBJobId,
      status: "completed",
      markdown: "illegal cross-direction submit",
    });
    assert.equal(badGemSubmit.isError, true);
    assert.match(badGemSubmit.content[0].text, /direction mismatch/i);
    await agClient.callTool("web_ai_job", {
      action: "submit_result",
      job_id: flowBJobId,
      status: "completed",
      markdown: "legit-ag-submit",
    });

    // 3. Timeout cancels the live to_gemini_app job so it never stays queued/orphan
    const timedOutDispatch = await daemon.dispatchGeminiAppJob({
      prompt: "Unclaimed job should cancel on timeout",
      newChat: false,
      extractFormat: "markdown",
      timeoutMs: 60,
      wait: true,
    });
    assert.equal(timedOutDispatch.settled.status, "timeout");
    const liveAfterTimeout = daemon.broker.getJob(timedOutDispatch.job.jobId);
    assert.equal(liveAfterTimeout.status, "cancelled");
    assert.equal(daemon.broker.listPending("to_gemini_app").length, 0);

    // 4. web_ai_job(action="start") respects fallbackToChromeWeb and allow_fallback
    await fs.writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        geminiApp: {
          enabled: true,
          triggerMode: "disabled",
          restoreFocus: false,
          restoreFocusDelayMs: 0,
          claimTimeoutMs: 5000,
          resultTimeoutMs: 5000,
          fallbackToChromeWeb: true,
          overflowToChromeWeb: false,
        },
        antigravity: {
          defaultModel: "flash",
          autoLaunch: false,
          launchTimeoutMs: 2000,
          maxDepth: 1,
        },
        downstreamServers: {},
      }),
      "utf8"
    );
    await agClient.callTool("web_ai_status", { action: "reload" });

    chromeWs = new WebSocket(`ws://127.0.0.1:${info.chromeBridgePort}`);
    await new Promise((resolve, reject) => {
      chromeWs.once("open", resolve);
      chromeWs.once("error", reject);
    });
    chromeWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.type === "request" && msg.action === "start_ask") {
        chromeWs.send(
          JSON.stringify({
            type: "response",
            id: msg.id,
            payload: { ok: true, provider: "gemini", beforeCount: 1, watching: true },
          })
        );
      }
    });

    const noFallbackStart = await agClient.callTool("web_ai_job", {
      action: "start",
      provider: "gemini_app",
      prompt: "No fallback allowed",
      allow_fallback: false,
    });
    assert.equal(noFallbackStart.isError, true);
    assert.match(noFallbackStart.content[0].text, /mode_disabled/);

    const fallbackStart = await agClient.callTool("web_ai_job", {
      action: "start",
      provider: "gemini_app",
      prompt: "Should fallback to Chrome Web Bridge",
      allow_fallback: true,
    });
    assert.equal(fallbackStart.isError ?? false, false);
    const fbParsed = JSON.parse(fallbackStart.content[0].text);
    assert.equal(fbParsed.ok, true);
    assert.equal(fbParsed.provider, "gemini");
    assert.match(fbParsed.fallbackNote, /mode_disabled/);

    // 6. Clean shutdown cancels pending jobs and closes keep-alive HTTP sockets promptly
    const pendingBeforeStop = daemon.broker.createAntigravityJob({
      prompt: "Pending at shutdown",
      status: "queued",
    });
    const healthStatus = await new Promise((resolve, reject) => {
      const req = http.get(
        `http://127.0.0.1:${info.port}/health`,
        { agent: keepAliveAgent, headers: { Authorization: `Bearer ${info.token}` } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
    });
    assert.equal(healthStatus, 200);

    const stopStart = Date.now();
    await daemon.stop();
    const stopElapsed = Date.now() - stopStart;
    assert.ok(stopElapsed < 2000, `daemon.stop() took too long: ${stopElapsed}ms`);
    assert.equal(daemon.broker.getJob(pendingBeforeStop.jobId).status, "cancelled");
    assert.equal(daemon.broker.listPending().length, 0);
  } finally {
    keepAliveAgent.destroy();
    chromeWs?.close();
    await agClient?.close();
    await agNoRootClient?.close();
    await gemClient?.close();
    await daemon.stop();
    await fs.rm(tmpBase, { recursive: true, force: true });
    await fs.rm(tmpWork, { recursive: true, force: true });
  }
});

test("Final fix wave: malformed HTTP target returns 400 without crashing daemon", async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-badurl-"));
  const daemon = new HubDaemon({
    baseDir: tmpBase,
    port: 0,
    chromeBridgePort: 0,
    allowLocalTest: true,
    enableConfigWatch: false,
    platform: "darwin",
  });

  try {
    const info = await daemon.start();
    const rawResponse = await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: info.port }, () => {
        socket.write("GET //:123/foo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
      });
      let data = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        data += chunk;
      });
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });

    assert.match(rawResponse, /^HTTP\/1\.1 400 Bad Request/);

    // Daemon must remain alive and continue serving /health.
    const healthAfter = await httpGetStatus(`http://127.0.0.1:${info.port}/health`, {
      Authorization: `Bearer ${info.token}`,
    });
    assert.equal(healthAfter.statusCode, 200);
  } finally {
    await daemon.stop();
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test("Final fix wave: shebangs present and symlinked hub-client.js matches entrypoint guard", async () => {
  for (const rel of ["dist/hub-client.js", "dist/hub-daemon.js", "dist/index.js"]) {
    const content = await fs.readFile(path.resolve(rel), "utf8");
    assert.ok(content.startsWith("#!/usr/bin/env node\n"), `Missing shebang in ${rel}`);
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-symlink-"));
  const tmpHubDir = path.join(tmpDir, "hub");
  const symlinkPath = path.join(tmpDir, "mcp-hub-client-link.js");
  await fs.symlink(path.resolve("dist/hub-client.js"), symlinkPath);

  const child = spawn(process.execPath, [symlinkPath, "--client=gemini-app"], {
    cwd: os.tmpdir(),
    env: {
      ...process.env,
      HUB_BASE_DIR: tmpHubDir,
      HUB_PORT: "0",
      BRIDGE_PORT: "0",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses = new Map();
  let buffer = "";
  let stderr = "";
  let exitedEarly = false;
  child.on("exit", () => {
    exitedEarly = true;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) responses.set(msg.id, msg);
      } catch {
        // ignore non-JSON
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  try {
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "symlink-test", version: "1.0.0" },
        },
      }) + "\n"
    );
    const start = Date.now();
    while (Date.now() - start < 6000) {
      if (responses.has(1)) break;
      if (exitedEarly) {
        throw new Error(`Symlinked hub-client.js exited early. stderr=${stderr}`);
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    const initRes = responses.get(1);
    assert.ok(initRes, `Timed out waiting for symlinked hub-client init. stderr=${stderr}`);
    assert.equal(initRes.result.serverInfo.version, "0.5.0-wip");
  } finally {
    child.kill();
    try {
      const daemonInfo = JSON.parse(
        await fs.readFile(path.join(tmpHubDir, "daemon.json"), "utf8")
      );
      if (typeof daemonInfo.pid === "number") {
        process.kill(daemonInfo.pid, "SIGTERM");
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          try {
            process.kill(daemonInfo.pid, 0);
            await new Promise((r) => setTimeout(r, 30));
          } catch {
            break;
          }
        }
      }
    } catch {
      // daemon already stopped
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Resilience: HubDaemon starts degraded when Chrome Bridge port is EADDRINUSE and recovers on reload", async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hub-busybridge-"));
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const busyPort = blocker.address().port;

  let triggerCalls = 0;
  const mockTrigger = {
    async isInstalled() {
      return true;
    },
    async dispatch() {
      triggerCalls += 1;
      return { ok: true, status: "triggered" };
    },
  };

  const daemon = new HubDaemon({
    baseDir: tmpBase,
    port: 0,
    chromeBridgePort: busyPort,
    allowLocalTest: true,
    enableConfigWatch: false,
    platform: "darwin",
    trigger: mockTrigger,
  });

  let agClient;
  let gemClient;
  try {
    const info = await daemon.start();
    assert.ok(info.port > 0);
    assert.equal(info.chromeBridgePort, 0);

    agClient = new HubTestClient(info.port, info.token, "antigravity");
    await agClient.connect();
    await agClient.request("register_session", { workspaceRoot: tmpBase });
    gemClient = new HubTestClient(info.port, info.token, "gemini-app");
    await gemClient.connect();

    // hub_status and web_ai_status must both succeed and report chromeBridge error cleanly.
    const gemStatusRes = await gemClient.request("call_tool", {
      name: "hub_status",
      arguments: { action: "status" },
    });
    assert.equal(gemStatusRes.isError, undefined);
    const gemStatus = JSON.parse(gemStatusRes.content[0].text);
    assert.equal(gemStatus.chromeBridge.connected, false);
    assert.equal(gemStatus.chromeBridge.port, 0);
    assert.match(String(gemStatus.chromeBridge.error), /EADDRINUSE/i);

    const agStatusRes = await agClient.request("call_tool", {
      name: "web_ai_status",
      arguments: { action: "status" },
    });
    assert.equal(agStatusRes.isError, undefined);
    const agStatus = JSON.parse(agStatusRes.content[0].text);
    assert.equal(agStatus.connected, false);
    assert.match(String(agStatus.chromeBridgeError), /EADDRINUSE/i);

    // Flow A (Antigravity -> Gemini.app) must still work cleanly while Chrome Bridge is degraded.
    const askPromise = agClient.request("call_tool", {
      name: "ask_web_ai",
      arguments: {
        provider: "gemini_app",
        prompt: "Works without Chrome bridge",
        timeout_seconds: 15,
      },
    });
    const deadline = Date.now() + 2000;
    while (triggerCalls === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const claimed = await gemClient.request("call_tool", {
      name: "hub_claim_job",
      arguments: {},
    });
    const claimedData = JSON.parse(claimed.content[0].text);
    assert.ok(claimedData.job?.jobId);
    await gemClient.request("call_tool", {
      name: "hub_submit_result",
      arguments: {
        job_id: claimedData.job.jobId,
        status: "completed",
        markdown: "Gemini.app works even when 47891 is busy!",
      },
    });
    const askRes = await askPromise;
    assert.equal(askRes.isError, undefined);
    assert.match(askRes.content[0].text, /Gemini\.app works even when 47891 is busy!/);

    // Free busyPort and reload -> Chrome Bridge recovers automatically!
    await new Promise((resolve) => blocker.close(resolve));
    const reloadRes = await gemClient.request("call_tool", {
      name: "hub_status",
      arguments: { action: "reload" },
    });
    assert.equal(reloadRes.isError, undefined);

    const recoveredStatusRes = await gemClient.request("call_tool", {
      name: "hub_status",
      arguments: { action: "status" },
    });
    const recoveredStatus = JSON.parse(recoveredStatusRes.content[0].text);
    assert.equal(recoveredStatus.chromeBridge.port, busyPort);
    assert.equal(recoveredStatus.chromeBridge.error, undefined);
  } finally {
    await agClient?.close();
    await gemClient?.close();
    await daemon.stop();
    await new Promise((resolve) => {
      if (blocker.listening) blocker.close(resolve);
      else resolve();
    });
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});
