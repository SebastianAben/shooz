import { and, eq, sql } from "drizzle-orm";
import { RANKED_DIVISIONS } from "@/contracts/leaderboard";
import { RANKED_REWARD_RULES, RANKED_RULES } from "@/contracts/ranked";
import { logDbError, rankedClosedWeeks, rankedWeekResults, wallets, type ShoozDb } from "@/db";
import { getRankedWeek } from "@/engine/ranked/ladder";
import { walletAdvisoryLockKeys } from "@/server/identity";
import type { ServerTriviaService } from "@/server/trivia";
import { createDefaultWallet } from "@/server/wallet/walletStore";

/** Only one server or script closes weeks at a time. */
const CLOSE_LOCK_KEY = 730_113;
/** A week does not wait longer than this for a match that cannot be closed. */
const GIVE_UP_WAITING_MS = 24 * 60 * 60 * 1000;
const PAY_PAGE = 200;

export interface CloseRankedWeeksOptions {
  readonly db: ShoozDb;
  readonly service: Pick<ServerTriviaService, "closeOverdueRankedMatches">;
  readonly nowMs?: number;
}

export interface CloseRankedWeeksResult {
  readonly closedWeeks: readonly string[];
  readonly paidPlayers: number;
  /** Rewards that could not be paid just now. The next run tries them again. */
  readonly failedPayments: number;
}

/**
 * Ends overdue matches, gives every week that is over its final places, and pays the tickets.
 * Safe to run at any time and as often as wanted: a week is closed once and a player is paid once.
 */
export async function closeRankedWeeks({
  db,
  service,
  nowMs = Date.now(),
}: CloseRankedWeeksOptions): Promise<CloseRankedWeeksResult> {
  await service.closeOverdueRankedMatches({ nowMs });
  // Matches of the last week may run until two hours after it. This week is the first that must stay open.
  const firstOpenWeek = getRankedWeek(nowMs - RANKED_RULES.matchLifetimeMs).weekId;
  const closedWeeks: string[] = [];
  for (;;) {
    const weekId = await closeOldestWeek(db, firstOpenWeek, nowMs);
    if (weekId === null) break;
    closedWeeks.push(weekId);
  }
  return { closedWeeks, ...(await payTickets(db)) };
}

async function closeOldestWeek(db: ShoozDb, firstOpenWeek: string, nowMs: number): Promise<string | null> {
  return await db.transaction(async (tx) => {
    const lock = await tx.execute<{ free: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(${CLOSE_LOCK_KEY}) AS free`
    );
    if (!lock.rows[0]?.free) return null;

    // Week ids sort like the weeks themselves, and weeks are always closed in that order.
    const oldest = await tx.execute<{ week_id: string | null }>(sql`
      SELECT min(week_id) AS week_id FROM ranked_weeks
      WHERE week_id > COALESCE((SELECT max(week_id) FROM ranked_closed_weeks), '')
        AND week_id < ${firstOpenWeek}`);
    const weekId = oldest.rows[0]?.week_id ?? null;
    if (weekId === null) return null;

    const waiting = await tx.execute(sql`
      SELECT 1 FROM matches
      WHERE mode = 'ranked' AND ranked_week = ${weekId} AND completed_at IS NULL
        AND started_at > ${new Date(nowMs - RANKED_RULES.matchLifetimeMs - GIVE_UP_WAITING_MS)}
      LIMIT 1`);
    if (waiting.rows.length > 0) return null;

    const tickets = sql.join(
      RANKED_DIVISIONS.map((d) => sql`WHEN ${d.id} THEN ${d.weeklyTicketReward}::int`),
      sql` `
    );
    await tx.insert(rankedClosedWeeks).values({ weekId, players: 0, closedAt: new Date(nowMs) });
    // The same order as the weekly leaderboard.
    const results = await tx.execute(sql`
      INSERT INTO ranked_week_results (week_id, player_id, place, weekly_score, matches_finished, division, tickets)
      SELECT week_id, player_id,
        row_number() OVER (ORDER BY weekly_score DESC, best_score DESC, reached_at, player_id),
        weekly_score, matches_finished, division,
        CASE WHEN matches_finished >= ${RANKED_REWARD_RULES.minMatches} THEN CASE division ${tickets} ELSE 0 END ELSE 0 END
      FROM ranked_weeks WHERE week_id = ${weekId}`);
    await tx
      .update(rankedClosedWeeks)
      .set({ players: results.rowCount ?? 0 })
      .where(eq(rankedClosedWeeks.weekId, weekId));
    return weekId;
  });
}

async function payTickets(db: ShoozDb): Promise<{ paidPlayers: number; failedPayments: number }> {
  let paidPlayers = 0;
  let failedPayments = 0;
  let after = { player: "", week: "" };
  for (;;) {
    const page = await db.execute<{ player_id: string; week_id: string }>(sql`
      SELECT player_id, week_id FROM ranked_week_results
      WHERE tickets > 0 AND paid_at IS NULL AND (player_id, week_id) > (${after.player}, ${after.week})
      ORDER BY player_id, week_id LIMIT ${PAY_PAGE}`);
    for (const { player_id: playerId, week_id: weekId } of page.rows) {
      try {
        if (await payOne(db, playerId, weekId)) paidPlayers += 1;
      } catch (error) {
        failedPayments += 1;
        logDbError("weekly tickets", error);
      }
    }
    const last = page.rows.at(-1);
    if (!last || page.rows.length < PAY_PAGE) return { paidPlayers, failedPayments };
    after = { player: last.player_id, week: last.week_id };
  }
}

/** Tickets and the mark that they are paid, in one transaction under the wallet's own lock. */
async function payOne(db: ShoozDb, playerId: string, weekId: string): Promise<boolean> {
  const [high, low] = walletAdvisoryLockKeys(playerId);
  return await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${high}::int, ${low}::int)`);
    const player = await tx.execute(sql`SELECT 1 FROM players WHERE id = ${playerId} FOR UPDATE`);
    if (player.rows.length === 0) return false;
    const [reward] = await tx
      .update(rankedWeekResults)
      .set({ paidAt: sql`now()` })
      .where(
        and(
          eq(rankedWeekResults.playerId, playerId),
          eq(rankedWeekResults.weekId, weekId),
          sql`${rankedWeekResults.paidAt} IS NULL`
        )
      )
      .returning({ tickets: rankedWeekResults.tickets });
    if (!reward) return false;
    const fresh = createDefaultWallet();
    await tx
      .insert(wallets)
      .values({
        ...fresh,
        playerId,
        gachaTickets: fresh.gachaTickets + reward.tickets,
        paidMatchIds: [...fresh.paidMatchIds],
        recentRequests: [...fresh.recentRequests],
      })
      .onConflictDoUpdate({
        target: wallets.playerId,
        set: { gachaTickets: sql`${wallets.gachaTickets} + ${reward.tickets}`, updatedAt: sql`now()` },
      });
    return true;
  });
}
