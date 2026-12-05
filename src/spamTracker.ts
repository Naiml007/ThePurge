export const MESSAGE_LIMIT = 1;
export const TIME_WINDOW_MS = 5 * 1000;

export interface SpamTrackerOptions {
  limit?: number;
  windowMs?: number;
}

export class SpamTracker {
  readonly limit: number;
  readonly windowMs: number;
  private readonly byUser = new Map<string, number[]>();

  constructor({ limit = MESSAGE_LIMIT, windowMs = TIME_WINDOW_MS }: SpamTrackerOptions = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  track(userId: string, now = Date.now()): boolean {
    for (const [trackedId, timestamps] of this.byUser) {
      if (now - Math.max(...timestamps) >= this.windowMs) {
        this.byUser.delete(trackedId);
      }
    }

    let timestamps = this.byUser.get(userId) ?? [];
    timestamps = timestamps.filter((time) => now - time < this.windowMs);
    timestamps.push(now);
    this.byUser.set(userId, timestamps);

    if (timestamps.length >= this.limit) {
      this.byUser.delete(userId);
      return true;
    }
    return false;
  }

  get size(): number {
    return this.byUser.size;
  }
}

export interface BanCooldownOptions {
  durationMs?: number;
}

export class BanCooldown {
  readonly durationMs: number;
  private readonly bannedAt = new Map<string, number>();

  constructor({ durationMs = 5 * 60 * 1000 }: BanCooldownOptions = {}) {
    this.durationMs = durationMs;
  }

  isActive(userId: string, now = Date.now()): boolean {
    const at = this.bannedAt.get(userId);
    if (at === undefined) return false;
    if (now - at >= this.durationMs) {
      this.bannedAt.delete(userId);
      return false;
    }
    return true;
  }

  mark(userId: string, now = Date.now()): void {
    this.bannedAt.set(userId, now);
  }

  clear(userId: string): void {
    this.bannedAt.delete(userId);
  }

  get size(): number {
    return this.bannedAt.size;
  }
}
