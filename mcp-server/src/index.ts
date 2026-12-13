import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ExtensionBridge, type Provider } from "./bridge.js";

const BRIDGE_PORT = Number(process.env.BRIDGE_PORT ?? "47891");
const ALLOW_LOCAL_TEST = process.env.ALLOW_LOCAL_TEST === "1";

const bridge = new ExtensionBridge(BRIDGE_PORT, ALLOW_LOCAL_TEST);

const server = new McpServer({
  name: "thinking-delegation-bridge",
  version: "0.1.0",
});

server.tool(
  "web_ai_status",
  "Check whether the Agy Thinking Delegation Chrome Extension is connected and which pinned web AI tabs (gemini, deepseek) are ready.",
  {},
  async () => {
    const status = await bridge.getStatus();
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(status, null, 2),
        },
      ],
    };
  }
);

server.tool(
  "ask_web_ai",
  "Delegate a question or research prompt to a pinned web AI tab (gemini or deepseek) in the user's logged-in Chrome browser and return only the final Markdown response.",
  {
    provider: z
      .enum(["gemini", "deepseek"])
      .describe("Target web AI provider: 'gemini' (gemini.google.com) or 'deepseek' (chat.deepseek.com)."),
    prompt: z
      .string()
      .min(1)
      .describe("The complete, self-contained question or instruction to send to the web AI."),
    new_chat: z
      .boolean()
      .optional()
      .default(true)
      .describe("Start a fresh chat inside the reused pinned tab (default true). Set false to follow up in the existing thread."),
    timeout_seconds: z
      .number()
      .int()
      .min(15)
      .max(300)
      .optional()
      .default(120)
      .describe("Maximum seconds to wait for the web AI to finish streaming its answer."),
  },
  async ({ provider, prompt, new_chat, timeout_seconds }) => {
    const result = await bridge.ask({
      provider,
      prompt,
      newChat: new_chat,
      timeoutMs: timeout_seconds * 1000,
    });

    if (result.ok && result.text) {
      return {
        content: [
          {
            type: "text",
            text: `## Response from ${provider} (${Math.round((result.durationMs ?? 0) / 1000)}s)\n\n${result.text}`,
          },
        ],
      };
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
          text: `Failed to get response from ${provider}: ${result.reason ?? "Unknown error"}`,
        },
      ],
    };
  }
);

server.tool(
  "ask_multiple_web_ai",
  "Send the same question in parallel to multiple pinned web AI tabs (e.g. both gemini and deepseek) to gather diverse perspectives in a single token-efficient call.",
  {
    providers: z
      .array(z.enum(["gemini", "deepseek"]))
      .min(1)
      .default(["gemini", "deepseek"])
      .describe("List of web AI providers to query in parallel."),
    prompt: z
      .string()
      .min(1)
      .describe("The complete, self-contained question to send to all selected providers."),
    new_chat: z
      .boolean()
      .optional()
      .default(true)
      .describe("Start a fresh chat in each pinned tab (default true)."),
    timeout_seconds: z
      .number()
      .int()
      .min(15)
      .max(300)
      .optional()
      .default(150)
      .describe("Maximum seconds to wait per provider."),
  },
  async ({ providers, prompt, new_chat, timeout_seconds }) => {
    const uniqueProviders = Array.from(new Set(providers)) as Provider[];
    const results = await Promise.all(
      uniqueProviders.map((provider) =>
        bridge.ask({
          provider,
          prompt,
          newChat: new_chat,
          timeoutMs: timeout_seconds * 1000,
        })
      )
    );

    const sections = results.map((res) => {
      const secs = Math.round((res.durationMs ?? 0) / 1000);
      if (res.ok && res.text) {
        return `## ${res.provider.toUpperCase()} (${secs}s)\n\n${res.text}`;
      }
      if (res.status === "needs_user_action") {
        return `## ${res.provider.toUpperCase()} — Action Required\n\n${res.reason ?? "Sign in or complete verification in Chrome, then retry."}`;
      }
      return `## ${res.provider.toUpperCase()} — Error\n\n${res.reason ?? "Unknown error"}`;
    });

    const anyOk = results.some((r) => r.ok);
    return {
      isError: !anyOk,
      content: [
        {
          type: "text",
          text: sections.join("\n\n---\n\n"),
        },
      ],
    };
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
  console.error(`[thinking-delegation-bridge] MCP stdio server ready`);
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
