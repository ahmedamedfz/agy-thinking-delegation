#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { WebSocket } from "ws";
import type { HubClientRole } from "./hub-config.js";
import { resolveHubPaths, type HubPaths } from "./hub-config.js";

const CLIENT_VERSION = "0.5.7";
const DAEMON_START_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 15_000;
const RPC_TIMEOUT_MS = 660_000;

interface DaemonInfo {
  pid: number;
  port: number;
  chromeBridgePort?: number;
  version?: string;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface RunHubClientOptions {
  client?: HubClientRole;
  baseDir?: string;
}

function parseCliArgs(argv: string[]): RunHubClientOptions {
  let client: HubClientRole | undefined;
  let baseDir: string | undefined;

  for (const arg of argv) {
    if (arg.startsWith("--client=")) {
      const value = arg.slice("--client=".length).trim();
      if (value === "antigravity" || value === "gemini-app") {
        client = value;
      } else {
        throw new Error(
          `Invalid --client value "${value}". Expected "antigravity" or "gemini-app".`
        );
      }
    } else if (arg.startsWith("--base-dir=")) {
      baseDir = arg.slice("--base-dir=".length).trim() || undefined;
    }
  }

  return {
    client: client ?? "antigravity",
    baseDir: baseDir ?? (process.env.HUB_BASE_DIR || undefined),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function httpHealthCheck(port: number, token: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host: "127.0.0.1",
        port,
        path: "/health",
        headers: { Authorization: `Bearer ${token}` },
        timeout: 1500,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

async function probeLiveDaemon(
  paths: HubPaths
): Promise<{ port: number; token: string; pid: number } | null> {
  let daemonInfo: DaemonInfo;
  let token: string;
  try {
    const [daemonRaw, tokenRaw] = await Promise.all([
      fs.readFile(paths.daemonPath, "utf8"),
      fs.readFile(paths.tokenPath, "utf8"),
    ]);
    daemonInfo = JSON.parse(daemonRaw) as DaemonInfo;
    token = tokenRaw.trim();
  } catch {
    return null;
  }

  if (
    !token ||
    !Number.isInteger(daemonInfo.port) ||
    daemonInfo.port <= 0
  ) {
    return null;
  }

  const healthy = await httpHealthCheck(daemonInfo.port, token);
  if (!healthy) {
    return null;
  }

  return { port: daemonInfo.port, token, pid: daemonInfo.pid };
}

async function tryBreakStaleLock(lockPath: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    try {
      const parsed = JSON.parse(raw) as { pid?: number; createdAt?: number };
      if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
        await fs.unlink(lockPath);
        return true;
      }
      if (
        typeof parsed.createdAt === "number" &&
        Date.now() - parsed.createdAt > LOCK_STALE_MS
      ) {
        await fs.unlink(lockPath);
        return true;
      }
      return false;
    } catch {
      const stat = await fs.stat(lockPath);
      if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        await fs.unlink(lockPath);
        return true;
      }
      return false;
    }
  } catch {
    return false;
  }
}

async function ensureDaemonRunning(
  paths: HubPaths
): Promise<{ port: number; token: string; pid: number }> {
  const existing = await probeLiveDaemon(paths);
  if (existing) {
    return existing;
  }

  await fs.mkdir(paths.dir, { recursive: true, mode: 0o700 });

  const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    let lockHandle: fs.FileHandle | null = null;
    try {
      lockHandle = await fs.open(paths.lockPath, "wx", 0o600);
      await lockHandle.writeFile(
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
        "utf8"
      );
      await lockHandle.close();
      lockHandle = null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      const liveNow = await probeLiveDaemon(paths);
      if (liveNow) {
        return liveNow;
      }
      await tryBreakStaleLock(paths.lockPath);
      await sleep(100);
      continue;
    }

    try {
      const doubleCheck = await probeLiveDaemon(paths);
      if (doubleCheck) {
        return doubleCheck;
      }

      // Resolve sibling hub-daemon.js strictly relative to this module (Gemini.app runs with cwd=/private/tmp).
      const moduleDir = path.dirname(fileURLToPath(import.meta.url));
      const daemonScriptPath = path.join(moduleDir, "hub-daemon.js");
      let exitedCode: number | null = null;

      const daemonEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HUB_BASE_DIR: paths.dir,
      };
      delete daemonEnv.ANTIGRAVITY_CSRF_TOKEN;
      delete daemonEnv.ANTIGRAVITY_LS_ADDRESS;
      delete daemonEnv.ANTIGRAVITY_PROJECT_ID;

      const child = spawn(process.execPath, [daemonScriptPath], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: daemonEnv,
      });
      child.once("exit", (code) => {
        exitedCode = code ?? 1;
      });
      child.unref();

      while (Date.now() < deadline) {
        const started = await probeLiveDaemon(paths);
        if (started) {
          return started;
        }
        if (exitedCode !== null) {
          let detail = "";
          try {
            const lastErr = (
              await fs.readFile(
                path.join(paths.dir, "daemon-last-error.log"),
                "utf8"
              )
            ).trim();
            if (lastErr) {
              detail = ` Last error: ${lastErr.split(/\r?\n/)[0]}`;
            }
          } catch {
            // ignore missing error log
          }
          throw new Error(
            `agy-mcp-hub daemon exited prematurely with code ${exitedCode}.${detail}`
          );
        }
        await sleep(100);
      }

      throw new Error(
        `Timed out after ${DAEMON_START_TIMEOUT_MS}ms waiting for agy-mcp-hub daemon to start.`
      );
    } finally {
      await fs.unlink(paths.lockPath).catch(() => {});
    }
  }

  const finalProbe = await probeLiveDaemon(paths);
  if (finalProbe) {
    return finalProbe;
  }
  throw new Error(
    `Timed out after ${DAEMON_START_TIMEOUT_MS}ms acquiring lock and connecting to agy-mcp-hub daemon.`
  );
}

class HubRpcClient {
  private ws: WebSocket | null = null;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly paths: HubPaths;
  private readonly role: HubClientRole;
  private readonly sessionParams: Record<string, unknown>;
  private readonly onToolsChanged: () => void;
  private reconnectPromise: Promise<void> | null = null;
  private closed = false;

  private constructor(
    ws: WebSocket,
    paths: HubPaths,
    role: HubClientRole,
    sessionParams: Record<string, unknown>,
    onToolsChanged: () => void
  ) {
    this.paths = paths;
    this.role = role;
    this.sessionParams = sessionParams;
    this.onToolsChanged = onToolsChanged;
    this.attachSocket(ws);
  }

  private attachSocket(ws: WebSocket): void {
    this.ws = ws;

    ws.on("message", (raw) => {
      let msg: {
        type?: string;
        id?: string;
        event?: string;
        result?: unknown;
        error?: string;
      };
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }

      if (msg.type === "event" && msg.event === "tools_changed") {
        this.onToolsChanged();
        return;
      }

      if ((msg.type === "response" || msg.type === "error") && msg.id) {
        const req = this.pending.get(msg.id);
        if (!req) return;
        clearTimeout(req.timer);
        this.pending.delete(msg.id);
        if (msg.type === "error") {
          req.reject(new Error(msg.error ?? "Hub RPC error"));
        } else {
          req.resolve(msg.result);
        }
      }
    });

    ws.on("close", () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      for (const [id, req] of this.pending.entries()) {
        clearTimeout(req.timer);
        req.reject(new Error("Disconnected from agy-mcp-hub daemon."));
        this.pending.delete(id);
      }
    });
  }

  private static openSocket(
    port: number,
    token: string,
    role: HubClientRole
  ): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/client?role=${encodeURIComponent(role)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          maxPayload: 32 * 1024 * 1024,
        }
      );

      const onError = (err: Error) => {
        reject(err);
      };
      ws.once("error", onError);
      ws.once("open", () => {
        ws.removeListener("error", onError);
        resolve(ws);
      });
    });
  }

  static async connect(
    port: number,
    token: string,
    paths: HubPaths,
    role: HubClientRole,
    sessionParams: Record<string, unknown>,
    onToolsChanged: () => void
  ): Promise<HubRpcClient> {
    const ws = await HubRpcClient.openSocket(port, token, role);
    const client = new HubRpcClient(
      ws,
      paths,
      role,
      sessionParams,
      onToolsChanged
    );
    await client.sendOnSocket(ws, "register_session", sessionParams);
    return client;
  }

  private async ensureConnected(): Promise<WebSocket> {
    if (this.closed) {
      throw new Error("Hub client is closed.");
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return this.ws;
    }
    if (!this.reconnectPromise) {
      this.reconnectPromise = (async () => {
        const daemon = await ensureDaemonRunning(this.paths);
        const ws = await HubRpcClient.openSocket(
          daemon.port,
          daemon.token,
          this.role
        );
        this.attachSocket(ws);
        await this.sendOnSocket(ws, "register_session", this.sessionParams);
        console.error(
          `[thinking-delegation-bridge] Reconnected to agy-mcp-hub daemon (hub=127.0.0.1:${daemon.port})`
        );
      })().finally(() => {
        this.reconnectPromise = null;
      });
    }
    await this.reconnectPromise;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Not connected to agy-mcp-hub daemon.");
    }
    return this.ws;
  }

  private sendOnSocket<T>(
    ws: WebSocket,
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    if (ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Not connected to agy-mcp-hub daemon."));
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Hub RPC "${method}" timed out.`));
      }, RPC_TIMEOUT_MS);
      timer.unref?.();

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      ws.send(JSON.stringify({ type: "request", id, method, params }));
    });
  }

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const ws = await this.ensureConnected();
    return this.sendOnSocket<T>(ws, method, params);
  }

  close(): void {
    this.closed = true;
    try {
      this.ws?.close(1000, "Client closing");
    } catch {
      // Ignore close errors during exit.
    }
  }
}

export async function runHubClient(
  options: RunHubClientOptions = {}
): Promise<void> {
  const clientRole: HubClientRole = options.client ?? "antigravity";
  const paths = resolveHubPaths(options.baseDir ?? (process.env.HUB_BASE_DIR || undefined));

  const daemon = await ensureDaemonRunning(paths);

  const server = new Server(
    {
      name: "thinking-delegation-bridge",
      version: CLIENT_VERSION,
    },
    {
      capabilities: {
        tools: {
          listChanged: true,
        },
      },
    }
  );

  // Forward Antigravity session metadata strictly in-memory over authenticated loopback WS.
  const sessionParams: Record<string, unknown> =
    clientRole === "antigravity"
      ? {
          workspaceRoot: process.cwd(),
          ...(process.env.ANTIGRAVITY_PROJECT_ID
            ? { projectId: process.env.ANTIGRAVITY_PROJECT_ID }
            : {}),
          ...(process.env.ANTIGRAVITY_LS_ADDRESS
            ? { lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS }
            : {}),
          ...(process.env.ANTIGRAVITY_CSRF_TOKEN
            ? { csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN }
            : {}),
        }
      : {};

  const rpc = await HubRpcClient.connect(
    daemon.port,
    daemon.token,
    paths,
    clientRole,
    sessionParams,
    () => {
      void server.sendToolListChanged().catch(() => {});
    }
  );

  let stdinEnded = false;
  let inFlightHandlers = 0;

  const maybeExitAfterStdinEnd = () => {
    if (stdinEnded && inFlightHandlers === 0) {
      setImmediate(() => {
        if (stdinEnded && inFlightHandlers === 0) {
          rpc.close();
          process.exit(0);
        }
      });
    }
  };

  process.stdin.on("end", () => {
    stdinEnded = true;
    maybeExitAfterStdinEnd();
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    inFlightHandlers += 1;
    try {
      const res = await rpc.call<{ tools: unknown[] }>("list_tools", {});
      return { tools: res.tools as never[] };
    } finally {
      inFlightHandlers -= 1;
      maybeExitAfterStdinEnd();
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    inFlightHandlers += 1;
    try {
      const res = await rpc.call<{
        content: unknown[];
        isError?: boolean;
      }>("call_tool", {
        name: req.params.name,
        arguments: req.params.arguments ?? {},
      });
      return res as never;
    } finally {
      inFlightHandlers -= 1;
      maybeExitAfterStdinEnd();
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[thinking-delegation-bridge] Hub stdio client ready (v${CLIENT_VERSION}, client=${clientRole}, hub=127.0.0.1:${daemon.port})`
  );

  const shutdown = () => {
    rpc.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function isMainModule(metaUrl: string): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  const selfPath = fileURLToPath(metaUrl);
  try {
    return realpathSync(entryArg) === realpathSync(selfPath);
  } catch {
    return path.resolve(entryArg) === path.resolve(selfPath);
  }
}

if (isMainModule(import.meta.url)) {
  runHubClient(parseCliArgs(process.argv.slice(2))).catch((err) => {
    console.error("[thinking-delegation-bridge] Fatal hub client error:", err);
    process.exit(1);
  });
}
