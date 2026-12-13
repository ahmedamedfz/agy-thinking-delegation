import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";

export type Provider = "gemini" | "deepseek";

export interface AskOptions {
  provider: Provider;
  prompt: string;
  newChat?: boolean;
  timeoutMs?: number;
}

export interface AskResult {
  ok: boolean;
  provider: Provider;
  text?: string;
  status?: "completed" | "needs_user_action" | "error" | "timeout";
  reason?: string;
  tabId?: number;
  durationMs?: number;
}

export interface ProviderTabStatus {
  provider: Provider;
  tabId: number | null;
  url: string | null;
  pinned: boolean;
  ready: boolean;
}

export interface BridgeStatus {
  connected: boolean;
  port: number;
  extensionVersion: string | null;
  tabs: ProviderTabStatus[];
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface IncomingBridgeMessage {
  type: "hello" | "pong" | "response" | "error";
  id?: string;
  extensionVersion?: string;
  payload?: unknown;
  error?: string;
}

export class ExtensionBridge {
  private wss: WebSocketServer | null = null;
  private client: WebSocket | null = null;
  private extensionVersion: string | null = null;
  private pending = new Map<string, PendingRequest>();
  private readonly port: number;
  private readonly allowNonExtensionOrigin: boolean;

  constructor(port = 47891, allowNonExtensionOrigin = false) {
    this.port = port;
    this.allowNonExtensionOrigin = allowNonExtensionOrigin;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: "127.0.0.1",
        port: this.port,
        verifyClient: (info: { origin?: string; req: IncomingMessage }) => {
          const origin = info.origin ?? info.req.headers.origin ?? "";
          if (origin.startsWith("chrome-extension://")) {
            return true;
          }
          if (this.allowNonExtensionOrigin && !origin) {
            return true;
          }
          console.error(
            `[thinking-delegation-bridge] Rejected WebSocket connection from origin: ${origin || "(empty)"}`
          );
          return false;
        },
      });

      wss.on("listening", () => {
        this.wss = wss;
        console.error(
          `[thinking-delegation-bridge] WebSocket listening on ws://127.0.0.1:${this.port}`
        );
        resolve();
      });

      wss.on("error", (err) => {
        console.error(
          `[thinking-delegation-bridge] WebSocket server error:`,
          err.message
        );
        if (!this.wss) {
          reject(err);
        }
      });

      wss.on("connection", (ws) => {
        if (this.client && this.client.readyState === WebSocket.OPEN) {
          this.client.close(1000, "Replaced by newer extension connection");
        }
        this.client = ws;
        console.error(
          `[thinking-delegation-bridge] Chrome Extension connected`
        );

        ws.on("message", (raw) => {
          this.handleMessage(raw.toString());
        });

        ws.on("close", () => {
          if (this.client === ws) {
            this.client = null;
            this.extensionVersion = null;
            this.rejectAllPending(
              new Error("Chrome Extension disconnected while request was in flight.")
            );
            console.error(
              `[thinking-delegation-bridge] Chrome Extension disconnected`
            );
          }
        });

        ws.on("error", (err) => {
          console.error(
            `[thinking-delegation-bridge] Client socket error:`,
            err.message
          );
        });
      });
    });
  }

  private handleMessage(raw: string): void {
    let msg: IncomingBridgeMessage;
    try {
      msg = JSON.parse(raw) as IncomingBridgeMessage;
    } catch {
      console.error(`[thinking-delegation-bridge] Invalid JSON from extension`);
      return;
    }

    if (msg.type === "hello") {
      this.extensionVersion = msg.extensionVersion ?? "unknown";
      return;
    }

    if (msg.type === "pong") {
      return;
    }

    if ((msg.type === "response" || msg.type === "error") && msg.id) {
      const req = this.pending.get(msg.id);
      if (!req) return;
      clearTimeout(req.timer);
      this.pending.delete(msg.id);
      if (msg.type === "error") {
        req.reject(new Error(msg.error ?? "Extension returned an error"));
      } else {
        req.resolve(msg.payload);
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }

  isConnected(): boolean {
    return this.client !== null && this.client.readyState === WebSocket.OPEN;
  }

  private sendRequest<T>(
    action: string,
    payload: Record<string, unknown>,
    timeoutMs: number
  ): Promise<T> {
    if (!this.client || this.client.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new Error(
          "Chrome Extension is not connected. Open Chrome with the 'Agy Thinking Delegation' extension loaded and enabled."
        )
      );
    }

    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Timed out waiting for Chrome Extension response after ${Math.round(timeoutMs / 1000)}s.`
          )
        );
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });

      this.client!.send(
        JSON.stringify({
          type: "request",
          id,
          action,
          payload,
        })
      );
    });
  }

  async getStatus(): Promise<BridgeStatus> {
    if (!this.isConnected()) {
      return {
        connected: false,
        port: this.port,
        extensionVersion: null,
        tabs: [
          { provider: "gemini", tabId: null, url: null, pinned: false, ready: false },
          { provider: "deepseek", tabId: null, url: null, pinned: false, ready: false },
        ],
      };
    }

    try {
      const res = await this.sendRequest<{ tabs: ProviderTabStatus[] }>(
        "status",
        {},
        5000
      );
      return {
        connected: true,
        port: this.port,
        extensionVersion: this.extensionVersion,
        tabs: res.tabs,
      };
    } catch {
      return {
        connected: this.isConnected(),
        port: this.port,
        extensionVersion: this.extensionVersion,
        tabs: [],
      };
    }
  }

  async ask(options: AskOptions): Promise<AskResult> {
    const start = Date.now();
    const timeoutMs = options.timeoutMs ?? 120_000;
    try {
      const result = await this.sendRequest<AskResult>(
        "ask",
        {
          provider: options.provider,
          prompt: options.prompt,
          newChat: options.newChat ?? true,
          timeoutMs,
        },
        timeoutMs + 10_000
      );
      return {
        ...result,
        provider: options.provider,
        durationMs: Date.now() - start,
      };
    } catch (err) {
      return {
        ok: false,
        provider: options.provider,
        status: "error",
        reason: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - start,
      };
    }
  }

  close(): void {
    this.rejectAllPending(new Error("Bridge server shutting down"));
    this.client?.close();
    this.wss?.close();
  }
}
