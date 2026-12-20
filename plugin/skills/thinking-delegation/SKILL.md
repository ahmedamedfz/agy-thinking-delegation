---
name: thinking-delegation
description: >
  Delegate research, brainstorming, second-opinion reviews, and zero-token-pass-through
  file reading/editing to the user's logged-in pinned Gemini (gemini.google.com) and
  DeepSeek (chat.deepseek.com) web tabs via the thinking-delegation-bridge MCP server.
---

# Thinking Delegation (Web AI Bridge v0.4.2)

This skill lets Antigravity act as a **token-efficient orchestrator** by delegating reasoning, research, multi-model critique, and file I/O (reading/editing) to external web AI tabs (`gemini` and `deepseek`) running in the user's Chrome browser via the `thinking-delegation-bridge` MCP server.

All capabilities are consolidated into **4 unified MCP tools** so every feature stays active and discoverable in Antigravity:

## Available MCP Tools (4 Unified Tools)

### 1. `web_ai_status` — Status, Tab Control & Telemetry
- `action: "status"` (default): Check Chrome Extension WebSocket connection, pinned tab readiness, and live session telemetry (`metrics`).
- `action: "control"`: Control a provider tab (`provider`, `command`, `mode?`, `enabled?`, `project_name?`):
  - `focus` / `ensure`: Bring tab to foreground (for human-in-the-loop) or ensure it is open & pinned.
  - `stop`: Abort active streaming generation immediately.
  - `reset`: Open a fresh chat explicitly (pass `project_name` on Gemini to open/create a matching Notebook).
  - `set_mode`: Toggle UI modes (`deepthink`, `web_search` on DeepSeek; `thinking`, `deep_research`, `fast`, `task`, `chat` on Gemini).
  - `health`: Deep DOM readiness check (login, CAPTCHA, `taskCheckpoint`, `geminiMode`, `currentUrl`, input availability, streaming state).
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
- Shared options: `prompt`, `new_chat?` (pass `false` to continue an ongoing PM/consultant/researcher thread), `gemini_mode?` (`"preserve" | "task" | "chat"`), `gemini_model?` (default `"neon"`), `gemini_reasoning?` (default `"highest"`), `auto_task_for_workspace?` (default `true` — switches to `"task"` and prepends the local directory path when `workspace_root` is passed), `project_name?`, `workspace_root?`, `file_paths?`, `attach_mode?` (`"inline" | "upload"`), `extract_format?` (`"markdown" | "code" | "json"`), `timeout_seconds?`.

### 4. `web_ai_job` — Async Jobs (Event-Driven Push) & Zero-Token-Pass-Through File Editing
- **Async long-running jobs** (e.g. Gemini Task mode or Deep Research):
  - `action: "start"` (`provider`, `prompt`, `new_chat?`, `gemini_mode?`, `gemini_model?`, `gemini_reasoning?`, `auto_task_for_workspace?`, `project_name?`, `file_paths?`, `attach_mode?`, `workspace_root?`, `extract_format?`)
  - `action: "wait"` (`job_id`, `timeout_seconds?`) — **blocks on the Chrome Extension's `MutationObserver` WebSocket push event (`job_event`) with zero timers and zero polling loops from AGY.**
  - `action: "poll"` (`job_id`) — manual snapshot fallback (returns `taskCheckpoint: true` with `status: "needs_user_action"` if Gemini Task mode pauses for confirmation or "Take control").
  - `action: "cancel"` (`job_id`) — cancels the content-script watcher and triggers Stop.
- **Zero-token-pass-through file editing:**
  - `action: "edit_files"` (`provider`, `instruction`, `target_files`, `workspace_root`, `context_files?`, `dry_run?`, `allow_create?`, `new_chat?`, `project_name?`, `timeout_seconds?`): Reads target/context files locally (sandboxed to `workspace_root`, secret files blocked), prompts the web AI for strict `SEARCH/REPLACE` (and optional `CREATE_FILE`) blocks, validates atomically, backs up to `.agy-backups/<backupId>/`, writes to disk, and returns only a compact diff summary + `backupId`.
  - `action: "rollback_edit"` (`workspace_root`, `backup_id`): Restore modified files and delete newly created files from `.agy-backups/<backup_id>/`.

## Best Practices

- **PM / Consultant / Researcher Workflow (Gemini Task Mode):**
  - Use `gemini_mode: "task"` (or `web_ai_status(action="control", provider="gemini", command="set_mode", mode="task")`) when using Gemini as a persistent PM, consultant, or multi-step researcher.
  - Default `gemini_mode: "preserve"` keeps the user's current Gemini tab mode without kicking them off `/task`.
  - Pass `new_chat: false` for follow-ups so Gemini retains project/decision context across turns; pass `new_chat: true` with `gemini_mode: "chat"` + `project_name` when you want to start a chat grouped inside a Gemini Notebook.
  - **Zero-timer auto-push back to AGY:** `ask_web_ai` (on Gemini) and `web_ai_job(action="wait")` listen to the Chrome Extension's `MutationObserver` WebSocket push event (`job_event`) directly—never create timers or poll in loops. To keep working locally in parallel while waiting, delegate to the `thinking-delegator` subagent via `invoke_subagent`; Antigravity automatically wakes up when the subagent replies with the pushed result.
  - **Model & reasoning defaults:** `gemini_model: "neon"` and `gemini_reasoning: "highest"` are requested by default (best-effort DOM selection with honest `modelStatus` reporting).
  - **Workspace directory → Task mode:** Always pass `workspace_root` when working inside a code folder. With `auto_task_for_workspace: true` (default), Gemini automatically uses `task` mode and receives the exact local path header `[Local Workspace Directory on this machine: <path>]`. Note honestly that browser sandboxes cannot auto-mount local macOS folders without manual folder selection in the UI.
  - If a Task pauses for user confirmation (`taskCheckpoint: true` / `status: "needs_user_action"`, e.g. "Take control" or approval prompts), focus the tab and ask the user to approve/cancel manually—never bypass or auto-confirm.
- **Project-Scoped Chats & Notebooks:** Always pass `project_name` (or `workspace_root`) when starting new Gemini Chat-mode threads (`web_ai_chats`, `ask_web_ai`, `web_ai_job`) so Gemini groups conversations inside a Notebook titled after the current project.
- **Pure Orchestrator Mode:** Use `file_paths` in `ask_web_ai` or `web_ai_job(action="edit_files")` when working with large files so file contents flow directly between disk and the web AI without inflating Antigravity's context window.
- **Safe Edits:** Use `dry_run: true` first for risky refactors, or rely on `web_ai_job(action="rollback_edit", workspace_root, backup_id)` if a build/test fails.
- **Timeout Recovery:** If `ask_web_ai` times out, call `web_ai_chats(provider, action="last_response", extract_format="meta")` before re-sending the prompt.
- **Honest Delegation Reporting:** Always distinguish clearly between actions executed by the delegated web AI vs. locally by Antigravity (e.g., terminal commands always run locally; if `web_ai_job(edit_files)` fails, report the error honestly and never claim a local write was delegated).
- **Handle `needs_user_action` gracefully:** Never bypass login or CAPTCHA. Use `web_ai_status(action="control", provider, command="focus")` if needed and ask the user to complete verification in Chrome.
