import { describe, expect, it } from "vitest";
import { mediaUrl, parseMedia } from "../src/adapters/media";
import { serverOrigin, websocketUrl } from "../src/connection/server";
import { isPageMessage } from "../src/messages";

describe("Bilibili media identity", () => {
  it("normalizes single and multi-part video URLs and drops sharing/start parameters", () => {
    expect(parseMedia("https://www.bilibili.com/video/BV1xx411c7mD?t=30&share_source=copy")).toEqual({ site: "bilibili", bvid: "BV1xx411c7mD", part: 1 });
    expect(mediaUrl(parseMedia("https://www.bilibili.com/video/BV1xx411c7mD/?p=2&t=90")!)).toBe("https://www.bilibili.com/video/BV1xx411c7mD/?p=2");
  });
  it.each([
    "https://www.bilibili.com.evil.test/video/BV1xx411c7mD",
    "http://www.bilibili.com/video/BV1xx411c7mD", "https://www.bilibili.com/bangumi/play/ep1",
    "https://www.bilibili.com/video/BV1xx411c7mD?p=0", "https://www.bilibili.com/video/BV1xx411c7mD?p=-1",
    "https://www.bilibili.com/video/BV1xx411c7mD?p=2.5", "https://www.bilibili.com/video/BV1xx411c7mD?p=10001",
    "https://www.bilibili.com/video/BV1xx411c7mD?p=2e1", "invalid",
  ])("rejects unsupported media: %s", (url) => expect(parseMedia(url)).toBeNull());
});

describe("self-hosted origin", () => {
  it("allows an explicit HTTPS origin including nondefault ports", () => {
    expect(serverOrigin(" https://watch.example.com:9443/ ")).toBe("https://watch.example.com:9443");
    expect(websocketUrl("https://watch.example.com:9443")).toBe("wss://watch.example.com:9443/v1/ws");
  });
  it.each(["http://localhost:8787", "https://user:pass@example.com", "https://example.com/api", "https://example.com/?token=secret", "https://example.com/#x", "javascript:alert(1)"])("rejects unsafe or ambiguous server addresses: %s", (input) => expect(() => serverOrigin(input)).toThrow());
});

it("validates runtime commands including finite numbers and binding generation", () => {
  const message = { type: "apply", id: "1", snapshot: {
    media: { site: "bilibili", bvid: "BV1xx411c7mD", part: 1 }, mode: "paused", positionSec: 10, rate: 1, bindingGeneration: 2,
  } };
  expect(isPageMessage(message)).toBe(true);
  for (const change of [{ positionSec: Infinity }, { positionSec: -1 }, { bindingGeneration: 0 }, { mode: "unknown" }, { rate: NaN }]) {
    expect(isPageMessage({ ...message, snapshot: { ...message.snapshot, ...change } })).toBe(false);
  }
  expect(isPageMessage(null)).toBe(false);
});
