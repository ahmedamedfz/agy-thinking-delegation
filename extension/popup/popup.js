const statusBadge = document.getElementById("statusBadge");
const statusDetail = document.getElementById("statusDetail");
const portInput = document.getElementById("portInput");
const reconnectBtn = document.getElementById("reconnectBtn");
const geminiMeta = document.getElementById("geminiMeta");
const deepseekMeta = document.getElementById("deepseekMeta");
const openGeminiBtn = document.getElementById("openGeminiBtn");
const openDeepseekBtn = document.getElementById("openDeepseekBtn");
const testProvider = document.getElementById("testProvider");
const testNewChat = document.getElementById("testNewChat");
const testPrompt = document.getElementById("testPrompt");
const runTestBtn = document.getElementById("runTestBtn");
const testOutput = document.getElementById("testOutput");

function renderProviderMeta(el, btn, tabInfo) {
  if (!tabInfo || !tabInfo.tabId) {
    el.textContent = "Not opened";
    btn.textContent = "Open & Pin";
    return;
  }
  const pinLabel = tabInfo.pinned ? "Pinned" : "Open";
  const readyLabel = tabInfo.ready ? "Ready" : "Loading";
  el.textContent = `${pinLabel} · ${readyLabel} (Tab #${tabInfo.tabId})`;
  btn.textContent = "Focus Tab";
}

async function refreshState() {
  const res = await chrome.runtime.sendMessage({ type: "POPUP_GET_STATE" });
  if (!res?.ok) {
    statusBadge.textContent = "Error";
    statusBadge.className = "badge disconnected";
    statusDetail.textContent = res?.error ?? "Unable to query service worker";
    return;
  }

  portInput.value = String(res.wsPort);

  const versionSuffix = res.extensionVersion ? ` (v${res.extensionVersion})` : "";
  if (res.connected) {
    statusBadge.textContent = "Connected";
    statusBadge.className = "badge connected";
    statusDetail.textContent = `Connected to Hub Bridge${versionSuffix} at ws://127.0.0.1:${res.wsPort}`;
  } else {
    statusBadge.textContent = "Disconnected";
    statusBadge.className = "badge disconnected";
    statusDetail.textContent =
      res.lastError ?? `Waiting for agy-mcp-hub${versionSuffix} on port ${res.wsPort}`;
  }

  const byName = Object.fromEntries((res.tabs || []).map((t) => [t.provider, t]));
  renderProviderMeta(geminiMeta, openGeminiBtn, byName.gemini);
  renderProviderMeta(deepseekMeta, openDeepseekBtn, byName.deepseek);
}

reconnectBtn.addEventListener("click", async () => {
  reconnectBtn.disabled = true;
  try {
    const port = Number(portInput.value) || 47891;
    await chrome.runtime.sendMessage({ type: "POPUP_RECONNECT", wsPort: port });
    await refreshState();
  } finally {
    reconnectBtn.disabled = false;
  }
});

openGeminiBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "POPUP_OPEN_PINNED", provider: "gemini" });
  await refreshState();
});

openDeepseekBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "POPUP_OPEN_PINNED", provider: "deepseek" });
  await refreshState();
});

runTestBtn.addEventListener("click", async () => {
  const prompt = testPrompt.value.trim();
  if (!prompt) return;

  runTestBtn.disabled = true;
  testOutput.classList.remove("hidden");
  testOutput.textContent = `Sending to ${testProvider.value}...`;

  try {
    const res = await chrome.runtime.sendMessage({
      type: "POPUP_TEST_ASK",
      provider: testProvider.value,
      prompt,
      newChat: testNewChat.checked,
    });
    if (res?.ok) {
      testOutput.textContent = res.text || "(Empty response)";
    } else {
      testOutput.textContent = `[${res?.status || "error"}] ${res?.reason || res?.error || "Unknown error"}`;
    }
    await refreshState();
  } catch (err) {
    testOutput.textContent = `Error: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    runTestBtn.disabled = false;
  }
});

refreshState();
