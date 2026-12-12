// performance.timeOrigin + performance.now is comparable between contexts in
// the same browser. Never combine one page's raw performance.now with another's.
export interface ClockSample { t0: number; t1: number; t2: number; t3: number }
export function estimateClock(sample: ClockSample): { offsetMs: number; rttMs: number } {
  const { t0, t1, t2, t3 } = sample;
  if (![t0, t1, t2, t3].every(Number.isFinite) || t3 < t0 || t2 < t1 || t3 - t0 < t2 - t1) {
    throw new Error("无效校时样本");
  }
  return { offsetMs: ((t1 - t0) + (t2 - t3)) / 2, rttMs: (t3 - t0) - (t2 - t1) };
}
export function crossContextNow(clock: Pick<Performance, "timeOrigin" | "now"> = performance): number {
  return clock.timeOrigin + clock.now();
}
export function localFromContext(sentAt: number, localTimeOrigin: number): number {
  if (!Number.isFinite(sentAt) || !Number.isFinite(localTimeOrigin)) throw new Error("无效页面时钟");
  return sentAt - localTimeOrigin;
}
export function targetPosition(positionSec: number, mode: string, rate: number, anchorMs: number, nowMs: number): number {
  return positionSec + (mode === "playing" ? Math.max(0, nowMs - anchorMs) * rate / 1000 : 0);
}
