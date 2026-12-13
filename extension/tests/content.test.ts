import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageMessage, PlayerMessage } from "../src/messages";

const adapter = vi.hoisted(() => ({
  readMedia: vi.fn(() => ({ site: "bilibili", bvid: "BV1xx411c7mD", part: 1 })),
  readPlayback: vi.fn(() => ({ mode: "paused", positionSec: 10, durationSec: 300, rate: 1, ready: true, bindingGeneration: 1 })),
  applySnapshot: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  releaseCorrection: vi.fn(),
  subscribe: vi.fn(() => vi.fn()),
  dispose: vi.fn(),
}));
vi.mock("../src/adapters/bilibili", () => ({ BilibiliAdapter: class { constructor() { return adapter; } } }));

function eventSource<T extends (...args: never[]) => unknown>() {
  const listeners: T[] = [];
  return { listeners, addListener: (listener: T) => listeners.push(listener) };
}

function makePort(url = "chrome-extension://test/room.html", id = "test") {
  return {
    name: "watch-sync-player-v1", sender: { id, url },
    postMessage: vi.fn<(message: PlayerMessage) => void>(), disconnect: vi.fn(),
    onMessage: eventSource<(message: PageMessage | unknown) => void>(),
    onDisconnect: eventSource<() => void>(),
  };
}
let connection: (port: ReturnType<typeof makePort>) => void;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  adapter.applySnapshot.mockImplementation(async () => {});
  vi.stubGlobal("chrome", { runtime: {
    id: "test", getURL: (path: string) => `chrome-extension://test/${path}`,
    onConnect: { addListener: (listener: typeof connection) => { connection = listener; } },
  } });
  await import("../src/content/index");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

describe("content script connection boundary", () => {
  it("rejects page and foreign-extension connections before creating a binding", () => {
    for (const port of [makePort("https://www.bilibili.com/video/BV1xx411c7mD"), makePort(undefined, "foreign")]) {
      connection(port);
      expect(port.disconnect).toHaveBeenCalledOnce();
      expect(port.postMessage).not.toHaveBeenCalled();
    }
  });
  it("reports state only to its port and cleans up when the room page leaves", async () => {
    const port = makePort();
    connection(port);
    expect(port.postMessage.mock.calls[0]![0]).toMatchObject({ type: "state", media: { part: 1 } });
    port.onDisconnect.listeners[0]!();
    const count = port.postMessage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(port.postMessage).toHaveBeenCalledTimes(count);
    expect(adapter.dispose).toHaveBeenCalledOnce();
  });
  it("cleans up a replaced connection even when local disconnect does not fire an event", () => {
    const first = makePort();
    const second = makePort();
    connection(first);
    connection(second);
    expect(adapter.dispose).toHaveBeenCalledOnce();
    expect(first.disconnect).toHaveBeenCalledOnce();
    const count = first.postMessage.mock.calls.length;
    first.onMessage.listeners[0]!({ type: "inspect" });
    expect(first.postMessage).toHaveBeenCalledTimes(count);
    second.onDisconnect.listeners[0]!();
  });
  it("ignores malformed commands", () => {
    const port = makePort();
    connection(port);
    port.onMessage.listeners[0]!({ type: "apply", snapshot: { positionSec: Infinity } });
    expect(adapter.applySnapshot).not.toHaveBeenCalled();
    port.onDisconnect.listeners[0]!();
  });
  it("retries blocked playback from the latest follow snapshot in the video page click", async () => {
    const shadows: ShadowRoot[] = [];
    const original = Element.prototype.attachShadow;
    const shadow = vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, init) {
      const root = original.call(this, init);
      shadows.push(root);
      return root;
    });
    const port = makePort();
    connection(port);
    const follow = (id: string, positionSec: number): PageMessage => ({
      type: "follow", id, snapshot: {
        media: { site: "bilibili", bvid: "BV1xx411c7mD", part: 1 }, mode: "playing", positionSec, rate: 1, bindingGeneration: 1,
      },
    });
    try {
      adapter.applySnapshot.mockRejectedValueOnce(new DOMException("Gesture required", "NotAllowedError"));
      port.onMessage.listeners[0]!(follow("first", 10));
      await vi.advanceTimersByTimeAsync(0);
      expect(port.postMessage).toHaveBeenCalledWith({ type: "result", id: "first", error: "请在视频页点击开始播放" });
      port.onMessage.listeners[0]!(follow("latest", 40));
      expect(adapter.applySnapshot).toHaveBeenCalledOnce();
      shadows[0]!.querySelector("button")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(adapter.applySnapshot).toHaveBeenLastCalledWith(expect.objectContaining({ positionSec: 40 }), false);
      expect(port.postMessage).toHaveBeenCalledWith({ type: "result", id: "latest", error: undefined });
    } finally {
      port.onDisconnect.listeners[0]!();
      shadow.mockRestore();
    }
  });
});
