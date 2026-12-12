import type { MediaId, PlaybackMode } from "./adapters/types";

export const PROTOCOL_VERSION = 1;
export type HostCause = "play" | "pause" | "seek" | "rate" | "buffering" | "resume" | "calibration" | "ended";
export type StateCause = HostCause | "initial" | "host_online" | "host_offline" | "media";
export type Role = "host" | "viewer";
export interface RoomSnapshot {
  rev: number; mediaEpoch: number; media: MediaId; mode: PlaybackMode;
  positionSec: number; rate: number; anchorServerMs: number; hostOnline: boolean; cause: StateCause;
}
export interface CreateRoomRequest { media: MediaId; positionSec: number }
export interface CreatedRoom { v: 1; roomCode: string; hostToken: string }
type Envelope<T> = T & { v: 1 };
export type ClientFrame = Envelope<
  | { type: "hello"; roomCode: string; hostToken?: string }
  | { type: "clock.ping"; id: string; t0: number }
  | { type: "heartbeat.ping" | "heartbeat.pong"; id: string }
  | { type: "host.set"; cmdId: string; mediaEpoch: number; mode: PlaybackMode; positionSec: number; rate: number; sampledServerMs: number; cause: HostCause }
  | { type: "host.media"; cmdId: string; mediaEpoch: number; media: MediaId; positionSec: number }
  | { type: "host.close"; cmdId: string }
>;
export type ServerFrame = Envelope<
  | { type: "welcome"; role: Role; hostSessionId?: number; snapshot: RoomSnapshot }
  | ({ type: "room.state" } & RoomSnapshot)
  | { type: "command.result"; cmdId: string; rev: number; mediaEpoch: number }
  | { type: "clock.pong"; id: string; t0: number; t1: number; t2: number }
  | { type: "heartbeat.ping" | "heartbeat.pong"; id: string }
  | { type: "room.closed"; reason: "host_closed" | "host_timeout" | "host_never_connected" | "server_shutdown"; cmdId?: string }
  | { type: "error"; code: string; message: string; retryable: boolean; cmdId?: string }
>;
const modes: unknown[] = ["playing", "paused", "buffering", "ended"];
const hostCauses: unknown[] = ["play", "pause", "seek", "rate", "buffering", "resume", "calibration", "ended"];
function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }
function uint(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function id(value: unknown): value is string { return typeof value === "string" && /^[\x21-\x7e]{1,64}$/.test(value); }
function position(value: unknown): boolean { return finite(value) && value >= 0 && value <= 604800; }
function media(value: unknown): value is MediaId {
  return record(value) && value.site === "bilibili" && typeof value.bvid === "string" && /^BV[0-9A-Za-z]{10}$/.test(value.bvid)
    && uint(value.part) && value.part >= 1 && value.part <= 10000;
}
function snapshot(value: unknown): value is RoomSnapshot {
  return record(value) && uint(value.rev) && uint(value.mediaEpoch) && value.mediaEpoch >= 1 && media(value.media)
    && modes.includes(value.mode) && position(value.positionSec) && [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].includes(value.rate as number)
    && uint(value.anchorServerMs) && typeof value.hostOnline === "boolean"
    && [...hostCauses, "initial", "host_online", "host_offline", "media"].includes(value.cause);
}
export function isCreatedRoom(value: unknown): value is CreatedRoom {
  return record(value) && value.v === 1 && typeof value.roomCode === "string" && /^[A-Z2-7]{16}$/.test(value.roomCode)
    && typeof value.hostToken === "string" && /^[A-Za-z0-9_-]{43}$/.test(value.hostToken);
}
export function isCreateRoomRequest(value: unknown): value is CreateRoomRequest {
  return record(value) && Object.keys(value).every(k => ["media", "positionSec"].includes(k)) && media(value.media) && position(value.positionSec);
}
export function isClientFrame(value: unknown): value is ClientFrame {
  if (!record(value) || value.v !== 1) return false;
  const fields: Record<string, string[]> = {
    hello: ["roomCode", "hostToken"], "clock.ping": ["id", "t0"], "heartbeat.ping": ["id"], "heartbeat.pong": ["id"],
    "host.set": ["cmdId", "mediaEpoch", "mode", "positionSec", "rate", "sampledServerMs", "cause"],
    "host.media": ["cmdId", "mediaEpoch", "media", "positionSec"], "host.close": ["cmdId"],
  };
  const allowed = fields[String(value.type)];
  if (!allowed || Object.keys(value).some(k => !["v", "type", ...allowed].includes(k))) return false;
  switch (value.type) {
    case "hello": return typeof value.roomCode === "string" && (value.hostToken === undefined || typeof value.hostToken === "string");
    case "clock.ping": return id(value.id) && finite(value.t0) && value.t0 >= 0;
    case "heartbeat.ping": case "heartbeat.pong": return id(value.id);
    case "host.close": return id(value.cmdId);
    case "host.media": return id(value.cmdId) && uint(value.mediaEpoch) && media(value.media) && position(value.positionSec);
    case "host.set": return id(value.cmdId) && uint(value.mediaEpoch) && modes.includes(value.mode) && position(value.positionSec)
      && finite(value.rate) && finite(value.sampledServerMs) && hostCauses.includes(value.cause);
    default: return false;
  }
}
export function isServerFrame(value: unknown): value is ServerFrame {
  if (!record(value) || value.v !== 1) return false;
  const optionalCommand = value.cmdId === undefined || id(value.cmdId);
  switch (value.type) {
    case "welcome": return snapshot(value.snapshot) && ((value.role === "host" && uint(value.hostSessionId) && value.hostSessionId > 0)
      || (value.role === "viewer" && value.hostSessionId === undefined));
    case "room.state": return snapshot(value);
    case "command.result": return id(value.cmdId) && uint(value.rev) && uint(value.mediaEpoch) && value.mediaEpoch >= 1;
    case "clock.pong": return id(value.id) && finite(value.t0) && value.t0 >= 0 && uint(value.t1) && uint(value.t2) && value.t2 >= value.t1;
    case "heartbeat.ping": case "heartbeat.pong": return id(value.id);
    case "room.closed": return ["host_closed", "host_timeout", "host_never_connected", "server_shutdown"].includes(String(value.reason)) && optionalCommand;
    case "error": return typeof value.code === "string" && /^[a-z_]{1,64}$/.test(value.code) && typeof value.message === "string" && value.message.length <= 1024
      && typeof value.retryable === "boolean" && optionalCommand;
    default: return false;
  }
}
export function decodeServerFrame(text: string): ServerFrame {
  const value: unknown = JSON.parse(text);
  if (!isServerFrame(value)) throw new Error("服务器返回了不支持的协议消息");
  return value;
}
