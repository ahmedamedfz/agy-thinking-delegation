import { randomBytes } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";

export const HubClientRoleSchema = z.enum(["antigravity", "gemini-app"]);
export type HubClientRole = z.infer<typeof HubClientRoleSchema>;

export const TriggerModeSchema = z.enum(["auto", "notify", "disabled"]);
export type TriggerMode = z.infer<typeof TriggerModeSchema>;

const defaultClients = (): HubClientRole[] => ["antigravity", "gemini-app"];

export const StdioDownstreamServerSchema = z
  .object({
    transport: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string()).default({}),
    clients: z.array(HubClientRoleSchema).default(defaultClients),
    enabled: z.boolean().default(true),
  })
  .strict();

export const HttpDownstreamServerSchema = z
  .object({
    transport: z.literal("http"),
    url: z.string().url(),
    headers: z.record(z.string()).default({}),
    clients: z.array(HubClientRoleSchema).default(defaultClients),
    enabled: z.boolean().default(true),
  })
  .strict();

export const SseDownstreamServerSchema = z
  .object({
    transport: z.literal("sse"),
    url: z.string().url(),
    headers: z.record(z.string()).default({}),
    clients: z.array(HubClientRoleSchema).default(defaultClients),
    enabled: z.boolean().default(true),
  })
  .strict();

export const DownstreamServerConfigSchema = z.discriminatedUnion("transport", [
  StdioDownstreamServerSchema,
  HttpDownstreamServerSchema,
  SseDownstreamServerSchema,
]);
export type DownstreamServerConfig = z.infer<typeof DownstreamServerConfigSchema>;

export const HubNetworkConfigSchema = z
  .object({
    port: z.number().int().min(1).max(65535).default(47892),
    chromeBridgePort: z.number().int().min(1).max(65535).default(47891),
  })
  .strict();

export const GeminiAppConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    triggerMode: TriggerModeSchema.default("auto"),
    restoreFocus: z.boolean().default(true),
    restoreFocusDelayMs: z.number().int().min(0).default(600),
    claimTimeoutMs: z.number().int().min(1000).default(60000),
    resultTimeoutMs: z.number().int().min(1000).default(600000),
    fallbackToChromeWeb: z.boolean().default(true),
    overflowToChromeWeb: z.boolean().default(false),
  })
  .strict();

export const AntigravityConfigSchema = z
  .object({
    defaultModel: z.string().min(1).default("flash"),
    autoLaunch: z.boolean().default(true),
    launchTimeoutMs: z.number().int().min(1000).default(20000),
    maxDepth: z.number().int().min(0).default(1),
  })
  .strict();

export const HubConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    hub: HubNetworkConfigSchema.default({}),
    geminiApp: GeminiAppConfigSchema.default({}),
    antigravity: AntigravityConfigSchema.default({}),
    downstreamServers: z.record(DownstreamServerConfigSchema).default({}),
  })
  .strict();

export type HubConfig = z.infer<typeof HubConfigSchema>;

export const DEFAULT_HUB_CONFIG: HubConfig = HubConfigSchema.parse({});

export interface HubPaths {
  dir: string;
  configPath: string;
  tokenPath: string;
  daemonPath: string;
  lockPath: string;
}

export interface LoadHubConfigResult {
  config: HubConfig;
  warnings: string[];
  usedDefaults: boolean;
  interpolatedSecrets: Record<string, string[]>;
}

export interface HubConfigWatcher {
  close: () => void;
}

const ENV_VAR_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Resolves standard hub state and configuration file paths under baseDir (default ~/.agy-mcp-hub). */
export function resolveHubPaths(baseDir?: string): HubPaths {
  let dir = baseDir;
  if (!dir) {
    const homeCandidate = path.join(os.homedir(), ".agy-mcp-hub");
    if (fsSync.existsSync(homeCandidate)) {
      dir = homeCandidate;
    } else {
      try {
        const realHome = os.userInfo().homedir;
        const realCandidate = path.join(realHome, ".agy-mcp-hub");
        dir = fsSync.existsSync(realCandidate) ? realCandidate : homeCandidate;
      } catch {
        dir = homeCandidate;
      }
    }
  }
  return {
    dir,
    configPath: path.join(dir, "unified-mcp.json"),
    tokenPath: path.join(dir, "auth.token"),
    daemonPath: path.join(dir, "daemon.json"),
    lockPath: path.join(dir, "hub.lock"),
  };
}

/**
 * Interpolates `${ENV_VAR}` placeholders in header values without throwing.
 * Unset variables are left unexpanded and recorded in `missingVars`.
 */
export function interpolateHeaders(
  headers: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env
): {
  resolved: Record<string, string>;
  missingVars: string[];
  interpolatedValues: string[];
} {
  const resolved: Record<string, string> = {};
  const missingSet = new Set<string>();
  const secretSet = new Set<string>();

  for (const [key, rawValue] of Object.entries(headers)) {
    const resolvedValue = rawValue.replace(ENV_VAR_PATTERN, (match, varName: string) => {
      const value = env[varName];
      if (value === undefined) {
        missingSet.add(varName);
        return match;
      }
      if (value.length > 0) {
        secretSet.add(value);
      }
      return value;
    });
    resolved[key] = resolvedValue;
    if (resolvedValue !== rawValue && resolvedValue.length >= 4) {
      secretSet.add(resolvedValue);
      const spaceIdx = resolvedValue.indexOf(" ");
      if (spaceIdx > 0) {
        const tokenPart = resolvedValue.slice(spaceIdx + 1).trim();
        if (tokenPart.length >= 4) {
          secretSet.add(tokenPart);
        }
      }
    }
  }

  return {
    resolved,
    missingVars: Array.from(missingSet),
    interpolatedValues: Array.from(secretSet),
  };
}

function defaultResult(warnings: string[]): LoadHubConfigResult {
  return {
    config: structuredClone(DEFAULT_HUB_CONFIG),
    warnings,
    usedDefaults: true,
    interpolatedSecrets: {},
  };
}

/**
 * Loads and validates `unified-mcp.json`.
 * Falls back to `DEFAULT_HUB_CONFIG` on missing/malformed/invalid configs and never leaks resolved secrets in warnings.
 */
export async function loadHubConfig(
  configPath: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<LoadHubConfigResult> {
  let rawText: string;
  try {
    rawText = await fs.readFile(configPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return defaultResult([]);
    }
    const message = err instanceof Error ? err.message : String(err);
    return defaultResult([`Failed to read hub config "${configPath}" (${message}); using defaults.`]);
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return defaultResult([`Malformed JSON in hub config "${configPath}" (${message}); using defaults.`]);
  }

  const parsed = HubConfigSchema.safeParse(rawJson);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    return defaultResult([`Invalid hub config schema in "${configPath}" (${issueSummary}); using defaults.`]);
  }

  const config = parsed.data;
  const warnings: string[] = [];
  const interpolatedSecrets: Record<string, string[]> = {};

  for (const [serverName, server] of Object.entries(config.downstreamServers)) {
    if ((server.transport === "http" || server.transport === "sse") && server.enabled) {
      const { resolved, missingVars, interpolatedValues } = interpolateHeaders(
        server.headers,
        env
      );
      if (interpolatedValues.length > 0) {
        interpolatedSecrets[serverName] = interpolatedValues;
      }
      if (missingVars.length > 0) {
        server.enabled = false;
        warnings.push(
          `Downstream server "${serverName}" disabled due to missing environment variable(s): ${missingVars.join(", ")}.`
        );
      } else {
        server.headers = resolved;
      }
    }
  }

  return {
    config,
    warnings,
    usedDefaults: false,
    interpolatedSecrets,
  };
}

async function ensurePosixTokenMode(tokenPath: string): Promise<void> {
  if (process.platform !== "win32") {
    await fs.chmod(tokenPath, 0o600);
  }
}

/**
 * Reads an existing bearer token from `tokenPath` or creates a new 32-byte hex token with `0600` POSIX permissions.
 */
export async function ensureAuthToken(tokenPath: string): Promise<string> {
  await fs.mkdir(path.dirname(tokenPath), { recursive: true, mode: 0o700 });

  let fileExists = false;
  try {
    const existing = (await fs.readFile(tokenPath, "utf8")).trim();
    fileExists = true;
    if (existing.length > 0) {
      await ensurePosixTokenMode(tokenPath);
      return existing;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const token = randomBytes(32).toString("hex");
  try {
    await fs.writeFile(tokenPath, `${token}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: fileExists ? "w" : "wx",
    });
    await ensurePosixTokenMode(tokenPath);
    return token;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const existing = (await fs.readFile(tokenPath, "utf8")).trim();
      if (existing.length > 0) {
        await ensurePosixTokenMode(tokenPath);
        return existing;
      }
    }
    throw err;
  }
}

/**
 * Watches `configPath`'s directory for changes to `unified-mcp.json`, reloading and passing results to `onReload`.
 */
export function watchHubConfig(
  configPath: string,
  onReload: (result: LoadHubConfigResult) => void | Promise<void>,
  debounceMs = 100
): HubConfigWatcher {
  const dir = path.dirname(configPath);
  const targetName = path.basename(configPath);
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let watcher: FSWatcher | undefined;

  const scheduleReload = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      if (closed) return;
      void loadHubConfig(configPath)
        .then((result) => {
          if (closed) return;
          return onReload(result);
        })
        .catch(() => {
          // loadHubConfig handles expected config errors internally; ignore watcher callback errors.
        });
    }, debounceMs);
    timer.unref?.();
  };

  try {
    watcher = watch(dir, (_eventType, filename) => {
      if (filename === null || filename === targetName) {
        scheduleReload();
      }
    });
    watcher.on("error", () => {
      // Directory missing or removed; keep hub running with last known config.
    });
  } catch {
    // Parent directory does not exist yet; caller can still trigger manual reload.
  }

  return {
    close: () => {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      watcher?.close();
      watcher = undefined;
    },
  };
}
