const DEFAULT_PORT = 47891;
const PROTOCOL_VERSION = "0.5.0";
const RECONNECT_ALARM = "agy_bridge_reconnect";
const KEEPALIVE_ALARM = "agy_bridge_keepalive";

const PROVIDERS = {
  gemini: {
    name: "gemini",
    homeUrl: "https://gemini.google.com/app",
    urlPattern: "https://gemini.google.com/*",
    host: "gemini.google.com",
    scripts: ["content/common.js", "content/adapters/gemini.js"],
  },
  deepseek: {
    name: "deepseek",
    homeUrl: "https://chat.deepseek.com/",
    urlPattern: "https://chat.deepseek.com/*",
    host: "chat.deepseek.com",
    scripts: ["content/common.js", "content/adapters/deepseek.js"],
  },
};

// Active WebSocket connection (ephemeral — re-established automatically on SW wake)
let ws = null;
let keepaliveTimer = null;
let reconnectTimer = null;
let reconnectDelayMs = 3_000;

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30_000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectWebSocket();
  }, delay);
}

async function getConfig() {
  const { wsPort = DEFAULT_PORT } = await chrome.storage.local.get("wsPort");
  return { wsPort };
}

async function setConnectionState(connected, lastError = null) {
  await chrome.storage.local.set({
    bridgeConnected: connected,
    bridgeLastError: lastError,
    bridgeUpdatedAt: Date.now(),
  });
  try {
    await chrome.action.setBadgeText({ text: connected ? "ON" : "OFF" });
    await chrome.action.setBadgeBackgroundColor({
      color: connected ? "#16a34a" : "#64748b",
    });
  } catch {
    // Ignore badge errors if action is unavailable
  }
}

async function ensureAlarms() {
  const reconnect = await chrome.alarms.get(RECONNECT_ALARM);
  if (!reconnect) {
    chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
  }
  const keepalive = await chrome.alarms.get(KEEPALIVE_ALARM);
  if (!keepalive) {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
  }
}

function stopKeepaliveTimer() {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

function startKeepaliveTimer() {
  stopKeepaliveTimer();
  keepaliveTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "pong" }));
      } catch {
        // Ignore; onclose will handle reconnect
      }
    } else {
      stopKeepaliveTimer();
    }
  }, 20_000);
}

async function connectWebSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const { wsPort } = await getConfig();
  const url = `ws://127.0.0.1:${wsPort}`;

  try {
    const socket = new WebSocket(url);
    ws = socket;

    socket.addEventListener("open", async () => {
      clearReconnectTimer();
      reconnectDelayMs = 3_000;
      const manifest = chrome.runtime.getManifest();
      socket.send(
        JSON.stringify({
          type: "hello",
          extensionVersion: manifest.version,
          protocolVersion: PROTOCOL_VERSION,
        })
      );
      startKeepaliveTimer();
      await setConnectionState(true, null);
    });

    socket.addEventListener("message", async (event) => {
      await handleBridgeMessage(socket, String(event.data));
    });

    socket.addEventListener("close", async () => {
      if (ws === socket) {
        ws = null;
        stopKeepaliveTimer();
        await setConnectionState(false, "Disconnected from local MCP Hub bridge");
        scheduleReconnect();
      }
    });

    socket.addEventListener("error", async () => {
      if (ws === socket) {
        await setConnectionState(false, `Unable to reach ws://127.0.0.1:${wsPort}`);
        scheduleReconnect();
      }
    });
  } catch (err) {
    await setConnectionState(false, err instanceof Error ? err.message : String(err));
    scheduleReconnect();
  }
}

async function handleBridgeMessage(socket, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }

  if (msg.type !== "request" || !msg.id) {
    return;
  }

  try {
    let payload;
    switch (msg.action) {
      case "status":
        payload = { tabs: await getAllProviderStatuses() };
        break;
      case "ask":
        payload = await handleAskRequest(msg.payload);
        break;
      case "control":
        payload = await handleControlRequest(msg.payload);
        break;
      case "chats":
        payload = await handleChatsRequest(msg.payload);
        break;
      case "get_last_response":
        payload = await handleGetLastResponseRequest(msg.payload);
        break;
      case "start_ask":
        payload = await handleStartAskRequest(msg.payload);
        break;
      case "cancel_job":
        payload = await handleCancelJobRequest(msg.payload);
        break;
      case "poll_state":
        payload = await handlePollStateRequest(msg.payload);
        break;
      default:
        throw new Error(`Unknown bridge action: ${msg.action}`);
    }

    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "response", id: msg.id, payload }));
    }
  } catch (err) {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: "error",
          id: msg.id,
          error: err instanceof Error ? err.message : String(err),
        })
      );
    }
  }
}

async function getPinnedTabMap() {
  const { pinnedTabs = {} } = await chrome.storage.local.get("pinnedTabs");
  return pinnedTabs;
}

async function savePinnedTabId(provider, tabId) {
  const map = await getPinnedTabMap();
  map[provider] = tabId;
  await chrome.storage.local.set({ pinnedTabs: map });
}

function urlMatchesProvider(url, providerKey) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.hostname === PROVIDERS[providerKey].host;
  } catch {
    return false;
  }
}

async function findExistingProviderTab(providerKey) {
  const cfg = PROVIDERS[providerKey];
  const pinnedMap = await getPinnedTabMap();
  const savedId = pinnedMap[providerKey];

  if (typeof savedId === "number") {
    try {
      const tab = await chrome.tabs.get(savedId);
      if (tab && urlMatchesProvider(tab.url, providerKey)) {
        return tab;
      }
    } catch {
      // Tab was closed
    }
  }

  const tabs = await chrome.tabs.query({ url: cfg.urlPattern });
  if (tabs.length === 0) {
    return null;
  }

  const pinned = tabs.find((t) => t.pinned);
  const chosen = pinned ?? tabs[0];
  if (chosen.id) {
    await savePinnedTabId(providerKey, chosen.id);
  }
  return chosen;
}

function waitForTabComplete(tabId, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("Timed out waiting for tab to finish loading."));
    }, timeoutMs);

    const listener = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };

    chrome.tabs.onUpdated.addListener(listener);

    (async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab?.status === "complete") {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      } catch {
        // Ignore if tab no longer exists
      }
    })();
  });
}

async function ensurePinnedProviderTab(providerKey, makeActive = false) {
  const cfg = PROVIDERS[providerKey];
  let tab = await findExistingProviderTab(providerKey);

  if (!tab) {
    tab = await chrome.tabs.create({
      url: cfg.homeUrl,
      pinned: true,
      active: makeActive,
    });
    if (tab.id) {
      await savePinnedTabId(providerKey, tab.id);
      await waitForTabComplete(tab.id);
      await new Promise((r) => setTimeout(r, 1500));
    }
    return tab;
  }

  if (tab.id && (!tab.pinned || makeActive)) {
    tab = await chrome.tabs.update(tab.id, {
      pinned: true,
      ...(makeActive ? { active: true } : {}),
    });
  }

  if (makeActive && tab.windowId) {
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch {
      // Non-fatal
    }
  }

  if (tab.id && tab.status !== "complete") {
    await waitForTabComplete(tab.id);
  }

  return tab;
}

async function sendToTabWithAutoInject(tabId, providerKey, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("Receiving end does not exist") && !msg.includes("Could not establish connection")) {
      throw err;
    }
    const cfg = PROVIDERS[providerKey];
    await chrome.scripting.executeScript({
      target: { tabId },
      files: cfg.scripts,
    });
    await new Promise((r) => setTimeout(r, 300));
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

async function flagUserAction(tabId) {
  try {
    await chrome.tabs.update(tabId, { active: true });
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
  } catch {
    // Non-fatal
  }
}

async function getAllProviderStatuses() {
  const statuses = [];
  for (const key of Object.keys(PROVIDERS)) {
    const tab = await findExistingProviderTab(key);
    statuses.push({
      provider: key,
      tabId: tab?.id ?? null,
      url: tab?.url ?? null,
      pinned: Boolean(tab?.pinned),
      ready: Boolean(tab?.id && tab?.status === "complete"),
    });
  }
  return statuses;
}

async function navigateTabToHome(tabId, providerKey) {
  const cfg = PROVIDERS[providerKey];
  await chrome.tabs.update(tabId, { url: cfg.homeUrl });
  await waitForTabComplete(tabId);
  await new Promise((r) => setTimeout(r, 1200));
}

function shouldNavigateHomeForNewChat(tab, providerKey, projectName, geminiMode = "preserve") {
  const url = tab?.url || "";
  if (providerKey === "deepseek") {
    // Always navigate to https://chat.deepseek.com/ if currently inside an existing chat thread
    try {
      const parsed = new URL(url);
      return parsed.pathname !== "/" && parsed.pathname !== "";
    } catch {
      return true;
    }
  }
  if (providerKey === "gemini") {
    try {
      const parsed = new URL(url);
      const isTaskUrl =
        parsed.pathname.toLowerCase().startsWith("/task") ||
        parsed.pathname.toLowerCase().includes("/tasks") ||
        parsed.searchParams.get("mode")?.toLowerCase() === "task" ||
        parsed.hash.toLowerCase().includes("task");

      // Preserve Gemini Task mode when explicitly requested or when already on a Task URL
      if (geminiMode === "task" || (geminiMode === "preserve" && isTaskUrl)) {
        return false;
      }
      // If stuck on /notebooks/create (unfinished creation screen), always return to /app first
      if (parsed.pathname.includes("/notebooks/create") || parsed.pathname.includes("/notebook/create")) {
        return true;
      }
      // If projectName is requested and we are already in /app or an existing /notebook(s)/<id> or /project(s)/<id>, let the adapter handle opening/creating the Notebook
      if (projectName) {
        return (
          !parsed.pathname.startsWith("/app") &&
          !parsed.pathname.startsWith("/notebook") &&
          !parsed.pathname.startsWith("/project")
        );
      }
      // Without projectName, navigate cleanly to /app for a fresh standalone chat
      return parsed.pathname !== "/app" && parsed.pathname !== "/app/";
    } catch {
      return true;
    }
  }
  return false;
}

async function handleAskRequest({
  provider,
  prompt,
  newChat = true,
  projectName,
  geminiMode = "preserve",
  geminiModel = "neon",
  geminiReasoning = "highest",
  workspaceRoot,
  jobId,
  timeoutMs = 120_000,
  attachments = [],
}) {
  if (!PROVIDERS[provider]) {
    return {
      ok: false,
      provider,
      status: "error",
      reason: `Unsupported provider: ${provider}`,
    };
  }

  const tab = await ensurePinnedProviderTab(provider, false);
  if (!tab?.id) {
    return {
      ok: false,
      provider,
      status: "error",
      reason: `Could not open or locate pinned tab for ${provider}.`,
    };
  }

  let effectiveNewChat = newChat;
  if (newChat && shouldNavigateHomeForNewChat(tab, provider, projectName, geminiMode)) {
    await navigateTabToHome(tab.id, provider);
    // For DeepSeek or Gemini without a projectName, navigating to homeUrl already guarantees a fresh chat
    if (!projectName) {
      effectiveNewChat = false;
    }
  }

  const response = await sendToTabWithAutoInject(tab.id, provider, {
    type: "DELEGATE_ASK",
    provider,
    prompt,
    newChat: effectiveNewChat,
    projectName,
    geminiMode,
    geminiModel,
    geminiReasoning,
    workspaceRoot,
    jobId,
    timeoutMs,
    attachments,
  });

  if (response?.status === "needs_user_action") {
    await flagUserAction(tab.id);
  }

  return {
    ...response,
    provider,
    tabId: tab.id,
  };
}

async function handleStartAskRequest({
  provider,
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
  if (!PROVIDERS[provider]) {
    return { ok: false, provider, status: "error", reason: `Unsupported provider: ${provider}` };
  }

  const tab = await ensurePinnedProviderTab(provider, false);
  if (!tab?.id) {
    return { ok: false, provider, status: "error", reason: `Could not locate pinned tab for ${provider}.` };
  }

  let effectiveNewChat = newChat;
  if (newChat && shouldNavigateHomeForNewChat(tab, provider, projectName, geminiMode)) {
    await navigateTabToHome(tab.id, provider);
    if (!projectName) {
      effectiveNewChat = false;
    }
  }

  const response = await sendToTabWithAutoInject(tab.id, provider, {
    type: "DELEGATE_START_ASK",
    provider,
    prompt,
    newChat: effectiveNewChat,
    projectName,
    geminiMode,
    geminiModel,
    geminiReasoning,
    workspaceRoot,
    jobId,
    watchTimeoutMs,
    attachments,
  });

  if (response?.status === "needs_user_action") {
    await flagUserAction(tab.id);
  }

  return {
    ...response,
    provider,
    tabId: tab.id,
  };
}

async function handleCancelJobRequest({ provider, jobId }) {
  if (!PROVIDERS[provider]) {
    return { ok: false, provider, reason: `Unsupported provider: ${provider}` };
  }
  const tab = await findExistingProviderTab(provider);
  if (!tab?.id) {
    return { ok: true, cancelled: false, note: `No open tab for ${provider}.` };
  }
  return await sendToTabWithAutoInject(tab.id, provider, {
    type: "DELEGATE_CANCEL_JOB",
    provider,
    jobId,
  });
}

async function handlePollStateRequest({ provider, beforeCount = 0 }) {
  if (!PROVIDERS[provider]) {
    return { ok: false, provider, done: false, isGenerating: false, text: "", meta: {}, reason: `Unsupported provider: ${provider}` };
  }
  const tab = await findExistingProviderTab(provider);
  if (!tab?.id) {
    return { ok: false, provider, done: false, isGenerating: false, text: "", meta: {}, reason: `No open tab for ${provider}.` };
  }
  const response = await sendToTabWithAutoInject(tab.id, provider, {
    type: "DELEGATE_POLL_STATE",
    provider,
    beforeCount,
  });
  if (response?.hasChallenge || response?.taskCheckpoint || response?.status === "needs_user_action") {
    await flagUserAction(tab.id);
  }
  return { ...response, provider };
}

async function handleGetLastResponseRequest({ provider }) {
  if (!PROVIDERS[provider]) {
    return { ok: false, provider, text: "", meta: {}, reason: `Unsupported provider: ${provider}` };
  }
  const tab = await findExistingProviderTab(provider);
  if (!tab?.id) {
    return { ok: false, provider, text: "", meta: {}, reason: `No open tab for ${provider}.` };
  }
  const response = await sendToTabWithAutoInject(tab.id, provider, {
    type: "DELEGATE_GET_LAST_RESPONSE",
    provider,
  });
  return { ...response, provider };
}

async function handleControlRequest({ provider, command, mode, enabled = true, projectName }) {
  if (!PROVIDERS[provider]) {
    return { ok: false, provider, reason: `Unsupported provider: ${provider}` };
  }

  if (command === "focus") {
    const tab = await ensurePinnedProviderTab(provider, true);
    return {
      ok: Boolean(tab?.id),
      provider,
      command,
      tabId: tab?.id ?? null,
      url: tab?.url ?? null,
    };
  }

  if (command === "ensure") {
    const tab = await ensurePinnedProviderTab(provider, false);
    return {
      ok: Boolean(tab?.id),
      provider,
      command,
      tabId: tab?.id ?? null,
      url: tab?.url ?? null,
      pinned: Boolean(tab?.pinned),
    };
  }

  const tab = await ensurePinnedProviderTab(provider, false);
  if (!tab?.id) {
    return { ok: false, provider, command, reason: `Could not locate pinned tab for ${provider}.` };
  }

  const response = await sendToTabWithAutoInject(tab.id, provider, {
    type: "DELEGATE_CONTROL",
    provider,
    command,
    mode,
    enabled,
    projectName,
  });
  if (response?.status === "needs_user_action") {
    await flagUserAction(tab.id);
  }
  return { ...response, provider, command };
}

async function handleChatsRequest({ provider, action, chatId, lastN = 6, projectName }) {
  if (!PROVIDERS[provider]) {
    return { ok: false, provider, reason: `Unsupported provider: ${provider}` };
  }
  const tab = await ensurePinnedProviderTab(provider, false);
  if (!tab?.id) {
    return { ok: false, provider, action, reason: `Could not locate pinned tab for ${provider}.` };
  }
  const response = await sendToTabWithAutoInject(tab.id, provider, {
    type: "DELEGATE_CHATS",
    provider,
    action,
    chatId,
    lastN,
    projectName,
  });
  return { ...response, provider, action };
}

// Lifecycle listeners
chrome.runtime.onInstalled.addListener(async () => {
  await ensureAlarms();
  await connectWebSocket();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarms();
  await connectWebSocket();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === RECONNECT_ALARM || alarm.name === KEEPALIVE_ALARM) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      await connectWebSocket();
    } else {
      try {
        ws.send(JSON.stringify({ type: "pong" }));
      } catch {
        await connectWebSocket();
      }
    }
  }
});

// Messages from Popup UI & Content-Script Job Events
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message.type === "JOB_EVENT") {
        if ((message.status === "needs_user_action" || message.taskCheckpoint) && sender?.tab?.id) {
          await flagUserAction(sender.tab.id);
        }
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          await connectWebSocket();
          await new Promise((r) => setTimeout(r, 350));
        }
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "job_event", payload: message }));
        }
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "POPUP_GET_STATE") {
        const stored = await chrome.storage.local.get([
          "wsPort",
          "bridgeConnected",
          "bridgeLastError",
        ]);
        const tabs = await getAllProviderStatuses();
        const manifest = chrome.runtime.getManifest();
        sendResponse({
          ok: true,
          extensionVersion: manifest.version,
          protocolVersion: PROTOCOL_VERSION,
          wsPort: stored.wsPort ?? DEFAULT_PORT,
          connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
          lastError: stored.bridgeLastError ?? null,
          tabs,
        });
        return;
      }

      if (message.type === "POPUP_RECONNECT") {
        clearReconnectTimer();
        reconnectDelayMs = 3_000;
        if (typeof message.wsPort === "number" && message.wsPort > 0) {
          await chrome.storage.local.set({ wsPort: message.wsPort });
        }
        if (ws) {
          ws.close();
          ws = null;
        }
        await connectWebSocket();
        await new Promise((r) => setTimeout(r, 400));
        sendResponse({
          ok: true,
          connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
        });
        return;
      }

      if (message.type === "POPUP_OPEN_PINNED") {
        const tab = await ensurePinnedProviderTab(message.provider, true);
        sendResponse({ ok: true, tabId: tab?.id ?? null });
        return;
      }

      if (message.type === "POPUP_TEST_ASK") {
        const res = await handleAskRequest({
          provider: message.provider,
          prompt: message.prompt,
          newChat: Boolean(message.newChat),
          timeoutMs: 90_000,
        });
        sendResponse(res);
        return;
      }

      sendResponse({ ok: false, error: "Unknown popup message type" });
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
  return true;
});

// Attempt initial connection when SW loads
ensureAlarms();
connectWebSocket();
