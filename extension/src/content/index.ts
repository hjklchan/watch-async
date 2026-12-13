import { BilibiliAdapter } from "../adapters/bilibili";
import { sameMedia, type Snapshot } from "../adapters/types";
import { isPageMessage, PORT_NAME, type PlayerMessage } from "../messages";
import { crossContextNow, targetPosition } from "../sync/clock";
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
  let operation = 0;
  let latestFollow: { id: string; snapshot: Snapshot } | null = null;
  let autoplayBlocked = false;
  const send = (message: PlayerMessage): void => {
    if (disposed) return;
    try { port.postMessage(message); } catch { dispose(); }
  };
  const state = (): void => send({
    type: "state", media: adapter.readMedia(), playback: adapter.readPlayback(), sampledAt: crossContextNow(),
  });
  const unsubscribe = adapter.subscribe((event) => {
    if (event.type === "binding") {
      ++operation;
      latestFollow = null;
      autoplayBlocked = false;
      overlay.hide();
    }
    if (event.type === "playing" && autoplayBlocked && !event.suppressed) {
      autoplayBlocked = false;
      overlay.hide();
    }
    send({ type: "event", event, sampledAt: crossContextNow() });
    state();
  });
  const timer = setInterval(state, 500);
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    unsubscribe();
    stopFollow(false);
    adapter.dispose();
    overlay.hide();
    if (boundPort === port) { boundPort = null; releaseBinding = null; }
  }
  function stopFollow(pause: boolean): void {
    ++operation;
    const target = latestFollow?.snapshot;
    latestFollow = null;
    autoplayBlocked = false;
    overlay.hide();
    adapter.releaseCorrection();
    if (!pause || !target) return;
    const playback = adapter.readPlayback();
    if (!playback?.ready || playback.bindingGeneration !== target.bindingGeneration || !sameMedia(target.media, adapter.readMedia())) return;
    void adapter.applySnapshot({
      ...target, positionSec: playback.positionSec, seek: false, correctionRate: undefined,
      mode: "paused",
    }).catch(() => {});
  }

  function apply(target: Snapshot, reportSeek: boolean): Promise<void> {
    return adapter.applySnapshot(target.sampledAt === undefined ? target : {
      ...target,
      positionSec: targetPosition(target.positionSec, target.mode, target.rate, target.sampledAt, crossContextNow()),
    }, reportSeek);
  }

  function report(id: string, error?: string): void {
    send({ type: "result", id, error });
    state();
  }

  releaseBinding = dispose;
  port.onDisconnect.addListener(dispose);
  port.onMessage.addListener((message: unknown) => {
    if (!isPageMessage(message) || disposed) return;
    if (message.type === "inspect") { state(); return; }
    if (message.type === "stop-follow") { stopFollow(message.pause); return; }
    const following = message.type === "follow";
    if (following) {
      const previous = latestFollow?.snapshot;
      latestFollow = message;
      if (autoplayBlocked && message.snapshot.mode === "playing") {
        // Preserve the last seek target if the latest message only adjusted playback rate.
        if (previous && message.snapshot.seek === false) latestFollow = { ...message, snapshot: previous };
        return;
      }
    }
    autoplayBlocked = false;
    overlay.hide();
    const id = ++operation;
    void apply(message.snapshot, !following).then(() => {
      if (id === operation) report(message.id);
    }).catch((error: unknown) => {
      if (disposed || id !== operation) return;
      const detail = error instanceof Error ? error.message : "播放器操作失败";
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        autoplayBlocked = following;
        overlay.show("浏览器阻止了自动播放，请在视频页点击开始。", async () => {
          const latest = following ? latestFollow : message;
          if (!latest || id !== operation) return;
          await apply(latest.snapshot, !following);
          if (id === operation) {
            autoplayBlocked = false;
            report(following ? latestFollow?.id ?? latest.id : latest.id);
          }
        });
      }
      report(message.id, error instanceof DOMException && error.name === "NotAllowedError" ? "请在视频页点击开始播放" : detail);
    });
  });
  state();
});
