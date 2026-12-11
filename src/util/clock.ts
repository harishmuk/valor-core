/**
 * The runtime's clock. Real time plus an offset, so tests (and demos) can move
 * time forward to reach waits and outcome checks without sleeping for days.
 */
export class Clock {
  private offsetMs = 0;
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
  advance(ms: number): void {
    this.offsetMs += ms;
  }
}
