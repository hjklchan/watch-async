import { describe, expect, it, vi } from "vitest";
import { crossContextNow, estimateClock, localFromContext, targetPosition } from "../src/sync/clock";
import { RoomClock } from "../src/sync/room-clock";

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

it("takes five room clock samples, keeps the lowest RTT and rejects old responses after refresh", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const send = vi.fn<(ping: { id: string; t0: number }) => boolean>(() => true);
  const update = vi.fn();
  const clock = new RoomClock(send, update);
  try {
    const reply = (index: number, offset: number, delay: number): void => {
      const { id, t0 } = send.mock.calls[index]![0];
      const arrival = t0 + offset + delay / 2;
      clock.receive({ v: 1, type: "clock.pong", id, t0, t1: arrival, t2: arrival }, t0 + delay);
    };
    clock.refresh();
    vi.advanceTimersByTime(400);
    expect(send).toHaveBeenCalledTimes(5);
    reply(0, 2000, 100);
    reply(1, 3000, 40);
    reply(2, 4000, 90);
    expect(update.mock.calls).toEqual([[2000], [3000]]);
    vi.advanceTimersByTime(14600);
    expect(send).toHaveBeenCalledTimes(6);
    reply(3, 4000, 10);
    expect(update).toHaveBeenCalledTimes(2);
    reply(5, 3200, 50);
    expect(update).toHaveBeenLastCalledWith(3200);
  } finally {
    clock.stop();
    vi.useRealTimers();
  }
});
