import { RANKED_DIVISIONS, type RankedDivision, type RankedDivisionMetadata } from "@/contracts/leaderboard";

export function getDivisionMeta(division: RankedDivision): RankedDivisionMetadata {
  return RANKED_DIVISIONS.find(({ id }) => id === division)!;
}

export interface DivisionProgress {
  /** 0 to 1, from this division's limit to the next one. */
  readonly share: number;
  /** Null in the highest division. */
  readonly next: { readonly label: string; readonly pointsAway: number } | null;
}

export function getDivisionProgress(division: RankedDivision, rating: number): DivisionProgress {
  const index = RANKED_DIVISIONS.findIndex(({ id }) => id === division);
  const next = RANKED_DIVISIONS[index + 1];
  if (!next) return { share: 1, next: null };
  // Below its own limit a player is still in the division for a while; the bar is then empty.
  const from = RANKED_DIVISIONS[index]!.minRating;
  return {
    share: Math.max(0, Math.min(1, (rating - from) / (next.minRating - from))),
    next: { label: next.label, pointsAway: Math.max(0, next.minRating - rating) },
  };
}

/** "3d 4h", "5h 12m", "12m". */
export function formatTimeLeft(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

export function formatPoints(value: number): string {
  return value.toLocaleString("en-US");
}
