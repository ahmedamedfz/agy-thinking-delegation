import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { AttachmentPayload } from "./file-broker.js";

export type Provider = "gemini" | "deepseek";
export type GeminiSurfaceMode = "preserve" | "task" | "chat";
export type ControlCommand =
  | "focus"
  | "ensure"
  | "stop"
  | "reset"
  | "set_mode"
  | "health";
export type ChatsAction = "list" | "switch" | "history" | "new_chat";

export interface AskOptions {
  provider: Provider;
  prompt: string;
  newChat?: boolean;
  projectName?: string;
  geminiMode?: GeminiSurfaceMode;
  geminiModel?: string;
  geminiReasoning?: string;
  workspaceRoot?: string;
  jobId?: string;
  watchTimeoutMs?: number;
  timeoutMs?: number;
  attachments?: AttachmentPayload[];
}

export interface ModelStatus {
  ok?: boolean;
  requestedModel?: string | null;
  requestedReasoning?: string | null;
  appliedModel?: boolean;
  appliedReasoning?: boolean;
  note?: string;
}

export interface FolderLinkStatus {
  path: string;
  linked: boolean;
  note?: string;
}

export interface JobEventPayload {
  jobId: string;
  provider: Provider;
  status: "completed" | "needs_user_action" | "timeout" | "error";
  hasChallenge?: boolean;
  taskCheckpoint?: boolean;
  geminiMode?: "task" | "chat" | "unknown";
  text?: string;
  reason?: string;
  durationMs?: number;
}

export interface NotebookStatus {
  ok: boolean;
  usedNotebook: boolean;
  notebookCreated: boolean;
  notebookName?: string;
  currentUrl?: string;
  note?: string;
}

export interface AskResult {
  ok: boolean;
  provider: Provider;
  text?: string;
  status?: "completed" | "needs_user_action" | "error" | "timeout";
  taskCheckpoint?: boolean;
  geminiMode?: "task" | "chat" | "unknown";
  reason?: string;
  tabId?: number;
  durationMs?: number;
  modelStatus?: ModelStatus | null;
  folderLink?: FolderLinkStatus | null;
  notebookStatus?: NotebookStatus | null;
  debug?: Record<string, unknown>;
}

export interface StartAskResult {
  ok: boolean;
  provider: Provider;
  accepted?: boolean;
  beforeCount?: number;
  status?: string;
  taskCheckpoint?: boolean;
  geminiMode?: "task" | "chat" | "unknown";
  watching?: boolean;
  reason?: string;
  tabId?: number;
  modelStatus?: ModelStatus | null;
  folderLink?: FolderLinkStatus | null;
  notebookStatus?: NotebookStatus | null;
  debug?: Record<string, unknown>;
}

export interface ResponseMeta {
  isGenerating: boolean;
  charCount: number;
  hasCodeBlock: boolean;
  responseCount: number;
  geminiMode?: "task" | "chat" | "unknown";
}

export interface PollStateResult {
  ok: boolean;
  provider: Provider;
  hasChallenge?: boolean;
  taskCheckpoint?: boolean;
  geminiMode?: "task" | "chat" | "unknown";
  status?: string;
  reason?: string;
  done: boolean;
  isGenerating: boolean;
  text: string;
  meta: ResponseMeta;
}

export interface LastResponseResult {
  ok: boolean;
  provider: Provider;
  text: string;
  meta: ResponseMeta;
  reason?: string;
}

export interface ControlOptions {
  provider: Provider;
  command: ControlCommand;
  mode?: string;
  enabled?: boolean;
  projectName?: string;
}

export interface ChatsOptions {
  provider: Provider;
  action: ChatsAction;
  chatId?: string;
  lastN?: number;
  projectName?: string;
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
  type: "hello" | "pong" | "response" | "error" | "job_event";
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
  private jobWaiters = new Map<string, PendingRequest>();
  private jobEvents = new Map<string, JobEventPayload>();
  private readonly port: number;
  private readonly allowNonExtensionOrigin: boolean;

  constructor(port = 47891, allowNonExtensionOrigin = false) {
    this.port = port;
    this.allowNonExtensionOrigin = allowNonExtensionOrigin;
  }

  getBoundPort(): number {
    const addr = this.wss?.address();
    if (addr && typeof addr === "object" && "port" in addr) {
      return addr.port;
    }
    return this.port;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: "127.0.0.1",
        port: this.port,
        maxPayload: 32 * 1024 * 1024, // 32MB for base64 file uploads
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
          `[thinking-delegation-bridge] WebSocket listening on ws://127.0.0.1:${this.getBoundPort()}`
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

    if (msg.type === "job_event" && msg.payload && typeof msg.payload === "object") {
      const ev = msg.payload as JobEventPayload;
      if (ev.jobId) {
        this.jobEvents.set(ev.jobId, ev);
        const waiter = this.jobWaiters.get(ev.jobId);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.jobWaiters.delete(ev.jobId);
          waiter.resolve(ev);
        }
      }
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
    for (const [jobId, waiter] of this.jobWaiters.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
      this.jobWaiters.delete(jobId);
    }
  }

  waitForJobEvent(jobId: string, timeoutMs = 300_000): Promise<JobEventPayload> {
    const cached = this.jobEvents.get(jobId);
    if (cached) {
      this.jobEvents.delete(jobId);
      return Promise.resolve(cached);
    }
    return new Promise<JobEventPayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.jobWaiters.delete(jobId);
        reject(new Error(`Timed out waiting for pushed result on job "${jobId}" after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);

      this.jobWaiters.set(jobId, {
        resolve: (v) => {
          this.jobEvents.delete(jobId);
          resolve(v as JobEventPayload);
        },
        reject,
        timer,
      });
    });
  }

  async cancelJob(provider: Provider, jobId: string): Promise<Record<string, unknown>> {
    this.jobEvents.delete(jobId);
    const waiter = this.jobWaiters.get(jobId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.jobWaiters.delete(jobId);
      waiter.reject(new Error("Job cancelled."));
    }
    return await this.sendRequest<Record<string, unknown>>(
      "cancel_job",
      { provider, jobId },
      10_000
    );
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
    const port = this.getBoundPort();
    if (!this.isConnected()) {
      return {
        connected: false,
        port,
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
        port,
        extensionVersion: this.extensionVersion,
        tabs: res.tabs,
      };
    } catch {
      return {
        connected: this.isConnected(),
        port,
        extensionVersion: this.extensionVersion,
        tabs: [],
      };
    }
  }

  async ask(options: AskOptions): Promise<AskResult> {
    const start = Date.now();
    const timeoutMs = options.timeoutMs ?? 120_000;
    const jobId = options.jobId ?? `ask_${randomUUID().slice(0, 10)}`;

    // Prefer event-driven startAsk + WebSocket push on Gemini so MV3 SW idle never drops a >30s callback
    if (options.provider === "gemini") {
      try {
        const started = await this.startAsk({
          ...options,
          jobId,
          watchTimeoutMs: timeoutMs,
        });
        if (!started.ok) {
          return {
            ok: false,
            provider: options.provider,
            status: (started.status as AskResult["status"]) ?? "error",
            taskCheckpoint: started.taskCheckpoint,
            geminiMode: started.geminiMode,
            modelStatus: started.modelStatus,
            folderLink: started.folderLink,
            notebookStatus: started.notebookStatus,
            reason: started.reason,
            debug: started.debug,
            durationMs: Date.now() - start,
          };
        }
        const ev = await this.waitForJobEvent(jobId, timeoutMs + 10_000);
        return {
          ok: ev.status === "completed",
          provider: options.provider,
          text: ev.text,
          status: ev.status,
          taskCheckpoint: ev.taskCheckpoint,
          geminiMode: ev.geminiMode ?? started.geminiMode,
          reason: ev.reason,
          tabId: started.tabId,
          modelStatus: started.modelStatus,
          folderLink: started.folderLink,
          notebookStatus: started.notebookStatus,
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

    try {
      const result = await this.sendRequest<AskResult>(
        "ask",
        {
          provider: options.provider,
          prompt: options.prompt,
          newChat: options.newChat ?? true,
          projectName: options.projectName,
          geminiMode: options.geminiMode ?? "preserve",
          geminiModel: options.geminiModel,
          geminiReasoning: options.geminiReasoning,
          workspaceRoot: options.workspaceRoot,
          timeoutMs,
          attachments: options.attachments ?? [],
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

  async control(options: ControlOptions): Promise<Record<string, unknown>> {
    return await this.sendRequest<Record<string, unknown>>(
      "control",
      {
        provider: options.provider,
        command: options.command,
        mode: options.mode,
        enabled: options.enabled,
        projectName: options.projectName,
      },
      20_000
    );
  }

  async chats(options: ChatsOptions): Promise<Record<string, unknown>> {
    return await this.sendRequest<Record<string, unknown>>(
      "chats",
      {
        provider: options.provider,
        action: options.action,
        chatId: options.chatId,
        lastN: options.lastN,
        projectName: options.projectName,
      },
      25_000
    );
  }

  async getLastResponse(provider: Provider): Promise<LastResponseResult> {
    return await this.sendRequest<LastResponseResult>(
      "get_last_response",
      { provider },
      15_000
    );
  }

  async startAsk(options: Omit<AskOptions, "timeoutMs">): Promise<StartAskResult> {
    return await this.sendRequest<StartAskResult>(
      "start_ask",
      {
        provider: options.provider,
        prompt: options.prompt,
        newChat: options.newChat ?? true,
        projectName: options.projectName,
        geminiMode: options.geminiMode ?? "preserve",
        geminiModel: options.geminiModel ?? "neon",
        geminiReasoning: options.geminiReasoning ?? "highest",
        workspaceRoot: options.workspaceRoot,
        jobId: options.jobId,
        watchTimeoutMs: options.watchTimeoutMs ?? 600_000,
        attachments: options.attachments ?? [],
      },
      30_000
    );
  }

  async pollState(provider: Provider, beforeCount: number): Promise<PollStateResult> {
    return await this.sendRequest<PollStateResult>(
      "poll_state",
      { provider, beforeCount },
      15_000
    );
  }

  close(): void {
    this.rejectAllPending(new Error("Bridge server shutting down"));
    this.client?.close();
    this.wss?.close();
  }

  closeAsync(): Promise<void> {
    this.rejectAllPending(new Error("Bridge server shutting down"));
    this.client?.close();
    this.client = null;
    const wss = this.wss;
    this.wss = null;
    if (!wss) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      wss.close(() => resolve());
    });
  }
}
