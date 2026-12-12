chrome.action.onClicked.addListener(() => {
  void openRoomPage().catch((error: unknown) => console.error("Unable to open WatchSync", error));
});

async function openRoomPage(): Promise<void> {
  const url = chrome.runtime.getURL("room.html");
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.TAB], documentUrls: [url],
  });
  const existing = contexts.find((context) => context.tabId >= 0);
  if (existing) {
    await chrome.tabs.update(existing.tabId, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}
