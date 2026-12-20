(() => {
  if (globalThis.__AGY_COMMON_LOADED__) return;
  globalThis.__AGY_COMMON_LOADED__ = true;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function queryFirst(selectors, root = document, requireVisible = true) {
    for (const selector of selectors) {
      let matches;
      try {
        matches = root.querySelectorAll(selector);
      } catch {
        continue;
      }
      for (const el of matches) {
        if (!requireVisible || isVisible(el)) return el;
      }
    }
    return null;
  }

  function queryAllMatching(selectors, root = document) {
    for (const selector of selectors) {
      let list;
      try {
        list = Array.from(root.querySelectorAll(selector)).filter((el) => isVisible(el));
      } catch {
        continue;
      }
      if (list.length > 0) return list;
    }
    return [];
  }

  async function waitForSelector(selectors, timeoutMs = 8000, intervalMs = 200) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = queryFirst(selectors);
      if (el) return el;
      await sleep(intervalMs);
    }
    return null;
  }

  function findButtonByKeywords(keywords, root = document) {
    const lower = keywords.map((k) => k.toLowerCase());
    const btns = Array.from(
      root.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a')
    );
    return (
      btns.find((btn) => {
        if (!isVisible(btn)) return false;
        const label = (
          (btn.getAttribute("aria-label") || "") +
          " " +
          (btn.getAttribute("title") || "") +
          " " +
          (btn.textContent || "")
        )
          .toLowerCase()
          .trim();
        return lower.some((k) => label.includes(k));
      }) || null
    );
  }

  function detectVerificationChallenge() {
    const captchaSelectors = [
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      "#cf-turnstile",
      ".cf-turnstile",
      "[data-sitekey]",
    ];
    for (const sel of captchaSelectors) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) {
        return "A human verification / CAPTCHA challenge is visible on the page.";
      }
    }
    const title = (document.title || "").toLowerCase();
    if (title.includes("just a moment") || title.includes("attention required")) {
      return "Cloudflare verification page detected.";
    }
    return null;
  }

  async function attachFilesToInput(
    attachments,
    inputSelectors = ['input[type="file"]'],
    triggerKeywords = ["upload", "attach", "add file", "lampirkan", "unggah"]
  ) {
    if (!Array.isArray(attachments) || attachments.length === 0) {
      return { ok: true, attachedCount: 0 };
    }

    // File inputs are often hidden (display:none), so requireVisible = false
    let fileInput = queryFirst(inputSelectors, document, false);

    if (!fileInput) {
      const triggerBtn = findButtonByKeywords(triggerKeywords);
      if (triggerBtn) {
        triggerBtn.click();
        await sleep(450);
        fileInput = queryFirst(inputSelectors, document, false);
      }
    }

    if (!fileInput) {
      return {
        ok: false,
        reason:
          'Could not find <input type="file"> on the page. Try attach_mode="inline" for text files.',
      };
    }

    try {
      const dt = new DataTransfer();
      for (const att of attachments) {
        const cleanBase64 = att.base64.includes(",")
          ? att.base64.split(",")[1]
          : att.base64;
        const binaryStr = atob(cleanBase64);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
        const file = new File([bytes], att.name || "attachment.txt", {
          type: att.mimeType || "application/octet-stream",
        });
        dt.items.add(file);
      }

      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event("input", { bubbles: true }));
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));

      // Brief wait for UI to register uploaded attachment preview
      await sleep(900);
      return { ok: true, attachedCount: dt.files.length };
    } catch (err) {
      return {
        ok: false,
        reason: `File attachment failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  function domToMarkdown(root) {
    if (!root) return "";

    function walk(node, listDepth = 0) {
      if (node.nodeType === Node.TEXT_NODE) {
        return node.textContent ?? "";
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return "";
      }

      const el = node;
      const tag = el.tagName.toLowerCase();

      if (
        tag === "button" ||
        tag === "svg" ||
        tag === "style" ||
        tag === "script" ||
        tag === "mat-icon" ||
        el.getAttribute("aria-hidden") === "true"
      ) {
        return "";
      }

      if (tag === "br") return "\n";
      if (tag === "hr") return "\n---\n";

      if (tag === "pre") {
        const codeEl = el.querySelector("code");
        let lang = "";
        if (codeEl) {
          const cls = codeEl.className || "";
          const match = cls.match(/language-([a-z0-9_+-]+)/i);
          if (match) lang = match[1];
        }
        const codeText = (codeEl ? codeEl.textContent : el.textContent) ?? "";
        return `\n\`\`\`${lang}\n${codeText.replace(/\n+$/, "")}\n\`\`\`\n\n`;
      }

      if (tag === "code") {
        const text = (el.textContent ?? "").trim();
        return text ? `\`${text}\`` : "";
      }

      const children = Array.from(el.childNodes)
        .map((c) => walk(c, listDepth))
        .join("");

      switch (tag) {
        case "h1":
          return `\n# ${children.trim()}\n\n`;
        case "h2":
          return `\n## ${children.trim()}\n\n`;
        case "h3":
          return `\n### ${children.trim()}\n\n`;
        case "h4":
          return `\n#### ${children.trim()}\n\n`;
        case "h5":
          return `\n##### ${children.trim()}\n\n`;
        case "h6":
          return `\n###### ${children.trim()}\n\n`;
        case "p":
          return children.trim() ? `${children.trim()}\n\n` : "";
        case "strong":
        case "b":
          return children.trim() ? `**${children.trim()}**` : "";
        case "em":
        case "i":
          return children.trim() ? `*${children.trim()}*` : "";
        case "a": {
          const href = el.getAttribute("href");
          const label = children.trim();
          if (!href || href.startsWith("javascript:")) return label;
          return `[${label || href}](${href})`;
        }
        case "blockquote": {
          const lines = children
            .trim()
            .split("\n")
            .map((l) => `> ${l}`)
            .join("\n");
          return lines ? `\n${lines}\n\n` : "";
        }
        case "ul":
        case "ol": {
          const items = Array.from(el.children)
            .filter((c) => c.tagName.toLowerCase() === "li")
            .map((li, idx) => {
              const indent = "  ".repeat(listDepth);
              const prefix = tag === "ol" ? `${idx + 1}. ` : "- ";
              const content = Array.from(li.childNodes)
                .map((c) => walk(c, listDepth + 1))
                .join("")
                .trim()
                .replace(/\n+/g, `\n${indent}  `);
              return `${indent}${prefix}${content}`;
            })
            .join("\n");
          return items ? `\n${items}\n\n` : "";
        }
        case "table": {
          const rows = Array.from(el.querySelectorAll("tr")).map((tr) =>
            Array.from(tr.children).map((cell) =>
              (cell.textContent ?? "").trim().replace(/\s+/g, " ").replace(/\|/g, "\\|")
            )
          );
          if (rows.length === 0) return "";
          const header = `| ${rows[0].join(" | ")} |`;
          const sep = `| ${rows[0].map(() => "---").join(" | ")} |`;
          const body = rows
            .slice(1)
            .map((r) => `| ${r.join(" | ")} |`)
            .join("\n");
          return `\n${header}\n${sep}${body ? `\n${body}` : ""}\n\n`;
        }
        default:
          return children;
      }
    }

    return walk(root)
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function buildLastResponsePayload(responseNodes, isGen, extractor = domToMarkdown) {
    const count = responseNodes.length;
    if (count === 0) {
      return {
        ok: true,
        text: "",
        meta: {
          isGenerating: isGen,
          charCount: 0,
          hasCodeBlock: false,
          responseCount: 0,
        },
      };
    }
    const lastNode = responseNodes[count - 1];
    const markdown = extractor(lastNode);
    return {
      ok: true,
      text: markdown,
      meta: {
        isGenerating: isGen,
        charCount: markdown.length,
        hasCodeBlock: /```/.test(markdown) || Boolean(lastNode.querySelector("pre, code")),
        responseCount: count,
      },
    };
  }

  async function waitForStableResponse({
    getText,
    isGenerating,
    detectPause = null,
    timeoutMs = 120_000,
    stableWindowMs = 1800,
    pollIntervalMs = 350,
  }) {
    const start = Date.now();
    let lastText = "";
    let lastChangedAt = Date.now();
    let sawNonEmpty = false;

    while (Date.now() - start < timeoutMs) {
      const challenge = detectVerificationChallenge();
      if (challenge) {
        return { ok: false, status: "needs_user_action", reason: challenge };
      }

      if (typeof detectPause === "function") {
        const pauseReason = detectPause();
        if (pauseReason) {
          return {
            ok: false,
            status: "needs_user_action",
            taskCheckpoint: true,
            reason: pauseReason,
          };
        }
      }

      const currentText = (getText() || "").trim();
      const generating = Boolean(isGenerating());

      if (currentText.length > 0) {
        sawNonEmpty = true;
      }

      if (currentText !== lastText) {
        lastText = currentText;
        lastChangedAt = Date.now();
      } else if (
        sawNonEmpty &&
        !generating &&
        Date.now() - lastChangedAt >= stableWindowMs
      ) {
        return { ok: true, status: "completed", text: lastText };
      }

      await sleep(pollIntervalMs);
    }

    if (lastText.length > 0) {
      return {
        ok: true,
        status: "completed",
        text: `${lastText}\n\n_[Note: Response reached timeout limit; output may be partial.]_`,
      };
    }

    return {
      ok: false,
      status: "timeout",
      reason: `No response received within ${Math.round(timeoutMs / 1000)}s.`,
    };
  }

  globalThis.AgyCommon = {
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
  };
})();
