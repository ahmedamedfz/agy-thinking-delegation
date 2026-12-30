import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  interpolateHeaders,
  type DownstreamServerConfig,
  type HubClientRole,
} from "./hub-config.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const MAX_TOOL_LIST_PAGES = 100;
const ENV_VAR_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export interface NamespacedToolDefinition {
  name: string;
  serverName: string;
  originalName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  clients: HubClientRole[];
}

export interface DownstreamServerStatus {
  name: string;
  transport: DownstreamServerConfig["transport"];
  status: "connected" | "degraded" | "disabled";
  toolCount: number;
  clients: HubClientRole[];
  error?: string;
}

export interface DownstreamPoolOptions {
  connectTimeoutMs?: number;
}

interface ResolvedRemoteConfig {
  headers: Record<string, string>;
  missingVars: string[];
  secrets: string[];
}

interface PoolServerEntry {
  name: string;
  fingerprint: string;
  status: DownstreamServerStatus;
  tools: NamespacedToolDefinition[];
  client?: Client;
  transport?: Transport;
  secrets: string[];
  lastTransportError?: string;
  closing: boolean;
}

interface ToolRegistryEntry {
  definition: NamespacedToolDefinition;
}

const SENSITIVE_HEADER_KEY_PATTERN = /auth|token|key|secret|cookie|password|credential/i;

function resolveRemoteHeaders(
  headers: Record<string, string>,
  env: NodeJS.ProcessEnv,
  extraSecrets: string[] = []
): ResolvedRemoteConfig {
  const { resolved, missingVars, interpolatedValues } = interpolateHeaders(headers, env);
  const secrets = new Set<string>();

  for (const secretVal of extraSecrets) {
    if (secretVal && secretVal.length > 0) {
      secrets.add(secretVal);
    }
  }
  for (const secretVal of interpolatedValues) {
    if (secretVal && secretVal.length > 0) {
      secrets.add(secretVal);
    }
  }

  for (const [key, rawVal] of Object.entries(headers)) {
    const resolvedVal = resolved[key];
    if (resolvedVal && (resolvedVal !== rawVal || SENSITIVE_HEADER_KEY_PATTERN.test(key))) {
      if (resolvedVal.length >= 4) {
        secrets.add(resolvedVal);
      }
      const spaceIdx = resolvedVal.indexOf(" ");
      if (spaceIdx > 0) {
        const tokenPart = resolvedVal.slice(spaceIdx + 1).trim();
        if (tokenPart.length >= 4) {
          secrets.add(tokenPart);
        }
      }
    }
    for (const match of rawVal.matchAll(ENV_VAR_PATTERN)) {
      const varName = match[1];
      const secretVal = env[varName];
      if (secretVal && secretVal.length > 0) {
        secrets.add(secretVal);
      }
    }
  }

  return {
    headers: resolved,
    missingVars,
    secrets: Array.from(secrets).sort((a, b) => b.length - a.length),
  };
}

function sanitizeErrorMessage(err: unknown, secrets: string[]): string {
  let message = err instanceof Error ? err.message : String(err);
  for (const secret of secrets) {
    if (secret.length > 0 && message.includes(secret)) {
      message = message.split(secret).join("[REDACTED]");
    }
  }
  return message;
}

function computeServerFingerprint(
  config: DownstreamServerConfig,
  remote?: ResolvedRemoteConfig
): string {
  const payload =
    config.transport === "stdio"
      ? {
          transport: config.transport,
          command: config.command,
          args: config.args,
          env: Object.entries(config.env).sort(([a], [b]) => a.localeCompare(b)),
          clients: [...config.clients],
          enabled: config.enabled,
        }
      : {
          transport: config.transport,
          url: config.url,
          headers: Object.entries(remote?.headers ?? config.headers).sort(([a], [b]) =>
            a.localeCompare(b)
          ),
          missingVars: remote?.missingVars ?? [],
          clients: [...config.clients],
          enabled: config.enabled,
        };

  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function cloneStatus(status: DownstreamServerStatus): DownstreamServerStatus {
  return {
    name: status.name,
    transport: status.transport,
    status: status.status,
    toolCount: status.toolCount,
    clients: [...status.clients],
    ...(status.error !== undefined ? { error: status.error } : {}),
  };
}

function cloneToolDefinition(def: NamespacedToolDefinition): NamespacedToolDefinition {
  return {
    name: def.name,
    serverName: def.serverName,
    originalName: def.originalName,
    description: def.description,
    inputSchema: structuredClone(def.inputSchema),
    clients: [...def.clients],
  };
}

async function withTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const opPromise = operation();
  // Prevent unhandled rejection if timeout wins the race and operation rejects later.
  opPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([opPromise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function closeClientAndTransport(
  client?: Client,
  transport?: Transport
): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (client) {
    tasks.push(client.close());
  } else if (transport) {
    tasks.push(transport.close());
  }
  await Promise.allSettled(tasks);
}

/**
 * Tools-only downstream MCP server pool.
 * Connects enabled stdio/http/sse servers, namespaces tools as `<serverName>__<toolName>`,
 * isolates broken servers into `degraded` status, and enforces per-client visibility/call access.
 */
export class DownstreamPool {
  private readonly connectTimeoutMs: number;
  private readonly entries = new Map<string, PoolServerEntry>();
  private orderedNames: string[] = [];
  private toolsByName = new Map<string, ToolRegistryEntry>();
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: DownstreamPoolOptions = {}) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private rebuildToolRegistry(): void {
    const nextTools = new Map<string, ToolRegistryEntry>();
    for (const serverName of this.orderedNames) {
      const entry = this.entries.get(serverName);
      if (!entry || entry.status.status !== "connected") {
        continue;
      }
      for (const tool of entry.tools) {
        nextTools.set(tool.name, { definition: tool });
      }
    }
    this.toolsByName = nextTools;
  }

  private async closeEntry(entry: PoolServerEntry): Promise<void> {
    entry.closing = true;
    await closeClientAndTransport(entry.client, entry.transport);
    entry.client = undefined;
    entry.transport = undefined;
  }

  private async connectEntry(
    name: string,
    config: DownstreamServerConfig,
    fingerprint: string,
    remote?: ResolvedRemoteConfig
  ): Promise<PoolServerEntry> {
    const clients = [...config.clients];
    const secrets = remote?.secrets ?? [];

    if (!config.enabled) {
      return {
        name,
        fingerprint,
        status: {
          name,
          transport: config.transport,
          status: "disabled",
          toolCount: 0,
          clients,
        },
        tools: [],
        secrets,
        closing: false,
      };
    }

    if (remote && remote.missingVars.length > 0) {
      return {
        name,
        fingerprint,
        status: {
          name,
          transport: config.transport,
          status: "disabled",
          toolCount: 0,
          clients,
          error: `Disabled due to missing environment variable(s): ${remote.missingVars.join(", ")}`,
        },
        tools: [],
        secrets,
        closing: false,
      };
    }

    const client = new Client({
      name: "agy-thinking-delegation-hub",
      version: "0.5.0",
    });

    let transport: Transport;
    try {
      if (config.transport === "stdio") {
        const stdioTransport = new StdioClientTransport({
          command: config.command,
          args: config.args,
          env: {
            ...getDefaultEnvironment(),
            ...config.env,
          },
          stderr: "pipe",
        });
        if (
          stdioTransport.stderr &&
          "resume" in stdioTransport.stderr &&
          typeof stdioTransport.stderr.resume === "function"
        ) {
          stdioTransport.stderr.resume();
        }
        transport = stdioTransport;
      } else {
        const requestInit =
          remote && Object.keys(remote.headers).length > 0
            ? { headers: remote.headers }
            : undefined;
        const url = new URL(config.url);
        transport =
          config.transport === "http"
            ? new StreamableHTTPClientTransport(url, requestInit ? { requestInit } : undefined)
            : new SSEClientTransport(url, requestInit ? { requestInit } : undefined);
      }
    } catch (err) {
      return {
        name,
        fingerprint,
        status: {
          name,
          transport: config.transport,
          status: "degraded",
          toolCount: 0,
          clients,
          error: sanitizeErrorMessage(err, secrets),
        },
        tools: [],
        secrets,
        closing: false,
      };
    }

    const entry: PoolServerEntry = {
      name,
      fingerprint,
      status: {
        name,
        transport: config.transport,
        status: "degraded",
        toolCount: 0,
        clients,
      },
      tools: [],
      client,
      transport,
      secrets,
      closing: false,
    };

    try {
      const discoveredTools = await withTimeout(
        async () => {
          await client.connect(transport, { timeout: this.connectTimeoutMs });
          const collected: NamespacedToolDefinition[] = [];
          let cursor: string | undefined;

          for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
            const result = await client.listTools(
              cursor ? { cursor } : undefined,
              { timeout: this.connectTimeoutMs }
            );
            for (const tool of result.tools) {
              collected.push({
                name: `${name}__${tool.name}`,
                serverName: name,
                originalName: tool.name,
                description: tool.description ?? "",
                inputSchema: tool.inputSchema as Record<string, unknown>,
                clients: [...clients],
              });
            }
            if (!result.nextCursor) {
              break;
            }
            cursor = result.nextCursor;
          }

          return collected;
        },
        this.connectTimeoutMs,
        `Timed out connecting to downstream server "${name}" after ${this.connectTimeoutMs}ms`
      );

      entry.tools = discoveredTools;
      entry.status = {
        name,
        transport: config.transport,
        status: "connected",
        toolCount: discoveredTools.length,
        clients,
      };

      const prevOnClose = transport.onclose;
      transport.onclose = () => {
        prevOnClose?.();
        if (entry.closing || this.entries.get(name) !== entry) {
          return;
        }
        entry.status = {
          name,
          transport: config.transport,
          status: "degraded",
          toolCount: 0,
          clients: [...clients],
          error: entry.lastTransportError ?? "Downstream connection closed unexpectedly",
        };
        entry.tools = [];
        this.rebuildToolRegistry();
      };

      const prevOnError = transport.onerror;
      transport.onerror = (err: Error) => {
        prevOnError?.(err);
        if (entry.closing || this.entries.get(name) !== entry) {
          return;
        }
        const sanitized = sanitizeErrorMessage(err, secrets);
        entry.lastTransportError = sanitized;
        entry.status = {
          name,
          transport: config.transport,
          status: "degraded",
          toolCount: 0,
          clients: [...clients],
          error: sanitized,
        };
        entry.tools = [];
        this.rebuildToolRegistry();
      };

      return entry;
    } catch (err) {
      entry.closing = true;
      await closeClientAndTransport(client, transport);
      entry.client = undefined;
      entry.transport = undefined;
      entry.tools = [];
      entry.status = {
        name,
        transport: config.transport,
        status: "degraded",
        toolCount: 0,
        clients,
        error: sanitizeErrorMessage(err, secrets),
      };
      return entry;
    }
  }

  /**
   * Reconciles active downstream connections with the provided server map.
   * Unchanged servers stay connected; removed or modified servers are closed cleanly.
   */
  async sync(
    servers: Record<string, DownstreamServerConfig>,
    env: NodeJS.ProcessEnv = process.env,
    extraSecretsByServer: Record<string, string[]> = {}
  ): Promise<{ changed: boolean; statuses: DownstreamServerStatus[] }> {
    return this.enqueue(async () => {
      const targetEntries = Object.entries(servers);
      const targetNames = new Set(targetEntries.map(([name]) => name));
      let changed = false;

      // Close and remove servers absent from the new config.
      const removeTasks: Promise<void>[] = [];
      for (const [existingName, existingEntry] of this.entries.entries()) {
        if (!targetNames.has(existingName)) {
          changed = true;
          this.entries.delete(existingName);
          removeTasks.push(this.closeEntry(existingEntry));
        }
      }
      if (removeTasks.length > 0) {
        await Promise.allSettled(removeTasks);
      }

      // Connect added or changed servers in parallel.
      const pendingUpdates: Promise<void>[] = [];
      for (const [name, config] of targetEntries) {
        const remote =
          config.transport === "http" || config.transport === "sse"
            ? resolveRemoteHeaders(config.headers, env, extraSecretsByServer[name] ?? [])
            : undefined;
        const fingerprint = computeServerFingerprint(config, remote);
        const existing = this.entries.get(name);

        if (existing && existing.fingerprint === fingerprint) {
          if (remote && remote.secrets.length > 0) {
            const merged = new Set([...existing.secrets, ...remote.secrets]);
            existing.secrets = Array.from(merged).sort((a, b) => b.length - a.length);
          }
          continue;
        }

        changed = true;
        pendingUpdates.push(
          (async () => {
            if (existing) {
              await this.closeEntry(existing);
            }
            const nextEntry = await this.connectEntry(name, config, fingerprint, remote);
            this.entries.set(name, nextEntry);
          })()
        );
      }

      if (pendingUpdates.length > 0) {
        await Promise.all(pendingUpdates);
      }

      const nextOrder = targetEntries.map(([name]) => name);
      if (
        nextOrder.length !== this.orderedNames.length ||
        nextOrder.some((name, idx) => name !== this.orderedNames[idx])
      ) {
        this.orderedNames = nextOrder;
      }

      this.rebuildToolRegistry();

      return {
        changed,
        statuses: this.getStatuses(),
      };
    });
  }

  /** Lists namespaced tools visible to the specified hub client role. */
  listToolsForClient(client: HubClientRole): NamespacedToolDefinition[] {
    const tools: NamespacedToolDefinition[] = [];
    for (const { definition } of this.toolsByName.values()) {
      if (definition.clients.includes(client)) {
        tools.push(cloneToolDefinition(definition));
      }
    }
    return tools;
  }

  /** Invokes a namespaced downstream tool after verifying client access and server connectivity. */
  async callTool(
    namespacedName: string,
    args: Record<string, unknown>,
    client: HubClientRole
  ): Promise<{ content: unknown[]; isError?: boolean }> {
    const toolEntry = this.toolsByName.get(namespacedName);
    if (!toolEntry) {
      throw new Error(`Unknown downstream tool "${namespacedName}"`);
    }

    const { definition } = toolEntry;
    if (!definition.clients.includes(client)) {
      throw new Error(
        `Access denied: tool "${namespacedName}" is not available for client "${client}"`
      );
    }

    const serverEntry = this.entries.get(definition.serverName);
    if (!serverEntry || serverEntry.status.status !== "connected" || !serverEntry.client) {
      throw new Error(`Downstream server "${definition.serverName}" is not connected`);
    }

    try {
      const result = await serverEntry.client.callTool({
        name: definition.originalName,
        arguments: args,
      });

      if ("content" in result && Array.isArray(result.content)) {
        return {
          content: result.content,
          ...(typeof result.isError === "boolean" ? { isError: result.isError } : {}),
        };
      }

      const serialized =
        typeof result.toolResult === "string"
          ? result.toolResult
          : JSON.stringify(result.toolResult);
      return {
        content: [{ type: "text", text: serialized }],
      };
    } catch (err) {
      throw new Error(sanitizeErrorMessage(err, serverEntry.secrets));
    }
  }

  /** Returns current status snapshots for all configured downstream servers. */
  getStatuses(): DownstreamServerStatus[] {
    const statuses: DownstreamServerStatus[] = [];
    for (const name of this.orderedNames) {
      const entry = this.entries.get(name);
      if (entry) {
        statuses.push(cloneStatus(entry.status));
      }
    }
    return statuses;
  }

  /** Gracefully closes all active downstream clients and transports. */
  async closeAll(): Promise<void> {
    await this.enqueue(async () => {
      const closingTasks = Array.from(this.entries.values(), (entry) =>
        this.closeEntry(entry)
      );
      await Promise.allSettled(closingTasks);
      this.entries.clear();
      this.orderedNames = [];
      this.toolsByName.clear();
    });
  }
}
