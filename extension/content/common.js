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

  function queryFirst(selectors, root = document) {
    for (const selector of selectors) {
      const matches = root.querySelectorAll(selector);
      for (const el of matches) {
        if (isVisible(el)) return el;
      }
    }
    return null;
  }

  function queryAllMatching(selectors, root = document) {
    for (const selector of selectors) {
      const list = Array.from(root.querySelectorAll(selector)).filter((el) => isVisible(el));
      if (list.length > 0) return list;
    }
    return [];
  }

  function detectVerificationChallenge() {
    const captchaSelectors = [
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      "#cf-turnstile",
      ".cf-turnstile",
      '[data-sitekey]',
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

      // Skip UI chrome buttons / copy toolbars / hidden nodes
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

  async function waitForStableResponse({
    getText,
    isGenerating,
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
    detectVerificationChallenge,
    domToMarkdown,
    waitForStableResponse,
  };
})();
