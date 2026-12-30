/**
 * Order idempotency keys.
 *
 * One logical order attempt gets one stable key. Retrying or reconciling the
 * same attempt (same fingerprint) reuses the key; changing any input that
 * affects the order, or completing/cancelling the attempt, starts a new key.
 * The backend replays the original receipt for a completed key instead of
 * creating a second order.
 */
export function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `web_${crypto.randomUUID()}`;
  }
  const random = Math.random().toString(36).slice(2, 12);
  return `web_${Date.now().toString(36)}_${random}`;
}

export class OrderAttemptKeys {
  private attempt: { fingerprint: string; key: string } | null = null;

  /** Returns the key for this attempt, reusing the existing one when the fingerprint matches. */
  keyFor(fingerprint: string): { key: string; reused: boolean } {
    if (this.attempt && this.attempt.fingerprint === fingerprint) {
      return { key: this.attempt.key, reused: true };
    }
    const key = createIdempotencyKey();
    this.attempt = { fingerprint, key };
    return { key, reused: false };
  }

  /** Start a new attempt after a definite success or a definite non-ambiguous failure. */
  reset(): void {
    this.attempt = null;
  }

  peek(): { fingerprint: string; key: string } | null {
    return this.attempt;
  }
}

export function orderAttemptFingerprint(parts: unknown): string {
  return JSON.stringify(parts);
}
