import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { AttachmentPayload } from "./file-broker.js";

export type BrokerJobDirection = "to_gemini_app" | "to_antigravity";

export type BrokerJobStatus =
  | "queued"
  | "triggering"
  | "claimed"
  | "completed"
  | "needs_user_action"
  | "error"
  | "timeout"
  | "cancelled"
  | "queued_manual";

export interface BrokerJobResult {
  markdown?: string;
  edits?: string;
}

export interface BrokerJobRecord {
  jobId: string;
  direction: BrokerJobDirection;
  status: BrokerJobStatus;
  prompt: string;
  workspaceRoot?: string;
  projectId?: string;
  newChat: boolean;
  extractFormat: string;
  attachments: AttachmentPayload[];
  depth: number;
  createdAt: string;
  triggeredAt?: string;
  claimedAt?: string;
  completedAt?: string;
  result?: BrokerJobResult;
  reason?: string;
  conversationId?: string;
}

export interface AntigravitySession {
  sessionId: string;
  workspaceRoot?: string;
  projectId?: string;
  lsAddress?: string;
  csrfToken?: string;
  connectedAt: string;
  lastActiveAt: string;
}

export interface TriggerDispatchOutcome {
  ok: boolean;
  status?: string;
  reason?: string;
}

export type TriggerDispatcher = (
  job: BrokerJobRecord
) => Promise<TriggerDispatchOutcome>;

export interface EnqueueGeminiAppJobInput {
  jobId?: string;
  prompt: string;
  workspaceRoot?: string;
  projectId?: string;
  newChat?: boolean;
  extractFormat?: string;
  attachments?: AttachmentPayload[];
  depth?: number;
  claimTimeoutMs?: number;
  resultTimeoutMs?: number;
}

export interface CreateAntigravityJobInput {
  jobId?: string;
  prompt: string;
  workspaceRoot?: string;
  projectId?: string;
  newChat?: boolean;
  extractFormat?: string;
  attachments?: AttachmentPayload[];
  depth?: number;
  conversationId?: string;
  status?: "queued" | "queued_manual";
}

export interface SubmitResultPayload {
  status: "completed" | "needs_user_action" | "error";
  markdown?: string;
  edits?: string;
  reason?: string;
}

export interface SubmitResultOutcome {
  accepted: boolean;
  ignored?: boolean;
  reason?: string;
}

export interface JobBrokerOptions {
  claimTimeoutMs?: number;
  resultTimeoutMs?: number;
  maxSettledJobs?: number;
}

interface InternalSessionEntry extends AntigravitySession {
  lastActiveSeq: number;
}

interface SessionWaiter {
  workspaceRoot?: string;
  projectId?: string;
  resolve: (session: AntigravitySession | null) => void;
  timer?: NodeJS.Timeout;
}

type JobWaiter = (job: BrokerJobRecord) => void;

const DEFAULT_CLAIM_TIMEOUT_MS = 30_000;
const DEFAULT_RESULT_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_SETTLED_JOBS = 200;

const TERMINAL_STATUSES: ReadonlySet<BrokerJobStatus> = new Set<BrokerJobStatus>([
  "completed",
  "needs_user_action",
  "error",
  "timeout",
  "cancelled",
]);

function isTerminalStatus(status: BrokerJobStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function mapTriggerFailureStatus(status?: string): BrokerJobStatus {
  if (
    status === "needs_user_action" ||
    status === "cancelled" ||
    status === "timeout" ||
    status === "queued_manual"
  ) {
    return status;
  }
  return "error";
}

function cloneJob(record: BrokerJobRecord): BrokerJobRecord {
  return {
    ...record,
    attachments: [...record.attachments],
    ...(record.result ? { result: { ...record.result } } : {}),
  };
}

function cloneSession(entry: InternalSessionEntry): AntigravitySession {
  const { lastActiveSeq: _seq, ...session } = entry;
  return { ...session };
}

function normalizeWorkspacePath(workspaceRoot?: string): string | undefined {
  if (!workspaceRoot || workspaceRoot.trim().length === 0) {
    return undefined;
  }
  return path.resolve(workspaceRoot);
}

/**
 * Bidirectional in-memory job broker and Antigravity session registry.
 * Serializes Flow A (`to_gemini_app`) UI triggers through a FIFO mutex so
 * global clipboard/focus state never collides and `claimTimeoutMs` begins
 * ticking only after trigger dispatch succeeds.
 */
export class JobBroker {
  private readonly defaultClaimTimeoutMs: number;
  private readonly defaultResultTimeoutMs: number;
  private readonly maxSettledJobs: number;

  private readonly jobs = new Map<string, BrokerJobRecord>();
  private readonly jobResultTimeouts = new Map<string, number>();
  private readonly claimTimers = new Map<string, NodeJS.Timeout>();
  private readonly resultTimers = new Map<string, NodeJS.Timeout>();
  private readonly waiters = new Map<string, Set<JobWaiter>>();
  private readonly settledJobOrder: string[] = [];

  private triggerMutex: Promise<void> = Promise.resolve();
  private activeTriggerJobId: string | null = null;
  private activeTriggerDispatchFinished = false;
  private activeTriggerRelease: (() => void) | null = null;

  private readonly sessions = new Map<string, InternalSessionEntry>();
  private readonly sessionWaiters = new Set<SessionWaiter>();
  private sessionSeq = 0;

  constructor(options: JobBrokerOptions = {}) {
    this.defaultClaimTimeoutMs =
      options.claimTimeoutMs ?? DEFAULT_CLAIM_TIMEOUT_MS;
    this.defaultResultTimeoutMs =
      options.resultTimeoutMs ?? DEFAULT_RESULT_TIMEOUT_MS;
    this.maxSettledJobs = Math.max(
      0,
      options.maxSettledJobs ?? DEFAULT_MAX_SETTLED_JOBS
    );
  }

  /**
   * Enqueues a Flow A job targeting `Gemini.app` and chains its UI trigger
   * onto the FIFO `triggerMutex`.
   */
  enqueueGeminiAppJob(
    input: EnqueueGeminiAppJobInput,
    dispatchTrigger: TriggerDispatcher
  ): { job: BrokerJobRecord; completion: Promise<BrokerJobRecord> } {
    const jobId = input.jobId ?? randomUUID();
    const record: BrokerJobRecord = {
      jobId,
      direction: "to_gemini_app",
      status: "queued",
      prompt: input.prompt,
      ...(input.workspaceRoot !== undefined
        ? { workspaceRoot: input.workspaceRoot }
        : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      newChat: input.newChat ?? false,
      extractFormat: input.extractFormat ?? "markdown",
      attachments: input.attachments ? [...input.attachments] : [],
      depth: input.depth ?? 0,
      createdAt: new Date().toISOString(),
    };

    const claimTimeoutMs = input.claimTimeoutMs ?? this.defaultClaimTimeoutMs;
    const resultTimeoutMs = input.resultTimeoutMs ?? this.defaultResultTimeoutMs;

    this.jobs.set(jobId, record);
    this.jobResultTimeouts.set(jobId, resultTimeoutMs);

    const completion = new Promise<BrokerJobRecord>((resolve) => {
      this.addWaiter(jobId, resolve);
    });

    const runSlot = async (): Promise<void> => {
      const current = this.jobs.get(jobId);
      if (
        !current ||
        isTerminalStatus(current.status) ||
        current.status === "claimed"
      ) {
        return;
      }

      current.status = "triggering";
      current.triggeredAt = new Date().toISOString();
      this.activeTriggerJobId = jobId;
      this.activeTriggerDispatchFinished = false;

      let released = false;
      let releaseFn!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFn = () => {
          if (released) return;
          released = true;
          if (this.activeTriggerJobId === jobId) {
            this.activeTriggerJobId = null;
            this.activeTriggerDispatchFinished = false;
            this.activeTriggerRelease = null;
          }
          resolve();
        };
      });
      this.activeTriggerRelease = releaseFn;

      let outcome: TriggerDispatchOutcome;
      try {
        outcome = await dispatchTrigger(cloneJob(current));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.settleJob(jobId, "error", { reason: message });
        releaseFn();
        return;
      }

      if (this.activeTriggerJobId === jobId) {
        this.activeTriggerDispatchFinished = true;
      }

      const afterTrigger = this.jobs.get(jobId);
      if (
        !afterTrigger ||
        isTerminalStatus(afterTrigger.status) ||
        afterTrigger.status === "claimed"
      ) {
        releaseFn();
        return;
      }

      if (!outcome.ok) {
        const mappedStatus = mapTriggerFailureStatus(outcome.status);
        this.settleJob(jobId, mappedStatus, {
          reason:
            outcome.reason ?? outcome.status ?? "Trigger dispatch failed",
        });
        releaseFn();
        return;
      }

      if (claimTimeoutMs > 0 && Number.isFinite(claimTimeoutMs)) {
        const timer = setTimeout(() => {
          this.claimTimers.delete(jobId);
          const latest = this.jobs.get(jobId);
          if (!latest || latest.status !== "triggering") {
            return;
          }
          this.settleJob(jobId, "needs_user_action", {
            reason: `Timed out after ${claimTimeoutMs}ms waiting for Gemini.app to claim job ${jobId}`,
          });
          releaseFn();
        }, claimTimeoutMs);
        timer.unref?.();
        this.claimTimers.set(jobId, timer);
      }

      await gate;
    };

    this.triggerMutex = this.triggerMutex.then(runSlot, runSlot);

    return {
      job: cloneJob(record),
      completion,
    };
  }

  /**
   * Claims a pending `to_gemini_app` job. Clears its claim timer, starts its
   * result timer, and releases `triggerMutex` if trigger dispatch has finished.
   */
  claimGeminiAppJob(jobId?: string): BrokerJobRecord | null {
    const target = this.findClaimableGeminiAppJob(jobId);
    if (!target) {
      return null;
    }

    target.status = "claimed";
    target.claimedAt = new Date().toISOString();
    this.clearClaimTimer(target.jobId);
    this.startResultTimer(target.jobId);

    if (
      this.activeTriggerJobId === target.jobId &&
      this.activeTriggerDispatchFinished
    ) {
      this.activeTriggerRelease?.();
    }

    return cloneJob(target);
  }

  /** Creates a Flow B job record targeting `Antigravity.app`. */
  createAntigravityJob(input: CreateAntigravityJobInput): BrokerJobRecord {
    const jobId = input.jobId ?? randomUUID();
    const record: BrokerJobRecord = {
      jobId,
      direction: "to_antigravity",
      status: input.status ?? "queued",
      prompt: input.prompt,
      ...(input.workspaceRoot !== undefined
        ? { workspaceRoot: input.workspaceRoot }
        : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      newChat: input.newChat ?? false,
      extractFormat: input.extractFormat ?? "markdown",
      attachments: input.attachments ? [...input.attachments] : [],
      depth: input.depth ?? 0,
      createdAt: new Date().toISOString(),
      ...(input.conversationId !== undefined
        ? { conversationId: input.conversationId }
        : {}),
    };

    this.jobs.set(jobId, record);
    return cloneJob(record);
  }

  /** Claims a queued or `queued_manual` Flow B job targeting `Antigravity.app`. */
  claimIncomingAntigravityJob(jobId?: string): BrokerJobRecord | null {
    let target: BrokerJobRecord | undefined;

    if (jobId !== undefined) {
      const candidate = this.jobs.get(jobId);
      if (
        candidate &&
        candidate.direction === "to_antigravity" &&
        (candidate.status === "queued" || candidate.status === "queued_manual")
      ) {
        target = candidate;
      }
    } else {
      for (const candidate of this.jobs.values()) {
        if (
          candidate.direction === "to_antigravity" &&
          (candidate.status === "queued" || candidate.status === "queued_manual")
        ) {
          target = candidate;
          break;
        }
      }
    }

    if (!target) {
      return null;
    }

    target.status = "claimed";
    target.claimedAt = new Date().toISOString();
    return cloneJob(target);
  }

  /** Submits a terminal result for a job. Late submissions after cancel/settlement are ignored. */
  submitResult(
    jobId: string,
    payload: SubmitResultPayload
  ): SubmitResultOutcome {
    const job = this.jobs.get(jobId);
    if (!job) {
      return {
        accepted: false,
        reason: `Unknown job: ${jobId}`,
      };
    }

    if (isTerminalStatus(job.status)) {
      return {
        accepted: false,
        ignored: true,
        reason: `Job ${jobId} is already ${job.status}`,
      };
    }

    const result: BrokerJobResult | undefined =
      payload.markdown !== undefined || payload.edits !== undefined
        ? {
            ...(payload.markdown !== undefined
              ? { markdown: payload.markdown }
              : {}),
            ...(payload.edits !== undefined ? { edits: payload.edits } : {}),
          }
        : undefined;

    this.settleJob(jobId, payload.status, {
      ...(result ? { result } : {}),
      ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
    });

    return { accepted: true };
  }

  /**
   * Waits for a job to reach a terminal state up to `timeoutMs`.
   * If `timeoutMs` elapses first, resolves a snapshot with `status: "timeout"`
   * without mutating the underlying live job.
   */
  waitForJob(jobId: string, timeoutMs: number): Promise<BrokerJobRecord> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return Promise.reject(new Error(`Unknown job: ${jobId}`));
    }
    if (isTerminalStatus(job.status)) {
      return Promise.resolve(cloneJob(job));
    }

    return new Promise<BrokerJobRecord>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      let settled = false;

      const onSettle: JobWaiter = (settledJob) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        resolve(settledJob);
      };

      this.addWaiter(jobId, onSettle);

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          this.removeWaiter(jobId, onSettle);
          const latest = this.jobs.get(jobId);
          if (!latest) {
            return;
          }
          resolve({
            ...cloneJob(latest),
            status: "timeout",
            reason: `Timed out after ${timeoutMs}ms waiting for job ${jobId}`,
          });
        }, timeoutMs);
        timer.unref?.();
      }
    });
  }

  /** Cancels a non-terminal job, clears timers, releases `triggerMutex` if held, and notifies waiters. */
  cancelJob(jobId: string): { ok: boolean; status?: BrokerJobStatus } {
    const job = this.jobs.get(jobId);
    if (!job) {
      return { ok: false };
    }
    if (isTerminalStatus(job.status)) {
      return { ok: false, status: job.status };
    }

    this.settleJob(jobId, "cancelled", { reason: "Cancelled by caller" });
    return { ok: true, status: "cancelled" };
  }

  /** Attaches a conversationId to an existing job record. */
  setConversationId(jobId: string, conversationId: string): void {
    const job = this.jobs.get(jobId);
    if (!job) {
      return;
    }
    job.conversationId = conversationId;
  }

  /** Returns a cloned snapshot of a job record, or `null` if unknown. */
  getJob(jobId: string): BrokerJobRecord | null {
    const job = this.jobs.get(jobId);
    return job ? cloneJob(job) : null;
  }

  /** Lists cloned snapshots of all non-terminal jobs, optionally filtered by direction. */
  listPending(direction?: BrokerJobDirection): BrokerJobRecord[] {
    const pending: BrokerJobRecord[] = [];
    for (const job of this.jobs.values()) {
      if (isTerminalStatus(job.status)) {
        continue;
      }
      if (direction !== undefined && job.direction !== direction) {
        continue;
      }
      pending.push(cloneJob(job));
    }
    return pending;
  }

  /** Registers or refreshes an active `Antigravity.app` session and wakes waiting callers. */
  registerAntigravitySession(
    session: Omit<AntigravitySession, "connectedAt" | "lastActiveAt">
  ): void {
    const now = new Date().toISOString();
    const existing = this.sessions.get(session.sessionId);
    this.sessionSeq += 1;

    const entry: InternalSessionEntry = {
      ...session,
      connectedAt: existing?.connectedAt ?? now,
      lastActiveAt: now,
      lastActiveSeq: this.sessionSeq,
    };

    this.sessions.set(session.sessionId, entry);
    this.notifySessionWaiters();
  }

  /** Removes a disconnected `Antigravity.app` session from the registry. */
  unregisterAntigravitySession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /**
   * Selects the best matching `Antigravity.app` session:
   * exact `workspaceRoot` match (breaking ties by `projectId` then recency),
   * then exact `projectId` match, then most recently active session overall.
   */
  selectAntigravitySession(
    workspaceRoot?: string,
    projectId?: string
  ): AntigravitySession | null {
    if (this.sessions.size === 0) {
      return null;
    }

    const candidates = Array.from(this.sessions.values()).sort(
      (a, b) => b.lastActiveSeq - a.lastActiveSeq
    );

    const normalizedTarget = normalizeWorkspacePath(workspaceRoot);
    if (normalizedTarget !== undefined) {
      const workspaceMatches = candidates.filter(
        (entry) => normalizeWorkspacePath(entry.workspaceRoot) === normalizedTarget
      );
      if (workspaceMatches.length > 0) {
        if (projectId !== undefined) {
          const exactBoth = workspaceMatches.find(
            (entry) => entry.projectId === projectId
          );
          if (exactBoth) {
            return cloneSession(exactBoth);
          }
        }
        return cloneSession(workspaceMatches[0]);
      }
    }

    if (projectId !== undefined) {
      const projectMatch = candidates.find(
        (entry) => entry.projectId === projectId
      );
      if (projectMatch) {
        return cloneSession(projectMatch);
      }
    }

    return cloneSession(candidates[0]);
  }

  /** Waits until an `Antigravity.app` session is available or `timeoutMs` elapses. */
  waitForAntigravitySession(
    timeoutMs: number,
    workspaceRoot?: string,
    projectId?: string
  ): Promise<AntigravitySession | null> {
    const existing = this.selectAntigravitySession(workspaceRoot, projectId);
    if (existing) {
      return Promise.resolve(existing);
    }
    if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
      return Promise.resolve(null);
    }

    return new Promise<AntigravitySession | null>((resolve) => {
      const waiter: SessionWaiter = {
        workspaceRoot,
        projectId,
        resolve,
      };
      waiter.timer = setTimeout(() => {
        waiter.timer = undefined;
        this.sessionWaiters.delete(waiter);
        resolve(null);
      }, timeoutMs);
      waiter.timer.unref?.();
      this.sessionWaiters.add(waiter);
    });
  }

  /** Enforces the cross-app delegation recursion depth limit. */
  checkRecursionDepth(
    parentJobId: string | undefined,
    maxDepth: number
  ): { allowed: boolean; nextDepth: number; reason?: string } {
    if (!parentJobId) {
      const allowed = 0 <= maxDepth;
      return allowed
        ? { allowed: true, nextDepth: 0 }
        : {
            allowed: false,
            nextDepth: 0,
            reason: `Recursion depth limit reached (next depth 0, maxDepth ${maxDepth})`,
          };
    }

    const parent = this.jobs.get(parentJobId);
    const nextDepth = parent ? parent.depth + 1 : 1;
    if (nextDepth > maxDepth) {
      const parentInfo = parent
        ? `parent depth ${parent.depth}, `
        : "unknown parent job, ";
      return {
        allowed: false,
        nextDepth,
        reason: `Recursion depth limit reached (${parentInfo}next depth ${nextDepth}, maxDepth ${maxDepth})`,
      };
    }

    return { allowed: true, nextDepth };
  }

  private findClaimableGeminiAppJob(jobId?: string): BrokerJobRecord | undefined {
    if (jobId !== undefined) {
      const candidate = this.jobs.get(jobId);
      if (
        candidate &&
        candidate.direction === "to_gemini_app" &&
        (candidate.status === "triggering" || candidate.status === "queued")
      ) {
        return candidate;
      }
      return undefined;
    }

    let firstQueued: BrokerJobRecord | undefined;
    for (const candidate of this.jobs.values()) {
      if (candidate.direction !== "to_gemini_app") {
        continue;
      }
      if (candidate.status === "triggering") {
        return candidate;
      }
      if (!firstQueued && candidate.status === "queued") {
        firstQueued = candidate;
      }
    }
    return firstQueued;
  }

  private settleJob(
    jobId: string,
    status: BrokerJobStatus,
    extra: { result?: BrokerJobResult; reason?: string } = {}
  ): void {
    const job = this.jobs.get(jobId);
    if (!job || isTerminalStatus(job.status)) {
      return;
    }

    job.status = status;
    job.completedAt = new Date().toISOString();
    job.attachments = [];
    if (extra.result !== undefined) {
      job.result = extra.result;
    }
    if (extra.reason !== undefined) {
      job.reason = extra.reason;
    }

    this.clearClaimTimer(jobId);
    this.clearResultTimer(jobId);
    this.jobResultTimeouts.delete(jobId);

    if (this.activeTriggerJobId === jobId) {
      this.activeTriggerRelease?.();
    }

    const jobWaiters = this.waiters.get(jobId);
    if (jobWaiters) {
      this.waiters.delete(jobId);
      const snapshot = cloneJob(job);
      for (const resolve of jobWaiters) {
        resolve(snapshot);
      }
    }

    this.settledJobOrder.push(jobId);
    this.pruneSettledJobs();
  }

  private pruneSettledJobs(): void {
    while (this.settledJobOrder.length > this.maxSettledJobs) {
      const oldestId = this.settledJobOrder.shift();
      if (oldestId !== undefined) {
        this.jobs.delete(oldestId);
        this.jobResultTimeouts.delete(oldestId);
      }
    }
  }

  private addWaiter(jobId: string, waiter: JobWaiter): void {
    let set = this.waiters.get(jobId);
    if (!set) {
      set = new Set();
      this.waiters.set(jobId, set);
    }
    set.add(waiter);
  }

  private removeWaiter(jobId: string, waiter: JobWaiter): void {
    const set = this.waiters.get(jobId);
    if (!set) return;
    set.delete(waiter);
    if (set.size === 0) {
      this.waiters.delete(jobId);
    }
  }

  private clearClaimTimer(jobId: string): void {
    const timer = this.claimTimers.get(jobId);
    if (timer) {
      clearTimeout(timer);
      this.claimTimers.delete(jobId);
    }
  }

  private clearResultTimer(jobId: string): void {
    const timer = this.resultTimers.get(jobId);
    if (timer) {
      clearTimeout(timer);
      this.resultTimers.delete(jobId);
    }
  }

  private startResultTimer(jobId: string): void {
    this.clearResultTimer(jobId);
    const resultTimeoutMs =
      this.jobResultTimeouts.get(jobId) ?? this.defaultResultTimeoutMs;
    if (resultTimeoutMs <= 0 || !Number.isFinite(resultTimeoutMs)) {
      return;
    }

    const timer = setTimeout(() => {
      this.resultTimers.delete(jobId);
      const latest = this.jobs.get(jobId);
      if (!latest || isTerminalStatus(latest.status)) {
        return;
      }
      this.settleJob(jobId, "timeout", {
        reason: `Timed out after ${resultTimeoutMs}ms waiting for job ${jobId} result`,
      });
    }, resultTimeoutMs);
    timer.unref?.();
    this.resultTimers.set(jobId, timer);
  }

  private notifySessionWaiters(): void {
    for (const waiter of Array.from(this.sessionWaiters)) {
      const match = this.selectAntigravitySession(
        waiter.workspaceRoot,
        waiter.projectId
      );
      if (!match) {
        continue;
      }
      if (waiter.timer) {
        clearTimeout(waiter.timer);
        waiter.timer = undefined;
      }
      this.sessionWaiters.delete(waiter);
      waiter.resolve(match);
    }
  }
}
