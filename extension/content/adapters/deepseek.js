(() => {
  if (globalThis.__AGY_DEEPSEEK_ADAPTER_LOADED__) return;
  globalThis.__AGY_DEEPSEEK_ADAPTER_LOADED__ = true;

  const {
    sleep,
    isVisible,
    queryFirst,
    queryAllMatching,
    waitForSelector,
    findButtonByKeywords,
    detectVerificationChallenge,
    attachFilesToInput,
    domToMarkdown,
    buildLastResponsePayload,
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
      '[data-testid="new-chat-button"]',
      'a[href="/"]',
    ],
    sidebarToggle: [
      'div[role="button"][aria-label*="sidebar" i]',
      'button[aria-label*="sidebar" i]',
      'div[role="button"][aria-label*="menu" i]',
      'button[aria-label*="menu" i]',
    ],
    fileInput: ['input[type="file"]'],
    responses: [
      ".ds-markdown.ds-markdown--block",
      ".ds-markdown",
      '[class*="ds-markdown"]',
    ],
    userMessages: ['[data-role="user"]', ".fbb737a4"],
    sidebarLinks: ['a[href*="/a/chat/s/"]', 'nav a[href*="/chat/"]'],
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

  async function maybeStartNewChat(force = false) {
    const existing = queryAllMatching(SELECTORS.responses);
    if (!force && existing.length === 0) return true;

    let btn =
      queryFirst(SELECTORS.newChatButton) ||
      findButtonByKeywords(["new chat", "obrolan baru"]);

    // If sidebar is collapsed, try expanding it first to reveal the New chat button
    if (!btn) {
      const toggle =
        queryFirst(SELECTORS.sidebarToggle) ||
        findButtonByKeywords(["open sidebar", "expand sidebar", "sidebar"]);
      if (toggle) {
        toggle.click();
        await sleep(400);
        btn =
          queryFirst(SELECTORS.newChatButton) ||
          findButtonByKeywords(["new chat", "obrolan baru"]);
      }
    }

    if (btn) {
      btn.click();
      await sleep(800);
      return Boolean(await waitForSelector(SELECTORS.input, 6000));
    }

    if (force) {
      window.location.href = "https://chat.deepseek.com/";
      return true;
    }
    return false;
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
    const stopRect = document.querySelector(
      'div[role="button"] svg rect[width="10"], div[role="button"] svg rect[width="12"]'
    );
    return Boolean(stopRect && isVisible(stopRect));
  }

  function extractAnswerMarkdown(el) {
    const clone = el.cloneNode(true);
    const thinkingBlocks = clone.querySelectorAll(
      '[class*="think" i], [class*="reason" i]'
    );
    for (const blk of thinkingBlocks) {
      blk.remove();
    }
    return domToMarkdown(clone);
  }

  function findSendButton(input) {
    const container =
      input.closest("form") ||
      input.parentElement?.parentElement?.parentElement ||
      input.parentElement?.parentElement ||
      document;

    // 1. Explicit aria-label or submit button
    const explicit = queryFirst(
      [
        'button[aria-label*="Send" i]',
        'div[role="button"][aria-label*="Send" i]',
        'button[type="submit"]',
      ],
      container
    );
    if (explicit) return explicit;

    // 2. Rightmost enabled icon-only button inside composer (avoids clicking DeepThink/Search toggles)
    const iconBtns = Array.from(
      container.querySelectorAll('div[role="button"], button')
    ).filter((el) => {
      if (!isVisible(el)) return false;
      if (el.getAttribute("aria-disabled") === "true" || el.disabled) return false;
      if (!el.querySelector("svg")) return false;
      const text = (el.textContent || "").trim();
      return text.length === 0;
    });

    if (iconBtns.length > 0) {
      return iconBtns[iconBtns.length - 1];
    }
    return null;
  }

  async function submitPrompt({ prompt, newChat = true, attachments = [] }) {
    const challenge = detectVerificationChallenge();
    if (challenge) {
      return { ok: false, status: "needs_user_action", reason: challenge };
    }

    const loginReason = checkLoginNeeded();
    if (loginReason) {
      return { ok: false, status: "needs_user_action", reason: loginReason };
    }

    if (newChat) {
      await maybeStartNewChat(false);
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

    if (attachments.length > 0) {
      const up = await attachFilesToInput(attachments, SELECTORS.fileInput, [
        "attach",
        "upload",
        "file",
      ]);
      if (!up.ok) {
        return { ok: false, status: "error", reason: up.reason };
      }
    }

    const beforeCount = queryAllMatching(SELECTORS.responses).length;

    setReactTextareaValue(input, prompt);
    await sleep(300);

    // Prefer clicking the actual send button; fall back to Enter key
    const sendBtn = findSendButton(input);
    if (sendBtn) {
      sendBtn.click();
      await sleep(350);
    }

    if ((input.value || "").trim().length > 0) {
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
      await sleep(350);
    }

    return { ok: true, accepted: true, beforeCount };
  }

  async function runAsk({ prompt, newChat = true, timeoutMs = 120_000, attachments = [] }) {
    const sub = await submitPrompt({ prompt, newChat, attachments });
    if (!sub.ok) return sub;

    await sleep(700);

    return await waitForStableResponse({
      timeoutMs,
      stableWindowMs: 1800,
      isGenerating,
      getText: () => {
        const list = queryAllMatching(SELECTORS.responses);
        if (list.length <= sub.beforeCount) return "";
        const latest = list[list.length - 1];
        return extractAnswerMarkdown(latest);
      },
    });
  }

  async function handleControl({ command, mode, enabled = true }) {
    if (command === "stop") {
      const btn =
        queryFirst(SELECTORS.stopButton) ||
        document
          .querySelector(
            'div[role="button"] svg rect[width="10"], div[role="button"] svg rect[width="12"]'
          )
          ?.closest('div[role="button"], button');
      if (!btn) return { ok: true, stopped: false, note: "Not currently generating." };
      btn.click();
      await sleep(300);
      return { ok: true, stopped: true };
    }

    if (command === "reset") {
      const ready = await maybeStartNewChat(true);
      return { ok: ready, note: ready ? "New chat ready." : "Reset triggered." };
    }

    if (command === "health") {
      const challenge = detectVerificationChallenge();
      const loginReason = checkLoginNeeded();
      const input = queryFirst(SELECTORS.input);
      return {
        ok: !challenge && !loginReason && Boolean(input),
        needsLogin: Boolean(loginReason),
        hasChallenge: Boolean(challenge),
        inputReady: Boolean(input),
        isGenerating: isGenerating(),
        responseCount: queryAllMatching(SELECTORS.responses).length,
        note: challenge || loginReason || (input ? "Ready" : "Input not found"),
      };
    }

    if (command === "set_mode") {
      const map = {
        deepthink: ["deepthink", "r1", "reasoning"],
        web_search: ["search", "web search", "pencarian"],
      };
      const keywords = map[mode];
      if (!keywords) {
        return { ok: false, applied: false, note: `Unsupported DeepSeek mode: ${mode}` };
      }

      const btn = findButtonByKeywords(keywords);
      if (!btn) {
        return { ok: false, applied: false, note: `Toggle "${mode}" not found in DeepSeek UI.` };
      }

      const cls = (btn.className || "").toLowerCase();
      const isActive =
        btn.getAttribute("aria-pressed") === "true" ||
        cls.includes("active") ||
        cls.includes("selected") ||
        btn.dataset?.selected === "true";

      if (enabled !== isActive) {
        btn.click();
        await sleep(250);
      }
      return { ok: true, applied: true, note: `DeepSeek "${mode}" set to ${enabled}.` };
    }

    return { ok: false, reason: `Unknown control command: ${command}` };
  }

  async function handleChats({ action, chatId, lastN = 6 }) {
    if (action === "new_chat") {
      const ready = await maybeStartNewChat(true);
      return {
        ok: ready,
        note: ready ? "New DeepSeek chat started with fresh context." : "New chat triggered.",
      };
    }

    if (action === "list") {
      const links = queryAllMatching(SELECTORS.sidebarLinks).slice(0, 20);
      const seen = new Set();
      const chats = [];
      for (const a of links) {
        const href = a.getAttribute("href") || "";
        const id = href.split("/").filter(Boolean).pop() || "";
        if (!id || seen.has(id)) continue;
        seen.add(id);
        chats.push({
          id,
          title: (a.innerText || "Untitled").trim().replace(/\s+/g, " ").slice(0, 120),
          url: a.href,
        });
      }
      return { ok: true, chats };
    }

    if (action === "switch") {
      const targetUrl = chatId.startsWith("http")
        ? chatId
        : `https://chat.deepseek.com/a/chat/s/${chatId}`;
      const links = queryAllMatching(SELECTORS.sidebarLinks);
      const match = links.find((a) => a.href.includes(chatId));
      if (match) {
        match.click();
      } else {
        window.location.href = targetUrl;
      }
      const ready = await waitForSelector(SELECTORS.input, 8000);
      return { ok: Boolean(ready), switchedTo: chatId };
    }

    if (action === "history") {
      const users = queryAllMatching(SELECTORS.userMessages);
      const models = queryAllMatching(SELECTORS.responses);
      const total = Math.max(users.length, models.length);
      const start = Math.max(0, total - lastN);
      const turns = [];
      for (let i = start; i < total; i++) {
        if (users[i]) {
          turns.push({ role: "user", text: (users[i].innerText || "").trim() });
        }
        if (models[i]) {
          turns.push({ role: "model", text: extractAnswerMarkdown(models[i]) });
        }
      }
      return { ok: true, turns };
    }

    return { ok: false, reason: `Unknown chats action: ${action}` };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.provider !== "deepseek") return false;
    const handledTypes = new Set([
      "DELEGATE_ASK",
      "DELEGATE_START_ASK",
      "DELEGATE_POLL_STATE",
      "DELEGATE_GET_LAST_RESPONSE",
      "DELEGATE_CONTROL",
      "DELEGATE_CHATS",
    ]);
    if (!handledTypes.has(message?.type)) return false;

    (async () => {
      try {
        let res;
        if (message.type === "DELEGATE_ASK") {
          res = await runAsk(message);
        } else if (message.type === "DELEGATE_START_ASK") {
          res = await submitPrompt(message);
        } else if (message.type === "DELEGATE_POLL_STATE") {
          const challenge = detectVerificationChallenge();
          const list = queryAllMatching(SELECTORS.responses);
          const gen = isGenerating();
          const hasNew = list.length > (message.beforeCount ?? 0);
          const payload = hasNew
            ? buildLastResponsePayload(list, gen, extractAnswerMarkdown)
            : {
                text: "",
                meta: {
                  isGenerating: gen,
                  charCount: 0,
                  hasCodeBlock: false,
                  responseCount: list.length,
                },
              };
          res = {
            ok: !challenge,
            hasChallenge: Boolean(challenge),
            status: challenge ? "needs_user_action" : hasNew && !gen ? "completed" : "running",
            reason: challenge || undefined,
            done: hasNew && !gen && payload.text.length > 0,
            isGenerating: gen,
            text: payload.text,
            meta: payload.meta,
          };
        } else if (message.type === "DELEGATE_GET_LAST_RESPONSE") {
          res = buildLastResponsePayload(
            queryAllMatching(SELECTORS.responses),
            isGenerating(),
            extractAnswerMarkdown
          );
        } else if (message.type === "DELEGATE_CONTROL") {
          res = await handleControl(message);
        } else if (message.type === "DELEGATE_CHATS") {
          res = await handleChats(message);
        }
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
