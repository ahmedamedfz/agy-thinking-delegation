# Phase 0 Validation Spike Findings (`v0.5.0`)

- **Date:** 2026-12-24
- **Branch:** `v0.5.0-wip`
- **Decision:** **GO — Approach 1 (`triggerMode: "auto"`) with Approach 2 toggle (`triggerMode: "disabled"`) preserved**

---

## Spike 1 — `Gemini.app` Custom Local MCP Registration & Approval UX
- **Result:** **PASS**
- **Evidence:** Registered `spike-mcp.mjs` (Node.js stdio MCP server) via `Gemini.app` Custom Local MCP UI and called `spike_ping`.
- **Key Findings:**
  1. **`Always allow` is supported** (`Spike Ping · Always allow`), enabling hands-free Approach 1 execution after one-time user approval.
  2. **`Gemini.app` spawns custom local MCP servers with `cwd: /private/tmp`** (observed `nodeVersion: v26.9.0`, `pid: 52013`). Therefore, `hub-client.ts` **MUST resolve sibling `hub-daemon.js` via `import.meta.url` / `fileURLToPath`, never `process.cwd()`**.
  3. As expected on the `Gemini.app` side, `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` / `ANTIGRAVITY_PROJECT_ID` are absent (`false`); Antigravity's `mcp-hub-client --client=antigravity` supplies them in-memory to the Hub Daemon.

## Spike 2 — macOS Tiny UI Trigger, Accessibility, Clipboard & Focus Hygiene
- **Result:** **PASS** (after granting macOS System Events Automation permission)
- **Evidence:**
  - Before TCC approval: `osascript` timed out with AppleEvent error `-1712` (`AppleEvent timed out. (-1712)`).
  - After TCC approval: dry-run succeeded in `510ms` (`frontmostExitCode: 0`, `triggerExitCode: 0`, `previousFrontmostBundle: "com.google.antigravity"`, `triggerStdout: "Gemini"`, `clipboardPreserved: true`).
- **Key Findings:**
  1. `GeminiAppTrigger` should map **both** `-1719` / `-1002` / `assistive access` AND `-1712` (Automation permission timeout) to `status: "needs_user_action"` with clear macOS Automation/Accessibility guidance.
  2. `System Events` captures frontmost bundle ID (`com.google.antigravity`) and detects running `Gemini` (`com.google.GeminiMacOS`) cleanly in ~0.5s.

## Spike 3 — Antigravity `ConversationService` Contract & Round-Trip
- **Result:** **PASS**
- **Evidence:** Verified live round-trip `CreateConversation → GetConversation → DeleteConversation` (`HTTP 200` on all three) with `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`.
- **Key Findings:**
  1. **Response shape difference:**
     - `CreateConversation` returns `{ conversation: { id, ... } }`.
     - `GetConversation` returns the `Conversation` object **at the top level**: `{ id, metadata, annotations, state: { summary, runState, updateTime } }` (NOT wrapped in `{ conversation: ... }`).
  2. `AntigravityInvoker` MUST support top-level `GetConversation` response parsing (`res.state ?? res.conversation?.state`) and still implement the `queued_manual` fallback cleanly whenever an Antigravity MCP child process does not receive `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` in `process.env`.
