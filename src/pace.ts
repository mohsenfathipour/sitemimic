/**
 * Runs several workers and waits for all of them, even when one fails, so that none
 * is still writing afterwards. Workers check `isOver` to stop once another has failed.
 */
export async function runWorkers(count: number, worker: (isOver: () => boolean) => Promise<void>): Promise<void> {
  let over = false;
  const run = () =>
    worker(() => over).catch((e) => {
      over = true;
      throw e;
    });
  const results = await Promise.allSettled(Array.from({ length: count }, run));
  const failure = results.find((r) => r.status === 'rejected');
  if (failure) throw failure.reason;
}

/** Estimates the time left from how fast the latest items were done. */
export class Pace {
  private times: number[] = [Date.now()];

  tick(): void {
    this.times.push(Date.now());
    if (this.times.length > 60) this.times.shift();
  }

  /** Items per second, or null until there is enough to go by. */
  get rate(): number | null {
    if (this.times.length < 6) return null;
    const seconds = (Date.now() - this.times[0]!) / 1000;
    return seconds > 0 ? (this.times.length - 1) / seconds : null;
  }

  secondsFor(items: number): number | null {
    const { rate } = this;
    return rate === null ? null : Math.ceil(items / rate);
  }
}
