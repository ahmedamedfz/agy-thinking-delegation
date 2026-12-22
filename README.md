# Agy Thinking Delegation

**Agy Thinking Delegation** (`v0.4.2`) is a complete **Antigravity Plugin + Local MCP Server + Chrome Extension (Manifest V3)** bundle for delegating research, brainstorming, *second opinions*, and sandboxed file reading/editing (*zero-token-pass-through*) to your logged-in, pinned **Gemini** (`gemini.google.com`) and **DeepSeek** (`chat.deepseek.com`) web tabs in your primary browser.

With this architecture, Antigravity acts as a **token-efficient orchestrator**: prompts and large file contexts are processed directly by the Web AI in Chrome, while Antigravity receives only the final Markdown response or a compact diff summary.

---

## Key Features

- **4 Unified MCP Tools**: All capabilities are consolidated into 4 core tools (`web_ai_status`, `web_ai_chats`, `ask_web_ai`, `web_ai_job`) so they stay discoverable and always active in Antigravity.
- **Token-Efficient (Zero-Token-Pass-Through)**:
  - Only final Markdown response text is returned (no screenshots, no raw HTML, and DeepSeek *thinking* blocks are stripped automatically).
  - `file_paths` and `edit_files` read and write files directly between local disk and the Web AI through the MCP server without inflating Antigravity's context window.
- **Single, Parallel & Cross-Critique**: Query a single provider, compare Gemini & DeepSeek in parallel, or run a 2-stage *cross-critique* (`drafter` -> `critic`) inside the MCP server so only the final reviewed output returns.
- **Gemini Task Mode (PM / Consultant / Researcher)**: Supports both **Task** and **Chat** modes on Gemini (`gemini_mode: "preserve" | "task" | "chat"`), preserves `/task` sessions when starting a new task, detects Task-mode progress indicators, uses a longer stability window (`4500ms`) for multi-step workflows, and safely detects human confirmation checkpoints (*Take control* / *Ambil alih* / *Approve* / *Confirm* → `needs_user_action`).
- **Auto-Push Without Timers or Polling (`job_event`)**: The content script monitors response completion with a `MutationObserver` and pushes results straight to the MCP server over WebSocket (`web_ai_job(action="wait")` & `ask_web_ai` on Gemini), so AGY never needs manual timers or polling loops and avoids MV3 >30s callback timeouts.
- **Default Gemini `Neon` + Highest Reasoning (`Tingkat penalaran: Tinggi`)**: Requests `gemini_model: "neon"` and `gemini_reasoning: "highest"` by default (including expanding the *Tingkat penalaran* / *Reasoning level* accordion on the `?hl=id` UI), with honest `modelStatus` reporting.
- **Automatic Workspace Directory → Task Mode**: When `workspace_root` is provided with `new_chat: true` (`auto_task_for_workspace: true`), automatically selects **Task** mode and prepends `[Local Workspace Directory on this machine: <path>]` (when `new_chat: false`, the header is still included without forcing a click on a hidden toggle). `folderLink` is reported honestly because the browser sandbox cannot auto-mount local macOS folders without manual UI selection.
- **Project-Scoped Gemini Notebooks**: Automatically groups Gemini Chat-mode conversations into a Notebook matching the project name (`project_name` / `workspace_root`).
- **Dedicated `thinking-delegator` Agent & Routing Rule**: The plugin bundle includes `agents/thinking-delegator.md` and `rules/AGENTS.md` so Antigravity can easily delegate PM, consultant, and researcher roles (and automatically wake up the parent agent when invoked via `invoke_subagent`).
- **Async Long-Running Jobs**: Supports long-running tasks (e.g. Gemini Deep Research or DeepThink) via `start` -> `wait` / `poll` -> `cancel`.
- **Safe File Editing & Rollback**: Every edit proposed by a Web AI is validated atomically, sandboxed to `workspace_root` (secret files are blocked), backed up automatically to `.agy-backups/<backupId>/`, and can be rolled back at any time.
- **1 Pinned Tab per Provider & Human-in-the-Loop**: Reuses pinned tabs to keep login sessions intact. If a session logs out or hits a CAPTCHA/verification prompt, the extension pauses safely and focuses the tab for manual completion.
- **Session Telemetry**: Tracks request counts, success rate, latency, and estimated orchestrator tokens saved.

---

## Architecture

```text
Antigravity (Agy)
  └── MCP stdio: thinking-delegation-bridge (mcp-server/)
        ├── File Broker (sandboxed disk I/O + .agy-backups/)
        ├── Metrics Tracker (latency & offloaded token telemetry)
        └── Local WebSocket: ws://127.0.0.1:47891
              └── Chrome Extension MV3 (extension/)
                    ├── Pinned Tab: https://gemini.google.com
                    └── Pinned Tab: https://chat.deepseek.com
```

---

## Directory Structure

```text
agy-thinking-delegation/
├── extension/                  # Chrome Extension (Manifest V3)
│   ├── manifest.json
│   ├── background/             # WebSocket client & tab orchestration
│   ├── content/                # Shared DOM helpers & modular adapters (gemini.js, deepseek.js)
│   └── popup/                  # Connection status UI, Open & Pin, and Quick Test
├── mcp-server/                 # Local MCP Server + WebSocket bridge (TypeScript/Node.js)
│   ├── src/
│   │   ├── index.ts            # 4 MCP tool definitions & handlers
│   │   ├── bridge.ts           # WebSocket server & request/event lifecycle
│   │   ├── file-broker.ts      # Sandboxed file reader, SEARCH/REPLACE editor & rollback
│   │   └── metrics.ts          # Session telemetry & token estimation
│   └── test/                   # Unit tests (node --test)
└── plugin/                     # Antigravity Plugin Bundle
    ├── plugin.json
    ├── mcp_config.json         # MCP server configuration for Antigravity
    ├── agents/
    │   └── thinking-delegator.md # Dedicated PM/consultant/researcher delegation agent
    ├── rules/
    │   └── AGENTS.md           # Always-on routing rule
    └── skills/
        └── thinking-delegation/
            └── SKILL.md        # Skill instructions for Antigravity
```

---

## Prerequisites

- **Node.js** `20+` and `npm`
- **Google Chrome** (or a Chromium-based browser such as Edge/Brave)
- Active, signed-in accounts on [Gemini](https://gemini.google.com) and/or [DeepSeek](https://chat.deepseek.com)
- **Google Antigravity** (IDE/CLI)

---

## Installation

### 1. Clone the Repository

```bash
git clone https://github.com/ahmedamedfz/agy-thinking-delegation.git
cd agy-thinking-delegation
```

### 2. Build & Test the MCP Server

```powershell
cd mcp-server
npm install
npm run build
npm test
```

Verify that all unit tests pass (`pass`) and `mcp-server/dist/` is generated.

### 3. Install the Plugin into Antigravity

Copy the contents of `plugin/` into your local Antigravity plugins directory:

- **Windows (PowerShell):**
  ```powershell
  $pluginDir = "$env:USERPROFILE\.gemini\config\plugins\thinking-delegation"
  New-Item -ItemType Directory -Force -Path $pluginDir | Out-Null
  Copy-Item -Recurse -Force .\plugin\* $pluginDir
  ```
- **macOS / Linux:**
  ```bash
  mkdir -p ~/.gemini/config/plugins/thinking-delegation
  cp -r ./plugin/* ~/.gemini/config/plugins/thinking-delegation/
  ```

Then open `~/.gemini/config/plugins/thinking-delegation/mcp_config.json` and update the absolute path to `mcp-server/dist/index.js` on your machine:

```json
{
  "mcpServers": {
    "thinking-delegation-bridge": {
      "command": "node",
      "args": [
        "/PATH/TO/agy-thinking-delegation/mcp-server/dist/index.js"
      ],
      "env": {
        "BRIDGE_PORT": "47891"
      }
    }
  }
}
```

> **Windows note:** Use forward slashes (`/`) or double backslashes (`\\`) in JSON paths, e.g. `C:/Users/name/agy-thinking-delegation/mcp-server/dist/index.js`.

Afterwards, **restart or reload Antigravity** (and confirm **Thinking Delegation (Web AI Bridge)** is enabled in the Plugins Manager).

### 4. Install the Chrome Extension (Load Unpacked)

1. Open `chrome://extensions` in Chrome/Edge.
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select this repository's `extension/` folder.
4. Pin the **Agy Thinking Delegation** icon to your browser toolbar for easy monitoring.

### 5. Set Up Pinned Tabs & Sign In

1. Click the **Agy Thinking Delegation** icon in the Chrome toolbar.
2. Confirm the status indicator shows **Connected** (meaning the extension is connected to the MCP server launched by Antigravity).
3. Click **Open & Pin** for **Gemini** and **DeepSeek**.
4. Sign in manually to your Gemini and DeepSeek accounts in both tabs if not already logged in.

---

## Usage

### Quick Test via Extension Popup

Inside the Chrome extension popup, you can use **Quick Test** to confirm prompt submission and response extraction work on both Gemini and DeepSeek tabs.

### Example Prompts in Antigravity Chat

Once the plugin and extension are connected, use natural language in Antigravity:

1. **Check Bridge Status & Tab Readiness**
   > *"Check web AI bridge status and verify the Gemini and DeepSeek tabs are ready."*

2. **Query a Single Provider (Second Opinion / Research)**
   > *"Ask DeepSeek for its opinion on this state management architecture..."*

3. **Parallel Comparison (Gemini vs DeepSeek)**
   > *"Compare Gemini and DeepSeek in parallel on PostgreSQL vs SQLite tradeoffs for a local app."*

4. **Cross-Critique (Draft + Automated Review)**
   > *"Use cross-critique: ask DeepSeek to draft the API schema, then have Gemini critique and refine it."*

5. **Zero-Token File Analysis & Editing**
   > *"Delegate to Gemini to read `src/app.ts` and add input validation using zero-token file editing (dry run first)."*

6. **Rollback File Changes**
   > *"Rollback the last delegated edit with backup ID `<backup_id>`."*

7. **Long-Running Research Task (Async Job)**
   > *"Enable Deep Research mode on Gemini and start an async job to compare Node.js WebSocket libraries."*

---

## 4 MCP Tools Reference

| Tool | Primary Purpose | Key Actions / Options |
| :--- | :--- | :--- |
| **`web_ai_status`** | Check WebSocket connection, control browser tabs, and inspect telemetry | `action`: `"status"`, `"control"` (`focus`, `ensure`, `stop`, `reset`, `set_mode`, `health`), `"metrics"` (`summary`, `recent`, `reset`) |
| **`web_ai_chats`** | Manage conversations, Gemini Notebooks, and response recovery | `action`: `"new_chat"` (with `project_name`), `"list"`, `"switch"`, `"history"`, `"last_response"` (`markdown`, `code`, `json`, `meta`) |
| **`ask_web_ai`** | Send synchronous prompts (auto-push on Gemini) with optional file attachments | `mode`: `"single"`, `"parallel"`, `"cross_critique"`; options: `gemini_mode` (`preserve` / `task` / `chat`), `gemini_model` (default `"neon"`), `gemini_reasoning` (default `"highest"`), `auto_task_for_workspace` (default `true`), `new_chat` (`false` to continue a PM/consultant thread), `file_paths`, `attach_mode` (`inline` / `upload`), `extract_format` |
| **`web_ai_job`** | Run long-running async jobs (event-driven push) & edit files directly on disk | `action`: `"start"` (supports `gemini_mode`, `gemini_model`, `gemini_reasoning`, `auto_task_for_workspace`), `"wait"` (blocking push with no timers/polling), `"poll"`, `"cancel"`, `"edit_files"` (`dry_run`, `allow_create`), `"rollback_edit"` |

### Supported UI Modes (`set_mode`)
- **DeepSeek:** `deepthink`, `web_search`
- **Gemini:** `task`, `chat`, `thinking`, `deep_research`, `fast`

---

## Security & Limitations

- **Workspace Sandbox:** Both reading (`file_paths`) and editing (`edit_files`) are restricted strictly to files inside `workspace_root`.
- **Secret File Blocking:** Sensitive files such as `.env`, private keys, and credential files are blocked automatically so they are never sent to a Web AI.
- **Automatic Backups:** Every change via `edit_files` saves a copy of the original file under `.agy-backups/<backupId>/` (included in `.gitignore`).
- **No CAPTCHA/Login Bypass:** If a session expires or a human verification challenge appears, the tool returns `needs_user_action` and asks the user to complete it manually in Chrome.

---

## Troubleshooting

- **Extension status shows `Disconnected`:**
  - Verify Antigravity is running and the `thinking-delegation` plugin is enabled.
  - Verify `npm run build` has been run in `mcp-server/` so `mcp-server/dist/index.js` exists.
  - Double-check the absolute path in `~/.gemini/config/plugins/thinking-delegation/mcp_config.json`.
- **Port `47891` is already in use:**
  - Change `BRIDGE_PORT` in `mcp_config.json` and update the WebSocket port in the extension popup accordingly.
- **Request timed out while the Web AI is still typing:**
  - Do not immediately re-send the prompt. Recover the latest response using `web_ai_chats` with `action: "last_response"`.
- **Adapter cannot find input/buttons after a Gemini/DeepSeek UI update:**
  - Refresh the Gemini/DeepSeek tab, or reload the extension at `chrome://extensions`.

---

## Note on Gemini Desktop (`Gemini.app`)

On macOS, `/Applications/Gemini.app` (`com.google.GeminiMacOS`) is a native Swift/AppKit app (not a Chrome/Electron WebView) with no public API/CLI for automated two-way messaging. Therefore, full automation (auto-send, auto-model, auto-push back to AGY, and zero-token file brokering) continues to use the **Chrome Extension Bridge** targeting `gemini.google.com`.

---

## Changelog

### v0.4.2
- **Gemini Task Mode & Agent Bundle**: Added `task`/`chat` mode support, `detectTaskCheckpoint()` (*Take control* / approval → `needs_user_action`), a `4500ms` stability window for multi-step tasks, `plugin/agents/thinking-delegator.md`, and `plugin/rules/AGENTS.md`.
- **Event-Driven Auto-Push (`job_event`)**: Added a `MutationObserver` watcher in the content script that pushes completion/checkpoint events straight to the MCP server over WebSocket (`ask_web_ai` and `web_ai_job(action="wait")`), removing manual timers and polling.
- **Default Gemini `Neon` + Highest Reasoning**: `ensureModelAndReasoning()` targets the **`Gemini Neon`** header button and expands the **`Tingkat penalaran`** accordion to select **`Tinggi` (*Sangat menyeluruh*)**, reporting `modelStatus` honestly.
- **Workspace Directory → Task Mode**: `auto_task_for_workspace: true` switches to `task` mode when `new_chat: true` and prepends the local workspace directory path header without forcing a click on a hidden toggle when `new_chat: false`.
- **Submit Reliability Fix for `?hl=id` UI**: `fillInput()` dispatches `beforeinput` with a Quill `<p>` fallback and verifies submission honestly, returning `debug` metadata if submission fails.

---

## Adding Other Providers (e.g. ChatGPT / Claude)

The extension architecture is modular. To add a new provider:
1. Create a new DOM adapter at `extension/content/adapters/<provider>.js`.
2. Register `host_permissions` and `content_scripts` in `extension/manifest.json`.
3. Add the provider configuration to `PROVIDERS` in `extension/background/service-worker.js`.
4. Add the new provider enum value in `mcp-server/src/index.ts`.
