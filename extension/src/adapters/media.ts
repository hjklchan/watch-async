import type { MediaId } from "./types";

export function parseMedia(input: string): MediaId | null {
  try {
    const url = new URL(input);
    if (url.origin !== "https://www.bilibili.com") return null;
    const match = /^\/video\/(BV[0-9A-Za-z]{10})\/?$/.exec(url.pathname);
    if (!match?.[1]) return null;
    const partText = url.searchParams.get("p") ?? "1";
    if (!/^[1-9]\d*$/.test(partText)) return null;
    const part = Number(partText);
    if (!Number.isSafeInteger(part) || part > 10_000) return null;
    return { site: "bilibili", bvid: match[1], part };
  } catch { return null; }
}

export function mediaUrl(media: MediaId): string {
  const url = `https://www.bilibili.com/video/${media.bvid}/?p=${media.part}`;
  if (media.site !== "bilibili" || !parseMedia(url)) throw new Error("不支持的媒体标识");
  return url;
}
