/**
 * Hybrid logical clock stamps for last-writer-wins state shared between devices.
 *
 * A stamp is `<ms:13><counter:4>-<device>` and compares as a string: later wall time wins, the
 * counter orders writes within one millisecond or behind a clock that went backwards, and the
 * device id breaks exact ties the same way on every device.
 */
export class Clock {
  private last = 0;
  private counter = 0;

  constructor(readonly device: string, private readonly now: () => number = Date.now) {}

  /** A stamp later than every stamp this clock has issued or seen. */
  tick(): string {
    const wall = this.now();
    if (wall > this.last) {
      this.last = wall;
      this.counter = 0;
    } else this.counter++;
    return format(this.last, this.counter, this.device);
  }

  /** Move past a stamp received from another device. */
  observe(stamp: string): void {
    const parsed = parse(stamp);
    if (!parsed) return;
    if (parsed.ms > this.last || (parsed.ms === this.last && parsed.counter > this.counter)) {
      this.last = parsed.ms;
      this.counter = parsed.counter;
    }
  }
}

function format(ms: number, counter: number, device: string): string {
  return `${String(ms).padStart(13, "0")}${String(counter).padStart(4, "0")}-${device}`;
}

export function parse(stamp: string): { ms: number; counter: number; device: string } | null {
  const m = /^(\d{13})(\d{4})-(.+)$/.exec(stamp);
  return m ? { ms: Number(m[1]), counter: Number(m[2]), device: m[3]! } : null;
}
