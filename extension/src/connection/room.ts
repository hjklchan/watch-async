import { decodeServerFrame, isCreatedRoom, isServerFrame, PROTOCOL_VERSION, type ClientFrame, type CreatedRoom, type CreateRoomRequest, type ServerFrame } from "../protocol";
import { RoomClock } from "../sync/room-clock";
import { serverOrigin, websocketUrl } from "./server";

export type RoomFrame = Extract<ServerFrame, { type: "welcome" | "room.state" | "error" | "room.closed" }>;
export type HostCommand = Omit<Extract<ClientFrame, { type: "host.set" }>, "v" | "cmdId">
  | Omit<Extract<ClientFrame, { type: "host.media" }>, "v" | "cmdId">;
type RoomIdentity = { roomCode: string; hostToken?: string };

const errorMessages: Readonly<Record<string, string>> = {
  room_not_found: "房间不存在或已失效，请确认服务器地址和房间码",
  invalid_host_token: "房主认证失败",
  room_full: "房间人数已满",
  session_replaced: "房主会话已被另一连接接管",
  version_mismatch: "服务器与扩展的协议版本不兼容",
  origin_rejected: "服务器未允许此扩展的 Origin",
  connection_timeout: "连接心跳超时",
};

function roomError(code: string): string {
  return Object.hasOwn(errorMessages, code) ? errorMessages[code]! : `房间请求失败（${code}）`;
}

export async function createRoom(origin: string, request: CreateRoomRequest): Promise<CreatedRoom> {
  const response = await fetch(new URL("/v1/rooms", serverOrigin(origin)), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request),
    signal: AbortSignal.timeout(5000), credentials: "omit", cache: "no-store", redirect: "error",
  });
  if (response.status === 404 || response.status === 405) {
    throw new Error("服务器未提供建房接口，请使用 Rust 房间服务的 HTTPS 地址");
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(isServerFrame(body) && body.type === "error" ? roomError(body.code) : `建房失败（HTTP ${response.status}）`);
  }
  if (response.status !== 201 || !isCreatedRoom(body)) throw new Error("服务器返回了无效的建房响应");
  return body;
}

function parseFrame(data: unknown): ServerFrame | null {
  if (typeof data !== "string") return null;
  try { return decodeServerFrame(data); } catch { return null; }
}

export interface RoomConnection {
  disconnect(): void;
  closeRoom(): string;
  sendHost(command: HostCommand): string | null;
  refreshClock(): void;
  networkOffline(): void;
  networkOnline(): void;
}

const AUTH_TIMEOUT_MS = 5000;
const SERVER_TIMEOUT_MS = 45_000;
const RETRY_DELAY_MS = [1000, 2000, 4000, 8000, 15_000] as const;

export function connectRoom(
  origin: string, { roomCode, hostToken }: RoomIdentity,
  onFrame: (frame: RoomFrame) => void, onFailure: (message: string) => void, onClock: (offsetMs: number) => void = () => {},
  onRetry: (message: string, attempt: number) => void = () => {},
): RoomConnection {
  const url = websocketUrl(origin);
  const expectedRole = hostToken === undefined ? "viewer" : "host";
  let socket: WebSocket | null = null;
  let authenticated = false;
  let previouslyAuthenticated = false;
  let stopped = false;
  let attempt = 0;
  let lastSeen = 0;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const clock = new RoomClock(send, onClock);

  function closeSocket(): void {
    clearTimeout(deadline);
    authenticated = false;
    clock.stop();
    const old = socket;
    socket = null;
    if (!old) return;
    old.onopen = old.onmessage = old.onerror = old.onclose = null;
    if (old.readyState < WebSocket.CLOSING) old.close();
  }

  function disconnect(): void {
    stopped = true;
    hostToken = undefined;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    closeSocket();
  }

  function fail(message: string, retryable = false): void {
    if (stopped) return;
    closeSocket();
    if (!retryable || !previouslyAuthenticated) {
      disconnect();
      onFailure(message);
      return;
    }
    const interval = RETRY_DELAY_MS[Math.min(attempt, RETRY_DELAY_MS.length - 1)]!;
    const delay = Math.round(interval * (0.8 + 0.2 * Math.random()));
    attempt++;
    retryTimer = setTimeout(openSocket, delay);
    onRetry(message, attempt);
  }

  function checkServer(): void {
    if (!authenticated) return;
    clearTimeout(deadline);
    const remaining = SERVER_TIMEOUT_MS - Math.max(0, Date.now() - lastSeen);
    if (remaining <= 0) fail("连接心跳超时", true);
    else deadline = setTimeout(checkServer, remaining);
  }

  function send(frame: ClientFrame): boolean {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(frame));
    return true;
  }

  function openSocket(): void {
    retryTimer = undefined;
    if (stopped) return;
    const current = new WebSocket(url);
    socket = current;
    deadline = setTimeout(() => { if (socket === current) fail("等待房间认证超时", true); }, AUTH_TIMEOUT_MS);
    current.onopen = () => {
      if (socket !== current) return;
      const sent = send({ v: PROTOCOL_VERSION, type: "hello", roomCode, ...(hostToken === undefined ? {} : { hostToken }) });
      if (!sent) fail("发送房间认证请求失败", true);
    };
    current.onerror = () => {
      if (socket === current) fail("WSS 连接失败，请检查网络、证书、Origin 和代理配置", true);
    };
    current.onclose = () => {
      if (socket === current) fail(authenticated ? "房间连接已断开" : "连接在房间认证完成前关闭", true);
    };
    current.onmessage = ({ data }) => { if (socket === current) receive(data); };
  }

  function receive(data: unknown): void {
    const receivedAt = performance.now();
    const frame = parseFrame(data);
    if (!frame) { fail("服务器返回了不支持的协议消息"); return; }
    lastSeen = Date.now();
    if (frame.type === "error" && (!authenticated || frame.cmdId === undefined)) {
      fail(roomError(frame.code), frame.retryable);
      return;
    }
    if (!authenticated) {
      if (frame.type !== "welcome" || frame.role !== expectedRole) {
        fail("服务器返回了无效的房间认证结果");
        return;
      }
      authenticated = true;
      previouslyAuthenticated = true;
      attempt = 0;
      checkServer();
      onFrame(frame);
      if (authenticated) clock.refresh();
      return;
    }
    switch (frame.type) {
      case "clock.pong":
        clock.receive(frame, receivedAt);
        break;
      case "heartbeat.ping":
        if (!send({ v: PROTOCOL_VERSION, type: "heartbeat.pong", id: frame.id })) fail("房间连接已断开", true);
        break;
      case "room.closed":
        disconnect();
        onFrame(frame);
        break;
      case "room.state":
      case "error":
        onFrame(frame);
        break;
      case "welcome":
        fail("服务器返回了重复的房间认证结果");
        break;
    }
  }
  openSocket();
  return {
    disconnect,
    closeRoom() {
      if (!authenticated || expectedRole !== "host") throw new Error("只有已认证的房主可以结束房间");
      const cmdId = crypto.randomUUID();
      if (!send({ v: PROTOCOL_VERSION, type: "host.close", cmdId })) throw new Error("房间连接已断开");
      return cmdId;
    },
    sendHost(command) {
      if (!authenticated || expectedRole !== "host") return null;
      const cmdId = crypto.randomUUID();
      return send({ ...command, v: PROTOCOL_VERSION, cmdId }) ? cmdId : null;
    },
    refreshClock() {
      checkServer();
      if (authenticated) clock.refresh();
    },
    networkOffline() { if (socket && previouslyAuthenticated) fail("网络已断开", true); },
    networkOnline() {
      if (retryTimer === undefined) return;
      clearTimeout(retryTimer);
      openSocket();
    },
  };
}
