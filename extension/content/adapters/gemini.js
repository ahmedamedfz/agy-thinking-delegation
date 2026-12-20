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
      'div[contenteditable="true"][aria-label*="task" i]',
      'div[contenteditable="true"][aria-label*="prompt" i]',
      '[role="textbox"][contenteditable="true"]',
      'textarea[aria-label*="task" i]',
      'textarea[aria-label*="prompt" i]',
      'textarea[placeholder*="task" i]',
      'textarea[placeholder*="tugas" i]',
    ],
    sendButton: [
      "button.send-button",
      'button[aria-label*="Send message" i]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Kirim" i]',
      'button[aria-label*="Run task" i]',
      'button[aria-label*="Start task" i]',
      'button[aria-label*="Jalankan" i]',
      'button[data-test-id="send-button"]',
      'button[data-test-id*="submit" i]',
    ],
    stopButton: [
      'button[aria-label*="Stop response" i]',
      'button[aria-label*="Stop task" i]',
      'button[aria-label*="Cancel task" i]',
      'button[aria-label*="Pause task" i]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Pause" i]',
      'button[aria-label*="Hentikan" i]',
      'button[aria-label*="Berhenti" i]',
      'button[aria-label*="Batalkan" i]',
      'button[aria-label*="Jeda" i]',
      '[data-test-id*="stop-task" i]',
      '[data-test-id*="cancel-task" i]',
      ".stop-icon",
    ],
    newChatButton: [
      'button[aria-label*="New chat" i]',
      'a[aria-label*="New chat" i]',
      'button[aria-label*="Percakapan baru" i]',
      'button[aria-label*="Chat baru" i]',
      'button[data-test-id="new-chat-button"]',
    ],
    newTaskButton: [
      'button[aria-label*="New task" i]',
      'a[aria-label*="New task" i]',
      'button[aria-label*="Tugas baru" i]',
      'a[aria-label*="Tugas baru" i]',
      'button[data-test-id*="new-task" i]',
      'a[data-test-id*="new-task" i]',
    ],
    fileInput: ['input[type="file"]', 'uploader input[type="file"]'],
    modelPicker: [
      'button[data-test-id*="bard-mode" i]',
      'button[data-test-id*="model-switcher" i]',
      'button[data-test-id*="mode-switcher" i]',
      'button[aria-label*="mode picker" i]',
      'button[aria-label*="model" i]',
      'button[aria-label*="pilih model" i]',
    ],
    responses: [
      "model-response .markdown",
      "model-response message-content",
      "model-response",
      ".model-response-text",
      "task-response .markdown",
      "task-response",
      '[data-test-id*="task-result" i]',
      '[data-test-id*="task-output" i]',
      '[data-test-id*="task-response" i]',
    ],
    userQueries: ["user-query .query-text", "user-query", ".user-query-container"],
    sidebarLinks: [
      'nav a[href*="/app/"]',
      'side-navigation-content a[href*="/app/"]',
      'nav a[href*="/task"]',
      'side-navigation-content a[href*="/task"]',
      'a[data-test-id="conversation"]',
      'a[href*="/app/"]',
      'a[href*="/tasks/"]',
      'a[href*="/task/"]',
    ],
    taskProgressIndicators: [
      '[data-test-id*="task-progress" i]',
      '[data-test-id*="task-status" i]',
      '[data-test-id*="agent-status" i]',
      '[role="progressbar"]',
      "mat-progress-bar",
      "mat-spinner",
      '[aria-busy="true"]',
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

  function normalizeLabel(el) {
    return (el?.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function isToggleActive(el) {
    if (!el) return false;
    if (
      el.getAttribute("aria-pressed") === "true" ||
      el.getAttribute("aria-selected") === "true" ||
      el.getAttribute("aria-checked") === "true" ||
      el.getAttribute("data-state") === "active" ||
      el.getAttribute("data-state") === "checked" ||
      el.dataset?.selected === "true" ||
      el.dataset?.active === "true"
    ) {
      return true;
    }
    const cls = (typeof el.className === "string" ? el.className : "").toLowerCase();
    return (
      /\b(active|selected|checked|is-active|is-selected)\b/.test(cls) ||
      cls.includes("mdc-tab--active") ||
      cls.includes("mat-button-toggle-checked")
    );
  }

  function isInsideExcludedChrome(el) {
    if (!el) return true;
    return Boolean(
      el.closest('nav, side-navigation-content, [role="navigation"], a[href*="/app/"], a[href*="/task"]')
    );
  }

  function findModeToggleButton(kind) {
    const exactNames =
      kind === "task"
        ? new Set(["task", "tasks", "tugas", "agent", "agen", "task mode", "mode tugas"])
        : new Set(["chat", "obrolan", "percakapan", "chat mode", "mode obrolan"]);
    const ariaRe =
      kind === "task"
        ? /^(switch to |mode |buka |gunakan |pilih )?(task|tasks|tugas|agent|agen)( mode)?$/i
        : /^(switch to |mode |buka |gunakan |pilih )?(chat|obrolan|percakapan)( mode)?$/i;

    const candidates = [];
    const input = queryFirst(SELECTORS.input);
    const roots = [];
    if (input) {
      const composerScope =
        input.closest("form, input-area-v2, .input-area-container, main") || document;
      roots.push(composerScope);
    }
    const toggleGroups = Array.from(
      document.querySelectorAll('mat-button-toggle-group, [role="tablist"], [role="radiogroup"]')
    ).filter((el) => isVisible(el) && !isInsideExcludedChrome(el));
    roots.push(...toggleGroups, document.querySelector("main") || document);

    const seen = new Set();
    for (const root of roots) {
      const items = Array.from(
        root.querySelectorAll(
          'button, [role="button"], [role="tab"], [role="radio"], [role="option"], mat-button-toggle button'
        )
      );
      for (const el of items) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (!isVisible(el) || isInsideExcludedChrome(el)) continue;
        const text = normalizeLabel(el);
        const aria = (el.getAttribute("aria-label") || el.getAttribute("title") || "")
          .replace(/\s+/g, " ")
          .trim();
        const testId = (el.getAttribute("data-test-id") || "").toLowerCase();

        const testIdMatch =
          kind === "task"
            ? /(^|[-_])(task|agent)([-_]?mode|[-_]?toggle)?($|[-_])/.test(testId) &&
              !testId.includes("new-task") &&
              !testId.includes("stop-task") &&
              !testId.includes("cancel-task")
            : /(^|[-_])chat([-_]?mode|[-_]?toggle)?($|[-_])/.test(testId) &&
              !testId.includes("new-chat");

        if (exactNames.has(text) || (aria && ariaRe.test(aria)) || testIdMatch) {
          candidates.push(el);
        }
      }
      if (candidates.length > 0) break;
    }

    return candidates[0] || null;
  }

  function detectGeminiMode() {
    const path = (window.location.pathname || "").toLowerCase();
    const search = (window.location.search || "").toLowerCase();
    const hash = (window.location.hash || "").toLowerCase();
    if (
      path.startsWith("/task") ||
      path.includes("/tasks") ||
      search.includes("mode=task") ||
      hash.includes("task")
    ) {
      return "task";
    }

    const taskBtn = findModeToggleButton("task");
    const chatBtn = findModeToggleButton("chat");
    if (taskBtn && isToggleActive(taskBtn)) return "task";
    if (chatBtn && isToggleActive(chatBtn)) return "chat";

    const taskSurface = queryFirst([
      '[data-test-id*="task-view" i]',
      '[data-test-id*="task-panel" i]',
      "task-response",
    ]);
    if (taskSurface) return "task";

    if (queryFirst(SELECTORS.input)) return "chat";
    return "unknown";
  }

  function isOnTaskUrl() {
    const path = (window.location.pathname || "").toLowerCase();
    const search = (window.location.search || "").toLowerCase();
    const hash = (window.location.hash || "").toLowerCase();
    return path.startsWith("/task") || path.includes("/tasks") || search.includes("mode=task") || hash.includes("task");
  }

  function detectTaskCheckpoint() {
    const mainRoot = document.querySelector("main") || document;
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter(
      (el) => isVisible(el)
    );
    const scopes = [mainRoot, ...dialogs];

    const strongPhrases = [
      "take control",
      "take over",
      "ambil alih",
      "approve action",
      "confirm action",
      "allow access",
      "konfirmasi tindakan",
      "izinkan akses",
      "lanjutkan tindakan",
    ];
    const approvalWords = ["confirm", "approve", "allow", "konfirmasi", "setujui", "izinkan"];
    const actionContextRe = /\b(task|agent|browser|action|purchase|payment|email|send|calendar|submit|sign in|login|tugas|tindakan|kirim|pembayaran|jadwal)\b/i;

    for (const scope of scopes) {
      const buttons = Array.from(scope.querySelectorAll('button, [role="button"]'));
      for (const btn of buttons) {
        if (!isVisible(btn)) continue;
        if (isInsideExcludedChrome(btn)) continue;
        if (btn.closest('rich-textarea, .input-area-container, [data-test-id="send-button"]')) continue;

        const hint = (
          (btn.getAttribute("aria-label") || "") +
          " " +
          (btn.getAttribute("title") || "") +
          " " +
          (btn.textContent || "")
        )
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();

        if (strongPhrases.some((p) => hint.includes(p))) {
          return 'Gemini Task mode is waiting for your confirmation or manual action ("Take control" / approval prompt). Please review it directly in the pinned Gemini tab.';
        }

        if (approvalWords.some((w) => hint === w || hint.startsWith(`${w} `))) {
          const card = btn.closest('[role="dialog"], [aria-modal="true"], [role="alertdialog"], section, article, mat-card');
          const cardText = (card?.innerText || "").slice(0, 600);
          if (card && actionContextRe.test(cardText)) {
            return `Gemini Task mode paused for user approval ("${hint.slice(0, 40)}"). Please confirm or cancel directly in the pinned Gemini tab.`;
          }
        }
      }
    }
    return null;
  }

  async function setGeminiSurfaceMode(targetMode, enabled = true) {
    const desired = enabled
      ? targetMode
      : targetMode === "task"
        ? "chat"
        : "task";
    const current = detectGeminiMode();
    if (current === desired) {
      return {
        ok: true,
        applied: true,
        geminiMode: current,
        note: `Gemini is already in "${desired}" mode.`,
      };
    }

    const btn = findModeToggleButton(desired);
    if (!btn) {
      return {
        ok: false,
        applied: false,
        geminiMode: current,
        status: "needs_user_action",
        note: `Could not find the Gemini "${desired}" mode toggle in the current UI. Switch it manually in the pinned Gemini tab or share the toggle HTML selector.`,
      };
    }

    btn.click();
    await sleep(550);
    const after = detectGeminiMode();
    const matched = after === desired || isToggleActive(btn);
    return {
      ok: matched,
      applied: matched,
      geminiMode: after,
      note: matched
        ? `Gemini switched to "${desired}" mode.`
        : `Clicked "${desired}" toggle, but mode still reports "${after}".`,
    };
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

  async function maybeStartNewChat(force = false, geminiMode = "preserve") {
    const existingResponses = queryAllMatching(SELECTORS.responses);
    const hasInput = Boolean(queryFirst(SELECTORS.input));
    const currentMode = detectGeminiMode();
    const stayInTask =
      geminiMode === "task" || (geminiMode === "preserve" && (currentMode === "task" || isOnTaskUrl()));

    if (!force && existingResponses.length === 0 && hasInput) return true;

    const btnSelectors = stayInTask
      ? [...SELECTORS.newTaskButton, ...SELECTORS.newChatButton]
      : SELECTORS.newChatButton;
    const btnKeywords = stayInTask
      ? ["new task", "tugas baru", "new chat", "percakapan baru", "chat baru"]
      : ["new chat", "percakapan baru", "chat baru"];

    let btn = queryFirst(btnSelectors) || findButtonByKeywords(btnKeywords);
    if (!btn) {
      await ensureSidebarOpen();
      btn = queryFirst(btnSelectors) || findButtonByKeywords(btnKeywords);
    }
    if (btn) {
      btn.click();
      await sleep(900);
      return Boolean(await waitForSelector(SELECTORS.input, 6000));
    }
    if (force && !stayInTask) {
      window.location.href = "https://gemini.google.com/app";
      return true;
    }
    return hasInput;
  }

  function findModelPickerButton() {
    const isInSidebar = (el) =>
      Boolean(el.closest('side-navigation-content, a[href*="/app/"], a[href*="/task"]'));

    // 1. Explicit test-id / aria-label selectors (allowed in header bar)
    const explicit = queryFirst(SELECTORS.modelPicker);
    if (explicit && !isInSidebar(explicit)) return explicit;

    // 2. Visible header/top-bar control showing "Gemini Neon", "Gemini Hydrogen", "Gemini", etc.
    const candidates = Array.from(
      document.querySelectorAll(
        'button, [role="button"], [aria-haspopup="menu"], [aria-haspopup="listbox"]'
      )
    );
    const matches = [];
    for (const btn of candidates) {
      if (!isVisible(btn) || isInSidebar(btn)) continue;
      const text = (btn.innerText || btn.textContent || "")
        .replace(/\s+/g, " ")
        .trim();
      const aria = (btn.getAttribute("aria-label") || "")
        .replace(/\s+/g, " ")
        .trim();
      const lower = `${text} ${aria}`.toLowerCase();
      if (!text || text.length > 48) continue;
      if (lower.includes("ask gemini") || lower.includes("tanya gemini")) continue;
      if (
        /^gemini\s+(neon|hydrogen|carbon|pro|flash|otomatis|auto|\d)/i.test(text) ||
        /^gemini$/i.test(text) ||
        /gemini\s+(neon|hydrogen|carbon|pro|flash)/i.test(aria)
      ) {
        const rect = btn.getBoundingClientRect();
        matches.push({ btn, top: rect.top, area: rect.width * rect.height });
      }
    }
    if (matches.length > 0) {
      // Prefer the topmost compact button (top header bar picker)
      matches.sort((a, b) => (a.top < 160 ? 0 : 1) - (b.top < 160 ? 0 : 1) || a.top - b.top);
      return matches[0].btn;
    }
    return null;
  }

  function getOpenMenuRoot() {
    const panels = Array.from(
      document.querySelectorAll('.cdk-overlay-pane, [role="menu"], [role="listbox"], .mat-mdc-menu-panel')
    ).filter((el) => isVisible(el));
    if (panels.length > 0) {
      return panels[panels.length - 1];
    }
    return null;
  }

  function findMenuItemByKeywords(root, keywordGroups, matchExactLine = false) {
    if (!root) return null;
    const items = Array.from(
      root.querySelectorAll(
        '[role="menuitem"], [role="menuitemradio"], [role="option"], mat-option, button, [role="button"]'
      )
    ).filter((el) => isVisible(el));

    for (const kw of keywordGroups) {
      const hit = items.find((el) => {
        const raw = (
          (el.innerText || "") +
          " " +
          (el.getAttribute("aria-label") || "")
        )
          .replace(/\r/g, "\n")
          .toLowerCase();
        if (matchExactLine) {
          const lines = raw
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean);
          return lines.some((l) => l === kw || l.startsWith(`${kw} `));
        }
        return raw.replace(/\s+/g, " ").trim().includes(kw);
      });
      if (hit) return hit;
    }
    return null;
  }

  async function ensureModelAndReasoning(requestedModel = "neon", requestedReasoning = "highest") {
    const modelTarget = (requestedModel || "").trim().toLowerCase();
    const reasoningTarget = (requestedReasoning || "").trim().toLowerCase();
    if (!modelTarget && !reasoningTarget) {
      return {
        ok: true,
        appliedModel: false,
        appliedReasoning: false,
        note: "No model/reasoning preference requested.",
      };
    }

    function closeOpenMenu() {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true })
      );
    }

    let appliedModel = false;
    let appliedReasoning = false;
    const notes = [];

    const openPickerIfNeeded = async () => {
      let menu = getOpenMenuRoot();
      if (menu) return menu;
      const picker = findModelPickerButton();
      if (!picker) return null;
      picker.click();
      await sleep(450);
      return getOpenMenuRoot();
    };

    const picker = findModelPickerButton();
    if (!picker) {
      return {
        ok: false,
        requestedModel: requestedModel || null,
        requestedReasoning: requestedReasoning || null,
        appliedModel: false,
        appliedReasoning: false,
        note: 'Model picker button ("Gemini Neon") not found in current Gemini UI.',
      };
    }

    const currentLabel = (
      (picker.innerText || "") +
      " " +
      (picker.getAttribute("aria-label") || "")
    )
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();

    // 1. Model selection (e.g. "neon" / "analisis lebih dalam")
    if (modelTarget) {
      if (currentLabel.includes(modelTarget)) {
        appliedModel = true;
        notes.push(`Model already shows "${requestedModel}".`);
      } else {
        const menu = await openPickerIfNeeded();
        if (menu) {
          const modelKeywords =
            modelTarget === "neon"
              ? ["neon", "analisis lebih dalam"]
              : [modelTarget];
          const match = findMenuItemByKeywords(menu, modelKeywords, false);
          if (match) {
            match.click();
            await sleep(450);
            appliedModel = true;
            notes.push(`Selected model "${requestedModel}".`);
          } else {
            notes.push(`Model option "${requestedModel}" not found in picker menu.`);
          }
        } else {
          notes.push("Could not open Gemini model picker menu.");
        }
      }
    }

    // 2. Highest reasoning / thinking tier (under "Tingkat penalaran" / "Reasoning level")
    if (reasoningTarget && reasoningTarget !== "default") {
      const tierKeywords =
        reasoningTarget === "highest"
          ? ["sangat tinggi", "extra high", "xhigh", "sangat menyeluruh", "tinggi", "high", "deep think"]
          : [reasoningTarget];

      const menu = await openPickerIfNeeded();
      if (menu) {
        let tierItem = findMenuItemByKeywords(menu, tierKeywords, true);

        // If the "Tingkat penalaran" / "Reasoning level" accordion is collapsed, expand it first
        if (!tierItem) {
          const header = findMenuItemByKeywords(
            menu,
            ["tingkat penalaran", "reasoning level", "thinking level"],
            false
          );
          if (header) {
            header.click();
            await sleep(350);
            const refreshedMenu = getOpenMenuRoot() || menu;
            tierItem = findMenuItemByKeywords(refreshedMenu, tierKeywords, true);
          }
        }

        if (tierItem) {
          tierItem.click();
          await sleep(350);
          appliedReasoning = true;
          notes.push(`Reasoning tier "${requestedReasoning}" selected.`);
        } else {
          notes.push(`Reasoning option "${requestedReasoning}" not found under "Tingkat penalaran".`);
        }
      } else {
        notes.push("Could not open Gemini model picker menu to set reasoning level.");
      }
    }

    if (getOpenMenuRoot()) {
      closeOpenMenu();
      await sleep(200);
    }

    return {
      ok: appliedModel && (!reasoningTarget || reasoningTarget === "default" || appliedReasoning),
      requestedModel: requestedModel || null,
      requestedReasoning: requestedReasoning || null,
      appliedModel,
      appliedReasoning,
      note: notes.join(" "),
    };
  }

  function findSendButtonForInput(input) {
    const scopes = [];
    if (input) {
      const composer = input.closest("form, input-area-v2, .input-area-container, rich-textarea");
      if (composer?.parentElement) scopes.push(composer.parentElement);
      if (composer) scopes.push(composer);
    }
    scopes.push(document);

    for (const root of scopes) {
      const btn = queryFirst(SELECTORS.sendButton, root, true);
      if (btn && !isInsideExcludedChrome(btn)) return btn;
    }
    return null;
  }

  function hasInputText(el) {
    if (!el) return false;
    if (el.tagName.toLowerCase() === "textarea") {
      return (el.value || "").trim().length > 0;
    }
    return ((el.innerText || el.textContent) || "").trim().length > 0;
  }

  async function fillInput(el, prompt) {
    el.focus();
    await sleep(120);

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
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection?.removeAllRanges();
    selection?.addRange(range);

    el.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: prompt,
      })
    );
    const inserted = document.execCommand("insertText", false, prompt);

    if (!inserted || !hasInputText(el)) {
      // Quill / rich-textarea expects paragraph child nodes
      el.textContent = "";
      const p = document.createElement("p");
      p.textContent = prompt;
      el.appendChild(p);
      el.classList.remove("ql-blank");
    }

    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: prompt,
      })
    );
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
  }

  const activeWatchers = new Map();

  function stopJobWatcher(jobId) {
    const entry = activeWatchers.get(jobId);
    if (!entry) return;
    entry.stopped = true;
    if (entry.observer) entry.observer.disconnect();
    if (entry.timer) clearInterval(entry.timer);
    activeWatchers.delete(jobId);
  }

  function emitJobEvent(payload) {
    try {
      chrome.runtime.sendMessage({ type: "JOB_EVENT", provider: "gemini", ...payload });
    } catch {
      // Service worker may wake on next event
    }
  }

  function startJobWatcher({ jobId, beforeCount, timeoutMs = 600_000, geminiMode = "chat" }) {
    if (!jobId) return;
    stopJobWatcher(jobId);

    const stableWindowMs = geminiMode === "task" ? 4500 : 1800;
    const state = {
      stopped: false,
      observer: null,
      timer: null,
      startedAt: Date.now(),
      lastText: "",
      lastChangedAt: Date.now(),
      sawNonEmpty: false,
    };

    const check = () => {
      if (state.stopped) return;

      const challenge = detectVerificationChallenge();
      if (challenge) {
        stopJobWatcher(jobId);
        emitJobEvent({
          jobId,
          status: "needs_user_action",
          hasChallenge: true,
          geminiMode: detectGeminiMode(),
          reason: challenge,
        });
        return;
      }

      const checkpoint = detectTaskCheckpoint();
      if (checkpoint) {
        stopJobWatcher(jobId);
        emitJobEvent({
          jobId,
          status: "needs_user_action",
          taskCheckpoint: true,
          geminiMode: detectGeminiMode(),
          reason: checkpoint,
        });
        return;
      }

      const list = queryAllMatching(SELECTORS.responses);
      const gen = isGenerating();
      const currentText = list.length > beforeCount ? domToMarkdown(list[list.length - 1]).trim() : "";

      if (currentText.length > 0) {
        state.sawNonEmpty = true;
      }

      if (currentText !== state.lastText) {
        state.lastText = currentText;
        state.lastChangedAt = Date.now();
      } else if (state.sawNonEmpty && !gen && Date.now() - state.lastChangedAt >= stableWindowMs) {
        stopJobWatcher(jobId);
        emitJobEvent({
          jobId,
          status: "completed",
          geminiMode: detectGeminiMode(),
          text: state.lastText,
          durationMs: Date.now() - state.startedAt,
        });
        return;
      }

      if (Date.now() - state.startedAt >= timeoutMs) {
        stopJobWatcher(jobId);
        emitJobEvent({
          jobId,
          status: state.lastText ? "completed" : "timeout",
          geminiMode: detectGeminiMode(),
          text: state.lastText
            ? `${state.lastText}\n\n_[Note: Response reached timeout limit; output may be partial.]_`
            : undefined,
          reason: state.lastText
            ? undefined
            : `No response received within ${Math.round(timeoutMs / 1000)}s.`,
          durationMs: Date.now() - state.startedAt,
        });
      }
    };

    const target = document.querySelector("main") || document.body;
    if (target && typeof MutationObserver !== "undefined") {
      state.observer = new MutationObserver(() => check());
      state.observer.observe(target, { childList: true, subtree: true, characterData: true });
    }
    state.timer = setInterval(check, 700);
    activeWatchers.set(jobId, state);
  }

  function isGenerating() {
    const stopBtn = queryFirst(SELECTORS.stopButton);
    if (stopBtn && isVisible(stopBtn)) return true;

    const mainRoot = document.querySelector("main") || document;
    if (detectGeminiMode() === "task") {
      const progress = queryFirst(SELECTORS.taskProgressIndicators, mainRoot, true);
      if (progress && !isInsideExcludedChrome(progress)) return true;
    }
    return false;
  }

  async function submitPrompt({
    prompt,
    newChat = true,
    projectName,
    geminiMode = "preserve",
    geminiModel = "neon",
    geminiReasoning = "highest",
    workspaceRoot,
    jobId,
    watchTimeoutMs = 600_000,
    attachments = [],
  }) {
    const challenge = detectVerificationChallenge();
    if (challenge) {
      return { ok: false, status: "needs_user_action", reason: challenge };
    }

    const checkpoint = detectTaskCheckpoint();
    if (checkpoint) {
      return {
        ok: false,
        status: "needs_user_action",
        taskCheckpoint: true,
        geminiMode: detectGeminiMode(),
        reason: checkpoint,
      };
    }

    const loginReason = checkLoginNeeded();
    if (loginReason) {
      return { ok: false, status: "needs_user_action", reason: loginReason };
    }

    let notebookStatus = null;
    if (newChat) {
      const stayTaskOnly =
        geminiMode === "task" ||
        (geminiMode === "preserve" && (detectGeminiMode() === "task" || isOnTaskUrl()));
      if (projectName && !stayTaskOnly) {
        notebookStatus = await ensureNotebookAndNewChat(projectName);
      } else {
        await maybeStartNewChat(false, geminiMode);
      }
    }

    if (geminiMode === "task" || geminiMode === "chat") {
      const modeRes = await setGeminiSurfaceMode(geminiMode, true);
      if (!modeRes.ok) {
        return {
          ok: false,
          status: modeRes.status || "error",
          geminiMode: modeRes.geminiMode,
          reason: modeRes.note,
        };
      }
    }

    const modelStatus = await ensureModelAndReasoning(geminiModel, geminiReasoning);

    let input = queryFirst(SELECTORS.input);
    if (!input) {
      await sleep(1200);
      input = queryFirst(SELECTORS.input);
    }
    if (!input) {
      return {
        ok: false,
        status: "needs_user_action",
        geminiMode: detectGeminiMode(),
        modelStatus,
        reason:
          "Could not find Gemini prompt input box. Please make sure you are logged in and the chat/task UI is loaded.",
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
        return { ok: false, status: "error", modelStatus, reason: up.reason };
      }
    }

    const beforeCount = queryAllMatching(SELECTORS.responses).length;
    const activeMode = detectGeminiMode();

    await fillInput(input, prompt);
    await sleep(350);

    const filled = hasInputText(input);
    const sendBtn = findSendButtonForInput(input);
    const sendBtnDisabled = Boolean(
      sendBtn && (sendBtn.disabled || sendBtn.getAttribute("aria-disabled") === "true")
    );

    if (sendBtn && !sendBtnDisabled) {
      sendBtn.click();
      await sleep(450);
    }

    if (hasInputText(input) && !isGenerating()) {
      input.focus();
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
      input.dispatchEvent(
        new KeyboardEvent("keyup", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
        })
      );
      await sleep(600);
    }

    const stillHasText = hasInputText(input);
    const startedGenerating = isGenerating();
    const responseGrew = queryAllMatching(SELECTORS.responses).length > beforeCount;

    if (stillHasText && !startedGenerating && !responseGrew) {
      return {
        ok: false,
        status: "error",
        geminiMode: activeMode,
        modelStatus,
        reason:
          "Prompt did not submit in Gemini UI (input text remained after Send/Enter). Share the Send button outerHTML to refine selectors.",
        debug: {
          url: window.location.href,
          filled,
          sendBtnFound: Boolean(sendBtn),
          sendBtnDisabled,
          sendBtnLabel: sendBtn
            ? (sendBtn.getAttribute("aria-label") || sendBtn.textContent || "").trim().slice(0, 60)
            : null,
        },
      };
    }

    if (jobId) {
      startJobWatcher({
        jobId,
        beforeCount,
        timeoutMs: watchTimeoutMs,
        geminiMode: activeMode,
      });
    }

    const folderLink = workspaceRoot
      ? {
          path: workspaceRoot,
          linked: false,
          note: "Workspace path included in Task prompt context; browser sandbox cannot auto-mount local macOS folders without manual folder selection in UI.",
        }
      : null;

    return {
      ok: true,
      accepted: true,
      beforeCount,
      geminiMode: activeMode,
      modelStatus,
      folderLink,
      notebookStatus,
      watching: Boolean(jobId),
    };
  }

  async function runAsk({
    prompt,
    newChat = true,
    projectName,
    geminiMode = "preserve",
    geminiModel = "neon",
    geminiReasoning = "highest",
    workspaceRoot,
    timeoutMs = 120_000,
    attachments = [],
  }) {
    const sub = await submitPrompt({
      prompt,
      newChat,
      projectName,
      geminiMode,
      geminiModel,
      geminiReasoning,
      workspaceRoot,
      attachments,
    });
    if (!sub.ok) return sub;

    await sleep(700);
    const activeMode = sub.geminiMode || detectGeminiMode();

    const result = await waitForStableResponse({
      timeoutMs,
      stableWindowMs: activeMode === "task" ? 4500 : 1800,
      isGenerating,
      detectPause: detectTaskCheckpoint,
      getText: () => {
        const list = queryAllMatching(SELECTORS.responses);
        if (list.length <= sub.beforeCount) return "";
        const latest = list[list.length - 1];
        return domToMarkdown(latest);
      },
    });
    return {
      ...result,
      geminiMode: activeMode,
      modelStatus: sub.modelStatus,
      folderLink: sub.folderLink,
      notebookStatus: sub.notebookStatus,
    };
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
      const taskCheckpoint = detectTaskCheckpoint();
      const loginReason = checkLoginNeeded();
      const input = queryFirst(SELECTORS.input);
      const geminiMode = detectGeminiMode();
      return {
        ok: !challenge && !loginReason && !taskCheckpoint && Boolean(input),
        needsLogin: Boolean(loginReason),
        hasChallenge: Boolean(challenge),
        taskCheckpoint: Boolean(taskCheckpoint),
        geminiMode,
        currentUrl: window.location.href,
        inputReady: Boolean(input),
        isGenerating: isGenerating(),
        responseCount: queryAllMatching(SELECTORS.responses).length,
        note: challenge || taskCheckpoint || loginReason || (input ? `Ready (mode=${geminiMode})` : "Input not found"),
      };
    }

    if (command === "set_mode") {
      if (mode === "task" || mode === "chat") {
        return await setGeminiSurfaceMode(mode, enabled);
      }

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
        const id = href.split("?")[0].split("/").filter(Boolean).pop() || "";
        if (!id || id === "app" || id === "task" || id === "tasks" || seen.has(id)) continue;
        seen.add(id);
        chats.push({
          id,
          kind: href.includes("/task") ? "task" : "chat",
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
        : chatId.startsWith("/")
          ? `https://gemini.google.com${chatId}`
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
      "DELEGATE_CANCEL_JOB",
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
        } else if (message.type === "DELEGATE_CANCEL_JOB") {
          stopJobWatcher(message.jobId);
          res = { ok: true, cancelled: true, jobId: message.jobId };
        } else if (message.type === "DELEGATE_POLL_STATE") {
          const challenge = detectVerificationChallenge();
          const taskCheckpoint = !challenge ? detectTaskCheckpoint() : null;
          const geminiMode = detectGeminiMode();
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
          const pauseReason = challenge || taskCheckpoint;
          res = {
            ok: !pauseReason,
            hasChallenge: Boolean(challenge),
            taskCheckpoint: Boolean(taskCheckpoint),
            geminiMode,
            status: pauseReason ? "needs_user_action" : hasNew && !gen ? "completed" : "running",
            reason: pauseReason || undefined,
            done: !pauseReason && hasNew && !gen && payload.text.length > 0,
            isGenerating: gen,
            text: payload.text,
            meta: { ...payload.meta, geminiMode },
          };
        } else if (message.type === "DELEGATE_GET_LAST_RESPONSE") {
          const payload = buildLastResponsePayload(queryAllMatching(SELECTORS.responses), isGenerating());
          res = {
            ...payload,
            meta: { ...payload.meta, geminiMode: detectGeminiMode() },
          };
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
