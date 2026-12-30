# Thinking Delegation Plugin Routing

The `thinking-delegation` plugin connects **Antigravity.app**, **Gemini.app** (macOS), and pinned **Gemini** / **DeepSeek** Chrome tabs through the **Unified MCP Hub** (`thinking-delegation_thinking-delegation-bridge` running `hub-client.js --client=antigravity`), exposing 4 tools (`web_ai_status`, `web_ai_chats`, `ask_web_ai`, `web_ai_job`), the `thinking-delegation` skill, and the `thinking-delegator` agent.

## Gemini.app-First Routing Matrix

- **Default (`provider: "auto"`, `silent: false`):** Prefers **`gemini_app`** on macOS (`darwin`) when `geminiApp.enabled` is `true` for brainstorming, planning, PM review, research, synthesis, drafting, and macOS native context (Notes, Obsidian, Calendar, Messages).
- **Background / Multi-Model (`silent: true` or `provider: "gemini" | "deepseek"`):** Use `silent: true` for quiet background runs without switching UI focus, or specify `provider: "deepseek"` / `mode: "parallel"` / `mode: "cross_critique"` to route through the Chrome Web Bridge (`gemini.google.com` & `chat.deepseek.com`).
- **Execution in `Antigravity.app`:** Keep code edits, shell commands, builds, tests, git operations, and browser DevTools inside `Antigravity.app`. When `Gemini.app` delegates execution back to Antigravity via `invoke_antigravity`, check or complete queued work via `web_ai_job(action="claim_incoming")` and `web_ai_job(action="submit_result")`.
- **Fallback & Config Reload:** With `allow_fallback: true` (default) and `fallbackToChromeWeb: true`, `provider: "auto"` / `"gemini_app"` falls back to the Chrome `gemini` tab if `Gemini.app` is disabled or fails to trigger. Reload `~/.agy-mcp-hub/unified-mcp.json` anytime with `web_ai_status(action="reload")`.

## Operating Rules

- Use **zero-timer auto-push**: invoke the `thinking-delegator` subagent via `invoke_subagent` when you want to continue working locally and be woken up automatically with the result, or call `ask_web_ai` / `web_ai_job(action="wait")` (never set manual timers or polling loops).
- Pass `workspace_root` whenever working inside a code folder (`auto_task_for_workspace: true` default prepends the local workspace path and switches Chrome Gemini to Task mode), and keep Chrome defaults `gemini_model: "neon"` + `gemini_reasoning: "highest"` (report `modelStatus` honestly). Use `new_chat: false` when continuing an active PM/consultant thread.
- **No-bypass rule:** Never fabricate delegated results if the Hub, `Gemini.app`, or Chrome Extension is unavailable, and never bypass login, CAPTCHA, macOS Automation/Accessibility TCC prompts, `Gemini.app` tool-approval checkpoints ("Always allow"), or Task confirmation checkpoints (`taskCheckpoint: true` / `needs_user_action`)—report them honestly for the user to complete.
