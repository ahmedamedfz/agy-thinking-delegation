# Agy Thinking Delegation

**Agy Thinking Delegation** (`v0.5.7`) is a **Unified Local MCP Hub + Bidirectional `Gemini.app ⇄ Antigravity.app` Bridge + Chrome Extension (Manifest V3)** bundle.

It connects **Antigravity.app** (your local coding/IDE executor), **Gemini.app** (the native macOS Gemini desktop app), and pinned **Gemini** (`gemini.google.com`) / **DeepSeek** (`chat.deepseek.com`) Chrome tabs through a single authenticated loopback daemon (`agy-mcp-hub`), while sharing downstream MCP servers across both desktop clients.

---

## Key Features

- **Unified Singleton MCP Hub (`agy-mcp-hub`)**:
  - `hub-client.js --client=antigravity` and `hub-client.js --client=gemini-app` auto-start or attach to a single local daemon (`127.0.0.1:47892`, bearer-token protected via `~/.agy-mcp-hub/auth.token`).
  - Shares configured `downstreamServers` (stdio, HTTP, SSE) across `Antigravity.app` and `Gemini.app` with per-client ACL filtering (`clients: ["antigravity", "gemini-app"]`), `${ENV_VAR}` header interpolation, and automatic hot-reload of `~/.agy-mcp-hub/unified-mcp.json`.
- **Gemini.app-First Routing on macOS (`provider: "auto"`)**:
  - Routes brainstorming, planning, PM review, research, synthesis, drafting, and macOS native context to **`Gemini.app`** by default (`silent: false`), keeping code edits, builds, tests, git, and browser DevTools in **`Antigravity.app`**.
  - Set `silent: true` for quiet background runs without switching UI focus, or use `provider: "gemini" | "deepseek"` / `mode: "parallel"` / `mode: "cross_critique"` to route through Chrome tabs.
- **Bidirectional Delegation**:
  - **Flow A (`Antigravity.app → Gemini.app`):** Antigravity queues the full prompt and workspace context in the Hub (`JobBroker`), triggers `Gemini.app` in **Task** mode with a tiny opaque job pointer (preserving plain-text clipboard contents via `pbpaste`/`pbcopy`, automatically selecting a matching pre-approved folder from the **Folders** dropdown when `workspace_root` or the active session workspace is available to avoid repeated approval prompts on `new_chat`, and restoring focus), and `Gemini.app` pulls the full payload via `hub_claim_job` and returns results via `hub_submit_result`.
  - **Flow B (`Gemini.app → Antigravity.app`):** `Gemini.app` calls `invoke_antigravity`, which launches `Antigravity.app` if offline (macOS), creates an Antigravity conversation via local `ConversationService`, and returns the result via `web_ai_job(action="submit_result")` (with a `RUN_STATE_IDLE` safety net and a `queued_manual` / `claim_incoming` fallback if credentials are absent).
- **4 Focused Hub Tools per Client**:
  - **Antigravity.app:** `web_ai_status`, `web_ai_chats`, `ask_web_ai`, `web_ai_job`
  - **Gemini.app:** `hub_status`, `hub_claim_job`, `hub_submit_result`, `invoke_antigravity`
- **Chrome Web Bridge & Zero-Token-Pass-Through File Editing**:
  - Supports Gemini **Task** and **Chat/Notebook** modes (`gemini_mode`, `gemini_model: "neon"`, `gemini_reasoning: "highest"`, `auto_task_for_workspace`), event-driven `MutationObserver` push (`job_event`), DeepSeek `deepthink` / `web_search`, parallel comparison, and `cross_critique`.
  - `file_paths` and `web_ai_job(action="edit_files")` keep large file payloads out of Antigravity's context window, sandboxed to `workspace_root`, with secret-file blocking and `.agy-backups/<backupId>/` rollback.

---

## Architecture

```text
Antigravity.app                         Gemini.app (macOS)
  │ stdio (hub-client.js                  │ stdio (hub-client.js
  │   --client=antigravity)               │   --client=gemini-app)
  └───────────────┐       ┌───────────────┘
                  ▼       ▼   ws://127.0.0.1:47892 (Bearer auth.token)
         ┌───────────────────────────────────────────────┐
         │       Singleton Hub Daemon (agy-mcp-hub)      │
         │  ~/.agy-mcp-hub/unified-mcp.json (hot-reload) │
         ├───────────────────────────────────────────────┤
         │  • JobBroker (Flow A & Flow B state machine)  │
         │  • GeminiAppTrigger (Approach 1 / Approach 2) │
         │  • AntigravityInvoker (ConversationService)   │
         │  • DownstreamPool (shared stdio/HTTP/SSE MCP) │
         │  • FileBroker + MetricsTracker                │
         └───────────────────────┬───────────────────────┘
                                 │ ws://127.0.0.1:47891
                                 ▼
                    Chrome Extension MV3 (extension/)
                      ├── Pinned Tab: https://gemini.google.com
                      └── Pinned Tab: https://chat.deepseek.com
```

---

## Gemini.app-First Routing Matrix

| Task Type | Tool / Parameter | Target |
| :--- | :--- | :--- |
| Brainstorming, planning, PM review, research, synthesis, drafting, macOS context | `ask_web_ai(provider="auto")` / `web_ai_job(action="start", provider="auto")` | **`Gemini.app`** (macOS default when `silent: false`) |
| Quiet background delegation (no UI focus change) | `ask_web_ai(..., silent=true)` or `provider="gemini"` | **Chrome Web Bridge (`gemini`)** |
| Second opinion, parallel comparison, cross-critique | `provider="deepseek"` or `mode="parallel"` / `"cross_critique"` | **Chrome Web Bridge (`gemini` / `deepseek`)** |
| Coding, shell commands, builds, tests, git, browser DevTools | Local Antigravity tools (or `invoke_antigravity` from `Gemini.app`) | **`Antigravity.app`** |

---

## Directory Structure

```text
agy-thinking-delegation/
├── extension/                  # Chrome Extension (Manifest V3)
│   ├── manifest.json
│   ├── background/             # WebSocket client & tab orchestration
│   ├── content/                # Shared DOM helpers & modular adapters (gemini.js, deepseek.js)
│   └── popup/                  # Connection status UI, Open & Pin, and Quick Test
├── mcp-server/                 # Unified MCP Hub Daemon, Clients & Bridges (TypeScript/Node.js)
│   ├── src/
│   │   ├── hub-daemon.ts       # Singleton daemon (HTTP /health + WS RPC + tool routing)
│   │   ├── hub-client.ts       # Thin stdio MCP client (--client=antigravity | --client=gemini-app)
│   │   ├── hub-config.ts       # ~/.agy-mcp-hub/unified-mcp.json loader, schema & fs.watch
│   │   ├── downstream-pool.ts  # Shared downstream MCP servers (stdio/HTTP/SSE) + ACLs
│   │   ├── job-broker.ts       # Bidirectional JobBroker (Flow A & Flow B)
│   │   ├── gemini-app-trigger.ts # macOS Approach 1/2 UI trigger + clipboard/focus hygiene
│   │   ├── antigravity-invoker.ts # ConversationService invoker + RUN_STATE_IDLE safety net
│   │   ├── bridge.ts           # Chrome Extension WebSocket bridge (127.0.0.1:47891)
│   │   ├── file-broker.ts      # Sandboxed file reader, SEARCH/REPLACE editor & rollback
│   │   ├── metrics.ts          # Session telemetry & token estimation
│   │   └── index.ts            # Thin compatibility entrypoint delegating to runHubClient()
│   └── test/                   # Unit & E2E tests (node --test)
└── plugin/                     # Antigravity Plugin Bundle
    ├── plugin.json
    ├── mcp_config.json         # Hub client configuration (--client=antigravity)
    ├── agents/
    │   └── thinking-delegator.md # Dedicated PM/consultant/researcher delegation agent
    ├── rules/
    │   └── AGENTS.md           # Always-on Gemini.app-first routing rule
    └── skills/
        └── thinking-delegation/
            └── SKILL.md        # Skill instructions for Antigravity
```

---

## Prerequisites

- **Node.js** `20+` and `npm`
- **macOS** for `Gemini.app` (`com.google.GeminiMacOS`) bidirectional integration (Chrome Web Bridge works on macOS, Windows, and Linux)
- **Google Chrome** (or Chromium-based browser) with signed-in [Gemini](https://gemini.google.com) and/or [DeepSeek](https://chat.deepseek.com) accounts
- **Google Antigravity** (IDE/CLI) and **Gemini.app** (optional on macOS)

---

## Installation & Setup

### 1. Clone & Build the MCP Hub

```bash
git clone https://github.com/ahmedamedfz/agy-thinking-delegation.git
cd agy-thinking-delegation/mcp-server
npm install
npm run build
npm test
```

Verify that all unit and E2E tests pass and `mcp-server/dist/hub-client.js` + `mcp-server/dist/hub-daemon.js` are built.

### 2. Install the Plugin into Antigravity.app

Copy `plugin/` into your local Antigravity plugins directory:

- **macOS / Linux:**
  ```bash
  mkdir -p ~/.gemini/config/plugins/thinking-delegation
  cp -r ./plugin/* ~/.gemini/config/plugins/thinking-delegation/
  ```
- **Windows (PowerShell):**
  ```powershell
  $pluginDir = "$env:USERPROFILE\.gemini\config\plugins\thinking-delegation"
  New-Item -ItemType Directory -Force -Path $pluginDir | Out-Null
  Copy-Item -Recurse -Force .\plugin\* $pluginDir
  ```

Open `~/.gemini/config/plugins/thinking-delegation/mcp_config.json` and replace `/PATH/TO/agy-thinking-delegation` with the absolute path on your machine:

```json
{
  "mcpServers": {
    "thinking-delegation-bridge": {
      "command": "node",
      "args": [
        "/PATH/TO/agy-thinking-delegation/mcp-server/dist/hub-client.js",
        "--client=antigravity"
      ],
      "env": {
        "BRIDGE_PORT": "47891"
      }
    }
  }
}
```

Restart or reload Antigravity and confirm **Thinking Delegation (Unified MCP Hub)** is enabled in the Plugins Manager.

### 3. Register the Hub in `Gemini.app` (macOS)

1. Open **Gemini.app** → **Connected Apps** / **Settings** → **Connect to an MCP server**, and select the **`Local MCP`** tab.
2. Fill in the dialog fields:
   - **Name:** `Agy MCP Hub` *(or any label you prefer)*
   - **Description:** `Unified MCP Hub and bidirectional bridge to Antigravity.app`
   - **Command** *(single command line — `Gemini.app` has no separate Arguments field)*:
     ```text
     node /PATH/TO/agy-thinking-delegation/mcp-server/dist/hub-client.js --client=gemini-app
     ```
     *(Tip: if `Gemini.app` launches with a minimal `PATH`, replace `node` with the full path printed by `which node`, e.g. `/opt/homebrew/bin/node /PATH/TO/.../hub-client.js --client=gemini-app`.)*
   - **Allow full file access:** **Check this box.** By default `Gemini.app` restricts local MCP servers to connected folders only; full file access is required so `hub-client.js` can read `~/.agy-mcp-hub/auth.token`, `~/.agy-mcp-hub/daemon.json`, and `~/.agy-mcp-hub/unified-mcp.json`, and auto-start `hub-daemon.js`.
   > **Note:** `Gemini.app` spawns local MCP servers with `cwd: /private/tmp`. `hub-client.js` resolves its sibling `hub-daemon.js` via `import.meta.url`, so always use the absolute path to `hub-client.js`.
3. Click **`Next`** to save and connect the server.
4. On the first tool invocation inside `Gemini.app` (for example, ask Gemini to run `hub_status`), click **`Always allow`** on the approval prompt so hands-free Approach 1 execution works without repeated prompts.

### 4. Grant macOS Automation & Accessibility Permissions (for Approach 1)

By default (`geminiApp.triggerMode: "auto"`), `agy-mcp-hub` switches `Gemini.app` to **Task** mode, selects the best-matching previously approved local folder from the **Folders** dropdown when `workspace_root` (or the active Antigravity session workspace) is provided—skipping if a folder is already attached and dismissing with Escape if no pre-approved folder matches without ever clicking **`Add new folder…`**—then sends a tiny single-line pointer (`[AGY-HUB job:<id>] ...`) via `osascript` / `System Events`, preserves plain-text clipboard contents via `pbpaste`/`pbcopy`, and restores focus to your previous app.

1. When macOS prompts for permission to control **System Events** and **Gemini**, click **Allow**.
2. Also verify **System Settings → Privacy & Security**:
   - **Automation:** Allow your host app / terminal / Node runtime to control **System Events** and **Gemini**.
   - **Accessibility:** Enable access for your host app / terminal / Node runtime so keystroke paste (`Cmd+V` / `Return`) is permitted.
3. If TCC permissions are missing, the Hub returns `status: "needs_user_action"` (mapping errors `-1712`, `-1743`, `-1719`, `-1002`) with exact guidance rather than bypassing security checks.

### 5. Install the Chrome Extension (for Chrome Web Bridge / Fallback / DeepSeek)

1. Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked** on `extension/`.
2. Pin the **Agy Thinking Delegation** toolbar icon, verify it shows **Connected**, and click **Open & Pin** for **Gemini** and **DeepSeek**.
3. Sign in manually to both tabs.

---

## Hub Configuration (`~/.agy-mcp-hub/unified-mcp.json`)

The Hub reads `~/.agy-mcp-hub/unified-mcp.json` on startup, watches it for live changes, and supports manual reload via `web_ai_status(action="reload")` or `hub_status(action="reload")`. If the file is missing, safe defaults are used automatically.

```json
{
  "version": 1,
  "hub": {
    "port": 47892,
    "chromeBridgePort": 47891
  },
  "geminiApp": {
    "enabled": true,
    "triggerMode": "auto",
    "restoreFocus": true,
    "restoreFocusDelayMs": 600,
    "claimTimeoutMs": 60000,
    "resultTimeoutMs": 600000,
    "fallbackToChromeWeb": true,
    "overflowToChromeWeb": false
  },
  "antigravity": {
    "defaultModel": "flash",
    "autoLaunch": true,
    "launchTimeoutMs": 20000,
    "maxDepth": 1
  },
  "downstreamServers": {
    "context7": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@upstash/context7-mcp"],
      "clients": ["antigravity", "gemini-app"],
      "enabled": true
    },
    "remote-docs": {
      "transport": "http",
      "url": "https://example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${REMOTE_MCP_TOKEN}"
      },
      "clients": ["antigravity"],
      "enabled": true
    }
  }
}
```

### Toggling Approach 1 (`"auto"`) vs. Approach 2 (`"disabled"`)

| Setting (`geminiApp.triggerMode`) | Behavior | When to Use |
| :--- | :--- | :--- |
| **`"auto"`** *(Approach 1, default)* | Saves clipboard, pastes `[AGY-HUB job:<id>]` into `Gemini.app`, restores clipboard immediately, and restores previous app focus (`restoreFocus: true`). | Hands-free `Antigravity.app → Gemini.app` orchestration on macOS. |
| **`"notify"`** | Displays a macOS desktop notification with the `job_id` so you can trigger `hub_claim_job` manually in `Gemini.app`. | Semi-manual control without keystroke injection. |
| **`"disabled"`** *(Approach 2)* | Disables macOS UI triggering completely. `provider: "auto"` falls back cleanly to Chrome Web Bridge when `fallbackToChromeWeb: true` and `allow_fallback: true`. | No Accessibility/Automation permissions or headless preference, while keeping shared downstream MCP servers, `invoke_antigravity` (`Gemini.app → Antigravity.app`), and Chrome Web Bridge active. |

To switch to Approach 2 cleanly:
1. Set `"geminiApp": { "triggerMode": "disabled" }` in `~/.agy-mcp-hub/unified-mcp.json` (or `"enabled": false` to skip `gemini_app` routing altogether).
2. The Hub watches the file automatically, or call `web_ai_status(action="reload")` / `hub_status(action="reload")`.

### Downstream MCP Server Sharing

- Transports supported: `"stdio"`, `"http"`, and `"sse"` (tools are namespaced as `<serverName>__<toolName>`).
- `${ENV_VAR}` placeholders in HTTP/SSE `headers` are interpolated from the daemon environment; if a variable is unset, that downstream server is disabled cleanly with a warning (never leaking secrets).
- `clients` controls visibility per client (`["antigravity", "gemini-app"]` by default).

---

## Hub Tools Reference

### Antigravity.app Tools (`--client=antigravity`)

| Tool | Primary Purpose | Key Actions / Options |
| :--- | :--- | :--- |
| **`web_ai_status`** | Inspect Hub/app/downstream/Chrome health, control tabs, inspect metrics, or reload config | `action`: `"status"`, `"control"` (`focus`, `ensure`, `stop`, `reset`, `set_mode`, `health`), `"metrics"` (`summary`, `recent`, `reset`), `"reload"` |
| **`web_ai_chats`** | Manage Chrome chats, Gemini Notebooks, and response recovery | `provider`: `"gemini" \| "deepseek"`; `action`: `"new_chat"` (with `project_name`), `"list"`, `"switch"`, `"history"`, `"last_response"` (`markdown`, `code`, `json`, `meta`) |
| **`ask_web_ai`** | Prompt `Gemini.app` (default on macOS) or Chrome Web AI tabs | `mode`: `"single"`, `"parallel"`, `"cross_critique"`; `provider`: `"auto" \| "gemini_app" \| "gemini" \| "deepseek"`; `silent`, `allow_fallback`, `gemini_mode`, `gemini_model`, `gemini_reasoning`, `auto_task_for_workspace`, `new_chat`, `file_paths`, `attach_mode`, `extract_format` |
| **`web_ai_job`** | Async jobs, zero-token file editing, and incoming `Gemini.app → Antigravity.app` handoffs | `action`: `"start"`, `"wait"`, `"poll"`, `"cancel"`, `"edit_files"` (`dry_run`, `allow_create`), `"rollback_edit"`, `"claim_incoming"`, `"submit_result"` |

### Gemini.app Tools (`--client=gemini-app`)

| Tool | Primary Purpose | Key Arguments |
| :--- | :--- | :--- |
| **`hub_status`** | Check Hub/Antigravity/Chrome/downstream status, reload config, or inspect a job | `action`: `"status"`, `"reload"`, `"job_status"` (`job_id`) |
| **`hub_claim_job`** | Pull the full prompt, `workspaceRoot`, and attachments for a queued job | `job_id?` (optional; claims next pending job if omitted) |
| **`hub_submit_result`** | Return final Markdown, edit blocks, or status back to Antigravity | `job_id`, `status?` (`"completed" \| "needs_user_action" \| "error"`), `markdown?`, `edits?`, `reason?`, `notes?` |
| **`invoke_antigravity`** | Delegate coding, shell, test, or IDE execution to `Antigravity.app` | `prompt`, `workspace_root?`, `project_id?`, `model?`, `wait?` (`true`), `parent_job_id?`, `title?` |

---

## Security & Limitations

- **Loopback Token Auth:** Hub HTTP (`/health`) and WebSocket (`/client`) endpoints bind strictly to `127.0.0.1` and require the 32-byte bearer token stored in `~/.agy-mcp-hub/auth.token` (`0600` permissions).
- **Zero-Secret Triggering:** `GeminiAppTrigger` only pastes an opaque `[AGY-HUB job:<id>]` pointer—never prompts, tokens, or file contents—and restores plain-text clipboard contents via `pbpaste`/`pbcopy` before restoring window focus.
- **Workspace Sandbox & Secret Blocking:** `file_paths` and `edit_files` are restricted strictly to `workspace_root`, block `.env` / private key / credential files, and save backups in `.agy-backups/<backupId>/`.
- **Recursion Guard:** `antigravity.maxDepth` (default `1`) prevents infinite `Antigravity ⇄ Gemini.app` invocation loops (`recursion_blocked`).
- **No Checkpoint Bypass:** Login, CAPTCHA, macOS TCC Automation/Accessibility permissions, `Gemini.app` tool-approval prompts, and Chrome Task checkpoints return `needs_user_action` for manual user completion.

---

## Troubleshooting

- **`Gemini.app` fails to start or connect to `Agy MCP Hub`:**
  - Verify the single **Command** field uses the absolute path to `hub-client.js` (and full path from `which node` if `node` is not in the GUI `PATH`), includes `--client=gemini-app`, and has **Allow full file access** checked so the client can read `~/.agy-mcp-hub/`.
- **`Gemini.app` trigger fails with `needs_user_action` (`-1712`, `-1743`, `-1719`, or `-1002`):**
  - Grant **Automation** (`System Events` and `Gemini`) and **Accessibility** permissions in **System Settings → Privacy & Security**, or switch `geminiApp.triggerMode` to `"disabled"` in `~/.agy-mcp-hub/unified-mcp.json` (Approach 2).
- **`Gemini.app` asks for confirmation on every `hub_*` tool call:**
  - Click **Always allow** on the `Gemini.app` MCP approval prompt for `hub_status`, `hub_claim_job`, `hub_submit_result`, and `invoke_antigravity`.
- **`invoke_antigravity` returns `queued_manual`:**
  - The connected Antigravity MCP child process did not receive `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`. Inside `Antigravity.app`, run `web_ai_job(action="claim_incoming")` and complete it via `web_ai_job(action="submit_result")`.
- **Chrome Extension status shows `Disconnected`:**
  - Verify Antigravity is running, `npm run build` produced `mcp-server/dist/`, and `mcp_config.json` points to `mcp-server/dist/hub-client.js` with `--client=antigravity`.
- **Chrome Web Bridge call times out or appears stuck:**
  - Call `web_ai_chats(provider, action="last_response", extract_format="meta")` to check whether the tab is still generating or recover the completed response without re-sending the prompt.
- **Port `47892` or `47891` is already in use:**
  - Update `hub.port` / `hub.chromeBridgePort` in `~/.agy-mcp-hub/unified-mcp.json` (and update `BRIDGE_PORT` / extension popup if changing the Chrome bridge port).

---

## Changelog

### v0.5.7
- **Automatic `Gemini.app` Task-Mode Folder Selection:** `GeminiAppTrigger` now accepts `workspaceRoot` (propagated from `args.workspace_root ?? sessionWorkspaceRoot` in `hub-daemon.ts`), walks parent directories via `buildFolderMatchCandidates()`, switches `Gemini.app` to **Task** mode, and picks the best-matching previously approved folder from the **Folders** dropdown before pasting—preventing repeated local disk approval prompts on `new_chat` delegations. Already-attached folders are skipped (`Remove this selection`), unmatched folders are dismissed cleanly with Escape, and `Add new folder…` is never clicked.
- **Hub Client & Config Resilience:** `HubRpcClient` now auto-reconnects when the daemon restarts, `resolveHubPaths()` falls back to `os.userInfo().homedir` when sandboxed, and the default `geminiApp.claimTimeoutMs` is bumped from `30000ms` to `60000ms`.
- **Chrome Extension `v0.5.0` Alignment:** Updated extension manifest description/version and popup UI/worker metadata for the Unified MCP Hub.

### v0.5.0-wip
- **Unified Local MCP Hub (`agy-mcp-hub`) & Thin Stdio Clients (`hub-client.js`):** Single authenticated loopback daemon (`127.0.0.1:47892`) serving both `--client=antigravity` and `--client=gemini-app` over WebSocket RPC, plus shared `downstreamServers` (stdio/HTTP/SSE) with client ACLs and live config hot-reload (`~/.agy-mcp-hub/unified-mcp.json`).
- **Bidirectional `Gemini.app ⇄ Antigravity.app` Bridge:**
  - **Flow A (`Antigravity → Gemini.app`):** `JobBroker` + macOS `GeminiAppTrigger` (Approach 1 `"auto"` with clipboard/focus hygiene, `"notify"`, and Approach 2 `"disabled"` toggle) + `hub_claim_job` / `hub_submit_result`.
  - **Flow B (`Gemini.app → Antigravity.app`):** `invoke_antigravity` + `AntigravityInvoker` via Connect `ConversationService` (`CreateConversation` / `GetConversation`), auto-launch on macOS, `RUN_STATE_IDLE` safety net, CSRF redaction, and `queued_manual` / `claim_incoming` fallback.
- **Gemini.app-First Routing Matrix:** `ask_web_ai` and `web_ai_job` default to `provider: "auto"` (preferring `gemini_app` on macOS when `silent: false`), with `silent: true` and `allow_fallback: true` for seamless Chrome Web Bridge routing.

### v0.4.2
- **Gemini Task Mode & Agent Bundle**: Added `task`/`chat` mode support, `detectTaskCheckpoint()` (`needs_user_action`), `4500ms` stability window, `plugin/agents/thinking-delegator.md`, and `plugin/rules/AGENTS.md`.
- **Event-Driven Auto-Push (`job_event`)**: Added `MutationObserver` push events over WebSocket (`ask_web_ai` and `web_ai_job(action="wait")`).
- **Default Gemini `Neon` + Highest Reasoning**: `ensureModelAndReasoning()` targets **`Gemini Neon`** and **`Tingkat penalaran` → `Tinggi`**, reporting `modelStatus` honestly.
- **Workspace Directory → Task Mode & Submit Reliability**: `auto_task_for_workspace: true` switches to `task` mode when `new_chat: true` and prepends the local workspace path header; `fillInput()` adds Quill `<p>` fallback.
