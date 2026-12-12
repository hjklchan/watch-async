import { describe, expect, it } from "vitest";
import { crossContextNow, estimateClock, localFromContext, targetPosition } from "../src/sync/clock";

describe("clock conversions", () => {
  it("removes server processing time from round-trip delay", () => {
    expect(estimateClock({ t0: 100, t1: 1120, t2: 1125, t3: 145 })).toEqual({ offsetMs: 1000, rttMs: 40 });
  });
  it("preserves transit delay across different page performance origins", () => {
    const sentAt = crossContextNow({ timeOrigin: 10_000, now: () => 250 });
    const receivingLocalOrigin = 9000;
    const receivingNow = 1280;
    const anchor = localFromContext(sentAt, receivingLocalOrigin);
    expect(anchor).toBe(1250);
    expect(targetPosition(30, "playing", 1.5, anchor, receivingNow)).toBeCloseTo(30.045);
  });
  it("freezes paused playback and clamps negative clock jitter", () => {
    expect(targetPosition(30, "paused", 2, 100, 1000)).toBe(30);
    expect(targetPosition(30, "playing", 2, 100, 90)).toBe(30);
  });
  it("rejects nonsensical samples", () => {
    expect(() => estimateClock({ t0: 5, t1: 10, t2: 30, t3: 6 })).toThrow();
    expect(() => localFromContext(NaN, 100)).toThrow();
  });
});
