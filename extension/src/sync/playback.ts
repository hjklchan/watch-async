import { sameMedia, SUPPORTED_RATES, type MediaId, type Playback, type Snapshot } from "../adapters/types";
import type { HostCommand } from "../connection/room";
import type { PlayerMessage } from "../messages";
import type { Role, RoomSnapshot } from "../protocol";
import { crossContextNow, localFromContext, targetPosition } from "./clock";

type PlayerState = Extract<PlayerMessage, { type: "state" }>;
const FRESH_SAMPLE_MS = 2500;
const HOST_UPDATE_MS = 2000;
const BUFFER_DEBOUNCE_MS = 300;

const hostEvents = new Set(["playing", "pause", "seeked", "ratechange", "waiting", "ended"]);

export function viewerTarget(
  room: RoomSnapshot, playback: Playback, sampledAt: number, now: number, serverNow: number, forceSeek: boolean,
): Snapshot | null {
  const advancing = room.mode === "playing" && room.hostOnline;
  const positionSec = targetPosition(room.positionSec, advancing ? "playing" : "paused", room.rate, room.anchorServerMs, serverNow);
  const mode = advancing && positionSec < (playback.durationSec ?? Infinity) ? "playing" : "paused";
  const local = targetPosition(playback.positionSec, playback.mode, playback.rate, sampledAt, now);
  const drift = Math.min(positionSec, playback.durationSec ?? Infinity) - local;
  const absDrift = Math.abs(drift);
  const seek = forceSeek || absDrift >= (mode === "playing" ? 1 : 0.2);
  const correctionRate = mode === "playing" && !seek && absDrift >= 0.2
    ? room.rate * (drift > 0 ? 1.05 : 0.95) : undefined;
  const localMode = playback.mode === "playing" || playback.mode === "buffering" ? "playing" : "paused";
  if (mode === "playing" && playback.mode === "buffering" && !forceSeek) return null;
  if (!seek && mode === localMode && Math.abs(playback.rate - (correctionRate ?? room.rate)) < 0.001) return null;
  return { media: room.media, bindingGeneration: playback.bindingGeneration, mode, positionSec, rate: room.rate, correctionRate, seek, sampledAt: now };
}

interface PlayerActions {
  publish(command: HostCommand): string | null;
  apply(snapshot: Snapshot, recoveringHost?: boolean): string | null;
  stopFollowing(pause: boolean): void;
  setStatus(message: string, media?: MediaId): void;
}

export class RoomPlayback {
  private latest: RoomSnapshot | null = null;
  private player: PlayerState | null = null;
  private offset: number | null = null;
  private lastPublished: { mode: Playback["mode"]; rate: number; at: number } | null = null;
  private bufferedSince: number | null = null;
  private pendingMedia: string | null = null;
  private forceSeek = true;
  private following = false;
  private nextCorrection = 0;
  private hostBindingLost = false;
  private seekPending = false;
  private recovery: { commandId: string | null; confirmed: boolean; retryAt: number } | null;

  constructor(private readonly role: Role, private readonly actions: PlayerActions, recovering = false) {
    this.recovery = role === "host" && recovering ? { commandId: null, confirmed: false, retryAt: 0 } : null;
  }

  get recoveringHost(): boolean { return this.recovery !== null; }

  playerResult(id: string, error?: string): void {
    if (this.recovery?.commandId !== id) return;
    if (error) this.recovery.commandId = null;
    else this.recovery.confirmed = true;
  }

  updateClock(offset: number): void {
    const first = this.offset === null;
    this.offset = offset;
    if (first) this.sync();
  }

  updateRoom(snapshot: RoomSnapshot): boolean {
    const previous = this.latest;
    if (previous && snapshot.rev <= previous.rev) return false;
    this.latest = snapshot;
    if (snapshot.mediaEpoch !== previous?.mediaEpoch) {
      this.pendingMedia = null;
      this.lastPublished = null;
      this.forceSeek = true;
    }
    if (snapshot.cause === "seek" || previous?.hostOnline !== snapshot.hostOnline) this.forceSeek = true;
    if (this.role === "viewer" && previous?.mode !== snapshot.mode) this.forceSeek = true;
    this.sync();
    return true;
  }

  updatePlayer(sample: PlayerState): void {
    if (this.player && sample.sampledAt < this.player.sampledAt) return;
    this.recordPlayer(sample);
    this.sync();
  }

  playerEvent({ event, sampledAt }: Extract<PlayerMessage, { type: "event" }>): void {
    const requestedSeek = event.type === "seeked" && event.requestedSeek;
    if (this.role !== "host" || this.recovery || (event.suppressed && !requestedSeek) || (this.player && sampledAt < this.player.sampledAt)) return;
    if (!hostEvents.has(event.type)) return;
    this.recordPlayer({ type: "state", media: event.media, playback: event.playback, sampledAt });
    if (event.type === "seeked") this.seekPending = true;
    this.sync();
  }

  private recordPlayer(sample: PlayerState): void {
    if (sample.playback?.bindingGeneration !== this.player?.playback?.bindingGeneration) {
      this.forceSeek = true;
      this.seekPending = false;
      if (sample.playback?.ready) this.lastPublished = null;
      this.resetRecoveryApply();
    }
    this.player = sample;
  }

  clearPlayer(): void {
    this.player = null;
    this.forceSeek = true;
    this.following = false;
    this.seekPending = false;
    this.resetRecoveryApply();
    this.sync();
  }

  commandError(cmdId: string | undefined): void {
    if (this.pendingMedia === cmdId) this.pendingMedia = null;
  }

  stop(pause: boolean): void {
    if (this.following) this.actions.stopFollowing(pause);
    this.following = false;
  }

  private sync(): void {
    const { latest: room, player } = this;
    if (!room) return;
    const now = crossContextNow();
    if (!player?.media || !player.playback?.ready || now - player.sampledAt > FRESH_SAMPLE_MS) {
      this.actions.setStatus("等待绑定已就绪的 B 站播放器", this.role === "viewer" || this.recovery ? room.media : undefined);
      if (this.role === "host" && !this.recovery) this.freezeHost(room, now);
      return;
    }
    if ((this.role === "viewer" || this.recovery) && !sameMedia(room.media, player.media)) {
      this.stop(true);
      this.forceSeek = true;
      this.actions.setStatus("请打开房间的视频并绑定", room.media);
      return;
    }
    if (this.offset === null) { this.actions.setStatus("正在与服务器校时…"); return; }
    const serverNow = localFromContext(now, performance.timeOrigin) + this.offset;
    if (this.role === "host") {
      if (this.recovery) {
        this.alignHost(room, player.playback, now);
        return;
      }
      const sampleServerMs = localFromContext(player.sampledAt, performance.timeOrigin) + this.offset;
      this.publishHost(room, player.media, player.playback, sampleServerMs, now);
    } else {
      if (room.mode === "playing" && player.playback.durationSec !== null && room.positionSec > player.playback.durationSec + 1) {
        this.stop(true);
        this.forceSeek = true;
        this.actions.setStatus("房主播放位置超出本机视频时长");
        return;
      }
      this.actions.setStatus(room.hostOnline ? "正在跟随房主" : "房主离线，播放已冻结");
      if (player.playback.seeking && !this.forceSeek) return;
      if (!this.forceSeek && now < this.nextCorrection) return;
      const target = viewerTarget(room, player.playback, player.sampledAt, now, serverNow, this.forceSeek);
      if (target) {
        this.following = true;
        this.forceSeek = false;
        this.nextCorrection = now + 500;
        this.actions.apply(target);
      }
    }
  }

  private resetRecoveryApply(): void {
    if (this.recovery) this.recovery = { commandId: null, confirmed: false, retryAt: 0 };
  }

  private alignHost(room: RoomSnapshot, playback: Playback, now: number): void {
    const recovery = this.recovery;
    if (!recovery) return;
    const positionSec = Math.min(room.positionSec, playback.durationSec ?? Infinity);
    const aligned = !playback.seeking && (playback.mode === "paused" || playback.mode === "ended")
      && Math.abs(playback.positionSec - positionSec) < 0.25 && Math.abs(playback.rate - room.rate) < 0.001;
    if (recovery.confirmed && aligned) {
      this.recovery = null;
      this.lastPublished = { mode: playback.mode, rate: playback.rate, at: now };
      this.actions.setStatus("已对齐房间进度，点击播放继续");
      return;
    }
    this.actions.setStatus("正在恢复房主播放器…");
    if (playback.seeking || now < recovery.retryAt) return;
    recovery.retryAt = now + 2000;
    recovery.confirmed = false;
    recovery.commandId = this.actions.apply({
      media: room.media, bindingGeneration: playback.bindingGeneration, mode: "paused", positionSec, rate: room.rate,
    }, true);
  }

  private freezeHost(room: RoomSnapshot, now: number): void {
    if (this.offset === null || this.pendingMedia || this.hostBindingLost || !this.lastPublished) return;
    const serverNow = localFromContext(now, performance.timeOrigin) + this.offset;
    if (this.actions.publish({
      type: "host.set", mediaEpoch: room.mediaEpoch, mode: "paused", rate: room.rate, cause: "pause",
      positionSec: Math.min(604800, targetPosition(room.positionSec, room.mode, room.rate, room.anchorServerMs, serverNow)),
      sampledServerMs: serverNow,
    })) this.hostBindingLost = true;
  }

  private publishHost(room: RoomSnapshot, media: MediaId, playback: Playback, sampleServerMs: number, now: number): void {
    if (playback.seeking || this.pendingMedia) return;
    if (!sameMedia(room.media, media)) {
      this.actions.setStatus("正在更新房间视频…");
      this.pendingMedia = this.actions.publish({ type: "host.media", mediaEpoch: room.mediaEpoch, media, positionSec: playback.positionSec });
      return;
    }
    this.actions.setStatus("正在同步房主播放器");
    const { mode, rate, positionSec } = playback;
    if (!SUPPORTED_RATES.some(value => value === rate)) {
      this.actions.setStatus("当前播放器倍速不在房间支持范围内");
      return;
    }
    if (mode === "buffering" && !this.seekPending) {
      this.bufferedSince ??= now;
      if (now - this.bufferedSince < BUFFER_DEBOUNCE_MS) return;
    } else this.bufferedSince = null;
    const last = this.lastPublished;
    const causeFromMode = { playing: last?.mode === "buffering" ? "resume" : "play", paused: "pause", buffering: "buffering", ended: "ended" } as const;
    const reason = this.seekPending ? "seek"
      : last?.mode !== mode ? causeFromMode[mode]
      : last.rate !== rate ? "rate"
      : now - last.at >= HOST_UPDATE_MS || this.hostBindingLost ? "calibration" : null;
    if (!reason) return;
    if (this.actions.publish({
      type: "host.set", mediaEpoch: room.mediaEpoch, mode, rate, positionSec, cause: reason,
      sampledServerMs: sampleServerMs,
    })) {
      this.lastPublished = { mode, rate, at: now };
      this.seekPending = false;
      this.hostBindingLost = false;
    }
  }
}
