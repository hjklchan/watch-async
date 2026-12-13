import { parseMedia } from "./media";
import { sameMedia, SUPPORTED_RATES, type AdapterEvent, type MediaId, type Playback, type PlayerAdapter, type Snapshot } from "./types";

const VIDEO_SELECTOR = ".bpx-player-video-wrap video, .bilibili-player-video video";
const EVENTS = ["loadedmetadata", "playing", "pause", "seeked", "ratechange", "waiting", "ended", "emptied"] as const;
interface Pending { id: number; target: Snapshot; expires: number; expected: Set<string>; reportSeek: boolean }

export class BilibiliAdapter implements PlayerAdapter {
  private video: HTMLVideoElement | null = null;
  private media: MediaId | null = null;
  private generation = 0;
  private operation = 0;
  private pending: Pending | null = null;
  private listeners = new Set<(event: AdapterEvent) => void>();
  private observer: MutationObserver;
  private poll: ReturnType<typeof setInterval>;
  private scheduled = false;
  private disposed = false;
  private cancellations = new Set<() => void>();
  private source = "";
  private waitingForMedia = false;
  private adjustment: { nominal: number; applied: number } | null = null;

  constructor(private readonly doc: Document = document, private readonly getUrl: () => string = () => location.href) {
    this.observer = new MutationObserver(() => this.scheduleRefresh());
    this.observer.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
    // SPA pushState does not emit popstate; URL and source polling is the fallback.
    this.poll = setInterval(() => this.refresh(), 400);
    this.refresh();
  }

  readMedia(): MediaId | null { return this.media ? { ...this.media } : null; }
  readPlayback(): Playback | null {
    const v = this.video;
    if (!v) return null;
    return {
      mode: v.ended ? "ended" : v.paused ? "paused" : v.readyState < 3 ? "buffering" : "playing",
      positionSec: Number.isFinite(v.currentTime) ? v.currentTime : 0,
      durationSec: Number.isFinite(v.duration) ? v.duration : null,
      rate: v.playbackRate,
      ready: v.readyState >= 1 && !this.waitingForMedia,
      bindingGeneration: this.generation,
      seeking: v.seeking,
    };
  }

  subscribe(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async applySnapshot(target: Snapshot, reportSeek = false): Promise<void> {
    this.refresh();
    if (!SUPPORTED_RATES.includes(target.rate as (typeof SUPPORTED_RATES)[number])) throw new Error("不支持的倍速");
    const rate = target.correctionRate ?? target.rate;
    if (!Number.isFinite(rate) || rate < target.rate * 0.95 || rate > target.rate * 1.05) throw new Error("纠偏倍速超出范围");
    if (!Number.isFinite(target.positionSec) || target.positionSec < 0) throw new Error("无效播放位置");
    const video = this.video;
    const generation = this.generation;
    if (!video || !sameMedia(target.media, this.media) || target.bindingGeneration !== generation) {
      throw new Error("媒体已切换，请等待最新播放器状态");
    }
    if (this.waitingForMedia) throw new Error("分 P 切换中，请等待新媒体元数据");
    // A newer command cancels all work still waiting for metadata/play promises.
    this.cancelWaits();
    const id = ++this.operation;
    this.pending = null;
    const assertCurrent = (): void => {
      if (this.disposed || id !== this.operation || video !== this.video || generation !== this.generation) throw new Error("旧媒体操作已取消");
    };
    try {
      if (video.readyState < 1) await this.waitForMetadata(video);
      assertCurrent();
      const position = target.seek === false ? video.currentTime : this.clampPosition(video, target.positionSec);
      const expected = new Set<string>();
      if (Math.abs(video.currentTime - position) > 0.04) expected.add("seeked");
      if (video.playbackRate !== rate) expected.add("ratechange");
      if (target.mode === "paused" && !video.paused) expected.add("pause");
      if (target.mode === "playing" && video.paused) expected.add("playing");
      this.pending = expected.size ? {
        id, target: { ...target, positionSec: position, rate }, expires: performance.now() + 2500, expected, reportSeek,
      } : null;
      // Keep play() in the original click handler's stack whenever metadata is ready.
      if (Math.abs(video.currentTime - position) > 0.04) video.currentTime = position;
      if (video.playbackRate !== rate) video.playbackRate = rate;
      this.adjustment = target.correctionRate === undefined ? null : { nominal: target.rate, applied: rate };
      if (target.mode === "paused") video.pause();
      else if (video.paused) await video.play();
      assertCurrent();
      this.emit("applied", true);
    } catch (error) {
      if (this.pending?.id === id) this.pending = null;
      assertCurrent();
      throw error;
    }
  }

  releaseCorrection(): void {
    const { video, adjustment } = this;
    this.adjustment = null;
    if (video && adjustment && Math.abs(video.playbackRate - adjustment.applied) < 0.001) video.playbackRate = adjustment.nominal;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.observer.disconnect();
    clearInterval(this.poll);
    ++this.operation;
    this.cancelWaits();
    this.unbind();
    this.pending = null;
    this.listeners.clear();
  }

  private scheduleRefresh(): void {
    if (this.scheduled || this.disposed) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; if (!this.disposed) this.refresh(); });
  }

  private refresh(): void {
    if (this.disposed) return;
    const media = parseMedia(this.getUrl());
    const candidates = media ? [...this.doc.querySelectorAll<HTMLVideoElement>(VIDEO_SELECTOR)] : [];
    // Exclude previews and hidden old players; never fall back to a page-wide video.
    const video = candidates.filter((v) => !v.closest(".bpx-player-preview, .bpx-player-pbp, [hidden]") && getComputedStyle(v).display !== "none")
      .sort((a, b) => this.area(b) - this.area(a))[0] ?? null;
    const source = video ? `${video.getAttribute("src") ?? ""}|${video.currentSrc}` : "";
    if ((sameMedia(media, this.media) || (!media && !this.media)) && video === this.video && source === this.source) return;
    // The URL may change before Bilibili replaces the old video's source.
    // Do not apply P2 commands to a P1 element while it is still loading.
    this.waitingForMedia = !!this.media && !!media && !sameMedia(media, this.media)
      && video !== null && video === this.video && source === this.source;
    this.unbind();
    this.cancelWaits();
    ++this.operation;
    this.pending = null;
    this.media = media;
    this.video = video;
    this.source = source;
    ++this.generation;
    if (video) for (const event of EVENTS) video.addEventListener(event, this.onVideoEvent);
    this.emit("binding", false, video ? "已绑定主视频元素" : media ? "正在等待主视频元素" : "当前路径不支持");
  }

  private area(video: HTMLVideoElement): number {
    const rect = video.getBoundingClientRect();
    return rect.width * rect.height;
  }

  private unbind(): void {
    if (this.video) for (const event of EVENTS) this.video.removeEventListener(event, this.onVideoEvent);
    this.releaseCorrection();
    this.video = null;
  }

  private onVideoEvent = (event: Event): void => {
    // Source/URL changes may precede MutationObserver delivery.
    this.refresh();
    if (!this.video || event.target !== this.video) return;
    if (event.type === "loadedmetadata") this.waitingForMedia = false;
    const pending = this.pending;
    if (pending && performance.now() > pending.expires) this.pending = null;
    const target = this.pending?.target;
    const v = this.video;
    const suppressed = !!target && !!this.pending?.expected.has(event.type) && (
      (event.type === "ratechange" && Math.abs(v.playbackRate - target.rate) < 0.001)
      || (event.type === "seeked" && Math.abs(v.currentTime - target.positionSec) < 0.2)
      || (event.type === "pause" && target.mode === "paused" && v.paused)
      || (event.type === "playing" && target.mode === "playing" && !v.paused)
    );
    const requestedSeek = suppressed && event.type === "seeked" && this.pending?.reportSeek === true;
    if (suppressed) {
      this.pending?.expected.delete(event.type);
      if (this.pending?.expected.size === 0) this.pending = null;
    }
    this.emit(event.type, suppressed, undefined, requestedSeek);
  };

  private emit(type: string, suppressed: boolean, detail?: string, requestedSeek = false): void {
    const event: AdapterEvent = { type, suppressed, media: this.readMedia(), playback: this.readPlayback(), detail, requestedSeek };
    for (const listener of this.listeners) listener(event);
  }

  private clampPosition(video: HTMLVideoElement, target: number): number {
    const duration = video.duration;
    const position = Number.isFinite(duration) ? Math.min(target, duration) : target;
    if (video.seekable.length === 0) {
      if (Math.abs(video.currentTime - position) > 0.04) throw new Error("视频暂不可定位，请等待缓冲后重试");
      return position;
    }
    for (let i = 0; i < video.seekable.length; ++i) {
      if (position >= video.seekable.start(i) && position <= video.seekable.end(i)) return position;
    }
    throw new Error("目标位置不在当前可定位范围内");
  }

  private cancelWaits(): void { for (const cancel of [...this.cancellations]) cancel(); }
  private waitForMetadata(video: HTMLVideoElement): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = (): void => { clearTimeout(timeout); video.removeEventListener("loadedmetadata", ready); this.cancellations.delete(cancel); };
      const ready = (): void => { cleanup(); resolve(); };
      const cancel = (): void => { cleanup(); reject(new Error("旧媒体操作已取消")); };
      const timeout = setTimeout(() => { cleanup(); reject(new Error("等待视频元数据超时")); }, 8000);
      this.cancellations.add(cancel);
      video.addEventListener("loadedmetadata", ready, { once: true });
    });
  }
}
