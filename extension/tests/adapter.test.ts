import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BilibiliAdapter } from "../src/adapters/bilibili";
import type { AdapterEvent, Snapshot } from "../src/adapters/types";

let adapter: BilibiliAdapter;
let url: string;
let video: HTMLVideoElement;
let events: AdapterEvent[];

function fakeVideo(): HTMLVideoElement {
  const v = document.createElement("video");
  Object.defineProperties(v, {
    readyState: { configurable: true, value: 4 }, duration: { configurable: true, value: 300 },
    paused: { configurable: true, writable: true, value: true },
    seekable: { configurable: true, value: { length: 1, start: () => 0, end: () => 300 } },
  });
  v.pause = vi.fn(() => { Object.defineProperty(v, "paused", { value: true }); });
  v.play = vi.fn(async () => { Object.defineProperty(v, "paused", { value: false }); });
  return v;
}
function snapshot(change: Partial<Snapshot> = {}): Snapshot {
  return { media: adapter.readMedia()!, mode: "paused", positionSec: 50, rate: 1,
    bindingGeneration: adapter.readPlayback()!.bindingGeneration, ...change };
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<video id="preview"></video><div class="bpx-player-video-wrap"></div>';
  video = fakeVideo();
  document.querySelector(".bpx-player-video-wrap")!.append(video);
  url = "https://www.bilibili.com/video/BV1xx411c7mD/?p=1";
  adapter = new BilibiliAdapter(document, () => url);
  events = [];
  adapter.subscribe((event) => events.push(event));
});
afterEach(() => { adapter.dispose(); vi.useRealTimers(); document.body.replaceChildren(); });

describe("player binding and cancellation", () => {
  it("ignores a page preview and binds only the main player", async () => {
    await adapter.applySnapshot(snapshot());
    expect(video.currentTime).toBe(50);
    expect(document.querySelector<HTMLVideoElement>("#preview")!.currentTime).toBe(0);
  });
  it("rebinds after replacement and rejects a delayed command to the old generation", async () => {
    const old = snapshot();
    const replacement = fakeVideo();
    video.replaceWith(replacement);
    await vi.advanceTimersByTimeAsync(400);
    expect(adapter.readPlayback()!.bindingGeneration).toBeGreaterThan(old.bindingGeneration);
    await expect(adapter.applySnapshot(old)).rejects.toThrow("媒体已切换");
    await adapter.applySnapshot(snapshot({ positionSec: 60 }));
    expect(replacement.currentTime).toBe(60);
    video.dispatchEvent(new Event("pause"));
    expect(events.filter((e) => e.type === "pause")).toHaveLength(0);
  });
  it("does not apply a new part to the previous part's still-ready element", async () => {
    url = "https://www.bilibili.com/video/BV1xx411c7mD/?p=2";
    await vi.advanceTimersByTimeAsync(400);
    expect(adapter.readPlayback()!.ready).toBe(false);
    await expect(adapter.applySnapshot(snapshot())).rejects.toThrow("分 P 切换中");
    video.dispatchEvent(new Event("loadedmetadata"));
    expect(adapter.readPlayback()!.ready).toBe(true);
    await adapter.applySnapshot(snapshot());
    expect(video.currentTime).toBe(50);
  });
  it("cancels a metadata wait when the video disappears", async () => {
    Object.defineProperty(video, "readyState", { value: 0 });
    const command = adapter.applySnapshot(snapshot());
    const check = expect(command).rejects.toThrow("旧媒体操作已取消");
    video.remove();
    await vi.advanceTimersByTimeAsync(400);
    await check;
  });
  it("cancels an older metadata operation when a newer command arrives", async () => {
    Object.defineProperty(video, "readyState", { value: 0 });
    const old = adapter.applySnapshot(snapshot());
    const check = expect(old).rejects.toThrow("旧媒体操作已取消");
    const latest = adapter.applySnapshot(snapshot({ positionSec: 80 }));
    Object.defineProperty(video, "readyState", { value: 4 });
    video.dispatchEvent(new Event("loadedmetadata"));
    await check;
    await latest;
    expect(video.currentTime).toBe(80);
  });
});

describe("programmatic event suppression", () => {
  it("suppresses matching asynchronous events once, then releases the user event", async () => {
    await adapter.applySnapshot(snapshot({ rate: 1.5 }));
    video.dispatchEvent(new Event("seeked"));
    video.dispatchEvent(new Event("ratechange"));
    video.dispatchEvent(new Event("seeked"));
    expect(events.filter((e) => e.type === "seeked").map((e) => e.suppressed)).toEqual([true, false]);
    expect(events.find((e) => e.type === "ratechange")!.suppressed).toBe(true);
  });
  it("marks the completed seek requested by a room control", async () => {
    await adapter.applySnapshot(snapshot(), true);
    video.dispatchEvent(new Event("seeked"));
    expect(events.at(-1)).toMatchObject({ type: "seeked", suppressed: true, requestedSeek: true, playback: { positionSec: 50 } });
  });
  it("expires expected events so later user input is not suppressed", async () => {
    await adapter.applySnapshot(snapshot());
    await vi.advanceTimersByTimeAsync(2600);
    video.dispatchEvent(new Event("seeked"));
    expect(events.at(-1)!.suppressed).toBe(false);
  });
  it("preserves play rejection so the video page can request a user gesture", async () => {
    video.play = vi.fn().mockRejectedValue(new DOMException("Gesture required", "NotAllowedError"));
    await expect(adapter.applySnapshot(snapshot({ mode: "playing" }))).rejects.toMatchObject({ name: "NotAllowedError" });
  });
  it("does not expose an obsolete play rejection after a newer pause command", async () => {
    let rejectPlay!: (error: Error) => void;
    video.play = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectPlay = reject; }));
    const old = adapter.applySnapshot(snapshot({ mode: "playing" }));
    const check = expect(old).rejects.toThrow("旧媒体操作已取消");
    await adapter.applySnapshot(snapshot({ mode: "paused" }));
    rejectPlay(new DOMException("Gesture required", "NotAllowedError"));
    await check;
  });
  it("rejects unsafe playback targets and unavailable seek ranges", async () => {
    await expect(adapter.applySnapshot(snapshot({ positionSec: Infinity }))).rejects.toThrow("无效播放位置");
    await expect(adapter.applySnapshot(snapshot({ rate: 9 }))).rejects.toThrow("不支持的倍速");
    Object.defineProperty(video, "seekable", { value: { length: 1, start: () => 0, end: () => 10 } });
    await expect(adapter.applySnapshot(snapshot())).rejects.toThrow("可定位范围");
  });
  it("changes correction rate without seeking and restores the nominal rate on release", async () => {
    await adapter.applySnapshot(snapshot({ rate: 1.5, correctionRate: 1.5 * 1.05, seek: false }));
    expect(video.currentTime).toBe(0);
    expect(video.playbackRate).toBeCloseTo(1.575);
    adapter.releaseCorrection();
    expect(video.playbackRate).toBe(1.5);
    await expect(adapter.applySnapshot(snapshot({ rate: 1.5, correctionRate: 1.6 }))).rejects.toThrow("纠偏倍速超出范围");
  });
});
