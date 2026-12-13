import type { Provider } from "./bridge.js";

export type MetricStatus = "completed" | "error" | "needs_user_action" | "timeout";

export interface DelegationMetricEntry {
  timestamp: string;
  tool: string;
  provider: Provider;
  status: MetricStatus;
  durationMs: number;
  promptChars: number;
  responseChars: number;
  fileBytesOffloaded: number;
  internalDraftCharsAbsorbed: number;
}

export interface ProviderBreakdown {
  requests: number;
  succeeded: number;
  failed: number;
  needsUserAction: number;
  avgDurationMs: number;
  responseChars: number;
}

export interface ToolBreakdown {
  requests: number;
  succeeded: number;
  failed: number;
  avgDurationMs: number;
}

export interface MetricsSummary {
  startedAt: string;
  uptimeSeconds: number;
  totals: {
    requests: number;
    succeeded: number;
    failed: number;
    needsUserAction: number;
    timeouts: number;
    successRatePercent: number;
    avgDurationMs: number;
  };
  tokenSavings: {
    promptCharsDelegated: number;
    fileBytesOffloaded: number;
    responseCharsReceived: number;
    internalDraftCharsAbsorbed: number;
    estimatedTokensOffloaded: number;
    estimatedExternalTokensProcessed: number;
  };
  byProvider: Record<Provider, ProviderBreakdown>;
  byTool: Record<string, ToolBreakdown>;
}

const MAX_RECENT = 20;

export class MetricsTracker {
  private startedAtMs = Date.now();
  private startedAtIso = new Date(this.startedAtMs).toISOString();
  private entries: DelegationMetricEntry[] = [];
  private totalRequests = 0;
  private totalSucceeded = 0;
  private totalFailed = 0;
  private totalNeedsUserAction = 0;
  private totalTimeouts = 0;
  private totalDurationMs = 0;

  private promptCharsDelegated = 0;
  private fileBytesOffloaded = 0;
  private responseCharsReceived = 0;
  private internalDraftCharsAbsorbed = 0;

  private providerStats: Record<
    Provider,
    {
      requests: number;
      succeeded: number;
      failed: number;
      needsUserAction: number;
      totalDurationMs: number;
      responseChars: number;
    }
  > = {
    gemini: {
      requests: 0,
      succeeded: 0,
      failed: 0,
      needsUserAction: 0,
      totalDurationMs: 0,
      responseChars: 0,
    },
    deepseek: {
      requests: 0,
      succeeded: 0,
      failed: 0,
      needsUserAction: 0,
      totalDurationMs: 0,
      responseChars: 0,
    },
  };

  private toolStats = new Map<
    string,
    { requests: number; succeeded: number; failed: number; totalDurationMs: number }
  >();

  record(input: {
    tool: string;
    provider: Provider;
    status: MetricStatus;
    durationMs: number;
    promptChars?: number;
    responseChars?: number;
    fileBytesOffloaded?: number;
    internalDraftCharsAbsorbed?: number;
  }): DelegationMetricEntry {
    const entry: DelegationMetricEntry = {
      timestamp: new Date().toISOString(),
      tool: input.tool,
      provider: input.provider,
      status: input.status,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      promptChars: Math.max(0, input.promptChars ?? 0),
      responseChars: Math.max(0, input.responseChars ?? 0),
      fileBytesOffloaded: Math.max(0, input.fileBytesOffloaded ?? 0),
      internalDraftCharsAbsorbed: Math.max(0, input.internalDraftCharsAbsorbed ?? 0),
    };

    this.totalRequests += 1;
    this.totalDurationMs += entry.durationMs;
    this.promptCharsDelegated += entry.promptChars;
    this.fileBytesOffloaded += entry.fileBytesOffloaded;
    this.responseCharsReceived += entry.responseChars;
    this.internalDraftCharsAbsorbed += entry.internalDraftCharsAbsorbed;

    const pStat = this.providerStats[entry.provider];
    pStat.requests += 1;
    pStat.totalDurationMs += entry.durationMs;
    pStat.responseChars += entry.responseChars;

    let tStat = this.toolStats.get(entry.tool);
    if (!tStat) {
      tStat = { requests: 0, succeeded: 0, failed: 0, totalDurationMs: 0 };
      this.toolStats.set(entry.tool, tStat);
    }
    tStat.requests += 1;
    tStat.totalDurationMs += entry.durationMs;

    if (entry.status === "completed") {
      this.totalSucceeded += 1;
      pStat.succeeded += 1;
      tStat.succeeded += 1;
    } else {
      this.totalFailed += 1;
      pStat.failed += 1;
      tStat.failed += 1;
      if (entry.status === "needs_user_action") {
        this.totalNeedsUserAction += 1;
        pStat.needsUserAction += 1;
      } else if (entry.status === "timeout") {
        this.totalTimeouts += 1;
      }
    }

    this.entries.push(entry);
    if (this.entries.length > MAX_RECENT) {
      this.entries.shift();
    }

    return entry;
  }

  getSummary(): MetricsSummary {
    const avgDurationMs =
      this.totalRequests > 0 ? Math.round(this.totalDurationMs / this.totalRequests) : 0;
    const successRatePercent =
      this.totalRequests > 0
        ? Math.round((this.totalSucceeded / this.totalRequests) * 1000) / 10
        : 0;

    const byProvider = {
      gemini: {
        requests: this.providerStats.gemini.requests,
        succeeded: this.providerStats.gemini.succeeded,
        failed: this.providerStats.gemini.failed,
        needsUserAction: this.providerStats.gemini.needsUserAction,
        avgDurationMs:
          this.providerStats.gemini.requests > 0
            ? Math.round(
                this.providerStats.gemini.totalDurationMs /
                  this.providerStats.gemini.requests
              )
            : 0,
        responseChars: this.providerStats.gemini.responseChars,
      },
      deepseek: {
        requests: this.providerStats.deepseek.requests,
        succeeded: this.providerStats.deepseek.succeeded,
        failed: this.providerStats.deepseek.failed,
        needsUserAction: this.providerStats.deepseek.needsUserAction,
        avgDurationMs:
          this.providerStats.deepseek.requests > 0
            ? Math.round(
                this.providerStats.deepseek.totalDurationMs /
                  this.providerStats.deepseek.requests
              )
            : 0,
        responseChars: this.providerStats.deepseek.responseChars,
      },
    };

    const byTool: Record<string, ToolBreakdown> = {};
    for (const [tool, stat] of this.toolStats.entries()) {
      byTool[tool] = {
        requests: stat.requests,
        succeeded: stat.succeeded,
        failed: stat.failed,
        avgDurationMs:
          stat.requests > 0 ? Math.round(stat.totalDurationMs / stat.requests) : 0,
      };
    }

    // ~4 chars/bytes per token heuristic
    const estimatedTokensOffloaded = Math.round(
      (this.fileBytesOffloaded + this.internalDraftCharsAbsorbed) / 4
    );
    const estimatedExternalTokensProcessed = Math.round(
      (this.promptCharsDelegated + this.responseCharsReceived) / 4
    );

    return {
      startedAt: this.startedAtIso,
      uptimeSeconds: Math.round((Date.now() - this.startedAtMs) / 1000),
      totals: {
        requests: this.totalRequests,
        succeeded: this.totalSucceeded,
        failed: this.totalFailed,
        needsUserAction: this.totalNeedsUserAction,
        timeouts: this.totalTimeouts,
        successRatePercent,
        avgDurationMs,
      },
      tokenSavings: {
        promptCharsDelegated: this.promptCharsDelegated,
        fileBytesOffloaded: this.fileBytesOffloaded,
        responseCharsReceived: this.responseCharsReceived,
        internalDraftCharsAbsorbed: this.internalDraftCharsAbsorbed,
        estimatedTokensOffloaded,
        estimatedExternalTokensProcessed,
      },
      byProvider,
      byTool,
    };
  }

  getRecent(limit = 10): DelegationMetricEntry[] {
    const safeLimit = Math.max(1, Math.min(MAX_RECENT, limit));
    return this.entries.slice(-safeLimit).reverse();
  }

  reset(): void {
    this.startedAtMs = Date.now();
    this.startedAtIso = new Date(this.startedAtMs).toISOString();
    this.entries = [];
    this.totalRequests = 0;
    this.totalSucceeded = 0;
    this.totalFailed = 0;
    this.totalNeedsUserAction = 0;
    this.totalTimeouts = 0;
    this.totalDurationMs = 0;
    this.promptCharsDelegated = 0;
    this.fileBytesOffloaded = 0;
    this.responseCharsReceived = 0;
    this.internalDraftCharsAbsorbed = 0;
    this.providerStats = {
      gemini: {
        requests: 0,
        succeeded: 0,
        failed: 0,
        needsUserAction: 0,
        totalDurationMs: 0,
        responseChars: 0,
      },
      deepseek: {
        requests: 0,
        succeeded: 0,
        failed: 0,
        needsUserAction: 0,
        totalDurationMs: 0,
        responseChars: 0,
      },
    };
    this.toolStats.clear();
  }
}
