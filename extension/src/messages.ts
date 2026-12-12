import type { AdapterEvent, MediaId, Playback, Snapshot } from "./adapters/types";

export const PORT_NAME = "watch-sync-player-v1";
export type PageMessage = { type: "inspect" } | { type: "apply"; id: string; snapshot: Snapshot };
export type PlayerMessage =
  | { type: "state"; media: MediaId | null; playback: Playback | null; sampledAt: number }
  | { type: "event"; event: AdapterEvent }
  | { type: "result"; id: string; error?: string };
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function isPageMessage(value: unknown): value is PageMessage {
  if (!isRecord(value)) return false;
  if (value.type === "inspect") return true;
  if (value.type !== "apply" || typeof value.id !== "string" || value.id.length > 100 || !isRecord(value.snapshot)) return false;
  const s = value.snapshot;
  return isRecord(s.media) && s.media.site === "bilibili" && typeof s.media.bvid === "string"
    && /^BV[0-9A-Za-z]{10}$/.test(s.media.bvid) && Number.isSafeInteger(s.media.part)
    && (s.media.part as number) > 0 && (s.media.part as number) <= 10_000
    && (s.mode === "playing" || s.mode === "paused")
    && typeof s.positionSec === "number" && Number.isFinite(s.positionSec) && s.positionSec >= 0
    && typeof s.rate === "number" && Number.isFinite(s.rate)
    && Number.isSafeInteger(s.bindingGeneration) && (s.bindingGeneration as number) > 0;
}
