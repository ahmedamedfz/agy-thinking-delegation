import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { TriggerMode } from "./hub-config.js";

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export type ExecRunner = (
  cmd: string,
  args: string[],
  input?: string
) => Promise<ExecResult>;

export interface TriggerDispatchOptions {
  jobId: string;
  newChat: boolean;
  triggerMode: TriggerMode;
  restoreFocus: boolean;
  restoreFocusDelayMs: number;
  platform?: NodeJS.Platform;
  workspaceRoot?: string;
}

export type TriggerDispatchStatus =
  | "triggered"
  | "notified"
  | "mode_disabled"
  | "unsupported_platform"
  | "needs_user_action"
  | "error";

export interface TriggerDispatchResult {
  ok: boolean;
  status: TriggerDispatchStatus;
  reason?: string;
  previousAppBundleId?: string;
}

const GEMINI_APP_PATH = "/Applications/Gemini.app";
const GEMINI_BUNDLE_ID = "com.google.GeminiMacOS";
const DEFAULT_EXEC_TIMEOUT_MS = 15_000;

const FRONTMOST_BUNDLE_SCRIPT =
  'tell application "System Events" to get bundle identifier of first application process whose frontmost is true';

/**
 * Builds the opaque single-line pointer pasted into Gemini.app so file contents
 * and full prompts stay strictly on the MCP data plane.
 */
export function buildTriggerPrompt(jobId: string): string {
  const safeJobId = jobId.replace(/[\r\n]+/g, " ").trim();
  return `[AGY-HUB job:${safeJobId}] @agy-thinking-delegation Call MCP tool hub_claim_job(job_id="${safeJobId}") directly (do not use run_command or connect_folders), complete the task, then call MCP tool hub_submit_result(job_id="${safeJobId}", ...).`;
}

export function createDefaultExecRunner(
  timeoutMs: number = DEFAULT_EXEC_TIMEOUT_MS
): ExecRunner {
  return (cmd, args, input) =>
    new Promise<ExecResult>((resolve, reject) => {
      const child = spawn(cmd, args, {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      let killTimer: NodeJS.Timeout | undefined;

      const finishResolve = (result: ExecResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        resolve(result);
      };

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        reject(err);
      };

      const timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // Process may have already exited.
        }
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process may have already exited.
          }
          child.stdout.destroy();
          child.stderr.destroy();
          const timeoutMsg = `Command "${cmd}" timed out after ${timeoutMs}ms (-1712)`;
          finishResolve({
            stdout,
            stderr: stderr.trim()
              ? `${stderr.trim()}\n${timeoutMsg}`
              : timeoutMsg,
            code: 124,
          });
        }, 150);
        killTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.stdin.on("error", () => {
        // Ignore EPIPE if child closes stdin early; close event reports exit code.
      });
      child.on("error", (err) => {
        finishReject(err);
      });
      child.on("close", (code) => {
        if (timedOut) {
          const timeoutMsg = `Command "${cmd}" timed out after ${timeoutMs}ms (-1712)`;
          finishResolve({
            stdout,
            stderr: stderr.trim()
              ? `${stderr.trim()}\n${timeoutMsg}`
              : timeoutMsg,
            code: 124,
          });
          return;
        }
        finishResolve({
          stdout,
          stderr,
          code: code ?? 1,
        });
      });

      if (input !== undefined) {
        child.stdin.write(input, "utf8");
      }
      child.stdin.end();
    });
}

export const defaultExecRunner: ExecRunner = createDefaultExecRunner();

function escapeAppleScriptString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, " ");
}

/**
 * Builds ordered folder-matching candidates (most-specific to least-specific)
 * formatted to match Gemini.app's Folders dropdown (`~/...` under homeDir, or
 * absolute paths outside homeDir), excluding bare `~` and `/`.
 */
export function buildFolderMatchCandidates(
  workspaceRoot?: string,
  homeDir: string = os.homedir()
): string[] {
  if (!workspaceRoot) return [];
  const trimmed = workspaceRoot.trim();
  if (!trimmed) return [];

  const normHome = path.posix.normalize(homeDir.replace(/\\/g, "/")).replace(/\/+$/, "");
  let resolved = trimmed.replace(/\\/g, "/");
  if (resolved === "~") {
    resolved = normHome;
  } else if (resolved.startsWith("~/")) {
    resolved = `${normHome}/${resolved.slice(2)}`;
  }
  resolved = path.posix.normalize(resolved);
  if (resolved.length > 1) {
    resolved = resolved.replace(/\/+$/, "");
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  let current = resolved;

  while (current && current !== "/" && current !== normHome) {
    const formatted =
      normHome && current.startsWith(`${normHome}/`)
        ? `~/${current.slice(normHome.length + 1)}`
        : current;
    if (formatted !== "~" && formatted !== "/" && !seen.has(formatted)) {
      seen.add(formatted);
      candidates.push(formatted);
    }
    const parent = path.posix.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return candidates;
}

function buildFolderSelectionBlock(folderCandidates: string[]): string[] {
  const appleScriptList = folderCandidates
    .map((c) => `"${escapeAppleScriptString(c)}"`)
    .join(", ");
  return [
    "  try",
    "    set targetSA to missing value",
    "    set folderBtn to missing value",
    "    set alreadyHasFolder to false",
    "    set menuOpened to false",
    '    tell window 1 of application process "Gemini"',
    "      set candidateSAs to {}",
    "      try",
    "        repeat with grp in groups of splitter group 1 of group 1",
    "          repeat with sa in scroll areas of grp",
    "            set end of candidateSAs to sa",
    "          end repeat",
    "        end repeat",
    "      end try",
    "      try",
    "        repeat with sa in scroll areas of group 1",
    "          set end of candidateSAs to sa",
    "        end repeat",
    "      end try",
    "      repeat with sa in candidateSAs",
    "        repeat with b in buttons of sa",
    '          set bHelp to ""',
    "          try",
    "            set bHelp to help of b",
    "          end try",
    '          if bHelp is "Folders" then',
    "            set targetSA to sa",
    "            set folderBtn to b",
    "            exit repeat",
    '          else if bHelp is "Remove this selection" then',
    "            set targetSA to sa",
    "            set alreadyHasFolder to true",
    "            exit repeat",
    "          end if",
    "        end repeat",
    "        if targetSA is not missing value then exit repeat",
    "      end repeat",
    "    end tell",
    "    if targetSA is not missing value and not alreadyHasFolder and folderBtn is not missing value then",
    "      click folderBtn",
    "      set menuOpened to true",
    "      delay 0.25",
    `      set folderCandidates to {${appleScriptList}}`,
    "      set matchedFolder to false",
    "      set folderScroll to missing value",
    "      if (count of menus of targetSA) > 0 then",
    "        set fMenu to menu 1 of targetSA",
    "        repeat with mi in menu items of fMenu",
    "          repeat with u in UI elements of mi",
    '            if (role of u) is "AXScrollArea" then',
    "              set folderScroll to u",
    "              exit repeat",
    "            end if",
    "          end repeat",
    "          if folderScroll is not missing value then exit repeat",
    "        end repeat",
    "        if folderScroll is not missing value then",
    "          repeat with cand in folderCandidates",
    "            set candText to cand as text",
    "            repeat with subMi in menu items of folderScroll",
    '              set subPath to ""',
    "              try",
    "                set subPath to value of static text 2 of subMi",
    "              end try",
    "              if subPath is candText then",
    "                set isSelected to false",
    "                try",
    '                  if (value of attribute "AXSelected" of subMi) is true then set isSelected to true',
    "                end try",
    "                if not isSelected then",
    "                  click subMi",
    "                  delay 0.2",
    "                else",
    "                  key code 53",
    "                  delay 0.1",
    "                end if",
    "                set menuOpened to false",
    "                set matchedFolder to true",
    "                exit repeat",
    "              end if",
    "            end repeat",
    "            if matchedFolder then exit repeat",
    "          end repeat",
    "        end if",
    "        if not matchedFolder then",
    "          key code 53",
    "          set menuOpened to false",
    "          delay 0.1",
    "        end if",
    "      end if",
    "    end if",
    "    if targetSA is not missing value then",
    "      try",
    "        set focused of text area 1 of scroll area 1 of targetSA to true",
    "      end try",
    "    end if",
    "  on error",
    "    if menuOpened then",
    "      try",
    "        key code 53",
    "      end try",
    "    end if",
    "  end try",
  ];
}

function buildGeminiTriggerScript(
  newChat: boolean,
  folderCandidates: string[] = []
): string {
  const lines = [
    'tell application "Gemini" to activate',
    'tell application "System Events"',
    "  repeat 30 times",
    '    if (exists application process "Gemini") and (frontmost of application process "Gemini") then exit repeat',
    "    delay 0.1",
    "  end repeat",
    '  if not ((exists application process "Gemini") and (frontmost of application process "Gemini")) then error "Gemini did not become frontmost" number -1719',
    "  delay 0.1",
  ];
  if (newChat) {
    lines.push('  keystroke "n" using command down', "  delay 0.15");
  }
  lines.push(
    "  try",
    '    if exists menu item "Switch to Task" of menu "View" of menu bar 1 of application process "Gemini" then',
    '      click menu item "Switch to Task" of menu "View" of menu bar 1 of application process "Gemini"',
    "      delay 0.15",
    "    end if",
    "  end try"
  );
  if (folderCandidates.length > 0) {
    lines.push(...buildFolderSelectionBlock(folderCandidates));
  }
  lines.push(
    '  keystroke "v" using command down',
    "  delay 0.1",
    "  key code 36",
    "end tell"
  );
  return lines.join("\n");
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function extractExecFailure(res: ExecResult): string {
  return res.stderr.trim() || res.stdout.trim() || `exit code ${res.code}`;
}

/**
 * Maps macOS Accessibility & Automation TCC failures (-1719, -1002, -1743, -1712)
 * to actionable user guidance.
 */
function classifyTccError(message: string): string | undefined {
  const lower = message.toLowerCase();
  const isAccessibility =
    /(?:^|\D)-?1719(?:\D|$)/.test(lower) ||
    /(?:^|\D)-?1002(?:\D|$)/.test(lower) ||
    lower.includes("assistive access") ||
    lower.includes("not allowed to send keystrokes");
  const isAutomation =
    /(?:^|\D)-?1743(?:\D|$)/.test(lower) ||
    /(?:^|\D)-?1712(?:\D|$)/.test(lower) ||
    lower.includes("not authorized to send apple events") ||
    lower.includes("appleevent timed out");

  if (!isAccessibility && !isAutomation) {
    return undefined;
  }

  if (isAccessibility && !isAutomation) {
    return `macOS Accessibility permission required (${message}). Enable Accessibility access for your host app/terminal in System Settings -> Privacy & Security -> Accessibility.`;
  }

  return `macOS Automation/Accessibility permission required (${message}). Enable Automation access to control "System Events" and "Gemini", and Accessibility access in System Settings -> Privacy & Security.`;
}

function mapFailureResult(
  prefix: string,
  message: string,
  previousAppBundleId?: string
): TriggerDispatchResult {
  if (message.toLowerCase().includes("gemini did not become frontmost")) {
    return {
      ok: false,
      status: "needs_user_action",
      reason: `Gemini.app did not become frontmost (${message}); aborting keystroke trigger to avoid typing into the wrong app. Ensure Gemini.app is running and Automation/Accessibility permissions are granted.`,
      ...(previousAppBundleId ? { previousAppBundleId } : {}),
    };
  }
  const tccHint = classifyTccError(message);
  if (tccHint) {
    return {
      ok: false,
      status: "needs_user_action",
      reason: tccHint,
      ...(previousAppBundleId ? { previousAppBundleId } : {}),
    };
  }
  return {
    ok: false,
    status: "error",
    reason: `${prefix}: ${message}`,
    ...(previousAppBundleId ? { previousAppBundleId } : {}),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class GeminiAppTrigger {
  private readonly runner: ExecRunner;
  private readonly platform: NodeJS.Platform;
  private readonly appPath: string;

  constructor(
    runner: ExecRunner = defaultExecRunner,
    platform: NodeJS.Platform = process.platform,
    appPath: string = GEMINI_APP_PATH
  ) {
    this.runner = runner;
    this.platform = platform;
    this.appPath = appPath;
  }

  async isInstalled(): Promise<boolean> {
    if (this.platform !== "darwin") {
      return false;
    }
    try {
      await fs.access(this.appPath);
      return true;
    } catch {
      try {
        const res = await this.runner("mdfind", [
          `kMDItemCFBundleIdentifier == '${GEMINI_BUNDLE_ID}'`,
        ]);
        return res.code === 0 && res.stdout.trim().length > 0;
      } catch {
        return false;
      }
    }
  }

  async dispatch(options: TriggerDispatchOptions): Promise<TriggerDispatchResult> {
    const platform = options.platform ?? this.platform;
    if (platform !== "darwin") {
      return {
        ok: false,
        status: "unsupported_platform",
        reason: `Gemini.app trigger is only supported on macOS (darwin), got "${platform}".`,
      };
    }

    if (options.triggerMode === "disabled") {
      return {
        ok: false,
        status: "mode_disabled",
        reason: "Gemini.app UI trigger is disabled (triggerMode: disabled).",
      };
    }

    if (options.triggerMode === "notify") {
      return this.dispatchNotify(options.jobId);
    }

    return this.dispatchAuto(options);
  }

  private async dispatchNotify(jobId: string): Promise<TriggerDispatchResult> {
    const safeJobId = escapeAppleScriptString(jobId);
    const script = `display notification "Pending job ${safeJobId} — run hub_claim_job in Gemini.app" with title "Antigravity MCP Hub"`;
    try {
      const res = await this.runner("osascript", ["-e", script]);
      if (res.code !== 0) {
        return mapFailureResult(
          "Failed to display macOS notification",
          extractExecFailure(res)
        );
      }
      return { ok: true, status: "notified" };
    } catch (err) {
      return mapFailureResult(
        "Failed to display macOS notification",
        extractErrorMessage(err)
      );
    }
  }

  private async captureFrontmostBundleId(): Promise<{
    bundleId?: string;
    tccError?: string;
  }> {
    try {
      const res = await this.runner("osascript", [
        "-e",
        FRONTMOST_BUNDLE_SCRIPT,
      ]);
      if (res.code !== 0) {
        const msg = extractExecFailure(res);
        const tccHint = classifyTccError(msg);
        if (tccHint) {
          return { tccError: tccHint };
        }
        return {};
      }
      const trimmed = res.stdout.trim();
      return { bundleId: trimmed.length > 0 ? trimmed : undefined };
    } catch (err) {
      const msg = extractErrorMessage(err);
      const tccHint = classifyTccError(msg);
      if (tccHint) {
        return { tccError: tccHint };
      }
      return {};
    }
  }

  private async dispatchAuto(
    options: TriggerDispatchOptions
  ): Promise<TriggerDispatchResult> {
    let savedClipboard = "";
    try {
      const pasteRes = await this.runner("pbpaste", []);
      if (pasteRes.code !== 0) {
        return {
          ok: false,
          status: "error",
          reason: `Failed to read macOS pasteboard (pbpaste exited with ${pasteRes.code}).`,
        };
      }
      savedClipboard = pasteRes.stdout;
    } catch (err) {
      return {
        ok: false,
        status: "error",
        reason: `Failed to read macOS pasteboard: ${extractErrorMessage(err)}`,
      };
    }

    const frontmost = await this.captureFrontmostBundleId();
    if (frontmost.tccError) {
      return {
        ok: false,
        status: "needs_user_action",
        reason: frontmost.tccError,
      };
    }
    const previousAppBundleId = frontmost.bundleId;

    const triggerPrompt = buildTriggerPrompt(options.jobId);
    let clipboardRestored = false;
    const restoreClipboard = async (): Promise<void> => {
      if (clipboardRestored) return;
      clipboardRestored = true;
      try {
        await this.runner("pbcopy", [], savedClipboard);
      } catch {
        // Never throw from cleanup or expose clipboard contents.
      }
    };

    try {
      const copyRes = await this.runner("pbcopy", [], triggerPrompt);
      if (copyRes.code !== 0) {
        return {
          ok: false,
          status: "error",
          reason: `Failed to write trigger prompt to pasteboard (pbcopy exited with ${copyRes.code}).`,
          previousAppBundleId,
        };
      }

      const folderCandidates = buildFolderMatchCandidates(options.workspaceRoot);
      const script = buildGeminiTriggerScript(options.newChat, folderCandidates);
      const triggerRes = await this.runner("osascript", ["-e", script]);
      // Restore the user's clipboard immediately before any focus-restore delay.
      await restoreClipboard();

      if (triggerRes.code !== 0) {
        return mapFailureResult(
          "Gemini.app UI trigger failed",
          extractExecFailure(triggerRes),
          previousAppBundleId
        );
      }
    } catch (err) {
      return mapFailureResult(
        "Gemini.app UI trigger failed",
        extractErrorMessage(err),
        previousAppBundleId
      );
    } finally {
      await restoreClipboard();
    }

    if (
      options.restoreFocus &&
      previousAppBundleId &&
      previousAppBundleId !== GEMINI_BUNDLE_ID
    ) {
      if (options.restoreFocusDelayMs > 0) {
        await sleep(options.restoreFocusDelayMs);
      }
      const safeBundleId = escapeAppleScriptString(previousAppBundleId);
      try {
        await this.runner("osascript", [
          "-e",
          `tell application id "${safeBundleId}" to activate`,
        ]);
      } catch {
        // Focus restoration is best-effort once Gemini.app has received the trigger.
      }
    }

    return {
      ok: true,
      status: "triggered",
      previousAppBundleId,
    };
  }
}
