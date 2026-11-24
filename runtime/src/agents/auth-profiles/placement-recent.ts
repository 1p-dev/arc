/**
 * Sessions placed on each account lately, kept in memory for the placer
 * (`placer.ts`): the usage meter lags by 5 to 10 minutes, so a burst of starts
 * would otherwise all see the same emptiest account. Lost on a restart, which
 * costs only one burst's spread.
 */

export const RECENT_PLACEMENT_WINDOW_MS = 10 * 60 * 1000;

export class RecentPlacements {
  private readonly placed = new Map<string, number[]>();

  public constructor(private readonly windowMs = RECENT_PLACEMENT_WINDOW_MS) {}

  public record(profileId: string, now: number): void {
    const times = this.live(profileId, now);
    times.push(now);
    this.placed.set(profileId, times);
  }

  public count(profileId: string, now: number): number {
    return this.live(profileId, now).length;
  }

  private live(profileId: string, now: number): number[] {
    const times = (this.placed.get(profileId) ?? []).filter((at) => now - at < this.windowMs);
    if (times.length === 0) {
      this.placed.delete(profileId);
    } else {
      this.placed.set(profileId, times);
    }
    return times;
  }
}

/** The process's own count, shared by every placement path. */
export const sessionPlacements = new RecentPlacements();
