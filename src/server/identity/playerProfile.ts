import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import type { AccountProfile } from "@/contracts/account";
import { diffUtcDays, getUtcDateKey } from "@/contracts/daily";
import { GOAL_TIERS, type GoalTier } from "@/contracts/game";
import type { DailyStreakRecord } from "@/contracts/repositories";
import { loadDivisionBadges } from "@/server/ranked/news";
import { logDbError, matches, players, rankedPlayers, type ShoozDb } from "@/db";
import { TriviaServiceError, isTriviaServiceError } from "@/server/wallet/serviceError";

function toDbUnavailable(area: string, error: unknown): never {
  if (isTriviaServiceError(error)) throw error;
  logDbError(area, error);
  throw new TriviaServiceError(
    503,
    "DATABASE_UNAVAILABLE",
    "Database is temporarily unavailable."
  );
}

/** `dates` are the days that count, oldest first and each at most once. */
export function countDailyStreak(dates: readonly string[]): DailyStreakRecord {
  let current = 0;
  let best = 0;
  let last: string | null = null;
  for (const date of dates) {
    current = last !== null && diffUtcDays(last, date) === 1 ? current + 1 : 1;
    best = Math.max(best, current);
    last = date;
  }
  return { currentStreak: current, bestStreak: best, lastCompletedDateUtc: last };
}

/** A Daily that was left without a single answer does not count for the streak. */
async function readDailyStreak(
  db: ShoozDb,
  playerId: string
): Promise<DailyStreakRecord> {
  const rows = await db
    .select({ date: matches.dailyDateUtc })
    .from(matches)
    .where(
      and(
        eq(matches.playerId, playerId),
        eq(matches.mode, "daily"),
        isNotNull(matches.dailyDateUtc),
        isNotNull(matches.completedAt),
        sql`COALESCE(${matches.state} -> 'summary' ->> 'forfeitedWithoutAnswers', 'false') <> 'true'`
      )
    )
    .orderBy(asc(matches.dailyDateUtc));
  return countDailyStreak(rows.map((row) => row.date!));
}

export async function loadDailyStreak(
  db: ShoozDb,
  playerId: string
): Promise<DailyStreakRecord> {
  try {
    return await readDailyStreak(db, playerId.toLowerCase());
  } catch (error) {
    toDbUnavailable("daily streak", error);
  }
}

export async function loadAccountProfile(
  db: ShoozDb,
  playerId: string,
  nowMs: number = Date.now()
): Promise<AccountProfile> {
  try {
    // Matches that were left early are paid but are not among the played ones.
    const played = and(
      eq(matches.playerId, playerId),
      isNotNull(matches.completedAt),
      eq(matches.leftEarly, false)
    );
    const [[player], streak, modes, goalRows, [rankedPlayer], [rankedCountRow], badges] =
      await Promise.all([
        db
          .select({ createdAt: players.createdAt })
          .from(players)
          .where(eq(players.id, playerId))
          .limit(1),
        readDailyStreak(db, playerId),
        db
          .select({
            mode: matches.mode,
            count: sql<number>`count(*)::int`,
            best: sql<number>`max(${matches.totalScore})::int`,
          })
          .from(matches)
          .where(played)
          .groupBy(matches.mode),
        db.execute<{ outcome: string; count: number }>(sql`
          SELECT result ->> 'outcome' AS outcome, count(*)::int AS count
          FROM ${matches}
          CROSS JOIN LATERAL jsonb_array_elements(${matches.state} -> 'summary' -> 'results') AS result
          WHERE ${played}
          GROUP BY 1
        `),
        db
          .select({
            rating: rankedPlayers.rating,
            division: rankedPlayers.division,
            bestDivision: rankedPlayers.bestDivision,
          })
          .from(rankedPlayers)
          .where(eq(rankedPlayers.playerId, playerId))
          .limit(1),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(matches)
          .where(
            and(
              eq(matches.playerId, playerId),
              eq(matches.mode, "ranked"),
              isNotNull(matches.rankedWeek),
              isNotNull(matches.completedAt)
            )
          ),
        loadDivisionBadges(db, playerId),
      ]);
    if (!player) {
      throw new TriviaServiceError(
        401,
        "SIGN_IN_AGAIN",
        "Your session is no longer active. Please sign in again."
      );
    }

    const best = (mode: string) => modes.find((row) => row.mode === mode)?.best ?? null;
    const goals = Object.fromEntries(GOAL_TIERS.map((tier) => [tier, 0])) as Record<GoalTier, number>;
    for (const row of goalRows.rows) {
      if (row.outcome in goals) goals[row.outcome as GoalTier] = Number(row.count);
    }
    const alive =
      streak.lastCompletedDateUtc !== null &&
      diffUtcDays(streak.lastCompletedDateUtc, getUtcDateKey(nowMs)) <= 1;

    const rankedMatchesPlayed = rankedCountRow?.count ?? 0;

    return {
      playingSinceIso: player.createdAt.toISOString(),
      streak: { current: alive ? streak.currentStreak : 0, best: streak.bestStreak },
      matchesPlayed: modes.reduce((sum, row) => sum + row.count, 0),
      bestDailyScore: best("daily"),
      bestCasualScore: best("casual"),
      goals,
      ranked:
        rankedPlayer && rankedMatchesPlayed > 0
          ? {
              rating: rankedPlayer.rating,
              division: rankedPlayer.division,
              bestDivision: rankedPlayer.bestDivision,
              matchesPlayed: rankedMatchesPlayed,
              badges,
            }
          : null,
    };
  } catch (error) {
    toDbUnavailable("account profile", error);
  }
}
