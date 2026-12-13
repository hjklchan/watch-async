import "./style.css";
import { mediaUrl, parseMedia } from "../adapters/media";
import type { MediaId, Playback, Snapshot } from "../adapters/types";
import { normalizeRoomCode, parseRoomInvitation, roomInvitation } from "../connection/invitation";
import { connectRoom, createRoom, type RoomConnection, type RoomFrame } from "../connection/room";
import { probeServer, serverOrigin } from "../connection/server";
import { PORT_NAME, type PageMessage, type PlayerMessage } from "../messages";
import { isCreateRoomRequest, type Role, type RoomSnapshot } from "../protocol";
import { crossContextNow, targetPosition } from "../sync/clock";
import { RoomPlayback } from "../sync/playback";

function element<T extends HTMLElement>(id: string): T {
  const result = document.getElementById(id);
  if (!result) throw new Error(`Missing element: ${id}`);
  return result as T;
}
const tabs = element<HTMLSelectElement>("tabs");
const status = element("binding-status");
const errorText = element("player-error");
const controls = element<HTMLFieldSetElement>("controls");
const controlsLabel = element("controls-label");
const togglePlayback = element<HTMLButtonElement>("toggle-playback");
const createMode = element<HTMLButtonElement>("create-mode");
const joinMode = element<HTMLButtonElement>("join-mode");
const createPanel = element("create-panel");
const joinForm = element<HTMLFormElement>("join-form");
const roomEntry = element("room-entry");
const playerPanel = element("player-panel");
const eventsPanel = element("events-panel");
const serverInput = element<HTMLInputElement>("server");
const codeInput = element<HTMLInputElement>("room-code");
const inviteInput = element<HTMLInputElement>("invite-link");
const inviteStatus = element("invite-status");
const roomStatus = element("room-status");
const serverStatus = element("server-status");
const closeRoomButton = element<HTMLButtonElement>("close-room");
const leaveRoomButton = element<HTMLButtonElement>("leave-room");
const openVideo = element<HTMLButtonElement>("open-room-video");
const syncStatus = element("sync-status");
let activePort: chrome.runtime.Port | null = null;
let boundTab: number | null = null;
let currentMedia: MediaId | null = null;
let currentPlayback: Playback | null = null;
let latestSampleAt = 0;
let latestCommandId = "";
let room: RoomConnection | null = null;
let roomRole: Role | null = null;
let reconnecting = false;
let entryMode: "create" | "join" = "create";
let roomPlayback: RoomPlayback | null = null;
let roomMediaToOpen: MediaId | undefined;
let openingVideo = false;
let serverActionPending = false;
let closeRoomTimeout: ReturnType<typeof setTimeout> | undefined;
let closeRoomId: string | undefined;
let pageClosed = false;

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
  latestCommandId = "";
  roomPlayback?.clearPlayer();
  renderRoomActions();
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
      status.textContent = p ? "已绑定" : "已连接，等待支持的主播放器…";
      roomPlayback?.updatePlayer(message);
      renderRoomActions();
      element("media").textContent = message.media ? `${message.media.bvid} · P${message.media.part} · 绑定代数 ${p?.bindingGeneration ?? "—"}` : "不支持的页面";
      element("mode").textContent = p ? ({ playing: "播放中", paused: "已暂停", buffering: "缓冲中", ended: "已结束" })[p.mode] : "—";
      element("position").textContent = p ? `${p.positionSec.toFixed(2)} / ${p.durationSec?.toFixed(2) ?? "—"} 秒` : "—";
      element("rate").textContent = p ? `${p.rate}×` : "—";
    } else if (message.type === "event") {
      const e = message.event;
      roomPlayback?.playerEvent(message);
      eventLog(`${e.type}${e.suppressed ? "（程序操作）" : ""}${e.detail ? ` · ${e.detail}` : ""}`);
    } else if (message.type === "result" && message.id === latestCommandId) {
      roomPlayback?.playerResult(message.id, message.error);
      errorText.textContent = message.error ?? "";
      if (message.error || !roomPlayback) eventLog(message.error ? `操作失败：${message.error}` : "操作完成");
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

function apply(change: Partial<Pick<Snapshot, "mode" | "rate">>, seekBy = 0): void {
  if (controls.disabled || !activePort || !currentMedia || !currentPlayback?.ready) return;
  const now = crossContextNow();
  if (now - latestSampleAt > 2500) { errorText.textContent = "播放器状态已过期，请等待更新"; return; }
  const position = targetPosition(currentPlayback.positionSec, currentPlayback.mode, currentPlayback.rate, latestSampleAt, now);
  const snapshot: Snapshot = {
    media: currentMedia, bindingGeneration: currentPlayback.bindingGeneration,
    positionSec: Math.max(0, position + seekBy), rate: currentPlayback.rate, seek: seekBy !== 0,
    mode: playbackIsActive() ? "playing" : "paused",
    ...change,
  };
  sendPlayerSnapshot("apply", snapshot);
}

function playbackIsActive(): boolean {
  return currentPlayback?.mode === "playing" || currentPlayback?.mode === "buffering";
}

function sendPlayerSnapshot(type: "apply" | "follow", snapshot: Snapshot): string | null {
  if (!activePort) return null;
  latestCommandId = crypto.randomUUID();
  if (type === "apply") errorText.textContent = "";
  sendPlayer({ type, id: latestCommandId, snapshot });
  return latestCommandId;
}

function sendPlayer(message: PageMessage): void {
  try { activePort?.postMessage(message); } catch { /* The disconnect listener clears the binding. */ }
}

function showSyncStatus(message: string, media?: MediaId): void {
  if (syncStatus.textContent !== message) syncStatus.textContent = message;
  roomMediaToOpen = media;
  openVideo.hidden = !media;
  openVideo.disabled = openingVideo;
}

async function openRoomVideo(): Promise<void> {
  if (!roomMediaToOpen || openingVideo) return;
  const url = mediaUrl(roomMediaToOpen);
  const connection = room;
  openingVideo = true;
  openVideo.disabled = true;
  try {
    const tab = boundTab === null ? await chrome.tabs.create({ url }) : await chrome.tabs.update(boundTab, { url, active: true });
    if (room !== connection || tab?.id === undefined) return;
    bind(tab.id);
    await refreshTabs();
  } finally {
    openingVideo = false;
    openVideo.disabled = false;
  }
}

async function copyInvite(): Promise<void> {
  const link = inviteInput.value;
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    if (inviteInput.value === link) inviteStatus.textContent = "邀请链接已复制";
  } catch {
    if (inviteInput.value !== link) return;
    inviteInput.focus();
    inviteInput.select();
    inviteStatus.textContent = "已选中邀请链接，请手动复制";
  }
}

async function initialize(): Promise<void> {
  element("refresh").addEventListener("click", () => { void refreshTabs().catch(showError); });
  element("bind").addEventListener("click", () => bind(Number(tabs.value)));
  element("unbind").addEventListener("click", unbind);
  togglePlayback.addEventListener("click", () => apply({ mode: playbackIsActive() ? "paused" : "playing" }));
  element("back").addEventListener("click", () => apply({}, -30));
  element("forward").addEventListener("click", () => apply({}, 30));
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
  if (typeof saved.probeOrigin === "string") serverInput.value = saved.probeOrigin;
  createMode.addEventListener("click", () => selectEntryMode("create"));
  joinMode.addEventListener("click", () => selectEntryMode("join"));
  serverInput.addEventListener("input", () => {
    serverStatus.textContent = "";
    const invite = parseRoomInvitation(serverInput.value);
    if (invite) {
      serverInput.value = invite.origin;
      codeInput.value = invite.roomCode;
      selectEntryMode("join");
    }
  });
  element("probe").addEventListener("click", () => {
    void runServerAction(serverStatus, "正在检查 HTTPS 与 WSS…", async (origin) => {
      await probeServer(origin);
      serverStatus.textContent = "HTTPS 与 WSS 握手成功。";
    });
  });
  element("create-room").addEventListener("click", () => {
    if (entryMode !== "create") return;
    void runServerAction(roomStatus, "正在创建房间…", async (origin) => {
      const request = { media: currentMedia, positionSec: currentPlayback?.positionSec };
      if (!currentPlayback?.ready || crossContextNow() - latestSampleAt > 2500 || !isCreateRoomRequest(request)) {
        throw new Error("请先绑定一个已就绪的 B 站播放器，等待播放状态更新");
      }
      const created = await createRoom(origin, request);
      startRoom(origin, created.roomCode, created.hostToken);
    });
  });
  joinForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (entryMode !== "join" || room || serverActionPending) return;
    const invite = parseRoomInvitation(codeInput.value) ?? parseRoomInvitation(serverInput.value);
    const code = invite?.roomCode ?? normalizeRoomCode(codeInput.value);
    if (!code) { roomStatus.textContent = "请输入有效的 16 位房间码或邀请链接"; return; }
    void runServerAction(roomStatus, "正在加入房间…", (origin) => startRoom(origin, code), invite?.origin);
  });
  element("copy-invite").addEventListener("click", () => { void copyInvite(); });
  leaveRoomButton.addEventListener("click", () => endRoom("已退出房间"));
  closeRoomButton.addEventListener("click", requestRoomClose);
  openVideo.addEventListener("click", () => { void openRoomVideo().catch(showError); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) room?.refreshClock(); });
  window.addEventListener("offline", () => room?.networkOffline());
  window.addEventListener("online", () => room?.networkOnline());
  renderRoomActions();
  await refreshTabs();
}

function selectEntryMode(mode: typeof entryMode): void {
  if (room || serverActionPending || entryMode === mode) return;
  entryMode = mode;
  roomStatus.textContent = "尚未加入房间";
  renderRoomActions();
}

function renderRoomActions(): void {
  const busy = serverActionPending || room !== null;
  const creating = entryMode === "create";
  const viewer = roomRole === "viewer";
  createMode.disabled = joinMode.disabled = busy;
  createMode.setAttribute("aria-pressed", String(creating));
  joinMode.setAttribute("aria-pressed", String(!creating));
  createPanel.hidden = !creating;
  joinForm.hidden = creating;
  roomEntry.hidden = roomRole !== null;
  playerPanel.hidden = eventsPanel.hidden = roomRole === null && !creating;
  element<HTMLButtonElement>("probe").disabled = busy;
  serverInput.disabled = busy;
  codeInput.disabled = busy || creating;
  element<HTMLButtonElement>("join-room").disabled = busy || creating;
  element<HTMLButtonElement>("create-room").disabled = busy || !creating || !currentMedia || !currentPlayback?.ready;
  controls.hidden = viewer;
  controls.disabled = viewer || reconnecting || roomPlayback?.recoveringHost === true || playerPanel.hidden || !currentMedia || !currentPlayback?.ready;
  const action = playbackIsActive() ? "暂停" : "播放";
  if (togglePlayback.textContent !== action) togglePlayback.textContent = action;
  const label = roomRole === "host" ? "房主控制" : "本机控制验证";
  if (controlsLabel.textContent !== label) controlsLabel.textContent = label;
  closeRoomButton.hidden = roomRole !== "host";
  closeRoomButton.disabled = closeRoomButton.hidden || reconnecting || closeRoomTimeout !== undefined;
  leaveRoomButton.hidden = !viewer && !reconnecting;
  leaveRoomButton.disabled = leaveRoomButton.hidden;
  const leaveLabel = reconnecting ? "停止重连" : "退出房间";
  if (leaveRoomButton.textContent !== leaveLabel) leaveRoomButton.textContent = leaveLabel;
  element("room-invite").hidden = roomRole !== "host";
}

async function runServerAction(
  statusElement: HTMLElement, message: string, action: (origin: string) => void | Promise<void>, address = serverInput.value,
): Promise<void> {
  if (serverActionPending || room) return;
  serverActionPending = true;
  renderRoomActions();
  statusElement.textContent = message;
  try {
    const origin = serverOrigin(address);
    // Permission request starts in the click or submit gesture.
    const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
    if (!granted) throw new Error("未获得此服务器的访问权限");
    if (origin !== serverInput.value) serverStatus.textContent = "";
    serverInput.value = origin;
    await chrome.storage.session.set({ probeOrigin: origin });
    if (!pageClosed) await action(origin);
  } catch (error) {
    statusElement.textContent = error instanceof Error ? error.message : "服务器操作失败";
  } finally {
    serverActionPending = false;
    renderRoomActions();
  }
}

function startRoom(origin: string, code: string, hostToken?: string): void {
  if (pageClosed) return;
  roomStatus.textContent = "正在等待房间认证…";
  room = connectRoom(origin, { roomCode: code, hostToken }, (frame) => handleRoomFrame(origin, code, frame),
    (message) => endRoom(message, true), (offset) => roomPlayback?.updateClock(offset), showRetry);
}

function showRetry(message: string, attempt: number): void {
  if (!reconnecting) {
    pauseRoomPlayback();
    roomPlayback = null;
    reconnecting = true;
    clearTimeout(closeRoomTimeout);
    closeRoomTimeout = undefined;
    closeRoomId = undefined;
    showSyncStatus("");
    renderRoomActions();
  }
  roomStatus.textContent = `${message}，正在重连（第 ${attempt} 次）`;
}

function showRoomSnapshot(role: Role, snapshot: RoomSnapshot): void {
  const roleName = role === "host" ? "房主" : "观众";
  const hostStatus = snapshot.hostOnline ? "房主在线" : "等待房主";
  roomStatus.textContent = `已入房 · ${roleName} · ${hostStatus} · ${snapshot.media.bvid} · P${snapshot.media.part}`;
}

function handleRoomFrame(origin: string, code: string, frame: RoomFrame): void {
  switch (frame.type) {
    case "welcome":
      roomRole = frame.role;
      const recovering = reconnecting;
      reconnecting = false;
      roomPlayback = new RoomPlayback(roomRole, {
        publish: (command) => closeRoomId === undefined ? room?.sendHost(command) ?? null : null,
        apply: (snapshot, recoveringHost) => sendPlayerSnapshot(recoveringHost ? "apply" : "follow", snapshot),
        stopFollowing: (pause) => {
          latestCommandId = "";
          sendPlayer({ type: "stop-follow", pause });
        },
        setStatus: showSyncStatus,
      }, recovering);
      roomPlayback.updateRoom(frame.snapshot);
      if (activePort) roomPlayback.updatePlayer({ type: "state", media: currentMedia, playback: currentPlayback, sampledAt: latestSampleAt });
      codeInput.value = code;
      if (roomRole === "host") inviteInput.value = roomInvitation(origin, code);
      showRoomSnapshot(roomRole, frame.snapshot);
      renderRoomActions();
      break;
    case "room.state":
      if (roomPlayback?.updateRoom(frame) && roomRole && closeRoomTimeout === undefined) showRoomSnapshot(roomRole, frame);
      break;
    case "room.closed":
      endRoom({
        host_closed: "房主已结束房间",
        host_timeout: "房主离线超时，房间已关闭",
        host_never_connected: "房主未在时限内入房，房间已关闭",
        server_shutdown: "服务器已停止，房间已关闭",
      }[frame.reason], frame.reason !== "host_closed");
      break;
    case "error":
      if (frame.cmdId === closeRoomId && closeRoomId !== undefined) {
        clearTimeout(closeRoomTimeout);
        closeRoomTimeout = undefined;
        closeRoomId = undefined;
        roomStatus.textContent = `结束房间失败（${frame.code}）`;
        renderRoomActions();
      } else {
        roomPlayback?.commandError(frame.cmdId);
        errorText.textContent = `房间指令失败（${frame.code}）`;
      }
      break;
  }
}

function requestRoomClose(): void {
  if (!room || reconnecting || closeRoomTimeout !== undefined) return;
  try {
    closeRoomId = room.closeRoom();
    roomStatus.textContent = "正在结束房间…";
    closeRoomTimeout = setTimeout(() => {
      closeRoomTimeout = undefined;
      closeRoomId = undefined;
      roomStatus.textContent = "等待关房确认超时，可重试";
      renderRoomActions();
    }, 5000);
    renderRoomActions();
  } catch (error) {
    endRoom(error instanceof Error ? error.message : "结束房间失败");
  }
}

function pauseRoomPlayback(): void {
  roomPlayback?.stop(true);
  if (roomRole === "host" && currentPlayback?.ready && currentMedia) {
    sendPlayerSnapshot("apply", {
      media: currentMedia, bindingGeneration: currentPlayback.bindingGeneration, mode: "paused",
      positionSec: currentPlayback.positionSec, rate: currentPlayback.rate, seek: false,
    });
  }
}

function endRoom(message: string, pause = false): void {
  if (pause && !reconnecting) pauseRoomPlayback();
  else roomPlayback?.stop(false);
  roomPlayback = null;
  room?.disconnect();
  room = null;
  roomRole = null;
  reconnecting = false;
  clearTimeout(closeRoomTimeout);
  closeRoomTimeout = undefined;
  closeRoomId = undefined;
  showSyncStatus("");
  errorText.textContent = "";
  roomStatus.textContent = message;
  inviteInput.value = "";
  inviteStatus.textContent = "";
  renderRoomActions();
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
  await new Promise<void>((resolve) => window.addEventListener("pagehide", () => {
    pageClosed = true;
    endRoom("房间页已关闭");
    unbind();
    resolve();
  }, { once: true }));
}).catch(showError);
