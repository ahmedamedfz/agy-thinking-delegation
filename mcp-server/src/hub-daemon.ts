#!/usr/bin/env node
import { randomUUID, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import {
  AntigravityInvoker,
  type AntigravityInvokerDeps,
} from "./antigravity-invoker.js";
import { ExtensionBridge, type Provider } from "./bridge.js";
import { DownstreamPool } from "./downstream-pool.js";
import {
  applyDelegatedEdits,
  buildFileEditPrompt,
  extractResponseFormat,
  parseEditBlocks,
  readFilesForInline,
  readFilesForUpload,
  resolveSafePath,
  rollbackDelegatedEdits,
  type AttachmentPayload,
} from "./file-broker.js";
import { GeminiAppTrigger } from "./gemini-app-trigger.js";
import {
  DEFAULT_HUB_CONFIG,
  ensureAuthToken,
  loadHubConfig,
  resolveHubPaths,
  watchHubConfig,
  type HubClientRole,
  type HubConfig,
  type HubConfigWatcher,
  type HubPaths,
  type LoadHubConfigResult,
} from "./hub-config.js";
import { JobBroker, type BrokerJobRecord } from "./job-broker.js";
import { MetricsTracker, type MetricStatus } from "./metrics.js";

export const HUB_VERSION = "0.5.7";
const MAX_RETAINED_JOB_ENTRIES = 200;
const TERMINAL_BROKER_STATUSES = new Set<BrokerJobRecord["status"]>([
  "completed",
  "needs_user_action",
  "error",
  "timeout",
  "cancelled",
]);

export interface HubDaemonOptions {
  baseDir?: string;
  port?: number;
  chromeBridgePort?: number;
  trigger?: GeminiAppTrigger;
  invokerDeps?: AntigravityInvokerDeps;
  allowLocalTest?: boolean;
  enableConfigWatch?: boolean;
  platform?: NodeJS.Platform;
  version?: string;
}

export interface HubDaemonStartInfo {
  port: number;
  chromeBridgePort: number;
  token: string;
}

interface DaemonFilePayload {
  pid: number;
  port: number;
  chromeBridgePort: number;
  version: string;
  startedAt: string;
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface ToolCallResponse {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  isError?: boolean;
}

interface ClientConnection {
  sessionId: string;
  role: HubClientRole;
  ws: WebSocket;
  workspaceRoot?: string;
}

interface AsyncChromeJob {
  jobId: string;
  provider: Provider;
  beforeCount: number;
  extractFormat: "markdown" | "code" | "json";
  startedAt: number;
  promptChars: number;
  fileBytesOffloaded: number;
  status: "running" | "completed" | "cancelled" | "needs_user_action" | "error";
  lastText?: string;
}

interface BrokerJobMeta {
  startedAt: number;
  promptChars: number;
  fileBytesOffloaded: number;
  extractFormat: "markdown" | "code" | "json";
  recorded: boolean;
}

interface IncomingRpcRequest {
  type: "request";
  id: string;
  method: "register_session" | "list_tools" | "call_tool";
  params?: Record<string, unknown>;
}

const RegisterSessionSchema = z.object({
  workspaceRoot: z.string().optional(),
  projectId: z.string().optional(),
  lsAddress: z.string().optional(),
  csrfToken: z.string().optional(),
});

const WebAiStatusSchema = z.object({
  action: z
    .enum(["status", "control", "metrics", "reload"])
    .optional()
    .default("status"),
  provider: z.enum(["gemini", "deepseek"]).optional(),
  command: z
    .enum(["focus", "ensure", "stop", "reset", "set_mode", "health"])
    .optional(),
  mode: z
    .enum([
      "deepthink",
      "web_search",
      "thinking",
      "deep_research",
      "fast",
      "task",
      "chat",
    ])
    .optional(),
  enabled: z.boolean().optional().default(true),
  project_name: z.string().optional(),
  metrics_action: z
    .enum(["summary", "recent", "reset"])
    .optional()
    .default("summary"),
  limit: z.number().int().min(1).max(20).optional().default(10),
});

const WebAiChatsSchema = z.object({
  provider: z.enum(["gemini", "deepseek"]),
  action: z.enum(["new_chat", "list", "switch", "history", "last_response"]),
  chat_id: z.string().optional(),
  last_n: z.number().int().min(1).max(20).optional().default(6),
  project_name: z.string().optional(),
  workspace_root: z.string().optional(),
  extract_format: z
    .enum(["markdown", "code", "json", "meta"])
    .optional()
    .default("markdown"),
});

const AskWebAiSchema = z.object({
  mode: z
    .enum(["single", "parallel", "cross_critique"])
    .optional()
    .default("single"),
  provider: z
    .enum(["auto", "gemini_app", "gemini", "deepseek"])
    .optional()
    .default("auto"),
  providers: z
    .array(z.enum(["gemini", "deepseek"]))
    .min(1)
    .optional()
    .default(["gemini", "deepseek"]),
  drafter: z.enum(["gemini", "deepseek"]).optional().default("deepseek"),
  critic: z.enum(["gemini", "deepseek"]).optional().default("gemini"),
  critic_instruction: z
    .string()
    .optional()
    .default(
      "Review the draft critically for bugs, missing edge cases, or better tradeoffs. Return a concise, improved final answer."
    ),
  include_draft: z.boolean().optional().default(false),
  prompt: z.string().min(1),
  new_chat: z.boolean().optional(),
  gemini_mode: z
    .enum(["preserve", "task", "chat"])
    .optional()
    .default("preserve"),
  gemini_model: z.string().optional().default("neon"),
  gemini_reasoning: z.string().optional().default("highest"),
  auto_task_for_workspace: z.boolean().optional().default(true),
  project_name: z.string().optional(),
  file_paths: z.array(z.string()).optional(),
  attach_mode: z.enum(["inline", "upload"]).optional().default("inline"),
  workspace_root: z.string().optional(),
  extract_format: z
    .enum(["markdown", "code", "json"])
    .optional()
    .default("markdown"),
  timeout_seconds: z.number().int().min(15).max(300).optional().default(120),
  silent: z.boolean().optional().default(false),
  allow_fallback: z.boolean().optional().default(true),
});

const WebAiJobSchema = z.object({
  action: z.enum([
    "start",
    "wait",
    "poll",
    "cancel",
    "edit_files",
    "rollback_edit",
    "claim_incoming",
    "submit_result",
  ]),
  provider: z.enum(["auto", "gemini_app", "gemini", "deepseek"]).optional(),
  prompt: z.string().optional(),
  instruction: z.string().optional(),
  target_files: z.array(z.string()).optional(),
  context_files: z.array(z.string()).optional().default([]),
  dry_run: z.boolean().optional().default(false),
  allow_create: z.boolean().optional().default(false),
  backup_id: z.string().optional(),
  new_chat: z.boolean().optional(),
  gemini_mode: z
    .enum(["preserve", "task", "chat"])
    .optional()
    .default("preserve"),
  gemini_model: z.string().optional().default("neon"),
  gemini_reasoning: z.string().optional().default("highest"),
  auto_task_for_workspace: z.boolean().optional().default(true),
  project_name: z.string().optional(),
  file_paths: z.array(z.string()).optional(),
  attach_mode: z.enum(["inline", "upload"]).optional().default("inline"),
  workspace_root: z.string().optional(),
  extract_format: z
    .enum(["markdown", "code", "json"])
    .optional()
    .default("markdown"),
  job_id: z.string().optional(),
  timeout_seconds: z.number().int().min(15).max(300).optional().default(180),
  silent: z.boolean().optional().default(false),
  allow_fallback: z.boolean().optional().default(true),
  status: z.enum(["completed", "needs_user_action", "error"]).optional(),
  markdown: z.string().optional(),
  edits: z.string().optional(),
  reason: z.string().optional(),
});

const HubStatusSchema = z.object({
  action: z.enum(["status", "reload", "job_status"]).optional().default("status"),
  job_id: z.string().optional(),
});

const HubClaimJobSchema = z.object({
  job_id: z.string().optional(),
});

const HubSubmitResultSchema = z.object({
  job_id: z.string().min(1),
  status: z
    .enum(["completed", "needs_user_action", "error"])
    .optional()
    .default("completed"),
  markdown: z.string().optional(),
  edits: z.string().optional(),
  reason: z.string().optional(),
  notes: z.string().optional(),
});

const InvokeAntigravitySchema = z.object({
  prompt: z.string().min(1),
  workspace_root: z.string().optional(),
  project_id: z.string().optional(),
  model: z.string().optional(),
  wait: z.boolean().optional().default(true),
  parent_job_id: z.string().optional(),
  title: z.string().optional(),
});

const ANTIGRAVITY_HUB_TOOLS: readonly ToolDefinition[] = [
  {
    name: "web_ai_status",
    description:
      "Check Unified MCP Hub, Gemini.app, downstream MCP servers, and Chrome Extension bridge status (default), control a Chrome provider tab, inspect/reset delegation telemetry metrics, or reload unified-mcp.json.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "control", "metrics", "reload"],
          default: "status",
          description:
            "'status' returns Hub/bridge/downstream/metrics summary; 'control' runs a Chrome tab command; 'metrics' returns summary/recent/reset telemetry; 'reload' reloads unified-mcp.json.",
        },
        provider: {
          type: "string",
          enum: ["gemini", "deepseek"],
          description: "Target Chrome web AI provider (required when action='control').",
        },
        command: {
          type: "string",
          enum: ["focus", "ensure", "stop", "reset", "set_mode", "health"],
          description: "Control command (required when action='control').",
        },
        mode: {
          type: "string",
          enum: [
            "deepthink",
            "web_search",
            "thinking",
            "deep_research",
            "fast",
            "task",
            "chat",
          ],
          description:
            "UI mode name when action='control' and command='set_mode' (supports Gemini 'task' and 'chat' surface modes).",
        },
        enabled: {
          type: "boolean",
          default: true,
          description: "Enable or disable the UI mode when command='set_mode'.",
        },
        project_name: {
          type: "string",
          description: "Optional Gemini Notebook/Project title when command='reset'.",
        },
        metrics_action: {
          type: "string",
          enum: ["summary", "recent", "reset"],
          default: "summary",
          description: "Sub-action when action='metrics': 'summary', 'recent', or 'reset'.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          default: 10,
          description: "Max recent entries when action='metrics' and metrics_action='recent'.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "web_ai_chats",
    description:
      "Manage conversations inside a pinned Chrome web AI tab: start a 'new_chat', 'list' sidebar chats, 'switch' threads, read 'history', or recover 'last_response' from DOM.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: ["gemini", "deepseek"],
          description: "Target web AI provider.",
        },
        action: {
          type: "string",
          enum: ["new_chat", "list", "switch", "history", "last_response"],
          description: "Chat action.",
        },
        chat_id: {
          type: "string",
          description: "Chat ID or full URL (required when action='switch').",
        },
        last_n: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          default: 6,
          description: "Number of recent turns to fetch when action='history'.",
        },
        project_name: {
          type: "string",
          description: "Project/Notebook name used when action='new_chat' on Gemini.",
        },
        workspace_root: {
          type: "string",
          description: "Optional workspace root path used to derive Notebook title if omitted.",
        },
        extract_format: {
          type: "string",
          enum: ["markdown", "code", "json", "meta"],
          default: "markdown",
          description: "Format for action='last_response'.",
        },
      },
      required: ["provider", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "ask_web_ai",
    description:
      "Delegate a prompt via 'auto' (prefers Gemini.app on macOS unless silent=true), 'gemini_app', or Chrome Web Bridge ('gemini', 'deepseek') in 'single', 'parallel', or 'cross_critique' mode.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["single", "parallel", "cross_critique"],
          default: "single",
        },
        provider: {
          type: "string",
          enum: ["auto", "gemini_app", "gemini", "deepseek"],
          default: "auto",
          description:
            "'auto' routes to Gemini.app on macOS when enabled and silent=false, otherwise Chrome Web Bridge ('gemini').",
        },
        providers: {
          type: "array",
          items: { type: "string", enum: ["gemini", "deepseek"] },
          minItems: 1,
          default: ["gemini", "deepseek"],
        },
        drafter: {
          type: "string",
          enum: ["gemini", "deepseek"],
          default: "deepseek",
        },
        critic: {
          type: "string",
          enum: ["gemini", "deepseek"],
          default: "gemini",
        },
        critic_instruction: {
          type: "string",
          default:
            "Review the draft critically for bugs, missing edge cases, or better tradeoffs. Return a concise, improved final answer.",
        },
        include_draft: { type: "boolean", default: false },
        prompt: { type: "string", minLength: 1 },
        new_chat: { type: "boolean", default: true },
        gemini_mode: {
          type: "string",
          enum: ["preserve", "task", "chat"],
          default: "preserve",
        },
        gemini_model: { type: "string", default: "neon" },
        gemini_reasoning: { type: "string", default: "highest" },
        auto_task_for_workspace: { type: "boolean", default: true },
        project_name: { type: "string" },
        file_paths: { type: "array", items: { type: "string" } },
        attach_mode: {
          type: "string",
          enum: ["inline", "upload"],
          default: "inline",
        },
        workspace_root: { type: "string" },
        extract_format: {
          type: "string",
          enum: ["markdown", "code", "json"],
          default: "markdown",
        },
        timeout_seconds: {
          type: "integer",
          minimum: 15,
          maximum: 300,
          default: 120,
        },
        silent: {
          type: "boolean",
          default: false,
          description: "When true, bypass Gemini.app UI trigger and use Chrome Web Bridge.",
        },
        allow_fallback: {
          type: "boolean",
          default: true,
          description: "Allow falling back to Chrome Web Bridge when Gemini.app trigger fails and fallbackToChromeWeb is enabled.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "web_ai_job",
    description:
      "Run async delegated jobs ('start', 'wait', 'poll', 'cancel'), zero-token-pass-through file editing ('edit_files', 'rollback_edit'), or handle incoming Gemini.app->Antigravity jobs ('claim_incoming', 'submit_result').",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "start",
            "wait",
            "poll",
            "cancel",
            "edit_files",
            "rollback_edit",
            "claim_incoming",
            "submit_result",
          ],
        },
        provider: {
          type: "string",
          enum: ["auto", "gemini_app", "gemini", "deepseek"],
        },
        prompt: { type: "string" },
        instruction: { type: "string" },
        target_files: { type: "array", items: { type: "string" } },
        context_files: { type: "array", items: { type: "string" }, default: [] },
        dry_run: { type: "boolean", default: false },
        allow_create: { type: "boolean", default: false },
        backup_id: { type: "string" },
        new_chat: { type: "boolean", default: true },
        gemini_mode: {
          type: "string",
          enum: ["preserve", "task", "chat"],
          default: "preserve",
        },
        gemini_model: { type: "string", default: "neon" },
        gemini_reasoning: { type: "string", default: "highest" },
        auto_task_for_workspace: { type: "boolean", default: true },
        project_name: { type: "string" },
        file_paths: { type: "array", items: { type: "string" } },
        attach_mode: {
          type: "string",
          enum: ["inline", "upload"],
          default: "inline",
        },
        workspace_root: { type: "string" },
        extract_format: {
          type: "string",
          enum: ["markdown", "code", "json"],
          default: "markdown",
        },
        job_id: { type: "string" },
        timeout_seconds: {
          type: "integer",
          minimum: 15,
          maximum: 300,
          default: 180,
        },
        silent: { type: "boolean", default: false },
        allow_fallback: { type: "boolean", default: true },
        status: {
          type: "string",
          enum: ["completed", "needs_user_action", "error"],
        },
        markdown: { type: "string" },
        edits: { type: "string" },
        reason: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
];

const GEMINI_APP_HUB_TOOLS: readonly ToolDefinition[] = [
  {
    name: "hub_status",
    description:
      "Check Unified MCP Hub health and downstream server status (default), reload unified-mcp.json, or inspect the status of an async job.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "reload", "job_status"],
          default: "status",
        },
        job_id: {
          type: "string",
          description: "Job ID to inspect when action='job_status'.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hub_claim_job",
    description:
      "Claim a pending delegated job sent from Antigravity.app to retrieve the full prompt, workspace path, and staged files.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Optional specific job ID; omits to claim the next pending job.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hub_submit_result",
    description:
      "Submit the completed result, edit blocks, or status for a claimed job back to Antigravity.app.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", minLength: 1 },
        status: {
          type: "string",
          enum: ["completed", "needs_user_action", "error"],
          default: "completed",
        },
        markdown: { type: "string" },
        edits: { type: "string" },
        reason: { type: "string" },
        notes: { type: "string" },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "invoke_antigravity",
    description:
      "Invoke Antigravity.app to execute coding, shell commands, builds, tests, git, or IDE tasks in a workspace and return the result.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1 },
        workspace_root: { type: "string" },
        project_id: { type: "string" },
        model: { type: "string" },
        wait: { type: "boolean", default: true },
        parent_job_id: { type: "string" },
        title: { type: "string" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
];

const ANTIGRAVITY_TOOL_NAMES = new Set(ANTIGRAVITY_HUB_TOOLS.map((t) => t.name));
const GEMINI_APP_TOOL_NAMES = new Set(GEMINI_APP_HUB_TOOLS.map((t) => t.name));

function extractBearerToken(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return null;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function isAuthorized(req: http.IncomingMessage, expectedToken: string): boolean {
  const provided = extractBearerToken(req);
  if (!provided || !expectedToken) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function jsonText(value: unknown): ToolCallResponse {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  };
}

function jsonError(value: unknown): ToolCallResponse {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
      },
    ],
  };
}

function classifyMetricStatus(result: {
  ok?: boolean;
  status?: string;
}): MetricStatus {
  if (result.ok) return "completed";
  if (result.status === "needs_user_action") return "needs_user_action";
  if (result.status === "timeout") return "timeout";
  return "error";
}

function mapBrokerStatusToMetric(status: BrokerJobRecord["status"]): MetricStatus {
  if (status === "completed") return "completed";
  if (status === "needs_user_action") return "needs_user_action";
  if (status === "timeout") return "timeout";
  return "error";
}

function deriveProjectName(
  projectName?: string,
  workspaceRoot?: string
): string | undefined {
  if (projectName && projectName.trim()) {
    return projectName.trim();
  }
  if (workspaceRoot && workspaceRoot.trim()) {
    const base = path.basename(path.resolve(workspaceRoot));
    return base || undefined;
  }
  return undefined;
}

function resolveGeminiDispatchOptions(options: {
  prompt: string;
  newChat?: boolean;
  geminiMode?: "preserve" | "task" | "chat";
  autoTaskForWorkspace?: boolean;
  workspaceRoot?: string;
}): {
  prompt: string;
  geminiMode: "preserve" | "task" | "chat";
} {
  const {
    prompt,
    newChat = true,
    geminiMode = "preserve",
    autoTaskForWorkspace = true,
    workspaceRoot,
  } = options;
  const cleanRoot = workspaceRoot?.trim();
  if (!cleanRoot) {
    return { prompt, geminiMode };
  }
  const effectiveMode =
    autoTaskForWorkspace && newChat && geminiMode === "preserve"
      ? "task"
      : geminiMode;
  const header = `[Local Workspace Directory on this machine: ${cleanRoot}]`;
  const finalPrompt = prompt.includes(cleanRoot) ? prompt : `${header}\n\n${prompt}`;
  return { prompt: finalPrompt, geminiMode: effectiveMode };
}

async function preparePromptAndAttachments(options: {
  prompt: string;
  filePaths?: string[];
  attachMode?: "inline" | "upload";
  workspaceRoot?: string;
  sessionWorkspaceRoot?: string;
}): Promise<{
  finalPrompt: string;
  attachments: AttachmentPayload[];
  fileBytesOffloaded: number;
}> {
  const {
    prompt,
    filePaths,
    attachMode = "inline",
    workspaceRoot,
    sessionWorkspaceRoot,
  } = options;
  if (!filePaths || filePaths.length === 0) {
    return { finalPrompt: prompt, attachments: [], fileBytesOffloaded: 0 };
  }
  const root = workspaceRoot ?? sessionWorkspaceRoot;
  if (!root) {
    throw new Error(
      "workspace_root is required for file_paths when the calling session has no registered workspaceRoot."
    );
  }
  if (attachMode === "upload") {
    const attachments = await readFilesForUpload(root, filePaths);
    const fileBytesOffloaded = attachments.reduce((sum, a) => sum + a.bytes, 0);
    return { finalPrompt: prompt, attachments, fileBytesOffloaded };
  }
  const { markdownBlock, filesRead } = await readFilesForInline(root, filePaths);
  const fileBytesOffloaded = filesRead.reduce((sum, f) => sum + f.bytes, 0);
  const finalPrompt = markdownBlock ? `${prompt}\n\n${markdownBlock}` : prompt;
  return { finalPrompt, attachments: [], fileBytesOffloaded };
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.rename(tmpPath, filePath);
  if (process.platform !== "win32") {
    await fs.chmod(filePath, 0o600);
  }
}

export class HubDaemon {
  private readonly paths: HubPaths;
  private readonly portOverride?: number;
  private readonly chromeBridgePortOverride?: number;
  private readonly trigger: GeminiAppTrigger;
  private readonly invokerDeps: AntigravityInvokerDeps;
  private readonly allowLocalTest: boolean;
  private readonly enableConfigWatch: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly version: string;

  private config: HubConfig = structuredClone(DEFAULT_HUB_CONFIG);
  private configWarnings: string[] = [];
  private interpolatedSecrets: Record<string, string[]> = {};
  private token = "";
  private bridge: ExtensionBridge | null = null;
  private chromeBridgeError: string | null = null;
  private metrics = new MetricsTracker();
  private downstreamPool = new DownstreamPool();
  private broker = new JobBroker();
  private invoker: AntigravityInvoker;
  private configWatcher: HubConfigWatcher | null = null;
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = 0;
  private startedAt = "";
  private clients = new Map<string, ClientConnection>();
  private activeChromeJobs = new Map<string, AsyncChromeJob>();
  private brokerJobMeta = new Map<string, BrokerJobMeta>();
  private stopPromise: Promise<void> | null = null;

  constructor(options: HubDaemonOptions = {}) {
    this.paths = resolveHubPaths(options.baseDir);
    this.portOverride = options.port;
    this.chromeBridgePortOverride = options.chromeBridgePort;
    this.platform = options.platform ?? process.platform;
    this.trigger = options.trigger ?? new GeminiAppTrigger(undefined, this.platform);
    this.invokerDeps = options.invokerDeps ?? {};
    this.allowLocalTest = options.allowLocalTest ?? false;
    this.enableConfigWatch = options.enableConfigWatch ?? true;
    this.version = options.version ?? HUB_VERSION;
    this.invoker = new AntigravityInvoker(
      this.broker,
      this.config.antigravity,
      this.invokerDeps
    );
  }

  async start(): Promise<HubDaemonStartInfo> {
    await fs.mkdir(this.paths.dir, { recursive: true, mode: 0o700 });
    this.token = await ensureAuthToken(this.paths.tokenPath);

    const loaded = await loadHubConfig(this.paths.configPath);
    this.config = loaded.config;
    this.configWarnings = loaded.warnings;
    this.interpolatedSecrets = loaded.interpolatedSecrets;
    this.broker = new JobBroker({
      claimTimeoutMs: this.config.geminiApp.claimTimeoutMs,
      resultTimeoutMs: this.config.geminiApp.resultTimeoutMs,
    });
    this.invoker = new AntigravityInvoker(
      this.broker,
      this.config.antigravity,
      this.invokerDeps
    );

    await this.downstreamPool.sync(
      this.config.downstreamServers,
      process.env,
      this.interpolatedSecrets
    );

    const chromeBridgePort =
      this.chromeBridgePortOverride ?? this.config.hub.chromeBridgePort;
    let httpServer: http.Server | undefined;
    let wss: WebSocketServer | undefined;
    try {
      await this.tryStartChromeBridge(chromeBridgePort);

      const hubPort = this.portOverride ?? this.config.hub.port;
      httpServer = http.createServer((req, res) => {
        this.handleHttpRequest(req, res);
      });
      wss = new WebSocketServer({
        noServer: true,
        maxPayload: 32 * 1024 * 1024,
      });

      const activeWss = wss;
      httpServer.on("upgrade", (req, socket, head) => {
        let url: URL;
        try {
          url = new URL(req.url ?? "/", "http://127.0.0.1");
        } catch {
          socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }

        if (url.pathname !== "/client") {
          socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }

        if (!isAuthorized(req, this.token)) {
          socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }

        const roleParam = url.searchParams.get("role");
        if (roleParam !== "antigravity" && roleParam !== "gemini-app") {
          socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }

        activeWss.handleUpgrade(req, socket, head, (ws) => {
          this.handleClientConnection(ws, roleParam);
        });
      });

      await new Promise<void>((resolve, reject) => {
        httpServer!.once("error", reject);
        httpServer!.listen(hubPort, "127.0.0.1", () => {
          httpServer!.removeListener("error", reject);
          resolve();
        });
      });

      this.httpServer = httpServer;
      this.wss = wss;
      this.boundPort = (httpServer.address() as AddressInfo).port;
      this.startedAt = new Date().toISOString();
      const boundChromePort = this.bridge?.getBoundPort() ?? 0;

      await this.writeDaemonFile();
      await fs
        .unlink(path.join(this.paths.dir, "daemon-last-error.log"))
        .catch(() => {});

      if (this.enableConfigWatch) {
        this.configWatcher = watchHubConfig(this.paths.configPath, (res) => {
          void this.applyConfigReload(res, false);
        });
      }

      return {
        port: this.boundPort,
        chromeBridgePort: boundChromePort,
        token: this.token,
      };
    } catch (err) {
      if (wss && !this.wss) {
        await new Promise<void>((resolve) => wss!.close(() => resolve()));
      }
      if (httpServer && !this.httpServer && httpServer.listening) {
        await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      }
      await this.performStop();
      throw err;
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.configWatcher?.close();
    this.configWatcher = null;

    for (const pendingJob of this.broker.listPending()) {
      this.broker.cancelJob(pendingJob.jobId);
    }

    const closeSockets: Promise<void>[] = [];
    for (const conn of this.clients.values()) {
      if (conn.role === "antigravity") {
        this.broker.unregisterAntigravitySession(conn.sessionId);
      }
      closeSockets.push(
        new Promise<void>((resolve) => {
          if (conn.ws.readyState === WebSocket.CLOSED) {
            resolve();
            return;
          }
          const killer = setTimeout(() => {
            try {
              conn.ws.terminate();
            } catch {
              // Ignore terminate errors during shutdown.
            }
            resolve();
          }, 250);
          killer.unref?.();
          conn.ws.once("close", () => {
            clearTimeout(killer);
            resolve();
          });
          try {
            conn.ws.close(1000, "Hub shutting down");
          } catch {
            clearTimeout(killer);
            resolve();
          }
        })
      );
    }
    this.clients.clear();
    await Promise.allSettled(closeSockets);

    const wss = this.wss;
    this.wss = null;
    if (wss) {
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }

    const httpServer = this.httpServer;
    this.httpServer = null;
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
        httpServer.closeAllConnections?.();
      });
    }

    if (this.bridge) {
      await this.bridge.closeAsync();
      this.bridge = null;
    }

    await this.downstreamPool.closeAll();

    try {
      const raw = await fs.readFile(this.paths.daemonPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<DaemonFilePayload>;
      if (parsed.pid === process.pid) {
        await fs.unlink(this.paths.daemonPath);
      }
    } catch {
      // Ignore missing or already-replaced daemon.json.
    }
  }

  private handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Bad Request" }));
      return;
    }
    if (url.pathname === "/health" && req.method === "GET") {
      if (!isAuthorized(req, this.token)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
        return;
      }

      let antigravityClients = 0;
      let geminiAppClients = 0;
      for (const conn of this.clients.values()) {
        if (conn.role === "antigravity") antigravityClients += 1;
        else geminiAppClients += 1;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          version: this.version,
          pid: process.pid,
          port: this.boundPort,
          chromeBridgePort: this.bridge?.getBoundPort() ?? 0,
          clients: {
            antigravity: antigravityClients,
            geminiApp: geminiAppClients,
          },
        })
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  }

  private handleClientConnection(ws: WebSocket, role: HubClientRole): void {
    const sessionId = randomUUID();
    const conn: ClientConnection = { sessionId, role, ws };
    this.clients.set(sessionId, conn);

    ws.on("message", (raw) => {
      void this.handleClientMessage(conn, raw.toString("utf8"));
    });

    ws.on("close", () => {
      this.clients.delete(sessionId);
      if (role === "antigravity") {
        this.broker.unregisterAntigravitySession(sessionId);
      }
    });

    ws.on("error", () => {
      // Close event handles cleanup.
    });
  }

  private async handleClientMessage(
    conn: ClientConnection,
    raw: string
  ): Promise<void> {
    let msg: IncomingRpcRequest;
    try {
      msg = JSON.parse(raw) as IncomingRpcRequest;
    } catch {
      return;
    }

    if (msg.type !== "request" || !msg.id) {
      return;
    }

    if (this.stopPromise) {
      this.sendRpcError(conn.ws, msg.id, "Hub daemon is shutting down.");
      return;
    }

    try {
      let result: unknown;
      if (msg.method === "register_session") {
        const parsed = RegisterSessionSchema.parse(msg.params ?? {});
        conn.workspaceRoot = parsed.workspaceRoot;
        if (conn.role === "antigravity") {
          this.broker.registerAntigravitySession({
            sessionId: conn.sessionId,
            ...(parsed.workspaceRoot ? { workspaceRoot: parsed.workspaceRoot } : {}),
            ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
            ...(parsed.lsAddress ? { lsAddress: parsed.lsAddress } : {}),
            ...(parsed.csrfToken ? { csrfToken: parsed.csrfToken } : {}),
          });
        }
        result = { ok: true, sessionId: conn.sessionId, role: conn.role };
      } else if (msg.method === "list_tools") {
        result = { tools: this.listToolsForRole(conn.role) };
      } else if (msg.method === "call_tool") {
        const name = typeof msg.params?.name === "string" ? msg.params.name : "";
        const args =
          msg.params?.arguments && typeof msg.params.arguments === "object"
            ? (msg.params.arguments as Record<string, unknown>)
            : {};
        if (!name) {
          result = jsonError("Missing tool name in call_tool request.");
        } else {
          result = await this.callToolForRole(
            conn.role,
            name,
            args,
            conn.workspaceRoot
          );
        }
      } else {
        this.sendRpcError(conn.ws, msg.id, `Unknown RPC method: ${String(msg.method)}`);
        return;
      }

      if (conn.ws.readyState === WebSocket.OPEN) {
        conn.ws.send(JSON.stringify({ type: "response", id: msg.id, result }));
      }
    } catch (err) {
      this.sendRpcError(
        conn.ws,
        msg.id,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private sendRpcError(ws: WebSocket, id: string, message: string): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "error", id, error: message }));
    }
  }

  private broadcastToolsChanged(reason: string): void {
    const payload = JSON.stringify({
      type: "event",
      event: "tools_changed",
      payload: { reason },
    });
    for (const conn of this.clients.values()) {
      if (conn.ws.readyState === WebSocket.OPEN) {
        conn.ws.send(payload);
      }
    }
  }

  private listToolsForRole(role: HubClientRole): ToolDefinition[] {
    const hubTools =
      role === "antigravity" ? ANTIGRAVITY_HUB_TOOLS : GEMINI_APP_HUB_TOOLS;
    const downstreamTools: ToolDefinition[] = this.downstreamPool
      .listToolsForClient(role)
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));
    return [...hubTools, ...downstreamTools];
  }

  private async callToolForRole(
    role: HubClientRole,
    name: string,
    args: Record<string, unknown>,
    sessionWorkspaceRoot?: string
  ): Promise<ToolCallResponse> {
    if (role === "antigravity") {
      if (GEMINI_APP_TOOL_NAMES.has(name)) {
        return jsonError(
          `Tool "${name}" is not available for client "antigravity".`
        );
      }
      if (ANTIGRAVITY_TOOL_NAMES.has(name)) {
        return await this.dispatchAntigravityTool(
          name,
          args,
          sessionWorkspaceRoot
        );
      }
    } else {
      if (ANTIGRAVITY_TOOL_NAMES.has(name)) {
        return jsonError(
          `Tool "${name}" is not available for client "gemini-app".`
        );
      }
      if (GEMINI_APP_TOOL_NAMES.has(name)) {
        return await this.dispatchGeminiAppTool(name, args);
      }
    }

    if (name.includes("__")) {
      try {
        const res = await this.downstreamPool.callTool(name, args, role);
        return {
          content: res.content as ToolCallResponse["content"],
          ...(res.isError !== undefined ? { isError: res.isError } : {}),
        };
      } catch (err) {
        return jsonError(err instanceof Error ? err.message : String(err));
      }
    }

    return jsonError(`Unknown tool "${name}" for client "${role}".`);
  }

  private async applyConfigReload(
    loaded: LoadHubConfigResult,
    alwaysBroadcast: boolean
  ): Promise<Record<string, unknown>> {
    if (this.stopPromise) {
      return { ok: false, error: "Hub daemon is shutting down." };
    }
    this.config = loaded.config;
    this.configWarnings = loaded.warnings;
    this.interpolatedSecrets = loaded.interpolatedSecrets;
    this.invoker = new AntigravityInvoker(
      this.broker,
      this.config.antigravity,
      this.invokerDeps
    );
    const syncRes = await this.downstreamPool.sync(
      this.config.downstreamServers,
      process.env,
      this.interpolatedSecrets
    );
    if (!this.bridge) {
      const retryPort =
        this.chromeBridgePortOverride ?? this.config.hub.chromeBridgePort;
      await this.tryStartChromeBridge(retryPort);
      if (this.bridge && this.boundPort > 0) {
        await this.writeDaemonFile();
      }
    }
    if (alwaysBroadcast || syncRes.changed) {
      this.broadcastToolsChanged(
        alwaysBroadcast ? "config_reload" : "downstream_changed"
      );
    }
    return {
      ok: true,
      usedDefaults: loaded.usedDefaults,
      changed: syncRes.changed,
      warnings: loaded.warnings,
      chromeBridge: {
        connected: this.bridge?.isConnected() ?? false,
        port: this.bridge?.getBoundPort() ?? 0,
        ...(this.chromeBridgeError ? { error: this.chromeBridgeError } : {}),
      },
      downstream: syncRes.statuses,
    };
  }

  private async reloadConfig(): Promise<Record<string, unknown>> {
    const loaded = await loadHubConfig(this.paths.configPath);
    return await this.applyConfigReload(loaded, true);
  }

  private resolveSingleProvider(
    requested: "auto" | "gemini_app" | "gemini" | "deepseek",
    silent: boolean
  ): "gemini_app" | "gemini" | "deepseek" {
    if (requested === "auto") {
      if (!silent && this.platform === "darwin" && this.config.geminiApp.enabled) {
        return "gemini_app";
      }
      return "gemini";
    }
    if (requested === "gemini_app" && silent) {
      return "gemini";
    }
    return requested;
  }

  private checkGeminiAppPreconditions(): {
    allowed: boolean;
    status?: string;
    reason?: string;
  } {
    if (this.platform !== "darwin") {
      return {
        allowed: false,
        status: "unsupported_platform",
        reason: `Gemini.app trigger is only supported on macOS (darwin), got "${this.platform}".`,
      };
    }
    if (!this.config.geminiApp.enabled) {
      return {
        allowed: false,
        status: "mode_disabled",
        reason: "Gemini.app routing is disabled in unified-mcp.json (geminiApp.enabled: false).",
      };
    }
    if (this.config.geminiApp.triggerMode === "disabled") {
      return {
        allowed: false,
        status: "mode_disabled",
        reason:
          "Gemini.app UI trigger is disabled (geminiApp.triggerMode: disabled).",
      };
    }
    return { allowed: true };
  }

  private async dispatchGeminiAppJob(params: {
    prompt: string;
    workspaceRoot?: string;
    projectId?: string;
    newChat: boolean;
    extractFormat: "markdown" | "code" | "json";
    attachments?: AttachmentPayload[];
    timeoutMs: number;
    wait: boolean;
  }): Promise<{
    job: BrokerJobRecord;
    settled?: BrokerJobRecord;
    preconditionFailure?: { status: string; reason: string };
  }> {
    const check = this.checkGeminiAppPreconditions();
    if (!check.allowed) {
      const dummyJob: BrokerJobRecord = {
        jobId: "",
        direction: "to_gemini_app",
        status: "error",
        prompt: params.prompt,
        newChat: params.newChat,
        extractFormat: params.extractFormat,
        attachments: [],
        depth: 0,
        createdAt: new Date().toISOString(),
      };
      return {
        job: dummyJob,
        preconditionFailure: {
          status: check.status ?? "mode_disabled",
          reason: check.reason ?? "Gemini.app trigger is unavailable.",
        },
      };
    }

    const { job, completion } = this.broker.enqueueGeminiAppJob(
      {
        prompt: params.prompt,
        workspaceRoot: params.workspaceRoot,
        projectId: params.projectId,
        newChat: params.newChat,
        extractFormat: params.extractFormat,
        attachments: params.attachments,
        claimTimeoutMs: this.config.geminiApp.claimTimeoutMs,
        resultTimeoutMs: Math.min(
          params.timeoutMs,
          this.config.geminiApp.resultTimeoutMs
        ),
      },
      async (queuedJob) => {
        const res = await this.trigger.dispatch({
          jobId: queuedJob.jobId,
          newChat: queuedJob.newChat,
          triggerMode: this.config.geminiApp.triggerMode,
          restoreFocus: this.config.geminiApp.restoreFocus,
          restoreFocusDelayMs: this.config.geminiApp.restoreFocusDelayMs,
          platform: this.platform,
          workspaceRoot: queuedJob.workspaceRoot,
        });
        return {
          ok: res.ok,
          status: res.status,
          reason: res.reason,
        };
      }
    );

    if (!params.wait) {
      return { job };
    }

    const settled = await Promise.race([
      completion,
      this.broker.waitForJob(job.jobId, params.timeoutMs),
    ]);
    if (settled.status === "timeout") {
      this.broker.cancelJob(job.jobId);
    }
    return { job, settled };
  }

  private async writeDaemonFile(): Promise<void> {
    const daemonPayload: DaemonFilePayload = {
      pid: process.pid,
      port: this.boundPort,
      chromeBridgePort: this.bridge?.getBoundPort() ?? 0,
      version: this.version,
      startedAt: this.startedAt || new Date().toISOString(),
    };
    await writeJsonAtomic(this.paths.daemonPath, daemonPayload);
  }

  private async tryStartChromeBridge(port: number): Promise<void> {
    const candidate = new ExtensionBridge(port, this.allowLocalTest);
    try {
      await candidate.start();
      this.bridge = candidate;
      this.chromeBridgeError = null;
    } catch (err) {
      this.bridge = null;
      const msg = err instanceof Error ? err.message : String(err);
      this.chromeBridgeError = msg;
      await candidate.closeAsync().catch(() => {});
      console.error(
        `[agy-mcp-hub] Chrome Extension bridge unavailable on 127.0.0.1:${port} (continuing in degraded mode): ${msg}`
      );
    }
  }

  private getBridge(): ExtensionBridge {
    if (!this.bridge) {
      const detail = this.chromeBridgeError
        ? ` (${this.chromeBridgeError})`
        : "";
      throw new Error(
        `Chrome Extension bridge is unavailable${detail}. Stop older bridge processes or change hub.chromeBridgePort, then run reload.`
      );
    }
    return this.bridge;
  }

  private async dispatchAntigravityTool(
    name: string,
    rawArgs: Record<string, unknown>,
    sessionWorkspaceRoot?: string
  ): Promise<ToolCallResponse> {
    try {
      if (name === "web_ai_status") {
        return await this.handleWebAiStatus(WebAiStatusSchema.parse(rawArgs));
      }
      if (name === "web_ai_chats") {
        return await this.handleWebAiChats(WebAiChatsSchema.parse(rawArgs));
      }
      if (name === "ask_web_ai") {
        return await this.handleAskWebAi(
          AskWebAiSchema.parse(rawArgs),
          sessionWorkspaceRoot
        );
      }
      if (name === "web_ai_job") {
        return await this.handleWebAiJob(
          WebAiJobSchema.parse(rawArgs),
          sessionWorkspaceRoot
        );
      }
      return jsonError(`Unknown tool "${name}".`);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return jsonError(
          `Invalid arguments for "${name}": ${err.issues
            .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
            .join("; ")}`
        );
      }
      return jsonError(err instanceof Error ? err.message : String(err));
    }
  }

  private async dispatchGeminiAppTool(
    name: string,
    rawArgs: Record<string, unknown>
  ): Promise<ToolCallResponse> {
    try {
      if (name === "hub_status") {
        return await this.handleHubStatus(HubStatusSchema.parse(rawArgs));
      }
      if (name === "hub_claim_job") {
        return this.handleHubClaimJob(HubClaimJobSchema.parse(rawArgs));
      }
      if (name === "hub_submit_result") {
        return this.handleHubSubmitResult(HubSubmitResultSchema.parse(rawArgs));
      }
      if (name === "invoke_antigravity") {
        return await this.handleInvokeAntigravity(
          InvokeAntigravitySchema.parse(rawArgs)
        );
      }
      return jsonError(`Unknown tool "${name}".`);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return jsonError(
          `Invalid arguments for "${name}": ${err.issues
            .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
            .join("; ")}`
        );
      }
      return jsonError(err instanceof Error ? err.message : String(err));
    }
  }

  private async handleWebAiStatus(
    args: z.infer<typeof WebAiStatusSchema>
  ): Promise<ToolCallResponse> {
    if (args.action === "reload") {
      const reloaded = await this.reloadConfig();
      return jsonText(reloaded);
    }

    if (args.action === "metrics") {
      if (args.metrics_action === "reset") {
        this.metrics.reset();
        return jsonText({ ok: true, message: "Delegation metrics reset." });
      }
      if (args.metrics_action === "recent") {
        return jsonText({ ok: true, recent: this.metrics.getRecent(args.limit) });
      }
      return jsonText(this.metrics.getSummary());
    }

    if (args.action === "control") {
      if (!args.provider || !args.command) {
        return jsonError(
          "Parameters 'provider' and 'command' are required when action='control'."
        );
      }
      if (args.command === "set_mode" && !args.mode) {
        return jsonError("Parameter 'mode' is required when command='set_mode'.");
      }
      try {
        const res = await this.getBridge().control({
          provider: args.provider,
          command: args.command,
          mode: args.mode,
          enabled: args.enabled,
          projectName: args.project_name?.trim() || undefined,
        });
        return {
          isError: res.ok === false,
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      } catch (err) {
        return jsonError(
          `web_ai_status(control:${args.provider}:${args.command}) failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    const status = this.bridge
      ? await this.bridge.getStatus()
      : {
          connected: false,
          port: 0,
          extensionVersion: null,
          tabs: [],
        };
    const installed = await this.trigger.isInstalled();
    const session = this.broker.selectAntigravitySession();
    let geminiAppClients = 0;
    for (const conn of this.clients.values()) {
      if (conn.role === "gemini-app") geminiAppClients += 1;
    }
    return jsonText({
      ...status,
      ...(this.chromeBridgeError ? { chromeBridgeError: this.chromeBridgeError } : {}),
      version: this.version,
      hubPort: this.boundPort,
      platform: this.platform,
      geminiApp: {
        enabled: this.config.geminiApp.enabled,
        installed,
        triggerMode: this.config.geminiApp.triggerMode,
        fallbackToChromeWeb: this.config.geminiApp.fallbackToChromeWeb,
        overflowToChromeWeb: this.config.geminiApp.overflowToChromeWeb,
        connectedClients: geminiAppClients,
        pendingJobs: this.broker.listPending("to_gemini_app").length,
      },
      antigravity: {
        hasActiveSession: Boolean(session),
        hasConversationService: Boolean(session?.lsAddress && session?.csrfToken),
        pendingIncomingJobs: this.broker.listPending("to_antigravity").length,
      },
      downstream: this.downstreamPool.getStatuses(),
      configWarnings: this.configWarnings,
      metrics: this.metrics.getSummary(),
    });
  }

  private async handleWebAiChats(
    args: z.infer<typeof WebAiChatsSchema>
  ): Promise<ToolCallResponse> {
    if (args.action === "last_response") {
      try {
        const res = await this.getBridge().getLastResponse(args.provider);
        if (!res.ok) {
          return jsonError(
            res.reason ?? `Failed to read last response from ${args.provider}.`
          );
        }
        if (args.extract_format === "meta") {
          return jsonText({ provider: args.provider, ...res.meta });
        }
        const formatted = extractResponseFormat(res.text || "", args.extract_format);
        return {
          content: [
            {
              type: "text",
              text: `## Last Response from ${args.provider} (generating=${res.meta.isGenerating}, chars=${res.meta.charCount})\n\n${formatted}`,
            },
          ],
        };
      } catch (err) {
        return jsonError(
          `web_ai_chats(${args.provider}, last_response) failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    if (args.action === "switch" && !args.chat_id) {
      return jsonError("Parameter 'chat_id' is required when action='switch'.");
    }

    try {
      const res = await this.getBridge().chats({
        provider: args.provider,
        action: args.action,
        chatId: args.chat_id,
        lastN: args.last_n,
        projectName: deriveProjectName(args.project_name, args.workspace_root),
      });
      return {
        isError: res.ok === false,
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    } catch (err) {
      return jsonError(
        `web_ai_chats(${args.provider}, ${args.action}) failed: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  private async handleAskWebAi(
    args: z.infer<typeof AskWebAiSchema>,
    sessionWorkspaceRoot?: string
  ): Promise<ToolCallResponse> {
    const dispatch = resolveGeminiDispatchOptions({
      prompt: args.prompt,
      newChat: args.new_chat ?? true,
      geminiMode: args.gemini_mode,
      autoTaskForWorkspace: args.auto_task_for_workspace,
      workspaceRoot: args.workspace_root,
    });

    let finalPrompt: string;
    let attachments: AttachmentPayload[];
    let fileBytesOffloaded = 0;
    try {
      const prepared = await preparePromptAndAttachments({
        prompt: dispatch.prompt,
        filePaths: args.file_paths,
        attachMode: args.attach_mode,
        workspaceRoot: args.workspace_root,
        sessionWorkspaceRoot,
      });
      finalPrompt = prepared.finalPrompt;
      attachments = prepared.attachments;
      fileBytesOffloaded = prepared.fileBytesOffloaded;
    } catch (err) {
      return jsonError(
        `File preparation failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const resolvedProject = deriveProjectName(
      args.project_name,
      args.workspace_root
    );
    const bridge = this.bridge;

    // Parallel
    if (args.mode === "parallel") {
      const activeBridge = this.getBridge();
      const uniqueProviders = Array.from(new Set(args.providers)) as Provider[];
      const results = await Promise.all(
        uniqueProviders.map((p) =>
          activeBridge.ask({
            provider: p,
            prompt: finalPrompt,
            newChat: args.new_chat,
            projectName: resolvedProject,
            geminiMode: dispatch.geminiMode,
            geminiModel: args.gemini_model,
            geminiReasoning: args.gemini_reasoning,
            workspaceRoot: args.workspace_root,
            timeoutMs: args.timeout_seconds * 1000,
            attachments,
          })
        )
      );

      for (const res of results) {
        this.metrics.record({
          tool: "ask_web_ai:parallel",
          provider: res.provider,
          status: classifyMetricStatus(res),
          durationMs: res.durationMs ?? 0,
          promptChars: finalPrompt.length,
          responseChars: res.text?.length ?? 0,
          fileBytesOffloaded,
        });
      }

      const sections = results.map((res) => {
        const secs = Math.round((res.durationMs ?? 0) / 1000);
        if (res.ok && res.text) {
          try {
            const formatted = extractResponseFormat(res.text, args.extract_format);
            return `## ${res.provider.toUpperCase()} (${secs}s)\n\n${formatted}`;
          } catch (err) {
            return `## ${res.provider.toUpperCase()} — Format Extraction Error\n\n${
              err instanceof Error ? err.message : String(err)
            }`;
          }
        }
        if (res.status === "needs_user_action") {
          return `## ${res.provider.toUpperCase()} — Action Required\n\n${
            res.reason ?? "Sign in or complete verification in Chrome, then retry."
          }`;
        }
        return `## ${res.provider.toUpperCase()} — Error\n\n${
          res.reason ?? "Unknown error"
        }`;
      });

      return {
        isError: !results.some((r) => r.ok),
        content: [{ type: "text", text: sections.join("\n\n---\n\n") }],
      };
    }

    // Cross-critique
    if (args.mode === "cross_critique") {
      const activeBridge = this.getBridge();
      const draftRes = await activeBridge.ask({
        provider: args.drafter,
        prompt: finalPrompt,
        newChat: true,
        projectName: resolvedProject,
        geminiMode: dispatch.geminiMode,
        geminiModel: args.gemini_model,
        geminiReasoning: args.gemini_reasoning,
        workspaceRoot: args.workspace_root,
        timeoutMs: args.timeout_seconds * 1000,
        attachments,
      });

      this.metrics.record({
        tool: "ask_web_ai:cross_critique:draft",
        provider: args.drafter,
        status: classifyMetricStatus(draftRes),
        durationMs: draftRes.durationMs ?? 0,
        promptChars: finalPrompt.length,
        responseChars: draftRes.text?.length ?? 0,
        fileBytesOffloaded,
        internalDraftCharsAbsorbed:
          !args.include_draft && draftRes.text ? draftRes.text.length : 0,
      });

      if (!draftRes.ok || !draftRes.text) {
        return jsonError(
          `Drafter (${args.drafter}) failed: ${draftRes.reason ?? "No response"}`
        );
      }

      const reviewPrompt = [
        "## Original Request",
        args.prompt,
        "",
        `## Draft Response (from ${args.drafter})`,
        draftRes.text,
        "",
        "## Your Task (Critic)",
        args.critic_instruction,
      ].join("\n");

      const criticRes = await activeBridge.ask({
        provider: args.critic,
        prompt: reviewPrompt,
        newChat: true,
        projectName: resolvedProject,
        geminiMode: dispatch.geminiMode,
        geminiModel: args.gemini_model,
        geminiReasoning: args.gemini_reasoning,
        workspaceRoot: args.workspace_root,
        timeoutMs: args.timeout_seconds * 1000,
      });

      this.metrics.record({
        tool: "ask_web_ai:cross_critique:critic",
        provider: args.critic,
        status: classifyMetricStatus(criticRes),
        durationMs: criticRes.durationMs ?? 0,
        promptChars: reviewPrompt.length,
        responseChars: criticRes.text?.length ?? 0,
      });

      if (!criticRes.ok || !criticRes.text) {
        return jsonError(
          `Critic (${args.critic}) failed: ${
            criticRes.reason ?? "No response"
          }\n\nFallback Draft from ${args.drafter}:\n\n${draftRes.text}`
        );
      }

      const draftSecs = Math.round((draftRes.durationMs ?? 0) / 1000);
      const criticSecs = Math.round((criticRes.durationMs ?? 0) / 1000);
      const formattedCritic = extractResponseFormat(
        criticRes.text,
        args.extract_format
      );
      const body = args.include_draft
        ? `## Cross-Critique Result (${args.drafter} ${draftSecs}s → ${args.critic} ${criticSecs}s)\n\n### Final Reviewed Output (${args.critic})\n\n${formattedCritic}\n\n---\n\n### Original Draft (${args.drafter})\n\n${draftRes.text}`
        : `## Cross-Critique Final Output (${args.drafter} ${draftSecs}s → ${args.critic} ${criticSecs}s)\n\n${formattedCritic}`;

      return { content: [{ type: "text", text: body }] };
    }

    // Single mode
    let effectiveProvider = this.resolveSingleProvider(
      args.provider,
      args.silent
    );

    if (
      effectiveProvider === "gemini_app" &&
      this.config.geminiApp.overflowToChromeWeb &&
      this.broker.listPending("to_gemini_app").length > 0 &&
      Boolean(bridge?.isConnected())
    ) {
      effectiveProvider = "gemini";
    }

    if (effectiveProvider === "gemini_app") {
      const startMs = Date.now();
      const dispatched = await this.dispatchGeminiAppJob({
        prompt: finalPrompt,
        workspaceRoot: args.workspace_root ?? sessionWorkspaceRoot,
        newChat: args.new_chat ?? false,
        extractFormat: args.extract_format,
        attachments,
        timeoutMs: args.timeout_seconds * 1000,
        wait: true,
      });

      if (dispatched.preconditionFailure) {
        const { status, reason } = dispatched.preconditionFailure;
        if (
          this.config.geminiApp.fallbackToChromeWeb &&
          args.allow_fallback &&
          Boolean(bridge?.isConnected())
        ) {
          return await this.runChromeSingleAsk({
            provider: "gemini",
            finalPrompt,
            newChat: args.new_chat ?? true,
            projectName: resolvedProject,
            geminiMode: dispatch.geminiMode,
            geminiModel: args.gemini_model,
            geminiReasoning: args.gemini_reasoning,
            workspaceRoot: args.workspace_root,
            timeoutMs: args.timeout_seconds * 1000,
            attachments,
            fileBytesOffloaded,
            extractFormat: args.extract_format,
            fallbackNote: `fallback from gemini_app (${status}: ${reason})`,
          });
        }
        return jsonError({ ok: false, provider: "gemini_app", status, reason });
      }

      const settled = dispatched.settled!;
      const durationMs = Date.now() - startMs;
      const rawText = settled.result?.markdown ?? settled.result?.edits ?? "";

      if (settled.status === "completed") {
        this.metrics.record({
          tool: "ask_web_ai",
          provider: "gemini_app",
          status: "completed",
          durationMs,
          promptChars: finalPrompt.length,
          responseChars: rawText.length,
          fileBytesOffloaded,
        });
        try {
          const formatted = extractResponseFormat(rawText, args.extract_format);
          return {
            content: [
              {
                type: "text",
                text: `## Response from gemini_app (${Math.round(durationMs / 1000)}s)\n\n${formatted}`,
              },
            ],
          };
        } catch (err) {
          return jsonError(err instanceof Error ? err.message : String(err));
        }
      }

      if (
        this.config.geminiApp.fallbackToChromeWeb &&
        args.allow_fallback &&
        Boolean(bridge?.isConnected())
      ) {
        return await this.runChromeSingleAsk({
          provider: "gemini",
          finalPrompt,
          newChat: args.new_chat ?? true,
          projectName: resolvedProject,
          geminiMode: dispatch.geminiMode,
          geminiModel: args.gemini_model,
          geminiReasoning: args.gemini_reasoning,
          workspaceRoot: args.workspace_root,
          timeoutMs: args.timeout_seconds * 1000,
          attachments,
          fileBytesOffloaded,
          extractFormat: args.extract_format,
          fallbackNote: `fallback from gemini_app (${settled.status}: ${
            settled.reason ?? "failed"
          })`,
        });
      }

      this.metrics.record({
        tool: "ask_web_ai",
        provider: "gemini_app",
        status: mapBrokerStatusToMetric(settled.status),
        durationMs,
        promptChars: finalPrompt.length,
        responseChars: rawText.length,
        fileBytesOffloaded,
      });

      return jsonError({
        ok: false,
        provider: "gemini_app",
        job_id: settled.jobId,
        status: settled.status,
        reason: settled.reason ?? "Gemini.app job did not complete.",
      });
    }

    return await this.runChromeSingleAsk({
      provider: effectiveProvider,
      finalPrompt,
      newChat: args.new_chat ?? true,
      projectName: resolvedProject,
      geminiMode: dispatch.geminiMode,
      geminiModel: args.gemini_model,
      geminiReasoning: args.gemini_reasoning,
      workspaceRoot: args.workspace_root,
      timeoutMs: args.timeout_seconds * 1000,
      attachments,
      fileBytesOffloaded,
      extractFormat: args.extract_format,
    });
  }

  private async runChromeSingleAsk(opts: {
    provider: Provider;
    finalPrompt: string;
    newChat: boolean;
    projectName?: string;
    geminiMode: "preserve" | "task" | "chat";
    geminiModel: string;
    geminiReasoning: string;
    workspaceRoot?: string;
    timeoutMs: number;
    attachments: AttachmentPayload[];
    fileBytesOffloaded: number;
    extractFormat: "markdown" | "code" | "json";
    fallbackNote?: string;
  }): Promise<ToolCallResponse> {
    const result = await this.getBridge().ask({
      provider: opts.provider,
      prompt: opts.finalPrompt,
      newChat: opts.newChat,
      projectName: opts.projectName,
      geminiMode: opts.geminiMode,
      geminiModel: opts.geminiModel,
      geminiReasoning: opts.geminiReasoning,
      workspaceRoot: opts.workspaceRoot,
      timeoutMs: opts.timeoutMs,
      attachments: opts.attachments,
    });

    this.metrics.record({
      tool: "ask_web_ai",
      provider: opts.provider,
      status: classifyMetricStatus(result),
      durationMs: result.durationMs ?? 0,
      promptChars: opts.finalPrompt.length,
      responseChars: result.text?.length ?? 0,
      fileBytesOffloaded: opts.fileBytesOffloaded,
    });

    if (result.ok && result.text) {
      try {
        const formatted = extractResponseFormat(result.text, opts.extractFormat);
        const note = opts.fallbackNote ? `, ${opts.fallbackNote}` : "";
        return {
          content: [
            {
              type: "text",
              text: `## Response from ${opts.provider} (${Math.round(
                (result.durationMs ?? 0) / 1000
              )}s${note})\n\n${formatted}`,
            },
          ],
        };
      } catch (err) {
        return jsonError(err instanceof Error ? err.message : String(err));
      }
    }

    if (result.status === "needs_user_action") {
      return jsonError(
        `Action required in Chrome for ${opts.provider}: ${
          result.reason ??
          "Please sign in or complete any verification challenge in the pinned tab, then retry."
        }`
      );
    }

    return jsonError(
      `Failed to get response from ${opts.provider}: ${
        result.reason ?? "Unknown error"
      }` + (result.debug ? `\n\nDebug: ${JSON.stringify(result.debug)}` : "")
    );
  }

  private async handleWebAiJob(
    args: z.infer<typeof WebAiJobSchema>,
    sessionWorkspaceRoot?: string
  ): Promise<ToolCallResponse> {
    // Incoming Flow B handlers (Antigravity side)
    if (args.action === "claim_incoming") {
      const job = this.broker.claimIncomingAntigravityJob(args.job_id);
      if (!job) {
        return jsonText({
          ok: true,
          job: null,
          message: "No pending incoming Antigravity jobs.",
        });
      }
      return jsonText({ ok: true, job });
    }

    if (args.action === "submit_result") {
      if (!args.job_id) {
        return jsonError("Parameter 'job_id' is required for action='submit_result'.");
      }
      const existingJob = this.broker.getJob(args.job_id);
      if (!existingJob) {
        return jsonError(`Unknown job_id: ${args.job_id}`);
      }
      if (existingJob.direction !== "to_antigravity") {
        return jsonError(
          `Role/direction mismatch: Antigravity cannot submit result for job "${args.job_id}" with direction "${existingJob.direction}".`
        );
      }
      const outcome = this.broker.submitResult(args.job_id, {
        status: args.status ?? "completed",
        markdown: args.markdown,
        edits: args.edits,
        reason: args.reason,
      });
      return {
        isError: !outcome.accepted && !outcome.ignored,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { ok: outcome.accepted, job_id: args.job_id, ...outcome },
              null,
              2
            ),
          },
        ],
      };
    }

    // Rollback delegated file edit
    if (args.action === "rollback_edit") {
      if (!args.workspace_root || !args.backup_id) {
        return jsonError(
          "Parameters 'workspace_root' and 'backup_id' are required for action='rollback_edit'."
        );
      }
      const res = await rollbackDelegatedEdits(args.workspace_root, args.backup_id);
      return {
        isError: !res.ok,
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    }

    // Delegated zero-token-pass-through file edit
    if (args.action === "edit_files") {
      const editInstruction = (args.instruction || args.prompt || "").trim();
      const requestedProvider = args.provider ?? "auto";
      if (!editInstruction || !args.target_files?.length || !args.workspace_root) {
        return jsonError(
          "Parameters 'instruction' (or 'prompt'), 'target_files', and 'workspace_root' are required for action='edit_files'."
        );
      }
      try {
        const targetLoaded: Array<{
          relPath: string;
          content: string;
          exists: boolean;
        }> = [];
        for (const fp of args.target_files) {
          const { absPath, relPath } = await resolveSafePath(
            args.workspace_root,
            fp,
            args.allow_create
          );
          try {
            const content = await fs.readFile(absPath, "utf8");
            targetLoaded.push({ relPath, content, exists: true });
          } catch {
            if (!args.allow_create) {
              throw new Error(`Target file not found: "${fp}"`);
            }
            targetLoaded.push({ relPath, content: "", exists: false });
          }
        }

        const contextLoaded: Array<{ relPath: string; content: string }> = [];
        for (const fp of args.context_files) {
          const { absPath, relPath } = await resolveSafePath(
            args.workspace_root,
            fp,
            false
          );
          const content = await fs.readFile(absPath, "utf8");
          contextLoaded.push({ relPath, content });
        }

        const editPrompt = buildFileEditPrompt(
          editInstruction,
          targetLoaded,
          contextLoaded,
          args.allow_create
        );
        const offloadedFileBytes =
          targetLoaded.reduce(
            (sum, f) => sum + Buffer.byteLength(f.content, "utf8"),
            0
          ) +
          contextLoaded.reduce(
            (sum, f) => sum + Buffer.byteLength(f.content, "utf8"),
            0
          );

        const effectiveProvider = this.resolveSingleProvider(
          requestedProvider,
          args.silent
        );
        const bridge = this.bridge;

        let responseText = "";
        let durationMs = 0;
        let usedProvider: "gemini_app" | Provider = effectiveProvider;
        let notebookStatus: unknown;

        if (effectiveProvider === "gemini_app") {
          const startMs = Date.now();
          const dispatched = await this.dispatchGeminiAppJob({
            prompt: editPrompt,
            workspaceRoot: args.workspace_root ?? sessionWorkspaceRoot,
            newChat: args.new_chat ?? false,
            extractFormat: "markdown",
            timeoutMs: args.timeout_seconds * 1000,
            wait: true,
          });
          durationMs = Date.now() - startMs;

          if (dispatched.preconditionFailure) {
            if (
              this.config.geminiApp.fallbackToChromeWeb &&
              args.allow_fallback &&
              Boolean(bridge?.isConnected())
            ) {
              usedProvider = "gemini";
            } else {
              return jsonError({
                ok: false,
                provider: "gemini_app",
                status: dispatched.preconditionFailure.status,
                reason: dispatched.preconditionFailure.reason,
              });
            }
          } else {
            const settled = dispatched.settled!;
            if (settled.status === "completed") {
              responseText =
                settled.result?.edits ?? settled.result?.markdown ?? "";
            } else if (
              this.config.geminiApp.fallbackToChromeWeb &&
              args.allow_fallback &&
              Boolean(bridge?.isConnected())
            ) {
              usedProvider = "gemini";
            } else {
              this.metrics.record({
                tool: "web_ai_job:edit_files",
                provider: "gemini_app",
                status: mapBrokerStatusToMetric(settled.status),
                durationMs,
                promptChars: editPrompt.length,
                fileBytesOffloaded: offloadedFileBytes,
              });
              return jsonError(
                `edit_files failed at gemini_app stage: ${
                  settled.reason ?? settled.status
                }`
              );
            }
          }
        }

        if (usedProvider !== "gemini_app") {
          const askRes = await this.getBridge().ask({
            provider: usedProvider,
            prompt: editPrompt,
            newChat: args.new_chat ?? true,
            projectName: deriveProjectName(
              args.project_name,
              args.workspace_root
            ),
            timeoutMs: args.timeout_seconds * 1000,
          });
          durationMs = askRes.durationMs ?? 0;
          notebookStatus = askRes.notebookStatus;
          this.metrics.record({
            tool: "web_ai_job:edit_files",
            provider: usedProvider,
            status: classifyMetricStatus(askRes),
            durationMs,
            promptChars: editPrompt.length,
            responseChars: askRes.text?.length ?? 0,
            fileBytesOffloaded: offloadedFileBytes,
            internalDraftCharsAbsorbed: askRes.text?.length ?? 0,
          });
          if (!askRes.ok || !askRes.text) {
            return jsonError(
              `edit_files failed at web AI stage (${usedProvider}): ${
                askRes.reason ?? "No response"
              }`
            );
          }
          responseText = askRes.text;
        } else {
          this.metrics.record({
            tool: "web_ai_job:edit_files",
            provider: "gemini_app",
            status: "completed",
            durationMs,
            promptChars: editPrompt.length,
            responseChars: responseText.length,
            fileBytesOffloaded: offloadedFileBytes,
            internalDraftCharsAbsorbed: responseText.length,
          });
        }

        const edits = parseEditBlocks(responseText);
        const applyRes = await applyDelegatedEdits({
          workspaceRoot: args.workspace_root,
          edits,
          dryRun: args.dry_run,
          allowCreate: args.allow_create,
        });

        return {
          isError: !applyRes.ok,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  provider: usedProvider,
                  durationSeconds: Math.round(durationMs / 1000),
                  editsParsed: edits.length,
                  ...(notebookStatus ? { notebook: notebookStatus } : {}),
                  ...applyRes,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return jsonError(
          `web_ai_job(edit_files) error: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    // Async job start
    if (args.action === "start") {
      if (!args.provider || !args.prompt) {
        return jsonError(
          "Parameters 'provider' and 'prompt' are required for action='start'."
        );
      }
      try {
        const dispatch = resolveGeminiDispatchOptions({
          prompt: args.prompt,
          newChat: args.new_chat ?? true,
          geminiMode: args.gemini_mode,
          autoTaskForWorkspace: args.auto_task_for_workspace,
          workspaceRoot: args.workspace_root,
        });
        const { finalPrompt, attachments, fileBytesOffloaded } =
          await preparePromptAndAttachments({
            prompt: dispatch.prompt,
            filePaths: args.file_paths,
            attachMode: args.attach_mode,
            workspaceRoot: args.workspace_root,
            sessionWorkspaceRoot,
          });

        let effectiveProvider = this.resolveSingleProvider(
          args.provider,
          args.silent
        );
        const bridge = this.bridge;

        if (
          effectiveProvider === "gemini_app" &&
          this.config.geminiApp.overflowToChromeWeb &&
          this.broker.listPending("to_gemini_app").length > 0 &&
          Boolean(bridge?.isConnected())
        ) {
          effectiveProvider = "gemini";
        }

        let fallbackNote: string | undefined;
        if (effectiveProvider === "gemini_app") {
          const dispatched = await this.dispatchGeminiAppJob({
            prompt: finalPrompt,
            workspaceRoot: args.workspace_root ?? sessionWorkspaceRoot,
            newChat: args.new_chat ?? false,
            extractFormat: args.extract_format,
            attachments,
            timeoutMs: args.timeout_seconds * 1000,
            wait: false,
          });
          if (dispatched.preconditionFailure) {
            const { status, reason } = dispatched.preconditionFailure;
            if (
              this.config.geminiApp.fallbackToChromeWeb &&
              args.allow_fallback &&
              Boolean(bridge?.isConnected())
            ) {
              effectiveProvider = "gemini";
              fallbackNote = `fallback from gemini_app (${status}: ${reason})`;
            } else {
              return jsonError({
                ok: false,
                provider: "gemini_app",
                status,
                reason,
              });
            }
          } else {
            this.brokerJobMeta.set(dispatched.job.jobId, {
              startedAt: Date.now(),
              promptChars: finalPrompt.length,
              fileBytesOffloaded,
              extractFormat: args.extract_format,
              recorded: false,
            });
            this.pruneBrokerJobMeta();
            return jsonText({
              ok: true,
              job_id: dispatched.job.jobId,
              provider: "gemini_app",
              status: dispatched.job.status,
              triggerMode: this.config.geminiApp.triggerMode,
            });
          }
        }

        const newJobId = `job_${randomUUID().slice(0, 10)}`;
        const startRes = await this.getBridge().startAsk({
          provider: effectiveProvider,
          prompt: finalPrompt,
          newChat: args.new_chat ?? true,
          projectName: deriveProjectName(args.project_name, args.workspace_root),
          geminiMode: dispatch.geminiMode,
          geminiModel: args.gemini_model,
          geminiReasoning: args.gemini_reasoning,
          workspaceRoot: args.workspace_root,
          jobId: newJobId,
          watchTimeoutMs: args.timeout_seconds * 1000,
          attachments,
        });
        if (!startRes.ok) {
          return jsonError({
            ok: false,
            provider: effectiveProvider,
            status: startRes.status ?? "error",
            reason: startRes.reason ?? "Unknown error",
            modelStatus: startRes.modelStatus,
            debug: startRes.debug,
          });
        }
        this.activeChromeJobs.set(newJobId, {
          jobId: newJobId,
          provider: effectiveProvider,
          beforeCount: startRes.beforeCount ?? 0,
          extractFormat: args.extract_format,
          startedAt: Date.now(),
          promptChars: finalPrompt.length,
          fileBytesOffloaded,
          status: "running",
        });
        this.pruneActiveChromeJobs();
        return jsonText({
          ok: true,
          job_id: newJobId,
          provider: effectiveProvider,
          status: "running",
          geminiMode: startRes.geminiMode ?? dispatch.geminiMode,
          watching: Boolean(startRes.watching),
          modelStatus: startRes.modelStatus,
          folderLink: startRes.folderLink,
          ...(fallbackNote ? { fallbackNote } : {}),
        });
      } catch (err) {
        return jsonError(
          `web_ai_job(start) failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    if (!args.job_id) {
      return jsonError(
        `Parameter 'job_id' is required for action='${args.action}'.`
      );
    }

    // Check JobBroker jobs first (Flow A / Flow B)
    const brokerJob = this.broker.getJob(args.job_id);
    if (brokerJob) {
      if (args.action === "cancel") {
        const res = this.broker.cancelJob(args.job_id);
        return jsonText({
          ok: res.ok,
          job_id: args.job_id,
          status: res.status ?? "cancelled",
        });
      }

      if (args.action === "wait") {
        const settled = await this.broker.waitForJob(
          args.job_id,
          args.timeout_seconds * 1000
        );
        return this.formatBrokerJobOutcome(settled, "wait");
      }

      // poll
      if (
        brokerJob.status === "queued" ||
        brokerJob.status === "triggering" ||
        brokerJob.status === "claimed" ||
        brokerJob.status === "queued_manual"
      ) {
        const meta = this.brokerJobMeta.get(args.job_id);
        const elapsedSeconds = meta
          ? Math.round((Date.now() - meta.startedAt) / 1000)
          : 0;
        return jsonText({
          ok: true,
          job_id: args.job_id,
          provider:
            brokerJob.direction === "to_gemini_app"
              ? "gemini_app"
              : "antigravity",
          status: brokerJob.status,
          elapsedSeconds,
        });
      }
      return this.formatBrokerJobOutcome(brokerJob, "poll");
    }

    // Fall back to Chrome Web Bridge async jobs
    const job = this.activeChromeJobs.get(args.job_id);
    if (!job) {
      return jsonError(`Unknown job_id: ${args.job_id}`);
    }

    if (args.action === "cancel") {
      try {
        await this.getBridge().cancelJob(job.provider, args.job_id);
        await this.getBridge().control({ provider: job.provider, command: "stop" });
      } catch {
        // Best-effort stop
      }
      job.status = "cancelled";
      this.pruneActiveChromeJobs();
      return jsonText({ ok: true, job_id: args.job_id, status: "cancelled" });
    }

    if (args.action === "wait") {
      try {
        const ev = await this.getBridge().waitForJobEvent(
          args.job_id,
          args.timeout_seconds * 1000
        );
        const elapsedMs = Date.now() - job.startedAt;
        const elapsedSeconds = Math.round(elapsedMs / 1000);

        if (ev.status === "needs_user_action") {
          job.status = "needs_user_action";
          this.pruneActiveChromeJobs();
          this.metrics.record({
            tool: "web_ai_job:wait",
            provider: job.provider,
            status: "needs_user_action",
            durationMs: elapsedMs,
            promptChars: job.promptChars,
            fileBytesOffloaded: job.fileBytesOffloaded,
          });
          return jsonError({
            ok: false,
            job_id: args.job_id,
            provider: job.provider,
            status: "needs_user_action",
            taskCheckpoint: Boolean(ev.taskCheckpoint),
            geminiMode: ev.geminiMode,
            reason:
              ev.reason ??
              "Human verification or task approval required in Chrome.",
            elapsedSeconds,
          });
        }

        if (ev.status === "completed" && ev.text) {
          job.status = "completed";
          job.lastText = ev.text;
          this.pruneActiveChromeJobs();
          this.metrics.record({
            tool: "web_ai_job:wait",
            provider: job.provider,
            status: "completed",
            durationMs: elapsedMs,
            promptChars: job.promptChars,
            responseChars: ev.text.length,
            fileBytesOffloaded: job.fileBytesOffloaded,
          });
          const formatted = extractResponseFormat(ev.text, job.extractFormat);
          return {
            content: [
              {
                type: "text",
                text: `## Completed Job ${args.job_id} (${job.provider}, ${elapsedSeconds}s, auto-pushed)\n\n${formatted}`,
              },
            ],
          };
        }

        return jsonError({
          ok: false,
          job_id: args.job_id,
          provider: job.provider,
          status: ev.status,
          reason: ev.reason ?? "Job ended without response text.",
          elapsedSeconds,
        });
      } catch (err) {
        return jsonError(
          `web_ai_job(wait) failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    // action === "poll"
    try {
      const poll = await this.getBridge().pollState(job.provider, job.beforeCount);
      const elapsedMs = Date.now() - job.startedAt;
      const elapsedSeconds = Math.round(elapsedMs / 1000);

      if (
        poll.hasChallenge ||
        poll.taskCheckpoint ||
        poll.status === "needs_user_action"
      ) {
        job.status = "needs_user_action";
        this.pruneActiveChromeJobs();
        this.metrics.record({
          tool: "web_ai_job:async",
          provider: job.provider,
          status: "needs_user_action",
          durationMs: elapsedMs,
          promptChars: job.promptChars,
          fileBytesOffloaded: job.fileBytesOffloaded,
        });
        return jsonError({
          ok: false,
          job_id: args.job_id,
          provider: job.provider,
          status: "needs_user_action",
          taskCheckpoint: Boolean(poll.taskCheckpoint),
          geminiMode: poll.geminiMode,
          reason:
            poll.reason ??
            "Human verification or task approval required in Chrome.",
          elapsedSeconds,
        });
      }

      if (poll.done && poll.text) {
        if (job.status !== "completed") {
          job.status = "completed";
          job.lastText = poll.text;
          this.pruneActiveChromeJobs();
          this.metrics.record({
            tool: "web_ai_job:async",
            provider: job.provider,
            status: "completed",
            durationMs: elapsedMs,
            promptChars: job.promptChars,
            responseChars: poll.text.length,
            fileBytesOffloaded: job.fileBytesOffloaded,
          });
        }
        const formatted = extractResponseFormat(poll.text, job.extractFormat);
        return {
          content: [
            {
              type: "text",
              text: `## Completed Job ${args.job_id} (${job.provider}, ${elapsedSeconds}s)\n\n${formatted}`,
            },
          ],
        };
      }

      return jsonText({
        ok: true,
        job_id: args.job_id,
        provider: job.provider,
        status: "running",
        elapsedSeconds,
        meta: poll.meta,
      });
    } catch (err) {
      return jsonError(
        `web_ai_job(poll) failed: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  private pruneBrokerJobMeta(): void {
    if (this.brokerJobMeta.size <= MAX_RETAINED_JOB_ENTRIES) {
      return;
    }
    for (const [id, meta] of this.brokerJobMeta.entries()) {
      if (this.brokerJobMeta.size <= MAX_RETAINED_JOB_ENTRIES) {
        break;
      }
      const liveJob = this.broker.getJob(id);
      if (!liveJob || TERMINAL_BROKER_STATUSES.has(liveJob.status) || meta.recorded) {
        this.brokerJobMeta.delete(id);
      }
    }
  }

  private pruneActiveChromeJobs(): void {
    if (this.activeChromeJobs.size <= MAX_RETAINED_JOB_ENTRIES) {
      return;
    }
    for (const [id, job] of this.activeChromeJobs.entries()) {
      if (this.activeChromeJobs.size <= MAX_RETAINED_JOB_ENTRIES) {
        break;
      }
      if (job.status !== "running") {
        this.activeChromeJobs.delete(id);
      }
    }
  }

  private formatBrokerJobOutcome(
    job: BrokerJobRecord,
    action: "wait" | "poll"
  ): ToolCallResponse {
    const meta = this.brokerJobMeta.get(job.jobId);
    const elapsedMs = meta ? Date.now() - meta.startedAt : 0;
    const elapsedSeconds = Math.round(elapsedMs / 1000);
    const rawText = job.result?.markdown ?? job.result?.edits ?? "";

    if (meta && !meta.recorded && job.status !== "timeout") {
      meta.recorded = true;
      this.metrics.record({
        tool: `web_ai_job:${action}`,
        provider: job.direction === "to_gemini_app" ? "gemini_app" : "antigravity",
        status: mapBrokerStatusToMetric(job.status),
        durationMs: elapsedMs,
        promptChars: meta.promptChars,
        responseChars: rawText.length,
        fileBytesOffloaded: meta.fileBytesOffloaded,
      });
    }
    if (TERMINAL_BROKER_STATUSES.has(job.status)) {
      this.pruneBrokerJobMeta();
    }

    const providerLabel =
      job.direction === "to_gemini_app" ? "gemini_app" : "antigravity";

    if (job.status === "completed") {
      const formatted = meta
        ? extractResponseFormat(rawText, meta.extractFormat)
        : rawText;
      return {
        content: [
          {
            type: "text",
            text: `## Completed Job ${job.jobId} (${providerLabel}, ${elapsedSeconds}s)\n\n${formatted}`,
          },
        ],
      };
    }

    return jsonError({
      ok: false,
      job_id: job.jobId,
      provider: providerLabel,
      status: job.status,
      reason: job.reason ?? `Job ended with status "${job.status}".`,
      elapsedSeconds,
    });
  }

  private async handleHubStatus(
    args: z.infer<typeof HubStatusSchema>
  ): Promise<ToolCallResponse> {
    if (args.action === "reload") {
      return jsonText(await this.reloadConfig());
    }

    if (args.action === "job_status") {
      if (!args.job_id) {
        return jsonError("Parameter 'job_id' is required for action='job_status'.");
      }
      const job = this.broker.getJob(args.job_id);
      if (!job) {
        return jsonError(`Unknown job_id: ${args.job_id}`);
      }
      return jsonText({
        ok: true,
        job: {
          jobId: job.jobId,
          direction: job.direction,
          status: job.status,
          workspaceRoot: job.workspaceRoot,
          projectId: job.projectId,
          conversationId: job.conversationId,
          depth: job.depth,
          createdAt: job.createdAt,
          triggeredAt: job.triggeredAt,
          claimedAt: job.claimedAt,
          completedAt: job.completedAt,
          result: job.result,
          reason: job.reason,
        },
      });
    }

    const session = this.broker.selectAntigravitySession();
    const installed = await this.trigger.isInstalled();
    return jsonText({
      ok: true,
      version: this.version,
      platform: this.platform,
      hubPort: this.boundPort,
      chromeBridge: {
        connected: this.bridge?.isConnected() ?? false,
        port: this.bridge?.getBoundPort() ?? 0,
        ...(this.chromeBridgeError ? { error: this.chromeBridgeError } : {}),
      },
      geminiApp: {
        enabled: this.config.geminiApp.enabled,
        installed,
        triggerMode: this.config.geminiApp.triggerMode,
        pendingJobs: this.broker.listPending("to_gemini_app").length,
      },
      antigravity: {
        hasActiveSession: Boolean(session),
        hasConversationService: Boolean(session?.lsAddress && session?.csrfToken),
        pendingIncomingJobs: this.broker.listPending("to_antigravity").length,
      },
      downstream: this.downstreamPool.getStatuses(),
      configWarnings: this.configWarnings,
      metrics: this.metrics.getSummary(),
    });
  }

  private handleHubClaimJob(
    args: z.infer<typeof HubClaimJobSchema>
  ): ToolCallResponse {
    const job = this.broker.claimGeminiAppJob(args.job_id);
    if (!job) {
      return jsonText({
        ok: true,
        job: null,
        message: "No pending job to claim.",
      });
    }
    return jsonText({ ok: true, job });
  }

  private handleHubSubmitResult(
    args: z.infer<typeof HubSubmitResultSchema>
  ): ToolCallResponse {
    const existingJob = this.broker.getJob(args.job_id);
    if (!existingJob) {
      return jsonError(`Unknown job_id: ${args.job_id}`);
    }
    if (existingJob.direction !== "to_gemini_app") {
      return jsonError(
        `Role/direction mismatch: Gemini.app cannot submit result for job "${args.job_id}" with direction "${existingJob.direction}".`
      );
    }
    const outcome = this.broker.submitResult(args.job_id, {
      status: args.status,
      markdown: args.markdown,
      edits: args.edits,
      reason: args.reason ?? args.notes,
    });
    return {
      isError: !outcome.accepted && !outcome.ignored,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { ok: outcome.accepted, job_id: args.job_id, ...outcome },
            null,
            2
          ),
        },
      ],
    };
  }

  private async handleInvokeAntigravity(
    args: z.infer<typeof InvokeAntigravitySchema>
  ): Promise<ToolCallResponse> {
    const startMs = Date.now();
    const res = await this.invoker.invoke({
      prompt: args.prompt,
      workspaceRoot: args.workspace_root,
      projectId: args.project_id,
      model: args.model,
      wait: args.wait,
      parentJobId: args.parent_job_id,
      title: args.title,
    });
    const durationMs = Date.now() - startMs;

    this.metrics.record({
      tool: "invoke_antigravity",
      provider: "antigravity",
      status: res.ok ? "completed" : "error",
      durationMs,
      promptChars: args.prompt.length,
      responseChars: res.text?.length ?? 0,
    });

    return {
      isError: !res.ok,
      content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
    };
  }
}

function parseOptionalPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return undefined;
  return n;
}

async function runDaemonCli(): Promise<void> {
  const daemon = new HubDaemon({
    baseDir: process.env.HUB_BASE_DIR || undefined,
    port: parseOptionalPort(process.env.HUB_PORT),
    chromeBridgePort: parseOptionalPort(process.env.BRIDGE_PORT),
    allowLocalTest: process.env.ALLOW_LOCAL_TEST === "1",
  });

  const info = await daemon.start();
  console.error(
    `[agy-mcp-hub] Daemon ready (v${HUB_VERSION}) on 127.0.0.1:${info.port}, chromeBridge=127.0.0.1:${info.chromeBridgePort}`
  );

  const shutdown = () => {
    void daemon.stop().finally(() => {
      process.exit(0);
    });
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
  runDaemonCli().catch(async (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[agy-mcp-hub] Fatal daemon error:", err);
    try {
      const paths = resolveHubPaths(process.env.HUB_BASE_DIR || undefined);
      await fs.mkdir(paths.dir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(paths.dir, "daemon-last-error.log"),
        `${new Date().toISOString()} ${msg}\n`,
        { encoding: "utf8", mode: 0o600 }
      );
    } catch {
      // ignore log write failure
    }
    process.exit(1);
  });
}
