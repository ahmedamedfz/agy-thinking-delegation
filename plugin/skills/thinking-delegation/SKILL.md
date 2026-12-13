---
name: thinking-delegation
description: >
  Delegate research, brainstorming, second-opinion reviews, and zero-token-pass-through
  file reading/editing to the user's logged-in pinned Gemini (gemini.google.com) and
  DeepSeek (chat.deepseek.com) web tabs via the thinking-delegation-bridge MCP server.
---

# Thinking Delegation (Web AI Bridge v0.4.1)

This skill lets Antigravity act as a **token-efficient orchestrator** by delegating reasoning, research, multi-model critique, and file I/O (reading/editing) to external web AI tabs (`gemini` and `deepseek`) running in the user's Chrome browser via the `thinking-delegation-bridge` MCP server.

All capabilities are consolidated into **4 unified MCP tools** so every feature stays active and discoverable in Antigravity:

## Available MCP Tools (4 Unified Tools)

### 1. `web_ai_status` — Status, Tab Control & Telemetry
- `action: "status"` (default): Check Chrome Extension WebSocket connection, pinned tab readiness, and live session telemetry (`metrics`).
- `action: "control"`: Control a provider tab (`provider`, `command`, `mode?`, `enabled?`, `project_name?`):
  - `focus` / `ensure`: Bring tab to foreground (for human-in-the-loop) or ensure it is open & pinned.
  - `stop`: Abort active streaming generation immediately.
  - `reset`: Open a fresh chat explicitly (pass `project_name` on Gemini to open/create a matching Notebook).
  - `set_mode`: Toggle UI modes (`deepthink`, `web_search` on DeepSeek; `thinking`, `deep_research`, `fast` on Gemini).
  - `health`: Deep DOM readiness check (login, CAPTCHA, input availability, streaming state).
- `action: "metrics"`: Inspect or reset delegation telemetry (`metrics_action: "summary" | "recent" | "reset"`, `limit?`), including success rates, latency, and estimated orchestrator tokens offloaded.

### 2. `web_ai_chats` — Conversations, Gemini Notebooks & Recovery
- `provider`: `"gemini" | "deepseek"`
- `action`:
  - `"new_chat"`: Start a fresh thread. On Gemini, pass `project_name` (or `workspace_root`) to automatically open or create a **Notebook** matching the project so chats stay grouped.
  - `"list"`: List recent sidebar chats.
  - `"switch"`: Switch to a specific thread (`chat_id`).
  - `"history"`: Fetch the last `last_n` turns.
  - `"last_response"`: Recover the latest answer directly from DOM after a timeout, or inspect lightweight metadata with `extract_format: "meta"` (`"markdown" | "code" | "json" | "meta"`).

### 3. `ask_web_ai` — Single, Parallel & Cross-Critique Prompting
- `mode`:
  - `"single"` (default): Query one `provider` (`"gemini" | "deepseek"`).
  - `"parallel"`: Query multiple `providers` concurrently (default `["gemini", "deepseek"]`).
  - `"cross_critique"`: Two-stage orchestration inside the MCP server (`drafter` → `critic`, with `critic_instruction` and `include_draft: false` by default) so only the final reviewed output returns to Antigravity.
- Shared options: `prompt`, `new_chat?`, `project_name?`, `workspace_root?`, `file_paths?`, `attach_mode?` (`"inline" | "upload"`), `extract_format?` (`"markdown" | "code" | "json"`), `timeout_seconds?`.

### 4. `web_ai_job` — Async Jobs & Zero-Token-Pass-Through File Editing
- **Async long-running jobs** (e.g. Gemini Deep Research):
  - `action: "start"` (`provider`, `prompt`, `new_chat?`, `project_name?`, `file_paths?`, `attach_mode?`, `workspace_root?`, `extract_format?`)
  - `action: "poll"` (`job_id`)
  - `action: "cancel"` (`job_id`)
- **Zero-token-pass-through file editing:**
  - `action: "edit_files"` (`provider`, `instruction`, `target_files`, `workspace_root`, `context_files?`, `dry_run?`, `allow_create?`, `new_chat?`, `project_name?`, `timeout_seconds?`): Reads target/context files locally (sandboxed to `workspace_root`, secret files blocked), prompts the web AI for strict `SEARCH/REPLACE` (and optional `CREATE_FILE`) blocks, validates atomically, backs up to `.agy-backups/<backupId>/`, writes to disk, and returns only a compact diff summary + `backupId`.
  - `action: "rollback_edit"` (`workspace_root`, `backup_id`): Restore modified files and delete newly created files from `.agy-backups/<backup_id>/`.

## Best Practices

- **Project-Scoped Chats & Notebooks:** Always pass `project_name` (or `workspace_root`) when starting new chats on Gemini (`web_ai_chats`, `ask_web_ai`, `web_ai_job`) so Gemini automatically groups conversations inside a Notebook titled after the current project.
- **Pure Orchestrator Mode:** Use `file_paths` in `ask_web_ai` or `web_ai_job(action="edit_files")` when working with large files so file contents flow directly between disk and the web AI without inflating Antigravity's context window.
- **Safe Edits:** Use `dry_run: true` first for risky refactors, or rely on `web_ai_job(action="rollback_edit", workspace_root, backup_id)` if a build/test fails.
- **Timeout Recovery:** If `ask_web_ai` times out, call `web_ai_chats(provider, action="last_response", extract_format="meta")` before re-sending the prompt.
- **Honest Delegation Reporting:** Always distinguish clearly between actions executed by the delegated web AI vs. locally by Antigravity (e.g., terminal commands always run locally; if `web_ai_job(edit_files)` fails, report the error honestly and never claim a local write was delegated).
- **Handle `needs_user_action` gracefully:** Never bypass login or CAPTCHA. Use `web_ai_status(action="control", provider, command="focus")` if needed and ask the user to complete verification in Chrome.
