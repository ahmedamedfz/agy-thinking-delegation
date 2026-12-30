---
name: thinking-delegation
description: >
  Unified MCP Hub & bidirectional Gemini.app <-> Antigravity.app + Chrome Web Bridge.
  Prefers Gemini.app on macOS for brainstorming, planning, PM review, research, synthesis,
  drafting, and macOS context; supports silent/parallel/cross-critique routing to pinned
  Chrome Gemini and DeepSeek tabs, zero-token-pass-through file editing, and incoming
  Gemini.app -> Antigravity.app execution handoffs.
---

# Thinking Delegation (Unified MCP Hub v0.5.0-wip)

This skill connects **Antigravity.app** (local code/IDE executor) with **Gemini.app** (macOS desktop app) and pinned Chrome web AI tabs (`gemini.google.com` and `chat.deepseek.com`) through the **Unified MCP Hub** (`hub-client.js --client=antigravity` / `--client=gemini-app`), plus shared downstream MCP servers.

## Gemini.app-First Routing Matrix

| Task Type | Tool / Parameters | Target |
| :--- | :--- | :--- |
| Brainstorming, planning, PM review, research, synthesis, drafting, macOS native context (Notes/Obsidian/Calendar/Messages) | `ask_web_ai(provider="auto")` or `web_ai_job(action="start", provider="auto")` | **`Gemini.app`** (default on macOS when `geminiApp.enabled: true` and `silent: false`) |
| Quiet background execution (no macOS UI focus switch) | `ask_web_ai(..., silent=true)` or `provider="gemini"` | **Chrome Web Bridge (`gemini`)** |
| Second opinion, multi-model comparison, cross-critique | `ask_web_ai(provider="deepseek")` or `mode="parallel" \| "cross_critique"` | **Chrome Web Bridge (`gemini` / `deepseek`)** |
| Code edits, shell commands, builds, tests, git, browser DevTools | Local Antigravity tools (or `web_ai_job(action="claim_incoming" / "submit_result")` for `Gemini.app -> Antigravity.app` jobs) | **Antigravity.app** |

## Available MCP Tools (4 Per Client)

### Antigravity.app Client (`--client=antigravity`)

#### 1. `web_ai_status` — Hub Health, Tab Control, Telemetry & Config Reload
- `action: "status"` (default): Returns Hub port, `geminiApp` (`enabled`, `installed`, `triggerMode`, `fallbackToChromeWeb`, `overflowToChromeWeb`, `pendingJobs`), `antigravity` (`hasActiveSession`, `hasConversationService`, `pendingIncomingJobs`), `downstream` server statuses, `configWarnings`, Chrome Extension connection status, and `metrics`.
- `action: "reload"`: Reloads `~/.agy-mcp-hub/unified-mcp.json` and syncs downstream MCP servers immediately.
- `action: "control"`: Controls a Chrome provider tab (`provider: "gemini" | "deepseek"`, `command: "focus" | "ensure" | "stop" | "reset" | "set_mode" | "health"`, `mode?`, `enabled?`, `project_name?`).
  - Supported `set_mode` modes: `deepthink`, `web_search` (DeepSeek); `thinking`, `deep_research`, `fast`, `task`, `chat` (Gemini).
- `action: "metrics"`: Inspect or reset delegation telemetry (`metrics_action: "summary" | "recent" | "reset"`, `limit?`).

#### 2. `web_ai_chats` — Chrome Conversations, Gemini Notebooks & Recovery
- `provider`: `"gemini" | "deepseek"`
- `action`: `"new_chat"` (pass `project_name` or `workspace_root` to group inside a Gemini Notebook), `"list"`, `"switch"` (`chat_id`), `"history"` (`last_n`), `"last_response"` (`extract_format`: `"markdown" | "code" | "json" | "meta"`).

#### 3. `ask_web_ai` — Single, Parallel & Cross-Critique Prompting
- `mode`: `"single"` (default), `"parallel"`, `"cross_critique"` (`drafter`, `critic`, `critic_instruction`, `include_draft: false`).
- `provider`: `"auto"` (default — routes to `gemini_app` on macOS when `geminiApp.enabled: true` and `silent: false`), `"gemini_app"`, `"gemini"`, or `"deepseek"`.
- `silent`: default `false`. Set `true` to bypass `Gemini.app` UI automation and use the Chrome Web Bridge.
- `allow_fallback`: default `true`. Falls back to Chrome `gemini` if `Gemini.app` is disabled, unsupported, or fails to trigger (when `fallbackToChromeWeb: true`).
- Shared options: `prompt`, `new_chat?` (`false` continues an active thread), `gemini_mode?` (`"preserve" | "task" | "chat"`), `gemini_model?` (default `"neon"`), `gemini_reasoning?` (default `"highest"`), `auto_task_for_workspace?` (default `true`), `project_name?`, `workspace_root?`, `file_paths?`, `attach_mode?` (`"inline" | "upload"`), `extract_format?` (`"markdown" | "code" | "json"`), `timeout_seconds?` (15–300, default 120).

#### 4. `web_ai_job` — Async Jobs, Zero-Token File Editing & Incoming Handshakes
- **Async jobs:**
  - `action: "start"` (`provider: "auto" | "gemini_app" | "gemini" | "deepseek"`, `prompt`, `silent?`, `allow_fallback?`, plus `ask_web_ai` dispatch options).
  - `action: "wait"` (`job_id`, `timeout_seconds?` 15–300, default 180) — blocks on completion push (`JobBroker` for `gemini_app`, `MutationObserver` `job_event` for Chrome) with zero timers or polling loops.
  - `action: "poll"` (`job_id`) — non-blocking snapshot status check.
  - `action: "cancel"` (`job_id`) — cancels pending/running job.
- **Zero-token-pass-through file editing:**
  - `action: "edit_files"` (`instruction` / `prompt`, `target_files`, `workspace_root`, `provider?` default `"auto"`, `silent?`, `allow_fallback?`, `context_files?`, `dry_run?`, `allow_create?`, `new_chat?`, `project_name?`, `timeout_seconds?`): Reads files locally (sandboxed to `workspace_root`, secrets blocked), obtains strict `SEARCH/REPLACE` / `CREATE_FILE` blocks from the delegated AI, validates atomically, backs up to `.agy-backups/<backupId>/`, writes to disk, and returns a compact diff + `backupId`.
  - `action: "rollback_edit"` (`workspace_root`, `backup_id`): Restores backed-up files and deletes newly created files.
- **Incoming `Gemini.app -> Antigravity.app` handoffs (Flow B):**
  - `action: "claim_incoming"` (`job_id?`): Claims a queued incoming job from `Gemini.app` (used when `ConversationService` credentials are unavailable and the job entered `queued_manual`).
  - `action: "submit_result"` (`job_id`, `status?`: `"completed" | "needs_user_action" | "error"`, `markdown?`, `edits?`, `reason?`): Submits the final result back to `Gemini.app` for a claimed/running `to_antigravity` job.

### Gemini.app Client (`--client=gemini-app`)

1. `hub_status` (`action`: `"status" | "reload" | "job_status"`, `job_id?`)
2. `hub_claim_job` (`job_id?`) — Retrieves full prompt, `workspaceRoot`, and staged attachments for an Antigravity-dispatched job.
3. `hub_submit_result` (`job_id`, `status?`, `markdown?`, `edits?`, `reason?`, `notes?`) — Returns completed output or edit blocks to Antigravity.
4. `invoke_antigravity` (`prompt`, `workspace_root?`, `project_id?`, `model?`, `wait?` default `true`, `parent_job_id?`, `title?`) — Launches or calls `Antigravity.app` to perform coding, builds, tests, or git tasks.

## Configuration & Trigger Modes (`~/.agy-mcp-hub/unified-mcp.json`)

- **Approach 1 (`geminiApp.triggerMode: "auto"`, default):** Hands-free UI trigger into `Gemini.app` (saves/restores pasteboard around `pbcopy` + Cmd+V + Return, optionally restores prior app focus after `restoreFocusDelayMs: 600`). Requires macOS Automation (`System Events` + `Gemini`) & Accessibility permissions and clicking **Always allow** on `Gemini.app` MCP tools once.
- **Approach 2 (`geminiApp.triggerMode: "disabled"`):** Disables macOS UI automation completely while keeping the Unified Hub, downstream MCP sharing, `invoke_antigravity`, and Chrome Web Bridge fallback (`fallbackToChromeWeb: true`) active. (`"notify"` displays a macOS notification instead of pasting.)

## Best Practices & Safety

- **Zero-timer auto-push:** Delegate via `invoke_subagent(thinking-delegator)` to keep working locally while waiting, or call `ask_web_ai` / `web_ai_job(action="wait")` directly. Never use manual sleep timers or polling loops.
- **No-bypass rule:** Never bypass login, CAPTCHA, macOS TCC Automation/Accessibility permissions (`needs_user_action`), `Gemini.app` tool-approval prompts, or Chrome Task checkpoints (`taskCheckpoint: true`). Report `needs_user_action` honestly so the user can approve in the UI.
- **Honest reporting:** Distinguish delegated output from local verification. If a Chrome `ask_web_ai` request times out, check `web_ai_chats(provider, action="last_response", extract_format="meta")` before retrying.
