import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  GeminiAppTrigger,
  buildFolderMatchCandidates,
  buildTriggerPrompt,
  createDefaultExecRunner,
} from "../dist/gemini-app-trigger.js";

test("buildTriggerPrompt returns a single-line opaque job pointer", () => {
  const prompt = buildTriggerPrompt("job-123-abc");
  assert.equal(prompt.includes("\n"), false);
  assert.equal(prompt.includes("\r"), false);
  assert.match(prompt, /job-123-abc/);
  assert.match(prompt, /hub_claim_job/);
  assert.match(prompt, /hub_submit_result/);

  const sanitized = buildTriggerPrompt("job-456\ninjected");
  assert.equal(sanitized.includes("\n"), false);
  assert.equal(sanitized.includes("\r"), false);
});

test("non-darwin platform returns unsupported_platform without invoking osascript", async () => {
  const calls = [];
  const runner = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    return { stdout: "", stderr: "", code: 0 };
  };

  for (const platform of ["linux", "win32"]) {
    const trigger = new GeminiAppTrigger(runner, platform);
    assert.equal(await trigger.isInstalled(), false);

    const res = await trigger.dispatch({
      jobId: "job-non-darwin",
      newChat: true,
      triggerMode: "auto",
      restoreFocus: true,
      restoreFocusDelayMs: 0,
    });

    assert.equal(res.ok, false);
    assert.equal(res.status, "unsupported_platform");
  }

  // Override via options.platform on a darwin instance also rejects cleanly.
  const darwinTrigger = new GeminiAppTrigger(runner, "darwin");
  const overrideRes = await darwinTrigger.dispatch({
    jobId: "job-override-linux",
    newChat: true,
    triggerMode: "auto",
    restoreFocus: true,
    restoreFocusDelayMs: 0,
    platform: "linux",
  });
  assert.equal(overrideRes.ok, false);
  assert.equal(overrideRes.status, "unsupported_platform");
  assert.equal(calls.length, 0);
});

test('triggerMode "disabled" returns mode_disabled without invoking osascript (Approach 2)', async () => {
  const calls = [];
  const runner = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    return { stdout: "", stderr: "", code: 0 };
  };

  const trigger = new GeminiAppTrigger(runner, "darwin");
  const res = await trigger.dispatch({
    jobId: "job-disabled-1",
    newChat: true,
    triggerMode: "disabled",
    restoreFocus: true,
    restoreFocusDelayMs: 0,
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, "mode_disabled");
  assert.equal(calls.length, 0);
});

test('triggerMode "notify" sends macOS notification containing jobId without touching clipboard', async () => {
  const calls = [];
  const runner = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    return { stdout: "", stderr: "", code: 0 };
  };

  const trigger = new GeminiAppTrigger(runner, "darwin");
  const res = await trigger.dispatch({
    jobId: "job-notify-42",
    newChat: true,
    triggerMode: "notify",
    restoreFocus: true,
    restoreFocusDelayMs: 0,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, "notified");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "osascript");
  const script = calls[0].args.join("\n");
  assert.match(script, /display notification/i);
  assert.match(script, /job-notify-42/);
});

test('triggerMode "auto" saves clipboard, captures frontmost app, triggers Gemini with Cmd+N, restores clipboard and focus', async () => {
  const originalClipboard = "sensitive user clipboard text\nline 2";
  const calls = [];

  const runner = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    if (cmd === "pbpaste") {
      return { stdout: originalClipboard, stderr: "", code: 0 };
    }
    if (cmd === "osascript") {
      const joined = args.join("\n");
      if (joined.includes("bundle identifier of first application process")) {
        return { stdout: "com.google.antigravity\n", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: "", code: 0 };
  };

  const trigger = new GeminiAppTrigger(runner, "darwin");
  const res = await trigger.dispatch({
    jobId: "job-auto-99",
    newChat: true,
    triggerMode: "auto",
    restoreFocus: true,
    restoreFocusDelayMs: 0,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, "triggered");
  assert.equal(res.previousAppBundleId, "com.google.antigravity");

  assert.equal(calls.length, 6);
  assert.equal(calls[0].cmd, "pbpaste");
  assert.equal(calls[1].cmd, "osascript");
  assert.match(calls[1].args.join("\n"), /bundle identifier/);

  assert.equal(calls[2].cmd, "pbcopy");
  assert.equal(calls[2].input, buildTriggerPrompt("job-auto-99"));

  assert.equal(calls[3].cmd, "osascript");
  const triggerScript = calls[3].args.join("\n");
  assert.match(triggerScript, /tell application "Gemini" to activate/);
  assert.match(triggerScript, /Switch to Task/);
  const guardIdx = triggerScript.indexOf(
    'if not ((exists application process "Gemini") and (frontmost of application process "Gemini")) then error "Gemini did not become frontmost" number -1719'
  );
  const newChatIdx = triggerScript.indexOf('keystroke "n" using command down');
  const pasteIdx = triggerScript.indexOf('keystroke "v" using command down');
  const returnIdx = triggerScript.indexOf("key code 36");
  assert.ok(guardIdx > 0, "Expected post-loop frontmost guard in AppleScript");
  assert.ok(guardIdx < newChatIdx, "Frontmost guard must precede Cmd+N");
  assert.ok(guardIdx < pasteIdx, "Frontmost guard must precede Cmd+V");
  assert.ok(guardIdx < returnIdx, "Frontmost guard must precede Return");

  assert.equal(calls[4].cmd, "pbcopy");
  assert.equal(calls[4].input, originalClipboard);

  assert.equal(calls[5].cmd, "osascript");
  assert.match(calls[5].args.join("\n"), /com\.google\.antigravity/);
  assert.match(calls[5].args.join("\n"), /activate/);
});

test('triggerMode "auto" with newChat=false and restoreFocus=false omits Cmd+N and skips focus restore', async () => {
  const originalClipboard = "existing clipboard";
  const calls = [];

  const runner = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    if (cmd === "pbpaste") {
      return { stdout: originalClipboard, stderr: "", code: 0 };
    }
    if (cmd === "osascript" && args.join("\n").includes("bundle identifier")) {
      return { stdout: "com.google.antigravity\n", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: "", code: 0 };
  };

  const trigger = new GeminiAppTrigger(runner, "darwin");
  const res = await trigger.dispatch({
    jobId: "job-cont-1",
    newChat: false,
    triggerMode: "auto",
    restoreFocus: false,
    restoreFocusDelayMs: 0,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, "triggered");
  assert.equal(calls.length, 5);

  const triggerScript = calls[3].args.join("\n");
  assert.equal(triggerScript.includes('keystroke "n"'), false);
  assert.match(triggerScript, /keystroke "v" using command down/);
  assert.match(triggerScript, /key code 36/);

  // Clipboard must still be restored.
  assert.equal(calls[4].cmd, "pbcopy");
  assert.equal(calls[4].input, originalClipboard);
});

test("Review Focus #4: Accessibility error (-1719 / not allowed assistive access) still restores pasteboard in finally and returns needs_user_action", async () => {
  const originalClipboard = "do-not-lose-this-clipboard-secret";
  const calls = [];

  const runner = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    if (cmd === "pbpaste") {
      return { stdout: originalClipboard, stderr: "", code: 0 };
    }
    if (cmd === "osascript") {
      const joined = args.join("\n");
      if (joined.includes("bundle identifier")) {
        return { stdout: "com.google.antigravity\n", stderr: "", code: 0 };
      }
      throw new Error("System Events got an error: osascript is not allowed assistive access. (-1719)");
    }
    return { stdout: "", stderr: "", code: 0 };
  };

  const trigger = new GeminiAppTrigger(runner, "darwin");
  const res = await trigger.dispatch({
    jobId: "job-a11y-fail",
    newChat: true,
    triggerMode: "auto",
    restoreFocus: true,
    restoreFocusDelayMs: 0,
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, "needs_user_action");
  assert.equal(res.previousAppBundleId, "com.google.antigravity");
  assert.match(res.reason ?? "", /Accessibility/i);
  assert.equal((res.reason ?? "").includes(originalClipboard), false);

  const pbcopyCalls = calls.filter((c) => c.cmd === "pbcopy");
  assert.equal(pbcopyCalls.length, 2);
  assert.equal(pbcopyCalls[0].input, buildTriggerPrompt("job-a11y-fail"));
  assert.equal(pbcopyCalls[1].input, originalClipboard);
});

test("TCC error variants (-1712 AppleEvent timed out, -1743, -1002) map to needs_user_action and restore clipboard", async () => {
  const originalClipboard = "saved-before-tcc-failure";

  for (const stderrMsg of [
    "execution error: System Events got an error: AppleEvent timed out. (-1712)",
    "execution error: Not authorized to send Apple events to System Events. (-1743)",
    "execution error: System Events got an error: osascript is not allowed assistive access. (-1002)",
  ]) {
    const calls = [];
    const runner = async (cmd, args, input) => {
      calls.push({ cmd, args, input });
      if (cmd === "pbpaste") {
        return { stdout: originalClipboard, stderr: "", code: 0 };
      }
      if (cmd === "osascript") {
        const joined = args.join("\n");
        if (joined.includes("bundle identifier")) {
          // Simulate -1712 on frontmost query vs -1002/-1743 during keystroke trigger.
          if (stderrMsg.includes("-1712")) {
            return { stdout: "", stderr: stderrMsg, code: 1 };
          }
          return { stdout: "com.google.antigravity\n", stderr: "", code: 0 };
        }
        return { stdout: "", stderr: stderrMsg, code: 1 };
      }
      return { stdout: "", stderr: "", code: 0 };
    };

    const trigger = new GeminiAppTrigger(runner, "darwin");
    const res = await trigger.dispatch({
      jobId: "job-tcc-variant",
      newChat: true,
      triggerMode: "auto",
      restoreFocus: true,
      restoreFocusDelayMs: 0,
    });

    assert.equal(res.ok, false);
    assert.equal(res.status, "needs_user_action");
    assert.match(res.reason ?? "", /Automation|Accessibility/i);

    const pbcopyCalls = calls.filter((c) => c.cmd === "pbcopy");
    if (pbcopyCalls.length > 0) {
      assert.equal(pbcopyCalls[pbcopyCalls.length - 1].input, originalClipboard);
    }
  }
});

test("generic osascript failure still restores pasteboard and returns error", async () => {
  const originalClipboard = "user-clipboard-preserved";
  const calls = [];

  const runner = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    if (cmd === "pbpaste") {
      return { stdout: originalClipboard, stderr: "", code: 0 };
    }
    if (cmd === "osascript") {
      if (args.join("\n").includes("bundle identifier")) {
        return { stdout: "com.google.antigravity\n", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: 'Can\'t get application "Gemini". (-1728)', code: 1 };
    }
    return { stdout: "", stderr: "", code: 0 };
  };

  const trigger = new GeminiAppTrigger(runner, "darwin");
  const res = await trigger.dispatch({
    jobId: "job-missing-app",
    newChat: true,
    triggerMode: "auto",
    restoreFocus: true,
    restoreFocusDelayMs: 0,
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, "error");
  assert.match(res.reason ?? "", /1728|Gemini/i);
  const pbcopyCalls = calls.filter((c) => c.cmd === "pbcopy");
  assert.equal(pbcopyCalls.length, 2);
  assert.equal(pbcopyCalls[1].input, originalClipboard);
});

test("isInstalled checks appPath on darwin and falls back to mdfind", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-gemini-app-check-"));
  try {
    const fakeApp = path.join(tmpDir, "Gemini.app");
    await fs.mkdir(fakeApp);

    let mdfindCalled = false;
    const runner = async (cmd, args) => {
      if (cmd === "mdfind") mdfindCalled = true;
      return { stdout: "/Users/test/Applications/Gemini.app\n", stderr: "", code: 0 };
    };

    const presentTrigger = new GeminiAppTrigger(runner, "darwin", fakeApp);
    assert.equal(await presentTrigger.isInstalled(), true);
    assert.equal(mdfindCalled, false);

    const missingPath = path.join(tmpDir, "Missing.app");
    const fallbackTrigger = new GeminiAppTrigger(runner, "darwin", missingPath);
    assert.equal(await fallbackTrigger.isInstalled(), true);
    assert.equal(mdfindCalled, true);

    const emptyRunner = async () => ({ stdout: "", stderr: "", code: 0 });
    const notInstalledTrigger = new GeminiAppTrigger(emptyRunner, "darwin", missingPath);
    assert.equal(await notInstalledTrigger.isInstalled(), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("frontmost guard failure maps to needs_user_action and restores clipboard", async () => {
  const originalClipboard = "clipboard-before-focus-fail";
  const calls = [];
  const runner = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    if (cmd === "pbpaste") {
      return { stdout: originalClipboard, stderr: "", code: 0 };
    }
    if (cmd === "osascript") {
      if (args.join("\n").includes("bundle identifier")) {
        return { stdout: "com.google.antigravity\n", stderr: "", code: 0 };
      }
      return {
        stdout: "",
        stderr: "execution error: Gemini did not become frontmost (-1719)",
        code: 1,
      };
    }
    return { stdout: "", stderr: "", code: 0 };
  };

  const trigger = new GeminiAppTrigger(runner, "darwin");
  const res = await trigger.dispatch({
    jobId: "job-frontmost-guard",
    newChat: false,
    triggerMode: "auto",
    restoreFocus: true,
    restoreFocusDelayMs: 0,
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, "needs_user_action");
  assert.match(res.reason ?? "", /did not become frontmost/i);
  const pbcopyCalls = calls.filter((c) => c.cmd === "pbcopy");
  assert.equal(pbcopyCalls.length, 2);
  assert.equal(pbcopyCalls[1].input, originalClipboard);
});

test("createDefaultExecRunner times out hung processes with -1712 and maps cleanly to needs_user_action", async () => {
  const runner = createDefaultExecRunner(100);
  const start = Date.now();
  const res = await runner(process.execPath, [
    "-e",
    'process.on("SIGTERM", () => {}); setInterval(() => {}, 60000);',
  ]);
  const elapsed = Date.now() - start;

  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /timed out/i);
  assert.match(res.stderr, /-1712/);
  assert.ok(elapsed < 2000, `Expected timeout quickly, took ${elapsed}ms`);

  const trigger = new GeminiAppTrigger(
    async (cmd, args, input) => {
      if (cmd === "pbpaste") return { stdout: "saved", stderr: "", code: 0 };
      if (cmd === "pbcopy") return { stdout: "", stderr: "", code: 0 };
      if (cmd === "osascript" && args.join("\n").includes("bundle identifier")) {
        return { stdout: "com.google.antigravity\n", stderr: "", code: 0 };
      }
      return await runner(process.execPath, ["-e", "setInterval(() => {}, 60000);"], input);
    },
    "darwin"
  );
  const dispatchRes = await trigger.dispatch({
    jobId: "job-hung-osascript",
    newChat: false,
    triggerMode: "auto",
    restoreFocus: false,
    restoreFocusDelayMs: 0,
  });
  assert.equal(dispatchRes.ok, false);
  assert.equal(dispatchRes.status, "needs_user_action");
  assert.match(dispatchRes.reason ?? "", /-1712|timed out/i);
});

test("buildFolderMatchCandidates collapses homeDir to ~, walks parents, and excludes ~ and /", () => {
  assert.deepEqual(buildFolderMatchCandidates(undefined, "/Users/alice"), []);
  assert.deepEqual(buildFolderMatchCandidates("   ", "/Users/alice"), []);
  assert.deepEqual(buildFolderMatchCandidates("/Users/alice", "/Users/alice"), []);
  assert.deepEqual(buildFolderMatchCandidates("~", "/Users/alice"), []);
  assert.deepEqual(buildFolderMatchCandidates("/", "/Users/alice"), []);

  assert.deepEqual(
    buildFolderMatchCandidates(
      "/Users/alice/Projects/antigravity/agy-thinking-delegation/",
      "/Users/alice"
    ),
    [
      "~/Projects/antigravity/agy-thinking-delegation",
      "~/Projects/antigravity",
      "~/Projects",
    ]
  );

  assert.deepEqual(
    buildFolderMatchCandidates("~/Projects/app/sub", "/Users/alice"),
    ["~/Projects/app/sub", "~/Projects/app", "~/Projects"]
  );

  assert.deepEqual(
    buildFolderMatchCandidates("/opt/work/repo/", "/Users/alice"),
    ["/opt/work/repo", "/opt/work", "/opt"]
  );
});

test('triggerMode "auto" with workspaceRoot injects Folders selection after Switch to Task and before Cmd+V, with Escape fallback', async () => {
  const calls = [];
  const runner = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    if (cmd === "pbpaste") return { stdout: "saved", stderr: "", code: 0 };
    if (cmd === "osascript" && args.join("\n").includes("bundle identifier")) {
      return { stdout: "com.google.antigravity\n", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: "", code: 0 };
  };

  const trigger = new GeminiAppTrigger(runner, "darwin");
  const home = os.homedir();
  const res = await trigger.dispatch({
    jobId: "job-folder-1",
    newChat: true,
    triggerMode: "auto",
    restoreFocus: false,
    restoreFocusDelayMs: 0,
    workspaceRoot: path.posix.join(home, "Projects", "antigravity", "agy-thinking-delegation"),
  });

  assert.equal(res.ok, true);
  const triggerScript = calls[3].args.join("\n");
  const switchIdx = triggerScript.indexOf("Switch to Task");
  const foldersIdx = triggerScript.indexOf('if bHelp is "Folders"');
  const candidateIdx = triggerScript.indexOf('"~/Projects/antigravity/agy-thinking-delegation"');
  const escapeIdx = triggerScript.indexOf("key code 53");
  const pasteIdx = triggerScript.indexOf('keystroke "v" using command down');

  assert.ok(switchIdx > 0, "Expected Switch to Task");
  assert.ok(foldersIdx > switchIdx, "Folders selection must run after Switch to Task");
  assert.ok(candidateIdx > foldersIdx, "Expected tilde-collapsed candidate in script");
  assert.ok(escapeIdx > candidateIdx, "Expected Escape fallback when no folder matches");
  assert.ok(pasteIdx > escapeIdx, "Cmd+V must run after Folders selection");
  assert.equal(triggerScript.includes("Add new folder"), false);
});

test('triggerMode "auto" without workspaceRoot omits Folders selection block', async () => {
  const calls = [];
  const runner = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    if (cmd === "pbpaste") return { stdout: "saved", stderr: "", code: 0 };
    if (cmd === "osascript" && args.join("\n").includes("bundle identifier")) {
      return { stdout: "com.google.antigravity\n", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: "", code: 0 };
  };

  const trigger = new GeminiAppTrigger(runner, "darwin");
  const res = await trigger.dispatch({
    jobId: "job-no-folder",
    newChat: true,
    triggerMode: "auto",
    restoreFocus: false,
    restoreFocusDelayMs: 0,
  });

  assert.equal(res.ok, true);
  const triggerScript = calls[3].args.join("\n");
  assert.equal(triggerScript.includes('if bHelp is "Folders"'), false);
  assert.equal(triggerScript.includes("folderCandidates"), false);
});
