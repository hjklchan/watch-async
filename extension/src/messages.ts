import type { AdapterEvent, MediaId, Playback, Snapshot } from "./adapters/types";

export const PORT_NAME = "watch-sync-player-v1";
export type PageMessage = { type: "inspect" }
  | { type: "apply" | "follow"; id: string; snapshot: Snapshot }
  | { type: "stop-follow"; pause: boolean };
export type PlayerMessage =
  | { type: "state"; media: MediaId | null; playback: Playback | null; sampledAt: number }
  | { type: "event"; event: AdapterEvent; sampledAt: number }
  | { type: "result"; id: string; error?: string };
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function isPageMessage(value: unknown): value is PageMessage {
  if (!isRecord(value)) return false;
  if (value.type === "inspect") return true;
  if (value.type === "stop-follow") return typeof value.pause === "boolean";
  if ((value.type !== "apply" && value.type !== "follow") || typeof value.id !== "string" || value.id.length > 100 || !isRecord(value.snapshot)) return false;
  const s = value.snapshot;
  return isRecord(s.media) && s.media.site === "bilibili" && typeof s.media.bvid === "string"
    && /^BV[0-9A-Za-z]{10}$/.test(s.media.bvid) && Number.isSafeInteger(s.media.part)
    && (s.media.part as number) > 0 && (s.media.part as number) <= 10_000
    && (s.mode === "playing" || s.mode === "paused")
    && typeof s.positionSec === "number" && Number.isFinite(s.positionSec) && s.positionSec >= 0
    && typeof s.rate === "number" && Number.isFinite(s.rate)
    && (s.seek === undefined || typeof s.seek === "boolean")
    && (s.sampledAt === undefined || (typeof s.sampledAt === "number" && Number.isFinite(s.sampledAt) && s.sampledAt >= 0))
    && (s.correctionRate === undefined || (value.type === "follow" && typeof s.correctionRate === "number"
      && s.correctionRate >= s.rate * 0.95 && s.correctionRate <= s.rate * 1.05))
    && Number.isSafeInteger(s.bindingGeneration) && (s.bindingGeneration as number) > 0;
}
