import { and, eq, gt, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { RankedDivision } from "@/contracts/leaderboard";
import type { RankedRewardNews } from "@/contracts/ranked";
import { logDbError, rankedClosedWeeks, rankedWeekResults, type ShoozDb } from "@/db";
import { TriviaServiceError } from "@/server/wallet/serviceError";

function unavailable(area: string, error: unknown): never {
  logDbError(area, error);
  throw new TriviaServiceError(503, "DATABASE_UNAVAILABLE", "Database is temporarily unavailable.");
}

/** Weeks the player has not been told about. A reward is news once its tickets are in the wallet. */
export async function loadRankedNews(db: ShoozDb, playerId: string): Promise<RankedRewardNews | null> {
  try {
    const rows = await db
      .select({
        weekId: rankedWeekResults.weekId,
        place: rankedWeekResults.place,
        players: rankedClosedWeeks.players,
        weeklyScore: rankedWeekResults.weeklyScore,
        division: rankedWeekResults.division,
        tickets: rankedWeekResults.tickets,
      })
      .from(rankedWeekResults)
      .innerJoin(rankedClosedWeeks, eq(rankedClosedWeeks.weekId, rankedWeekResults.weekId))
      .where(
        and(
          eq(rankedWeekResults.playerId, playerId),
          isNull(rankedWeekResults.seenAt),
          // Stops before the first week that still has to be paid, so no week is ever skipped.
          sql`${rankedWeekResults.weekId} < COALESCE((
            SELECT min(unpaid.week_id) FROM ranked_week_results unpaid
            WHERE unpaid.player_id = ${playerId} AND unpaid.tickets > 0 AND unpaid.paid_at IS NULL
          ), '9999')`
        )
      )
      .orderBy(rankedWeekResults.weekId);
    const latest = rows.at(-1);
    if (!latest) return null;
    return { latest, rewardedWeeks: rows.filter((row) => row.tickets > 0).length, totalTickets: rows.reduce((sum, row) => sum + row.tickets, 0) };
  } catch (error) {
    unavailable("ranked news", error);
  }
}

export async function markRankedNewsSeen(db: ShoozDb, playerId: string, weekId: string): Promise<void> {
  try {
    await db
      .update(rankedWeekResults)
      .set({ seenAt: sql`now()` })
      .where(
        and(
          eq(rankedWeekResults.playerId, playerId),
          lte(rankedWeekResults.weekId, weekId),
          isNull(rankedWeekResults.seenAt),
          // Not paid yet means not shown yet.
          sql`(${rankedWeekResults.tickets} = 0 OR ${rankedWeekResults.paidAt} IS NOT NULL)`
        )
      );
  } catch (error) {
    unavailable("ranked news", error);
  }
}

export interface DivisionBadgeCount {
  readonly division: RankedDivision;
  readonly weeks: number;
}

/** Every rewarded week gives the badge of its division. */
export async function loadDivisionBadges(db: ShoozDb, playerId: string): Promise<readonly DivisionBadgeCount[]> {
  return await db
    .select({ division: rankedWeekResults.division, weeks: sql<number>`count(*)::int` })
    .from(rankedWeekResults)
    .where(
      and(
        eq(rankedWeekResults.playerId, playerId),
        gt(rankedWeekResults.tickets, 0),
        isNotNull(rankedWeekResults.paidAt)
      )
    )
    .groupBy(rankedWeekResults.division);
}
