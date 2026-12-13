import { serverOrigin } from "./server";

export function normalizeRoomCode(input: string): string | null {
  const code = input.trim().replaceAll("-", "").toUpperCase();
  return /^[A-Z2-7]{16}$/.test(code) ? code : null;
}

export function roomInvitation(origin: string, roomCode: string): string {
  const code = normalizeRoomCode(roomCode);
  if (!code) throw new Error("无法为此房间码生成邀请链接");
  return new URL(`/join#room=${code}`, serverOrigin(origin)).href;
}

export function parseRoomInvitation(input: string): { origin: string; roomCode: string } | null {
  let url: URL;
  try { url = new URL(input.trim()); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/join"
    || url.search || !url.hash.startsWith("#room=")) return null;
  const roomCode = normalizeRoomCode(url.hash.slice("#room=".length));
  return roomCode ? { origin: url.origin, roomCode } : null;
}
