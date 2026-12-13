import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import corpus from "../../protocol/examples/contract.json";
import { connectRoom, createRoom } from "../src/connection/room";
import type { CreateRoomRequest } from "../src/protocol";

const origin = "https://watch.example.com";
const roomCode = "ABCDEFGHIJKLMNOP";
const hostToken = "A".repeat(43);
const hostWelcome = corpus.server.find(frame => frame.type === "welcome" && frame.role === "host");
const viewerWelcome = corpus.server.find(frame => frame.type === "welcome" && frame.role === "viewer");

class TestSocket {
  static OPEN = 1;
  static CLOSING = 2;
  static latest: TestSocket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send = vi.fn<(data: string) => void>();

  constructor(readonly url: string) { TestSocket.latest = this; }

  open(): void {
    this.readyState = TestSocket.OPEN;
    this.onopen?.();
  }

  receive(frame: unknown): void { this.onmessage?.({ data: JSON.stringify(frame) }); }
  close(): void { this.readyState = TestSocket.CLOSING; }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", TestSocket);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("room reconnect", () => {
  it("backs off, reauthenticates with the same host identity and discards disconnected writes", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const onFrame = vi.fn();
    const onFailure = vi.fn();
    const onRetry = vi.fn();
    const connection = connectRoom(origin, { roomCode, hostToken }, onFrame, onFailure, vi.fn(), onRetry);
    const first = TestSocket.latest;
    first.open();
    first.receive(hostWelcome);
    first.onclose?.();
    expect(onRetry).toHaveBeenLastCalledWith("房间连接已断开", 1);
    expect(connection.sendHost({ type: "host.media", mediaEpoch: 1, media: { site: "bilibili", bvid: "BV1xx411c7mD", part: 1 }, positionSec: 20 })).toBeNull();
    vi.advanceTimersByTime(799);
    expect(TestSocket.latest).toBe(first);
    vi.advanceTimersByTime(1);
    const second = TestSocket.latest;
    expect(second).not.toBe(first);
    second.onerror?.();
    expect(onRetry).toHaveBeenLastCalledWith(expect.any(String), 2);
    vi.advanceTimersByTime(1599);
    expect(TestSocket.latest).toBe(second);
    vi.advanceTimersByTime(1);
    const third = TestSocket.latest;
    expect(third).not.toBe(second);
    third.open();
    expect(third.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ v: 1, type: "hello", roomCode, hostToken }));
    third.receive(hostWelcome);
    expect(onFrame).toHaveBeenCalledTimes(2);
    expect(third.send.mock.calls.map(([message]) => JSON.parse(message).type)).toEqual(["hello", "clock.ping"]);
    expect(onFailure).not.toHaveBeenCalled();
    connection.disconnect();
  });

  it("times out silent connections, retries immediately when online and stops on a permanent room error", () => {
    const onFailure = vi.fn();
    const onRetry = vi.fn();
    const connection = connectRoom(origin, { roomCode }, vi.fn(), onFailure, vi.fn(), onRetry);
    const first = TestSocket.latest;
    first.open();
    first.receive(viewerWelcome);
    vi.advanceTimersByTime(30_000);
    first.receive({ v: 1, type: "heartbeat.ping", id: "s:1" });
    vi.advanceTimersByTime(44_999);
    expect(first.readyState).toBe(TestSocket.OPEN);
    vi.advanceTimersByTime(1);
    expect(onRetry).toHaveBeenLastCalledWith("连接心跳超时", 1);
    connection.networkOnline();
    const second = TestSocket.latest;
    expect(second).not.toBe(first);
    second.open();
    second.receive({ v: 1, type: "error", code: "session_replaced", message: "replaced", retryable: false });
    expect(onFailure).toHaveBeenCalledWith("房主会话已被另一连接接管");
    vi.advanceTimersByTime(60_000);
    expect(TestSocket.latest).toBe(second);
  });

  it("cancels retries on explicit leave", () => {
    const onRetry = vi.fn();
    const connection = connectRoom(origin, { roomCode }, vi.fn(), vi.fn(), vi.fn(), onRetry);
    const first = TestSocket.latest;
    first.open();
    first.receive(viewerWelcome);
    connection.networkOffline();
    expect(onRetry).toHaveBeenCalledWith("网络已断开", 1);
    connection.disconnect();
    connection.networkOnline();
    vi.advanceTimersByTime(60_000);
    expect(TestSocket.latest).toBe(first);
  });
});

describe("room authentication", () => {
  it("creates a room with the bound media and validates the returned credentials", async () => {
    const request: CreateRoomRequest = { media: { site: "bilibili", bvid: "BV1xx411c7mD", part: 1 }, positionSec: 0 };
    const created = { v: 1, roomCode, hostToken };
    const fetchRoom = vi.fn()
      .mockResolvedValueOnce(Response.json(created, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ ...created, hostToken: "bad" }, { status: 201 }));
    vi.stubGlobal("fetch", fetchRoom);
    await expect(createRoom(origin, request)).resolves.toEqual(created);
    expect(fetchRoom).toHaveBeenCalledWith(new URL(`${origin}/v1/rooms`), expect.objectContaining({
      method: "POST", body: JSON.stringify(request), credentials: "omit", redirect: "error",
    }));
    await expect(createRoom(origin, request)).rejects.toThrow("服务器返回了无效的建房响应");
  });

  it("authenticates a host, replies to heartbeats and waits for room.closed", () => {
    const onFrame = vi.fn();
    const onFailure = vi.fn();
    const connection = connectRoom(origin, { roomCode, hostToken }, onFrame, onFailure);
    const socket = TestSocket.latest;
    socket.open();
    expect(socket.url).toBe("wss://watch.example.com/v1/ws");
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ v: 1, type: "hello", roomCode, hostToken }));
    expect(onFrame).not.toHaveBeenCalled();
    expect(() => connection.closeRoom()).toThrow();
    socket.receive(hostWelcome);
    expect(onFrame).toHaveBeenLastCalledWith(hostWelcome);
    vi.advanceTimersByTime(5000);
    socket.receive({ v: 1, type: "heartbeat.ping", id: "s:1" });
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ v: 1, type: "heartbeat.pong", id: "s:1" }));
    connection.closeRoom();
    const sent: unknown = JSON.parse(socket.send.mock.lastCall![0]);
    expect(sent).toMatchObject({ v: 1, type: "host.close", cmdId: expect.any(String) });
    expect(socket.readyState).toBe(TestSocket.OPEN);
    socket.receive({ v: 1, type: "room.closed", reason: "host_closed" });
    expect(onFrame).toHaveBeenLastCalledWith({ v: 1, type: "room.closed", reason: "host_closed" });
    expect(socket.readyState).toBe(TestSocket.CLOSING);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("routes clock replies and sends host playback only after authentication", () => {
    const onClock = vi.fn();
    const connection = connectRoom(origin, { roomCode, hostToken }, vi.fn(), vi.fn(), onClock);
    const socket = TestSocket.latest;
    const playback = {
      type: "host.set", mediaEpoch: 1, mode: "playing", positionSec: 12,
      rate: 1, sampledServerMs: 1000, cause: "play",
    } as const;
    socket.open();
    expect(connection.sendHost(playback)).toBeNull();
    socket.receive(hostWelcome);
    const ping = JSON.parse(socket.send.mock.lastCall![0]) as { id: string; t0: number };
    expect(ping).toMatchObject({ type: "clock.ping" });
    socket.receive({ v: 1, type: "clock.pong", id: ping.id, t0: ping.t0, t1: 1000, t2: 1000 });
    expect(onClock).toHaveBeenCalledWith(expect.any(Number));
    const cmdId = connection.sendHost(playback);
    expect(cmdId).toEqual(expect.any(String));
    expect(JSON.parse(socket.send.mock.lastCall![0])).toEqual({ v: 1, cmdId, ...playback });
    connection.disconnect();
  });

  it("joins as a viewer with the room code alone and can disconnect explicitly", () => {
    const onFrame = vi.fn();
    const onFailure = vi.fn();
    const connection = connectRoom(origin, { roomCode }, onFrame, onFailure);
    const socket = TestSocket.latest;
    socket.open();
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ v: 1, type: "hello", roomCode }));
    socket.receive(viewerWelcome);
    expect(onFrame).toHaveBeenLastCalledWith(viewerWelcome);
    expect(() => connection.closeRoom()).toThrow();
    connection.disconnect();
    expect(socket.readyState).toBe(TestSocket.CLOSING);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("reports rejected and missing welcome frames as authentication failures", () => {
    const onFrame = vi.fn();
    const onFailure = vi.fn();
    connectRoom(origin, { roomCode }, onFrame, onFailure);
    TestSocket.latest.open();
    TestSocket.latest.receive({ v: 1, type: "error", code: "room_not_found", message: "Room no longer exists", retryable: false });
    expect(onFailure).toHaveBeenLastCalledWith("房间不存在或已失效，请确认服务器地址和房间码");
    connectRoom(origin, { roomCode }, onFrame, onFailure);
    TestSocket.latest.open();
    vi.advanceTimersByTime(5000);
    expect(onFailure).toHaveBeenLastCalledWith("等待房间认证超时");
    expect(onFrame).not.toHaveBeenCalled();
  });
});
