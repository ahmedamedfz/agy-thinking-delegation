# Design: Unified MCP Hub & Bidirectional `Gemini.app ⇄ Antigravity.app` Bridge (`v0.5.0`)

- **Date:** 2026-12-24
- **Branch / Tag:** `v0.5.0-wip`
- **Status:** Draft (pending user approval)
- **Baseline:** `agy-thinking-delegation` `v0.4.2` (Chrome Extension MV3 + local MCP server + Antigravity plugin)

---

## 1. Intent & Why

The user currently works almost exclusively in `Antigravity.app` and rarely opens `/Applications/Gemini.app` (`com.google.GeminiMacOS`), leaving `Gemini.app`'s native macOS capabilities (Calendar, Reminders, Messages, Obsidian, Git, Finder, ScreenCapture, native local folder access) and separate session capacity underutilized.

This project evolves `agy-thinking-delegation` from a one-way Chrome Web Bridge into a **Unified Local MCP Hub + Bidirectional Bridge** so that:
1. Both `Gemini.app` and `Antigravity.app` share **one unified MCP configuration** without maintaining duplicate server lists.
2. Both apps can **mutually invoke each other** (`Gemini.app ⇄ Antigravity.app`).
3. Daily workflows **maximize `Gemini.app` utilization** for thinking, planning, research, review, and macOS context—even when the user starts their session in `Antigravity.app`—while keeping `Antigravity.app` focused on local code execution, terminal commands, builds, tests, and multi-agent work.
4. The architecture cleanly supports shifting to a **Gemini.app-First (no UI trigger)** workflow (Approach 2) in the future via configuration rather than a rewrite.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Unified MCP Settings:** Register a single local MCP client adapter once in `Gemini.app` and once in `Antigravity.app`; manage all shared downstream MCP servers and routing rules from one JSON file (`~/.agy-mcp-hub/unified-mcp.json`).
- **Mutual Invocation (`Gemini.app ⇄ Antigravity.app`):**
  - `Antigravity.app → Gemini.app` via **Tiny UI Trigger + MCP Data Plane** (zero UI scraping; full prompt, file payloads, and Markdown/JSON results flow strictly over MCP).
  - `Gemini.app → Antigravity.app` via native MCP tool calling Antigravity's local programmatic surface (or sanctioned fallback if env propagation is unavailable).
- **Maximize `Gemini.app` Proportion:** Ship Gemini.app-first routing rules and utilization telemetry (`gemini_app` vs `gemini_web` vs `deepseek` vs `antigravity_invocations`).
- **Backward Compatibility:** Preserve all `v0.4.2` Chrome Web Bridge features (pinned `gemini.google.com` & `chat.deepseek.com` tabs, DeepSeek second opinions, parallel/cross-critique, `FileBroker` sandbox + `.agy-backups/` rollback, silent background fallback).
- **Future Approach 2 Compatibility:** Support disabling UI automation (`geminiApp.triggerMode: "disabled"`) so the exact same Hub powers a pure Gemini.app-first workflow later.

### Non-Goals
- **Tools-Only Downstream Aggregation (`v0.5.0`):** Downstream MCP aggregation covers **tools only** for `stdio` and remote Streamable HTTP/SSE servers authenticated via **static headers/API keys**. MCP OAuth browser flows and proxying `resources`/`prompts` are deferred; OAuth-based plugins (e.g., Cloudflare, Supabase, Roboflow) remain on their native host for now.
- **Replacing Chrome Web Bridge** for **DeepSeek** or **parallel/cross-critique** comparisons.
- Programmatically toggling model/reasoning pickers inside `Gemini.app` UI (it uses the active settings configured in `Gemini.app`).
- Supporting non-macOS hosts for the `Gemini.app` adapter (the singleton `agy-mcp-hub` daemon and Chrome Web Bridge run cross-platform; the macOS `Gemini.app` trigger adapter activates only on `process.platform === "darwin"`).

### Anti-Goals (What Would Make This a Failure Even If It Works)
- **Modifying `Gemini.app`'s internal private store** (`~/Library/Application Support/com.google.GeminiMacOS/Data/custom-local-mcp-servers.store`). Fragile across updates and violates sanctioned-path boundaries.
- **Scraping `Gemini.app` UI / OCR / clipboard polling for responses.** All response data must travel cleanly over MCP.
- **Annoying focus-stealing loops.** Triggering `Gemini.app` must be bounded (1 short trigger per delegated job, restore previous frontmost app focus where feasible, and provide an explicit `silent: true` / Chrome Web Bridge fallback whenever uninterrupted background work is required).
- **Bypassing security or user-consent gates.** Never bypass login, CAPTCHA, macOS Accessibility permissions, or MCP tool-approval dialogs; report `needs_user_action` honestly.

---

## 3. Verified Constraints

1. **Separate MCP Config Stores:** `Antigravity.app` uses `~/.gemini/config/mcp_config.json` and plugin `mcp_config.json`; `Gemini.app` manages custom local MCP servers in its own private store via its UI. They do not share a native config file.
2. **MCP Client vs. Server Asymmetry:** `Gemini.app` is an MCP Client (Host). An MCP server registered in `Gemini.app` cannot autonomously start a new chat turn inside `Gemini.app` without an external trigger.
3. **`Gemini.app` Public AppIntents Have No Prompt Parameters:** `AskGeminiIntent` in `/Applications/Gemini.app/Contents/Resources/Metadata.appintents/extract.actionsdata` takes zero parameters (it only opens Gemini and focuses the prompt field).
4. **Antigravity Local API Scoping:** Antigravity's `ConversationService` uses `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`. It is unverified whether Antigravity injects these into MCP server child processes or only into agent shell environments—Phase 0 Spike will verify this before implementing `Gemini.app → Antigravity.app`.
5. **Single-Port Conflict If Both Apps Spawn Separate Servers:** Today's `mcp-server/dist/index.js` binds WebSocket port `47891` directly inside the stdio MCP process. If both `Antigravity.app` and `Gemini.app` spawn independent instances, they cannot share in-memory job queues or downstream MCP connections and will collide on port `47891`.

---

## 4. Approaches Considered

### Approach 1 (Selected): Unified MCP Hub Daemon + Bidirectional Broker (Hybrid Tiny UI Trigger + MCP Data Plane)
- A single local loopback daemon (`agy-mcp-hub`) aggregates downstream MCP servers from `unified-mcp.json`, hosts the existing Chrome WebSocket bridge (`:47891`), and runs a bidirectional `JobBroker`.
- Both `Antigravity.app` and `Gemini.app` register one thin stdio adapter (`mcp-hub-client`) pointing to this daemon.
- `Antigravity.app → Gemini.app` uses a minimal macOS UI trigger (focus input → paste 1-line job pointer → Enter → restore focus) while all prompt context, file reads/edits, and results flow over MCP (`hub_claim_job` / `hub_submit_result`).
- `Gemini.app → Antigravity.app` uses MCP tool `invoke_antigravity` backed by Antigravity's local API/broker.
- **Trade-offs:** Matches the user's current Antigravity-centered habit while maximizing `Gemini.app` usage immediately; depends on two testable UX/OS assumptions (tool auto-approval in `Gemini.app` and acceptable brief focus switch during trigger), which Phase 0 Spike validates upfront.

### Approach 2 (Future Mode, Built-In Toggle): Unified MCP Hub + Gemini.app-First (No UI Trigger)
- Same Unified MCP Hub and `Gemini.app → Antigravity.app` MCP invocation, but with `geminiApp.triggerMode: "disabled"` (no UI automation). The user starts chats in `Gemini.app` and invokes Antigravity on demand; Antigravity falls back to Chrome Web Bridge for silent background delegation.
- **Trade-offs:** Zero focus switching and zero macOS Accessibility dependency, but requires the user to change daily habits immediately. Preserved as a configuration mode inside Approach 1 so switching later requires zero code changes.

### Approach 3 (Rejected): Direct Config-Sync Script + Separate Bridges
- Syncing MCP server entries directly into `Gemini.app`'s internal SQLite/SwiftData store (`custom-local-mcp-servers.store`).
- **Why rejected:** Undocumented private storage format; high risk of store corruption or breakage on `Gemini.app` updates.

---

## 5. System Architecture

```text
                       ~/.agy-mcp-hub/unified-mcp.json
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    agy-mcp-hub (Singleton Local Daemon)                 │
│                  Loopback HTTP/WS 127.0.0.1:47892 + token               │
│                                                                         │
│  ┌──────────────────────┐  ┌─────────────────────┐  ┌────────────────┐ │
│  │ Downstream MCP Pool  │  │ Bidirectional       │  │ Chrome Bridge  │ │
│  │ (aggregated servers  │  │ JobBroker & Event   │  │ ws://127.0.0.1 │ │
│  │  with namespace +    │  │ Push + FileBroker   │  │ :47891 (v0.4.2)│ │
│  │  per-client filters) │  │ + MetricsTracker    │  │ Gemini/DeepSeek│ │
│  └──────────────────────┘  └─────────────────────┘  └────────────────┘ │
└───────────────▲───────────────────────────────────────▲─────────────────┘
                │ stdio (client=antigravity)            │ stdio (client=gemini-app)
                │                                       │
      ┌─────────┴──────────┐                  ┌─────────┴──────────┐
      │  Antigravity.app   │                  │     Gemini.app     │
      │ (Code / Terminal / │                  │ (Primary Thinker / │
      │  IDE / Subagents)  │                  │  PM / macOS Native)│
      └────────────────────┘                  └────────────────────┘
```

### 5.1 Daemon Lifecycle & Thin Stdio Adapter
- **Cross-Platform Single Topology *(Designer call)*:** The singleton `agy-mcp-hub` daemon runs cross-platform (macOS, Windows, Linux) using Node.js detached spawning, loopback `127.0.0.1` binding, and a per-user token file (`chmod 0600` on POSIX, user-profile directory on Windows) so there is only one runtime topology to maintain and test. The macOS `Gemini.app` trigger adapter activates only when `process.platform === "darwin"`.
- **Entry points:**
  - `mcp-hub-client --client=antigravity` (registered in Antigravity `plugin/mcp_config.json`)
  - `mcp-hub-client --client=gemini-app` (registered once in `Gemini.app` Custom Local MCP UI)
- **Auto-start & singleton lock:** When either thin client starts, it checks `~/.agy-mcp-hub/daemon.json` (`pid`, `port`, `startedAt`) and pings `/health` with the bearer token from `~/.agy-mcp-hub/auth.token`. If no live daemon exists, it acquires a lockfile and spawns `agy-mcp-hub` detached, then connects over loopback WebSocket/HTTP.
- **Multi-Window Session Registry (Antigravity):** Each connected `mcp-hub-client --client=antigravity` registers a session entry (`sessionId`, `workspaceRoot`, `projectId`, `lsAddress`, `csrfToken`, `lastActiveAt`) in Hub memory so Flow B can route to the matching workspace/project window (falling back to the most recently active Antigravity session).
- **Identity & Role Filtering:** The daemon knows which app connected (`antigravity` vs `gemini-app`) and tailors the exposed tool list so each app sees:
  1. Only the 4 hub tools relevant to its side (avoiding confusing self-invocation loops), plus
  2. All enabled downstream MCP tools from `unified-mcp.json` matching its client filter.

### 5.2 Unified Downstream MCP Aggregator (`~/.agy-mcp-hub/unified-mcp.json`)
- **Capability & Auth Scope (`v0.5.0` — User decision):** Aggregates **tools only** (no `resources`, `resourceTemplates`, or `prompts` proxying in `v0.5.0`) across `stdio` servers and remote Streamable HTTP/SSE servers using **static headers / environment variables** (no MCP OAuth flow in `v0.5.0`).
- Single declarative JSON file defining downstream MCP servers plus hub settings:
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
      "claimTimeoutMs": 30000,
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
      "example-stdio": {
        "transport": "stdio",
        "command": "node",
        "args": ["/path/to/server.js"],
        "env": {},
        "clients": ["antigravity", "gemini-app"],
        "enabled": true
      },
      "example-remote": {
        "transport": "http",
        "url": "https://example.internal/mcp",
        "headers": {
          "Authorization": "Bearer ${EXAMPLE_API_KEY}"
        },
        "clients": ["antigravity", "gemini-app"],
        "enabled": false
      }
    }
  }
  ```
- **Tool Namespacing:** Downstream tools are exposed as `<serverName>__<toolName>` to prevent collisions across servers and with hub tools.
- **Per-Client Filtering (`clients`):** Prevents duplicating tools that one host already has natively (e.g., `Gemini.app`'s built-in `git_mcp_server` or `obsidian_mcp_server`, or Antigravity's built-in OAuth plugins).
- **Resilience:** A failing downstream MCP server logs an error and marks itself degraded in status output without crashing the Hub or blocking mutual invocation.
- **Config Reload:** Watching `unified-mcp.json` (or calling `web_ai_status(action="reload")` on Antigravity / `hub_status(action="reload")` on `Gemini.app`) reconciles downstream server connections and sends MCP `notifications/tools/list_changed` to connected clients.

### 5.3 Bidirectional Invocation Flows

#### Flow A: `Antigravity.app → Gemini.app` (Approach 1 Primary Path)
1. **Enqueue (Antigravity side):** Antigravity calls `ask_web_ai` or `web_ai_job(action="start" | "edit_files")` with `provider: "gemini_app"` (or default `"auto"`, which resolves to `"gemini_app"` on macOS when enabled and `silent !== true`), optionally passing `file_paths`, `workspace_root`, and `extract_format`.
2. **Zero-Token File Staging:** Hub uses the existing `FileBroker` (sandboxed to `workspace_root`, secret files blocked) to stage file contents/metadata on the job record in memory (`job_id`, `prompt`, `files`, `workspaceRoot`, `requestedFormat`, `depth`).
3. **Concurrency & Serialization *(Designer call)*:** Because the macOS Tiny UI Trigger touches global OS state (focus, pasteboard, active window), `gemini_app` triggers are guarded by a FIFO queue and a `triggerMutex` covering the **trigger-dispatch → `hub_claim_job` window**. `claimTimeoutMs` begins ticking only when a job actually acquires `triggerMutex` and dispatches its UI trigger (never while waiting in the FIFO queue). If `overflowToChromeWeb: true` and a job is already queued, overflow jobs may route to Chrome Web Bridge; default is `false` to maximize `Gemini.app` utilization.
4. **Trigger Dispatch:**
   - If `triggerMode === "auto"`: Hub runs the macOS **Tiny UI Trigger** module:
     - Verifies `Gemini.app` is installed/running (launches if needed) and macOS Accessibility permission is granted (otherwise returns `needs_user_action` with clear setup instructions and optional Chrome Web fallback).
     - Captures current frontmost app bundle ID (for `restoreFocus`).
     - Saves current pasteboard contents, places a 1-line trigger string on pasteboard:
       `[AGY-HUB job:<job_id>] Call hub_claim_job(job_id="<job_id>"), complete the task, then call hub_submit_result(job_id="<job_id>", ...).`
     - Opens/focuses `Gemini.app` prompt box (`AskGeminiIntent` / `Cmd+N` for new chat when `new_chat: true` or current thread when `new_chat: false`), pastes, presses Return, restores original pasteboard contents, and (if `restoreFocus: true`) switches focus back to the previous app after `restoreFocusDelayMs`.
   - If `triggerMode === "notify"`: Queues job and shows a macOS notification with the `job_id` so the user can tell `Gemini.app` to pick it up.
   - If `triggerMode === "disabled"` (**Approach 2 mode**): Does not trigger `Gemini.app` UI; routes to Chrome Web Bridge if `fallbackToChromeWeb: true`, or returns `mode_disabled`.
5. **Claim & Execute (`Gemini.app` side):**
   - `Gemini.app` calls `hub_claim_job(job_id)` (or `hub_claim_job()` with no args to claim the latest pending job).
   - Hub transitions job state `queued → claimed` (releasing `triggerMutex` and cancelling `claimTimeoutMs`) and returns the full prompt, workspace path, staged file contents, and expected output instructions.
   - `Gemini.app` performs reasoning, research, planning, or native macOS actions.
6. **Submit & Auto-Push Back:**
   - `Gemini.app` calls `hub_submit_result(job_id, status="completed"|"needs_user_action"|"error", markdown, edits?, notes?)`.
   - Hub resolves the awaiting Promise on the Antigravity side immediately (no polling), records utilization metrics (`provider: "gemini_app"`), and returns concise Markdown (or applies validated `SEARCH/REPLACE` edits with `.agy-backups/` backup when requested via `edit_files`).
7. **Async Lifecycle & Failure Handling *(Designer call)*:**
   - `web_ai_job` supports `provider: "auto" | "gemini_app" | "gemini" | "deepseek"` across `start`, `wait`, `poll`, `cancel`, and `edit_files`. Calling `cancel` on a `gemini_app` job marks it cancelled in `JobBroker` and ignores any late `hub_submit_result` without clicking Stop in `Gemini.app` UI.
   - If `claimTimeoutMs` expires after trigger dispatch (e.g., `Gemini.app` is showing a tool-approval modal): Hub releases `triggerMutex` and returns `status: "needs_user_action"` (or auto-falls back to Chrome Web Bridge if `fallbackToChromeWeb: true` and `allowFallback !== false`), never silently hanging.

#### Flow B: `Gemini.app → Antigravity.app` (Works in Both Approach 1 & Approach 2)
1. **Invoke (`Gemini.app` side):** `Gemini.app` calls `invoke_antigravity(prompt, workspace_root?, project_id?, model?, wait=true|false)`.
2. **Recursion Guard:** Hub tracks `callDepth` (default `maxDepth: 1`). If a job originated from Antigravity → Gemini.app, nested re-invocation back into Antigravity is rejected with a clear loop-prevention error unless explicitly permitted.
3. **Session Selection & Offline Auto-Launch *(User decision)*:**
   - Hub looks up connected Antigravity sessions matching `workspace_root` or `project_id`, falling back to the most recently active connected session.
   - If **no Antigravity session is connected** and `antigravity.autoLaunch === true`: Hub launches `/Applications/Antigravity.app` (`open -a Antigravity`) and waits up to `launchTimeoutMs` for an `antigravity` client to register with the Hub. If it still fails to connect, Hub returns `status: "antigravity_offline"` cleanly.
4. **Dispatch via Sanctioned `ConversationService` Contract:**
   - **Primary Path (verified in Phase 0 Spike 3):** Antigravity's `mcp-hub-client --client=antigravity` forwards its live `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` in-memory to the Hub Daemon on connect (never persisted to disk/logs).
   - **Documented Wire Protocol** (from Antigravity's built-in `conversations` API specification):
     - Endpoint: `POST http://<ANTIGRAVITY_LS_ADDRESS>/product.v1.ConversationService/<Method>`
     - Required headers:
       - `Content-Type: application/json`
       - `Connect-Protocol-Version: 1`
       - `x-antigravity-csrf-token: <ANTIGRAVITY_CSRF_TOKEN>`
     - `CreateConversation` request body: `{ projectId?, environmentId?, title?, tags: ["agy-mcp-hub"], model: "flash_lite" | "flash" | "pro" | <modelId>, prompt: [{ text }] }` → returns `{ conversation: { id, metadata, annotations, state } }`.
     - Prompt footer instructs the spawned Antigravity conversation to call `web_ai_job(action="submit_result", job_id="<job_id>", markdown="...")` when finished.
     - Safety-net monitor polls `GetConversation` (`{ conversationId }`) to observe `conversation.state.runState` (`RUN_STATE_RUNNING` → `RUN_STATE_IDLE` / `RUN_STATE_CANCELLING`). If the conversation reaches `RUN_STATE_IDLE` without calling `submit_result`, Hub falls back to returning `conversation.state.summary` plus the conversation ID/transcript reference (`~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl`) so `Gemini.app` never hangs.
   - **Fallback Path *(Designer call)*:** If Phase 0 Spike 3 shows Antigravity does not inject `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` into MCP server child processes, Hub enqueues the task into `pending_antigravity_jobs` (claimable by Antigravity via `web_ai_job(action="claim_incoming")` and completable via `web_ai_job(action="submit_result")`) and immediately returns `{ status: "queued_manual", job_id, reason }` rather than blocking `wait: true` indefinitely.
5. **Return Result:** When `wait: true` (Primary Path), Hub blocks on the completion event and returns the concise summary/diff back to `Gemini.app`. When `wait: false`, it returns `job_id` immediately so `Gemini.app` can check status later via `hub_status(action="job_status", job_id)`.

### 5.4 Tool Surface (Strict 4-Tool Budget per Client — *Designer call*)

All new hub operations fold into existing or cohesive `action` enums so each client stays at exactly **4 hub tools** (plus enabled downstream tools from `unified-mcp.json`):

| Client | Exact 4 Hub Tools Exposed | Key Actions / Extensions |
| :--- | :--- | :--- |
| **`Antigravity.app`** | `web_ai_status`, `web_ai_chats`, `ask_web_ai`, `web_ai_job` | `web_ai_status` adds `action: "reload"` + `gemini_app` & downstream health; `ask_web_ai` & `web_ai_job` support `provider: "auto" \| "gemini_app" \| "gemini" \| "deepseek"` and `silent?: boolean`; `web_ai_job` adds `action: "submit_result"` and `action: "claim_incoming"` |
| **`Gemini.app`** | `hub_status`, `hub_claim_job`, `hub_submit_result`, `invoke_antigravity` | `hub_status` supports `action: "status" \| "reload" \| "job_status"` (with optional `job_id` for async `invoke_antigravity` checks) |

### 5.5 Maximizing `Gemini.app` Utilization (Policy & Telemetry)
- **Routing Rule (`plugin/rules/AGENTS.md` & `plugin/agents/thinking-delegator.md`):**
  - Default `provider` for Gemini thinking delegation becomes `"auto"`, which prefers **`gemini_app`** on macOS whenever `Gemini.app` is healthy and `silent !== true`.
  - **Delegate to `Gemini.app` by default:** brainstorming, architecture/design critique, PM planning, research synthesis, document drafting, second opinions, and any task involving macOS personal/local context (Calendar, Reminders, Messages, Obsidian, Finder).
  - **Use Chrome Web Bridge (`gemini` / `deepseek`):** DeepSeek queries, parallel comparisons, cross-critique, or background `silent: true` jobs where focus must not switch.
  - **Keep in `Antigravity.app`:** code edits, builds, tests, git, terminal automation, Chrome DevTools debugging, and subagent orchestration.
- **Utilization Telemetry (`MetricsTracker`):** Extend `web_ai_status(action="metrics")` to report a clear utilization breakdown (`gemini_app` % vs `gemini_web` % vs `deepseek` % vs `antigravity_invocations`), plus estimated orchestrator tokens saved.

---

## 6. Mandatory Phase 0 Validation Spike (Before Full Implementation)

Because Approach 1 relies on three platform behaviors that cannot be inferred statically without violating sandbox/private-store rules, implementation begins with a **throwaway Phase 0 Spike** covering exactly three tests:

1. **Spike 1 — `Gemini.app` Custom MCP Registration & Approval UX:**
   Register a minimal 2-tool stdio test MCP server (`ping_claim`, `ping_submit`) via `Gemini.app`'s UI. Verify:
   - Exact stdio configuration format `Gemini.app` expects.
   - Whether `Gemini.app` offers *"Always Allow"* / session-level auto-approval for custom MCP tools (critical for hands-free Approach 1).
2. **Spike 2 — Tiny UI Trigger + Clipboard & Focus Restoration:**
   Run a standalone macOS AppleScript/osascript test triggering `Gemini.app` with a 1-line prompt while preserving clipboard contents and restoring focus to the prior window. Measure actual latency and verify whether `Cmd+N` reliably starts a new chat vs continuing the active chat.
3. **Spike 3 — Antigravity MCP Env Propagation & `ConversationService` Round-Trip:**
   Check whether an MCP server spawned by `Antigravity.app` receives `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` in `process.env`, and if present, execute a live Connect HTTP+JSON `CreateConversation` + `GetConversation` round-trip (`product.v1.ConversationService`) to confirm headers, payload, and `runState` transitions.
   - If **yes** → implement Primary Path for Flow B (`CreateConversation` + `GetConversation`).
   - If **no** → document exact finding and implement the sanctioned Fallback Path (`queued_manual` + `claim_incoming` / `submit_result`, or report alternatives to the user before building Flow B).

**Go / Pivot Gate after Spike:**
- If Spike 1 shows `Gemini.app` forces a manual confirmation click on *every* custom MCP tool call with no *"Always Allow"* option, report honestly to the user and offer switching default `triggerMode` to `"notify"` or pivoting cleanly to **Approach 2** (which reuses the exact same Unified MCP Hub and Flow B!).

---

## 7. Security & Privacy Boundaries

- **Loopback Only:** Hub daemon binds exclusively to `127.0.0.1` (never `0.0.0.0`) and authenticates every request with a 256-bit random token stored in `~/.agy-mcp-hub/auth.token` (`0600`).
- **In-Memory Credentials Only:** `ANTIGRAVITY_CSRF_TOKEN` is held strictly in Hub process memory and redacted from all logs/diagnostics.
- **Sanctioned Paths Only:** No direct reads/writes to `Gemini.app`'s private SQLite stores, no probing of undocumented sockets, no bypassing login/CAPTCHA/Accessibility/approval dialogs.
- **File Sandbox Preserved:** All file reads and delegated edits pass through `FileBroker` (`workspace_root` confinement, secret-file blocking, `.agy-backups/` rollback).
- **Clipboard Hygiene:** The macOS Tiny UI Trigger saves and restores the user's pasteboard around the trigger paste and never places sensitive file contents on the clipboard (only the opaque `job_id` pointer).

---

## 8. Left to the Builder (Implementation Plan Scope)

The following details are intentionally left to the implementation plan (`writing-plans`) once this design is approved:
- Exact TypeScript module split inside `mcp-server/src/` (e.g., `hub-daemon.ts`, `hub-client.ts`, `downstream-pool.ts`, `job-broker.ts`, `gemini-app-trigger.ts`, `antigravity-invoker.ts`).
- Exact IPC transport between `mcp-hub-client` and `agy-mcp-hub` (loopback HTTP+SSE vs WebSocket JSON-RPC).
- Lockfile stale-PID cleanup logic and graceful daemon shutdown idle timeout.
- Unit test suite structure (`node --test`) using mocked downstream MCP servers, mocked `ConversationService`, and mocked macOS trigger runner.
- Updated `README.md` setup instructions for `Gemini.app` Custom Local MCP registration and `unified-mcp.json` examples.
