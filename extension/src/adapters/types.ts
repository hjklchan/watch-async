export const SUPPORTED_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export type PlaybackMode = "playing" | "paused" | "buffering" | "ended";
export interface MediaId { site: "bilibili"; bvid: string; part: number }
export interface Playback {
  mode: PlaybackMode;
  positionSec: number;
  durationSec: number | null;
  rate: number;
  ready: boolean;
  bindingGeneration: number;
  seeking?: boolean;
}
export interface Snapshot {
  media: MediaId;
  mode: "playing" | "paused";
  positionSec: number;
  rate: number;
  bindingGeneration: number;
  seek?: boolean;
  sampledAt?: number;
  correctionRate?: number;
}
export interface AdapterEvent {
  type: string;
  media: MediaId | null;
  playback: Playback | null;
  suppressed: boolean;
  requestedSeek?: boolean;
  detail?: string;
}
export interface PlayerAdapter {
  readMedia(): MediaId | null;
  readPlayback(): Playback | null;
  applySnapshot(snapshot: Snapshot): Promise<void>;
  subscribe(listener: (event: AdapterEvent) => void): () => void;
  dispose(): void;
}
export function sameMedia(a: MediaId | null, b: MediaId | null): boolean {
  return a !== null && b !== null && a.site === b.site && a.bvid === b.bvid && a.part === b.part;
}
