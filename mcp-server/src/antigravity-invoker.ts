import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import type { HubConfig } from "./hub-config.js";
import type { BrokerJobRecord, JobBroker } from "./job-broker.js";

export interface InvokeAntigravityInput {
  prompt: string;
  workspaceRoot?: string;
  projectId?: string;
  model?: string;
  wait?: boolean;
  parentJobId?: string;
  title?: string;
}

export type InvokeAntigravityStatus =
  | "completed"
  | "running"
  | "queued_manual"
  | "antigravity_offline"
  | "recursion_blocked"
  | "error";

export interface InvokeAntigravityResult {
  ok: boolean;
  status: InvokeAntigravityStatus;
  jobId?: string;
  conversationId?: string;
  text?: string;
  transcriptPath?: string;
  reason?: string;
}

export interface AntigravityInvokerDeps {
  fetchFn?: typeof fetch;
  launchApp?: () => Promise<void>;
  pollIntervalMs?: number;
  gracePeriodMs?: number;
  appDataDir?: string;
  resultTimeoutMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_GRACE_PERIOD_MS = 1_500;
const DEFAULT_RESULT_TIMEOUT_MS = 600_000;
const MAX_ERROR_BODY_LENGTH = 500;

interface ConversationStateSnapshot {
  runState?: string;
  summary?: string;
}

function redactSecret(text: string, secret?: string): string {
  if (!secret) {
    return text;
  }
  let sanitized = text.split(secret).join("[REDACTED]");
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) {
    sanitized = sanitized.split(encoded).join("[REDACTED]");
  }
  const jsonEscaped = JSON.stringify(secret).slice(1, -1);
  if (jsonEscaped !== secret) {
    sanitized = sanitized.split(jsonEscaped).join("[REDACTED]");
  }
  return sanitized;
}

function formatError(err: unknown, secret?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecret(raw, secret);
}

function truncateAfterRedact(text: string, secret?: string): string {
  const sanitized = redactSecret(text.trim(), secret);
  if (sanitized.length <= MAX_ERROR_BODY_LENGTH) {
    return sanitized;
  }
  return `${sanitized.slice(0, MAX_ERROR_BODY_LENGTH)}...`;
}

function normalizeLsBaseUrl(lsAddress: string): string {
  const trimmed = lsAddress.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `http://${trimmed}`;
}

function buildPromptWithFooter(prompt: string, jobId: string): string {
  return `${prompt}\n\n---\nWhen finished, call web_ai_job(action="submit_result", job_id="${jobId}", status="completed", markdown="<your concise final result>").`;
}

function extractConversationId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }
  const obj = payload as Record<string, unknown>;
  const nested = obj.conversation;
  if (nested && typeof nested === "object") {
    const id = (nested as Record<string, unknown>).id;
    if (typeof id === "string" && id.length > 0) {
      return id;
    }
  }
  if (typeof obj.id === "string" && obj.id.length > 0) {
    return obj.id;
  }
  return undefined;
}

/**
 * Parses `GetConversation` defensively.
 * Phase 0 Spike 3 verified live responses return `{ id, state: { summary, runState } }`
 * at the top level rather than wrapped in `{ conversation: { state } }`.
 */
function extractConversationState(payload: unknown): ConversationStateSnapshot {
  if (!payload || typeof payload !== "object") {
    return {};
  }
  const obj = payload as Record<string, unknown>;
  const nested = obj.conversation;
  const rawState =
    obj.state ??
    (nested && typeof nested === "object"
      ? (nested as Record<string, unknown>).state
      : undefined);

  if (!rawState || typeof rawState !== "object") {
    return {};
  }
  const stateObj = rawState as Record<string, unknown>;
  return {
    runState:
      typeof stateObj.runState === "string" ? stateObj.runState : undefined,
    summary: typeof stateObj.summary === "string" ? stateObj.summary : undefined,
  };
}

async function defaultLaunchApp(): Promise<void> {
  if (process.platform !== "darwin") {
    throw new Error(
      `Antigravity auto-launch is only supported on macOS (darwin), got "${process.platform}".`
    );
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn("open", ["-a", "Antigravity"], {
      stdio: "ignore",
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`open -a Antigravity exited with code ${code ?? 1}`));
      }
    });
  });
}

function buildConversationServiceHeaders(csrfToken: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
    "x-antigravity-csrf-token": csrfToken,
  };
}

/**
 * Dispatches Flow B (`Gemini.app -> Antigravity.app`) jobs via Antigravity's
 * local Connect `product.v1.ConversationService` API with offline auto-launch,
 * `queued_manual` fallback, CSRF redaction, and a `RUN_STATE_IDLE` safety net.
 */
export class AntigravityInvoker {
  private readonly broker: JobBroker;
  private readonly config: HubConfig["antigravity"];
  private readonly fetchFn: typeof fetch;
  private readonly launchApp: () => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly gracePeriodMs: number;
  private readonly appDataDir: string;
  private readonly resultTimeoutMs: number;

  constructor(
    broker: JobBroker,
    config: HubConfig["antigravity"],
    deps: AntigravityInvokerDeps = {}
  ) {
    this.broker = broker;
    this.config = config;
    this.fetchFn = deps.fetchFn ?? globalThis.fetch;
    this.launchApp = deps.launchApp ?? defaultLaunchApp;
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.gracePeriodMs = deps.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
    this.appDataDir =
      deps.appDataDir ?? path.join(os.homedir(), ".gemini", "antigravity");
    this.resultTimeoutMs = deps.resultTimeoutMs ?? DEFAULT_RESULT_TIMEOUT_MS;
  }

  async invoke(input: InvokeAntigravityInput): Promise<InvokeAntigravityResult> {
    const depthCheck = this.broker.checkRecursionDepth(
      input.parentJobId,
      this.config.maxDepth
    );
    if (!depthCheck.allowed) {
      return {
        ok: false,
        status: "recursion_blocked",
        reason:
          depthCheck.reason ??
          `Recursion depth limit reached (maxDepth ${this.config.maxDepth}).`,
      };
    }

    let session = this.broker.selectAntigravitySession(
      input.workspaceRoot,
      input.projectId
    );
    if (!session) {
      if (!this.config.autoLaunch) {
        return {
          ok: false,
          status: "antigravity_offline",
          reason:
            "No Antigravity session connected and autoLaunch is disabled.",
        };
      }

      try {
        await this.launchApp();
      } catch (err) {
        return {
          ok: false,
          status: "antigravity_offline",
          reason: `Failed to launch Antigravity.app: ${formatError(err)}`,
        };
      }

      session = await this.broker.waitForAntigravitySession(
        this.config.launchTimeoutMs,
        input.workspaceRoot,
        input.projectId
      );
      if (!session) {
        return {
          ok: false,
          status: "antigravity_offline",
          reason: `Timed out after ${this.config.launchTimeoutMs}ms waiting for an Antigravity session to connect.`,
        };
      }
    }

    const lsAddress = session.lsAddress?.trim();
    const csrfToken = session.csrfToken?.trim();
    const workspaceRoot = input.workspaceRoot ?? session.workspaceRoot;
    const projectId = input.projectId ?? session.projectId;

    // Fallback Path: connected session lacks ConversationService credentials.
    if (!lsAddress || !csrfToken) {
      const manualJob = this.broker.createAntigravityJob({
        prompt: input.prompt,
        workspaceRoot,
        projectId,
        depth: depthCheck.nextDepth,
        status: "queued_manual",
      });
      return {
        ok: true,
        status: "queued_manual",
        jobId: manualJob.jobId,
        reason:
          'Connected Antigravity session does not expose ANTIGRAVITY_LS_ADDRESS/ANTIGRAVITY_CSRF_TOKEN; job queued for pickup via web_ai_job(action="claim_incoming").',
      };
    }

    const job = this.broker.createAntigravityJob({
      prompt: input.prompt,
      workspaceRoot,
      projectId,
      depth: depthCheck.nextDepth,
      status: "queued",
    });

    const baseUrl = normalizeLsBaseUrl(lsAddress);
    const model = input.model ?? this.config.defaultModel;
    const createBody: Record<string, unknown> = {
      ...(projectId ? { projectId } : {}),
      ...(input.title ? { title: input.title } : {}),
      tags: ["agy-mcp-hub"],
      model,
      prompt: [{ text: buildPromptWithFooter(input.prompt, job.jobId) }],
    };

    let conversationId: string;
    try {
      const response = await this.fetchFn(
        `${baseUrl}/product.v1.ConversationService/CreateConversation`,
        {
          method: "POST",
          headers: buildConversationServiceHeaders(csrfToken),
          body: JSON.stringify(createBody),
        }
      );

      if (!response.ok) {
        let bodyText = "";
        try {
          bodyText = await response.text();
        } catch {
          bodyText = "";
        }
        const detail = bodyText
          ? `: ${truncateAfterRedact(bodyText, csrfToken)}`
          : "";
        const reason = redactSecret(
          `CreateConversation failed with HTTP ${response.status}${detail}`,
          csrfToken
        );
        this.broker.submitResult(job.jobId, { status: "error", reason });
        return {
          ok: false,
          status: "error",
          jobId: job.jobId,
          reason,
        };
      }

      const payload: unknown = await response.json();
      const parsedId = extractConversationId(payload);
      if (!parsedId) {
        const reason =
          "CreateConversation response did not include conversation.id.";
        this.broker.submitResult(job.jobId, { status: "error", reason });
        return {
          ok: false,
          status: "error",
          jobId: job.jobId,
          reason,
        };
      }
      conversationId = parsedId;
      this.broker.setConversationId(job.jobId, conversationId);
      // Transition out of "queued" immediately so concurrent claim_incoming calls cannot steal this job.
      this.broker.claimIncomingAntigravityJob(job.jobId);
    } catch (err) {
      const reason = `CreateConversation request failed: ${formatError(err, csrfToken)}`;
      this.broker.submitResult(job.jobId, { status: "error", reason });
      return {
        ok: false,
        status: "error",
        jobId: job.jobId,
        reason,
      };
    }

    const transcriptPath = path.join(
      this.appDataDir,
      "brain",
      conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );

    const shouldWait = input.wait ?? true;
    if (!shouldWait) {
      return {
        ok: true,
        status: "running",
        jobId: job.jobId,
        conversationId,
        transcriptPath,
      };
    }

    return this.waitWithIdleSafetyNet({
      jobId: job.jobId,
      baseUrl,
      csrfToken,
      conversationId,
      transcriptPath,
    });
  }

  private async waitWithIdleSafetyNet(params: {
    jobId: string;
    baseUrl: string;
    csrfToken: string;
    conversationId: string;
    transcriptPath: string;
  }): Promise<InvokeAntigravityResult> {
    const { jobId, baseUrl, csrfToken, conversationId, transcriptPath } = params;

    let stopped = false;
    let pollTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let lastSummary: string | undefined;
    const abortController = new AbortController();

    const cleanup = (): void => {
      stopped = true;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      abortController.abort();
    };

    const scheduleGraceFallback = (): void => {
      if (stopped || graceTimer) {
        return;
      }
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        if (stopped) {
          return;
        }
        const trimmedSummary = lastSummary?.trim();
        const fallbackText =
          trimmedSummary && trimmedSummary.length > 0
            ? trimmedSummary
            : `Conversation ${conversationId} reached RUN_STATE_IDLE without calling submit_result. Transcript: ${transcriptPath}`;
        this.broker.submitResult(jobId, {
          status: "completed",
          markdown: fallbackText,
        });
      }, this.gracePeriodMs);
      graceTimer.unref?.();
    };

    const schedulePoll = (): void => {
      if (stopped || graceTimer) {
        return;
      }
      pollTimer = setTimeout(() => {
        pollTimer = undefined;
        void pollOnce();
      }, this.pollIntervalMs);
      pollTimer.unref?.();
    };

    const pollOnce = async (): Promise<void> => {
      if (stopped || graceTimer) {
        return;
      }
      try {
        const response = await this.fetchFn(
          `${baseUrl}/product.v1.ConversationService/GetConversation`,
          {
            method: "POST",
            headers: buildConversationServiceHeaders(csrfToken),
            body: JSON.stringify({ conversationId }),
            signal: abortController.signal,
          }
        );
        if (stopped) {
          return;
        }
        if (response.ok) {
          const payload: unknown = await response.json();
          if (stopped) {
            return;
          }
          const state = extractConversationState(payload);
          if (state.summary && state.summary.trim().length > 0) {
            lastSummary = state.summary;
          }
          if (state.runState === "RUN_STATE_IDLE") {
            scheduleGraceFallback();
            return;
          }
        }
      } catch {
        // Ignore transient GetConversation errors/aborts; submit_result or subsequent polls can still succeed.
      }
      schedulePoll();
    };

    schedulePoll();

    let settled: BrokerJobRecord;
    try {
      settled = await this.broker.waitForJob(jobId, this.resultTimeoutMs);
    } finally {
      cleanup();
    }

    if (settled.status === "completed") {
      const text = settled.result?.markdown ?? settled.result?.edits;
      return {
        ok: true,
        status: "completed",
        jobId,
        conversationId,
        ...(text !== undefined ? { text } : {}),
        transcriptPath,
        ...(settled.reason !== undefined
          ? { reason: redactSecret(settled.reason, csrfToken) }
          : {}),
      };
    }

    return {
      ok: false,
      status: "error",
      jobId,
      conversationId,
      transcriptPath,
      reason: redactSecret(
        settled.reason ?? `Job ended with status: ${settled.status}`,
        csrfToken
      ),
    };
  }
}
