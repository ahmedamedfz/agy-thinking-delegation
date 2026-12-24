#!/usr/bin/env node
import { runHubClient } from "./hub-client.js";
import type { HubClientRole } from "./hub-config.js";

function resolveClientRole(argv: string[]): HubClientRole {
  for (const arg of argv) {
    if (arg.startsWith("--client=")) {
      const value = arg.slice("--client=".length).trim();
      if (value === "antigravity" || value === "gemini-app") {
        return value;
      }
      throw new Error(
        `Invalid --client value "${value}". Expected "antigravity" or "gemini-app".`
      );
    }
  }
  return "antigravity";
}

function resolveBaseDir(argv: string[]): string | undefined {
  for (const arg of argv) {
    if (arg.startsWith("--base-dir=")) {
      return arg.slice("--base-dir=".length).trim() || undefined;
    }
  }
  return process.env.HUB_BASE_DIR || undefined;
}

const argv = process.argv.slice(2);
runHubClient({
  client: resolveClientRole(argv),
  baseDir: resolveBaseDir(argv),
}).catch((err) => {
  console.error("[thinking-delegation-bridge] Fatal error:", err);
  process.exit(1);
});
