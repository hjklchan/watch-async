import { BilibiliAdapter } from "../adapters/bilibili";
import { isPageMessage, PORT_NAME, type PlayerMessage } from "../messages";
import { crossContextNow } from "../sync/clock";
import { PlaybackOverlay } from "./overlay";

let boundPort: chrome.runtime.Port | null = null;
let releaseBinding: (() => void) | null = null;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME || port.sender?.id !== chrome.runtime.id
    || port.sender.url !== chrome.runtime.getURL("room.html") || window.top !== window) {
    port.disconnect();
    return;
  }
  // Room pages are exclusive, and a new binding replaces the old port.
  const previous = boundPort;
  releaseBinding?.();
  previous?.disconnect();
  boundPort = port;
  const adapter = new BilibiliAdapter();
  const overlay = new PlaybackOverlay();
  let disposed = false;
  const send = (message: PlayerMessage): void => {
    if (disposed) return;
    try { port.postMessage(message); } catch { dispose(); }
  };
  const state = (): void => send({
    type: "state", media: adapter.readMedia(), playback: adapter.readPlayback(), sampledAt: crossContextNow(),
  });
  const unsubscribe = adapter.subscribe((event) => {
    if (event.type === "binding") overlay.hide();
    send({ type: "event", event });
    state();
  });
  const timer = setInterval(state, 500);
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    unsubscribe();
    adapter.dispose();
    overlay.hide();
    if (boundPort === port) { boundPort = null; releaseBinding = null; }
  }
  releaseBinding = dispose;
  port.onDisconnect.addListener(dispose);
  port.onMessage.addListener((message: unknown) => {
    if (!isPageMessage(message) || disposed) return;
    if (message.type === "inspect") { state(); return; }
    overlay.hide();
    void adapter.applySnapshot(message.snapshot).then(() => {
      send({ type: "result", id: message.id });
      state();
    }).catch((error: unknown) => {
      if (disposed) return;
      const detail = error instanceof Error ? error.message : "播放器操作失败";
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        overlay.show("浏览器阻止了自动播放，请在视频页点击开始。", () => adapter.applySnapshot(message.snapshot));
      }
      send({ type: "result", id: message.id, error: detail });
      state();
    });
  });
  state();
});
