(() => {
  if (globalThis.__AGY_GEMINI_ADAPTER_LOADED__) return;
  globalThis.__AGY_GEMINI_ADAPTER_LOADED__ = true;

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
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea div[contenteditable="true"]',
      '[role="textbox"][contenteditable="true"]',
      'textarea[aria-label*="prompt" i]',
    ],
    sendButton: [
      "button.send-button",
      'button[aria-label*="Send message" i]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Kirim" i]',
      'button[data-test-id="send-button"]',
    ],
    stopButton: [
      'button[aria-label*="Stop response" i]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Hentikan" i]',
      ".stop-icon",
    ],
    newChatButton: [
      'button[aria-label*="New chat" i]',
      'a[aria-label*="New chat" i]',
      'button[aria-label*="Percakapan baru" i]',
      'button[data-test-id="new-chat-button"]',
    ],
    responses: [
      "model-response .markdown",
      "model-response message-content",
      "model-response",
      ".model-response-text",
    ],
    signInPrompt: [
      'a[href*="accounts.google.com/ServiceLogin"]',
      'button[aria-label*="Sign in" i]',
    ],
  };

  function checkLoginNeeded() {
    if (window.location.hostname.includes("accounts.google.com")) {
      return "Redirected to Google Sign-In. Please sign in to Gemini in the pinned tab.";
    }
    const input = queryFirst(SELECTORS.input);
    const signIn = queryFirst(SELECTORS.signInPrompt);
    if (!input && signIn) {
      return "Gemini requires signing in. Please sign in on the pinned Gemini tab.";
    }
    return null;
  }

  async function maybeStartNewChat() {
    const existingResponses = queryAllMatching(SELECTORS.responses);
    if (existingResponses.length === 0) return;

    const btn = queryFirst(SELECTORS.newChatButton);
    if (btn) {
      btn.click();
      await sleep(900);
    }
  }

  async function fillInput(el, prompt) {
    el.focus();
    await sleep(100);

    if (el.tagName.toLowerCase() === "textarea") {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      )?.set;
      if (setter) {
        setter.call(el, prompt);
      } else {
        el.value = prompt;
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }

    // Contenteditable / Quill editor
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection?.removeAllRanges();
    selection?.addRange(range);

    const inserted = document.execCommand("insertText", false, prompt);
    if (!inserted || (el.textContent || "").trim().length === 0) {
      el.textContent = prompt;
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: prompt,
        })
      );
    }
  }

  function isGenerating() {
    const stopBtn = queryFirst(SELECTORS.stopButton);
    if (stopBtn && isVisible(stopBtn)) return true;
    return false;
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
          "Could not find Gemini prompt input box. Please make sure you are logged in and the chat UI is loaded.",
      };
    }

    const beforeCount = queryAllMatching(SELECTORS.responses).length;

    await fillInput(input, prompt);
    await sleep(300);

    const sendBtn = queryFirst(SELECTORS.sendButton);
    if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute("aria-disabled") !== "true") {
      sendBtn.click();
    } else {
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
        })
      );
    }

    // Wait briefly for the new response container to mount
    await sleep(700);

    return await waitForStableResponse({
      timeoutMs,
      stableWindowMs: 1800,
      isGenerating,
      getText: () => {
        const list = queryAllMatching(SELECTORS.responses);
        if (list.length <= beforeCount) return "";
        const latest = list[list.length - 1];
        return domToMarkdown(latest);
      },
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "DELEGATE_ASK" || message.provider !== "gemini") {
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
