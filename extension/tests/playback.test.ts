import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaId, Playback } from "../src/adapters/types";
import type { HostCommand } from "../src/connection/room";
import type { Role, RoomSnapshot } from "../src/protocol";
import { crossContextNow } from "../src/sync/clock";
import { RoomPlayback, viewerTarget } from "../src/sync/playback";

const media: MediaId = { site: "bilibili", bvid: "BV1xx411c7mD", part: 1 };
const p2 = { ...media, part: 2 };
const paused: Playback = { mode: "paused", positionSec: 10, durationSec: 120, rate: 1, ready: true, bindingGeneration: 1 };
const initial: RoomSnapshot = {
  media, mode: "paused", positionSec: 10, rate: 1, anchorServerMs: 1000, hostOnline: true, cause: "host_online", rev: 1, mediaEpoch: 1,
};

function makeController(role: Role) {
  const actions = {
    publish: vi.fn<(command: HostCommand) => string | null>(() => "cmd"),
    apply: vi.fn(), stopFollowing: vi.fn(), setStatus: vi.fn(),
  };
  const controller = new RoomPlayback(role, actions);
  controller.updateRoom(initial);
  const sample = (playback: Playback, id = media, delay = 0): void => {
    controller.updatePlayer({ type: "state", media: id, playback, sampledAt: crossContextNow() - delay });
  };
  const event = (type: string, playback: Playback, suppressed = false): void => {
    controller.playerEvent({ type: "event", event: { type, media, playback, suppressed }, sampledAt: crossContextNow() });
  };
  return { controller, actions, sample, event };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => vi.useRealTimers());

describe("room playback", () => {
  it("sends native play, pause and final seek with the original player clock, excluding programmatic events", () => {
    const { controller, actions, sample, event } = makeController("host");
    sample(paused);
    expect(actions.publish).not.toHaveBeenCalled();
    controller.updateClock(1000);
    expect(actions.publish).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "paused", positionSec: 10, mediaEpoch: 1 }));
    vi.advanceTimersByTime(500);
    event("playing", { ...paused, mode: "playing" });
    expect(actions.publish).toHaveBeenLastCalledWith(expect.objectContaining({ cause: "play", sampledServerMs: 1500 }));
    event("seeked", { ...paused, mode: "playing", positionSec: 70 }, true);
    sample({ ...paused, mode: "playing", seeking: true, positionSec: 45 });
    expect(actions.publish).toHaveBeenCalledTimes(2);
    event("seeked", { ...paused, mode: "playing", positionSec: 70 });
    expect(actions.publish).toHaveBeenLastCalledWith(expect.objectContaining({ cause: "seek", positionSec: 70 }));
    event("pause", { ...paused, positionSec: 70 });
    expect(actions.publish).toHaveBeenLastCalledWith(expect.objectContaining({ cause: "pause", positionSec: 70 }));
    vi.advanceTimersByTime(2000);
    sample({ ...paused, positionSec: 70 }, media, 100);
    expect(actions.publish).toHaveBeenLastCalledWith(expect.objectContaining({ cause: "calibration", sampledServerMs: 3400 }));
  });

  it("debounces brief host buffering, then freezes and anchors a later resume", () => {
    const { controller, actions, sample, event } = makeController("host");
    controller.updateClock(1000);
    const playing: Playback = { ...paused, mode: "playing" };
    sample(playing);
    event("waiting", { ...playing, mode: "buffering" });
    vi.advanceTimersByTime(200);
    event("playing", playing);
    expect(actions.publish).toHaveBeenCalledTimes(1);
    event("waiting", { ...playing, mode: "buffering" });
    vi.advanceTimersByTime(500);
    sample({ ...playing, mode: "buffering" });
    expect(actions.publish).toHaveBeenLastCalledWith(expect.objectContaining({ cause: "buffering", mode: "buffering" }));
    event("playing", playing);
    expect(actions.publish).toHaveBeenLastCalledWith(expect.objectContaining({ cause: "resume", mode: "playing" }));
  });

  it("waits for a committed media epoch before publishing playback for the next part", () => {
    const { controller, actions, sample } = makeController("host");
    controller.updateClock(1000);
    sample(paused);
    const next = { ...paused, bindingGeneration: 2, positionSec: 5 };
    sample(next, p2);
    sample(next, p2);
    expect(actions.publish).toHaveBeenCalledTimes(2);
    expect(actions.publish).toHaveBeenLastCalledWith({ type: "host.media", mediaEpoch: 1, media: p2, positionSec: 5 });
    controller.updateRoom({ ...initial, rev: 2, mediaEpoch: 2, media: p2, cause: "media" });
    expect(actions.publish).toHaveBeenLastCalledWith(expect.objectContaining({ type: "host.set", mediaEpoch: 2, positionSec: 5 }));
  });

  it("follows play, small host seeks and offline snapshots, without applying old revisions or writing as viewer", () => {
    const { controller, actions, sample } = makeController("viewer");
    sample(paused);
    controller.updateClock(1000);
    const playing: RoomSnapshot = { ...initial, rev: 2, mode: "playing", rate: 1.5, cause: "play" };
    vi.advanceTimersByTime(1000);
    controller.updateRoom(playing);
    expect(actions.apply).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "playing", positionSec: 11.5, seek: true }));
    controller.updateRoom({ ...playing, rev: 3, positionSec: 10.1, anchorServerMs: 2000, cause: "seek" });
    expect(actions.apply).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "playing", positionSec: 10.1, seek: true }));
    controller.updateRoom({ ...playing, rev: 4, mode: "paused", hostOnline: false, positionSec: 10.3, cause: "host_offline" });
    expect(actions.apply).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "paused", positionSec: 10.3 }));
    controller.updateRoom(playing);
    expect(actions.apply).toHaveBeenCalledTimes(4);
    expect(actions.publish).not.toHaveBeenCalled();
  });

  it("prompts for the new media and waits for its local binding before applying", () => {
    const { controller, actions, sample } = makeController("viewer");
    controller.updateClock(1000);
    sample(paused);
    controller.updateRoom({ ...initial, rev: 2, mediaEpoch: 2, media: p2, cause: "media" });
    expect(actions.stopFollowing).toHaveBeenCalledWith(true);
    expect(actions.setStatus).toHaveBeenLastCalledWith("请打开房间的视频并绑定", p2);
    expect(actions.apply).toHaveBeenCalledTimes(1);
    sample({ ...paused, bindingGeneration: 2, ready: false }, p2);
    expect(actions.apply).toHaveBeenCalledTimes(1);
    sample({ ...paused, bindingGeneration: 2 }, p2);
    expect(actions.apply).toHaveBeenLastCalledWith(expect.objectContaining({ media: p2, bindingGeneration: 2, seek: true }));
  });
});

it("uses bounded temporary rates for medium drift and restores nominal rate inside the tolerance", () => {
  const room: RoomSnapshot = { ...initial, mode: "playing", rate: 1.5 };
  const local: Playback = { ...paused, mode: "playing", rate: 1.5 };
  const target = (positionSec: number, rate = 1.5) => viewerTarget(room, { ...local, positionSec, rate }, 1000, 1000, 1000, false);
  expect(target(9.5)).toMatchObject({ seek: false, correctionRate: 1.5 * 1.05 });
  expect(target(10.5)).toMatchObject({ seek: false, correctionRate: 1.5 * 0.95 });
  expect(target(9)).toMatchObject({ seek: true, rate: 1.5 });
  expect(target(9.9)).toBeNull();
  expect(target(9.9, 1.5 * 1.05)).toMatchObject({ seek: false, rate: 1.5, correctionRate: undefined });
});
