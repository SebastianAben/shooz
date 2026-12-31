/**
 * The festive season (docs/pb15-christmas-spec.md): 1 December to 15 January, UTC, every year. The winter
 * theme, the limited banner, the festive shelf of the Shard Shop and the present all follow it.
 */
export interface ChristmasSeason {
  /** The year it starts in, also in January. */
  readonly id: string;
  readonly startsAtIso: string;
  /** The first moment after the season. */
  readonly endsAtIso: string;
}

/** Tickets every player gets once per season. */
export const CHRISTMAS_PRESENT_TICKETS = 5;

export function christmasSeasonAt(now: Date): ChristmasSeason | null {
  const january = now.getUTCMonth() === 0;
  if (!(now.getUTCMonth() === 11 || (january && now.getUTCDate() <= 15))) return null;
  const year = now.getUTCFullYear() - (january ? 1 : 0);
  return {
    id: String(year),
    startsAtIso: new Date(Date.UTC(year, 11, 1)).toISOString(),
    endsAtIso: new Date(Date.UTC(year + 1, 0, 16)).toISOString(),
  };
}
