(() => {
  if (globalThis.__AGY_DEEPSEEK_ADAPTER_LOADED__) return;
  globalThis.__AGY_DEEPSEEK_ADAPTER_LOADED__ = true;

  const {
    sleep,
    isVisible,
    queryFirst,
    queryAllMatching,
    detectVerificationChallenge,
    domToMarkdown,
    waitForStableResponse,
  } = globalThis.AgyCommon;

  const SELECTORS = {
    input: [
      "textarea#chat-input",
      'textarea[placeholder*="DeepSeek" i]',
      'textarea[placeholder*="Message" i]',
      'textarea[placeholder*="Ask" i]',
      "textarea",
    ],
    sendButton: [
      'div[role="button"][aria-disabled="false"]:has(svg)',
      'button[aria-label*="Send" i]',
      'button[type="submit"]',
    ],
    stopButton: [
      'div[role="button"][aria-label*="Stop" i]',
      'button[aria-label*="Stop" i]',
      '[data-testid="stop-button"]',
    ],
    newChatButton: [
      'div[role="button"][aria-label*="New chat" i]',
      'button[aria-label*="New chat" i]',
      'a[href="/"]',
    ],
    responses: [
      ".ds-markdown.ds-markdown--block",
      ".ds-markdown",
      '[class*="ds-markdown"]',
    ],
  };

  function checkLoginNeeded() {
    if (
      window.location.pathname.includes("sign_in") ||
      window.location.pathname.includes("login")
    ) {
      return "DeepSeek requires signing in. Please sign in on the pinned DeepSeek tab.";
    }
    const passwordInput = document.querySelector('input[type="password"]');
    if (passwordInput && isVisible(passwordInput)) {
      return "DeepSeek login form detected. Please sign in on the pinned DeepSeek tab.";
    }
    return null;
  }

  async function maybeStartNewChat() {
    const existing = queryAllMatching(SELECTORS.responses);
    if (existing.length === 0) return;

    // Look for a visible "New chat" button by text or aria-label
    const directBtn = queryFirst(SELECTORS.newChatButton);
    if (directBtn) {
      directBtn.click();
      await sleep(900);
      return;
    }

    const candidates = Array.from(document.querySelectorAll('div[role="button"], button, a'));
    const byText = candidates.find(
      (el) => isVisible(el) && /^new chat$/i.test((el.textContent || "").trim())
    );
    if (byText) {
      byText.click();
      await sleep(900);
    }
  }

  function setReactTextareaValue(textarea, value) {
    textarea.focus();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set;
    if (setter) {
      setter.call(textarea, value);
    } else {
      textarea.value = value;
    }
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function isGenerating() {
    const stopBtn = queryFirst(SELECTORS.stopButton);
    if (stopBtn && isVisible(stopBtn)) return true;
    // DeepSeek sometimes renders a square stop icon inside the composer action button while streaming
    const stopRect = document.querySelector('div[role="button"] svg rect[width="10"], div[role="button"] svg rect[width="12"]');
    if (stopRect && isVisible(stopRect)) return true;
    return false;
  }

  function extractAnswerMarkdown(el) {
    // Clone and strip any reasoning/thinking trace containers so only the final answer consumes Agy tokens
    const clone = el.cloneNode(true);
    const thinkingBlocks = clone.querySelectorAll(
      '[class*="think" i], [class*="reason" i]'
    );
    for (const blk of thinkingBlocks) {
      blk.remove();
    }
    return domToMarkdown(clone);
  }

  async function runAsk({ prompt, newChat = true, timeoutMs = 120_000 }) {
    const challenge = detectVerificationChallenge();
    if (challenge) {
      return { ok: false, status: "needs_user_action", reason: challenge };
    }

    const loginReason = checkLoginNeeded();
    if (loginReason) {
      return { ok: false, status: "needs_user_action", reason: loginReason };
    }

    if (newChat) {
      await maybeStartNewChat();
    }

    let input = queryFirst(SELECTORS.input);
    if (!input) {
      await sleep(1200);
      input = queryFirst(SELECTORS.input);
    }
    if (!input) {
      return {
        ok: false,
        status: "needs_user_action",
        reason:
          "Could not find DeepSeek chat textarea. Please verify you are logged in on the pinned DeepSeek tab.",
      };
    }

    const beforeCount = queryAllMatching(SELECTORS.responses).length;

    setReactTextareaValue(input, prompt);
    await sleep(300);

    // Pressing Enter (without Shift) reliably submits on DeepSeek
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      })
    );

    // Fallback: if the textarea still has text after 350ms, try clicking the send button
    await sleep(350);
    if ((input.value || "").trim().length > 0) {
      const container = input.closest("form") || input.parentElement?.parentElement || document;
      const sendBtn = queryFirst(SELECTORS.sendButton, container);
      if (sendBtn) {
        sendBtn.click();
      }
    }

    await sleep(700);

    return await waitForStableResponse({
      timeoutMs,
      stableWindowMs: 1800,
      isGenerating,
      getText: () => {
        const list = queryAllMatching(SELECTORS.responses);
        if (list.length <= beforeCount) return "";
        const latest = list[list.length - 1];
        return extractAnswerMarkdown(latest);
      },
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "DELEGATE_ASK" || message.provider !== "deepseek") {
      return false;
    }
    (async () => {
      try {
        const res = await runAsk(message);
        sendResponse(res);
      } catch (err) {
        sendResponse({
          ok: false,
          status: "error",
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    return true;
  });
})();
