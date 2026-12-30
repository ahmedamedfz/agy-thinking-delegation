# Unified MCP Hub & Bidirectional `Gemini.app ⇄ Antigravity.app` Bridge (`v0.5.0`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade `agy-thinking-delegation` (`v0.4.2` → `v0.5.0`) into a cross-platform singleton local MCP Hub (`agy-mcp-hub`) with one unified MCP config (`~/.agy-mcp-hub/unified-mcp.json`), bidirectional `Gemini.app ⇄ Antigravity.app` invocation (Approach 1 default + Approach 2 config toggle), and Gemini.app-first routing rules that maximize `Gemini.app` utilization.

**Architecture:** Both `Antigravity.app` and `Gemini.app` register a single thin stdio MCP client (`mcp-hub-client --client=antigravity|gemini-app`) that auto-starts and connects to one loopback-only singleton daemon (`agy-mcp-hub` on `127.0.0.1:47892` + bearer token). The daemon hosts the existing Chrome Web Bridge (`:47891`), a tools-only downstream MCP aggregator, a bidirectional `JobBroker` with FIFO trigger serialization, the macOS Tiny UI Trigger (`darwin` only), and a Connect HTTP+JSON `ConversationService` invoker.

**Tech Stack:** TypeScript (`ES2022` / `NodeNext`), Node.js `20+`, `@modelcontextprotocol/sdk` (`Server`, `Client`, `StdioClientTransport`, `StreamableHTTPClientTransport`, `SSEClientTransport`), `ws`, `zod`, `node:test`, macOS `osascript` / `open` (injected for testing). Zero new npm dependencies required.

**Spec:** [docs/superpowers/specs/2026-12-24-unified-mcp-hub-gemini-app-design.md](file:///Users/ahmadfariz/Projects/antigravity/agy-thinking-delegation/docs/superpowers/specs/2026-12-24-unified-mcp-hub-gemini-app-design.md)

## Global Constraints

- Loopback-only binding: Hub daemon binds strictly to `127.0.0.1` (never `0.0.0.0`), authenticated by a 256-bit random bearer token in `~/.agy-mcp-hub/auth.token` (`chmod 0600` on POSIX).
- Strict 4-hub-tool budget per client: `Antigravity.app` exposes only `web_ai_status`, `web_ai_chats`, `ask_web_ai`, `web_ai_job` (+ filtered downstream tools); `Gemini.app` exposes only `hub_status`, `hub_claim_job`, `hub_submit_result`, `invoke_antigravity` (+ filtered downstream tools).
- Downstream MCP aggregation (`v0.5.0`): tools-only (`<serverName>__<toolName>`), `stdio` and Streamable HTTP/SSE with static headers/env interpolation only; no MCP OAuth flow and no `resources`/`prompts` proxying.
- Sanctioned paths only: never read/write `Gemini.app`'s internal `custom-local-mcp-servers.store`, never probe undocumented sockets, never bypass login/CAPTCHA/Accessibility/tool-approval dialogs (return `needs_user_action` honestly), and never persist or log `ANTIGRAVITY_CSRF_TOKEN`.
- File sandbox preserved: all delegated file reads/edits flow through `FileBroker` (`workspace_root` confinement, secret-file denylist, `.agy-backups/` rollback).
- Cross-platform single topology: `agy-mcp-hub` daemon runs on macOS/Windows/Linux; macOS `Gemini.app` trigger activates only when `process.platform === "darwin"`.
- Backward compatibility: all `v0.4.2` Chrome Web Bridge tools, DeepSeek flows, parallel/cross-critique, and `mcp-server/test/plugin.test.mjs` tests must continue passing.
- Mandatory Phase 0 Spike runs before Tasks 1–7 to validate `Gemini.app` custom MCP approval UX, macOS Tiny UI Trigger behavior, and Antigravity LS env propagation.

## Review Focus

1. **Malformed or missing `unified-mcp.json` / unresolved `${ENV_VAR}` placeholders:** Must fall back cleanly with clear diagnostics (or disable only the affected server) without crashing the Hub or leaking env secret values into logs/status output → pinned in Task 1 (`hub-config.test.mjs`).
2. **Crashing or unauthorized downstream MCP server:** A failing downstream server must be isolated as `degraded` without blocking healthy servers or Hub tools, and a client (`gemini-app`) must be rejected if it attempts to invoke a downstream tool excluded by `clients` filtering → pinned in Task 2 (`downstream-pool.test.mjs`).
3. **Concurrent `gemini_app` triggers & late submissions after cancellation:** Overlapping Flow A requests must serialize through `triggerMutex` with `claimTimeoutMs` starting only upon actual trigger dispatch (not enqueue), and a late `hub_submit_result` after `cancelJob` must be ignored without rejecting → pinned in Task 3 (`job-broker.test.mjs`).
4. **Mid-trigger AppleScript failure or missing Accessibility permission:** The user's original pasteboard must still be restored in a `finally` block even if keystroke injection fails, and Accessibility denial must map cleanly to `needs_user_action` → pinned in Task 4 (`gemini-app-trigger.test.mjs`).
5. **Antigravity conversation finishes without calling `submit_result`, or CSRF token leakage on HTTP error:** When `GetConversation` observes `RUN_STATE_IDLE` without an explicit `submit_result`, Flow B must resolve with `state.summary` + transcript path instead of hanging, and HTTP/network errors must never contain `ANTIGRAVITY_CSRF_TOKEN` → pinned in Task 5 (`antigravity-invoker.test.mjs`).

---

## File Structure

| Action | File | Responsibility |
| :--- | :--- | :--- |
| Create (throwaway) | `mcp-server/spike/README.md`, `spike-mcp.mjs`, `spike-trigger.mjs`, `spike-env.mjs` | Phase 0 validation scripts (removed after recording findings in `docs/superpowers/specs/2026-12-24-phase0-spike-findings.md`) |
| Create | `mcp-server/src/hub-config.ts` | `unified-mcp.json` Zod schema, default config, `${ENV_VAR}` interpolation, `~/.agy-mcp-hub` token/daemon paths, watcher |
| Modify | `mcp-server/src/metrics.ts` | Add `"gemini_app"` & `"antigravity"` providers and `utilizationSharePercent` breakdown |
| Create | `mcp-server/src/downstream-pool.ts` | Tools-only MCP client pool (`stdio`, `http`, `sse`), `<server>__<tool>` namespacing, `clients` filter, hot-reload |
| Create | `mcp-server/src/job-broker.ts` | Bidirectional job queues, Flow A FIFO + `triggerMutex`, `AntigravitySessionRegistry`, recursion depth guard |
| Create | `mcp-server/src/gemini-app-trigger.ts` | macOS Tiny UI Trigger (`auto` / `notify` / `disabled`), pasteboard save/restore, focus capture/restore, Accessibility error mapping |
| Create | `mcp-server/src/antigravity-invoker.ts` | Sanctioned `ConversationService` (`CreateConversation`/`GetConversation`) client, offline auto-launch, `RUN_STATE_IDLE` safety net, `queued_manual` fallback |
| Create | `mcp-server/src/hub-daemon.ts` | Loopback HTTP+WS daemon (`:47892`), bearer auth, role-filtered 4-tool routers (`antigravity` & `gemini-app`), hosts `ExtensionBridge` (`:47891`) |
| Create | `mcp-server/src/hub-client.ts` | Thin stdio MCP `Server` adapter (`--client=antigravity\|gemini-app`), lockfile singleton daemon launcher, tool/notification proxy |
| Modify | `mcp-server/src/index.ts`, `mcp-server/package.json` | Delegate CLI entrypoint to `hub-client.ts`, add daemon bin/script, update version to `0.5.0-wip` and test glob |
| Create | `mcp-server/test/hub-config.test.mjs`, `downstream-pool.test.mjs`, `job-broker.test.mjs`, `gemini-app-trigger.test.mjs`, `antigravity-invoker.test.mjs`, `hub-e2e.test.mjs` | Unit & end-to-end tests per module + Review Focus assertions |
| Modify | `plugin/plugin.json`, `plugin/mcp_config.json`, `plugin/rules/AGENTS.md`, `plugin/agents/thinking-delegator.md`, `plugin/skills/thinking-delegation/SKILL.md`, `README.md` | Gemini.app-first routing rules, updated agent/skill docs, Approach 1 & Approach 2 setup guide |

---

### Task 0: Phase 0 Validation Spike (Go / Pivot Gate)

**Files:**
- Create (throwaway): `mcp-server/spike/spike-mcp.mjs`, `mcp-server/spike/spike-trigger.mjs`
- Create (kept): `docs/superpowers/specs/2026-12-24-phase0-spike-findings.md`

**Interfaces:**
- Consumes: `@modelcontextprotocol/sdk/server/mcp.js`, macOS `osascript`, local `Gemini.app` UI, local `Antigravity.app` MCP runtime.
- Produces: Verified findings deciding (a) whether `Gemini.app` supports *Always Allow* for custom MCP tools (Go Approach 1 vs pivot `triggerMode`), (b) exact macOS trigger sequence & focus/clipboard latency, and (c) whether `ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN` propagate to Antigravity MCP child processes (Flow B Primary Path vs Fallback Path).

- [ ] **Step 1: Build throwaway Spike 1 & Spike 3 stdio probe (`mcp-server/spike/spike-mcp.mjs`)**
  Minimal stdio MCP server exposing 2 tools: `spike_ping` (returns `{ ok: true, hasLsAddress: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS), hasCsrfToken: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN) }` — never echoes token value) and `spike_conv_test` (if env vars exist, runs one `CreateConversation` with `title: "agy-spike-test"` and no prompt, calls `GetConversation`, then `DeleteConversation`, returning `{ ok, runState }`).

- [ ] **Step 2: Build throwaway Spike 2 macOS trigger probe (`mcp-server/spike/spike-trigger.mjs`)**
  Standalone Node script running AppleScript via `osascript` that saves current pasteboard, captures frontmost bundle ID, focuses `Gemini.app`, optionally sends `Cmd+N`, pastes a harmless marker string (without sending unless `--send` flag is passed), restores pasteboard, and restores frontmost app, printing elapsed ms and any Accessibility error code.

- [ ] **Step 3: Execute Spikes 1, 2, and 3 with the user and record results**
  - Run `node mcp-server/spike/spike-trigger.mjs` (dry run, then `--send` with user confirmation) and record clipboard/focus/Accessibility behavior.
  - Guide user to register `spike-mcp.mjs` once in `Gemini.app` Custom Local MCP UI and verify whether *"Always Allow"* exists for `spike_ping`.
  - Temporarily check env propagation (`ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`) via Antigravity MCP child process.

- [ ] **Step 4: Write `docs/superpowers/specs/2026-12-24-phase0-spike-findings.md`, remove `mcp-server/spike/`, and check Go/Pivot Gate**
  Document all 3 findings verbatim and note whether `triggerMode` defaults to `"auto"` (Approach 1) or `"notify"`/`"disabled"` (Approach 2), and whether Flow B uses Primary Path or Fallback Path. If a pivot is triggered, pause for user confirmation before Task 1.

- [ ] **Step 5: Commit findings**
  ```bash
  rm -rf mcp-server/spike
  git add docs/superpowers/specs/2026-12-24-phase0-spike-findings.md
  git commit -m "docs(spike): record Phase 0 validation findings for Gemini.app and ConversationService"
  ```

---

### Task 1: Unified Hub Config, Auth Token & Telemetry Extensions

**Files:**
- Create: `mcp-server/src/hub-config.ts`
- Modify: `mcp-server/src/metrics.ts:1-297`
- Test: `mcp-server/test/hub-config.test.mjs`, `mcp-server/test/plugin.test.mjs`

**Interfaces:**
- Consumes: `zod`, `node:fs/promises`, `node:crypto`, `node:os`, `node:path`, `./bridge.js` (`Provider`).
- Produces:
  - `HubClientRole = "antigravity" | "gemini-app"`
  - `TriggerMode = "auto" | "notify" | "disabled"`
  - `DownstreamServerConfig` (discriminated union: `stdio` | `http` | `sse`, with `clients: HubClientRole[]`, `enabled: boolean`)
  - `HubConfig`, `DEFAULT_HUB_CONFIG`, `resolveHubPaths(baseDir?: string): HubPaths` (`dir`, `configPath`, `tokenPath`, `daemonPath`, `lockPath`)
  - `loadHubConfig(configPath: string, env?: NodeJS.ProcessEnv): Promise<{ config: HubConfig; warnings: string[]; usedDefaults: boolean }>`
  - `interpolateHeaders(headers: Record<string, string>, env?: NodeJS.ProcessEnv): { resolved: Record<string, string>; missingVars: string[] }`
  - `ensureAuthToken(tokenPath: string): Promise<string>` (creates 32-byte hex token with `0600` mode on POSIX)
  - `MetricProvider = Provider | "gemini_app" | "antigravity"` and `MetricsSummary.utilizationSharePercent: Record<MetricProvider, number>`

- [ ] **Step 1: Write failing tests in `mcp-server/test/hub-config.test.mjs`**
  Assert:
  1. `loadHubConfig` on missing path returns `DEFAULT_HUB_CONFIG` (`hub.port === 47892`, `hub.chromeBridgePort === 47891`, `geminiApp.triggerMode === "auto"`, `antigravity.autoLaunch === true`, `usedDefaults === true`).
  2. Review Focus #1: malformed JSON returns defaults + non-empty `warnings` without throwing; unresolved `${MISSING_SECRET}` in remote headers records `"MISSING_SECRET"` in `missingVars`, disables that server with a warning, and never puts resolved secret values in `warnings`.
  3. `ensureAuthToken` generates a 64-char hex token, preserves it on subsequent calls, and sets POSIX mode `0o600` (when `process.platform !== "win32"`).
  4. `MetricsTracker` records `"gemini_app"` and `"antigravity"` alongside `"gemini"` / `"deepseek"` and computes `utilizationSharePercent` (e.g., 3 `gemini_app` + 1 `deepseek` → `75` and `25`).

- [ ] **Step 2: Run tests to verify failure**
  Run: `cd mcp-server && npm run build && node --test test/hub-config.test.mjs`
  Expected: FAIL (`Cannot find module '../dist/hub-config.js'`).

- [ ] **Step 3: Implement `mcp-server/src/hub-config.ts` and extend `mcp-server/src/metrics.ts`**
  - In `hub-config.ts`, define strict Zod schemas matching spec §5.2 (`hub`, `geminiApp`, `antigravity`, `downstreamServers`), implement `interpolateHeaders`, `loadHubConfig` (catching JSON/Zod errors cleanly into `warnings`), `ensureAuthToken`, and `watchHubConfig(configPath, onReload)`.
  - In `metrics.ts`, widen `Provider` to `MetricProvider = Provider | "gemini_app" | "antigravity"`, initialize all 4 provider buckets in `providerStats` and `reset()`, and compute `utilizationSharePercent` rounded to 1 decimal place.

- [ ] **Step 4: Run tests to verify pass (including backward-compatible `plugin.test.mjs`)**
  Run: `cd mcp-server && npm run build && node --test test/hub-config.test.mjs test/plugin.test.mjs`
  Expected: PASS (all tests green).

- [ ] **Step 5: Commit**
  ```bash
  git add mcp-server/src/hub-config.ts mcp-server/src/metrics.ts mcp-server/test/hub-config.test.mjs
  git commit -m "feat(hub): add unified-mcp.json config loader, auth token helper, and utilization metrics"
  ```

---

### Task 2: Tools-Only Downstream MCP Aggregator

**Files:**
- Create: `mcp-server/src/downstream-pool.ts`
- Test: `mcp-server/test/downstream-pool.test.mjs`

**Interfaces:**
- Consumes: `HubClientRole`, `DownstreamServerConfig`, `interpolateHeaders` from `./hub-config.js`; `@modelcontextprotocol/sdk/client/index.js` (`Client`), `stdio.js`, `streamableHttp.js`, `sse.js`.
- Produces:
  - `NamespacedToolDefinition` (`name`, `serverName`, `originalName`, `description`, `inputSchema`, `clients`)
  - `DownstreamServerStatus` (`name`, `transport`, `status: "connected" | "degraded" | "disabled"`, `toolCount`, `clients`, `error?`)
  - `class DownstreamPool`:
    - `sync(servers: Record<string, DownstreamServerConfig>, env?: NodeJS.ProcessEnv): Promise<{ changed: boolean; statuses: DownstreamServerStatus[] }>`
    - `listToolsForClient(client: HubClientRole): NamespacedToolDefinition[]`
    - `callTool(namespacedName: string, args: Record<string, unknown>, client: HubClientRole): Promise<{ content: unknown[]; isError?: boolean }>`
    - `getStatuses(): DownstreamServerStatus[]`
    - `closeAll(): Promise<void>`

- [ ] **Step 1: Write failing tests in `mcp-server/test/downstream-pool.test.mjs`**
  Create an inline temp fixture stdio MCP server (`echo` tool) and assert:
  1. `sync` connects healthy stdio server, namespaces its tool as `mock_srv__echo`, and `callTool("mock_srv__echo", { text: "hi" }, "gemini-app")` returns `"hi"`.
  2. Review Focus #2 (isolation): adding a second broken server (`command: "nonexistent-binary-xyz"`) marks it `status: "degraded"` while `mock_srv__echo` remains `connected` and callable.
  3. Review Focus #2 (client filter): server configured with `clients: ["antigravity"]` is omitted from `listToolsForClient("gemini-app")` and calling `callTool` as `"gemini-app"` throws/returns access-denied error.
  4. `sync` with updated config closes removed servers and returns `changed: true`.

- [ ] **Step 2: Run test to verify failure**
  Run: `cd mcp-server && npm run build && node --test test/downstream-pool.test.mjs`
  Expected: FAIL (`Cannot find module '../dist/downstream-pool.js'`).

- [ ] **Step 3: Implement `mcp-server/src/downstream-pool.ts`**
  Connect each enabled server with a per-server connect timeout (`10_000ms`), discover tools via `client.listTools()`, store in a map keyed by `<serverName>__<toolName>`, isolate errors into `degraded` status, and close transports cleanly on `sync`/`closeAll`. Interpolate remote headers using `interpolateHeaders` and disable server with clear error if any `${VAR}` is missing.

- [ ] **Step 4: Run test to verify pass**
  Run: `cd mcp-server && npm run build && node --test test/downstream-pool.test.mjs`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add mcp-server/src/downstream-pool.ts mcp-server/test/downstream-pool.test.mjs
  git commit -m "feat(hub): add tools-only downstream MCP aggregator with namespacing and client filtering"
  ```

---

### Task 3: Bidirectional Job Broker & Antigravity Session Registry

**Files:**
- Create: `mcp-server/src/job-broker.ts`
- Test: `mcp-server/test/job-broker.test.mjs`

**Interfaces:**
- Consumes: `AttachmentPayload` from `./file-broker.js`.
- Produces:
  - `BrokerJobDirection = "to_gemini_app" | "to_antigravity"`
  - `BrokerJobStatus = "queued" | "triggering" | "claimed" | "completed" | "needs_user_action" | "error" | "timeout" | "cancelled" | "queued_manual"`
  - `BrokerJobRecord` (`jobId`, `direction`, `status`, `prompt`, `workspaceRoot?`, `projectId?`, `newChat`, `extractFormat`, `attachments`, `depth`, `createdAt`, `triggeredAt?`, `claimedAt?`, `completedAt?`, `result?`, `reason?`, `conversationId?`)
  - `AntigravitySession` (`sessionId`, `workspaceRoot?`, `projectId?`, `lsAddress?`, `csrfToken?`, `connectedAt`, `lastActiveAt`)
  - `class JobBroker`:
    - `enqueueGeminiAppJob(input, dispatchTrigger: (job: BrokerJobRecord) => Promise<{ ok: boolean; status?: string; reason?: string }>): { job: BrokerJobRecord; completion: Promise<BrokerJobRecord> }`
    - `claimGeminiAppJob(jobId?: string): BrokerJobRecord | null`
    - `createAntigravityJob(input): BrokerJobRecord`
    - `claimIncomingAntigravityJob(jobId?: string): BrokerJobRecord | null`
    - `submitResult(jobId: string, payload: { status: "completed" | "needs_user_action" | "error"; markdown?: string; edits?: string; reason?: string }): { accepted: boolean; ignored?: boolean; reason?: string }`
    - `waitForJob(jobId: string, timeoutMs: number): Promise<BrokerJobRecord>`
    - `cancelJob(jobId: string): { ok: boolean; status?: BrokerJobStatus }`
    - `getJob(jobId: string): BrokerJobRecord | null`
    - `listPending(direction?: BrokerJobDirection): BrokerJobRecord[]`
    - `registerAntigravitySession(session: Omit<AntigravitySession, "connectedAt" | "lastActiveAt">): void`
    - `unregisterAntigravitySession(sessionId: string): void`
    - `selectAntigravitySession(workspaceRoot?: string, projectId?: string): AntigravitySession | null`
    - `waitForAntigravitySession(timeoutMs: number, workspaceRoot?: string, projectId?: string): Promise<AntigravitySession | null>`
    - `checkRecursionDepth(parentJobId: string | undefined, maxDepth: number): { allowed: boolean; nextDepth: number; reason?: string }`

- [ ] **Step 1: Write failing tests in `mcp-server/test/job-broker.test.mjs`**
  Assert:
  1. Flow A happy path: `enqueueGeminiAppJob` dispatches trigger → `claimGeminiAppJob(jobId)` transitions `triggering → claimed` → `submitResult` resolves `completion` immediately with `markdown`.
  2. Review Focus #3 (concurrency + claim timer): Enqueue Job 1 and Job 2 simultaneously with `claimTimeoutMs: 120`. Hold Job 1 for `80ms` before claiming; verify Job 2's trigger does NOT run until Job 1 is claimed, and Job 2's `claimTimeoutMs` starts ONLY after Job 2 triggers (so Job 2 succeeds when claimed `80ms` after its own trigger instead of timing out at `t=120ms`).
  3. Review Focus #3 (cancel + late submit): `cancelJob(jobId)` resolves `waitForJob` with `status: "cancelled"`, and a subsequent `submitResult(jobId, ...)` returns `{ accepted: false, ignored: true }` without mutating status.
  4. Recursion guard: job with `depth: 1` and `maxDepth: 1` fails `checkRecursionDepth` (`allowed: false`).
  5. `AntigravitySessionRegistry`: selects exact `workspaceRoot` match over newer session in another workspace, falls back to most recently active session when no workspace matches, and `waitForAntigravitySession` resolves as soon as a session registers.

- [ ] **Step 2: Run test to verify failure**
  Run: `cd mcp-server && npm run build && node --test test/job-broker.test.mjs`
  Expected: FAIL (`Cannot find module '../dist/job-broker.js'`).

- [ ] **Step 3: Implement `mcp-server/src/job-broker.ts`**
  Implement FIFO queue draining through a single `triggerMutex` promise chain; start `claimTimeoutMs` only after `dispatchTrigger` returns `{ ok: true }`, clear it in `claimGeminiAppJob` (which also releases `triggerMutex` for the next queued job). Track waiters in a `Map<jobId, Set<resolver>>` and clean up timers on settle/cancel.

- [ ] **Step 4: Run test to verify pass**
  Run: `cd mcp-server && npm run build && node --test test/job-broker.test.mjs`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add mcp-server/src/job-broker.ts mcp-server/test/job-broker.test.mjs
  git commit -m "feat(hub): add bidirectional JobBroker with FIFO trigger mutex and session registry"
  ```

---

### Task 4: macOS Tiny UI Trigger (`gemini-app-trigger.ts`)

**Files:**
- Create: `mcp-server/src/gemini-app-trigger.ts`
- Test: `mcp-server/test/gemini-app-trigger.test.mjs`

**Interfaces:**
- Consumes: `TriggerMode` from `./hub-config.js`.
- Produces:
  - `ExecRunner = (cmd: string, args: string[], input?: string) => Promise<{ stdout: string; stderr: string; code: number }>`
  - `TriggerDispatchOptions` (`jobId`, `newChat`, `triggerMode: TriggerMode`, `restoreFocus`, `restoreFocusDelayMs`, `platform?: NodeJS.Platform`)
  - `TriggerDispatchResult` (`ok: boolean`, `status: "triggered" | "notified" | "mode_disabled" | "unsupported_platform" | "needs_user_action" | "error"`, `reason?: string`, `previousAppBundleId?: string`)
  - `buildTriggerPrompt(jobId: string): string` (opaque 1-line pointer only; never includes file contents)
  - `class GeminiAppTrigger`:
    - `constructor(runner?: ExecRunner, platform?: NodeJS.Platform)`
    - `isInstalled(): Promise<boolean>`
    - `dispatch(options: TriggerDispatchOptions): Promise<TriggerDispatchResult>`

- [ ] **Step 1: Write failing tests in `mcp-server/test/gemini-app-trigger.test.mjs`**
  Use a mock `ExecRunner` capturing command sequence and assert:
  1. Non-`darwin` platform returns `{ ok: false, status: "unsupported_platform" }` without invoking `osascript`.
  2. `triggerMode: "disabled"` returns `{ ok: false, status: "mode_disabled" }` without invoking `osascript` (Approach 2 mode).
  3. `triggerMode: "notify"` sends macOS notification containing `jobId` and returns `{ ok: true, status: "notified" }`.
  4. `triggerMode: "auto"` saves clipboard (`pbpaste`), captures frontmost app, writes ONLY `buildTriggerPrompt(jobId)` to `pbcopy`, activates `Gemini.app` + optional `Cmd+N` + `Cmd+V` + Return via `osascript`, restores original clipboard via `pbcopy`, and restores focus to previous app.
  5. Review Focus #4 (failure hygiene): when `osascript` throws `-1719` / `"not allowed assistive access"`, `dispatch` STILL restores original pasteboard in `finally` and returns `{ ok: false, status: "needs_user_action" }` with Accessibility setup hint.

- [ ] **Step 2: Run test to verify failure**
  Run: `cd mcp-server && npm run build && node --test test/gemini-app-trigger.test.mjs`
  Expected: FAIL (`Cannot find module '../dist/gemini-app-trigger.js'`).

- [ ] **Step 3: Implement `mcp-server/src/gemini-app-trigger.ts`**
  Use Phase 0 Spike 2's verified AppleScript sequence. Wrap pasteboard mutation in `try { ... } finally { restoreClipboard }`. Never log clipboard contents. Map `-1719` / `1002` / `assistive access` errors strictly to `needs_user_action`.

- [ ] **Step 4: Run test to verify pass**
  Run: `cd mcp-server && npm run build && node --test test/gemini-app-trigger.test.mjs`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add mcp-server/src/gemini-app-trigger.ts mcp-server/test/gemini-app-trigger.test.mjs
  git commit -m "feat(hub): add macOS GeminiAppTrigger with clipboard/focus hygiene and Approach 2 modes"
  ```

---

### Task 5: Antigravity Local Invoker (`antigravity-invoker.ts`)

**Files:**
- Create: `mcp-server/src/antigravity-invoker.ts`
- Test: `mcp-server/test/antigravity-invoker.test.mjs`

**Interfaces:**
- Consumes: `JobBroker`, `AntigravitySession` from `./job-broker.js`; `HubConfig["antigravity"]` from `./hub-config.js`.
- Produces:
  - `InvokeAntigravityInput` (`prompt`, `workspaceRoot?`, `projectId?`, `model?`, `wait?: boolean`, `parentJobId?`, `title?`)
  - `InvokeAntigravityResult` (`ok: boolean`, `status: "completed" | "running" | "queued_manual" | "antigravity_offline" | "recursion_blocked" | "error"`, `jobId?: string`, `conversationId?: string`, `text?: string`, `transcriptPath?: string`, `reason?: string`)
  - `class AntigravityInvoker`:
    - `constructor(broker: JobBroker, config: HubConfig["antigravity"], deps?: { fetchFn?: typeof fetch; launchApp?: () => Promise<void>; pollIntervalMs?: number; appDataDir?: string })`
    - `invoke(input: InvokeAntigravityInput): Promise<InvokeAntigravityResult>`

- [ ] **Step 1: Write failing tests in `mcp-server/test/antigravity-invoker.test.mjs`**
  Use mocked `fetchFn` and `launchApp` to assert:
  1. Primary Path (`wait: true`): sends `POST http://<lsAddress>/product.v1.ConversationService/CreateConversation` with headers `Content-Type: application/json`, `Connect-Protocol-Version: 1`, `x-antigravity-csrf-token`, includes `web_ai_job(action="submit_result", job_id="...")` footer in `prompt[0].text`, and resolves immediately when `broker.submitResult(jobId, { status: "completed", markdown: "done" })` fires.
  2. Offline auto-launch: when no session is connected and `autoLaunch: true`, calls `launchApp()`, waits for session registration, then dispatches cleanly; if `launchTimeoutMs` elapses without connection, returns `{ ok: false, status: "antigravity_offline" }`.
  3. Fallback Path (session connected without `lsAddress`/`csrfToken`): enqueues incoming job and returns immediately `{ ok: true, status: "queued_manual", jobId }` even when `wait: true`.
  4. Review Focus #5 (`RUN_STATE_IDLE` safety net): if `CreateConversation` succeeds and `GetConversation` transitions to `RUN_STATE_IDLE` without `submit_result` ever being called, `invoke` resolves cleanly with `state.summary` + `transcriptPath` instead of hanging.
  5. Review Focus #5 (token redaction): if `fetchFn` rejects or returns HTTP `500` echoing the header, the returned `reason` never contains the CSRF token string.
  6. Recursion guard: passing `parentJobId` whose `depth >= maxDepth` returns `{ ok: false, status: "recursion_blocked" }`.

- [ ] **Step 2: Run test to verify failure**
  Run: `cd mcp-server && npm run build && node --test test/antigravity-invoker.test.mjs`
  Expected: FAIL (`Cannot find module '../dist/antigravity-invoker.js'`).

- [ ] **Step 3: Implement `mcp-server/src/antigravity-invoker.ts`**
  Implement `CreateConversation` + `GetConversation` calls matching spec §5.3 Flow B, redacting `csrfToken` from any error message before returning or logging. In `wait: true`, race `broker.waitForJob(jobId)` against the `GetConversation` `RUN_STATE_IDLE` watcher (giving a brief 1500ms grace period after `RUN_STATE_IDLE` for an in-flight `submit_result` before falling back to `state.summary` + transcript path).

- [ ] **Step 4: Run test to verify pass**
  Run: `cd mcp-server && npm run build && node --test test/antigravity-invoker.test.mjs`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add mcp-server/src/antigravity-invoker.ts mcp-server/test/antigravity-invoker.test.mjs
  git commit -m "feat(hub): add AntigravityInvoker with ConversationService, auto-launch, and safety net"
  ```

---

### Task 6: Singleton Hub Daemon (`hub-daemon.ts`), Thin Stdio Client (`hub-client.ts`), and E2E Integration

**Files:**
- Create: `mcp-server/src/hub-daemon.ts`
- Create: `mcp-server/src/hub-client.ts`
- Modify: `mcp-server/src/bridge.ts:183-220` (add `getBoundPort(): number` so ephemeral port `0` works cleanly in E2E tests)
- Modify: `mcp-server/src/index.ts`
- Modify: `mcp-server/package.json`
- Test: `mcp-server/test/hub-e2e.test.mjs`

**Interfaces:**
- Consumes: `hub-config.ts`, `downstream-pool.ts`, `job-broker.ts`, `gemini-app-trigger.ts`, `antigravity-invoker.ts`, `bridge.ts`, `file-broker.ts`, `metrics.ts`.
- Produces:
  - `class HubDaemon`:
    - `constructor(options?: { baseDir?: string; trigger?: GeminiAppTrigger; invokerDeps?: ...; allowLocalTest?: boolean })`
    - `start(): Promise<{ port: number; chromeBridgePort: number; token: string }>`
    - `stop(): Promise<void>`
  - Loopback JSON-RPC/HTTP API on `127.0.0.1:<hub.port>`:
    - `GET /health` (requires `Authorization: Bearer <token>`)
    - `WS /client?role=antigravity|gemini-app` (requires `Authorization: Bearer <token>` header): handles `register_session`, `list_tools`, `call_tool`, and pushes `tools_changed` events.
  - `mcp-hub-client` CLI (`dist/hub-client.js --client=antigravity|gemini-app`): bridges MCP `Server` over `StdioServerTransport` to `HubDaemon`, auto-spawning `dist/hub-daemon.js` detached via lockfile if needed.
  - `dist/index.js`: delegates directly to `runHubClient()` (default `--client=antigravity`) so existing Antigravity `mcp_config.json` paths work without breaking!

- [ ] **Step 1: Write failing E2E tests in `mcp-server/test/hub-e2e.test.mjs`**
  Start `HubDaemon` in a temp `baseDir` on ephemeral ports (`port: 0`, `chromeBridgePort: 0`) with mocked `GeminiAppTrigger` and mocked `ConversationService` fetch, connect two clients (`antigravity` and `gemini-app`), and assert:
  1. Unauthenticated HTTP `/health` and WS `/client` requests receive `401`.
  2. Role-filtered tool budgets: `antigravity` lists exactly the 4 hub tools (`web_ai_status`, `web_ai_chats`, `ask_web_ai`, `web_ai_job`) + allowed downstream tools; `gemini-app` lists exactly the 4 hub tools (`hub_status`, `hub_claim_job`, `hub_submit_result`, `invoke_antigravity`) + allowed downstream tools.
  3. Flow A E2E (`ask_web_ai` with `provider: "gemini_app"` + `file_paths`): `gemini-app` calls `hub_claim_job`, receives staged file content, calls `hub_submit_result`, and `antigravity` receives the Markdown response + `metrics` records `byProvider.gemini_app.requests === 1`.
  4. Flow A `web_ai_job(action="edit_files", provider="gemini_app")`: applies `SEARCH/REPLACE` blocks returned via `hub_submit_result` atomically and creates `.agy-backups/<backupId>/`.
  5. Flow B E2E (`invoke_antigravity` from `gemini-app` → mocked `ConversationService` → `antigravity` calls `web_ai_job(action="submit_result")` → `gemini-app` receives result).
  6. Approach 2 mode (`triggerMode: "disabled"`, `fallbackToChromeWeb: false`): `ask_web_ai(provider="gemini_app")` returns `mode_disabled` cleanly without invoking trigger, while Flow B (`invoke_antigravity`) continues working normally.
  7. Config reload (`web_ai_status(action="reload")`): triggers `tools_changed` notification to connected clients.

- [ ] **Step 2: Run E2E test to verify failure**
  Run: `cd mcp-server && npm run build && node --test test/hub-e2e.test.mjs`
  Expected: FAIL (`Cannot find module '../dist/hub-daemon.js'`).

- [ ] **Step 3: Implement `hub-daemon.ts`, `hub-client.ts`, refactor `index.ts`, and update `package.json`**
  - Move the existing 4-tool Antigravity handlers cleanly into `HubDaemon` (preserving all `v0.4.2` Chrome Web Bridge actions unchanged) while routing `provider: "auto" | "gemini_app"` to `JobBroker` + `GeminiAppTrigger` (with `silent: true` forcing Chrome Web Bridge).
  - Add the 4 `gemini-app` hub tool handlers (`hub_status`, `hub_claim_job`, `hub_submit_result`, `invoke_antigravity`).
  - Implement `hub-client.ts` with cross-platform lockfile + detached daemon spawn (`windowsHide: true`, `unref()`), forwarding `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_PROJECT_ID`, and `process.cwd()` in-memory on connect when `client === "antigravity"`.
  - Update `package.json` `version` to `"0.5.0-wip"` and `"test": "node --test test/*.test.mjs"`.

- [ ] **Step 4: Run full build & test suite**
  Run: `cd mcp-server && npm run build && npm test`
  Expected: PASS across ALL test files (`plugin.test.mjs` + all 6 new test suites).

- [ ] **Step 5: Commit**
  ```bash
  git add mcp-server/src/ mcp-server/test/hub-e2e.test.mjs mcp-server/package.json
  git commit -m "feat(hub): implement singleton agy-mcp-hub daemon, thin stdio client, and E2E bridge"
  ```

---

### Task 7: Gemini.app-First Plugin Rules, Agent Prompt, Skill & Documentation

**Files:**
- Modify: `plugin/plugin.json`
- Modify: `plugin/mcp_config.json`
- Modify: `plugin/rules/AGENTS.md`
- Modify: `plugin/agents/thinking-delegator.md`
- Modify: `plugin/skills/thinking-delegation/SKILL.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: Final tool names/actions and `unified-mcp.json` schema from Tasks 1–6, plus Phase 0 Spike findings.
- Produces: Synchronized plugin bundle (`v0.5.0-wip`) with Gemini.app-first delegation rules and clear macOS `Gemini.app` + Approach 1 / Approach 2 setup instructions.

- [ ] **Step 1: Update plugin metadata, routing rules, agent prompt, and skill**
  - `plugin/plugin.json`: bump version to `"0.5.0-wip"`, update description to cover Unified MCP Hub & `Gemini.app ⇄ Antigravity.app` bidirectional delegation.
  - `plugin/rules/AGENTS.md` & `plugin/agents/thinking-delegator.md` & `plugin/skills/thinking-delegation/SKILL.md`:
    - Document the **Gemini.app-First Routing Matrix**: default `provider: "auto"` prefers `gemini_app` on macOS for brainstorming, planning, PM review, research, synthesis, drafting, and macOS native context (Notes/Obsidian/Calendar/Messages); use `silent: true` or `provider: "gemini" | "deepseek"` for background-only / DeepSeek / parallel / cross-critique; keep code edits, shell commands, builds, tests, git, and browser DevTools in `Antigravity.app`.
    - Document `web_ai_job(action="submit_result" | "claim_incoming")` and `web_ai_status(action="reload")`.
    - Preserve strict no-bypass rule for login, CAPTCHA, Accessibility, and tool-approval checkpoints.
  - `plugin/mcp_config.json`: update args example to pass `--client=antigravity` cleanly.

- [ ] **Step 2: Update `README.md`**
  - Replace the outdated `v0.4.2` "Note on Gemini Desktop" section with full `v0.5.0` architecture diagram (Singleton Hub Daemon + `Antigravity.app` + `Gemini.app` + Chrome Web Bridge), `~/.agy-mcp-hub/unified-mcp.json` reference, step-by-step `Gemini.app` Custom Local MCP registration guide, and how to toggle between **Approach 1** (`triggerMode: "auto"`) and **Approach 2** (`triggerMode: "disabled"`).

- [ ] **Step 3: Verify build, all tests, and plugin JSON validity**
  Run: `cd mcp-server && npm run build && npm test && node -e 'JSON.parse(require("fs").readFileSync("../plugin/plugin.json","utf8")); JSON.parse(require("fs").readFileSync("../plugin/mcp_config.json","utf8")); console.log("plugin JSON OK")'`
  Expected: All unit & E2E tests PASS, `plugin JSON OK`.

- [ ] **Step 4: Commit and advance `v0.5.0-wip` tag**
  ```bash
  git add plugin/ README.md
  git commit -m "docs(plugin): update routing rules, agent, skill, and README for v0.5.0 unified MCP hub"
  git tag -f -a v0.5.0-wip -m "v0.5.0 (WIP): Unified MCP Hub & bidirectional Gemini.app <-> Antigravity.app bridge"
  ```
