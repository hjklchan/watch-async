import "./style.css";
import { parseMedia } from "../adapters/media";
import type { MediaId, Playback, Snapshot } from "../adapters/types";
import { probeServer, serverOrigin } from "../connection/server";
import { PORT_NAME, type PageMessage, type PlayerMessage } from "../messages";
import { crossContextNow } from "../sync/clock";

function element<T extends HTMLElement>(id: string): T {
  const result = document.getElementById(id);
  if (!result) throw new Error(`Missing element: ${id}`);
  return result as T;
}
const tabs = element<HTMLSelectElement>("tabs");
const status = element("binding-status");
const errorText = element("player-error");
const controls = element<HTMLFieldSetElement>("controls");
let activePort: chrome.runtime.Port | null = null;
let boundTab: number | null = null;
let currentMedia: MediaId | null = null;
let currentPlayback: Playback | null = null;
let latestSampleAt = 0;
let latestCommandId = "";

function eventLog(message: string): void {
  const item = document.createElement("li");
  item.textContent = `${new Date().toLocaleTimeString()} · ${message}`;
  const list = element("events");
  list.prepend(item);
  while (list.children.length > 80) list.lastElementChild?.remove();
}

function clearPlayback(): void {
  currentMedia = null;
  currentPlayback = null;
  latestSampleAt = 0;
  controls.disabled = true;
  for (const id of ["media", "mode", "position", "rate"]) element(id).textContent = "—";
}

function unbind(): void {
  const port = activePort;
  activePort = null;
  boundTab = null;
  port?.disconnect();
  clearPlayback();
  element<HTMLButtonElement>("unbind").disabled = true;
  status.textContent = "尚未绑定";
  errorText.textContent = "";
}

function bind(tabId: number): void {
  const previous = activePort;
  activePort = null;
  previous?.disconnect();
  clearPlayback();
  errorText.textContent = "";
  boundTab = tabId;
  status.textContent = "正在连接视频页…";
  element<HTMLButtonElement>("unbind").disabled = false;
  const port = chrome.tabs.connect(tabId, { name: PORT_NAME, frameId: 0 });
  activePort = port;
  port.onMessage.addListener((message: PlayerMessage) => {
    if (activePort !== port) return;
    if (message.type === "state") {
      currentMedia = message.media;
      currentPlayback = message.playback;
      latestSampleAt = message.sampledAt;
      const p = message.playback;
      status.textContent = p ? "已绑定 · 本机验证模式" : "已连接，等待支持的主播放器…";
      controls.disabled = !p?.ready || !message.media;
      element("media").textContent = message.media ? `${message.media.bvid} · P${message.media.part} · 绑定代数 ${p?.bindingGeneration ?? "—"}` : "不支持的页面";
      element("mode").textContent = p ? ({ playing: "播放中", paused: "已暂停", buffering: "缓冲中", ended: "已结束" })[p.mode] : "—";
      element("position").textContent = p ? `${p.positionSec.toFixed(2)} / ${p.durationSec?.toFixed(2) ?? "—"} 秒` : "—";
      element("rate").textContent = p ? `${p.rate}×` : "—";
    } else if (message.type === "event") {
      const e = message.event;
      eventLog(`${e.type}${e.suppressed ? "（程序操作）" : ""}${e.detail ? ` · ${e.detail}` : ""}`);
    } else if (message.type === "result" && message.id === latestCommandId) {
      errorText.textContent = message.error ?? "";
      eventLog(message.error ? `操作失败：${message.error}` : "操作完成");
    }
  });
  port.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message;
    if (activePort !== port) return;
    activePort = null;
    clearPlayback();
    status.textContent = "视频页已断开，页面加载完成后会重新连接";
    if (error) errorText.textContent = "无法连接内容脚本。首次安装或重载扩展后，请刷新视频页再绑定。";
  });
  port.postMessage({ type: "inspect" } satisfies PageMessage);
}

async function refreshTabs(): Promise<void> {
  const candidates = await chrome.tabs.query({ url: "https://www.bilibili.com/*" });
  tabs.replaceChildren();
  for (const tab of candidates) {
    if (tab.id === undefined || !tab.url || !parseMedia(tab.url)) continue;
    const option = document.createElement("option");
    option.value = String(tab.id);
    option.textContent = tab.title ?? tab.url;
    tabs.append(option);
  }
  if (boundTab !== null) tabs.value = String(boundTab);
  element<HTMLButtonElement>("bind").disabled = tabs.options.length === 0;
  if (!tabs.options.length) {
    const option = document.createElement("option");
    option.textContent = "请先打开 B 站 BV 视频页";
    tabs.append(option);
  }
}

function apply(change: Partial<Pick<Snapshot, "mode" | "positionSec" | "rate">>): void {
  if (!activePort || !currentMedia || !currentPlayback) return;
  if (crossContextNow() - latestSampleAt > 2500) { errorText.textContent = "播放器状态已过期，请等待更新"; return; }
  const positionSec = currentPlayback.positionSec + (currentPlayback.mode === "playing"
    ? Math.max(0, crossContextNow() - latestSampleAt) * currentPlayback.rate / 1000 : 0);
  const snapshot: Snapshot = {
    media: currentMedia, bindingGeneration: currentPlayback.bindingGeneration,
    positionSec, rate: currentPlayback.rate,
    mode: currentPlayback.mode === "playing" || currentPlayback.mode === "buffering" ? "playing" : "paused",
    ...change,
  };
  latestCommandId = crypto.randomUUID();
  errorText.textContent = "";
  activePort.postMessage({ type: "apply", id: latestCommandId, snapshot } satisfies PageMessage);
}

async function initialize(): Promise<void> {
  element("refresh").addEventListener("click", () => { void refreshTabs().catch(showError); });
  element("bind").addEventListener("click", () => bind(Number(tabs.value)));
  element("unbind").addEventListener("click", unbind);
  element("play").addEventListener("click", () => apply({ mode: "playing" }));
  element("pause").addEventListener("click", () => apply({ mode: "paused" }));
  element("back").addEventListener("click", () => apply({ positionSec: Math.max(0, (currentPlayback?.positionSec ?? 0) - 30) }));
  element("forward").addEventListener("click", () => apply({ positionSec: (currentPlayback?.positionSec ?? 0) + 30 }));
  element("set-rate").addEventListener("click", () => apply({ rate: Number(element<HTMLSelectElement>("speed").value) }));
  element("clear").addEventListener("click", () => element("events").replaceChildren());
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (tabId === boundTab && change.status === "complete") bind(tabId);
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (tabId !== boundTab) return;
    unbind();
    status.textContent = "绑定的视频标签页已关闭";
    void refreshTabs().catch(showError);
  });
  const saved = await chrome.storage.session.get("probeOrigin");
  if (typeof saved.probeOrigin === "string") element<HTMLInputElement>("server").value = saved.probeOrigin;
  element("probe").addEventListener("click", () => { void probe().catch((error: unknown) => {
    element("server-status").textContent = error instanceof Error ? error.message : "连接验证失败";
  }); });
  await refreshTabs();
}

async function probe(): Promise<void> {
  const origin = serverOrigin(element<HTMLInputElement>("server").value);
  // Permission request stays in the user gesture before any asynchronous work.
  const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
  if (!granted) throw new Error("未获得此服务器的访问权限，可以重新点击授权");
  const button = element<HTMLButtonElement>("probe");
  button.disabled = true;
  element("server-status").textContent = "正在检查 HTTPS 与 WSS…";
  try {
    await chrome.storage.session.set({ probeOrigin: origin });
    await probeServer(origin);
    element("server-status").textContent = "HTTPS 与 WSS 握手成功。尚未执行房间认证。";
  } finally { button.disabled = false; }
}

function showError(error: unknown): void { errorText.textContent = error instanceof Error ? error.message : "操作失败"; }

// Prevent manually duplicated room pages from controlling different tabs.
void navigator.locks.request("watch-sync-room-page", { ifAvailable: true }, async (lock) => {
  if (!lock) {
    for (const control of document.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>("button, input, select")) control.disabled = true;
    status.textContent = "已有一个房间页打开，请回到原页面。";
    return;
  }
  await initialize();
  await new Promise<void>((resolve) => window.addEventListener("pagehide", () => { unbind(); resolve(); }, { once: true }));
}).catch(showError);
