import { expect, it } from "vitest";
import { normalizeRoomCode, parseRoomInvitation, roomInvitation } from "../src/connection/invitation";

it("round-trips an invitation with a custom HTTPS port and normalizes grouped codes", () => {
  const origin = "https://watch.example.com:9443";
  const roomCode = "ABCDEFGHIJKLMNOP";
  const grouped = "abcd-efgh-ijkl-mnop";
  expect(normalizeRoomCode(grouped)).toBe(roomCode);
  const link = roomInvitation(origin, grouped);
  expect(link).toBe(`${origin}/join#room=${roomCode}`);
  expect(parseRoomInvitation(` ${link} `)).toEqual({ origin, roomCode });
});

it("accepts only HTTPS invitation links with exactly one room code", () => {
  for (const link of [
    "http://watch.example.com/join#room=ABCDEFGHIJKLMNOP",
    "https://user@watch.example.com/join#room=ABCDEFGHIJKLMNOP",
    "https://watch.example.com/v1/ws#room=ABCDEFGHIJKLMNOP",
    "https://watch.example.com/join?room=ABCDEFGHIJKLMNOP",
    "https://watch.example.com/join#room=ABCDEFGHIJKLMNOP&hostToken=secret",
    "https://watch.example.com/join#room=ABCDE",
  ]) expect(parseRoomInvitation(link)).toBeNull();
});
