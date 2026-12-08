/** Caps how many questions one process answers at once. `tryAcquire` is synchronous, so there is no race between check and take. */
class ConcurrencyLimiter {
  private active = 0;

  public constructor(private readonly max: number) {}

  public get inFlight(): number {
    return this.active;
  }

  /** A release function (idempotent), or `undefined` when the limit is reached. */
  public tryAcquire(): (() => void) | undefined {
    if (this.active >= this.max) {
      return undefined;
    }
    this.active++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.active--;
      }
    };
  }
}

export { ConcurrencyLimiter };
