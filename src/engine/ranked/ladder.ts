import { RANKED_DIVISIONS, type RankedDivision } from "@/contracts/leaderboard";
import { RANKED_RULES } from "@/contracts/ranked";

const DAY_MS = 86_400_000;

export function getNextRating(rating: number, matchScore: number): number {
  return (
    rating +
    Math.round((matchScore * RANKED_RULES.ratingPerPoint - rating) / RANKED_RULES.ratingDivisor)
  );
}

export function getNextDivision(current: RankedDivision, rating: number): RankedDivision {
  let index = RANKED_DIVISIONS.findIndex(({ id }) => id === current);
  while (rating >= (RANKED_DIVISIONS[index + 1]?.minRating ?? Infinity)) index += 1;
  while (index > 0 && rating < RANKED_DIVISIONS[index]!.minRating - RANKED_RULES.demotionBuffer) {
    index -= 1;
  }
  return RANKED_DIVISIONS[index]!.id;
}

export function isHigherDivision(a: RankedDivision, b: RankedDivision): boolean {
  const order = RANKED_DIVISIONS.map(({ id }) => id);
  return order.indexOf(a) > order.indexOf(b);
}

export function computeWeeklyScore(scores: readonly number[]): {
  readonly weeklyScore: number;
  readonly countedScores: readonly number[];
} {
  const countedScores = [...scores].sort((a, b) => b - a).slice(0, RANKED_RULES.countedMatches);
  return { weeklyScore: countedScores.reduce((sum, score) => sum + score, 0), countedScores };
}

export interface RankedWeek {
  readonly weekId: string;
  readonly startsAtMs: number;
  readonly endsAtMs: number;
}

/** The ISO week, Monday 00:00 UTC to Monday 00:00 UTC. */
export function getRankedWeek(nowMs: number): RankedWeek {
  const now = new Date(nowMs);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const startsAtMs = today - ((now.getUTCDay() + 6) % 7) * DAY_MS;
  // The year of an ISO week is the year of its Thursday.
  const thursdayMs = startsAtMs + 3 * DAY_MS;
  const year = new Date(thursdayMs).getUTCFullYear();
  const week = Math.floor((thursdayMs - Date.UTC(year, 0, 1)) / DAY_MS / 7) + 1;
  return {
    weekId: `${year}-W${String(week).padStart(2, "0")}`,
    startsAtMs,
    endsAtMs: startsAtMs + 7 * DAY_MS,
  };
}
