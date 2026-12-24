import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";

import { MetricsTracker } from "../dist/metrics.js";
import {
  applyDelegatedEdits,
  extractResponseFormat,
  isSecretFile,
  parseEditBlocks,
  rollbackDelegatedEdits,
} from "../dist/file-broker.js";

test("MetricsTracker aggregates provider/tool stats and estimates offloaded tokens", () => {
  const tracker = new MetricsTracker();

  tracker.record({
    tool: "ask_web_ai",
    provider: "gemini",
    status: "completed",
    durationMs: 4200,
    promptChars: 800,
    responseChars: 1200,
    fileBytesOffloaded: 4000,
  });

  tracker.record({
    tool: "cross_critique_web_ai:draft",
    provider: "deepseek",
    status: "completed",
    durationMs: 6000,
    promptChars: 1000,
    responseChars: 2000,
    internalDraftCharsAbsorbed: 2000,
  });

  tracker.record({
    tool: "ask_web_ai",
    provider: "gemini",
    status: "needs_user_action",
    durationMs: 900,
    promptChars: 200,
    responseChars: 0,
  });

  const summary = tracker.getSummary();
  assert.equal(summary.totals.requests, 3);
  assert.equal(summary.totals.succeeded, 2);
  assert.equal(summary.totals.failed, 1);
  assert.equal(summary.totals.needsUserAction, 1);
  assert.equal(summary.totals.successRatePercent, 66.7);
  assert.equal(summary.byProvider.gemini.requests, 2);
  assert.equal(summary.byProvider.deepseek.requests, 1);
  assert.equal(summary.tokenSavings.fileBytesOffloaded, 4000);
  assert.equal(summary.tokenSavings.internalDraftCharsAbsorbed, 2000);
  assert.equal(summary.tokenSavings.estimatedTokensOffloaded, 1500);

  const recent = tracker.getRecent(2);
  assert.equal(recent.length, 2);
  assert.equal(recent[0].status, "needs_user_action");
  assert.equal(recent[1].provider, "deepseek");

  tracker.reset();
  assert.equal(tracker.getSummary().totals.requests, 0);
  assert.equal(tracker.getRecent(5).length, 0);
});

test("file-broker blocks secret files and extracts code/json formats", () => {
  assert.equal(isSecretFile(".env"), true);
  assert.equal(isSecretFile("config/.env.production"), true);
  assert.equal(isSecretFile("keys/server.pem"), true);
  assert.equal(isSecretFile("src/index.ts"), false);

  const md = 'Here is the result:\n```json\n{"ok":true,"count":3}\n```\nDone.';
  const jsonOut = extractResponseFormat(md, "json");
  assert.deepEqual(JSON.parse(jsonOut), { ok: true, count: 3 });

  const codeOut = extractResponseFormat(md, "code");
  assert.match(codeOut, /"ok":true/);
});

test("file-broker applies delegated SEARCH/REPLACE edits atomically and rolls back cleanly", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-delegation-test-"));
  try {
    const sampleFile = path.join(tmpRoot, "hello.txt");
    await fs.writeFile(sampleFile, "line 1\nhello world\nline 3\n", "utf8");

    const aiResponse = [
      "FILE: hello.txt",
      "<<<<<<< SEARCH",
      "hello world",
      "=======",
      "hello antigravity",
      ">>>>>>> REPLACE",
    ].join("\n");

    const edits = parseEditBlocks(aiResponse);
    assert.equal(edits.length, 1);

    const dry = await applyDelegatedEdits({
      workspaceRoot: tmpRoot,
      edits,
      dryRun: true,
      allowCreate: false,
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.backupId, undefined);
    assert.equal(await fs.readFile(sampleFile, "utf8"), "line 1\nhello world\nline 3\n");

    const applied = await applyDelegatedEdits({
      workspaceRoot: tmpRoot,
      edits,
      dryRun: false,
      allowCreate: false,
    });
    assert.equal(applied.ok, true);
    assert.ok(applied.backupId);
    assert.equal(await fs.readFile(sampleFile, "utf8"), "line 1\nhello antigravity\nline 3\n");

    const rolled = await rollbackDelegatedEdits(tmpRoot, applied.backupId);
    assert.equal(rolled.ok, true);
    assert.deepEqual(rolled.restored, ["hello.txt"]);
    assert.equal(await fs.readFile(sampleFile, "utf8"), "line 1\nhello world\nline 3\n");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("file-broker parses 4-backtick fenced HTML CREATE_FILE and fallback fenced CREATE_FILE blocks", () => {
  const fourBacktickHtml = [
    "````text",
    "CREATE_FILE: demo/index.html",
    "<<<<<<< CONTENT",
    "<!DOCTYPE html>",
    "<html><body><h1>Hello</h1><script>console.log('ok');</script></body></html>",
    ">>>>>>> END",
    "````",
  ].join("\n");

  const parsed1 = parseEditBlocks(fourBacktickHtml);
  assert.equal(parsed1.length, 1);
  assert.equal(parsed1[0].kind, "create");
  assert.equal(parsed1[0].file, "demo/index.html");
  assert.match(parsed1[0].content, /<!DOCTYPE html>/);
  assert.match(parsed1[0].content, /<script>console\.log\('ok'\);<\/script>/);

  const fallbackFenced = [
    "CREATE_FILE: demo/page.html",
    "```html",
    "<!DOCTYPE html>",
    "<html><body><p>Fallback</p></body></html>",
    "```",
  ].join("\n");

  const parsed2 = parseEditBlocks(fallbackFenced);
  assert.equal(parsed2.length, 1);
  assert.equal(parsed2[0].kind, "create");
  assert.equal(parsed2[0].file, "demo/page.html");
  assert.match(parsed2[0].content, /Fallback/);
});

test("MCP stdio server exposes exactly 4 unified tools in v0.5.0-wip", async () => {
  const serverPath = path.resolve("dist/index.js");
  const tmpHubDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-plugin-test-hub-"));
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      HUB_BASE_DIR: tmpHubDir,
      HUB_PORT: "0",
      BRIDGE_PORT: "47998",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses = new Map();
  let buffer = "";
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

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  const waitForId = async (id, timeoutMs = 5000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (responses.has(id)) return responses.get(id);
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for MCP response id=${id}`);
  };

  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    const initRes = await waitForId(1);
    assert.equal(initRes.result.serverInfo.version, "0.5.0-wip");

    send({ jsonrpc: "2.0", method: "notifications/initialized" });

    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listRes = await waitForId(2);
    const toolNames = listRes.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "ask_web_ai",
      "web_ai_chats",
      "web_ai_job",
      "web_ai_status",
    ]);

    const byName = Object.fromEntries(listRes.result.tools.map((t) => [t.name, t]));
    assert.ok(byName.web_ai_status.inputSchema.properties.mode.enum.includes("task"));
    assert.ok(byName.web_ai_status.inputSchema.properties.mode.enum.includes("chat"));
    assert.deepEqual(byName.ask_web_ai.inputSchema.properties.gemini_mode.enum, [
      "preserve",
      "task",
      "chat",
    ]);
    assert.deepEqual(byName.web_ai_job.inputSchema.properties.gemini_mode.enum, [
      "preserve",
      "task",
      "chat",
    ]);
    assert.ok(byName.web_ai_job.inputSchema.properties.action.enum.includes("wait"));
    assert.equal(byName.ask_web_ai.inputSchema.properties.gemini_model.default, "neon");
    assert.equal(byName.ask_web_ai.inputSchema.properties.gemini_reasoning.default, "highest");
    assert.equal(byName.ask_web_ai.inputSchema.properties.auto_task_for_workspace.default, true);
    assert.equal(byName.web_ai_job.inputSchema.properties.gemini_model.default, "neon");
    assert.equal(byName.web_ai_job.inputSchema.properties.gemini_reasoning.default, "highest");
    assert.equal(byName.web_ai_job.inputSchema.properties.auto_task_for_workspace.default, true);

    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "web_ai_status",
        arguments: { action: "metrics", metrics_action: "summary" },
      },
    });
    const callRes = await waitForId(3);
    const parsed = JSON.parse(callRes.result.content[0].text);
    assert.equal(parsed.totals.requests, 0);
    assert.ok("tokenSavings" in parsed);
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
      // daemon already stopped or never started
    }
    await fs.rm(tmpHubDir, { recursive: true, force: true });
  }
});
