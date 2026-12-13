---
name: thinking-delegation
description: >
  Delegate research, brainstorming, and second-opinion questions to the user's logged-in
  pinned Gemini (gemini.google.com) and DeepSeek (chat.deepseek.com) web tabs via the
  thinking-delegation-bridge MCP server. Use this to save tokens and get multi-model
  perspectives instead of relying solely on built-in search or a single model.
---

# Thinking Delegation (Web AI Bridge)

This skill delegates self-contained questions to external web AI tabs (`gemini` and `deepseek`) running in the user's own Chrome browser via the `thinking-delegation-bridge` MCP server.

## When to Use

- The user explicitly asks to ask DeepSeek, Gemini web, or compare multiple models.
- You want a **second opinion** on architecture, debugging, or tradeoffs without burning large amounts of search/browsing context tokens.
- You want a concise, synthesized web research summary from the user's existing web AI subscriptions.

## Available MCP Tools

1. `web_ai_status` — Check whether the Chrome Extension is connected and whether the pinned `gemini` / `deepseek` tabs are ready.
2. `ask_web_ai(provider, prompt, new_chat?, timeout_seconds?)` — Send a prompt to either `"gemini"` or `"deepseek"` and receive only the clean Markdown final response.
3. `ask_multiple_web_ai(providers, prompt, new_chat?, timeout_seconds?)` — Query both `"gemini"` and `"deepseek"` in parallel for side-by-side perspectives.

## Best Practices

- **Write self-contained prompts:** Because `new_chat` defaults to `true`, include all relevant context, constraints, and desired output format (e.g., "Answer concisely in bullet points") so the returned Markdown stays compact and token-efficient.
- **Respect `new_chat: false` for follow-ups:** Only pass `new_chat: false` when intentionally continuing the immediately preceding thread on that pinned tab.
- **Handle `needs_user_action` gracefully:** If a tool reports that login or human verification (CAPTCHA / Turnstile) is required, **never** attempt to bypass it. Inform the user clearly so they can complete it in their pinned Chrome tab, then retry once they confirm.
- **If disconnected:** Tell the user to open Chrome with the *Agy Thinking Delegation Bridge* extension enabled and click **Reconnect** in the extension popup.
