import { afterEach, expect, it, vi } from "vitest";
import roomHtml from "../room.html?raw";
import type { connectRoom, HostCommand } from "../src/connection/room";
import type { PageMessage, PlayerMessage } from "../src/messages";
import type { RoomSnapshot } from "../src/protocol";
import { crossContextNow } from "../src/sync/clock";

const connection = vi.hoisted(() => ({
  connect: vi.fn<typeof connectRoom>(),
  publish: vi.fn<(command: HostCommand) => string | null>(() => "command"),
}));
vi.mock("../src/connection/room", () => ({
  connectRoom: connection.connect,
  createRoom: async () => ({ roomCode: "ABCDEFGHIJKLMNOP", hostToken: "A".repeat(43) }),
}));

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("enables a bound host's room controls and publishes their actions while viewers follow", async () => {
  const media = { site: "bilibili", bvid: "BV1xx411c7mD", part: 1 } as const;
  const room: RoomSnapshot = {
    media, mode: "paused", positionSec: 10, rate: 1, anchorServerMs: 1000, hostOnline: true, cause: "host_online", rev: 1, mediaEpoch: 1,
  };
  const playback = { mode: "paused", positionSec: 10, rate: 1, durationSec: 300, ready: true, bindingGeneration: 1 } as const;
  let fromPlayer: (message: PlayerMessage) => void = () => {};
  const postMessage = vi.fn<(message: PageMessage) => void>();
  const port = {
    postMessage, disconnect: vi.fn(),
    onMessage: { addListener: (callback: typeof fromPlayer) => { fromPlayer = callback; } },
    onDisconnect: { addListener: vi.fn() },
  };
  connection.connect.mockReturnValue({
    disconnect: vi.fn(), closeRoom: vi.fn(() => "close"), sendHost: connection.publish, refreshClock: vi.fn(),
    networkOffline: vi.fn(), networkOnline: vi.fn(),
  });
  const page = new DOMParser().parseFromString(roomHtml, "text/html");
  document.body.append(page.querySelector("main")!);
  const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
  vi.stubGlobal("navigator", {
    locks: { request: (_name: string, _options: unknown, accept: (lock: object) => Promise<void>) => accept({}) },
    clipboard: { writeText },
  });
  const requestPermission = vi.fn(async () => true);
  vi.stubGlobal("chrome", {
    permissions: { request: requestPermission },
    storage: { session: { get: async () => ({ probeOrigin: "https://watch.example.com" }), set: async () => {} } },
    tabs: {
      connect: () => port, query: async () => [{ id: 7, url: `https://www.bilibili.com/video/${media.bvid}/` }],
      onRemoved: { addListener: vi.fn() }, onUpdated: { addListener: vi.fn() },
    },
  });
  await import("../src/room-page/main");
  const button = (id: string) => document.querySelector<HTMLButtonElement>(`#${id}`)!;
  const click = (id: string) => button(id).click();
  const controls = document.querySelector<HTMLFieldSetElement>("#controls")!;
  const joinForm = document.querySelector<HTMLFormElement>("#join-form")!;
  const createPanel = document.querySelector<HTMLElement>("#create-panel")!;
  const roomEntry = document.querySelector<HTMLElement>("#room-entry")!;
  const playerPanel = document.querySelector<HTMLElement>("#player-panel")!;
  const toggle = button("toggle-playback");
  await vi.waitFor(() => expect(document.querySelector("#tabs option")).not.toBeNull());
  expect(joinForm.hidden).toBe(true);
  click("join-mode");
  expect(joinForm.hidden).toBe(false);
  expect(createPanel.hidden).toBe(true);
  expect(playerPanel.hidden).toBe(true);
  click("create-mode");
  expect(joinForm.hidden).toBe(true);
  expect(createPanel.hidden).toBe(false);
  click("bind");
  expect(controls.disabled).toBe(true);
  fromPlayer({ type: "state", media, playback, sampledAt: crossContextNow() });

  click("create-room");
  await vi.waitFor(() => expect(connection.connect).toHaveBeenCalledTimes(1));
  const [, , onHostFrame, , onClock, onRetry] = connection.connect.mock.lastCall!;
  onHostFrame({ v: 1, type: "welcome", role: "host", hostSessionId: 1, snapshot: room });
  onClock?.(1000);
  expect(controls.disabled).toBe(false);
  expect(roomEntry.hidden).toBe(true);
  const invite = "https://watch.example.com/join#room=ABCDEFGHIJKLMNOP";
  expect(document.querySelector<HTMLInputElement>("#invite-link")!.value).toBe(invite);
  click("copy-invite");
  expect(writeText).toHaveBeenCalledWith(invite);
  expect(toggle.textContent).toBe("播放");
  toggle.click();
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: "apply", snapshot: expect.objectContaining({ mode: "playing", seek: false }) }));
  fromPlayer({ type: "state", media, playback: { ...playback, mode: "playing" }, sampledAt: crossContextNow() });
  expect(connection.publish).toHaveBeenLastCalledWith(expect.objectContaining({ cause: "play", mode: "playing" }));
  expect(toggle.textContent).toBe("暂停");
  fromPlayer({ type: "state", media, playback: { ...playback, mode: "buffering" }, sampledAt: crossContextNow() });
  expect(toggle.textContent).toBe("暂停");
  toggle.click();
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: "apply", snapshot: expect.objectContaining({ mode: "paused", seek: false }) }));
  fromPlayer({ type: "state", media, playback, sampledAt: crossContextNow() });
  expect(toggle.textContent).toBe("播放");
  expect(connection.publish).toHaveBeenLastCalledWith(expect.objectContaining({ cause: "pause", mode: "paused" }));
  click("forward");
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: "apply", snapshot: expect.objectContaining({ positionSec: 40, seek: true }) }));
  fromPlayer({
    type: "event", sampledAt: crossContextNow(),
    event: { type: "seeked", media, playback: { ...playback, positionSec: 40 }, suppressed: true, requestedSeek: true },
  });
  expect(connection.publish).toHaveBeenLastCalledWith(expect.objectContaining({ cause: "seek", positionSec: 40 }));
  fromPlayer({ type: "state", media, playback: { ...playback, positionSec: 40 }, sampledAt: crossContextNow() });
  click("back");
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: "apply", snapshot: expect.objectContaining({ positionSec: 10, seek: true }) }));
  document.querySelector<HTMLSelectElement>("#speed")!.value = "1.5";
  click("set-rate");
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: "apply", snapshot: expect.objectContaining({ rate: 1.5, seek: false }) }));
  fromPlayer({ type: "state", media, playback: { ...playback, positionSec: 40, rate: 1.5 }, sampledAt: crossContextNow() });
  expect(connection.publish).toHaveBeenLastCalledWith(expect.objectContaining({ cause: "rate", rate: 1.5 }));

  onRetry?.("网络已断开", 1);
  expect(controls.disabled).toBe(true);
  expect(button("leave-room").textContent).toBe("停止重连");
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: "apply", snapshot: expect.objectContaining({ mode: "paused", seek: false }),
  }));
  const commandsBeforeRecovery = connection.publish.mock.calls.length;
  const frozen = { ...room, rev: 5, positionSec: 55, rate: 1.5 };
  onHostFrame({ v: 1, type: "welcome", role: "host", hostSessionId: 2, snapshot: frozen });
  onClock?.(1000);
  const restore = postMessage.mock.lastCall![0];
  expect(restore).toMatchObject({ type: "apply", snapshot: { mode: "paused", positionSec: 55, rate: 1.5 } });
  expect(controls.disabled).toBe(true);
  expect(connection.publish).toHaveBeenCalledTimes(commandsBeforeRecovery);
  if (restore.type !== "apply") throw new Error("Expected a recovery playback command");
  fromPlayer({ type: "result", id: restore.id });
  const restored = { ...playback, positionSec: 55, rate: 1.5 };
  fromPlayer({ type: "state", media, playback: { ...restored, seeking: true }, sampledAt: crossContextNow() });
  expect(controls.disabled).toBe(true);
  fromPlayer({ type: "state", media, playback: restored, sampledAt: crossContextNow() });
  expect(controls.disabled).toBe(false);
  expect(toggle.textContent).toBe("播放");
  expect(connection.publish).toHaveBeenCalledTimes(commandsBeforeRecovery);

  onHostFrame({ v: 1, type: "room.closed", reason: "host_closed" });
  expect(document.querySelector<HTMLInputElement>("#invite-link")!.value).toBe("");
  expect(roomEntry.hidden).toBe(false);
  click("join-mode");
  document.querySelector<HTMLInputElement>("#server")!.value = "https://another.example.com";
  document.querySelector<HTMLInputElement>("#room-code")!.value = invite;
  joinForm.dispatchEvent(new Event("submit"));
  await vi.waitFor(() => expect(connection.connect).toHaveBeenCalledTimes(2));
  expect(requestPermission).toHaveBeenLastCalledWith({ origins: ["https://watch.example.com/*"] });
  expect(connection.connect.mock.lastCall?.slice(0, 2)).toEqual(["https://watch.example.com", { roomCode: "ABCDEFGHIJKLMNOP", hostToken: undefined }]);
  const [, , onViewerFrame, , onViewerClock, onViewerRetry] = connection.connect.mock.lastCall!;
  onViewerFrame({ v: 1, type: "welcome", role: "viewer", snapshot: room });
  onViewerClock?.(1000);
  expect(playerPanel.hidden).toBe(false);
  expect(controls.hidden).toBe(true);
  expect(controls.disabled).toBe(true);
  postMessage.mockClear();
  toggle.click();
  expect(postMessage).not.toHaveBeenCalled();
  onViewerRetry?.("网络已断开", 1);
  expect(postMessage).toHaveBeenLastCalledWith({ type: "stop-follow", pause: true });
  onViewerFrame({ v: 1, type: "welcome", role: "viewer", snapshot: { ...room, rev: 7, positionSec: 80 } });
  onViewerClock?.(1000);
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: "follow", snapshot: expect.objectContaining({ positionSec: 80, seek: true }),
  }));
  click("leave-room");
  expect(roomEntry.hidden).toBe(false);
  expect(joinForm.hidden).toBe(false);
});
