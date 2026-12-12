import { describe, expect, it } from "vitest";
import corpus from "../../protocol/examples/contract.json";
import { decodeServerFrame, isClientFrame, isCreateRoomRequest, isCreatedRoom } from "../src/protocol";

describe("shared Rust/TypeScript protocol corpus", () => {
  it.each(corpus.create)("validates room creation", value => expect(isCreateRoomRequest(value)).toBe(true));
  it.each(corpus.client)("accepts client frame $type", value => expect(isClientFrame(value)).toBe(true));
  it.each(corpus.server)("decodes server frame $type", value => expect(decodeServerFrame(JSON.stringify(value))).toEqual(value));
  it.each(corpus.invalidClient)("rejects malformed client frame $type", value => expect(isClientFrame(value)).toBe(false));
  it("rejects invalid snapshots, unknown versions and malformed created credentials", () => {
    const state = corpus.server.find(s => s.type === "room.state")!;
    for (const change of [{ v: 2 }, { positionSec: -1 }, { rate: 99 }, { mediaEpoch: 0 }, { hostOnline: "yes" }]) {
      expect(() => decodeServerFrame(JSON.stringify({ ...state, ...change }))).toThrow();
    }
    expect(isCreatedRoom({ v: 1, roomCode: "ABCDEFGHIJKLMNOP", hostToken: "A".repeat(43) })).toBe(true);
    expect(isCreatedRoom({ v: 1, roomCode: "bad", hostToken: "bad" })).toBe(false);
  });
});
