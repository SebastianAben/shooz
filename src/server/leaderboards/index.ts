import { sql, type SQL } from "drizzle-orm";
import { getNextUtcMidnightMs, getUtcDateKey } from "@/contracts/daily";
import { GACHA_ECONOMY } from "@/contracts/gacha";
import type { RankedDivision } from "@/contracts/leaderboard";
import {
  LEADERBOARD_RULES,
  type LeaderboardId,
  type LeaderboardPage,
  type LeaderboardRow,
} from "@/contracts/leaderboards";
import { logDbError, type ShoozDb } from "@/db";
import { getRankedWeek } from "@/engine/ranked/ladder";
import { TriviaServiceError } from "@/server/wallet/serviceError";

interface BoardQuery {
  readonly period: string;
  readonly resetsAtMs: number | null;
  /** player_id, score, detail, reached_at, division: only players who may be on this board. */
  readonly entries: SQL;
}

type RawRow = {
  readonly player_id: string;
  readonly score: number;
  readonly detail: number;
  readonly reached_at: string;
  readonly division: RankedDivision | null;
  readonly display_name: string;
  readonly equipped_skin_id: string | null;
};

function getBoardQuery(board: LeaderboardId, nowMs: number): BoardQuery {
  if (board === "daily") {
    const day = getUtcDateKey(nowMs);
    return {
      period: day,
      resetsAtMs: getNextUtcMidnightMs(nowMs),
      // Guests play the same Daily; without a name they have no place.
      entries: sql`
        SELECT m.player_id, m.base_score AS score, m.correct_count AS detail, m.completed_at AS reached_at,
               NULL::text AS division
        FROM matches m
        JOIN players p ON p.id = m.player_id AND p.user_id IS NOT NULL AND p.display_name IS NOT NULL
        WHERE m.mode = 'daily' AND m.daily_date_utc = ${day} AND m.correct_count IS NOT NULL`,
    };
  }
  if (board === "weekly") {
    const week = getRankedWeek(nowMs);
    return {
      period: week.weekId,
      resetsAtMs: week.endsAtMs,
      entries: sql`
        SELECT player_id, weekly_score AS score, best_score AS detail, reached_at, division
        FROM ranked_weeks WHERE week_id = ${week.weekId}`,
    };
  }
  return {
    period: "all",
    resetsAtMs: null,
    entries: sql`
      SELECT player_id, rating AS score, matches_finished AS detail, updated_at AS reached_at, division
      FROM ranked_players WHERE matches_finished >= ${sql.raw(String(LEADERBOARD_RULES.globalMinMatches))}`,
  };
}

/**
 * Global compares the rating and then the time; the number of matches is only shown.
 * NULLS LAST is how the board indexes are built; without it PostgreSQL would sort the whole board.
 */
const ORDER: Readonly<Record<LeaderboardId, SQL>> = {
  daily: sql`score DESC NULLS LAST, detail DESC NULLS LAST, reached_at, player_id`,
  weekly: sql`score DESC NULLS LAST, detail DESC NULLS LAST, reached_at, player_id`,
  global: sql`score DESC NULLS LAST, reached_at, player_id`,
};

function isBefore(board: LeaderboardId): SQL {
  const later = sql`(e.reached_at, e.player_id) < (mine.reached_at, mine.player_id)`;
  return board === "global"
    ? sql`e.score > mine.score OR (e.score = mine.score AND ${later})`
    : sql`(e.score, e.detail) > (mine.score, mine.detail) OR (e.score = mine.score AND e.detail = mine.detail AND ${later})`;
}

function toRow(raw: RawRow, rank: number, viewerId: string | null): LeaderboardRow {
  return {
    rank,
    displayName: raw.display_name,
    // No wallet yet: the player still wears the first skin.
    equippedSkinId: raw.equipped_skin_id ?? GACHA_ECONOMY.starterSkinId,
    division: raw.division,
    score: Number(raw.score),
    detail: Number(raw.detail),
    isMe: raw.player_id === viewerId,
  };
}

const ANONYMOUS_CACHE_MS = 10_000;
const anonymousPages = new Map<string, { readonly untilMs: number; readonly page: Promise<LeaderboardPage> }>();

/**
 * For readers without an account, who all see the same: one question to the database per page and ten
 * seconds, however often the public address is called.
 */
export function loadAnonymousLeaderboardPage(
  db: ShoozDb,
  board: LeaderboardId,
  offset: number,
  nowMs: number = Date.now()
): Promise<LeaderboardPage> {
  const key = `${board}:${getBoardQuery(board, nowMs).period}:${offset}`;
  const known = anonymousPages.get(key);
  if (known && known.untilMs > nowMs) return known.page;
  for (const [old, { untilMs }] of anonymousPages) if (untilMs <= nowMs) anonymousPages.delete(old);
  const page = loadLeaderboardPage(db, { board, offset, viewerId: null, nowMs });
  anonymousPages.set(key, { untilMs: nowMs + ANONYMOUS_CACHE_MS, page });
  page.catch(() => anonymousPages.delete(key));
  return page;
}

export interface LoadLeaderboardOptions {
  readonly board: LeaderboardId;
  readonly offset: number;
  /** Only a signed-in player has a place. */
  readonly viewerId: string | null;
  readonly nowMs?: number;
}

export async function loadLeaderboardPage(
  db: ShoozDb,
  { board, offset, viewerId, nowMs = Date.now() }: LoadLeaderboardOptions
): Promise<LeaderboardPage> {
  const { period, resetsAtMs, entries } = getBoardQuery(board, nowMs);
  const { pageSize, maxPlaces } = LEADERBOARD_RULES;
  const limit = Math.min(pageSize, maxPlaces - offset);
  const withNames = (rows: SQL) => sql`
    SELECT e.*, p.display_name, w.equipped_skin_id
    FROM (${rows}) e
    JOIN players p ON p.id = e.player_id
    LEFT JOIN wallets w ON w.player_id = e.player_id`;

  try {
    // One snapshot, so the rows, the own place and the number of players belong together.
    return await db.transaction(
      async (tx) => {
        const rows = await tx.execute<RawRow>(
          // The names are joined after the page is cut, which leaves the order to be stated again.
          sql`${withNames(
            sql`SELECT * FROM (${entries}) b ORDER BY ${ORDER[board]} LIMIT ${limit} OFFSET ${offset}`
          )} ORDER BY ${ORDER[board]}`
        );
        const total = await tx.execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM (${entries}) b`);
        const mine = viewerId
          ? await tx.execute<RawRow & { before: number }>(sql`
              WITH mine AS (SELECT * FROM (${entries}) b WHERE player_id = ${viewerId})
              SELECT n.*, (SELECT count(*)::int FROM (${entries}) e, mine WHERE ${isBefore(board)}) AS before
              FROM (${withNames(sql`SELECT * FROM mine`)}) n`)
          : null;
        const ranked = viewerId
          ? await tx.execute<{ matches_finished: number }>(
              sql`SELECT matches_finished FROM ranked_players WHERE player_id = ${viewerId}`
            )
          : null;

        const totalPlayers = total.rows[0]?.count ?? 0;
        const me = mine?.rows[0];
        const nextOffset = offset + rows.rows.length;
        return {
          board,
          period,
          resetsAtIso: resetsAtMs === null ? null : new Date(resetsAtMs).toISOString(),
          rows: rows.rows.map((raw, index) => toRow(raw, offset + index + 1, viewerId)),
          me: me ? toRow(me, me.before + 1, viewerId) : null,
          totalPlayers,
          nextOffset:
            rows.rows.length === limit && nextOffset < Math.min(totalPlayers, maxPlaces) ? nextOffset : null,
          viewer: {
            signedIn: viewerId !== null,
            rankedMatches: ranked?.rows[0]?.matches_finished ?? 0,
          },
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" }
    );
  } catch (error) {
    logDbError(`${board} leaderboard`, error);
    throw new TriviaServiceError(503, "DATABASE_UNAVAILABLE", "Database is temporarily unavailable.");
  }
}
