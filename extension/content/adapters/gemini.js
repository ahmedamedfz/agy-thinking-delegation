(() => {
  if (globalThis.__AGY_GEMINI_ADAPTER_LOADED__) return;
  globalThis.__AGY_GEMINI_ADAPTER_LOADED__ = true;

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
      'button[aria-label*="Berhenti" i]',
      ".stop-icon",
    ],
    newChatButton: [
      'button[aria-label*="New chat" i]',
      'a[aria-label*="New chat" i]',
      'button[aria-label*="Percakapan baru" i]',
      'button[aria-label*="Chat baru" i]',
      'button[data-test-id="new-chat-button"]',
    ],
    fileInput: ['input[type="file"]', 'uploader input[type="file"]'],
    responses: [
      "model-response .markdown",
      "model-response message-content",
      "model-response",
      ".model-response-text",
    ],
    userQueries: ["user-query .query-text", "user-query", ".user-query-container"],
    sidebarLinks: [
      'nav a[href*="/app/"]',
      'side-navigation-content a[href*="/app/"]',
      'a[data-test-id="conversation"]',
      'a[href*="/app/"]',
    ],
    sidebarToggle: [
      'button[aria-label*="Main menu" i]',
      'button[aria-label*="Menu utama" i]',
      'button[aria-label*="Expand menu" i]',
      'button[aria-label*="Toggle navigation" i]',
      'button[data-test-id="side-nav-menu-button"]',
    ],
    notebookLinks: [
      'a[href*="/notebook"]',
      '[data-test-id*="notebook" i]',
      'side-navigation-content [role="listitem"]',
      'nav [role="listitem"]',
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

  async function ensureSidebarOpen() {
    const nav = queryFirst(["side-navigation-content", "nav", '[role="navigation"]']);
    if (nav) {
      const rect = nav.getBoundingClientRect();
      // Collapsed icon rail on Gemini is narrow (~64-80px); require expanded width to see Notebooks
      if (rect.width >= 180) return true;
    }
    const toggle = queryFirst(SELECTORS.sidebarToggle);
    if (toggle) {
      toggle.click();
      await sleep(550);
      return true;
    }
    return Boolean(nav);
  }

  function isOnNotebookUrl() {
    const path = window.location.pathname || "";
    return (
      (path.includes("/notebook") || path.includes("/project")) &&
      !path.includes("/create")
    );
  }

  function getNotebookRootUrl() {
    const path = window.location.pathname || "";
    const match = path.match(/^(\/(?:notebooks?|projects?)\/[^/]+)/i);
    if (!match) return null;
    return `${window.location.origin}${match[1]}`;
  }

  function findNotebookByName(projectName) {
    const target = projectName.trim().toLowerCase();
    // 1. Direct notebook links/items
    const candidates = queryAllMatching(SELECTORS.notebookLinks);
    for (const el of candidates) {
      const txt = (el.innerText || el.getAttribute("aria-label") || "")
        .trim()
        .replace(/\s+/g, " ")
        .toLowerCase();
      if (txt === target) return el;
    }
    // 2. Fallback: look for clickable elements near a "Notebooks" / "Buku catatan" section header
    const allNav = Array.from(
      document.querySelectorAll('nav a, nav button, nav [role="button"], side-navigation-content a, side-navigation-content button, side-navigation-content [role="button"]')
    ).filter((el) => isVisible(el));
    for (const el of allNav) {
      const txt = (el.innerText || el.getAttribute("aria-label") || "")
        .trim()
        .replace(/\s+/g, " ")
        .toLowerCase();
      if (txt === target) return el;
    }
    return null;
  }

  function setNativeInputValue(inputEl, value) {
    inputEl.focus();
    const proto =
      inputEl.tagName.toLowerCase() === "textarea"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) {
      setter.call(inputEl, value);
    } else {
      inputEl.value = value;
    }
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function isCurrentlyInNotebook(projectName) {
    if (!isOnNotebookUrl()) return false;
    const target = projectName.trim().toLowerCase();
    const headings = Array.from(
      document.querySelectorAll('h1, h2, [data-test-id*="notebook" i], header [role="heading"], main [role="heading"]')
    ).filter((el) => isVisible(el));
    for (const h of headings) {
      const txt = (h.innerText || "").trim().replace(/\s+/g, " ").toLowerCase();
      if (txt === target || txt.includes(target)) return true;
    }
    return false;
  }

  function findNotebookCreateButton() {
    // 1. Direct link to /notebooks/create or /notebook/create
    const createLink = queryFirst([
      'a[href*="/notebooks/create"]',
      'a[href*="/notebook/create"]',
      'a[href*="/projects/create"]',
    ]);
    if (createLink) return createLink;

    // 2. Explicit create-notebook button by aria-label/title/text
    const direct = findButtonByKeywords([
      "new notebook",
      "create notebook",
      "buku catatan baru",
      "buat buku catatan",
      "add notebook",
      "tambah buku catatan",
      "new project",
      "create project",
      "proyek baru",
      "buat proyek",
    ]);
    if (direct) return direct;

    // 3. '+' / add icon button specifically inside a Notebooks/Projects section header in the sidebar
    const navRoot = queryFirst(["side-navigation-content", "nav", '[role="navigation"]']) || document;
    const allElements = Array.from(navRoot.querySelectorAll("div, span, h2, h3, p"));
    for (const el of allElements) {
      if (!isVisible(el)) continue;
      const txt = (el.textContent || "").trim().toLowerCase();
      if (txt === "notebooks" || txt === "buku catatan" || txt === "projects" || txt === "proyek") {
        const container = el.closest("div, section, li") || el.parentElement;
        if (!container) continue;
        const buttons = Array.from(container.querySelectorAll('button, a, [role="button"]')).filter(
          (b) => isVisible(b) && b !== el && !b.contains(el)
        );
        for (const btn of buttons) {
          const hint = (
            (btn.getAttribute("aria-label") || "") +
            " " +
            (btn.getAttribute("title") || "") +
            " " +
            (btn.textContent || "")
          )
            .toLowerCase()
            .trim();
          const iconText = (btn.querySelector("mat-icon, [fonticon]")?.textContent || "")
            .toLowerCase()
            .trim();
          if (
            hint.includes("add") ||
            hint.includes("new") ||
            hint.includes("create") ||
            hint.includes("tambah") ||
            hint.includes("buat") ||
            hint === "+" ||
            iconText === "add" ||
            iconText === "add_circle"
          ) {
            return btn;
          }
        }
      }
    }
    return null;
  }

  async function startFreshChatInsideNotebook() {
    const existingResponses = queryAllMatching(SELECTORS.responses);
    if (existingResponses.length === 0 && queryFirst(SELECTORS.input)) {
      return true;
    }
    // Only click a "New chat" button inside <main> (never the global sidebar New chat button which exits the Notebook!)
    const mainRoot = document.querySelector("main");
    if (mainRoot) {
      const innerBtn = findButtonByKeywords(
        ["new chat", "start chat", "percakapan baru", "chat baru"],
        mainRoot
      );
      if (innerBtn) {
        innerBtn.click();
        await sleep(750);
        if (isOnNotebookUrl() && (await waitForSelector(SELECTORS.input, 4000))) {
          return true;
        }
      }
    }
    // Fallback: navigate to the Notebook's own root URL (/notebooks/<id>) to stay grouped inside it
    const nbRoot = getNotebookRootUrl();
    if (nbRoot && window.location.href !== nbRoot) {
      window.location.href = nbRoot;
      await sleep(1200);
      return isOnNotebookUrl() && Boolean(await waitForSelector(SELECTORS.input, 6000));
    }
    return isOnNotebookUrl() && Boolean(queryFirst(SELECTORS.input));
  }

  async function ensureNotebookAndNewChat(projectName) {
    const cleanName = (projectName || "").trim();
    if (!cleanName) {
      const ready = await maybeStartNewChat(true);
      return {
        ok: ready,
        usedNotebook: false,
        notebookCreated: false,
        currentUrl: window.location.href,
        note: "Standard new chat started.",
      };
    }

    // Step 0: If already inside the matching Notebook, stay inside it and start a fresh chat
    if (isCurrentlyInNotebook(cleanName)) {
      const ready = await startFreshChatInsideNotebook();
      if (ready && isOnNotebookUrl()) {
        return {
          ok: true,
          usedNotebook: true,
          notebookCreated: false,
          notebookName: cleanName,
          currentUrl: window.location.href,
          note: `Already inside Gemini Notebook "${cleanName}"; prepared fresh chat inside Notebook.`,
        };
      }
    }

    await ensureSidebarOpen();
    await sleep(350);

    // Step 1: Try opening an existing Notebook with the exact project name
    const existingNb = findNotebookByName(cleanName);
    if (existingNb) {
      existingNb.click();
      await sleep(1200);
      if (isOnNotebookUrl()) {
        const ready = await startFreshChatInsideNotebook();
        if (ready && isOnNotebookUrl()) {
          return {
            ok: true,
            usedNotebook: true,
            notebookCreated: false,
            notebookName: cleanName,
            currentUrl: window.location.href,
            note: `Opened existing Gemini Notebook "${cleanName}" and prepared new chat.`,
          };
        }
      }
    }

    // Step 2: Try creating a new Notebook with the project name (supports both dialog modal and /notebooks/create page)
    const createBtn = findNotebookCreateButton();
    if (createBtn) {
      createBtn.click();
      await sleep(1000);

      const titleInput = await waitForSelector(
        [
          '[role="dialog"] input[type="text"]',
          '[role="dialog"] input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="search"])',
          'input[placeholder*="notebook" i]',
          'input[placeholder*="buku catatan" i]',
          'input[placeholder*="project" i]',
          'input[placeholder*="name" i]',
          'input[placeholder*="nama" i]',
          'input[placeholder*="title" i]',
          'input[placeholder*="judul" i]',
          'input[aria-label*="notebook" i]',
          'input[aria-label*="buku catatan" i]',
          'input[aria-label*="name" i]',
          'input[aria-label*="nama" i]',
          'input[aria-label*="title" i]',
          'input[aria-label*="judul" i]',
        ],
        5000
      );

      if (titleInput) {
        setNativeInputValue(titleInput, cleanName);
        titleInput.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true }));
        await sleep(400);

        const scopeRoot = titleInput.closest('[role="dialog"], form, main') || document;
        const confirmBtn = findButtonByKeywords(
          ["create", "save", "done", "buat", "simpan", "continue", "lanjut"],
          scopeRoot
        );
        if (confirmBtn && !confirmBtn.disabled && confirmBtn.getAttribute("aria-disabled") !== "true") {
          confirmBtn.click();
        } else {
          titleInput.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Enter",
              code: "Enter",
              keyCode: 13,
              bubbles: true,
            })
          );
        }

        // Wait up to 6s for navigation into the newly created Notebook URL (NOT /app and NOT /create)
        const waitStart = Date.now();
        while (Date.now() - waitStart < 6000 && !isOnNotebookUrl()) {
          await sleep(300);
        }

        // If still not on a Notebook URL, check if the newly created Notebook appeared in the sidebar and click it
        if (!isOnNotebookUrl()) {
          await ensureSidebarOpen();
          await sleep(400);
          const newlyCreated = findNotebookByName(cleanName);
          if (newlyCreated) {
            newlyCreated.click();
            await sleep(1200);
          }
        }

        if (isOnNotebookUrl()) {
          const ready = Boolean(await waitForSelector(SELECTORS.input, 6000));
          if (ready && isOnNotebookUrl()) {
            return {
              ok: true,
              usedNotebook: true,
              notebookCreated: true,
              notebookName: cleanName,
              currentUrl: window.location.href,
              note: `Created Gemini Notebook "${cleanName}" and verified active Notebook URL.`,
            };
          }
        }
      }
    }

    // Step 3: Honest fallback — never claim usedNotebook=true if URL is not a Notebook
    const ready = await maybeStartNewChat(true);
    return {
      ok: ready,
      usedNotebook: false,
      notebookCreated: false,
      notebookName: cleanName,
      currentUrl: window.location.href,
      note: `Could not verify Gemini Notebook "${cleanName}" (createBtn=${Boolean(createBtn)}, url=${window.location.href}). Fell back to standard /app new chat.`,
    };
  }

  async function maybeStartNewChat(force = false) {
    const existingResponses = queryAllMatching(SELECTORS.responses);
    const hasInput = Boolean(queryFirst(SELECTORS.input));
    if (!force && existingResponses.length === 0 && hasInput) return true;

    let btn =
      queryFirst(SELECTORS.newChatButton) ||
      findButtonByKeywords(["new chat", "percakapan baru", "chat baru"]);
    if (!btn) {
      await ensureSidebarOpen();
      btn =
        queryFirst(SELECTORS.newChatButton) ||
        findButtonByKeywords(["new chat", "percakapan baru", "chat baru"]);
    }
    if (btn) {
      btn.click();
      await sleep(900);
      return Boolean(await waitForSelector(SELECTORS.input, 6000));
    }
    if (force) {
      window.location.href = "https://gemini.google.com/app";
      return true;
    }
    return false;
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
    return Boolean(stopBtn && isVisible(stopBtn));
  }

  async function submitPrompt({ prompt, newChat = true, projectName, attachments = [] }) {
    const challenge = detectVerificationChallenge();
    if (challenge) {
      return { ok: false, status: "needs_user_action", reason: challenge };
    }

    const loginReason = checkLoginNeeded();
    if (loginReason) {
      return { ok: false, status: "needs_user_action", reason: loginReason };
    }

    let notebookStatus = null;
    if (newChat) {
      if (projectName) {
        notebookStatus = await ensureNotebookAndNewChat(projectName);
      } else {
        await maybeStartNewChat(false);
      }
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

    if (attachments.length > 0) {
      const up = await attachFilesToInput(attachments, SELECTORS.fileInput, [
        "upload",
        "add file",
        "tambahkan file",
        "unggah",
        "attach",
      ]);
      if (!up.ok) {
        return { ok: false, status: "error", reason: up.reason };
      }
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

    return { ok: true, accepted: true, beforeCount, notebookStatus };
  }

  async function runAsk({ prompt, newChat = true, projectName, timeoutMs = 120_000, attachments = [] }) {
    const sub = await submitPrompt({ prompt, newChat, projectName, attachments });
    if (!sub.ok) return sub;

    await sleep(700);

    const result = await waitForStableResponse({
      timeoutMs,
      stableWindowMs: 1800,
      isGenerating,
      getText: () => {
        const list = queryAllMatching(SELECTORS.responses);
        if (list.length <= sub.beforeCount) return "";
        const latest = list[list.length - 1];
        return domToMarkdown(latest);
      },
    });
    return { ...result, notebookStatus: sub.notebookStatus };
  }

  async function handleControl({ command, mode, enabled = true, projectName }) {
    if (command === "stop") {
      const btn = queryFirst(SELECTORS.stopButton);
      if (!btn) return { ok: true, stopped: false, note: "Not currently generating." };
      btn.click();
      await sleep(300);
      return { ok: true, stopped: true };
    }

    if (command === "reset") {
      if (projectName) {
        return await ensureNotebookAndNewChat(projectName);
      }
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
        thinking: ["thinking", "pro", "reasoning"],
        deep_research: ["deep research", "riset mendalam"],
        fast: ["flash", "fast", "cepat"],
      };
      const keywords = map[mode];
      if (!keywords) {
        return { ok: false, applied: false, note: `Unsupported Gemini mode: ${mode}` };
      }

      let target = findButtonByKeywords(keywords);
      if (!target) {
        const picker = findButtonByKeywords(["tools", "alat", "model", "gemini"]);
        if (picker) {
          picker.click();
          await sleep(400);
          target = findButtonByKeywords(keywords);
        }
      }

      if (!target) {
        return {
          ok: true,
          applied: false,
          note: `Mode button "${mode}" was not found in current Gemini UI.`,
        };
      }

      const isActive =
        target.getAttribute("aria-pressed") === "true" ||
        target.getAttribute("aria-selected") === "true";
      if (enabled !== isActive) {
        target.click();
        await sleep(300);
      }
      return { ok: true, applied: true, note: `Gemini mode "${mode}" set to ${enabled}.` };
    }

    return { ok: false, reason: `Unknown control command: ${command}` };
  }

  async function handleChats({ action, chatId, lastN = 6, projectName }) {
    if (action === "new_chat") {
      if (projectName) {
        return await ensureNotebookAndNewChat(projectName);
      }
      const ready = await maybeStartNewChat(true);
      return {
        ok: ready,
        usedNotebook: false,
        note: ready ? "New chat ready." : "New chat triggered.",
      };
    }

    if (action === "list") {
      const links = queryAllMatching(SELECTORS.sidebarLinks).slice(0, 20);
      const seen = new Set();
      const chats = [];
      for (const a of links) {
        const href = a.getAttribute("href") || "";
        const id = href.split("/").filter(Boolean).pop() || "";
        if (!id || id === "app" || seen.has(id)) continue;
        seen.add(id);
        chats.push({
          id,
          title: (a.innerText || a.getAttribute("aria-label") || "Untitled")
            .trim()
            .replace(/\s+/g, " ")
            .slice(0, 120),
          url: a.href,
        });
      }
      return { ok: true, chats };
    }

    if (action === "switch") {
      const targetUrl = chatId.startsWith("http")
        ? chatId
        : `https://gemini.google.com/app/${chatId}`;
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
      const users = queryAllMatching(SELECTORS.userQueries);
      const models = queryAllMatching(SELECTORS.responses);
      const total = Math.max(users.length, models.length);
      const start = Math.max(0, total - lastN);
      const turns = [];
      for (let i = start; i < total; i++) {
        if (users[i]) {
          turns.push({ role: "user", text: (users[i].innerText || "").trim() });
        }
        if (models[i]) {
          turns.push({ role: "model", text: domToMarkdown(models[i]) });
        }
      }
      return { ok: true, turns };
    }

    return { ok: false, reason: `Unknown chats action: ${action}` };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.provider !== "gemini") return false;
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
            ? buildLastResponsePayload(list, gen)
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
          res = buildLastResponsePayload(queryAllMatching(SELECTORS.responses), isGenerating());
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
