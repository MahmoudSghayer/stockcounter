import { SCAN_COOLDOWN_MS } from '@stockcounter/shared';

/**
 * Duplicate-scan protection. A camera sees the same label for dozens of frames: each CODE is accepted once, then
 * ignored for `cooldownMs` (2.5 s), while a DIFFERENT code is accepted at once.
 *
 * The cooldown SLIDES: every time the ignored code is seen again its cooldown restarts. So a label that stays in front
 * of the camera is never re-read (the person is still holding the phone over the item they just counted), and it can
 * be scanned again once it has been out of view for 2.5 s. `sliding: false` gives a plain fixed cooldown.
 * The clock is injectable for tests.
 */
export class ScanGate {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly cooldownMs: number = SCAN_COOLDOWN_MS,
    private readonly now: () => number = () => Date.now(),
    private readonly sliding: boolean = true,
  ) {}

  /** `true` = take this read (and start its cooldown); `false` = it is the same code seen again too soon. */
  accept(code: string): boolean {
    const at = this.now();
    const previous = this.last.get(code);
    if (previous !== undefined && at - previous < this.cooldownMs) {
      if (this.sliding) this.last.set(code, at);
      return false;
    }
    this.last.set(code, at);
    // Keep the map tiny: drop codes whose cooldown is long over.
    for (const [key, time] of this.last) if (at - time > this.cooldownMs * 4) this.last.delete(key);
    return true;
  }

  /** Restart a code's cooldown, e.g. when the action sheet closes while the camera still looks at that label. */
  touch(code: string): void {
    this.last.set(code, this.now());
  }

  /** Forget a code, so it can be scanned again at once (its request failed and the user wants to retry). */
  forget(code: string): void {
    this.last.delete(code);
  }

  reset(): void {
    this.last.clear();
  }
}
