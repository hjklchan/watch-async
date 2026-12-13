import type { ClientFrame, ServerFrame } from "../protocol";
import { estimateClock } from "./clock";

type Ping = Extract<ClientFrame, { type: "clock.ping" }>;
type Pong = Extract<ServerFrame, { type: "clock.pong" }>;

export class RoomClock {
  private pending = new Map<string, number>();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private bestRtt = Infinity;
  private nextId = 0;

  constructor(private readonly send: (ping: Ping) => boolean, private readonly update: (offset: number) => void) {}

  refresh(): void {
    this.stop();
    this.bestRtt = Infinity;
    const ping = (): void => {
      const id = `clock:${++this.nextId}`;
      const t0 = performance.now();
      if (this.send({ v: 1, type: "clock.ping", id, t0 })) this.pending.set(id, t0);
    };
    for (let i = 1; i < 5; i++) this.timers.push(setTimeout(ping, i * 100));
    this.timers.push(setTimeout(() => this.refresh(), 15_000));
    ping();
  }

  receive({ id, t0, t1, t2 }: Pong, t3: number): void {
    if (this.pending.get(id) !== t0) return;
    this.pending.delete(id);
    let sample: ReturnType<typeof estimateClock>;
    try { sample = estimateClock({ t0, t1, t2, t3 }); } catch { return; }
    if (sample.rttMs > 2500 || sample.rttMs >= this.bestRtt) return;
    this.bestRtt = sample.rttMs;
    this.update(sample.offsetMs);
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    this.pending.clear();
  }
}
