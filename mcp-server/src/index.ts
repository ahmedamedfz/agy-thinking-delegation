import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ExtensionBridge, type Provider } from "./bridge.js";
import { MetricsTracker, type MetricStatus } from "./metrics.js";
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

const BRIDGE_PORT = Number(process.env.BRIDGE_PORT ?? "47891");
const ALLOW_LOCAL_TEST = process.env.ALLOW_LOCAL_TEST === "1";

const bridge = new ExtensionBridge(BRIDGE_PORT, ALLOW_LOCAL_TEST);
const metrics = new MetricsTracker();

function classifyMetricStatus(result: {
  ok?: boolean;
  status?: string;
}): MetricStatus {
  if (result.ok) return "completed";
  if (result.status === "needs_user_action") return "needs_user_action";
  if (result.status === "timeout") return "timeout";
  return "error";
}

interface AsyncJob {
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

const activeJobs = new Map<string, AsyncJob>();

function deriveProjectName(projectName?: string, workspaceRoot?: string): string | undefined {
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
  provider?: Provider;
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
}): Promise<{
  finalPrompt: string;
  attachments: AttachmentPayload[];
  fileBytesOffloaded: number;
}> {
  const { prompt, filePaths, attachMode = "inline", workspaceRoot } = options;
  if (!filePaths || filePaths.length === 0) {
    return { finalPrompt: prompt, attachments: [], fileBytesOffloaded: 0 };
  }
  const root = workspaceRoot ?? process.cwd();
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

const server = new McpServer({
  name: "thinking-delegation-bridge",
  version: "0.4.2",
});

// ============================================================================
// TOOL 1: web_ai_status — Bridge Status, Tab Control, and Telemetry Metrics
// ============================================================================
server.tool(
  "web_ai_status",
  "Check Chrome Extension bridge & pinned tab status (default), control a provider tab (focus, ensure, stop, reset, set_mode, health), or inspect/reset delegation telemetry & token-savings metrics.",
  {
    action: z
      .enum(["status", "control", "metrics"])
      .optional()
      .default("status")
      .describe("'status' returns connection, tabs, and metrics summary; 'control' runs a tab control command; 'metrics' returns summary/recent/reset telemetry."),
    provider: z
      .enum(["gemini", "deepseek"])
      .optional()
      .describe("Target web AI provider (required when action='control')."),
    command: z
      .enum(["focus", "ensure", "stop", "reset", "set_mode", "health"])
      .optional()
      .describe("Control command (required when action='control')."),
    mode: z
      .enum(["deepthink", "web_search", "thinking", "deep_research", "fast", "task", "chat"])
      .optional()
      .describe("UI mode name when action='control' and command='set_mode' (supports Gemini 'task' and 'chat' surface modes)."),
    enabled: z
      .boolean()
      .optional()
      .default(true)
      .describe("Enable or disable the UI mode when command='set_mode'."),
    project_name: z
      .string()
      .optional()
      .describe("Optional Gemini Notebook/Project title when command='reset'."),
    metrics_action: z
      .enum(["summary", "recent", "reset"])
      .optional()
      .default("summary")
      .describe("Sub-action when action='metrics': 'summary', 'recent', or 'reset'."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .default(10)
      .describe("Max recent entries when action='metrics' and metrics_action='recent'."),
  },
  async ({
    action,
    provider,
    command,
    mode,
    enabled,
    project_name,
    metrics_action,
    limit,
  }) => {
    if (action === "metrics") {
      if (metrics_action === "reset") {
        metrics.reset();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, message: "Delegation metrics reset." }, null, 2),
            },
          ],
        };
      }
      if (metrics_action === "recent") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, recent: metrics.getRecent(limit) }, null, 2),
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(metrics.getSummary(), null, 2) }],
      };
    }

    if (action === "control") {
      if (!provider || !command) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Parameters 'provider' and 'command' are required when action='control'.",
            },
          ],
        };
      }
      if (command === "set_mode" && !mode) {
        return {
          isError: true,
          content: [
            { type: "text", text: "Parameter 'mode' is required when command='set_mode'." },
          ],
        };
      }
      try {
        const res = await bridge.control({
          provider,
          command,
          mode,
          enabled,
          projectName: project_name?.trim() || undefined,
        });
        return {
          isError: res.ok === false,
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `web_ai_status(control:${provider}:${command}) failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    }

    // Default: action === "status"
    const status = await bridge.getStatus();
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ...status,
              metrics: metrics.getSummary(),
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ============================================================================
// TOOL 2: web_ai_chats — Conversations, Gemini Notebooks & Last-Response Recovery
// ============================================================================
server.tool(
  "web_ai_chats",
  "Manage conversations inside a pinned web AI tab: start a 'new_chat' (on Gemini, opens or creates a Notebook matching project_name/workspace_root), 'list' sidebar chats, 'switch' threads, read 'history', or recover 'last_response' from DOM.",
  {
    provider: z
      .enum(["gemini", "deepseek"])
      .describe("Target web AI provider."),
    action: z
      .enum(["new_chat", "list", "switch", "history", "last_response"])
      .describe("Chat action: 'new_chat', 'list', 'switch', 'history', or 'last_response' (DOM timeout recovery / lightweight meta)."),
    chat_id: z
      .string()
      .optional()
      .describe("Chat ID or full URL (required when action='switch')."),
    last_n: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .default(6)
      .describe("Number of recent turns to fetch when action='history'."),
    project_name: z
      .string()
      .optional()
      .describe("Project/Notebook name used when action='new_chat' on Gemini (opens or creates a Notebook with this title)."),
    workspace_root: z
      .string()
      .optional()
      .describe("Optional workspace root path; if project_name is omitted during action='new_chat', its folder name is used as the Gemini Notebook title."),
    extract_format: z
      .enum(["markdown", "code", "json", "meta"])
      .optional()
      .default("markdown")
      .describe("Format for action='last_response': 'markdown', 'code', 'json', or lightweight 'meta'."),
  },
  async ({
    provider,
    action,
    chat_id,
    last_n,
    project_name,
    workspace_root,
    extract_format,
  }) => {
    if (action === "last_response") {
      try {
        const res = await bridge.getLastResponse(provider);
        if (!res.ok) {
          return {
            isError: true,
            content: [
              { type: "text", text: res.reason ?? `Failed to read last response from ${provider}.` },
            ],
          };
        }
        if (extract_format === "meta") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ provider, ...res.meta }, null, 2),
              },
            ],
          };
        }
        const formatted = extractResponseFormat(res.text || "", extract_format);
        return {
          content: [
            {
              type: "text",
              text: `## Last Response from ${provider} (generating=${res.meta.isGenerating}, chars=${res.meta.charCount})\n\n${formatted}`,
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `web_ai_chats(${provider}, last_response) failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    }

    if (action === "switch" && !chat_id) {
      return {
        isError: true,
        content: [
          { type: "text", text: "Parameter 'chat_id' is required when action='switch'." },
        ],
      };
    }

    try {
      const res = await bridge.chats({
        provider,
        action,
        chatId: chat_id,
        lastN: last_n,
        projectName: deriveProjectName(project_name, workspace_root),
      });
      return {
        isError: res.ok === false,
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `web_ai_chats(${provider}, ${action}) failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  }
);

// ============================================================================
// TOOL 3: ask_web_ai — Single, Parallel, and Cross-Critique Delegation
// ============================================================================
server.tool(
  "ask_web_ai",
  "Delegate a prompt to pinned web AI tabs in 'single' (default), 'parallel' (multiple providers at once), or 'cross_critique' (drafter → critic) mode. Supports zero-token-pass-through local file injection, Gemini Notebook grouping via project_name/workspace_root, and structured output extraction.",
  {
    mode: z
      .enum(["single", "parallel", "cross_critique"])
      .optional()
      .default("single")
      .describe("'single' queries one provider; 'parallel' queries multiple providers concurrently; 'cross_critique' runs drafter → critic inside the MCP server."),
    provider: z
      .enum(["gemini", "deepseek"])
      .optional()
      .default("gemini")
      .describe("Target provider when mode='single'."),
    providers: z
      .array(z.enum(["gemini", "deepseek"]))
      .min(1)
      .optional()
      .default(["gemini", "deepseek"])
      .describe("List of providers when mode='parallel'."),
    drafter: z
      .enum(["gemini", "deepseek"])
      .optional()
      .default("deepseek")
      .describe("Initial drafter provider when mode='cross_critique'."),
    critic: z
      .enum(["gemini", "deepseek"])
      .optional()
      .default("gemini")
      .describe("Critic provider when mode='cross_critique'."),
    critic_instruction: z
      .string()
      .optional()
      .default(
        "Review the draft critically for bugs, missing edge cases, or better tradeoffs. Return a concise, improved final answer."
      )
      .describe("Review instruction for the critic when mode='cross_critique'."),
    include_draft: z
      .boolean()
      .optional()
      .default(false)
      .describe("Include intermediate draft in output when mode='cross_critique' (default false to save tokens)."),
    prompt: z
      .string()
      .min(1)
      .describe("The complete, self-contained question or instruction to send."),
    new_chat: z
      .boolean()
      .optional()
      .default(true)
      .describe("Start a fresh chat/task inside the reused pinned tab (default true; pass false to continue an ongoing PM/consultant/researcher thread)."),
    gemini_mode: z
      .enum(["preserve", "task", "chat"])
      .optional()
      .default("preserve")
      .describe("Gemini surface mode: 'preserve' (keep current tab mode, default), 'task' (Gemini Task mode for PM/consultant/researcher workflows), or 'chat' (standard Chat mode)."),
    gemini_model: z
      .string()
      .optional()
      .default("neon")
      .describe("Preferred Gemini model name (default 'neon'). Best-effort selection with honest modelStatus reporting."),
    gemini_reasoning: z
      .string()
      .optional()
      .default("highest")
      .describe("Preferred Gemini reasoning/thinking tier (default 'highest')."),
    auto_task_for_workspace: z
      .boolean()
      .optional()
      .default(true)
      .describe("When workspace_root is provided and gemini_mode='preserve', automatically use Gemini Task mode and prepend the exact local directory path."),
    project_name: z
      .string()
      .optional()
      .describe("Optional project name. On Gemini with new_chat=true, opens or creates a Gemini Notebook with this title to group project chats."),
    file_paths: z
      .array(z.string())
      .optional()
      .describe("Optional local file paths (relative to workspace_root) passed directly from disk without consuming orchestrator tokens."),
    attach_mode: z
      .enum(["inline", "upload"])
      .optional()
      .default("inline")
      .describe("How to pass file_paths: 'inline' appends Markdown code blocks; 'upload' attaches via browser file input."),
    workspace_root: z
      .string()
      .optional()
      .describe("Workspace root directory used to sandbox file_paths (and auto-derive Gemini Notebook name if project_name is omitted)."),
    extract_format: z
      .enum(["markdown", "code", "json"])
      .optional()
      .default("markdown")
      .describe("Post-process response to 'markdown', fenced 'code' blocks, or validated 'json'."),
    timeout_seconds: z
      .number()
      .int()
      .min(15)
      .max(300)
      .optional()
      .default(120)
      .describe("Maximum seconds to wait per provider stage."),
  },
  async ({
    mode,
    provider,
    providers,
    drafter,
    critic,
    critic_instruction,
    include_draft,
    prompt,
    new_chat,
    gemini_mode,
    gemini_model,
    gemini_reasoning,
    auto_task_for_workspace,
    project_name,
    file_paths,
    attach_mode,
    workspace_root,
    extract_format,
    timeout_seconds,
  }) => {
    const dispatch = resolveGeminiDispatchOptions({
      prompt,
      provider,
      newChat: new_chat,
      geminiMode: gemini_mode,
      autoTaskForWorkspace: auto_task_for_workspace,
      workspaceRoot: workspace_root,
    });
    let finalPrompt: string;
    let attachments: AttachmentPayload[];
    let fileBytesOffloaded = 0;
    try {
      const prepared = await preparePromptAndAttachments({
        prompt: dispatch.prompt,
        filePaths: file_paths,
        attachMode: attach_mode,
        workspaceRoot: workspace_root,
      });
      finalPrompt = prepared.finalPrompt;
      attachments = prepared.attachments;
      fileBytesOffloaded = prepared.fileBytesOffloaded;
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `File preparation failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }

    const resolvedProject = deriveProjectName(project_name, workspace_root);

    // Mode 1: Parallel
    if (mode === "parallel") {
      const uniqueProviders = Array.from(new Set(providers)) as Provider[];
      const results = await Promise.all(
        uniqueProviders.map((p) =>
          bridge.ask({
            provider: p,
            prompt: finalPrompt,
            newChat: new_chat,
            projectName: resolvedProject,
            geminiMode: dispatch.geminiMode,
            geminiModel: gemini_model,
            geminiReasoning: gemini_reasoning,
            workspaceRoot: workspace_root,
            timeoutMs: timeout_seconds * 1000,
            attachments,
          })
        )
      );

      for (const res of results) {
        metrics.record({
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
            const formatted = extractResponseFormat(res.text, extract_format);
            return `## ${res.provider.toUpperCase()} (${secs}s)\n\n${formatted}`;
          } catch (err) {
            return `## ${res.provider.toUpperCase()} — Format Extraction Error\n\n${err instanceof Error ? err.message : String(err)}`;
          }
        }
        if (res.status === "needs_user_action") {
          return `## ${res.provider.toUpperCase()} — Action Required\n\n${res.reason ?? "Sign in or complete verification in Chrome, then retry."}`;
        }
        return `## ${res.provider.toUpperCase()} — Error\n\n${res.reason ?? "Unknown error"}`;
      });

      const anyOk = results.some((r) => r.ok);
      return {
        isError: !anyOk,
        content: [{ type: "text", text: sections.join("\n\n---\n\n") }],
      };
    }

    // Mode 2: Cross-Critique
    if (mode === "cross_critique") {
      const draftRes = await bridge.ask({
        provider: drafter,
        prompt: finalPrompt,
        newChat: true,
        projectName: resolvedProject,
        geminiMode: dispatch.geminiMode,
        geminiModel: gemini_model,
        geminiReasoning: gemini_reasoning,
        workspaceRoot: workspace_root,
        timeoutMs: timeout_seconds * 1000,
        attachments,
      });

      metrics.record({
        tool: "ask_web_ai:cross_critique:draft",
        provider: drafter,
        status: classifyMetricStatus(draftRes),
        durationMs: draftRes.durationMs ?? 0,
        promptChars: finalPrompt.length,
        responseChars: draftRes.text?.length ?? 0,
        fileBytesOffloaded,
        internalDraftCharsAbsorbed: !include_draft && draftRes.text ? draftRes.text.length : 0,
      });

      if (!draftRes.ok || !draftRes.text) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Drafter (${drafter}) failed: ${draftRes.reason ?? "No response"}`,
            },
          ],
        };
      }

      const reviewPrompt = [
        "## Original Request",
        prompt,
        "",
        `## Draft Response (from ${drafter})`,
        draftRes.text,
        "",
        "## Your Task (Critic)",
        critic_instruction,
      ].join("\n");

      const criticRes = await bridge.ask({
        provider: critic,
        prompt: reviewPrompt,
        newChat: true,
        projectName: resolvedProject,
        geminiMode: dispatch.geminiMode,
        geminiModel: gemini_model,
        geminiReasoning: gemini_reasoning,
        workspaceRoot: workspace_root,
        timeoutMs: timeout_seconds * 1000,
      });

      metrics.record({
        tool: "ask_web_ai:cross_critique:critic",
        provider: critic,
        status: classifyMetricStatus(criticRes),
        durationMs: criticRes.durationMs ?? 0,
        promptChars: reviewPrompt.length,
        responseChars: criticRes.text?.length ?? 0,
      });

      if (!criticRes.ok || !criticRes.text) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Critic (${critic}) failed: ${criticRes.reason ?? "No response"}\n\nFallback Draft from ${drafter}:\n\n${draftRes.text}`,
            },
          ],
        };
      }

      const draftSecs = Math.round((draftRes.durationMs ?? 0) / 1000);
      const criticSecs = Math.round((criticRes.durationMs ?? 0) / 1000);
      const formattedCritic = extractResponseFormat(criticRes.text, extract_format);
      const body = include_draft
        ? `## Cross-Critique Result (${drafter} ${draftSecs}s → ${critic} ${criticSecs}s)\n\n### Final Reviewed Output (${critic})\n\n${formattedCritic}\n\n---\n\n### Original Draft (${drafter})\n\n${draftRes.text}`
        : `## Cross-Critique Final Output (${drafter} ${draftSecs}s → ${critic} ${criticSecs}s)\n\n${formattedCritic}`;

      return {
        content: [{ type: "text", text: body }],
      };
    }

    // Mode 3 (Default): Single
    const result = await bridge.ask({
      provider,
      prompt: finalPrompt,
      newChat: new_chat,
      projectName: resolvedProject,
      geminiMode: dispatch.geminiMode,
      geminiModel: gemini_model,
      geminiReasoning: gemini_reasoning,
      workspaceRoot: workspace_root,
      timeoutMs: timeout_seconds * 1000,
      attachments,
    });

    metrics.record({
      tool: "ask_web_ai",
      provider,
      status: classifyMetricStatus(result),
      durationMs: result.durationMs ?? 0,
      promptChars: finalPrompt.length,
      responseChars: result.text?.length ?? 0,
      fileBytesOffloaded,
    });

    if (result.ok && result.text) {
      try {
        const formatted = extractResponseFormat(result.text, extract_format);
        return {
          content: [
            {
              type: "text",
              text: `## Response from ${provider} (${Math.round((result.durationMs ?? 0) / 1000)}s)\n\n${formatted}`,
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
        };
      }
    }

    if (result.status === "needs_user_action") {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Action required in Chrome for ${provider}: ${result.reason ?? "Please sign in or complete any verification challenge in the pinned tab, then retry."}`,
          },
        ],
      };
    }

    return {
      isError: true,
      content: [
        {
          type: "text",
          text:
            `Failed to get response from ${provider}: ${result.reason ?? "Unknown error"}` +
            (result.debug ? `\n\nDebug: ${JSON.stringify(result.debug)}` : ""),
        },
      ],
    };
  }
);

// ============================================================================
// TOOL 4: web_ai_job — Async Jobs (start/poll/cancel) & Delegated File Editing
// ============================================================================
server.tool(
  "web_ai_job",
  "Run long-duration async web AI jobs ('start', 'wait' for event-driven push with no polling/timers, 'poll', 'cancel') OR perform zero-token-pass-through delegated file editing ('edit_files' with atomic SEARCH/REPLACE + .agy-backups/ backup, and 'rollback_edit').",
  {
    action: z
      .enum(["start", "wait", "poll", "cancel", "edit_files", "rollback_edit"])
      .describe("Action: 'start'/'wait'/'poll'/'cancel' for async jobs ('wait' blocks on extension push event with zero timers/polling), 'edit_files' for delegated file editing, or 'rollback_edit' to restore a backup."),
    provider: z
      .enum(["gemini", "deepseek"])
      .optional()
      .describe("Target provider (required for 'start' and 'edit_files')."),
    prompt: z
      .string()
      .optional()
      .describe("Prompt for action='start' (or edit instruction fallback for 'edit_files')."),
    instruction: z
      .string()
      .optional()
      .describe("Modification instruction for action='edit_files'."),
    target_files: z
      .array(z.string())
      .optional()
      .describe("Relative paths inside workspace_root to modify/create (required for action='edit_files')."),
    context_files: z
      .array(z.string())
      .optional()
      .default([])
      .describe("Optional read-only context files inside workspace_root for action='edit_files'."),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe("Validate edits and return diff preview without writing to disk (for action='edit_files')."),
    allow_create: z
      .boolean()
      .optional()
      .default(false)
      .describe("Allow creating new files via CREATE_FILE blocks (for action='edit_files')."),
    backup_id: z
      .string()
      .optional()
      .describe("Backup ID returned by action='edit_files' (required for action='rollback_edit')."),
    new_chat: z
      .boolean()
      .optional()
      .default(true)
      .describe("Start a fresh chat/task for 'start' or 'edit_files' (default true; pass false to continue an ongoing Gemini Task/PM thread)."),
    gemini_mode: z
      .enum(["preserve", "task", "chat"])
      .optional()
      .default("preserve")
      .describe("Gemini surface mode for 'start': 'preserve' (default), 'task' (Gemini Task mode), or 'chat'."),
    gemini_model: z
      .string()
      .optional()
      .default("neon")
      .describe("Preferred Gemini model name (default 'neon')."),
    gemini_reasoning: z
      .string()
      .optional()
      .default("highest")
      .describe("Preferred Gemini reasoning/thinking tier (default 'highest')."),
    auto_task_for_workspace: z
      .boolean()
      .optional()
      .default(true)
      .describe("When workspace_root is set and gemini_mode='preserve', automatically use Gemini Task mode with workspace directory context."),
    project_name: z
      .string()
      .optional()
      .describe("Optional project name for grouping Gemini new chats inside a matching Notebook."),
    file_paths: z
      .array(z.string())
      .optional()
      .describe("Optional local file paths to include when action='start'."),
    attach_mode: z
      .enum(["inline", "upload"])
      .optional()
      .default("inline")
      .describe("Attachment mode when file_paths is provided for action='start'."),
    workspace_root: z
      .string()
      .optional()
      .describe("Workspace root directory (required for 'edit_files' and 'rollback_edit'; optional for 'start')."),
    extract_format: z
      .enum(["markdown", "code", "json"])
      .optional()
      .default("markdown")
      .describe("Extraction format applied when async job completes."),
    job_id: z
      .string()
      .optional()
      .describe("Job ID returned by action='start' (required for 'poll' and 'cancel')."),
    timeout_seconds: z
      .number()
      .int()
      .min(15)
      .max(300)
      .optional()
      .default(180)
      .describe("Timeout waiting for web AI edit blocks (for action='edit_files')."),
  },
  async ({
    action,
    provider,
    prompt,
    instruction,
    target_files,
    context_files,
    dry_run,
    allow_create,
    backup_id,
    new_chat,
    gemini_mode,
    gemini_model,
    gemini_reasoning,
    auto_task_for_workspace,
    project_name,
    file_paths,
    attach_mode,
    workspace_root,
    extract_format,
    job_id,
    timeout_seconds,
  }) => {
    // 1. Rollback delegated file edit
    if (action === "rollback_edit") {
      if (!workspace_root || !backup_id) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Parameters 'workspace_root' and 'backup_id' are required for action='rollback_edit'.",
            },
          ],
        };
      }
      const res = await rollbackDelegatedEdits(workspace_root, backup_id);
      return {
        isError: !res.ok,
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    }

    // 2. Delegated zero-token-pass-through file edit
    if (action === "edit_files") {
      const editInstruction = (instruction || prompt || "").trim();
      if (!provider || !editInstruction || !target_files?.length || !workspace_root) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Parameters 'provider', 'instruction' (or 'prompt'), 'target_files', and 'workspace_root' are required for action='edit_files'.",
            },
          ],
        };
      }
      try {
        const targetLoaded: Array<{ relPath: string; content: string; exists: boolean }> = [];
        for (const fp of target_files) {
          const { absPath, relPath } = await resolveSafePath(
            workspace_root,
            fp,
            allow_create
          );
          try {
            const content = await fs.readFile(absPath, "utf8");
            targetLoaded.push({ relPath, content, exists: true });
          } catch {
            if (!allow_create) {
              throw new Error(`Target file not found: "${fp}"`);
            }
            targetLoaded.push({ relPath, content: "", exists: false });
          }
        }

        const contextLoaded: Array<{ relPath: string; content: string }> = [];
        for (const fp of context_files) {
          const { absPath, relPath } = await resolveSafePath(workspace_root, fp, false);
          const content = await fs.readFile(absPath, "utf8");
          contextLoaded.push({ relPath, content });
        }

        const editPrompt = buildFileEditPrompt(
          editInstruction,
          targetLoaded,
          contextLoaded,
          allow_create
        );

        const askRes = await bridge.ask({
          provider,
          prompt: editPrompt,
          newChat: new_chat,
          projectName: deriveProjectName(project_name, workspace_root),
          timeoutMs: timeout_seconds * 1000,
        });

        const offloadedFileBytes =
          targetLoaded.reduce((sum, f) => sum + Buffer.byteLength(f.content, "utf8"), 0) +
          contextLoaded.reduce((sum, f) => sum + Buffer.byteLength(f.content, "utf8"), 0);

        metrics.record({
          tool: "web_ai_job:edit_files",
          provider,
          status: classifyMetricStatus(askRes),
          durationMs: askRes.durationMs ?? 0,
          promptChars: editPrompt.length,
          responseChars: askRes.text?.length ?? 0,
          fileBytesOffloaded: offloadedFileBytes,
          internalDraftCharsAbsorbed: askRes.text?.length ?? 0,
        });

        if (!askRes.ok || !askRes.text) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `edit_files failed at web AI stage (${provider}): ${askRes.reason ?? "No response"}`,
              },
            ],
          };
        }

        const edits = parseEditBlocks(askRes.text);
        const applyRes = await applyDelegatedEdits({
          workspaceRoot: workspace_root,
          edits,
          dryRun: dry_run,
          allowCreate: allow_create,
        });

        return {
          isError: !applyRes.ok,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  provider,
                  durationSeconds: Math.round((askRes.durationMs ?? 0) / 1000),
                  editsParsed: edits.length,
                  ...(askRes.notebookStatus ? { notebook: askRes.notebookStatus } : {}),
                  ...applyRes,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `web_ai_job(edit_files) error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    }

    // 3. Async job start
    if (action === "start") {
      if (!provider || !prompt) {
        return {
          isError: true,
          content: [
            { type: "text", text: "Parameters 'provider' and 'prompt' are required for action='start'." },
          ],
        };
      }
      try {
        const dispatch = resolveGeminiDispatchOptions({
          prompt,
          provider,
          newChat: new_chat,
          geminiMode: gemini_mode,
          autoTaskForWorkspace: auto_task_for_workspace,
          workspaceRoot: workspace_root,
        });
        const newJobId = `job_${randomUUID().slice(0, 10)}`;
        const { finalPrompt, attachments, fileBytesOffloaded } = await preparePromptAndAttachments({
          prompt: dispatch.prompt,
          filePaths: file_paths,
          attachMode: attach_mode,
          workspaceRoot: workspace_root,
        });
        const startRes = await bridge.startAsk({
          provider,
          prompt: finalPrompt,
          newChat: new_chat,
          projectName: deriveProjectName(project_name, workspace_root),
          geminiMode: dispatch.geminiMode,
          geminiModel: gemini_model,
          geminiReasoning: gemini_reasoning,
          workspaceRoot: workspace_root,
          jobId: newJobId,
          watchTimeoutMs: timeout_seconds * 1000,
          attachments,
        });
        if (!startRes.ok) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    ok: false,
                    provider,
                    status: startRes.status ?? "error",
                    reason: startRes.reason ?? "Unknown error",
                    modelStatus: startRes.modelStatus,
                    debug: startRes.debug,
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }
        activeJobs.set(newJobId, {
          jobId: newJobId,
          provider,
          beforeCount: startRes.beforeCount ?? 0,
          extractFormat: extract_format,
          startedAt: Date.now(),
          promptChars: finalPrompt.length,
          fileBytesOffloaded,
          status: "running",
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: true,
                  job_id: newJobId,
                  provider,
                  status: "running",
                  geminiMode: startRes.geminiMode ?? dispatch.geminiMode,
                  watching: Boolean(startRes.watching),
                  modelStatus: startRes.modelStatus,
                  folderLink: startRes.folderLink,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `web_ai_job(start) failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    }

    if (!job_id) {
      return {
        isError: true,
        content: [
          { type: "text", text: `Parameter 'job_id' is required for action='${action}'.` },
        ],
      };
    }

    const job = activeJobs.get(job_id);
    if (!job) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown job_id: ${job_id}` }],
      };
    }

    if (action === "cancel") {
      try {
        await bridge.cancelJob(job.provider, job_id);
        await bridge.control({ provider: job.provider, command: "stop" });
      } catch {
        // Best-effort stop
      }
      job.status = "cancelled";
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: true, job_id, status: "cancelled" }, null, 2),
          },
        ],
      };
    }

    if (action === "wait") {
      try {
        const ev = await bridge.waitForJobEvent(job_id, timeout_seconds * 1000);
        const elapsedMs = Date.now() - job.startedAt;
        const elapsedSeconds = Math.round(elapsedMs / 1000);

        if (ev.status === "needs_user_action") {
          job.status = "needs_user_action";
          metrics.record({
            tool: "web_ai_job:wait",
            provider: job.provider,
            status: "needs_user_action",
            durationMs: elapsedMs,
            promptChars: job.promptChars,
            fileBytesOffloaded: job.fileBytesOffloaded,
          });
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    ok: false,
                    job_id,
                    provider: job.provider,
                    status: "needs_user_action",
                    taskCheckpoint: Boolean(ev.taskCheckpoint),
                    geminiMode: ev.geminiMode,
                    reason: ev.reason ?? "Human verification or task approval required in Chrome.",
                    elapsedSeconds,
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        if (ev.status === "completed" && ev.text) {
          job.status = "completed";
          job.lastText = ev.text;
          metrics.record({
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
                text: `## Completed Job ${job_id} (${job.provider}, ${elapsedSeconds}s, auto-pushed)\n\n${formatted}`,
              },
            ],
          };
        }

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: false,
                  job_id,
                  provider: job.provider,
                  status: ev.status,
                  reason: ev.reason ?? "Job ended without response text.",
                  elapsedSeconds,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `web_ai_job(wait) failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    }

    // action === "poll"
    try {
      const poll = await bridge.pollState(job.provider, job.beforeCount);
      const elapsedMs = Date.now() - job.startedAt;
      const elapsedSeconds = Math.round(elapsedMs / 1000);

      if (poll.hasChallenge || poll.taskCheckpoint || poll.status === "needs_user_action") {
        job.status = "needs_user_action";
        metrics.record({
          tool: "web_ai_job:async",
          provider: job.provider,
          status: "needs_user_action",
          durationMs: elapsedMs,
          promptChars: job.promptChars,
          fileBytesOffloaded: job.fileBytesOffloaded,
        });
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: false,
                  job_id,
                  provider: job.provider,
                  status: "needs_user_action",
                  taskCheckpoint: Boolean(poll.taskCheckpoint),
                  geminiMode: poll.geminiMode,
                  reason: poll.reason ?? "Human verification or task approval required in Chrome.",
                  elapsedSeconds,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      if (poll.done && poll.text) {
        if (job.status !== "completed") {
          job.status = "completed";
          job.lastText = poll.text;
          metrics.record({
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
              text: `## Completed Job ${job_id} (${job.provider}, ${elapsedSeconds}s)\n\n${formatted}`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                job_id,
                provider: job.provider,
                status: "running",
                elapsedSeconds,
                meta: poll.meta,
              },
              null,
              2
            ),
          },
        ],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `web_ai_job(poll) failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  }
);

async function main() {
  try {
    await bridge.start();
  } catch (err) {
    console.error(
      `[thinking-delegation-bridge] Failed to start WebSocket bridge on port ${BRIDGE_PORT}:`,
      err instanceof Error ? err.message : String(err)
    );
    process.exit(1);
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[thinking-delegation-bridge] MCP stdio server ready (v0.4.2, 4 unified tools)`);
}

process.on("SIGINT", () => {
  bridge.close();
  process.exit(0);
});

process.on("SIGTERM", () => {
  bridge.close();
  process.exit(0);
});

main().catch((err) => {
  console.error(`[thinking-delegation-bridge] Fatal error:`, err);
  process.exit(1);
});
